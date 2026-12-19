import { NextRequest, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { randomBytes } from 'crypto';
import { createClient } from '@/lib/supabase/server';
import { getPaymentServiceClient, PaymentServiceConfigError } from './service-client';
import { isPaymentGatewayEnabled, resolveYoupiBaseUrl } from './youpi-config';
import { MerchantCredentialCryptoError } from './credentials-crypto';
import {
  getOwnerYoupiHostelMappingStatus,
  MerchantMappingError,
  resolveHostelYoupiRuntimeConfig,
  resolveWebhookSecretsByExternalMerchantId,
  sanitizeMappingForOwnerUi,
  upsertOwnerYoupiHostelMapping,
  type HostelYoupiRuntimeConfig,
} from './youpi-merchant-store';
import {
  formatYoupiDiagnosticsSummary,
  verifyAndParseYoupiWebhook,
  YoupiPaymentGatewayAdapter,
  type YoupiOrderViewDto,
} from './youpi-adapter';
import {
  isAuthoritativeYoupiSettlement,
  isHoldOrUncertainYoupiStatus,
  isRegressiveYoupiTransition,
  isYoupiRetryPermittedStatus,
  mapYoupiStatusToStaykoshState,
  normalizeYoupiClientChannel,
  paiseBigIntToFixedRupeesString,
  paiseBigIntToRupeesNumber,
  rupeesToPaiseBigInt,
  type YoupiClientChannel,
} from './youpi-states';
import { validateStudentUtrInput } from './observer-parser';
import {
  loadStudentUtrCrossCheckForPayments,
  reconcileStudentUtrWithHostelObservations,
} from './observer-matching';

export interface YoupiRouteDeps {
  getAuthUser?: (req?: NextRequest) => Promise<{ id: string; email?: string | null } | null>;
  getServiceClient?: () => SupabaseClient;
  isGatewayEnabled?: () => boolean;
  getBaseUrl?: () => string | null;
  buildAdapter?: (runtime: HostelYoupiRuntimeConfig) => YoupiPaymentGatewayAdapter;
  isProduction?: () => boolean;
  nowSeconds?: () => number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isCollectedPayment(p: {
  status?: string | null;
  payment_status?: string | null;
}): boolean {
  if (p.status !== 'completed' && p.status !== 'verified') return false;
  if (
    p.payment_status &&
    !['completed', 'verified', 'partial', 'overpaid'].includes(p.payment_status)
  ) {
    return false;
  }
  return true;
}

export async function getAuthenticatedUserDefault(
  req?: NextRequest
): Promise<{ id: string; email?: string | null } | null> {
  const supabaseAuth = createClient(req);
  const authHeader = req?.headers?.get('authorization');
  const bearerToken =
    authHeader && authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
  const {
    data: { user },
    error,
  } = bearerToken ? await supabaseAuth.auth.getUser(bearerToken) : await supabaseAuth.auth.getUser();
  if (error || !user) return null;
  return { id: user.id, email: user.email };
}

export async function resolveCallerMatchesStudent(
  serviceClient: SupabaseClient,
  authUserId: string,
  feeStudentId: string
): Promise<{
  matched: boolean;
  studentEmail?: string | null;
  studentPhone?: string | null;
}> {
  const { data: profile } = await serviceClient
    .from('profiles')
    .select('id, user_id, email, phone_number')
    .eq('user_id', authUserId)
    .maybeSingle();

  let student: { id: string; profile_id: string | null } | null = null;
  if (profile?.id) {
    const { data: stuByProfile } = await serviceClient
      .from('students')
      .select('id, profile_id')
      .eq('profile_id', profile.id)
      .maybeSingle();
    student = stuByProfile ?? null;
  }

  if (!student) {
    const { data: stuDirect } = await serviceClient
      .from('students')
      .select('id, profile_id')
      .eq('profile_id', authUserId)
      .maybeSingle();
    student = stuDirect ?? null;
  }

  const matched =
    Boolean(student && (student.id === feeStudentId || student.profile_id === feeStudentId)) ||
    Boolean(profile && (profile.id === feeStudentId || profile.user_id === feeStudentId)) ||
    authUserId === feeStudentId;

  return {
    matched,
    studentEmail: profile?.email || null,
    studentPhone: profile?.phone_number || null,
  };
}

async function notifyOwnerPaymentSettled(
  serviceClient: SupabaseClient,
  params: {
    hostelId?: string | null;
    studentId?: string | null;
    monthYear?: string | null;
    amountPaise: bigint;
  }
): Promise<void> {
  try {
    if (!params.hostelId) return;
    const { data: hostel } = await serviceClient
      .from('hostels')
      .select('owner_id')
      .eq('id', params.hostelId)
      .maybeSingle();
    if (!hostel?.owner_id) return;

    let studentName = 'Student';
    if (params.studentId) {
      const { data: stu } = await serviceClient
        .from('students')
        .select('profiles(full_name)')
        .eq('id', params.studentId)
        .maybeSingle();
      const rawProf = (stu as { profiles?: { full_name?: string } | { full_name?: string }[] } | null)
        ?.profiles;
      const prof = Array.isArray(rawProf) ? rawProf[0] : rawProf;
      if (prof?.full_name) studentName = prof.full_name;
    }

    const rupees = paiseBigIntToRupeesNumber(params.amountPaise);
    const period = params.monthYear || 'Rent';
    await serviceClient.from('notifications').insert({
      user_id: hostel.owner_id,
      title: 'Online Rent Payment Reconciled',
      message: `${studentName} rent payment of ₹${rupees.toLocaleString('en-IN')} (${period}) has been authoritatively reconciled.`,
      type: 'payment',
      read: false,
    });
  } catch (err) {
    console.warn('[YouPI:Notify] Non-fatal owner notification error:', err);
  }
}

export interface StoredGatewayPaymentRow {
  id: string;
  student_fees_id: string | null;
  fee_id: string | null;
  student_id: string;
  allocation_id: string | null;
  hostel_id: string | null;
  amount: number | null;
  amount_paid: number | null;
  amount_paise: number | string | null;
  payment_method: string | null;
  payment_mode: string | null;
  payment_status: string | null;
  status: string | null;
  gateway_provider: string | null;
  external_merchant_id: string | null;
  external_receiving_account_id: string | null;
  gateway_hostel_account_id: string | null;
  gateway_order_id: string | null;
  reference_number: string | null;
  gateway_payment_id: string | null;
  gateway_attempt_id: string | null;
  gateway_attempt_number: number | null;
  gateway_upi_tr_ref: string | null;
  gateway_utr: string | null;
  gateway_status: string | null;
  gateway_settlement_state: string | null;
  gateway_reservation_held: boolean | null;
  gateway_is_uncertain: boolean | null;
  gateway_expires_at: string | null;
  gateway_reconciled_at?: string | null;
  gateway_last_error?: string | null;
  client_channel: string | null;
  created_at?: string | null;
}

export const PAYMENT_SELECT_COLS =
  'id, student_fees_id, fee_id, student_id, allocation_id, hostel_id, amount, amount_paid, amount_paise, payment_method, payment_mode, payment_status, status, gateway_provider, external_merchant_id, external_receiving_account_id, gateway_hostel_account_id, gateway_order_id, reference_number, gateway_payment_id, gateway_attempt_id, gateway_attempt_number, gateway_upi_tr_ref, gateway_utr, gateway_status, gateway_settlement_state, gateway_reservation_held, gateway_is_uncertain, gateway_expires_at, gateway_reconciled_at, gateway_last_error, client_channel, created_at';

/**
 * Mirrors SQL `COALESCE(NULLIF(primary, 0), NULLIF(secondary, 0), 0)` in integer paise.
 * Ensures `amount_due = 0` with a valid positive `amount > 0` does not falsely resolve to `0`.
 */
function resolvePositiveAmountPaise(
  primary: number | string | null | undefined,
  secondary: number | string | null | undefined
): bigint {
  const p = primary !== null && primary !== undefined && primary !== '' ? rupeesToPaiseBigInt(primary) : null;
  if (p !== null && p !== 0n) return p;
  const s = secondary !== null && secondary !== undefined && secondary !== '' ? rupeesToPaiseBigInt(secondary) : null;
  if (s !== null) return s;
  return p ?? 0n;
}

async function resolveExternalYoupiOrderId(
  adapter: YoupiPaymentGatewayAdapter,
  stored: StoredGatewayPaymentRow
): Promise<{
  externalOrderId: string | null;
  recoveredOrder: YoupiOrderViewDto | null;
  ambiguousFailure: boolean;
}> {
  const currentGwId = stored.gateway_order_id?.trim() || '';
  const localTrackingRef = stored.reference_number?.trim() || '';
  if (currentGwId && currentGwId !== localTrackingRef && currentGwId !== stored.id) {
    return { externalOrderId: currentGwId, recoveredOrder: null, ambiguousFailure: false };
  }

  const merchantOrderKey = localTrackingRef || currentGwId || stored.id;
  const lookup = await adapter.getOrderStatusByMerchantOrderV2(merchantOrderKey);
  if (lookup.accepted && lookup.order) {
    return {
      externalOrderId: lookup.order.paymentOrderId,
      recoveredOrder: lookup.order,
      ambiguousFailure: false,
    };
  }

  return {
    externalOrderId: null,
    recoveredOrder: null,
    ambiguousFailure: lookup.outcome !== 'definitive_rejection',
  };
}

async function findStoredYoupiPayment(
  serviceClient: SupabaseClient,
  orderKey: string,
  fallbackMerchantOrderId?: string | null
): Promise<StoredGatewayPaymentRow | null> {
  const keys = Array.from(
    new Set([orderKey, fallbackMerchantOrderId].filter((v): v is string => Boolean(v && v.trim())))
  );

  for (const key of keys) {
    const trimmed = key.trim();
    const { data: byGatewayId } = await serviceClient
      .from('payments')
      .select(PAYMENT_SELECT_COLS)
      .eq('gateway_order_id', trimmed)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (byGatewayId) return byGatewayId as unknown as StoredGatewayPaymentRow;

    const { data: byRef } = await serviceClient
      .from('payments')
      .select(PAYMENT_SELECT_COLS)
      .eq('reference_number', trimmed)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (byRef) return byRef as unknown as StoredGatewayPaymentRow;

    if (UUID_RE.test(trimmed)) {
      const { data: byUuid } = await serviceClient
        .from('payments')
        .select(PAYMENT_SELECT_COLS)
        .eq('id', trimmed)
        .maybeSingle();
      if (byUuid) return byUuid as unknown as StoredGatewayPaymentRow;
    }
  }

  return null;
}

function makeDefaultAdapter(runtime: HostelYoupiRuntimeConfig, baseUrl: string): YoupiPaymentGatewayAdapter {
  return new YoupiPaymentGatewayAdapter({
    baseUrl,
    merchantId: runtime.externalMerchantId,
    apiKey: runtime.apiKey,
    webhookSecret: runtime.webhookSecret,
    previousWebhookSecrets: runtime.previousWebhookSecrets,
  });
}

function buildClientOrderResponse(params: {
  paymentId: string;
  feeId: string;
  trackingOrderId: string;
  youpiOrder: YoupiOrderViewDto;
  amountPaise: bigint;
  clientChannel: YoupiClientChannel;
  idempotentReplay: boolean;
}) {
  const mapped = mapYoupiStatusToStaykoshState(
    params.youpiOrder.status,
    params.youpiOrder.settlementState,
    params.youpiOrder.reservationHeld
  );
  return {
    paymentId: params.paymentId,
    feeId: params.feeId,
    paymentOrderId: params.youpiOrder.paymentOrderId,
    merchantOrderId: params.youpiOrder.merchantOrderId || params.trackingOrderId,
    attemptId: params.youpiOrder.attemptId || params.youpiOrder.activeAttempt?.attemptId || null,
    attemptNumber: params.youpiOrder.activeAttempt?.attemptNumber ?? 1,
    provider: 'youpi',
    status: mapped.localStatus,
    gatewayStatus: params.youpiOrder.status,
    settlementState: params.youpiOrder.settlementState,
    reservationHeld: params.youpiOrder.reservationHeld ?? mapped.reservationHeld,
    isUncertain: params.youpiOrder.isUncertain ?? mapped.isUncertain,
    awaitingReconciliation:
      params.youpiOrder.awaitingReconciliation ?? mapped.awaitingReconciliation,
    canRetry: params.youpiOrder.canRetry ?? mapped.canRetry,
    canCancel: params.youpiOrder.canCancel,
    amount: paiseBigIntToFixedRupeesString(params.amountPaise),
    amountPaise: params.amountPaise.toString(),
    currency: 'INR' as const,
    clientChannel: params.clientChannel,
    upiUri: params.youpiOrder.upiUri,
    upiTrRef: params.youpiOrder.activeAttempt?.upiTrRef || null,
    payeeName: params.youpiOrder.payeeName,
    payeeVpa: params.youpiOrder.activeAttempt?.payeeVpa || null,
    checkoutUrl: params.youpiOrder.checkoutUrl,
    ...(params.youpiOrder.externalProvider ? { externalProvider: params.youpiOrder.externalProvider } : {}),
    ...(params.youpiOrder.providerPaymentLinks ? { providerPaymentLinks: params.youpiOrder.providerPaymentLinks } : {}),
    expiresAt: params.youpiOrder.expiresAt,
    idempotentReplay: params.idempotentReplay,
  };
}

function handleKnownConfigOrMappingError(err: unknown): NextResponse | null {
  if (err instanceof PaymentServiceConfigError) {
    console.error('[YouPI:ConfigError]', err.message);
    return NextResponse.json(
      { error: 'Server payment gateway configuration error', code: 'CONFIG_ERROR' },
      { status: 500 }
    );
  }
  if (err instanceof MerchantCredentialCryptoError) {
    console.error('[YouPI:CredentialError]', err.code);
    return NextResponse.json(
      { error: err.statusCode === 400 ? err.message : 'Server payment gateway credential configuration error', code: err.code },
      { status: err.statusCode || 500 }
    );
  }
  if (err instanceof MerchantMappingError) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.statusCode }
    );
  }
  return null;
}

function sanitizeYoupiReturnUrl(raw: unknown, req: NextRequest): {
  valid: boolean;
  returnUrl: string | null;
} {
  if (raw === undefined || raw === null) {
    return { valid: true, returnUrl: null };
  }
  if (typeof raw !== 'string') {
    return { valid: false, returnUrl: null };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, returnUrl: null };
  }

  const allowedOrigins = new Set<string>();
  try {
    if (req.nextUrl?.origin && req.nextUrl.origin !== 'null') {
      allowedOrigins.add(req.nextUrl.origin);
    }
  } catch {
    // ignore malformed nextUrl
  }
  for (const cand of [
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.NEXT_PUBLIC_SITE_URL,
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null,
  ]) {
    if (!cand) continue;
    try {
      allowedOrigins.add(new URL(cand).origin);
    } catch {
      // ignore
    }
  }

  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    const base = Array.from(allowedOrigins)[0];
    if (!base) return { valid: false, returnUrl: null };
    try {
      return { valid: true, returnUrl: new URL(trimmed, base).toString() };
    } catch {
      return { valid: false, returnUrl: null };
    }
  }

  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
      return { valid: false, returnUrl: null };
    }
    if (allowedOrigins.size > 0 && !allowedOrigins.has(parsed.origin)) {
      return { valid: false, returnUrl: null };
    }
    return { valid: true, returnUrl: parsed.toString() };
  } catch {
    return { valid: false, returnUrl: null };
  }
}

/**
 * POST /api/payments/youpi/create-order
 * Server-authoritative multi-hostel YouPI V2 order creation for eligible rent (`student_fees`) ONLY.
 * - Ignores client-supplied amount/merchant/hostel/student overrides.
 * - Computes remaining balance strictly in integer paise (`BigInt`).
 * - Excludes electricity charges and deposits.
 */
export async function handleYoupiCreateOrder(
  req: NextRequest,
  deps: YoupiRouteDeps = {}
): Promise<NextResponse> {
  try {
    const gatewayEnabled = (deps.isGatewayEnabled ?? isPaymentGatewayEnabled)();
    if (!gatewayEnabled) {
      return NextResponse.json(
        {
          error: 'Online payment gateway is currently disabled.',
          gateway_enabled: false,
          provider: 'youpi',
        },
        { status: 503 }
      );
    }

    const authUser = await (deps.getAuthUser ?? getAuthenticatedUserDefault)(req);
    if (!authUser) {
      return NextResponse.json({ error: 'Unauthorized: Authentication required' }, { status: 401 });
    }

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    const feeId = typeof body?.fee_id === 'string' ? body.fee_id.trim() : '';
    const purpose = body?.purpose;
    const rawChannel =
      req.headers.get('x-client-channel') ||
      (typeof body?.clientChannel === 'string' ? body.clientChannel : undefined);
    const clientChannel = normalizeYoupiClientChannel(rawChannel);
    const sanitizedReturn = sanitizeYoupiReturnUrl(body?.returnUrl, req);
    if (!sanitizedReturn.valid) {
      return NextResponse.json(
        { error: 'Invalid returnUrl: must be a relative path or same-origin http(s) URL.', code: 'INVALID_RETURN_URL' },
        { status: 400 }
      );
    }
    const returnUrl = sanitizedReturn.returnUrl;

    if (purpose !== undefined && purpose !== 'hostel_fee') {
      return NextResponse.json(
        { error: 'Unsupported payment purpose: only hostel_fee rent ledger payments are permitted.' },
        { status: 400 }
      );
    }
    if (!feeId || !UUID_RE.test(feeId)) {
      return NextResponse.json({ error: 'Valid student fee_id UUID is required' }, { status: 400 });
    }

    const baseUrl = (deps.getBaseUrl ?? resolveYoupiBaseUrl)();
    if (!baseUrl) {
      return NextResponse.json(
        { error: 'YouPI payment gateway base URL is not configured', code: 'YOUPI_BASE_URL_MISSING' },
        { status: 503 }
      );
    }

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();

    const { data: fee, error: feeErr } = await serviceClient
      .from('student_fees')
      .select('id, student_id, allocation_id, hostel_id, month_year, amount_due, amount, status, due_date')
      .eq('id', feeId)
      .maybeSingle();

    if (feeErr) {
      return NextResponse.json({ error: 'Failed to inspect fee record' }, { status: 500 });
    }
    if (!fee) {
      return NextResponse.json({ error: 'Hostel fee record not found' }, { status: 404 });
    }

    const callerIdentity = await resolveCallerMatchesStudent(serviceClient, authUser.id, fee.student_id);
    if (!callerIdentity.matched) {
      return NextResponse.json(
        { error: 'Forbidden: You are not authorized to pay this fee' },
        { status: 403 }
      );
    }

    if (fee.status === 'cancelled') {
      return NextResponse.json({ error: 'Cannot initiate payment for a cancelled fee' }, { status: 400 });
    }
    if (fee.status === 'paid') {
      return NextResponse.json({ error: 'This hostel fee is already paid' }, { status: 400 });
    }
    if (String(fee.month_year || '').trim().toLowerCase() === 'deposit') {
      return NextResponse.json(
        { error: 'Security deposits are settled separately and excluded from online rent checkout.' },
        { status: 400 }
      );
    }

    let authoritativeTotalPaise: bigint;
    try {
      authoritativeTotalPaise = resolvePositiveAmountPaise(fee.amount_due, fee.amount);
    } catch {
      return NextResponse.json({ error: 'Hostel fee has invalid amount format' }, { status: 400 });
    }
    if (authoritativeTotalPaise <= 0n) {
      return NextResponse.json(
        { error: 'Hostel fee has non-positive amount', code: 'NON_POSITIVE_FEE_AMOUNT' },
        { status: 400 }
      );
    }

    const { data: existingPayments, error: existingErr } = await serviceClient
      .from('payments')
      .select('id, amount, amount_paid, amount_paise, status, payment_status, payment_mode')
      .or(`student_fees_id.eq.${feeId},fee_id.eq.${feeId}`);

    if (existingErr) {
      return NextResponse.json({ error: 'Failed to check existing payment ledger' }, { status: 500 });
    }

    let collectedPaise = 0n;
    for (const row of existingPayments || []) {
      if (!isCollectedPayment(row)) continue;
      if (row.amount_paise !== null && row.amount_paise !== undefined) {
        collectedPaise += BigInt(row.amount_paise);
      } else {
        collectedPaise += resolvePositiveAmountPaise(row.amount_paid, row.amount);
      }
    }

    const remainingPaise = authoritativeTotalPaise - collectedPaise;
    if (remainingPaise <= 0n) {
      return NextResponse.json(
        { error: 'Fee is already fully settled; overpayment prevented', code: 'FEE_ALREADY_SETTLED' },
        { status: 400 }
      );
    }

    const existingGatewayIds = ((existingPayments || []) as Array<Record<string, unknown>>)
      .filter((r) => r.payment_mode === 'gateway' && r.id)
      .map((r) => String(r.id));
    if (existingGatewayIds.length > 0) {
      try {
        const { data: utrHoldLogs } = await serviceClient
          .from('payment_gateway_audit_logs')
          .select('payment_id')
          .in('payment_id', existingGatewayIds)
          .eq('action', 'STUDENT_UTR_SUBMITTED')
          .limit(1);
        const submittedHold = Array.isArray(utrHoldLogs) ? utrHoldLogs[0] : null;
        if (submittedHold?.payment_id) {
          return NextResponse.json(
            {
              error:
                'A UTR reference has already been submitted on a previous payment attempt for this fee and is awaiting verification.',
              code: 'LATE_PAYMENT_EVIDENCE_PENDING_VERIFICATION',
              conflict_type: 'LATE_UTR_HOLD',
              active_payment_id: String(submittedHold.payment_id),
            },
            { status: 409 }
          );
        }
      } catch {
        // Non-fatal in minimal test mocks without audit table
      }
    }

    // Never trust client merchantId / hostelId / ownerId — resolve exclusively from fee.hostel_id
    const runtime = await resolveHostelYoupiRuntimeConfig(serviceClient, fee.hostel_id);
    const adapter = (deps.buildAdapter ?? ((r) => makeDefaultAdapter(r, baseUrl)))(runtime);
    if (!adapter.isEnabled()) {
      return NextResponse.json(
        { error: 'YouPI gateway adapter is inactive or unconfigured for this hostel', code: 'YOUPI_ADAPTER_DISABLED' },
        { status: 503 }
      );
    }

    const suppliedIdem =
      req.headers.get('idempotency-key')?.trim() ||
      (typeof body?.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '');
    const idempotencyKey =
      suppliedIdem || `sk_${feeId.slice(0, 8)}_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const trackingOrderId = `SK_${feeId.slice(0, 8).toUpperCase()}_${Date.now().toString(36).toUpperCase()}_${randomBytes(3).toString('hex').toUpperCase()}`;

    const { data: initRes, error: initErr } = await serviceClient.rpc(
      'init_youpi_gateway_payment_order',
      {
        p_fee_id: feeId,
        p_tracking_order_id: trackingOrderId,
        p_idempotency_key: idempotencyKey,
        p_amount_paise: remainingPaise.toString(),
        p_client_channel: clientChannel,
        p_hostel_account_id: runtime.hostelAccountId,
        p_notes: `YouPI V2 order initialized (${clientChannel})`,
      }
    );

    if (initErr) {
      console.error('[YouPI:create-order] Reservation RPC error:', initErr.message);
      return NextResponse.json(
        { error: initErr.message || 'Failed to reserve gateway payment order' },
        { status: 409 }
      );
    }

    if (!initRes || initRes.success !== true) {
      return NextResponse.json(
        {
          error: initRes?.error || 'An active payment session is already in progress for this fee',
          conflict_type: initRes?.conflict_type,
          active_payment_id: initRes?.active_payment_id,
          active_order_id: initRes?.active_order_id,
        },
        { status: 409 }
      );
    }

    const paymentId = String(initRes.payment_id);
    const activeMerchantOrderId = String(initRes.reference_number || trackingOrderId);

    // If replayed idempotently and external ord_* was already created, return status directly or recover via persisted state
    if (initRes.idempotent_replay === true && initRes.gateway_order_id && initRes.gateway_attempt_id) {
      const statusRes = await adapter.getOrderStatusByMerchantOrderV2(activeMerchantOrderId);
      if (statusRes.accepted && statusRes.order) {
        return NextResponse.json(
          buildClientOrderResponse({
            paymentId,
            feeId,
            trackingOrderId: activeMerchantOrderId,
            youpiOrder: statusRes.order,
            amountPaise: remainingPaise,
            clientChannel,
            idempotentReplay: true,
          })
        );
      }
      return NextResponse.json({
        paymentId,
        feeId,
        paymentOrderId: String(initRes.gateway_order_id),
        merchantOrderId: activeMerchantOrderId,
        attemptId: String(initRes.gateway_attempt_id),
        provider: 'youpi',
        status: String(initRes.status || 'pending'),
        gatewayStatus: String(initRes.gateway_status || 'PENDING'),
        settlementState: String(initRes.gateway_settlement_state || 'NOT_RECONCILED'),
        reservationHeld: Boolean(initRes.gateway_reservation_held),
        isUncertain: Boolean(initRes.gateway_is_uncertain),
        amount: paiseBigIntToFixedRupeesString(remainingPaise),
        amountPaise: remainingPaise.toString(),
        currency: 'INR',
        clientChannel,
        idempotentReplay: true,
      });
    }

    const youpiRes = await adapter.createOrderV2({
      merchantOrderId: activeMerchantOrderId,
      amountPaise: remainingPaise,
      currency: 'INR',
      clientChannel,
      receivingAccountId: runtime.externalReceivingAccountId,
      idempotencyKey,
      returnUrl,
      customer: {
        studentId: fee.student_id,
        hostelId: fee.hostel_id,
        email: callerIdentity.studentEmail || authUser.email || null,
        phoneNumber: callerIdentity.studentPhone || null,
      },
      metadata: {
        staykoshPaymentId: paymentId,
        feeId,
        hostelId: fee.hostel_id,
      },
    });

    if (youpiRes.outcome === 'definitive_rejection') {
      const { data: failRes, error: failErr } = await serviceClient.rpc('apply_youpi_gateway_progress_state', {
        p_order_id: activeMerchantOrderId,
        p_gateway_status: 'FAILED',
        p_settlement_state: 'NOT_RECONCILED',
        p_reservation_held: false,
        p_external_merchant_id: runtime.externalMerchantId,
        p_amount_paise: remainingPaise.toString(),
        p_currency: 'INR',
        p_notes: `YouPI definitively rejected create-order (${youpiRes.errorCode || youpiRes.httpStatus})`,
        p_actor_type: 'SYSTEM',
      });
      if (failErr || !failRes || failRes.success !== true) {
        console.error('[YouPI:create-order] Failed to persist definitive_rejection state:', failErr?.message);
        return NextResponse.json(
          {
            error: 'Gateway rejected order creation and failed to update local reservation state',
            code: 'RESERVATION_RELEASE_FAILED',
            paymentId,
            merchantOrderId: activeMerchantOrderId,
          },
          { status: 500 }
        );
      }
      if (failRes.ignored_regression) {
        return NextResponse.json(
          {
            error: 'Order holds an active verification reservation and was kept held safely',
            code: 'RESERVATION_HELD_PENDING_VERIFICATION',
            recoverable: true,
            paymentId,
            merchantOrderId: activeMerchantOrderId,
            reservationHeld: true,
          },
          { status: 409 }
        );
      }
      return NextResponse.json(
        { error: youpiRes.message || 'YouPI rejected payment order creation', code: youpiRes.errorCode },
        { status: youpiRes.httpStatus === 400 ? 400 : 502 }
      );
    }

    if (!youpiRes.accepted || !youpiRes.order) {
      // Network timeout / 5xx / malformed response MUST retain reservation as uncertain.
      // Only sanitized diagnostic scalars are written to the internal audit note (never returned to students).
      let diagSummary = '';
      try {
        if (youpiRes.diagnostics) {
          diagSummary = ` | ${formatYoupiDiagnosticsSummary(youpiRes.diagnostics)}`;
        }
      } catch {
        diagSummary = '';
      }
      const { data: holdRes, error: holdErr } = await serviceClient.rpc('apply_youpi_gateway_progress_state', {
        p_order_id: activeMerchantOrderId,
        p_gateway_status: 'PENDING_VERIFICATION',
        p_settlement_state: 'NOT_RECONCILED',
        p_reservation_held: true,
        p_external_merchant_id: runtime.externalMerchantId,
        p_amount_paise: remainingPaise.toString(),
        p_currency: 'INR',
        p_notes: `[AMBIGUOUS CREATE-ORDER: ${youpiRes.errorCode || youpiRes.httpStatus}${diagSummary}] Reservation held pending status sync.`,
        p_actor_type: 'SYSTEM',
      });
      if (holdErr || !holdRes || holdRes.success !== true) {
        console.error('[YouPI:create-order] Failed to persist PENDING_VERIFICATION hold:', holdErr?.message);
        return NextResponse.json(
          {
            error: 'Gateway outcome uncertain and failed to record local verification hold',
            code: 'RESERVATION_HOLD_PERSIST_FAILED',
            paymentId,
            merchantOrderId: activeMerchantOrderId,
          },
          { status: 500 }
        );
      }
      return NextResponse.json(
        {
          error:
            'YouPI create-order outcome is uncertain. Your reservation is retained safely pending verification.',
          code: youpiRes.errorCode || 'AMBIGUOUS_GATEWAY_RESPONSE',
          recoverable: true,
          paymentId,
          merchantOrderId: activeMerchantOrderId,
        },
        { status: youpiRes.httpStatus === 408 ? 504 : 502 }
      );
    }

    const order = youpiRes.order;
    const { error: attachErr } = await serviceClient.rpc('attach_youpi_gateway_order_and_attempt', {
      p_payment_id: paymentId,
      p_external_order_id: order.paymentOrderId,
      p_external_attempt_id: order.attemptId || order.activeAttempt?.attemptId || `att_fallback_${paymentId.slice(0, 8)}`,
      p_attempt_number: order.activeAttempt?.attemptNumber ?? 1,
      p_upi_tr_ref: order.activeAttempt?.upiTrRef || null,
      p_payee_vpa: order.activeAttempt?.payeeVpa || runtime.payeeVpa,
      p_client_channel: clientChannel,
      p_gateway_status: order.status,
      p_expires_at: order.expiresAt,
      p_notes: `YouPI order ${order.paymentOrderId} active attempt attached`,
    });

    if (attachErr) {
      console.error('[YouPI:create-order] Critical error attaching external order reference:', attachErr.message);
      const { error: holdErr } = await serviceClient.rpc('apply_youpi_gateway_progress_state', {
        p_order_id: activeMerchantOrderId,
        p_gateway_status: 'PENDING_VERIFICATION',
        p_settlement_state: 'NOT_RECONCILED',
        p_reservation_held: true,
        p_external_merchant_id: runtime.externalMerchantId,
        p_amount_paise: remainingPaise.toString(),
        p_currency: 'INR',
        p_notes: `Created external YouPI order ${order.paymentOrderId} but attach RPC failed; holding reservation.`,
        p_actor_type: 'SYSTEM',
        p_external_order_id: order.paymentOrderId,
      });
      if (holdErr) {
        console.error('[YouPI:create-order] Failed fallback PENDING_VERIFICATION RPC:', holdErr.message);
      }
      return NextResponse.json(
        {
          error: 'Payment order was created with YouPI but local attachment requires reconciliation.',
          recoverable: true,
          statePersisted: !holdErr,
          paymentId,
          paymentOrderId: order.paymentOrderId,
          merchantOrderId: activeMerchantOrderId,
        },
        { status: 500 }
      );
    }

    return NextResponse.json(
      buildClientOrderResponse({
        paymentId,
        feeId,
        trackingOrderId: activeMerchantOrderId,
        youpiOrder: order,
        amountPaise: remainingPaise,
        clientChannel,
        idempotentReplay: Boolean(initRes.idempotent_replay || order.idempotentReplay),
      }),
      { status: initRes.idempotent_replay ? 200 : 201 }
    );
  } catch (err: unknown) {
    const handled = handleKnownConfigOrMappingError(err);
    if (handled) return handled;
    console.error('[YouPI:create-order] Unexpected error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error initializing YouPI payment' }, { status: 500 });
  }
}

async function authorizePaymentAccess(
  serviceClient: SupabaseClient,
  authUserId: string,
  payment: StoredGatewayPaymentRow
): Promise<'student' | 'owner' | null> {
  const studentCheck = await resolveCallerMatchesStudent(serviceClient, authUserId, payment.student_id);
  if (studentCheck.matched) return 'student';

  if (payment.hostel_id) {
    const { data: hostel } = await serviceClient
      .from('hostels')
      .select('owner_id')
      .eq('id', payment.hostel_id)
      .maybeSingle();
    if (hostel?.owner_id === authUserId) return 'owner';
  }
  return null;
}

/**
 * Syncs local StayKosh state with an authoritative YouPI order DTO cleanly:
 * - Settles ONLY when `RECONCILED` + `settlementState === 'RECONCILED'` + valid UTR
 * - Preserves reservations on `OBSERVED_SUCCESS`, `PROCESSING`, `PENDING_VERIFICATION`, `MANUAL_REVIEW`
 */
export async function syncStaykoshOrderFromYoupiDto(
  serviceClient: SupabaseClient,
  stored: StoredGatewayPaymentRow,
  remote: YoupiOrderViewDto,
  actorType: 'STATUS_SYNC' | 'VERIFY_ENDPOINT' | 'WEBHOOK',
  webhookMeta?: {
    eventId?: string;
    deliveryId?: string;
    eventVersion?: string;
    settledAt?: string | null;
    timestampNotes?: string | null;
  }
) {
  const remotePaise = BigInt(remote.amountPaise);
  const storedPaise =
    stored.amount_paise !== null && stored.amount_paise !== undefined
      ? BigInt(stored.amount_paise)
      : resolvePositiveAmountPaise(stored.amount, stored.amount_paid);

  if (stored.external_merchant_id && remote.merchantId !== stored.external_merchant_id) {
    throw new MerchantMappingError('Order merchant identity mismatch', 403, 'MERCHANT_TENANT_MISMATCH');
  }
  if (remotePaise !== storedPaise) {
    const { data: mismatchRes, error: mismatchErr } = await serviceClient.rpc(
      'apply_youpi_gateway_progress_state',
      {
        p_order_id: stored.id,
        p_gateway_status: 'MANUAL_REVIEW',
        p_settlement_state: 'NOT_RECONCILED',
        p_reservation_held: true,
        p_attempt_id: remote.attemptId,
        p_attempt_number: remote.activeAttempt?.attemptNumber ?? null,
        p_external_merchant_id: remote.merchantId,
        p_amount_paise: storedPaise.toString(),
        p_currency: 'INR',
        p_notes: `Amount mismatch detected (${remotePaise.toString()} vs stored ${storedPaise.toString()} paise); held in MANUAL_REVIEW.`,
        p_actor_type: actorType,
        p_external_order_id: remote.paymentOrderId,
      }
    );
    if (mismatchErr || !mismatchRes || mismatchRes.success !== true) {
      throw new Error(mismatchErr?.message || 'Failed to record MANUAL_REVIEW on amount mismatch');
    }
    throw new MerchantMappingError('Order amount mismatch detected; flagged for manual review', 400, 'AMOUNT_MISMATCH');
  }

  if (isAuthoritativeYoupiSettlement(remote.status, remote.settlementState)) {
    const settledAttempt =
      remote.activeAttempt?.utr
        ? remote.activeAttempt
        : (remote.attemptHistory || []).find((a) => Boolean(a.utr));
    const utr = settledAttempt?.utr?.trim() || '';
    if (!utr) {
      const { data: reviewRes, error: reviewErr } = await serviceClient.rpc(
        'apply_youpi_gateway_progress_state',
        {
          p_order_id: stored.gateway_order_id || stored.reference_number || stored.id,
          p_gateway_status: 'MANUAL_REVIEW',
          p_settlement_state: 'NOT_RECONCILED',
          p_reservation_held: true,
          p_attempt_id: remote.attemptId,
          p_attempt_number: remote.activeAttempt?.attemptNumber ?? null,
          p_external_merchant_id: remote.merchantId,
          p_amount_paise: storedPaise.toString(),
          p_currency: 'INR',
          p_notes: 'YouPI reported RECONCILED without UTR; held safely in MANUAL_REVIEW.',
          p_actor_type: actorType,
          p_external_order_id: remote.paymentOrderId,
        }
      );
      if (reviewErr || !reviewRes || reviewRes.success !== true) {
        throw new Error(reviewErr?.message || 'Failed to persist MANUAL_REVIEW for missing settlement UTR');
      }
      return {
        settled: false,
        alreadyProcessed: Boolean(reviewRes.already_processed),
        ignoredRegression: Boolean(reviewRes.ignored_regression),
        delayedOldAttempt: Boolean(reviewRes.delayed_old_attempt_detected),
        gatewayStatus: String(reviewRes.gateway_status || 'MANUAL_REVIEW'),
        localStatus: String(reviewRes.status || 'manual_pending'),
        reservationHeld: Boolean(reviewRes.reservation_held ?? true),
        isUncertain: Boolean(reviewRes.is_uncertain ?? true),
      };
    }

    const { data: settleRes, error: settleErr } = await serviceClient.rpc(
      'settle_youpi_gateway_payment',
      {
        p_order_id: stored.gateway_order_id || stored.reference_number || stored.id,
        p_utr: utr,
        p_amount_paise: remotePaise.toString(),
        p_currency: 'INR',
        p_external_merchant_id: remote.merchantId,
        p_attempt_id: settledAttempt?.attemptId || remote.attemptId,
        p_attempt_number: settledAttempt?.attemptNumber ?? remote.activeAttempt?.attemptNumber ?? null,
        p_provider_event_id: webhookMeta?.eventId || null,
        p_delivery_id: webhookMeta?.deliveryId || null,
        p_event_version: webhookMeta?.eventVersion || '2.0',
        p_settled_at: webhookMeta?.settledAt || remote.reconciledAt || null,
        p_notes: `Authoritatively reconciled via YouPI (${actorType}) [UTR: ${utr}]`,
        p_actor_type: actorType,
        p_external_order_id: remote.paymentOrderId,
      }
    );

    if (settleErr || !settleRes || settleRes.success !== true) {
      throw new Error(settleErr?.message || 'Atomic YouPI settlement RPC failed');
    }

    if (settleRes.post_refund_blocked) {
      return {
        settled: false,
        alreadyProcessed: true,
        ignoredRegression: true,
        postRefundBlocked: true,
        delayedOldAttempt: false,
        gatewayStatus: String(settleRes.gateway_status || stored.gateway_status || 'REFUNDED'),
        localStatus: String(settleRes.status || stored.status || 'refunded'),
        feeStatus: String(settleRes.fee_status || 'pending'),
        reservationHeld: false,
        isUncertain: false,
      };
    }

    if (!settleRes.already_processed) {
      await notifyOwnerPaymentSettled(serviceClient, {
        hostelId: settleRes.hostel_id,
        studentId: settleRes.student_id,
        monthYear: settleRes.month_year,
        amountPaise: remotePaise,
      });
    }

    return {
      settled: true,
      alreadyProcessed: Boolean(settleRes.already_processed),
      overpaymentDetected: Boolean(settleRes.overpayment_detected),
      delayedOldAttempt: Boolean(settleRes.delayed_old_attempt_detected),
      gatewayStatus: 'RECONCILED',
      localStatus: String(settleRes.payment_status || 'completed'),
      feeStatus: String(settleRes.fee_status || 'paid'),
      utr,
      reservationHeld: false,
      isUncertain: false,
    };
  }

  // Non-RECONCILED statuses (`OBSERVED_SUCCESS`, `PROCESSING`, `MANUAL_REVIEW`, `EXPIRED`, `CANCELLED`, `FAILED`, etc.)
  // Fail closed to MANUAL_REVIEW if RECONCILED lacked settlementState=RECONCILED or if reservationHeld is still true.
  const mappedProgress = mapYoupiStatusToStaykoshState(
    remote.status,
    remote.settlementState,
    remote.reservationHeld
  );
  const { data: progRes, error: progErr } = await serviceClient.rpc(
    'apply_youpi_gateway_progress_state',
    {
      p_order_id: stored.gateway_order_id || stored.reference_number || stored.id,
      p_gateway_status: mappedProgress.gatewayStatus,
      p_settlement_state: mappedProgress.settlementState,
      p_reservation_held: Boolean(remote.reservationHeld || mappedProgress.reservationHeld),
      p_attempt_id: remote.attemptId,
      p_attempt_number: remote.activeAttempt?.attemptNumber ?? null,
      p_utr: remote.activeAttempt?.utr || null,
      p_external_merchant_id: remote.merchantId,
      p_amount_paise: remotePaise.toString(),
      p_currency: 'INR',
      p_provider_event_id: webhookMeta?.eventId || null,
      p_delivery_id: webhookMeta?.deliveryId || null,
      p_event_version: webhookMeta?.eventVersion || '2.0',
      p_notes:
        remote.status === 'OBSERVED_SUCCESS'
          ? 'Observer detected UPI credit (OBSERVED_SUCCESS); awaiting authoritative reconciliation (reservation held).'
          : `YouPI status synchronized: ${remote.status}`,
      p_actor_type: actorType,
      p_external_order_id: remote.paymentOrderId,
    }
  );

  if (progErr || !progRes || progRes.success !== true) {
    throw new Error(progErr?.message || 'Progress state update failed');
  }

  return {
    settled: false,
    alreadyProcessed: Boolean(progRes.already_processed),
    ignoredRegression: Boolean(progRes.ignored_regression),
    delayedOldAttempt: Boolean(progRes.delayed_old_attempt_detected),
    gatewayStatus: String(progRes.gateway_status || remote.status),
    localStatus: String(
      progRes.status ||
        mapYoupiStatusToStaykoshState(remote.status, remote.settlementState, remote.reservationHeld).localStatus
    ),
    reservationHeld: Boolean(progRes.reservation_held ?? remote.reservationHeld),
    isUncertain: Boolean(progRes.is_uncertain ?? remote.isUncertain),
  };
}

/**
 * GET /api/payments/youpi/orders/[orderId]/status
 * Authenticated status inspection (and optional `?sync=true` active poll to YouPI V2).
 */
export async function handleYoupiGetOrderStatus(
  req: NextRequest,
  orderIdParam: string,
  deps: YoupiRouteDeps = {}
): Promise<NextResponse> {
  try {
    const authUser = await (deps.getAuthUser ?? getAuthenticatedUserDefault)(req);
    if (!authUser) {
      return NextResponse.json({ error: 'Unauthorized: Authentication required' }, { status: 401 });
    }

    const orderKey = orderIdParam?.trim();
    if (!orderKey) {
      return NextResponse.json({ error: 'Missing payment order identifier' }, { status: 400 });
    }

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();
    const stored = await findStoredYoupiPayment(serviceClient, orderKey);
    if (!stored) {
      return NextResponse.json({ error: 'Payment order not found' }, { status: 404 });
    }

    const role = await authorizePaymentAccess(serviceClient, authUser.id, stored);
    if (!role) {
      return NextResponse.json({ error: 'Forbidden: You cannot inspect this payment order' }, { status: 403 });
    }
    if (stored.payment_mode !== 'gateway' || stored.gateway_provider !== 'youpi') {
      return NextResponse.json(
        { error: 'Payment record is not managed by YouPI gateway', code: 'INVALID_PAYMENT_MODE_OR_PROVIDER' },
        { status: 403 }
      );
    }

    const wantsSync = new URL(req.url).searchParams.get('sync') !== 'false';
    const gatewayEnabled = (deps.isGatewayEnabled ?? isPaymentGatewayEnabled)();
    const baseUrl = (deps.getBaseUrl ?? resolveYoupiBaseUrl)();

    if (wantsSync && gatewayEnabled && baseUrl && stored.hostel_id && stored.gateway_provider === 'youpi') {
      let runtime: HostelYoupiRuntimeConfig | null = null;
      try {
        runtime = await resolveHostelYoupiRuntimeConfig(serviceClient, stored.hostel_id, {
          allowInactiveAccount: true,
        });
      } catch (runtimeErr) {
        if (
          !(runtimeErr instanceof MerchantMappingError) ||
          (runtimeErr.code !== 'MERCHANT_MAPPING_INACTIVE' &&
            runtimeErr.code !== 'MERCHANT_MAPPING_NOT_CONFIGURED')
        ) {
          throw runtimeErr;
        }
      }
      if (runtime) {
        const adapter = (deps.buildAdapter ?? ((r) => makeDefaultAdapter(r, baseUrl)))(runtime);
        let lookup =
          stored.gateway_order_id && stored.gateway_order_id !== stored.reference_number
            ? await adapter.getOrderStatusV2(stored.gateway_order_id)
            : await adapter.getOrderStatusByMerchantOrderV2(stored.reference_number || stored.id);

        if (
          lookup.accepted &&
          lookup.order &&
          lookup.order.externalProvider === 'CASHFREE_PG' &&
          lookup.order.status !== 'RECONCILED'
        ) {
          const syncRes = await adapter.syncOrderWithProviderV2(lookup.order.paymentOrderId);
          if (syncRes.ok && syncRes.order) {
            lookup = { ...lookup, order: syncRes.order };
          }
        }

        if (lookup.accepted && lookup.order) {
          const syncOutcome = await syncStaykoshOrderFromYoupiDto(
            serviceClient,
            stored,
            lookup.order,
            'STATUS_SYNC'
          );
          const localPaise =
            stored.amount_paise !== null && stored.amount_paise !== undefined
              ? BigInt(stored.amount_paise)
              : resolvePositiveAmountPaise(stored.amount, stored.amount_paid);
          const crossCheckMap = await loadStudentUtrCrossCheckForPayments(serviceClient, [
            {
              paymentId: stored.id,
              hostelId: stored.hostel_id,
              amountPaise: localPaise,
              gatewayStatus: syncOutcome.gatewayStatus,
              gatewaySettlementState: lookup.order.settlementState,
            },
          ]);
          const smsCrossVerification = crossCheckMap.get(stored.id) ?? null;
          const hasLateCrossHold = Boolean(
            smsCrossVerification &&
              ['WAITING_FOR_SMS', 'SMS_MATCHED', 'SMS_MISSING_UTR', 'UTR_MISMATCH'].includes(
                smsCrossVerification.status
              )
          );
          return NextResponse.json({
            paymentId: stored.id,
            feeId: stored.student_fees_id || stored.fee_id,
            paymentOrderId: lookup.order.paymentOrderId,
            merchantOrderId: lookup.order.merchantOrderId,
            attemptId: lookup.order.attemptId,
            attemptNumber: lookup.order.activeAttempt?.attemptNumber ?? stored.gateway_attempt_number ?? 1,
            status: syncOutcome.localStatus,
            gatewayStatus: syncOutcome.gatewayStatus,
            settlementState: lookup.order.settlementState,
            settled: syncOutcome.settled,
            alreadyProcessed: syncOutcome.alreadyProcessed,
            reservationHeld: syncOutcome.reservationHeld,
            isUncertain: syncOutcome.isUncertain,
            awaitingReconciliation: hasLateCrossHold || lookup.order.awaitingReconciliation,
            canRetry: !hasLateCrossHold && !syncOutcome.isUncertain && lookup.order.canRetry,
            canCancel: lookup.order.canCancel,
            amount: lookup.order.amount,
            amountPaise: lookup.order.amountPaise,
            currency: 'INR',
            upiUri: lookup.order.status === 'PENDING' || lookup.order.status === 'INITIATED' ? lookup.order.upiUri : null,
            upiTrRef: lookup.order.activeAttempt?.upiTrRef || stored.gateway_upi_tr_ref || null,
            payeeName: lookup.order.payeeName ?? runtime.payeeName ?? null,
            payeeVpa: lookup.order.activeAttempt?.payeeVpa ?? runtime.payeeVpa ?? null,
            utr: syncOutcome.utr || lookup.order.activeAttempt?.utr || stored.gateway_utr || null,
            smsCrossVerification,
            failureReason: lookup.order.activeAttempt?.failureReason || stored.gateway_last_error || null,
            checkoutUrl: lookup.order.checkoutUrl,
            ...(lookup.order.externalProvider ? { externalProvider: lookup.order.externalProvider } : {}),
            ...(lookup.order.providerPaymentLinks ? { providerPaymentLinks: lookup.order.providerPaymentLinks } : {}),
            expiresAt: lookup.order.expiresAt,
            reconciledAt: lookup.order.reconciledAt,
          });
        }
      }
    }

    const localPaise =
      stored.amount_paise !== null && stored.amount_paise !== undefined
        ? BigInt(stored.amount_paise)
        : resolvePositiveAmountPaise(stored.amount, stored.amount_paid);
    const crossCheckMap = await loadStudentUtrCrossCheckForPayments(serviceClient, [
      {
        paymentId: stored.id,
        hostelId: stored.hostel_id,
        amountPaise: localPaise,
        gatewayStatus: stored.gateway_status,
        gatewaySettlementState: stored.gateway_settlement_state,
      },
    ]);
    const smsCrossVerification = crossCheckMap.get(stored.id) ?? null;
    const hasLateCrossHold = Boolean(
      smsCrossVerification &&
        ['WAITING_FOR_SMS', 'SMS_MATCHED', 'SMS_MISSING_UTR', 'UTR_MISMATCH'].includes(
          smsCrossVerification.status
        )
    );

    return NextResponse.json({
      paymentId: stored.id,
      feeId: stored.student_fees_id || stored.fee_id,
      paymentOrderId: stored.gateway_order_id,
      merchantOrderId: stored.reference_number,
      attemptId: stored.gateway_attempt_id,
      attemptNumber: stored.gateway_attempt_number ?? 1,
      status: stored.payment_status || stored.status,
      gatewayStatus: stored.gateway_status,
      settlementState: stored.gateway_settlement_state || 'NOT_RECONCILED',
      settled:
        (stored.status === 'completed' || stored.status === 'verified') &&
        stored.gateway_status === 'RECONCILED',
      reservationHeld: Boolean(stored.gateway_reservation_held),
      isUncertain: Boolean(stored.gateway_is_uncertain),
      awaitingReconciliation: hasLateCrossHold || isHoldOrUncertainYoupiStatus(stored.gateway_status),
      canRetry: !hasLateCrossHold && isYoupiRetryPermittedStatus(stored.gateway_status),
      amount: paiseBigIntToFixedRupeesString(localPaise),
      amountPaise: localPaise.toString(),
      currency: 'INR',
      upiTrRef: stored.gateway_upi_tr_ref || null,
      utr: stored.gateway_utr || stored.gateway_payment_id || null,
      smsCrossVerification,
      failureReason: stored.gateway_last_error || null,
      expiresAt: stored.gateway_expires_at,
      reconciledAt: stored.gateway_reconciled_at || null,
    });
  } catch (err: unknown) {
    const handled = handleKnownConfigOrMappingError(err);
    if (handled) return handled;
    console.error('[YouPI:status] Unexpected error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error checking payment status' }, { status: 500 });
  }
}

/**
 * POST /api/payments/verify wrapper for YouPI V2: polls YouPI order status
 * and settles ONLY when YouPI reports authoritative `RECONCILED`.
 */
export async function handleYoupiVerifyPayment(
  req: NextRequest,
  deps: YoupiRouteDeps = {}
): Promise<NextResponse> {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
  }
  const orderId = typeof body?.order_id === 'string' ? body.order_id.trim() : '';
  if (!orderId) {
    return NextResponse.json({ error: 'Missing required order_id' }, { status: 400 });
  }
  const gatewayEnabled = (deps.isGatewayEnabled ?? isPaymentGatewayEnabled)();
  if (!gatewayEnabled) {
    return NextResponse.json(
      { error: 'Online payment gateway is disabled.', gateway_enabled: false },
      { status: 503 }
    );
  }
  return handleYoupiGetOrderStatus(
    new NextRequest(`${req.url.split('?')[0]}?sync=true`, { headers: req.headers }),
    orderId,
    deps
  );
}

/**
 * POST /api/payments/youpi/orders/[orderId]/customer-submitted
 * Records customer "I Have Paid" action -> moves YouPI/StayKosh to `PROCESSING` (`reservationHeld = true`)
 * so in-flight payments are never expired silently.
 */
export async function handleYoupiCustomerSubmitted(
  req: NextRequest,
  orderIdParam: string,
  deps: YoupiRouteDeps = {}
): Promise<NextResponse> {
  try {
    if (!(deps.isGatewayEnabled ?? isPaymentGatewayEnabled)()) {
      return NextResponse.json({ error: 'Online payment gateway is disabled.', gateway_enabled: false }, { status: 503 });
    }
    const authUser = await (deps.getAuthUser ?? getAuthenticatedUserDefault)(req);
    if (!authUser) {
      return NextResponse.json({ error: 'Unauthorized: Authentication required' }, { status: 401 });
    }
    const baseUrl = (deps.getBaseUrl ?? resolveYoupiBaseUrl)();
    if (!baseUrl) {
      return NextResponse.json({ error: 'YouPI gateway base URL not configured' }, { status: 503 });
    }

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();
    const stored = await findStoredYoupiPayment(serviceClient, orderIdParam);
    if (!stored || !stored.hostel_id) {
      return NextResponse.json({ error: 'Payment order not found' }, { status: 404 });
    }

    const identity = await resolveCallerMatchesStudent(serviceClient, authUser.id, stored.student_id);
    if (!identity.matched) {
      return NextResponse.json({ error: 'Forbidden: Only the paying student may submit payment completion' }, { status: 403 });
    }
    if (stored.payment_mode !== 'gateway' || stored.gateway_provider !== 'youpi') {
      return NextResponse.json(
        { error: 'Payment record is not managed by YouPI gateway', code: 'INVALID_PAYMENT_MODE_OR_PROVIDER' },
        { status: 403 }
      );
    }

    let body: Record<string, unknown> = {};
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }

    const hasExplicitUtr =
      Object.prototype.hasOwnProperty.call(body, 'utr') || body.requireUtr === true;
    let utr: string | null = null;
    if (hasExplicitUtr) {
      const validated = validateStudentUtrInput(typeof body.utr === 'string' ? body.utr : '');
      if (!validated.valid) {
        return NextResponse.json(
          { error: validated.error, code: 'INVALID_UTR_FORMAT' },
          { status: 400 }
        );
      }
      utr = validated.normalized;
    }

    const currentGwStatus = String(stored.gateway_status || '').toUpperCase();
    const expiredRefMs = Date.parse(String(stored.gateway_expires_at || stored.created_at || ''));
    const isWithinExpiredRecoveryWindow =
      currentGwStatus === 'EXPIRED' &&
      Boolean(hasExplicitUtr && utr) &&
      Number.isFinite(expiredRefMs) &&
      Date.now() - expiredRefMs <= 48 * 60 * 60 * 1000 &&
      Date.now() >= expiredRefMs - 120_000;

    if (
      ['RECONCILED', 'REFUNDED', 'REFUND_PENDING', 'FAILED', 'CANCELLED'].includes(currentGwStatus) ||
      (currentGwStatus === 'EXPIRED' && !isWithinExpiredRecoveryWindow)
    ) {
      return NextResponse.json(
        {
          error: `Payment order in ${currentGwStatus} state cannot accept payment completion submissions.`,
          code: 'ORDER_NOT_ACCEPTING_SUBMISSION',
        },
        { status: 409 }
      );
    }

    const payerVpa = typeof body.payerVpa === 'string' && body.payerVpa.trim() ? body.payerVpa.trim().toLowerCase() : null;
    const clientChannel = normalizeYoupiClientChannel(
      req.headers.get('x-client-channel') || (body.clientChannel as string | undefined) || stored.client_channel
    );

    const localPaise =
      stored.amount_paise !== null && stored.amount_paise !== undefined
        ? BigInt(stored.amount_paise)
        : resolvePositiveAmountPaise(stored.amount, stored.amount_paid);

    let existingStudentUtr: string | null = null;
    try {
      const { data: existingUtrLog } = await serviceClient
        .from('payment_gateway_audit_logs')
        .select('id, details')
        .eq('payment_id', stored.id)
        .eq('action', 'STUDENT_UTR_SUBMITTED')
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();
      const details = (existingUtrLog?.details as Record<string, unknown> | null) || null;
      if (typeof details?.studentSubmittedUtr === 'string' && details.studentSubmittedUtr.trim()) {
        existingStudentUtr = details.studentSubmittedUtr.trim().toUpperCase();
      }
    } catch {
      // Non-fatal if audit table is absent in minimal mocks
    }

    if (utr && existingStudentUtr) {
      return NextResponse.json(
        {
          error:
            'A UTR / transaction reference has already been submitted for this payment order. Duplicate submissions are prevented.',
          code: 'STUDENT_UTR_ALREADY_SUBMITTED',
        },
        { status: 409 }
      );
    }

    if (utr) {
      const isTerminalPaymentForUtr = (r: Record<string, unknown>) => {
        const st = String(r.status ?? '').trim().toLowerCase();
        const ps = String(r.payment_status ?? '').trim().toLowerCase();
        const gs = String(r.gateway_status ?? '').trim().toUpperCase();
        return (
          ['failed', 'expired', 'cancelled', 'rejected', 'refunded'].includes(st) ||
          ['failed', 'expired', 'cancelled', 'rejected', 'refunded'].includes(ps) ||
          ['FAILED', 'EXPIRED', 'CANCELLED', 'REFUNDED'].includes(gs)
        );
      };
      const isTerminalPaymentForClaim = (r: Record<string, unknown>) => {
        // Keep 'expired' held because late post-expiry UTR submissions remain provisional holds
        const st = String(r.status ?? '').trim().toLowerCase();
        const ps = String(r.payment_status ?? '').trim().toLowerCase();
        const gs = String(r.gateway_status ?? '').trim().toUpperCase();
        return (
          ['failed', 'cancelled', 'rejected', 'refunded'].includes(st) ||
          ['failed', 'cancelled', 'rejected', 'refunded'].includes(ps) ||
          ['FAILED', 'CANCELLED', 'REFUNDED'].includes(gs)
        );
      };

      // Prevent cross-order or cross-student UTR reuse anywhere in StayKosh (unbounded targeted lookup)
      const { data: conflictingPayments } = await serviceClient
        .from('payments')
        .select('id, status, payment_status, gateway_status')
        .eq('gateway_utr', utr);
      const hasPayConflict = ((conflictingPayments || []) as Array<Record<string, unknown>>).some(
        (r) => String(r.id) !== stored.id && !isTerminalPaymentForUtr(r)
      );
      if (hasPayConflict) {
        return NextResponse.json(
          {
            error: 'This UTR / transaction reference is already bound to another payment.',
            code: 'DUPLICATE_UTR_ALREADY_USED',
          },
          { status: 409 }
        );
      }

      const { data: manualRefConflicts } = await serviceClient
        .from('payments')
        .select('id, status, payment_status, gateway_status')
        .eq('reference_number', utr);
      const hasManualConflict = ((manualRefConflicts || []) as Array<Record<string, unknown>>).some(
        (r) => String(r.id) !== stored.id && !isTerminalPaymentForUtr(r)
      );
      if (hasManualConflict) {
        return NextResponse.json(
          {
            error: 'This transaction reference has already been submitted on another fee record.',
            code: 'DUPLICATE_UTR_ALREADY_USED',
          },
          { status: 409 }
        );
      }

      try {
        const { data: obsConflicts } = await serviceClient
          .from('payment_transaction_observations')
          .select('id, matched_payment_id, verification_status')
          .eq('utr_normalized', utr);
        const hasObsConflict = ((obsConflicts || []) as Array<Record<string, unknown>>).some(
          (r) =>
            Boolean(r.matched_payment_id) &&
            String(r.matched_payment_id) !== stored.id &&
            r.verification_status !== 'REJECTED_DUPLICATE_MISMATCH'
        );
        if (hasObsConflict) {
          return NextResponse.json(
            {
              error: 'This UTR / transaction reference has already been consumed by another payment.',
              code: 'DUPLICATE_UTR_ALREADY_USED',
            },
            { status: 409 }
          );
        }
      } catch {
        // Non-fatal in minimal test mocks without observer schema
      }

      try {
        const { data: submittedLogs } = await serviceClient
          .from('payment_gateway_audit_logs')
          .select('payment_id, details')
          .eq('action', 'STUDENT_UTR_SUBMITTED');
        const conflictingClaimIds = Array.from(
          new Set(
            ((submittedLogs || []) as Array<Record<string, unknown>>)
              .filter((log) => {
                const pid = String(log.payment_id || '');
                const details = (log.details as Record<string, unknown> | null) || null;
                const claimedUtr =
                  typeof details?.studentSubmittedUtr === 'string'
                    ? details.studentSubmittedUtr.replace(/[\s-]+/g, '').toUpperCase()
                    : '';
                return Boolean(pid && pid !== stored.id && claimedUtr === utr);
              })
              .map((log) => String(log.payment_id))
          )
        );
        if (conflictingClaimIds.length > 0) {
          const { data: claimedPayments } = await serviceClient
            .from('payments')
            .select('id, status, payment_status, gateway_status')
            .in('id', conflictingClaimIds);
          const hasActiveClaim = ((claimedPayments || []) as Array<Record<string, unknown>>).some(
            (r) => !isTerminalPaymentForClaim(r)
          );
          if (hasActiveClaim || !claimedPayments || claimedPayments.length === 0) {
            return NextResponse.json(
              {
                error: 'This UTR / transaction reference is already claimed by another payment submission.',
                code: 'DUPLICATE_UTR_ALREADY_USED',
              },
              { status: 409 }
            );
          }
        }
      } catch {
        // Non-fatal in minimal test mocks without audit table
      }
    }

    const submittedAtIso = new Date().toISOString();
    const recordStudentUtrAudit = async () => {
      if (!utr) return;
      try {
        await serviceClient.from('payment_gateway_audit_logs').insert({
          payment_id: stored.id,
          fee_id: stored.student_fees_id || stored.fee_id,
          hostel_id: stored.hostel_id,
          provider: 'youpi',
          actor_type: 'CUSTOMER',
          actor_id: stored.student_id,
          action: 'STUDENT_UTR_SUBMITTED',
          previous_status: stored.gateway_status,
          next_status:
            currentGwStatus === 'INITIATED' || currentGwStatus === 'PENDING'
              ? 'PROCESSING'
              : stored.gateway_status,
          external_order_id: stored.gateway_order_id,
          details: {
            studentSubmittedUtr: utr,
            submittedAt: submittedAtIso,
            clientChannel,
            provisionalOnly: true,
            ...(isWithinExpiredRecoveryWindow ? { latePostExpiryEvidence: true } : {}),
          },
        });
      } catch {
        // Non-fatal in minimal test mocks
      }
    };

    const runPostSubmitCrossCheck = async (nextGwStatus: string | null) => {
      if (!utr) return null;
      return reconcileStudentUtrWithHostelObservations(serviceClient, {
        payment: {
          id: stored.id,
          feeId: stored.student_fees_id || stored.fee_id,
          hostelId: stored.hostel_id!,
          studentId: stored.student_id,
          paymentReference: stored.reference_number,
          gatewayOrderId: stored.gateway_order_id,
          amountPaise: localPaise,
          gatewayStatus: nextGwStatus,
          gatewaySettlementState: stored.gateway_settlement_state,
          createdAt: stored.created_at ?? null,
          expiresAt: stored.gateway_expires_at ?? null,
        },
        studentSubmittedUtr: utr,
        submittedAt: submittedAtIso,
      });
    };

    // Safe post-expiry provisional evidence recovery: allows student UTR submission without reactivating expired QR or settling fee
    if (isWithinExpiredRecoveryWindow && utr) {
      await recordStudentUtrAudit();
      const smsCrossVerification = await runPostSubmitCrossCheck(currentGwStatus);
      return NextResponse.json(
        {
          settled: false,
          status: stored.payment_status || stored.status || 'expired',
          gatewayStatus: 'EXPIRED',
          settlementState: stored.gateway_settlement_state || 'NOT_RECONCILED',
          reservationHeld: false,
          isUncertain: false,
          canRetry: false,
          canCancel: false,
          upiUri: null,
          awaitingReconciliation: true,
          latePostExpiryRecovery: true,
          utr: stored.gateway_utr || null,
          smsCrossVerification,
        },
        { status: 202 }
      );
    }

    // If order already moved to PROCESSING/PENDING_VERIFICATION/OBSERVED_SUCCESS without a student UTR,
    // allow adding the student UTR cleanly without repeating a PENDING -> PROCESSING upstream transition.
    if (
      utr &&
      ['PROCESSING', 'PENDING_VERIFICATION', 'OBSERVED_SUCCESS', 'MANUAL_REVIEW'].includes(currentGwStatus)
    ) {
      await recordStudentUtrAudit();
      const smsCrossVerification = await runPostSubmitCrossCheck(currentGwStatus);
      return NextResponse.json({
        settled: false,
        status: stored.payment_status || stored.status || 'pending_verification',
        gatewayStatus: currentGwStatus,
        settlementState: stored.gateway_settlement_state || 'NOT_RECONCILED',
        reservationHeld: true,
        isUncertain: true,
        awaitingReconciliation: true,
        utr: stored.gateway_utr || null,
        smsCrossVerification,
      });
    }

    const runtime = await resolveHostelYoupiRuntimeConfig(serviceClient, stored.hostel_id, {
      allowInactiveAccount: true,
    });
    const adapter = (deps.buildAdapter ?? ((r) => makeDefaultAdapter(r, baseUrl)))(runtime);
    const recovery = await resolveExternalYoupiOrderId(adapter, stored);

    if (!recovery.externalOrderId) {
      if (!recovery.ambiguousFailure) {
        return NextResponse.json(
          { error: 'Unable to locate upstream YouPI payment order for local tracking reference', code: 'EXTERNAL_ORDER_RECOVERY_FAILED' },
          { status: 502 }
        );
      }

      const { data: holdRes, error: holdErr } = await serviceClient.rpc('apply_youpi_gateway_progress_state', {
        p_order_id: stored.gateway_order_id || stored.reference_number || stored.id,
        p_gateway_status: 'PROCESSING',
        p_settlement_state: 'NOT_RECONCILED',
        p_reservation_held: true,
        p_utr: utr,
        p_external_merchant_id: runtime.externalMerchantId,
        p_notes: 'Student reported payment submitted before external order attachment completed; upstream lookup unavailable.',
        p_actor_type: 'CUSTOMER',
      });
      if (holdErr || !holdRes || holdRes.success !== true) {
        return NextResponse.json(
          { error: holdErr?.message || 'Failed to record verification hold safely', code: 'RESERVATION_HOLD_PERSIST_FAILED' },
          { status: 500 }
        );
      }
      await recordStudentUtrAudit();
      const smsCrossVerification = await runPostSubmitCrossCheck(
        String(holdRes.gateway_status || 'PROCESSING')
      );
      return NextResponse.json(
        {
          status: String(holdRes.status || 'pending_verification'),
          gatewayStatus: String(holdRes.gateway_status || 'PROCESSING'),
          reservationHeld: Boolean(holdRes.reservation_held ?? true),
          isUncertain: Boolean(holdRes.is_uncertain ?? true),
          awaitingReconciliation: true,
          smsCrossVerification,
        },
        { status: 202 }
      );
    }

    const actionRes = await adapter.markCustomerSubmittedV2({
      paymentOrderId: recovery.externalOrderId,
      utr,
      payerVpa,
      clientChannel,
      actorId: stored.student_id,
    });

    if (actionRes.outcome === 'definitive_rejection') {
      return NextResponse.json(
        { error: actionRes.message || 'Customer submission rejected by YouPI', code: actionRes.errorCode },
        { status: actionRes.httpStatus }
      );
    }

    if (!actionRes.accepted || !actionRes.order) {
      // Hold locally as PROCESSING even on upstream timeout so browser disconnect/timeout never expires payment
      const { data: holdRes, error: holdErr } = await serviceClient.rpc('apply_youpi_gateway_progress_state', {
        p_order_id: stored.gateway_order_id || stored.reference_number || stored.id,
        p_gateway_status: 'PROCESSING',
        p_settlement_state: 'NOT_RECONCILED',
        p_reservation_held: true,
        p_utr: utr,
        p_external_merchant_id: runtime.externalMerchantId,
        p_notes: 'Student reported payment submitted; upstream YouPI sync pending verification.',
        p_actor_type: 'CUSTOMER',
        p_external_order_id: recovery.externalOrderId,
      });
      if (holdErr || !holdRes || holdRes.success !== true) {
        return NextResponse.json(
          { error: holdErr?.message || 'Failed to record verification hold safely', code: 'RESERVATION_HOLD_PERSIST_FAILED' },
          { status: 500 }
        );
      }
      await recordStudentUtrAudit();
      const smsCrossVerification = await runPostSubmitCrossCheck(
        String(holdRes.gateway_status || 'PROCESSING')
      );
      return NextResponse.json(
        {
          status: String(holdRes.status || 'pending_verification'),
          gatewayStatus: String(holdRes.gateway_status || 'PROCESSING'),
          reservationHeld: Boolean(holdRes.reservation_held ?? true),
          isUncertain: Boolean(holdRes.is_uncertain ?? true),
          awaitingReconciliation: true,
          smsCrossVerification,
        },
        { status: 202 }
      );
    }

    const syncOutcome = await syncStaykoshOrderFromYoupiDto(
      serviceClient,
      stored,
      actionRes.order,
      'STATUS_SYNC'
    );
    await recordStudentUtrAudit();
    const smsCrossVerification = await runPostSubmitCrossCheck(syncOutcome.gatewayStatus);
    return NextResponse.json({
      ...syncOutcome,
      smsCrossVerification,
    });
  } catch (err: unknown) {
    const handled = handleKnownConfigOrMappingError(err);
    if (handled) return handled;
    console.error('[YouPI:customer-submitted] Error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error recording payment submission' }, { status: 500 });
  }
}

/**
 * POST /api/payments/youpi/orders/[orderId]/retry
 * Safely creates a new attempt on YouPI ONLY if the prior attempt is authoritatively FAILED or CANCELLED.
 * Strictly blocks retry for uncertain (`PROCESSING`, `OBSERVED_SUCCESS`, `PENDING_VERIFICATION`, `MANUAL_REVIEW`), `EXPIRED`, or `RECONCILED` orders.
 */
export async function handleYoupiRetryOrder(
  req: NextRequest,
  orderIdParam: string,
  deps: YoupiRouteDeps = {}
): Promise<NextResponse> {
  try {
    if (!(deps.isGatewayEnabled ?? isPaymentGatewayEnabled)()) {
      return NextResponse.json({ error: 'Online payment gateway is disabled.', gateway_enabled: false }, { status: 503 });
    }
    const authUser = await (deps.getAuthUser ?? getAuthenticatedUserDefault)(req);
    if (!authUser) {
      return NextResponse.json({ error: 'Unauthorized: Authentication required' }, { status: 401 });
    }
    const baseUrl = (deps.getBaseUrl ?? resolveYoupiBaseUrl)();
    if (!baseUrl) {
      return NextResponse.json({ error: 'YouPI gateway base URL not configured' }, { status: 503 });
    }

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();
    const stored = await findStoredYoupiPayment(serviceClient, orderIdParam);
    if (!stored || !stored.hostel_id) {
      return NextResponse.json({ error: 'Payment order not found' }, { status: 404 });
    }

    const identity = await resolveCallerMatchesStudent(serviceClient, authUser.id, stored.student_id);
    if (!identity.matched) {
      return NextResponse.json({ error: 'Forbidden: Only the paying student may retry this order' }, { status: 403 });
    }
    if (stored.payment_mode !== 'gateway' || stored.gateway_provider !== 'youpi') {
      return NextResponse.json(
        { error: 'Payment record is not managed by YouPI gateway', code: 'INVALID_PAYMENT_MODE_OR_PROVIDER' },
        { status: 403 }
      );
    }

    if (
      Boolean(stored.gateway_is_uncertain) ||
      Boolean(stored.gateway_reservation_held) ||
      !isYoupiRetryPermittedStatus(stored.gateway_status)
    ) {
      return NextResponse.json(
        {
          error: `Retry blocked while payment order is in status ${stored.gateway_status || stored.status}`,
          code: 'UNSAFE_RETRY_BLOCKED',
          gatewayStatus: stored.gateway_status,
          reservationHeld: Boolean(stored.gateway_reservation_held),
        },
        { status: 409 }
      );
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const clientChannel = normalizeYoupiClientChannel(
      req.headers.get('x-client-channel') || (body.clientChannel as string | undefined) || stored.client_channel
    );
    const idempotencyKey =
      req.headers.get('idempotency-key')?.trim() ||
      `sk_retry_${stored.id.slice(0, 8)}_${Date.now()}_${randomBytes(3).toString('hex')}`;

    const runtime = await resolveHostelYoupiRuntimeConfig(serviceClient, stored.hostel_id, {
      allowInactiveAccount: true,
    });
    const adapter = (deps.buildAdapter ?? ((r) => makeDefaultAdapter(r, baseUrl)))(runtime);
    const recovery = await resolveExternalYoupiOrderId(adapter, stored);
    if (!recovery.externalOrderId) {
      return NextResponse.json(
        { error: 'External YouPI order reference is unattached and could not be recovered for retry', code: 'EXTERNAL_ORDER_RECOVERY_FAILED' },
        { status: 502 }
      );
    }

    const retryRes = await adapter.retryAttemptV2({
      paymentOrderId: recovery.externalOrderId,
      clientChannel,
      idempotencyKey,
    });

    if (!retryRes.accepted || !retryRes.order) {
      return NextResponse.json(
        { error: retryRes.message || 'Retry rejected or temporarily unavailable', code: retryRes.errorCode },
        { status: retryRes.httpStatus === 409 ? 409 : 502 }
      );
    }

    const order = retryRes.order;
    const { error: attachErr } = await serviceClient.rpc('attach_youpi_gateway_order_and_attempt', {
      p_payment_id: stored.id,
      p_external_order_id: order.paymentOrderId,
      p_external_attempt_id: order.attemptId || order.activeAttempt?.attemptId || `att_retry_${Date.now()}`,
      p_attempt_number: order.activeAttempt?.attemptNumber ?? Number(stored.gateway_attempt_number || 1) + 1,
      p_upi_tr_ref: order.activeAttempt?.upiTrRef || null,
      p_payee_vpa: order.activeAttempt?.payeeVpa || runtime.payeeVpa,
      p_client_channel: clientChannel,
      p_gateway_status: order.status,
      p_expires_at: order.expiresAt,
      p_notes: `Retry attempt #${order.activeAttempt?.attemptNumber ?? '?'} attached cleanly`,
    });

    if (attachErr) {
      return NextResponse.json(
        { error: attachErr.message || 'Failed to record retry attempt cleanly' },
        { status: 409 }
      );
    }

    const storedPaise =
      stored.amount_paise !== null && stored.amount_paise !== undefined
        ? BigInt(stored.amount_paise)
        : resolvePositiveAmountPaise(stored.amount, stored.amount_paid);

    return NextResponse.json(
      buildClientOrderResponse({
        paymentId: stored.id,
        feeId: stored.student_fees_id || stored.fee_id || '',
        trackingOrderId: stored.reference_number || order.merchantOrderId,
        youpiOrder: order,
        amountPaise: storedPaise,
        clientChannel,
        idempotentReplay: Boolean(order.idempotentReplay),
      }),
      { status: 201 }
    );
  } catch (err: unknown) {
    const handled = handleKnownConfigOrMappingError(err);
    if (handled) return handled;
    console.error('[YouPI:retry] Error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error retrying payment' }, { status: 500 });
  }
}

/**
 * POST /api/payments/youpi/orders/[orderId]/cancel
 * Explicit cancel only from INITIATED or PENDING. Never releases uncertain reservations.
 */
export async function handleYoupiCancelOrder(
  req: NextRequest,
  orderIdParam: string,
  deps: YoupiRouteDeps = {}
): Promise<NextResponse> {
  try {
    if (!(deps.isGatewayEnabled ?? isPaymentGatewayEnabled)()) {
      return NextResponse.json({ error: 'Online payment gateway is disabled.', gateway_enabled: false }, { status: 503 });
    }
    const authUser = await (deps.getAuthUser ?? getAuthenticatedUserDefault)(req);
    if (!authUser) {
      return NextResponse.json({ error: 'Unauthorized: Authentication required' }, { status: 401 });
    }
    const baseUrl = (deps.getBaseUrl ?? resolveYoupiBaseUrl)();
    if (!baseUrl) {
      return NextResponse.json({ error: 'YouPI gateway base URL not configured' }, { status: 503 });
    }

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();
    const stored = await findStoredYoupiPayment(serviceClient, orderIdParam);
    if (!stored || !stored.hostel_id) {
      return NextResponse.json({ error: 'Payment order not found' }, { status: 404 });
    }

    const identity = await resolveCallerMatchesStudent(serviceClient, authUser.id, stored.student_id);
    if (!identity.matched) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    if (stored.payment_mode !== 'gateway' || stored.gateway_provider !== 'youpi') {
      return NextResponse.json(
        { error: 'Payment record is not managed by YouPI gateway', code: 'INVALID_PAYMENT_MODE_OR_PROVIDER' },
        { status: 403 }
      );
    }

    if (Boolean(stored.gateway_is_uncertain) || Boolean(stored.gateway_reservation_held)) {
      return NextResponse.json(
        { error: 'Cannot cancel payment while verification is in progress or held.', code: 'CANCEL_BLOCKED_UNCERTAIN' },
        { status: 409 }
      );
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const runtime = await resolveHostelYoupiRuntimeConfig(serviceClient, stored.hostel_id, {
      allowInactiveAccount: true,
    });
    const adapter = (deps.buildAdapter ?? ((r) => makeDefaultAdapter(r, baseUrl)))(runtime);
    const recovery = await resolveExternalYoupiOrderId(adapter, stored);
    if (!recovery.externalOrderId) {
      return NextResponse.json(
        { error: 'External YouPI order reference is unattached and could not be recovered to cancel', code: 'EXTERNAL_ORDER_RECOVERY_FAILED' },
        { status: 502 }
      );
    }

    const cancelRes = await adapter.cancelOrderV2({
      paymentOrderId: recovery.externalOrderId,
      reason: typeof body.reason === 'string' ? body.reason : 'CANCELLED_BY_STUDENT',
    });

    if (!cancelRes.accepted || !cancelRes.order) {
      return NextResponse.json(
        { error: cancelRes.message || 'Unable to cancel order on YouPI', code: cancelRes.errorCode },
        { status: cancelRes.httpStatus === 409 ? 409 : 502 }
      );
    }

    const syncOutcome = await syncStaykoshOrderFromYoupiDto(
      serviceClient,
      stored,
      cancelRes.order,
      'STATUS_SYNC'
    );
    return NextResponse.json(syncOutcome);
  } catch (err: unknown) {
    const handled = handleKnownConfigOrMappingError(err);
    if (handled) return handled;
    console.error('[YouPI:cancel] Error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error cancelling payment' }, { status: 500 });
  }
}

/**
 * POST /api/payments/youpi/webhook
 * Dedicated V2 webhook endpoint:
 * - Verifies HMAC-SHA256 (`t=<unix>,v2=<hex>`) over `${ts}.${rawBody}` on EXACT raw body FIRST
 * - Looks up per-merchant decrypted webhook secret strictly by `X-YouPI-Merchant-Id` header
 * - Validates timestamp window, merchant/hostel/order/attempt/currency/amount consistency
 * - Ensures idempotency (`deliveryId` & `eventId`) & out-of-order anti-regression protection
 * - NEVER marks fee paid on `OBSERVED_SUCCESS`
 * - Settles atomically via `settle_youpi_gateway_payment` ONLY on `RECONCILED`
 */
export async function handleYoupiWebhook(
  req: NextRequest,
  deps: YoupiRouteDeps = {}
): Promise<NextResponse> {
  try {
    if (!(deps.isGatewayEnabled ?? isPaymentGatewayEnabled)()) {
      return NextResponse.json(
        {
          error: 'Online payment gateway is disabled; webhook endpoint is inactive.',
          gateway_enabled: false,
          provider: 'youpi',
        },
        { status: 503 }
      );
    }

    const rawBody = await req.text();
    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();

    const verified = await verifyAndParseYoupiWebhook({
      rawBody,
      headers: req.headers,
      resolveSecretsByMerchantId: (merchantId) =>
        resolveWebhookSecretsByExternalMerchantId(serviceClient, merchantId),
      nowSeconds: deps.nowSeconds ? deps.nowSeconds() : undefined,
    });

    if (!verified.valid) {
      return NextResponse.json(
        { error: verified.error || 'Webhook verification failed', code: verified.code },
        { status: verified.httpStatus }
      );
    }

    const stored = await findStoredYoupiPayment(
      serviceClient,
      verified.paymentOrderId!,
      verified.merchantOrderId!
    );

    if (!stored) {
      return NextResponse.json(
        { error: 'Payment order not found', code: 'ORDER_NOT_FOUND' },
        { status: 404 }
      );
    }

    if (stored.payment_mode !== 'gateway' || stored.gateway_provider !== 'youpi') {
      return NextResponse.json(
        { error: 'Webhook target payment is not a YouPI gateway order', code: 'INVALID_PAYMENT_MODE_OR_PROVIDER' },
        { status: 403 }
      );
    }

    // Verify stored merchant & hostel ownership against verified webhook merchantId
    if (
      !stored.external_merchant_id ||
      stored.external_merchant_id !== verified.merchantId
    ) {
      return NextResponse.json(
        { error: 'Webhook merchant identity does not match stored hostel payment order', code: 'MERCHANT_MISMATCH' },
        { status: 403 }
      );
    }

    if (stored.hostel_id) {
      let mappingQuery = serviceClient
        .from('payment_gateway_hostel_accounts')
        .select('id, external_merchant_id, owner_id')
        .eq('hostel_id', stored.hostel_id)
        .eq('external_merchant_id', verified.merchantId);
      if (stored.gateway_hostel_account_id) {
        mappingQuery = mappingQuery.eq('id', stored.gateway_hostel_account_id);
      }
      const { data: mappingRow } = await mappingQuery.limit(1).maybeSingle();

      if (!mappingRow) {
        return NextResponse.json(
          { error: 'Hostel mapping mismatch for webhook merchant', code: 'HOSTEL_MERCHANT_MISMATCH' },
          { status: 403 }
        );
      }
    }

    const storedPaise =
      stored.amount_paise !== null && stored.amount_paise !== undefined
        ? BigInt(stored.amount_paise)
        : resolvePositiveAmountPaise(stored.amount, stored.amount_paid);

    if (verified.amountPaise !== storedPaise) {
      const { data: mismatchRes, error: mismatchErr } = await serviceClient.rpc(
        'apply_youpi_gateway_progress_state',
        {
          p_order_id: stored.id,
          p_gateway_status: 'MANUAL_REVIEW',
          p_settlement_state: 'NOT_RECONCILED',
          p_reservation_held: true,
          p_attempt_id: verified.attemptId || null,
          p_external_merchant_id: verified.merchantId,
          p_amount_paise: storedPaise.toString(),
          p_currency: 'INR',
          p_provider_event_id: verified.eventId || null,
          p_delivery_id: verified.deliveryId || null,
          p_event_version: verified.eventVersion || '2.0',
          p_notes: `Webhook amount mismatch (${verified.amountPaise?.toString()} vs ${storedPaise.toString()} paise); held in MANUAL_REVIEW.`,
          p_actor_type: 'WEBHOOK',
          p_external_order_id: verified.paymentOrderId || null,
        }
      );
      if (mismatchErr || !mismatchRes || mismatchRes.success !== true) {
        return NextResponse.json(
          { error: mismatchErr?.message || 'Failed to persist amount-mismatch manual review hold', code: 'MANUAL_REVIEW_PERSIST_FAILED' },
          { status: 500 }
        );
      }
      return NextResponse.json(
        { error: 'Webhook amount does not match stored order amount', code: 'AMOUNT_MISMATCH' },
        { status: 400 }
      );
    }

    // Regressive out-of-order check in handler (also enforced atomically inside DB RPCs under lock)
    const nullAttemptFailWhileHeld =
      verified.status === 'FAILED' &&
      !verified.attemptId &&
      (isHoldOrUncertainYoupiStatus(stored.gateway_status) ||
        Boolean(stored.gateway_reservation_held) ||
        Boolean(stored.gateway_is_uncertain));

    if (
      !isAuthoritativeYoupiSettlement(verified.status, verified.settlementState) &&
      stored.gateway_status &&
      verified.status &&
      (isRegressiveYoupiTransition(stored.gateway_status, verified.status) || nullAttemptFailWhileHeld)
    ) {
      const { data: regRes, error: regErr } = await serviceClient.rpc('apply_youpi_gateway_progress_state', {
        p_order_id: stored.id,
        p_gateway_status: verified.status,
        p_settlement_state: verified.settlementState,
        p_reservation_held: verified.reservationHeld ?? false,
        p_attempt_id: verified.attemptId || null,
        p_utr: verified.utr || null,
        p_external_merchant_id: verified.merchantId,
        p_amount_paise: verified.amountPaise!.toString(),
        p_currency: 'INR',
        p_provider_event_id: verified.eventId,
        p_delivery_id: verified.deliveryId,
        p_event_type: verified.event,
        p_event_version: verified.eventVersion,
        p_notes: `Out-of-order event ${verified.event} ignored safely after ${stored.gateway_status}`,
        p_actor_type: 'WEBHOOK',
        p_event_created_at: verified.emittedAt || null,
        p_external_order_id: verified.paymentOrderId || null,
      });
      if (regErr || !regRes || regRes.success !== true) {
        return NextResponse.json(
          { error: regErr?.message || 'Failed to record regressive webhook event safely', code: 'REGRESSION_LOG_FAILED' },
          { status: 500 }
        );
      }
      return NextResponse.json({
        received: true,
        ignored_regression: Boolean(regRes?.ignored_regression ?? true),
        already_processed: Boolean(regRes?.already_processed),
        reservation_held: Boolean(regRes?.reservation_held ?? stored.gateway_reservation_held),
        is_uncertain: Boolean(regRes?.is_uncertain ?? stored.gateway_is_uncertain),
        payment_id: stored.id,
      });
    }

    if (isAuthoritativeYoupiSettlement(verified.status, verified.settlementState)) {
      const { data: settleRes, error: settleErr } = await serviceClient.rpc(
        'settle_youpi_gateway_payment',
        {
          p_order_id: stored.gateway_order_id || stored.reference_number || stored.id,
          p_utr: verified.utr,
          p_amount_paise: verified.amountPaise!.toString(),
          p_currency: 'INR',
          p_external_merchant_id: verified.merchantId,
          p_attempt_id: verified.attemptId || null,
          p_attempt_number: null,
          p_provider_event_id: verified.eventId,
          p_delivery_id: verified.deliveryId,
          p_event_version: verified.eventVersion,
          p_settled_at: verified.settledAt || verified.emittedAt || null,
          p_notes: `Reconciled via YouPI V2 webhook (${verified.deliveryId}) [UTR: ${verified.utr}]`,
          p_actor_type: 'WEBHOOK',
          p_external_order_id: verified.paymentOrderId || null,
        }
      );

      if (settleErr || !settleRes || settleRes.success !== true) {
        return NextResponse.json(
          { error: settleErr?.message || 'Atomic YouPI settlement failed', code: 'SETTLEMENT_FAILED' },
          { status: 500 }
        );
      }

      if (settleRes.post_refund_blocked) {
        return NextResponse.json({
          received: true,
          settled: false,
          already_processed: true,
          ignored_regression: true,
          post_refund_blocked: true,
          payment_id: settleRes.payment_id || stored.id,
          fee_id: settleRes.fee_id || stored.student_fees_id || stored.fee_id,
          payment_status: settleRes.payment_status,
          gateway_status: settleRes.gateway_status,
          fee_status: settleRes.fee_status,
        });
      }

      if (!settleRes.already_processed) {
        await notifyOwnerPaymentSettled(serviceClient, {
          hostelId: settleRes.hostel_id,
          studentId: settleRes.student_id,
          monthYear: settleRes.month_year,
          amountPaise: verified.amountPaise!,
        });
      }

      return NextResponse.json({
        received: true,
        settled: true,
        already_processed: Boolean(settleRes.already_processed),
        overpayment_detected: Boolean(settleRes.overpayment_detected),
        delayed_old_attempt_detected: Boolean(settleRes.delayed_old_attempt_detected),
        payment_id: settleRes.payment_id || stored.id,
        fee_id: settleRes.fee_id || stored.student_fees_id || stored.fee_id,
        payment_status: settleRes.payment_status,
        fee_status: settleRes.fee_status,
      });
    }

    // Non-settling event (`OBSERVED_SUCCESS`, `PROCESSING`, `MANUAL_REVIEW`, `FAILED`, `EXPIRED`, `CANCELLED`, etc.)
    const mappedWebhookProgress =
      verified.mappedState ??
      mapYoupiStatusToStaykoshState(
        verified.status!,
        verified.settlementState,
        verified.reservationHeld
      );
    const { data: progRes, error: progErr } = await serviceClient.rpc(
      'apply_youpi_gateway_progress_state',
      {
        p_order_id: stored.gateway_order_id || stored.reference_number || stored.id,
        p_gateway_status: mappedWebhookProgress.gatewayStatus,
        p_settlement_state: mappedWebhookProgress.settlementState,
        p_reservation_held:
          Boolean(
            verified.reservationHeld ??
            mappedWebhookProgress.reservationHeld
          ),
        p_attempt_id: verified.attemptId || null,
        p_attempt_number: null,
        p_utr: verified.utr || null,
        p_external_merchant_id: verified.merchantId,
        p_amount_paise: verified.amountPaise!.toString(),
        p_currency: 'INR',
        p_provider_event_id: verified.eventId,
        p_delivery_id: verified.deliveryId,
        p_event_type: verified.event,
        p_event_version: verified.eventVersion,
        p_notes: `YouPI V2 event ${verified.event} processed (${verified.deliveryId})`,
        p_actor_type: 'WEBHOOK',
        p_event_created_at: verified.emittedAt || null,
        p_external_order_id: verified.paymentOrderId || null,
      }
    );

    if (progErr || !progRes || progRes.success !== true) {
      return NextResponse.json(
        { error: progErr?.message || 'Failed to persist gateway state', code: 'STATE_UPDATE_FAILED' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      received: true,
      settled: false,
      already_processed: Boolean(progRes.already_processed),
      ignored_regression: Boolean(progRes.ignored_regression),
      delayed_old_attempt_detected: Boolean(progRes.delayed_old_attempt_detected),
      late_order_conflict: Boolean(progRes.late_order_conflict),
      payment_id: progRes.payment_id || stored.id,
      fee_id: progRes.fee_id || stored.student_fees_id || stored.fee_id,
      fee_status: progRes.fee_status,
      status: progRes.status,
      gateway_status: progRes.gateway_status,
      reservation_held: progRes.reservation_held,
      is_uncertain: progRes.is_uncertain,
    });
  } catch (err: unknown) {
    const handled = handleKnownConfigOrMappingError(err);
    if (handled) return handled;
    console.error('[YouPI:webhook] Unexpected error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error processing YouPI webhook' }, { status: 500 });
  }
}

/**
 * GET /api/owner/payments/youpi-mapping?hostelId=<uuid>
 * Returns redacted merchant mapping metadata for a verified hostel owner (never secrets).
 */
export async function handleOwnerYoupiMappingGet(
  req: NextRequest,
  deps: YoupiRouteDeps = {}
): Promise<NextResponse> {
  try {
    const authUser = await (deps.getAuthUser ?? getAuthenticatedUserDefault)(req);
    if (!authUser) {
      return NextResponse.json({ error: 'Unauthorized: Authentication required' }, { status: 401 });
    }
    const hostelId = new URL(req.url).searchParams.get('hostelId')?.trim() || '';
    if (!UUID_RE.test(hostelId)) {
      return NextResponse.json({ error: 'Valid hostelId query parameter is required' }, { status: 400 });
    }

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();
    const mapping = await getOwnerYoupiHostelMappingStatus(serviceClient, authUser.id, hostelId);
    return NextResponse.json({ mapping: sanitizeMappingForOwnerUi(mapping) });
  } catch (err: unknown) {
    const handled = handleKnownConfigOrMappingError(err);
    if (handled) return handled;
    console.error('[YouPI:owner-mapping:GET] Error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error inspecting mapping' }, { status: 500 });
  }
}

/**
 * POST /api/owner/payments/youpi-mapping
 * Server-side owner endpoint to update hostel UPI display settings / active toggle,
 * returning strictly redacted status without internal merchant/receiving-account IDs or secrets.
 */
export async function handleOwnerYoupiMappingUpsert(
  req: NextRequest,
  deps: YoupiRouteDeps = {}
): Promise<NextResponse> {
  try {
    const authUser = await (deps.getAuthUser ?? getAuthenticatedUserDefault)(req);
    if (!authUser) {
      return NextResponse.json({ error: 'Unauthorized: Authentication required' }, { status: 401 });
    }

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    const hostelId = typeof body.hostelId === 'string' ? body.hostelId.trim() : '';
    let externalMerchantId =
      typeof body.externalMerchantId === 'string' ? body.externalMerchantId.trim() : '';
    let externalReceivingAccountId =
      typeof body.externalReceivingAccountId === 'string'
        ? body.externalReceivingAccountId.trim()
        : '';

    if (!UUID_RE.test(hostelId)) {
      return NextResponse.json(
        { error: 'Valid hostelId (UUID) is required' },
        { status: 400 }
      );
    }

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();
    if (!externalMerchantId || !externalReceivingAccountId) {
      const existing = await getOwnerYoupiHostelMappingStatus(serviceClient, authUser.id, hostelId);
      if (!existing.externalMerchantId || !existing.externalReceivingAccountId) {
        return NextResponse.json(
          {
            error:
              'Online UPI gateway for this hostel is not provisioned yet. Please ask a platform administrator to connect your hostel account first.',
          },
          { status: 400 }
        );
      }
      externalMerchantId = existing.externalMerchantId;
      externalReceivingAccountId = existing.externalReceivingAccountId;
    }

    const mapping = await upsertOwnerYoupiHostelMapping(serviceClient, {
      ownerUserId: authUser.id,
      hostelId,
      externalMerchantId,
      externalReceivingAccountId,
      apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
      webhookSecret: typeof body.webhookSecret === 'string' ? body.webhookSecret : undefined,
      paymentMethodId:
        typeof body.paymentMethodId === 'string' && UUID_RE.test(body.paymentMethodId.trim())
          ? body.paymentMethodId.trim()
          : null,
      payeeVpa: typeof body.payeeVpa === 'string' ? body.payeeVpa : undefined,
      payeeName: typeof body.payeeName === 'string' ? body.payeeName : undefined,
      credentialEnvironment:
        body.credentialEnvironment === 'TEST' || body.credentialEnvironment === 'SANDBOX'
          ? body.credentialEnvironment
          : body.credentialEnvironment === 'LIVE'
            ? 'LIVE'
            : undefined,
      isActive: typeof body.isActive === 'boolean' ? body.isActive : undefined,
    });

    return NextResponse.json({ mapping: sanitizeMappingForOwnerUi(mapping) }, { status: 200 });
  } catch (err: unknown) {
    const handled = handleKnownConfigOrMappingError(err);
    if (handled) return handled;
    console.error('[YouPI:owner-mapping:POST] Error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error saving merchant mapping' }, { status: 500 });
  }
}
