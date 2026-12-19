import { NextRequest, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getPaymentServiceClient, PaymentServiceConfigError } from './service-client';
import {
  getConfiguredPaymentGatewayProvider,
  isPaymentGatewayEnabled,
  resolvePaymentGatewayMode,
  resolveYoupiAdminToken,
  resolveYoupiBaseUrl,
} from './youpi-config';
import {
  isAuthoritativeYoupiSettlement,
  isHoldOrUncertainYoupiStatus,
  isYoupiRetryPermittedStatus,
  mapYoupiStatusToStaykoshState,
  normalizeYoupiStatus,
  paiseBigIntToFixedRupeesString,
  rupeesToPaiseBigInt,
} from './youpi-states';
import {
  getOwnerYoupiHostelMappingStatus,
  MerchantMappingError,
  recordYoupiConfigAuditLog,
  resolveHostelYoupiRuntimeConfig,
  sanitizeMappingForOwnerUi,
  validateOptionalUpiVpa,
  type OwnerSafeHostelYoupiStatus,
} from './youpi-merchant-store';
import { validateYoupiBaseUrl, YoupiPaymentGatewayAdapter } from './youpi-adapter';
import {
  getAuthenticatedUserDefault,
  PAYMENT_SELECT_COLS,
  syncStaykoshOrderFromYoupiDto,
  type StoredGatewayPaymentRow,
} from './youpi-handlers';
import {
  authenticateAndroidDeviceHmacRequest,
  handleStaykoshLocalObserverAction,
  loadStaykoshObserverOverview,
} from './observer-handlers';
import {
  GMAIL_OBSERVER_CONSENT_DISCLOSURE,
  SMS_OBSERVER_CONSENT_DISCLOSURE,
} from './observer-parser';
import {
  grantObserverConsent,
  isMissingObserverSchemaError,
  loadStudentUtrCrossCheckForPayments,
  type StudentUtrCrossCheckSummary,
} from './observer-matching';
import { resolveLocalGmailOAuthConfig } from './gmail-observer';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_STATEMENT_CSV_BYTES = 2 * 1024 * 1024; // 2 MiB (matches YouPI-PG MAX_STATEMENT_BYTES)

export interface YoupiUiRouteDeps {
  getAuthUser?: (req?: NextRequest) => Promise<{ id: string; email?: string | null } | null>;
  getServiceClient?: () => SupabaseClient;
  isGatewayEnabled?: () => boolean;
  getGatewayMode?: () => 'disabled' | 'sandbox' | 'live';
  getBaseUrl?: () => string | null;
  getAdminToken?: () => string | null;
  fetchImpl?: typeof fetch;
  buildAdapter?: (
    runtime: Awaited<ReturnType<typeof resolveHostelYoupiRuntimeConfig>>
  ) => YoupiPaymentGatewayAdapter;
}

export interface StudentYoupiAttemptSummary {
  attemptNumber: number;
  externalAttemptId: string;
  status: string;
  upiTrRef: string | null;
  utr: string | null;
  failureReason: string | null;
  expiresAt: string | null;
  createdAt: string | null;
}

export interface StudentYoupiOrderSummary {
  paymentId: string;
  feeId: string | null;
  hostelId: string | null;
  hostelName?: string | null;
  paymentOrderId: string | null;
  merchantOrderId: string | null;
  attemptId: string | null;
  attemptNumber: number | null;
  localStatus: string;
  gatewayStatus: string | null;
  settlementState: string | null;
  reservationHeld: boolean;
  isUncertain: boolean;
  awaitingReconciliation: boolean;
  canRetry: boolean;
  canCancel: boolean;
  isSettled: boolean;
  amount: string;
  amountPaise: string;
  currency: 'INR';
  utr: string | null;
  upiTrRef: string | null;
  payeeVpa?: string | null;
  payeeName?: string | null;
  smsCrossVerification?: StudentUtrCrossCheckSummary | null;
  failureReason: string | null;
  expiresAt: string | null;
  observedAt: string | null;
  reconciledAt: string | null;
  lastError: string | null;
  createdAt: string | null;
  attempts: StudentYoupiAttemptSummary[];
}

export interface OwnerYoupiTransactionSummary {
  paymentId: string;
  feeId: string | null;
  hostelId: string | null;
  hostelName: string | null;
  studentId: string;
  studentName: string;
  studentEmail: string | null;
  roomNumber: string | null;
  billingPeriod: string | null;
  paymentOrderId: string | null;
  merchantOrderId: string | null;
  attemptId: string | null;
  attemptNumber: number | null;
  localStatus: string;
  gatewayStatus: string | null;
  settlementState: string | null;
  reservationHeld: boolean;
  isUncertain: boolean;
  awaitingReconciliation: boolean;
  isManualReview: boolean;
  amount: string;
  amountPaise: string;
  currency: 'INR';
  utr: string | null;
  upiTrRef: string | null;
  clientChannel: string | null;
  expiresAt: string | null;
  observedAt: string | null;
  reconciledAt: string | null;
  lastError: string | null;
  createdAt: string | null;
  notes: string | null;
  attempts: StudentYoupiAttemptSummary[];
  recentAuditEvents: Array<{
    action: string;
    actorType: string;
    previousStatus: string | null;
    nextStatus: string | null;
    createdAt: string | null;
  }>;
}

function isMissingStage31SchemaError(err: { code?: string | null; message?: string | null } | null | undefined): boolean {
  if (!err) return false;
  const code = String(err.code || '').trim();
  if (code === '42P01' || code === '42703' || code === 'PGRST204' || code === 'PGRST205') {
    return true;
  }
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('does not exist') || msg.includes('could not find');
}

function handleUiRouteError(err: unknown): NextResponse | null {
  if (err instanceof PaymentServiceConfigError) {
    console.error('[YouPI:UI:ConfigError]', err.message);
    return NextResponse.json(
      { error: 'Server payment gateway configuration error', code: 'CONFIG_ERROR' },
      { status: 500 }
    );
  }
  if (err instanceof MerchantMappingError) {
    return NextResponse.json({ error: err.message, code: err.code }, { status: err.statusCode });
  }
  return null;
}

async function resolveStudentIdentityContext(
  serviceClient: SupabaseClient,
  authUserId: string
): Promise<{ candidateStudentIds: string[]; hostelIds: string[] }> {
  const { data: profile } = await serviceClient
    .from('profiles')
    .select('id, user_id')
    .eq('user_id', authUserId)
    .maybeSingle();

  const profileKeys = Array.from(new Set([profile?.id, authUserId].filter((v): v is string => Boolean(v))));
  const candidateStudentSet = new Set<string>();
  if (profile?.id) candidateStudentSet.add(profile.id);
  candidateStudentSet.add(authUserId);

  if (profileKeys.length > 0) {
    const { data: studentRows } = await serviceClient
      .from('students')
      .select('id, profile_id')
      .in('profile_id', profileKeys);
    for (const s of (studentRows || []) as Array<{ id?: string | null }>) {
      if (s?.id) candidateStudentSet.add(s.id);
    }
  }

  const candidateStudentIds = Array.from(candidateStudentSet);
  const hostelSet = new Set<string>();

  if (candidateStudentIds.length > 0) {
    const { data: allocs } = await serviceClient
      .from('room_allocations')
      .select('hostel_id, status, active, created_at')
      .in('student_id', candidateStudentIds)
      .order('created_at', { ascending: false });
    for (const a of (allocs || []) as Array<{
      hostel_id?: string | null;
      status?: string | null;
      active?: boolean | null;
    }>) {
      if (
        a?.hostel_id &&
        (a.active === true ||
          ['active', 'pending_deposit', 'approved'].includes(String(a.status || '').toLowerCase()))
      ) {
        hostelSet.add(a.hostel_id);
      }
    }
    if (hostelSet.size === 0) {
      for (const a of (allocs || []) as Array<{ hostel_id?: string | null }>) {
        if (a?.hostel_id) hostelSet.add(a.hostel_id);
      }
    }

    const { data: stuFees } = await serviceClient
      .from('student_fees')
      .select('hostel_id')
      .in('student_id', candidateStudentIds);
    for (const f of (stuFees || []) as Array<{ hostel_id?: string | null }>) {
      if (f?.hostel_id) hostelSet.add(f.hostel_id);
    }
  }

  return {
    candidateStudentIds,
    hostelIds: Array.from(hostelSet),
  };
}

async function checkHostelYoupiActive(
  serviceClient: SupabaseClient,
  hostelId: string
): Promise<{ active: boolean; schemaReady: boolean }> {
  const { data: accData, error: accErr } = await serviceClient
    .from('payment_gateway_hostel_accounts')
    .select('id, gateway_merchant_id, is_active')
    .eq('hostel_id', hostelId)
    .eq('provider', 'youpi')
    .eq('is_active', true)
    .limit(1)
    .maybeSingle();

  if (accErr) {
    if (isMissingStage31SchemaError(accErr)) {
      return { active: false, schemaReady: false };
    }
    throw new Error(accErr.message || 'Failed to inspect hostel payment configuration');
  }

  if (!accData) {
    return { active: false, schemaReady: true };
  }

  const acc = accData as unknown as { gateway_merchant_id: string };
  const { data: merchData, error: merchErr } = await serviceClient
    .from('payment_gateway_merchants')
    .select('id, is_active, api_key_encrypted, webhook_secret_encrypted')
    .eq('id', acc.gateway_merchant_id)
    .maybeSingle();

  if (merchErr) {
    if (isMissingStage31SchemaError(merchErr)) {
      return { active: false, schemaReady: false };
    }
    throw new Error(merchErr.message || 'Failed to inspect merchant status');
  }

  const merch = merchData as unknown as {
    is_active?: boolean;
    api_key_encrypted?: string | null;
    webhook_secret_encrypted?: string | null;
  } | null;

  return {
    active: Boolean(merch?.is_active && merch?.api_key_encrypted && merch?.webhook_secret_encrypted),
    schemaReady: true,
  };
}

function buildPositivePaiseString(row: {
  amount_paise?: number | string | null;
  amount?: number | string | null;
  amount_paid?: number | string | null;
}): string {
  if (row.amount_paise !== undefined && row.amount_paise !== null && String(row.amount_paise).trim() !== '') {
    try {
      const p = BigInt(row.amount_paise);
      if (p > 0n) return p.toString();
    } catch {
      // fall back to rupee parse
    }
  }
  const rupeesPaise =
    (row.amount !== undefined && row.amount !== null ? rupeesToPaiseBigInt(row.amount) : null) ??
    (row.amount_paid !== undefined && row.amount_paid !== null ? rupeesToPaiseBigInt(row.amount_paid) : null);
  return rupeesPaise && rupeesPaise > 0n ? rupeesPaise.toString() : '0';
}

function mapAttemptRow(a: Record<string, unknown>): StudentYoupiAttemptSummary {
  return {
    attemptNumber: Number(a.attempt_number || 1),
    externalAttemptId: String(a.external_attempt_id || ''),
    status: String(a.status || 'PENDING'),
    upiTrRef: (a.upi_tr_ref as string | null) ?? null,
    utr: (a.utr as string | null) ?? null,
    failureReason: (a.failure_reason as string | null) ?? null,
    expiresAt: (a.expires_at as string | null) ?? null,
    createdAt: (a.created_at as string | null) ?? null,
  };
}

/**
 * GET /api/payments/youpi/config?hostelId=<optional-uuid>
 * Non-secret gateway capability flags for authenticated StayKosh web/mobile UI.
 */
export async function handleYoupiConfigGet(
  req: NextRequest,
  deps: YoupiUiRouteDeps = {}
): Promise<NextResponse> {
  try {
    const authUser = await (deps.getAuthUser ?? getAuthenticatedUserDefault)(req);
    if (!authUser) {
      return NextResponse.json({ error: 'Unauthorized: Authentication required' }, { status: 401 });
    }

    const enabled = (deps.isGatewayEnabled ?? isPaymentGatewayEnabled)();
    const mode = (deps.getGatewayMode ?? resolvePaymentGatewayMode)();
    const baseUrl = (deps.getBaseUrl ?? resolveYoupiBaseUrl)();
    const adminToken = (deps.getAdminToken ?? resolveYoupiAdminToken)();
    const provider = getConfiguredPaymentGatewayProvider();
    const encryptionConfigured = Boolean(process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY?.trim());

    const hostelIdParam = new URL(req.url).searchParams.get('hostelId')?.trim() || '';
    let hostelConfigured: boolean | null = null;
    let schemaReady = true;

    if (hostelIdParam) {
      if (!UUID_RE.test(hostelIdParam)) {
        return NextResponse.json({ error: 'Invalid hostelId query parameter' }, { status: 400 });
      }
      const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();
      const { data: hostel } = await serviceClient
        .from('hostels')
        .select('id, owner_id')
        .eq('id', hostelIdParam)
        .maybeSingle();

      if (!hostel) {
        return NextResponse.json({ error: 'Hostel not found' }, { status: 404 });
      }

      const isOwner = hostel.owner_id === authUser.id;
      let isStudentInHostel = false;
      if (!isOwner) {
        const identity = await resolveStudentIdentityContext(serviceClient, authUser.id);
        isStudentInHostel = identity.hostelIds.includes(hostelIdParam);
      }

      if (!isOwner && !isStudentInHostel) {
        return NextResponse.json({ error: 'Forbidden: Hostel access denied' }, { status: 403 });
      }

      const check = await checkHostelYoupiActive(serviceClient, hostelIdParam);
      hostelConfigured = check.active;
      schemaReady = check.schemaReady;
    }

    return NextResponse.json({
      enabled,
      provider,
      mode,
      youpiConfigured: enabled && Boolean(baseUrl),
      encryptionConfigured,
      statementImportConfigured: enabled && Boolean(baseUrl) && Boolean(adminToken),
      hostelConfigured,
      schemaReady,
    });
  } catch (err: unknown) {
    const handled = handleUiRouteError(err);
    if (handled) return handled;
    console.error('[YouPI:config:GET] Unexpected error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error checking gateway configuration' }, { status: 500 });
  }
}

/**
 * GET /api/payments/youpi/student-orders?feeId=<optional-uuid>&hostelId=<optional-uuid>
 * Authenticated student view of their own YouPI gateway orders, attempts, and hostel gateway availability.
 */
export async function handleYoupiStudentOrdersGet(
  req: NextRequest,
  deps: YoupiUiRouteDeps = {}
): Promise<NextResponse> {
  try {
    const authUser = await (deps.getAuthUser ?? getAuthenticatedUserDefault)(req);
    if (!authUser) {
      return NextResponse.json({ error: 'Unauthorized: Authentication required' }, { status: 401 });
    }

    const url = new URL(req.url);
    const feeIdParam = url.searchParams.get('feeId')?.trim() || '';
    const hostelIdParam = url.searchParams.get('hostelId')?.trim() || '';

    if (feeIdParam && !UUID_RE.test(feeIdParam)) {
      return NextResponse.json({ error: 'Invalid feeId query parameter' }, { status: 400 });
    }
    if (hostelIdParam && !UUID_RE.test(hostelIdParam)) {
      return NextResponse.json({ error: 'Invalid hostelId query parameter' }, { status: 400 });
    }

    const enabled = (deps.isGatewayEnabled ?? isPaymentGatewayEnabled)();
    const baseUrl = (deps.getBaseUrl ?? resolveYoupiBaseUrl)();
    const mode = (deps.getGatewayMode ?? resolvePaymentGatewayMode)();
    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();

    const identity = await resolveStudentIdentityContext(serviceClient, authUser.id);
    if (identity.candidateStudentIds.length === 0) {
      return NextResponse.json({
        gatewayEnabled: enabled,
        mode,
        youpiConfigured: enabled && Boolean(baseUrl),
        hostelReady: false,
        schemaReady: true,
        orders: [],
      });
    }

    // Fetch student's own fees to enforce strict ownership
    const { data: studentFeesData } = await serviceClient
      .from('student_fees')
      .select('id, student_id, hostel_id, month_year')
      .in('student_id', identity.candidateStudentIds);

    const ownedFees = (studentFeesData || []) as Array<{
      id: string;
      student_id: string;
      hostel_id: string | null;
      month_year: string | null;
    }>;
    const ownedFeeIds = new Set(ownedFees.map((f) => f.id));

    if (feeIdParam && !ownedFeeIds.has(feeIdParam)) {
      return NextResponse.json(
        { error: 'Forbidden: Requested fee does not belong to your student account' },
        { status: 403 }
      );
    }
    if (hostelIdParam && !identity.hostelIds.includes(hostelIdParam)) {
      return NextResponse.json(
        { error: 'Forbidden: Requested hostel is not linked to your student account' },
        { status: 403 }
      );
    }

    const targetHostelId =
      hostelIdParam ||
      (feeIdParam ? ownedFees.find((f) => f.id === feeIdParam)?.hostel_id || null : null) ||
      identity.hostelIds[0] ||
      null;

    let hostelReady = false;
    let schemaReady = true;
    if (targetHostelId) {
      const check = await checkHostelYoupiActive(serviceClient, targetHostelId);
      hostelReady = check.active;
      schemaReady = check.schemaReady;
    }

    if (!schemaReady) {
      return NextResponse.json({
        gatewayEnabled: enabled,
        mode,
        youpiConfigured: enabled && Boolean(baseUrl),
        hostelReady: false,
        schemaReady: false,
        orders: [],
      });
    }

    const STUDENT_PAYMENT_COLS =
      'id, student_fees_id, fee_id, student_id, hostel_id, amount, amount_paid, amount_paise, payment_mode, gateway_provider, gateway_order_id, reference_number, gateway_attempt_id, gateway_attempt_number, gateway_upi_tr_ref, gateway_utr, gateway_payment_id, gateway_status, gateway_settlement_state, gateway_reservation_held, gateway_is_uncertain, gateway_expires_at, gateway_observed_at, gateway_reconciled_at, gateway_last_error, status, payment_status, created_at';

    const { data: rawPayments, error: payErr } = await serviceClient
      .from('payments')
      .select(STUDENT_PAYMENT_COLS)
      .in('student_id', identity.candidateStudentIds)
      .eq('payment_mode', 'gateway')
      .eq('gateway_provider', 'youpi')
      .order('created_at', { ascending: false });

    if (payErr) {
      if (isMissingStage31SchemaError(payErr)) {
        return NextResponse.json({
          gatewayEnabled: enabled,
          mode,
          youpiConfigured: enabled && Boolean(baseUrl),
          hostelReady: false,
          schemaReady: false,
          orders: [],
        });
      }
      throw new Error(payErr.message || 'Failed to load student YouPI payment orders');
    }

    let rows = (rawPayments || []) as Array<Record<string, unknown>>;
    if (feeIdParam) {
      rows = rows.filter((r) => r.student_fees_id === feeIdParam || r.fee_id === feeIdParam);
    }

    const paymentIds = rows.map((r) => String(r.id)).filter(Boolean);
    const attemptsByPaymentId = new Map<string, StudentYoupiAttemptSummary[]>();

    if (paymentIds.length > 0) {
      const { data: attemptRows, error: attErr } = await serviceClient
        .from('payment_gateway_attempts')
        .select('payment_id, attempt_number, external_attempt_id, status, upi_tr_ref, utr, failure_reason, expires_at, created_at')
        .in('payment_id', paymentIds)
        .order('attempt_number', { ascending: false });

      if (!attErr && attemptRows) {
        for (const a of attemptRows as Array<Record<string, unknown>>) {
          const pid = String(a.payment_id || '');
          if (!pid) continue;
          const list = attemptsByPaymentId.get(pid) || [];
          list.push(mapAttemptRow(a));
          attemptsByPaymentId.set(pid, list);
        }
      }
    }

    const hostelDisplayById = new Map<
      string,
      { hostelName: string | null; payeeVpa: string | null; payeeName: string | null }
    >();
    const lookupHostelIds = Array.from(
      new Set(
        [
          targetHostelId,
          ...rows.map((r) => (typeof r.hostel_id === 'string' ? r.hostel_id : null)),
        ].filter((id): id is string => Boolean(id))
      )
    );
    if (lookupHostelIds.length > 0) {
      try {
        const [{ data: hostelRows }, { data: haRows }] = await Promise.all([
          serviceClient.from('hostels').select('id, name').in('id', lookupHostelIds),
          serviceClient
            .from('payment_gateway_hostel_accounts')
            .select('hostel_id, payee_vpa, payee_name, is_active')
            .in('hostel_id', lookupHostelIds)
            .eq('is_active', true),
        ]);
        for (const h of (hostelRows || []) as Array<Record<string, unknown>>) {
          const hid = String(h.id || '');
          if (!hid) continue;
          hostelDisplayById.set(hid, {
            hostelName: typeof h.name === 'string' ? h.name : null,
            payeeVpa: null,
            payeeName: null,
          });
        }
        for (const ha of (haRows || []) as Array<Record<string, unknown>>) {
          const hid = String(ha.hostel_id || '');
          if (!hid) continue;
          const cur = hostelDisplayById.get(hid) || {
            hostelName: null,
            payeeVpa: null,
            payeeName: null,
          };
          cur.payeeVpa = typeof ha.payee_vpa === 'string' ? ha.payee_vpa : cur.payeeVpa;
          cur.payeeName = typeof ha.payee_name === 'string' ? ha.payee_name : cur.payeeName;
          hostelDisplayById.set(hid, cur);
        }
      } catch {
        // Non-fatal in minimal test mocks without hostels / account display tables
      }
    }

    const crossCheckMap = await loadStudentUtrCrossCheckForPayments(
      serviceClient,
      rows.map((row) => ({
        paymentId: String(row.id),
        hostelId: (row.hostel_id as string | null) ?? null,
        amountPaise: buildPositivePaiseString(row),
        gatewayStatus: (row.gateway_status as string | null) ?? null,
        gatewaySettlementState: (row.gateway_settlement_state as string | null) ?? null,
      }))
    );

    const orders: StudentYoupiOrderSummary[] = rows.map((row) => {
      const gwStatus = (row.gateway_status as string | null) ?? null;
      const settlementState = (row.gateway_settlement_state as string | null) ?? null;
      const mapped = mapYoupiStatusToStaykoshState(
        normalizeYoupiStatus(gwStatus) ?? 'PENDING',
        settlementState,
        row.gateway_reservation_held as boolean | null
      );
      const paiseStr = buildPositivePaiseString(row);
      const paymentId = String(row.id);
      const attempts = attemptsByPaymentId.get(paymentId) || [];
      const latestAttempt = attempts[0] || null;
      const reservationHeld =
        typeof row.gateway_reservation_held === 'boolean'
          ? row.gateway_reservation_held
          : mapped.reservationHeld;
      const isUncertain =
        typeof row.gateway_is_uncertain === 'boolean'
          ? row.gateway_is_uncertain
          : mapped.isUncertain;
      const isSettled =
        isAuthoritativeYoupiSettlement(gwStatus, settlementState) &&
        (row.status === 'completed' || row.status === 'verified');

      const crossCheck = crossCheckMap.get(paymentId) ?? null;
      const hasLateProvisionalHold = Boolean(
        crossCheck &&
          ['WAITING_FOR_SMS', 'SMS_MATCHED', 'SMS_MISSING_UTR', 'UTR_MISMATCH'].includes(crossCheck.status)
      );
      const rowHostelId = (row.hostel_id as string | null) ?? null;
      const hostelMeta = rowHostelId ? hostelDisplayById.get(rowHostelId) : undefined;

      return {
        paymentId,
        feeId: ((row.student_fees_id || row.fee_id) as string | null) ?? null,
        hostelId: rowHostelId,
        hostelName: hostelMeta?.hostelName ?? null,
        paymentOrderId: (row.gateway_order_id as string | null) ?? null,
        merchantOrderId: (row.reference_number as string | null) ?? null,
        attemptId: (row.gateway_attempt_id as string | null) ?? latestAttempt?.externalAttemptId ?? null,
        attemptNumber:
          typeof row.gateway_attempt_number === 'number'
            ? row.gateway_attempt_number
            : latestAttempt?.attemptNumber ?? null,
        localStatus: String(row.payment_status || row.status || mapped.localStatus),
        gatewayStatus: gwStatus,
        settlementState,
        reservationHeld,
        isUncertain,
        awaitingReconciliation: hasLateProvisionalHold || isHoldOrUncertainYoupiStatus(gwStatus),
        canRetry:
          !hasLateProvisionalHold && !isUncertain && !reservationHeld && isYoupiRetryPermittedStatus(gwStatus),
        canCancel:
          !isUncertain &&
          !reservationHeld &&
          (gwStatus === 'INITIATED' || gwStatus === 'PENDING'),
        isSettled,
        amount: paiseBigIntToFixedRupeesString(BigInt(paiseStr)),
        amountPaise: paiseStr,
        currency: 'INR',
        utr: (row.gateway_utr as string | null) ?? (row.gateway_payment_id as string | null) ?? null,
        upiTrRef: (row.gateway_upi_tr_ref as string | null) ?? latestAttempt?.upiTrRef ?? null,
        payeeVpa: hostelMeta?.payeeVpa ?? null,
        payeeName: hostelMeta?.payeeName ?? null,
        smsCrossVerification: crossCheck,
        failureReason: latestAttempt?.failureReason ?? (row.gateway_last_error as string | null) ?? null,
        expiresAt: (row.gateway_expires_at as string | null) ?? null,
        observedAt: (row.gateway_observed_at as string | null) ?? null,
        reconciledAt: (row.gateway_reconciled_at as string | null) ?? null,
        lastError: (row.gateway_last_error as string | null) ?? null,
        createdAt: (row.created_at as string | null) ?? null,
        attempts,
      };
    });

    const targetHostelMeta = targetHostelId ? hostelDisplayById.get(targetHostelId) : undefined;
    return NextResponse.json({
      gatewayEnabled: enabled,
      mode,
      youpiConfigured: enabled && Boolean(baseUrl),
      hostelReady,
      hostelName: targetHostelMeta?.hostelName ?? null,
      payeeVpa: targetHostelMeta?.payeeVpa ?? null,
      payeeName: targetHostelMeta?.payeeName ?? null,
      schemaReady: true,
      orders,
    });
  } catch (err: unknown) {
    const handled = handleUiRouteError(err);
    if (handled) return handled;
    console.error('[YouPI:student-orders:GET] Unexpected error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error loading YouPI orders' }, { status: 500 });
  }
}

/**
 * GET /api/owner/payments/youpi-transactions?hostelId=<uuid|all>&status=<filter>
 * Owner view of YouPI gateway ledger, attempts, manual-review holds, refunds, and redacted mappings.
 */
export async function handleOwnerYoupiTransactionsGet(
  req: NextRequest,
  deps: YoupiUiRouteDeps = {}
): Promise<NextResponse> {
  try {
    const authUser = await (deps.getAuthUser ?? getAuthenticatedUserDefault)(req);
    if (!authUser) {
      return NextResponse.json({ error: 'Unauthorized: Authentication required' }, { status: 401 });
    }

    const url = new URL(req.url);
    const hostelIdParam = url.searchParams.get('hostelId')?.trim() || 'all';
    const statusFilter = url.searchParams.get('status')?.trim().toUpperCase() || 'ALL';

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();
    const enabled = (deps.isGatewayEnabled ?? isPaymentGatewayEnabled)();
    const baseUrl = (deps.getBaseUrl ?? resolveYoupiBaseUrl)();
    const adminToken = (deps.getAdminToken ?? resolveYoupiAdminToken)();

    const { data: ownerHostelsData, error: hostelsErr } = await serviceClient
      .from('hostels')
      .select('id, name, owner_id')
      .eq('owner_id', authUser.id);

    if (hostelsErr) {
      throw new Error(hostelsErr.message || 'Failed to load owner hostels');
    }

    const ownerHostels = (ownerHostelsData || []) as Array<{ id: string; name: string; owner_id: string }>;
    const hostelNameMap = new Map(ownerHostels.map((h) => [h.id, h.name]));
    const ownedHostelIds = new Set(ownerHostels.map((h) => h.id));

    let targetHostelIds: string[];
    if (hostelIdParam && hostelIdParam !== 'all') {
      if (!UUID_RE.test(hostelIdParam)) {
        return NextResponse.json({ error: 'Invalid hostelId query parameter' }, { status: 400 });
      }
      if (!ownedHostelIds.has(hostelIdParam)) {
        const { data: existsRow } = await serviceClient
          .from('hostels')
          .select('id')
          .eq('id', hostelIdParam)
          .maybeSingle();
        return NextResponse.json(
          { error: existsRow ? 'Forbidden: You do not own this hostel' : 'Hostel not found' },
          { status: existsRow ? 403 : 404 }
        );
      }
      targetHostelIds = [hostelIdParam];
    } else {
      targetHostelIds = ownerHostels.map((h) => h.id);
    }

    const emptySummary = {
      totalGatewayOrders: 0,
      openPendingCount: 0,
      uncertainHoldCount: 0,
      manualReviewCount: 0,
      reconciledCount: 0,
      refundCount: 0,
      failedExpiredCancelledCount: 0,
      reconciledTotalPaise: '0',
      reconciledTotalRupees: '0.00',
      pendingOrHeldTotalPaise: '0',
      pendingOrHeldTotalRupees: '0.00',
    };

    if (targetHostelIds.length === 0) {
      return NextResponse.json({
        gatewayEnabled: enabled,
        youpiConfigured: enabled && Boolean(baseUrl),
        statementImportConfigured: enabled && Boolean(baseUrl) && Boolean(adminToken),
        schemaReady: true,
        hostelMappings: [] as OwnerSafeHostelYoupiStatus[],
        summary: emptySummary,
        transactions: [] as OwnerYoupiTransactionSummary[],
      });
    }

    const hostelMappings: OwnerSafeHostelYoupiStatus[] = [];
    for (const hid of targetHostelIds) {
      try {
        const m = await getOwnerYoupiHostelMappingStatus(serviceClient, authUser.id, hid);
        hostelMappings.push(sanitizeMappingForOwnerUi(m));
      } catch (err) {
        if (!(err instanceof MerchantMappingError) || err.statusCode >= 500) {
          throw err;
        }
      }
    }

    const OWNER_PAYMENT_COLS =
      `${PAYMENT_SELECT_COLS}, gateway_observed_at, gateway_reconciled_at, gateway_last_error, notes, created_at`;

    const { data: rawPayments, error: payErr } = await serviceClient
      .from('payments')
      .select(OWNER_PAYMENT_COLS)
      .in('hostel_id', targetHostelIds)
      .eq('payment_mode', 'gateway')
      .eq('gateway_provider', 'youpi')
      .order('created_at', { ascending: false });

    if (payErr) {
      if (isMissingStage31SchemaError(payErr)) {
        return NextResponse.json({
          gatewayEnabled: enabled,
          youpiConfigured: enabled && Boolean(baseUrl),
          statementImportConfigured: enabled && Boolean(baseUrl) && Boolean(adminToken),
          schemaReady: false,
          hostelMappings,
          summary: emptySummary,
          transactions: [],
        });
      }
      throw new Error(payErr.message || 'Failed to load owner YouPI transactions');
    }

    const rows = (rawPayments || []) as Array<Record<string, unknown>>;
    const feeIds = Array.from(
      new Set(rows.map((r) => (r.student_fees_id || r.fee_id) as string | null).filter((v): v is string => Boolean(v)))
    );
    const studentIds = Array.from(
      new Set(rows.map((r) => r.student_id as string | null).filter((v): v is string => Boolean(v)))
    );
    const allocIds = Array.from(
      new Set(rows.map((r) => r.allocation_id as string | null).filter((v): v is string => Boolean(v)))
    );
    const paymentIds = rows.map((r) => String(r.id)).filter(Boolean);

    const feesMap = new Map<string, { month_year?: string | null; due_date?: string | null }>();
    if (feeIds.length > 0) {
      const { data: feesData } = await serviceClient
        .from('student_fees')
        .select('id, month_year, due_date')
        .in('id', feeIds);
      for (const f of (feesData || []) as Array<{ id: string; month_year?: string | null; due_date?: string | null }>) {
        feesMap.set(f.id, f);
      }
    }

    const studentsMap = new Map<string, { full_name?: string | null; email?: string | null }>();
    if (studentIds.length > 0) {
      // Important invariant: never select non-existent `students.phone_number`
      const { data: stuData } = await serviceClient
        .from('students')
        .select('id, profile_id, profiles(full_name, email)')
        .in('id', studentIds);
      for (const s of (stuData || []) as Array<Record<string, unknown>>) {
        const rawProf = s.profiles as
          | { full_name?: string | null; email?: string | null }
          | Array<{ full_name?: string | null; email?: string | null }>
          | null;
        const prof = Array.isArray(rawProf) ? rawProf[0] : rawProf;
        studentsMap.set(String(s.id), {
          full_name: prof?.full_name ?? null,
          email: prof?.email ?? null,
        });
      }
    }

    const allocsMap = new Map<string, { student_name?: string | null; student_email?: string | null; room_number?: string | null }>();
    if (allocIds.length > 0) {
      const { data: allocData } = await serviceClient
        .from('room_allocations')
        .select('id, student_name, student_email, rooms(room_number)')
        .in('id', allocIds);
      for (const a of (allocData || []) as Array<Record<string, unknown>>) {
        const rawRoom = a.rooms as { room_number?: string | null } | Array<{ room_number?: string | null }> | null;
        const room = Array.isArray(rawRoom) ? rawRoom[0] : rawRoom;
        allocsMap.set(String(a.id), {
          student_name: (a.student_name as string | null) ?? null,
          student_email: (a.student_email as string | null) ?? null,
          room_number: room?.room_number ?? null,
        });
      }
    }

    const attemptsByPayment = new Map<string, StudentYoupiAttemptSummary[]>();
    if (paymentIds.length > 0) {
      const { data: attemptRows } = await serviceClient
        .from('payment_gateway_attempts')
        .select('payment_id, attempt_number, external_attempt_id, status, upi_tr_ref, utr, failure_reason, expires_at, created_at')
        .in('payment_id', paymentIds)
        .order('attempt_number', { ascending: false });
      for (const a of (attemptRows || []) as Array<Record<string, unknown>>) {
        const pid = String(a.payment_id || '');
        if (!pid) continue;
        const list = attemptsByPayment.get(pid) || [];
        list.push(mapAttemptRow(a));
        attemptsByPayment.set(pid, list);
      }
    }

    const auditsByPayment = new Map<
      string,
      Array<{
        action: string;
        actorType: string;
        previousStatus: string | null;
        nextStatus: string | null;
        createdAt: string | null;
      }>
    >();
    if (paymentIds.length > 0) {
      const { data: auditRows } = await serviceClient
        .from('payment_gateway_audit_logs')
        .select('payment_id, actor_type, action, previous_status, next_status, created_at')
        .in('payment_id', paymentIds)
        .order('created_at', { ascending: false });
      for (const log of (auditRows || []) as Array<Record<string, unknown>>) {
        const pid = String(log.payment_id || '');
        if (!pid) continue;
        const list = auditsByPayment.get(pid) || [];
        if (list.length < 5) {
          list.push({
            action: String(log.action || ''),
            actorType: String(log.actor_type || 'SYSTEM'),
            previousStatus: (log.previous_status as string | null) ?? null,
            nextStatus: (log.next_status as string | null) ?? null,
            createdAt: (log.created_at as string | null) ?? null,
          });
          auditsByPayment.set(pid, list);
        }
      }
    }

    let openPendingCount = 0;
    let uncertainHoldCount = 0;
    let manualReviewCount = 0;
    let reconciledCount = 0;
    let refundCount = 0;
    let failedExpiredCancelledCount = 0;
    let reconciledTotalPaise = 0n;
    let pendingOrHeldTotalPaise = 0n;

    const allTransactions: OwnerYoupiTransactionSummary[] = rows.map((row) => {
      const paymentId = String(row.id);
      const feeId = ((row.student_fees_id || row.fee_id) as string | null) ?? null;
      const hostelId = (row.hostel_id as string | null) ?? null;
      const allocId = (row.allocation_id as string | null) ?? null;
      const studentId = String(row.student_id || '');
      const gwStatus = (row.gateway_status as string | null) ?? null;
      const settlementState = (row.gateway_settlement_state as string | null) ?? null;
      const paiseStr = buildPositivePaiseString(row);
      const paiseBig = BigInt(paiseStr);
      const mapped = mapYoupiStatusToStaykoshState(
        normalizeYoupiStatus(gwStatus) ?? 'PENDING',
        settlementState,
        row.gateway_reservation_held as boolean | null
      );
      const reservationHeld =
        typeof row.gateway_reservation_held === 'boolean'
          ? row.gateway_reservation_held
          : mapped.reservationHeld;
      const isUncertain =
        typeof row.gateway_is_uncertain === 'boolean'
          ? row.gateway_is_uncertain
          : mapped.isUncertain;
      const isManualReview = gwStatus === 'MANUAL_REVIEW';

      if (gwStatus === 'RECONCILED') {
        reconciledCount += 1;
        reconciledTotalPaise += paiseBig;
      } else if (gwStatus === 'MANUAL_REVIEW') {
        manualReviewCount += 1;
        pendingOrHeldTotalPaise += paiseBig;
      } else if (gwStatus === 'REFUND_PENDING' || gwStatus === 'REFUNDED') {
        refundCount += 1;
      } else if (gwStatus === 'PROCESSING' || gwStatus === 'PENDING_VERIFICATION' || gwStatus === 'OBSERVED_SUCCESS') {
        uncertainHoldCount += 1;
        pendingOrHeldTotalPaise += paiseBig;
      } else if (gwStatus === 'FAILED' || gwStatus === 'EXPIRED' || gwStatus === 'CANCELLED') {
        failedExpiredCancelledCount += 1;
      } else {
        openPendingCount += 1;
        pendingOrHeldTotalPaise += paiseBig;
      }

      const feeMeta = feeId ? feesMap.get(feeId) : undefined;
      const stuMeta = studentsMap.get(studentId);
      const allocMeta = allocId ? allocsMap.get(allocId) : undefined;
      const attempts = attemptsByPayment.get(paymentId) || [];
      const latestAttempt = attempts[0] || null;

      return {
        paymentId,
        feeId,
        hostelId,
        hostelName: hostelId ? hostelNameMap.get(hostelId) ?? null : null,
        studentId,
        studentName: stuMeta?.full_name || allocMeta?.student_name || 'Student',
        studentEmail: stuMeta?.email || allocMeta?.student_email || null,
        roomNumber: allocMeta?.room_number || null,
        billingPeriod: feeMeta?.month_year || null,
        paymentOrderId: (row.gateway_order_id as string | null) ?? null,
        merchantOrderId: (row.reference_number as string | null) ?? null,
        attemptId: (row.gateway_attempt_id as string | null) ?? latestAttempt?.externalAttemptId ?? null,
        attemptNumber:
          typeof row.gateway_attempt_number === 'number'
            ? row.gateway_attempt_number
            : latestAttempt?.attemptNumber ?? null,
        localStatus: String(row.payment_status || row.status || mapped.localStatus),
        gatewayStatus: gwStatus,
        settlementState,
        reservationHeld,
        isUncertain,
        awaitingReconciliation: isHoldOrUncertainYoupiStatus(gwStatus),
        isManualReview,
        amount: paiseBigIntToFixedRupeesString(paiseBig),
        amountPaise: paiseStr,
        currency: 'INR',
        utr: (row.gateway_utr as string | null) ?? (row.gateway_payment_id as string | null) ?? null,
        upiTrRef: (row.gateway_upi_tr_ref as string | null) ?? latestAttempt?.upiTrRef ?? null,
        clientChannel: (row.client_channel as string | null) ?? null,
        expiresAt: (row.gateway_expires_at as string | null) ?? null,
        observedAt: (row.gateway_observed_at as string | null) ?? null,
        reconciledAt: (row.gateway_reconciled_at as string | null) ?? null,
        lastError: (row.gateway_last_error as string | null) ?? null,
        createdAt: (row.created_at as string | null) ?? null,
        notes: (row.notes as string | null) ?? null,
        attempts,
        recentAuditEvents: auditsByPayment.get(paymentId) || [],
      };
    });

    const filteredTransactions = allTransactions.filter((t) => {
      if (statusFilter === 'ALL') return true;
      if (statusFilter === 'UNCERTAIN') {
        return ['PROCESSING', 'PENDING_VERIFICATION', 'OBSERVED_SUCCESS'].includes(t.gatewayStatus || '');
      }
      if (statusFilter === 'REFUND') {
        return t.gatewayStatus === 'REFUND_PENDING' || t.gatewayStatus === 'REFUNDED';
      }
      if (statusFilter === 'FAILED_EXPIRED') {
        return ['FAILED', 'EXPIRED', 'CANCELLED'].includes(t.gatewayStatus || '');
      }
      return t.gatewayStatus === statusFilter;
    });

    return NextResponse.json({
      gatewayEnabled: enabled,
      youpiConfigured: enabled && Boolean(baseUrl),
      statementImportConfigured: enabled && Boolean(baseUrl) && Boolean(adminToken),
      schemaReady: true,
      hostelMappings,
      summary: {
        totalGatewayOrders: allTransactions.length,
        openPendingCount,
        uncertainHoldCount,
        manualReviewCount,
        reconciledCount,
        refundCount,
        failedExpiredCancelledCount,
        reconciledTotalPaise: reconciledTotalPaise.toString(),
        reconciledTotalRupees: paiseBigIntToFixedRupeesString(reconciledTotalPaise),
        pendingOrHeldTotalPaise: pendingOrHeldTotalPaise.toString(),
        pendingOrHeldTotalRupees: paiseBigIntToFixedRupeesString(pendingOrHeldTotalPaise),
      },
      transactions: filteredTransactions,
    });
  } catch (err: unknown) {
    const handled = handleUiRouteError(err);
    if (handled) return handled;
    console.error('[YouPI:owner-transactions:GET] Unexpected error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error loading gateway transactions' }, { status: 500 });
  }
}

/**
 * POST /api/owner/payments/youpi-statements/import
 * Owner-authenticated, strictly hostel-scoped CSV bank statement reconciliation proxy -> YouPI-PG `/api/v2/admin/statements/import`.
 * Never trusts client-supplied merchantId or receivingAccountId; resolves them strictly from verified owner hostel mapping.
 */
export async function handleOwnerYoupiStatementImportPost(
  req: NextRequest,
  deps: YoupiUiRouteDeps = {}
): Promise<NextResponse> {
  try {
    const gatewayEnabled = (deps.isGatewayEnabled ?? isPaymentGatewayEnabled)();
    if (!gatewayEnabled) {
      return NextResponse.json(
        { error: 'Online payment gateway is currently disabled.', code: 'GATEWAY_DISABLED' },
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

    const hostelId = typeof body?.hostelId === 'string' ? body.hostelId.trim() : '';
    const csvText = typeof body?.csvText === 'string' ? body.csvText : '';

    if (!UUID_RE.test(hostelId)) {
      return NextResponse.json({ error: 'Valid hostelId UUID is required' }, { status: 400 });
    }
    if (!csvText.trim()) {
      return NextResponse.json({ error: 'Bank statement CSV content cannot be empty' }, { status: 400 });
    }
    if (Buffer.byteLength(csvText, 'utf8') > MAX_STATEMENT_CSV_BYTES) {
      return NextResponse.json(
        { error: 'Bank statement CSV exceeds maximum 2 MiB batch size', code: 'STATEMENT_TOO_LARGE' },
        { status: 400 }
      );
    }

    const rawBaseUrl = (deps.getBaseUrl ?? resolveYoupiBaseUrl)();
    if (!rawBaseUrl) {
      return NextResponse.json(
        { error: 'YouPI payment gateway base URL is not configured', code: 'YOUPI_BASE_URL_MISSING' },
        { status: 503 }
      );
    }
    const allowInsecureHttp = process.env.YOUPI_ALLOW_INSECURE_HTTP?.trim().toLowerCase() === 'true';
    const baseUrl = validateYoupiBaseUrl(rawBaseUrl, allowInsecureHttp);
    if (!baseUrl) {
      return NextResponse.json(
        { error: 'YouPI payment gateway base URL must use HTTPS in production', code: 'YOUPI_BASE_URL_INVALID' },
        { status: 503 }
      );
    }

    const adminToken = (deps.getAdminToken ?? resolveYoupiAdminToken)();
    if (!adminToken) {
      return NextResponse.json(
        {
          error:
            'Bank statement import via StayKosh requires server-side YOUPI_PG_ADMIN_TOKEN configuration. Use the YouPI-PG operator console or wait for automated webhook settlement.',
          code: 'STATEMENT_IMPORT_NOT_CONFIGURED',
        },
        { status: 503 }
      );
    }

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();
    const { data: hostel, error: hostelErr } = await serviceClient
      .from('hostels')
      .select('id, owner_id, name')
      .eq('id', hostelId)
      .maybeSingle();

    if (hostelErr) {
      throw new Error(hostelErr.message || 'Failed to verify hostel ownership');
    }
    if (!hostel) {
      return NextResponse.json({ error: 'Hostel not found' }, { status: 404 });
    }
    if (hostel.owner_id !== authUser.id) {
      return NextResponse.json(
        { error: 'Forbidden: Only the hostel owner may import statements for this hostel', code: 'FORBIDDEN_HOSTEL_ACCESS' },
        { status: 403 }
      );
    }

    const { data: accountRow, error: accErr } = await serviceClient
      .from('payment_gateway_hostel_accounts')
      .select('id, hostel_id, owner_id, external_merchant_id, external_receiving_account_id, is_active')
      .eq('hostel_id', hostelId)
      .eq('owner_id', authUser.id)
      .eq('provider', 'youpi')
      .order('is_active', { ascending: false })
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (accErr) {
      if (isMissingStage31SchemaError(accErr)) {
        return NextResponse.json(
          { error: 'Stage 3.1 payment gateway database schema is not yet applied.', code: 'SCHEMA_NOT_READY' },
          { status: 503 }
        );
      }
      throw new Error(accErr.message || 'Failed to look up hostel receiving account mapping');
    }

    if (!accountRow) {
      return NextResponse.json(
        { error: 'No YouPI merchant mapping configured for this hostel', code: 'HOSTEL_YOUPI_NOT_CONFIGURED' },
        { status: 404 }
      );
    }

    const mapping = accountRow as unknown as {
      external_merchant_id: string;
      external_receiving_account_id: string;
      is_active: boolean;
    };

    // Reject client spoofing if client sent mismatched merchantId or receivingAccountId
    if (
      (typeof body.merchantId === 'string' && body.merchantId.trim() && body.merchantId.trim() !== mapping.external_merchant_id) ||
      (typeof body.receivingAccountId === 'string' &&
        body.receivingAccountId.trim() &&
        body.receivingAccountId.trim() !== mapping.external_receiving_account_id)
    ) {
      return NextResponse.json(
        {
          error: 'Forbidden: Statement import target must match this hostel’s verified merchant mapping.',
          code: 'CROSS_MERCHANT_STATEMENT_FORBIDDEN',
        },
        { status: 403 }
      );
    }

    const fetchImpl = deps.fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}/api/v2/admin/statements/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          merchantId: mapping.external_merchant_id,
          receivingAccountId: mapping.external_receiving_account_id,
          csvText,
          actorId: `staykosh-owner:${authUser.id}`,
        }),
      });
    } catch (fetchErr: unknown) {
      const isTimeout =
        fetchErr instanceof Error &&
        (fetchErr.name === 'TimeoutError' || fetchErr.name === 'AbortError');
      return NextResponse.json(
        {
          error: isTimeout
            ? 'YouPI bank statement reconciliation request timed out; please retry or check gateway health.'
            : 'Unable to reach YouPI bank statement reconciliation endpoint.',
          code: isTimeout ? 'STATEMENT_IMPORT_TIMEOUT' : 'STATEMENT_IMPORT_UPSTREAM_UNAVAILABLE',
        },
        { status: isTimeout ? 504 : 502 }
      );
    }

    let parsedBody: Record<string, unknown> = {};
    try {
      const rawResp = await response.text();
      if (rawResp) {
        const parsed = JSON.parse(rawResp);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsedBody = parsed as Record<string, unknown>;
        }
      }
    } catch {
      return NextResponse.json(
        {
          error: 'Received malformed response from YouPI statement reconciliation endpoint.',
          code: 'STATEMENT_IMPORT_MALFORMED_RESPONSE',
        },
        { status: 502 }
      );
    }
    if (!response.ok) {
      return NextResponse.json(
        {
          error:
            (typeof parsedBody.error === 'string' && parsedBody.error) ||
            'Bank statement import rejected by YouPI-PG',
          code: (typeof parsedBody.code === 'string' && parsedBody.code) || 'STATEMENT_IMPORT_REJECTED',
          details: parsedBody.details ?? undefined,
        },
        { status: response.status >= 400 && response.status < 500 ? response.status : response.status === 503 ? 503 : 502 }
      );
    }

    // Immediately sync affected/reconciled orders for this hostel into StayKosh ledger idempotently
    const batchLines = Array.isArray(parsedBody.lines)
      ? (parsedBody.lines as Array<{ outcome?: string; paymentOrderId?: string | null }>)
      : [];
    const reconciledExternalOrderIds = Array.from(
      new Set(
        batchLines
          .filter((l) => l.outcome === 'RECONCILED' && typeof l.paymentOrderId === 'string' && l.paymentOrderId)
          .map((l) => String(l.paymentOrderId))
      )
    );

    let syncedOrdersCount = 0;
    let settledCount = 0;
    const settledOrderIds: string[] = [];

    // Resolve runtime merchant credentials when hostel is active, OR inspect non-settled payments cleanly
    let adapter: YoupiPaymentGatewayAdapter | null = null;
    try {
      const runtime = await resolveHostelYoupiRuntimeConfig(serviceClient, hostelId);
      adapter = deps.buildAdapter
        ? deps.buildAdapter(runtime)
        : new YoupiPaymentGatewayAdapter({
            baseUrl,
            merchantId: runtime.externalMerchantId,
            apiKey: runtime.apiKey,
            webhookSecret: runtime.webhookSecret,
            previousWebhookSecrets: runtime.previousWebhookSecrets,
            fetchImpl,
          });
    } catch (rtErr) {
      if (!(rtErr instanceof MerchantMappingError) || rtErr.code !== 'MERCHANT_MAPPING_INACTIVE') {
        throw rtErr;
      }
    }

    if (adapter && reconciledExternalOrderIds.length > 0) {
      const { data: localPayments } = await serviceClient
        .from('payments')
        .select(PAYMENT_SELECT_COLS)
        .eq('hostel_id', hostelId)
        .eq('payment_mode', 'gateway')
        .eq('gateway_provider', 'youpi')
        .in('gateway_order_id', reconciledExternalOrderIds);

      for (const localRow of (localPayments || []) as unknown as StoredGatewayPaymentRow[]) {
        if (!localRow.gateway_order_id) continue;
        const statusRes = await adapter.getOrderStatusV2(localRow.gateway_order_id);
        if (statusRes.accepted && statusRes.order) {
          const outcome = await syncStaykoshOrderFromYoupiDto(
            serviceClient,
            localRow,
            statusRes.order,
            'STATUS_SYNC'
          );
          syncedOrdersCount += 1;
          if (outcome.settled) {
            settledCount += 1;
            settledOrderIds.push(localRow.gateway_order_id);
          }
        }
      }
    }

    return NextResponse.json({
      imported: true,
      hostelId,
      batch: {
        importId: parsedBody.importId ?? null,
        idempotentReplay: Boolean(parsedBody.idempotentReplay),
        totalRows: Number(parsedBody.totalRows ?? 0),
        acceptedRows: Number(parsedBody.acceptedRows ?? 0),
        rejectedRows: Number(parsedBody.rejectedRows ?? 0),
        reconciled: Number(parsedBody.reconciled ?? 0),
        duplicates: Number(parsedBody.duplicates ?? 0),
        conflicts: Number(parsedBody.conflicts ?? 0),
        unmatched: Number(parsedBody.unmatched ?? 0),
        ignored: Number(parsedBody.ignored ?? 0),
      },
      syncedOrdersCount,
      settledCount,
      settledOrderIds,
    });
  } catch (err: unknown) {
    const handled = handleUiRouteError(err);
    if (handled) return handled;
    console.error('[YouPI:statement-import:POST] Unexpected error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error importing bank statement CSV' }, { status: 500 });
  }
}

async function resolveOwnerYoupiObserverContext(
  serviceClient: SupabaseClient,
  ownerUserId: string,
  hostelId: string,
  deps: YoupiUiRouteDeps,
  options: { timeoutMs?: number } = {}
) {
  const { data: hostel, error: hostelErr } = await serviceClient
    .from('hostels')
    .select('id, owner_id, name')
    .eq('id', hostelId)
    .maybeSingle();

  if (hostelErr) throw new Error(hostelErr.message || 'Failed to verify hostel ownership');
  if (!hostel) {
    return { errorResponse: NextResponse.json({ error: 'Hostel not found' }, { status: 404 }) };
  }
  if (hostel.owner_id !== ownerUserId) {
    return {
      errorResponse: NextResponse.json({ error: 'Forbidden: Hostel ownership mismatch' }, { status: 403 }),
    };
  }

  const rawBaseUrl = (deps.getBaseUrl ?? resolveYoupiBaseUrl)();
  const allowInsecureHttp = process.env.YOUPI_ALLOW_INSECURE_HTTP?.trim().toLowerCase() === 'true';
  const baseUrl = rawBaseUrl ? validateYoupiBaseUrl(rawBaseUrl, allowInsecureHttp) : null;

  let runtime;
  try {
    runtime = await resolveHostelYoupiRuntimeConfig(serviceClient, hostelId, { allowInactiveAccount: true });
  } catch (err) {
    if (err instanceof MerchantMappingError && err.statusCode === 503) {
      return {
        hostel,
        baseUrl,
        runtime: null,
        adapter: null,
        mappingMissingReason: err.message,
      };
    }
    throw err;
  }

  const adapter = baseUrl
    ? new YoupiPaymentGatewayAdapter({
        baseUrl,
        merchantId: runtime.externalMerchantId,
        apiKey: runtime.apiKey,
        webhookSecret: runtime.webhookSecret,
        previousWebhookSecrets: runtime.previousWebhookSecrets,
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        fetchImpl: deps.fetchImpl,
      })
    : null;

  return { hostel, baseUrl, runtime, adapter, mappingMissingReason: null };
}

/**
 * GET /api/owner/payments/youpi-observers?hostelId=<uuid>
 * Returns server-side YouPI-PG receiving account mode (DIRECT_UPI | CASHFREE_PG),
 * Central Gmail OAuth observer connection status, and Android Companion paired devices.
 */
function sanitizeOwnerGmailConnection(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  const conn = raw as Record<string, unknown>;
  return {
    oauthStatus: typeof conn.oauthStatus === 'string' ? conn.oauthStatus : 'DISCONNECTED',
    hasRefreshToken: Boolean(conn.hasRefreshToken),
    isEnabled: Boolean(conn.isEnabled),
    connectedEmail: typeof conn.connectedEmail === 'string' ? conn.connectedEmail : null,
    ...(Array.isArray(conn.scopes)
      ? { scopes: conn.scopes.filter((s): s is string => typeof s === 'string') }
      : {}),
    ...(conn.tokenExpiresAt !== undefined ? { tokenExpiresAt: conn.tokenExpiresAt ?? null } : {}),
    ...(conn.consentGrantedAt !== undefined ? { consentGrantedAt: conn.consentGrantedAt ?? null } : {}),
    ...(conn.consentRevokedAt !== undefined ? { consentRevokedAt: conn.consentRevokedAt ?? null } : {}),
    ...(conn.lastPolledAt !== undefined ? { lastPolledAt: conn.lastPolledAt ?? null } : {}),
    ...(conn.lastObservationAt !== undefined ? { lastObservationAt: conn.lastObservationAt ?? null } : {}),
    ...(conn.lastError !== undefined ? { lastError: conn.lastError ?? null } : {}),
    ...(conn.emailsObservedCount !== undefined
      ? { emailsObservedCount: Number(conn.emailsObservedCount ?? 0) }
      : {}),
    ...(conn.consecutiveErrors !== undefined
      ? { consecutiveErrors: Number(conn.consecutiveErrors ?? 0) }
      : {}),
  };
}

function sanitizeOwnerGmailObserverState(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  const gmail = raw as Record<string, unknown>;
  const disclosuresObj =
    gmail.disclosures && typeof gmail.disclosures === 'object'
      ? (gmail.disclosures as Record<string, unknown>)
      : null;

  return {
    ...(gmail.oauthConfigured !== undefined ? { oauthConfigured: Boolean(gmail.oauthConfigured) } : {}),
    ...(disclosuresObj ? { disclosures: disclosuresObj } : {}),
    connection: sanitizeOwnerGmailConnection(gmail.connection),
    ...(Array.isArray(gmail.connections)
      ? {
          connections: gmail.connections
            .map((entry) => sanitizeOwnerGmailConnection(entry))
            .filter((entry): entry is Record<string, unknown> => entry !== null),
        }
      : {}),
  };
}

function sanitizeOwnerAndroidDevice(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  const dev = raw as Record<string, unknown>;
  return {
    id: typeof dev.id === 'string' ? dev.id : null,
    deviceName: typeof dev.deviceName === 'string' ? dev.deviceName : 'Android Device',
    deviceModel: typeof dev.deviceModel === 'string' ? dev.deviceModel : null,
    captureMode: typeof dev.captureMode === 'string' ? dev.captureMode : 'NOTIFICATION_LISTENER',
    appFlavor: typeof dev.appFlavor === 'string' ? dev.appFlavor : 'PLAY_STORE',
    isActive: Boolean(dev.isActive),
    ...(dev.consentGrantedAt !== undefined ? { consentGrantedAt: dev.consentGrantedAt ?? null } : {}),
    ...(dev.revokedAt !== undefined ? { revokedAt: dev.revokedAt ?? null } : {}),
    ...(dev.revokedReason !== undefined ? { revokedReason: dev.revokedReason ?? null } : {}),
    ...(dev.lastHeartbeatAt !== undefined ? { lastHeartbeatAt: dev.lastHeartbeatAt ?? null } : {}),
    ...(dev.lastObservationAt !== undefined ? { lastObservationAt: dev.lastObservationAt ?? null } : {}),
    ...(dev.lastError !== undefined ? { lastError: dev.lastError ?? null } : {}),
    ...(dev.messagesObservedCount !== undefined
      ? { messagesObservedCount: Number(dev.messagesObservedCount ?? 0) }
      : {}),
  };
}

function sanitizeOwnerAndroidObserverState(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  const android = raw as Record<string, unknown>;
  const devices = Array.isArray(android.devices)
    ? android.devices
        .map((dev) => sanitizeOwnerAndroidDevice(dev))
        .filter((dev): dev is Record<string, unknown> => dev !== null)
    : [];
  return {
    devices,
    count: typeof android.count === 'number' ? android.count : devices.length,
    ...(android.compliance !== undefined ? { compliance: android.compliance } : {}),
  };
}

export async function handleOwnerYoupiObserversGet(
  req: NextRequest,
  deps: YoupiUiRouteDeps = {}
): Promise<NextResponse> {
  try {
    const authUser = await (deps.getAuthUser ?? getAuthenticatedUserDefault)(req);
    if (!authUser) {
      return NextResponse.json({ error: 'Unauthorized: Authentication required' }, { status: 401 });
    }
    const reqUrl = new URL(req.url);
    const hostelIdParam = reqUrl.searchParams.get('hostelId')?.trim() || '';
    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();

    let targetHostelIds: string[] = [];
    let primaryHostelId = hostelIdParam;

    if (hostelIdParam === 'all') {
      const { data: ownerHostels, error: hostelsErr } = await serviceClient
        .from('hostels')
        .select('id, owner_id')
        .eq('owner_id', authUser.id);
      if (hostelsErr) {
        throw new Error(hostelsErr.message || 'Failed to verify owner hostels');
      }
      targetHostelIds = ((ownerHostels || []) as Array<{ id: string }>).map((h) => h.id);
      primaryHostelId = targetHostelIds[0] || '';
    } else {
      if (!UUID_RE.test(hostelIdParam)) {
        return NextResponse.json({ error: 'Valid hostelId query parameter is required' }, { status: 400 });
      }
      targetHostelIds = [hostelIdParam];
      primaryHostelId = hostelIdParam;
    }

    if (!primaryHostelId) {
      const localState = await loadStaykoshObserverOverview(serviceClient, {
        hostelIds: [],
        ownerId: authUser.id,
      });
      return NextResponse.json({
        hostelId: 'all',
        mapped: false,
        youpiConfigured: false,
        upstreamReachable: false,
        receivingAccount: null,
        gmail: null,
        android: null,
        overview: localState.overview,
      });
    }

    const ctx = await resolveOwnerYoupiObserverContext(serviceClient, authUser.id, primaryHostelId, deps);
    if ('errorResponse' in ctx && ctx.errorResponse) return ctx.errorResponse;

    const localGmailConfigured = resolveLocalGmailOAuthConfig(reqUrl.origin).configured;

    if (!ctx.runtime || !ctx.adapter) {
      const localState = await loadStaykoshObserverOverview(serviceClient, {
        hostelIds: targetHostelIds,
        ownerId: authUser.id,
      });
      return NextResponse.json({
        hostelId: hostelIdParam,
        mapped: Boolean(ctx.runtime),
        youpiConfigured: Boolean(ctx.baseUrl),
        upstreamReachable: false,
        message: ctx.mappingMissingReason || 'YouPI-PG backend URL is not configured on StayKosh server.',
        receivingAccount: null,
        gmail: localState.localGmailConn
          ? {
              oauthConfigured: localGmailConfigured,
              disclosures: GMAIL_OBSERVER_CONSENT_DISCLOSURE,
              connection: sanitizeOwnerGmailConnection(localState.localGmailConn),
            }
          : localGmailConfigured
          ? {
              oauthConfigured: true,
              disclosures: GMAIL_OBSERVER_CONSENT_DISCLOSURE,
              connection: {
                oauthStatus: 'DISCONNECTED',
                hasRefreshToken: false,
                isEnabled: false,
                connectedEmail: null,
              },
            }
          : null,
        android: localState.localDevices.length
          ? {
              devices: localState.localDevices,
              count: localState.localDevices.length,
              compliance: SMS_OBSERVER_CONSENT_DISCLOSURE,
            }
          : null,
        overview: localState.overview,
      });
    }

    const raId = ctx.runtime.externalReceivingAccountId;
    const [raRes, gmailRes, androidRes] = await Promise.all([
      ctx.adapter.getReceivingAccountV2(raId),
      ctx.adapter.getGmailObserverStatusV2(raId),
      ctx.adapter.listAndroidDevicesV2(raId),
    ]);

    const raObj = raRes.ok && raRes.receivingAccount ? raRes.receivingAccount : null;
    const safeReceivingAccount = raObj
      ? {
          vpa: typeof raObj.vpa === 'string' ? raObj.vpa : null,
          payeeName: typeof raObj.payeeName === 'string' ? raObj.payeeName : null,
          isActive: raObj.isActive !== false,
          paymentMode: typeof raObj.paymentMode === 'string' ? raObj.paymentMode : 'DIRECT_UPI',
        }
      : null;

    const sanitizedUpstreamGmail = gmailRes.ok ? sanitizeOwnerGmailObserverState(gmailRes.data) : null;
    const sanitizedUpstreamAndroid = androidRes.ok ? sanitizeOwnerAndroidObserverState(androidRes.data) : null;

    const localState = await loadStaykoshObserverOverview(serviceClient, {
      hostelIds: targetHostelIds,
      ownerId: authUser.id,
      upstreamGmail: sanitizedUpstreamGmail,
      upstreamAndroid: sanitizedUpstreamAndroid,
    });

    const upstreamGmailConn =
      (sanitizedUpstreamGmail?.connection as Record<string, unknown> | null | undefined) ?? null;
    const mergedGmailConn =
      localState.localGmailConn && String(localState.localGmailConn.oauthStatus || '') !== 'DISCONNECTED'
        ? sanitizeOwnerGmailConnection(localState.localGmailConn)
        : upstreamGmailConn || (localState.localGmailConn ? sanitizeOwnerGmailConnection(localState.localGmailConn) : null);

    const effectiveGmail = sanitizedUpstreamGmail
      ? {
          ...sanitizedUpstreamGmail,
          oauthConfigured: Boolean(sanitizedUpstreamGmail.oauthConfigured || localGmailConfigured),
          connection: mergedGmailConn,
        }
      : localGmailConfigured || mergedGmailConn
      ? {
          oauthConfigured: localGmailConfigured,
          disclosures: GMAIL_OBSERVER_CONSENT_DISCLOSURE,
          connection: mergedGmailConn,
        }
      : null;

    const upstreamDevices = Array.isArray(sanitizedUpstreamAndroid?.devices)
      ? (sanitizedUpstreamAndroid.devices as Array<Record<string, unknown>>)
      : [];
    const mergedDevices = [...localState.localDevices, ...upstreamDevices];
    const effectiveAndroid =
      sanitizedUpstreamAndroid || localState.localDevices.length > 0
        ? {
            ...(sanitizedUpstreamAndroid || {}),
            devices: mergedDevices,
            count: mergedDevices.length,
          }
        : null;

    return NextResponse.json({
      hostelId: hostelIdParam,
      mapped: true,
      youpiConfigured: true,
      upstreamReachable: Boolean(raRes.ok || gmailRes.ok || androidRes.ok),
      receivingAccount: safeReceivingAccount,
      gmail: effectiveGmail,
      android: effectiveAndroid,
      overview: localState.overview,
      errors: {
        receivingAccount: raRes.ok ? null : raRes.error || null,
        gmail: gmailRes.ok ? null : gmailRes.error || null,
        android: androidRes.ok ? null : androidRes.error || null,
      },
    });
  } catch (err: unknown) {
    const handled = handleUiRouteError(err);
    if (handled) return handled;
    console.error('[YouPI:observers:GET] Unexpected error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error inspecting observers' }, { status: 500 });
  }
}

/**
 * POST /api/owner/payments/youpi-observers
 * Authenticated owner actions for Gmail OAuth observer, native Android SMS/Notification devices,
 * explicit owner consent management, and YouPI-PG V2 observer forwarding.
 */
export async function handleOwnerYoupiObserversPost(
  req: NextRequest,
  deps: YoupiUiRouteDeps = {}
): Promise<NextResponse> {
  try {
    let rawBody = '';
    let body: Record<string, unknown>;
    try {
      rawBody =
        typeof (req as { text?: unknown }).text === 'function'
          ? await req.text()
          : JSON.stringify(await req.json());
      body = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    const hostelId = typeof body.hostelId === 'string' ? body.hostelId.trim() : '';
    const action = typeof body.action === 'string' ? body.action.trim() : '';
    if (!UUID_RE.test(hostelId) || !action) {
      return NextResponse.json({ error: 'hostelId (UUID) and action are required' }, { status: 400 });
    }

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();
    const reqUrl = new URL(req.url);
    const origin = reqUrl.origin;

    const devIdHeader = req.headers.get('x-staykosh-device-id')?.trim() || '';
    const devTsHeader = req.headers.get('x-staykosh-timestamp')?.trim() || '';
    const devSigHeader = req.headers.get('x-staykosh-signature')?.trim() || '';
    const hasDeviceHmacHeaders = Boolean(devIdHeader || devTsHeader || devSigHeader);

    const authUser = await (deps.getAuthUser ?? getAuthenticatedUserDefault)(req);
    if (!authUser) {
      if (!hasDeviceHmacHeaders) {
        return NextResponse.json({ error: 'Unauthorized: Authentication required' }, { status: 401 });
      }
      if (action !== 'android_ingest_event' && action !== 'android_heartbeat') {
        return NextResponse.json(
          {
            error: 'Device credentials may only submit SMS observations and heartbeats.',
            code: 'DEVICE_ACTION_FORBIDDEN',
          },
          { status: 403 }
        );
      }

      const devAuth = await authenticateAndroidDeviceHmacRequest(serviceClient, {
        deviceId: devIdHeader,
        timestampHeader: devTsHeader,
        signatureHeader: devSigHeader,
        rawBody,
        method: req.method || 'POST',
        path: reqUrl.pathname,
      });
      if (!devAuth.ok) {
        return NextResponse.json({ error: devAuth.error, code: devAuth.code }, { status: devAuth.status });
      }
      if (devAuth.hostelId !== hostelId) {
        return NextResponse.json(
          {
            error: 'Device credential is not authorized for this hostel.',
            code: 'DEVICE_HOSTEL_MISMATCH',
          },
          { status: 403 }
        );
      }

      let expectedVpa: string | null = null;
      try {
        const { data: haRow } = await serviceClient
          .from('payment_gateway_hostel_accounts')
          .select('payee_vpa')
          .eq('hostel_id', hostelId)
          .eq('is_active', true)
          .maybeSingle();
        expectedVpa = (haRow as { payee_vpa?: string | null } | null)?.payee_vpa ?? null;
      } catch {
        expectedVpa = null;
      }

      const deviceResult = await handleStaykoshLocalObserverAction(serviceClient, {
        action,
        hostelId: devAuth.hostelId,
        ownerId: devAuth.ownerId,
        expectedReceivingVpa: expectedVpa,
        body: { ...body, deviceId: devAuth.deviceId },
        origin,
        fetchImpl: deps.fetchImpl,
        viaDeviceHmac: true,
      });
      return NextResponse.json(deviceResult.payload, { status: deviceResult.status });
    }

    const ctx = await resolveOwnerYoupiObserverContext(serviceClient, authUser.id, hostelId, deps);
    if ('errorResponse' in ctx && ctx.errorResponse) return ctx.errorResponse;

    const expectedVpa = ctx.runtime?.payeeVpa || null;

    const localResult = await handleStaykoshLocalObserverAction(serviceClient, {
      action,
      hostelId,
      ownerId: authUser.id,
      expectedReceivingVpa: expectedVpa,
      body,
      origin,
      fetchImpl: deps.fetchImpl,
    });
    if (localResult.handled) {
      return NextResponse.json(localResult.payload, { status: localResult.status });
    }

    if (!ctx.runtime || !ctx.adapter) {
      return NextResponse.json(
        { error: ctx.mappingMissingReason || 'YouPI-PG backend is not configured for this hostel' },
        { status: 503 }
      );
    }

    const raId = ctx.runtime.externalReceivingAccountId;

    if (action === 'update_provider') {
      if (body.paymentMode === 'CASHFREE_PG') {
        return NextResponse.json(
          { error: 'Direct UPI only: external payment aggregator integration is disabled.' },
          { status: 400 }
        );
      }

      const res = await ctx.adapter.updateReceivingAccountV2(raId, {
        paymentMode: 'DIRECT_UPI',
      });
      if (!res.ok) {
        return NextResponse.json(
          { error: res.error || 'Failed to update Direct UPI configuration' },
          { status: res.httpStatus >= 400 ? res.httpStatus : 502 }
        );
      }
      const raObj = res.receivingAccount ?? null;
      return NextResponse.json({
        ok: true,
        receivingAccount: raObj
          ? {
              vpa: typeof raObj.vpa === 'string' ? raObj.vpa : null,
              payeeName: typeof raObj.payeeName === 'string' ? raObj.payeeName : null,
              isActive: raObj.isActive !== false,
              paymentMode: 'DIRECT_UPI',
            }
          : null,
      });
    }

    if (action === 'gmail_oauth_start') {
      if (body.consentAccepted === true) {
        await grantObserverConsent(serviceClient, {
          hostelId,
          ownerId: authUser.id,
          observerType: 'GMAIL',
          consentText: `${GMAIL_OBSERVER_CONSENT_DISCLOSURE.title}: ${GMAIL_OBSERVER_CONSENT_DISCLOSURE.whyNeeded}`,
          receivingVpa: expectedVpa,
        });
      } else {
        const { data: connRow, error: connErr } = await serviceClient
          .from('payment_observer_connections')
          .select('consent_granted')
          .eq('hostel_id', hostelId)
          .eq('observer_type', 'GMAIL')
          .maybeSingle();
        if (
          !connErr &&
          !(connRow as { consent_granted?: boolean } | null)?.consent_granted
        ) {
          return NextResponse.json(
            {
              error: 'Explicit owner Gmail consent is required before connecting Google OAuth.',
              code: 'GMAIL_CONSENT_REQUIRED',
            },
            { status: 403 }
          );
        }
        if (connErr && !isMissingObserverSchemaError(connErr)) {
          throw new Error(connErr.message || 'Failed validating Gmail consent');
        }
      }

      const returnUrl =
        typeof body.returnUrl === 'string' && body.returnUrl.trim()
          ? body.returnUrl.trim()
          : `${origin}/owner/settings/payment-methods`;
      const res = await ctx.adapter.startGmailOAuthV2(raId, returnUrl);
      if (!res.ok) {
        return NextResponse.json(
          { error: res.error || 'Unable to start Gmail OAuth consent', ...(res.data || {}) },
          { status: res.httpStatus >= 400 ? res.httpStatus : 502 }
        );
      }
      return NextResponse.json({ ok: true, ...(res.data || {}) });
    }

    if (action === 'gmail_poll') {
      const res = await ctx.adapter.pollGmailObserverV2(raId);
      if (!res.ok) {
        return NextResponse.json(
          { error: res.error || 'Unable to poll Gmail observer' },
          { status: res.httpStatus >= 400 ? res.httpStatus : 502 }
        );
      }
      return NextResponse.json({ ok: true, ...(res.data || {}) });
    }

    if (action === 'gmail_disconnect') {
      const res = await ctx.adapter.disconnectGmailObserverV2(raId, 'OWNER_DISCONNECTED_FROM_STAYKOSH');
      if (!res.ok && !localResult.payload?.localDisconnected) {
        return NextResponse.json(
          { error: res.error || 'Unable to disconnect Gmail observer' },
          { status: res.httpStatus >= 400 ? res.httpStatus : 502 }
        );
      }
      return NextResponse.json({ ok: true, ...(res.data || {}) });
    }

    if (action === 'android_pair_token') {
      const captureMode = body.allowedCaptureMode === 'SIDELOAD_SMS' ? 'SIDELOAD_SMS' : 'NOTIFICATION_LISTENER';
      if (body.consentAccepted === true) {
        await grantObserverConsent(serviceClient, {
          hostelId,
          ownerId: authUser.id,
          observerType: 'ANDROID_SMS',
          consentText: `${SMS_OBSERVER_CONSENT_DISCLOSURE.title}: ${SMS_OBSERVER_CONSENT_DISCLOSURE.whyNeeded}`,
          receivingVpa: expectedVpa,
        });
      }
      const res = await ctx.adapter.createAndroidPairTokenV2(raId, captureMode);
      if (!res.ok) {
        return NextResponse.json(
          { error: res.error || 'Unable to generate Android pairing token' },
          { status: res.httpStatus >= 400 ? res.httpStatus : 502 }
        );
      }
      return NextResponse.json({
        ok: true,
        baseUrl: ctx.baseUrl,
        ...(res.data || {}),
      });
    }

    if (action === 'android_revoke_device') {
      const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
      if (!deviceId) {
        return NextResponse.json({ error: 'deviceId is required' }, { status: 400 });
      }
      // Also revoke locally if present in payment_observer_devices
      if (UUID_RE.test(deviceId)) {
        const { data: localDev } = await serviceClient
          .from('payment_observer_devices')
          .update({
            is_active: false,
            permission_status: 'REVOKED',
            device_secret_encrypted: null,
            revoked_at: new Date().toISOString(),
            revoked_reason: 'OWNER_REVOKED_FROM_STAYKOSH',
          })
          .eq('id', deviceId)
          .eq('hostel_id', hostelId)
          .eq('owner_id', authUser.id)
          .select('id')
          .maybeSingle();
        if (localDev) {
          return NextResponse.json({ ok: true, revoked: true });
        }
      }
      const res = await ctx.adapter.revokeAndroidDeviceV2(deviceId, 'OWNER_REVOKED_FROM_STAYKOSH');
      if (!res.ok) {
        return NextResponse.json(
          { error: res.error || 'Unable to revoke Android device' },
          { status: res.httpStatus >= 400 ? res.httpStatus : 502 }
        );
      }
      return NextResponse.json({ ok: true, ...(res.data || {}) });
    }

    return NextResponse.json({ error: `Unsupported observer action: ${action}` }, { status: 400 });
  } catch (err: unknown) {
    const handled = handleUiRouteError(err);
    if (handled) return handled;
    console.error('[YouPI:observers:POST] Unexpected error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error processing observer action' }, { status: 500 });
  }
}

/**
 * POST /api/owner/payments/youpi-verify
 * Verifies an owner's hostel YouPI-PG merchant & receiving-account configuration live
 * using decrypted per-owner merchant credentials server-side (never exposes keys or admin token).
 */
export async function handleOwnerYoupiVerifyPost(
  req: NextRequest,
  deps: YoupiUiRouteDeps = {}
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
    if (!UUID_RE.test(hostelId)) {
      return NextResponse.json({ error: 'Valid hostelId UUID is required' }, { status: 400 });
    }

    const syncVpa = body.syncVpa === true;
    const requestedVpa =
      typeof body.payeeVpa === 'string' && body.payeeVpa.trim()
        ? validateOptionalUpiVpa(body.payeeVpa)
        : null;
    const requestedPayeeName =
      typeof body.payeeName === 'string' && body.payeeName.trim() ? body.payeeName.trim() : null;

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();
    const ctx = await resolveOwnerYoupiObserverContext(serviceClient, authUser.id, hostelId, deps, {
      timeoutMs: 7500,
    });
    if ('errorResponse' in ctx && ctx.errorResponse) return ctx.errorResponse;

    if (!ctx.runtime) {
      const msg = ctx.mappingMissingReason || 'YouPI merchant mapping is not configured for this hostel.';
      return NextResponse.json(
        {
          verified: false,
          hostelId,
          checkedAt: new Date().toISOString(),
          summary: msg,
          error: msg,
          checks: {
            mappingPresent: false,
            upstreamReachable: Boolean(ctx.baseUrl),
            merchantActive: false,
            receivingAccountActive: false,
            vpaMatches: false,
            webhookConfigured: false,
          },
        },
        { status: 400 }
      );
    }

    if (!ctx.baseUrl || !ctx.adapter) {
      const msg = 'YouPI-PG backend URL is not configured on StayKosh server.';
      return NextResponse.json(
        {
          verified: false,
          hostelId,
          checkedAt: new Date().toISOString(),
          summary: msg,
          error: msg,
          checks: {
            mappingPresent: true,
            upstreamReachable: false,
            merchantActive: false,
            receivingAccountActive: false,
            vpaMatches: false,
            webhookConfigured: false,
          },
        },
        { status: 503 }
      );
    }

    const runtime = ctx.runtime;
    const targetVpa = requestedVpa || runtime.payeeVpa;
    const targetPayeeName = requestedPayeeName || runtime.payeeName;

    let syncError: string | null = null;
    if (syncVpa) {
      if (!targetVpa) {
        syncError = 'Receiving UPI ID is required before syncing with YouPI-PG.';
      } else {
        const syncRes = await ctx.adapter.updateReceivingAccountV2(runtime.externalReceivingAccountId, {
          vpa: targetVpa,
          ...(targetPayeeName ? { payeeName: targetPayeeName } : {}),
        });
        if (!syncRes.ok) {
          syncError = syncRes.error || 'Failed to sync receiving UPI ID to YouPI-PG.';
        }
      }
    }

    const [meRes, raRes] = await Promise.all([
      ctx.adapter.getMerchantMeV2(),
      ctx.adapter.getReceivingAccountV2(runtime.externalReceivingAccountId),
    ]);

    const upstreamTimedOut =
      meRes.httpStatus === 504 ||
      raRes.httpStatus === 504 ||
      meRes.httpStatus === 408 ||
      raRes.httpStatus === 408;
    const upstreamReachable = Boolean(
      meRes.ok || raRes.ok || (!upstreamTimedOut && meRes.httpStatus < 500 && raRes.httpStatus < 500)
    );
    const merchantObj =
      meRes.ok && meRes.data && typeof meRes.data.merchant === 'object' && meRes.data.merchant
        ? (meRes.data.merchant as Record<string, unknown>)
        : null;
    const raObj = raRes.ok ? raRes.receivingAccount ?? null : null;

    const merchantIdMatch =
      Boolean(merchantObj) &&
      (!merchantObj?.id || String(merchantObj.id) === runtime.externalMerchantId);
    const merchantActive = Boolean(
      meRes.ok &&
        merchantObj &&
        merchantIdMatch &&
        String(merchantObj.status || '').toUpperCase() === 'ACTIVE'
    );

    const raIdMatch =
      Boolean(raObj) &&
      (!raObj?.id || String(raObj.id) === runtime.externalReceivingAccountId);
    const raMerchantMatch =
      Boolean(raObj) &&
      Boolean(raObj?.merchantId) &&
      String(raObj?.merchantId) === runtime.externalMerchantId;
    const receivingAccountActive = Boolean(
      raRes.ok && raObj && raIdMatch && raMerchantMatch && raObj.isActive !== false
    );

    const upstreamVpa = typeof raObj?.vpa === 'string' ? raObj.vpa.trim().toLowerCase() : null;
    const vpaMatches = Boolean(
      upstreamVpa && (!targetVpa || upstreamVpa === targetVpa.trim().toLowerCase())
    );

    let webhookUrlReady = true;
    let webhookUrlIssue: string | null = null;
    if (merchantObj && Object.prototype.hasOwnProperty.call(merchantObj, 'webhookUrl')) {
      const rawWebhookUrl =
        typeof merchantObj.webhookUrl === 'string' ? merchantObj.webhookUrl.trim() : '';
      if (!rawWebhookUrl) {
        webhookUrlReady = false;
        webhookUrlIssue = 'YouPI-PG merchant webhookUrl is missing; webhooks cannot deliver to StayKosh.';
      } else {
        try {
          const parsedUrl = new URL(rawWebhookUrl);
          const allowInsecureHttp =
            process.env.YOUPI_ALLOW_INSECURE_HTTP?.trim().toLowerCase() === 'true';
          const protocolOk =
            parsedUrl.protocol === 'https:' || (allowInsecureHttp && parsedUrl.protocol === 'http:');
          const pathOk = parsedUrl.pathname.endsWith('/api/payments/youpi/webhook');
          if (!protocolOk || !pathOk) {
            webhookUrlReady = false;
            webhookUrlIssue =
              'YouPI-PG merchant webhookUrl does not target StayKosh /api/payments/youpi/webhook.';
          }
        } catch {
          webhookUrlReady = false;
          webhookUrlIssue = 'YouPI-PG merchant webhookUrl is malformed.';
        }
      }
    }

    const webhookConfigured = Boolean(
      runtime.webhookSecret &&
        meRes.ok &&
        merchantObj &&
        merchantObj.hasWebhookSecret !== false &&
        webhookUrlReady
    );

    const mappingStatus = await getOwnerYoupiHostelMappingStatus(serviceClient, authUser.id, hostelId);
    const gatewayEnabled = (deps.isGatewayEnabled ?? isPaymentGatewayEnabled)();
    const verified = Boolean(
      upstreamReachable &&
        merchantActive &&
        receivingAccountActive &&
        vpaMatches &&
        webhookConfigured &&
        mappingStatus.configured &&
        !syncError
    );

    const warnings: string[] = [];
    if (syncError) warnings.push(syncError);
    if (!meRes.ok) warnings.push(meRes.error || 'Unable to verify merchant API credential.');
    if (!raRes.ok) warnings.push(raRes.error || 'Receiving account not found or belongs to another merchant.');
    if (meRes.ok && !merchantIdMatch) warnings.push('Merchant credential mismatch detected (fail-closed).');
    if (meRes.ok && merchantObj && merchantIdMatch && String(merchantObj.status || '').toUpperCase() !== 'ACTIVE') {
      warnings.push('YouPI-PG merchant account status is not ACTIVE.');
    }
    if (raRes.ok && raObj && (!raIdMatch || !raMerchantMatch)) {
      warnings.push('Receiving account ownership mismatch detected.');
    }
    if (raRes.ok && raObj && raObj.isActive === false) warnings.push('Receiving account is inactive in YouPI-PG.');
    if (raRes.ok && targetVpa && upstreamVpa && upstreamVpa !== targetVpa.toLowerCase()) {
      warnings.push(`Configured UPI ID (${targetVpa}) differs from YouPI receiving account (${upstreamVpa}).`);
    }
    if (!runtime.webhookSecret) {
      warnings.push('StayKosh webhook signing secret is missing for this merchant.');
    }
    if (meRes.ok && merchantObj && merchantObj.hasWebhookSecret === false) {
      warnings.push('YouPI-PG reports merchant webhook signing secret is not configured.');
    }
    if (webhookUrlIssue) warnings.push(webhookUrlIssue);
    if (!mappingStatus.isActive) {
      warnings.push('Hostel YouPI gateway mapping is currently deactivated in StayKosh.');
    }
    if (!gatewayEnabled) {
      warnings.push('Platform PAYMENT_GATEWAY_ENABLED is currently false (safe pre-activation mode).');
    }

    const summary = verified
      ? gatewayEnabled
        ? 'Hostel YouPI-PG configuration verified and ready for student online UPI checkout.'
        : 'Hostel YouPI-PG configuration verified & ready (awaiting platform PAYMENT_GATEWAY_ENABLED activation).'
      : warnings[0] || 'YouPI-PG configuration verification incomplete.';

    const checkedAt = new Date().toISOString();
    await recordYoupiConfigAuditLog(serviceClient, {
      hostelId,
      actorType: 'OWNER',
      action: 'OWNER_YOUPI_CONFIG_VERIFIED',
      nextStatus: verified ? 'VERIFIED' : 'INCOMPLETE',
      details: {
        verified,
        upstreamReachable,
        merchantActive,
        receivingAccountActive,
        vpaMatches,
        webhookConfigured,
        summary,
        checkedAt,
      },
    });

    const responseStatus = !upstreamReachable ? (upstreamTimedOut ? 504 : 502) : 200;

    return NextResponse.json(
      {
        verified,
        checkedAt,
        hostelId,
        hostelReady: mappingStatus.configured,
        gatewayEnabled,
        checks: {
          mappingPresent: true,
          upstreamReachable,
          merchantActive,
          receivingAccountActive,
          vpaMatches,
          webhookConfigured,
        },
        receivingAccount: raObj
          ? {
              vpa: upstreamVpa,
              payeeName: typeof raObj.payeeName === 'string' ? raObj.payeeName : runtime.payeeName,
              isActive: raObj.isActive !== false,
              paymentMode: typeof raObj.paymentMode === 'string' ? raObj.paymentMode : 'DIRECT_UPI',
              providerEnvironment:
                typeof raObj.providerEnvironment === 'string' ? raObj.providerEnvironment : 'SANDBOX',
            }
          : null,
        warnings,
        summary,
        ...(!verified ? { error: summary } : {}),
      },
      { status: responseStatus }
    );
  } catch (err: unknown) {
    const handled = handleUiRouteError(err);
    if (handled) return handled;
    console.error('[YouPI:verify:POST] Unexpected error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error verifying YouPI configuration' }, { status: 500 });
  }
}
