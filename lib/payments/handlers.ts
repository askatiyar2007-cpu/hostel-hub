import { NextRequest, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/server';
import { resolvePaymentGatewayAdapter } from './adapter';
import { getPaymentServiceClient, PaymentServiceConfigError } from './service-client';
import type { PaymentGatewayAdapter } from './types';

export interface PaymentRouteDeps {
  getAuthUser?: (req?: NextRequest) => Promise<{ id: string; email?: string | null } | null>;
  getServiceClient?: () => SupabaseClient;
  getAdapter?: () => PaymentGatewayAdapter;
  isProduction?: () => boolean;
}

interface GatewayPaymentRecord {
  id: string;
  student_fees_id: string | null;
  fee_id: string | null;
  student_id: string;
  allocation_id: string | null;
  hostel_id: string | null;
  amount: number | null;
  amount_paid: number | null;
  payment_method: string | null;
  payment_mode: string | null;
  payment_status: string | null;
  status: string | null;
  gateway_order_id: string | null;
  gateway_payment_id: string | null;
  reference_number: string | null;
  paid_date: string | null;
  notes: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isCollectedPayment(p: {
  status?: string | null;
  payment_status?: string | null;
  amount?: number | null;
  amount_paid?: number | null;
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

async function getAuthenticatedUserDefault(
  req?: NextRequest
): Promise<{ id: string; email?: string | null } | null> {
  const supabaseAuth = await createClient(req);
  const {
    data: { user },
    error,
  } = await supabaseAuth.auth.getUser();
  if (error || !user) return null;
  return { id: user.id, email: user.email };
}

async function notifyOwnerPaymentSuccess(
  serviceClient: SupabaseClient,
  params: {
    hostelId?: string | null;
    studentId?: string | null;
    monthYear?: string | null;
    amount: number;
    paymentId?: string | null;
  }
) {
  try {
    if (!params.hostelId) return;
    const { data: hostel } = await serviceClient
      .from('hostels')
      .select('owner_id, name')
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

    const periodLabel = params.monthYear || 'Rent';
    await serviceClient.from('notifications').insert({
      user_id: hostel.owner_id,
      title: 'Online Rent Payment Received',
      message: `${studentName} completed online rent payment of ₹${Number(params.amount).toLocaleString('en-IN')} (${periodLabel}).`,
      type: 'payment',
      read: false,
    });
  } catch (err) {
    console.warn('[Payments] Non-fatal owner notification failure:', err);
  }
}

async function resolveCallerMatchesStudent(
  serviceClient: SupabaseClient,
  authUserId: string,
  feeStudentId: string
): Promise<{ matched: boolean; studentEmail?: string | null; studentPhone?: string | null; studentName?: string | null }> {
  const { data: profile } = await serviceClient
    .from('profiles')
    .select('id, user_id, full_name, email, phone_number')
    .eq('user_id', authUserId)
    .maybeSingle();

  let student: { id: string; profile_id: string | null; phone_number?: string | null } | null = null;
  if (profile?.id) {
    const { data: stuByProfile } = await serviceClient
      .from('students')
      .select('id, profile_id')
      .eq('profile_id', profile.id)
      .maybeSingle();
    student = stuByProfile
      ? { ...stuByProfile, phone_number: profile.phone_number ?? null }
      : null;
  }

  if (!student) {
    const { data: stuDirect } = await serviceClient
      .from('students')
      .select('id, profile_id')
      .eq('profile_id', authUserId)
      .maybeSingle();
    student = stuDirect
      ? { ...stuDirect, phone_number: profile?.phone_number ?? null }
      : null;
  }

  const matched =
    Boolean(student && (student.id === feeStudentId || student.profile_id === feeStudentId)) ||
    Boolean(profile && (profile.id === feeStudentId || profile.user_id === feeStudentId)) ||
    authUserId === feeStudentId;

  return {
    matched,
    studentEmail: profile?.email || null,
    studentPhone: student?.phone_number || profile?.phone_number || null,
    studentName: profile?.full_name || null,
  };
}

async function findGatewayPaymentRow(
  serviceClient: SupabaseClient,
  orderId: string,
  fallbackPaymentId?: string,
  fallbackTrackingOrderId?: string
): Promise<GatewayPaymentRecord | null> {
  const selectCols =
    'id, student_fees_id, fee_id, student_id, allocation_id, hostel_id, amount, amount_paid, payment_method, payment_mode, payment_status, status, gateway_order_id, gateway_payment_id, reference_number, paid_date, notes';

  const lookupKeys = Array.from(
    new Set([orderId, fallbackTrackingOrderId].filter((v): v is string => Boolean(v && v.trim())))
  );

  for (const key of lookupKeys) {
    const { data: byGatewayOrder } = await serviceClient
      .from('payments')
      .select(selectCols)
      .eq('gateway_order_id', key)
      .maybeSingle();
    if (byGatewayOrder) return byGatewayOrder;

    const { data: byRef } = await serviceClient
      .from('payments')
      .select(selectCols)
      .eq('reference_number', key)
      .maybeSingle();
    if (byRef) return byRef;

    if (UUID_RE.test(key)) {
      const { data: byId } = await serviceClient
        .from('payments')
        .select(selectCols)
        .eq('id', key)
        .maybeSingle();
      if (byId) return byId;
    }
  }

  if (fallbackPaymentId && UUID_RE.test(fallbackPaymentId)) {
    const { data: byFallbackId } = await serviceClient
      .from('payments')
      .select(selectCols)
      .eq('id', fallbackPaymentId)
      .maybeSingle();
    if (byFallbackId) return byFallbackId;
  }

  return null;
}

/**
 * POST /api/payments/create-order
 * Scope: HOSTEL RENT LEDGER (`student_fees`) ONLY — electricity charges are never added or payable here.
 */
export async function handleCreateOrder(
  req: NextRequest,
  deps: PaymentRouteDeps = {}
): Promise<NextResponse> {
  try {
    const getAuthUser = deps.getAuthUser ?? getAuthenticatedUserDefault;
    const authUser = await getAuthUser(req);
    if (!authUser) {
      return NextResponse.json({ error: 'Unauthorized: Authentication required' }, { status: 401 });
    }

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    const { fee_id, amount, purpose } = body || {};

    if (purpose !== undefined && purpose !== 'hostel_fee') {
      return NextResponse.json(
        { error: 'Unsupported payment purpose: online gateway only settles hostel_fee rent ledger items.' },
        { status: 400 }
      );
    }

    if (!fee_id || typeof fee_id !== 'string' || !UUID_RE.test(fee_id)) {
      return NextResponse.json({ error: 'Valid student fee_id UUID is required' }, { status: 400 });
    }

    const adapter = (deps.getAdapter ?? resolvePaymentGatewayAdapter)();
    if (!adapter.isEnabled()) {
      return NextResponse.json(
        {
          error:
            'Online payment gateway is currently disabled pending Phase 2 provider activation. Please submit manual payment proof or contact your hostel owner.',
          gateway_enabled: false,
          provider: adapter.providerId,
        },
        { status: 503 }
      );
    }

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();

    // 1. Fetch authoritative hostel rent record (`student_fees`) — NEVER add electricity charges
    const { data: fee, error: feeError } = await serviceClient
      .from('student_fees')
      .select('id, student_id, allocation_id, hostel_id, month_year, amount_due, amount, status, due_date')
      .eq('id', fee_id)
      .maybeSingle();

    if (feeError) {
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
        { error: 'Security deposits are settled separately and are not eligible for online rent checkout.' },
        { status: 400 }
      );
    }

    const authoritativeRentTotal = Number(fee.amount_due ?? fee.amount ?? 0);
    if (!Number.isFinite(authoritativeRentTotal) || authoritativeRentTotal <= 0) {
      return NextResponse.json({ error: 'Hostel fee has invalid non-positive amount' }, { status: 400 });
    }

    // 2. Calculate previously collected payments strictly using verified live columns
    const { data: existingPayments, error: existingPayErr } = await serviceClient
      .from('payments')
      .select('id, amount, amount_paid, status, payment_status, payment_mode, gateway_order_id, gateway_payment_id')
      .or(`student_fees_id.eq.${fee_id},fee_id.eq.${fee_id}`);

    if (existingPayErr) {
      return NextResponse.json({ error: 'Failed to check existing payment ledger' }, { status: 500 });
    }

    const totalAlreadyPaid = (existingPayments || [])
      .filter(isCollectedPayment)
      .reduce((sum, p) => sum + Number(p.amount_paid ?? p.amount ?? 0), 0);

    const remainingBalance = Number(Math.max(0, authoritativeRentTotal - totalAlreadyPaid).toFixed(2));
    if (remainingBalance <= 0) {
      return NextResponse.json({ error: 'Fee is already fully settled' }, { status: 400 });
    }

    if (amount !== undefined && amount !== null) {
      const requestedAmount = Number(amount);
      if (!Number.isFinite(requestedAmount) || Math.abs(requestedAmount - remainingBalance) > 0.01) {
        return NextResponse.json(
          {
            error: `Payment amount must match authoritative remaining hostel rent balance (₹${remainingBalance}). Electricity charges are tracked separately.`,
            expected_rent_balance: remainingBalance,
          },
          { status: 400 }
        );
      }
    }

    // 3. Reserve atomically in DB FIRST via service_role RPC (NO direct insert fallback)
    const trackingOrderId = `order_${fee_id.slice(0, 8)}_${Date.now()}`;
    const { data: orderRpcResult, error: rpcError } = await serviceClient.rpc(
      'create_gateway_payment_order',
      {
        p_fee_id: fee_id,
        p_gateway_order_id: trackingOrderId,
        p_amount: remainingBalance,
        p_notes: `Gateway order initialized via ${adapter.providerId} (${adapter.mode})`,
        p_payment_method: adapter.providerId === 'disabled' ? 'gateway' : adapter.providerId,
      }
    );

    if (rpcError) {
      console.error('[Payments:create-order] Reservation RPC error:', rpcError);
      return NextResponse.json(
        { error: rpcError.message || 'Failed to initialize gateway payment reservation' },
        { status: 409 }
      );
    }

    if (!orderRpcResult || orderRpcResult.success !== true) {
      return NextResponse.json(
        {
          error: orderRpcResult?.error || 'An active payment session is already in progress for this fee',
          conflict_type: orderRpcResult?.conflict_type,
          active_order_id: orderRpcResult?.active_order_id,
        },
        { status: 409 }
      );
    }

    const reservationPaymentId: string = orderRpcResult.payment_id;

    // 4. Invoke provider-independent adapter to create checkout order externally
    const gatewayResult = await adapter.createOrder({
      paymentId: reservationPaymentId,
      trackingOrderId,
      feeId: fee_id,
      amountInRupees: remainingBalance,
      currency: 'INR',
      studentEmail: callerIdentity.studentEmail || authUser.email,
      studentPhone: callerIdentity.studentPhone,
      studentName: callerIdentity.studentName,
      description: `Hostel Rent - ${fee.month_year || 'Fee'}`,
      metadata: {
        paymentId: reservationPaymentId,
        trackingOrderId,
        feeId: fee_id,
      },
    });

    if (gatewayResult.outcome === 'definitive_rejection') {
      const { error: failErr } = await serviceClient.rpc('fail_gateway_payment', {
        p_order_id: trackingOrderId,
        p_notes: `Gateway definitively rejected order creation (${gatewayResult.httpStatus ?? 'rejected'}): ${gatewayResult.message || 'rejected'}`,
        p_provider_event_id: null,
        p_provider: adapter.providerId,
      });
      if (failErr) {
        console.error('[Payments:create-order] Failed to release definitely rejected reservation:', failErr);
        return NextResponse.json(
          {
            error: 'Payment gateway rejected order creation and reservation release requires reconciliation.',
            trackingId: trackingOrderId,
          },
          { status: 500 }
        );
      }
      return NextResponse.json(
        { error: gatewayResult.message || 'Payment gateway rejected order creation' },
        { status: gatewayResult.httpStatus === 400 ? 400 : 502 }
      );
    }

    if (gatewayResult.outcome === 'ambiguous' || !gatewayResult.accepted) {
      // Do NOT release reservation on uncertain outcome; retain pending lock & annotate via RPC
      const { error: noteErr } = await serviceClient.rpc('mark_gateway_order_ambiguous', {
        p_payment_id: reservationPaymentId,
        p_note: `[AMBIGUOUS GATEWAY OUTCOME: ${gatewayResult.httpStatus ?? 'network'}] ${gatewayResult.message || 'Uncertain gateway response'} — reservation retained for reconciliation.`,
      });
      if (noteErr) {
        console.error('[Payments:create-order] Failed to persist ambiguous audit note via RPC:', noteErr);
      }

      return NextResponse.json(
        {
          error:
            'Payment gateway returned an uncertain response. Your active session lock is retained for reconciliation; do not retry until reconciled.',
          trackingId: trackingOrderId,
        },
        { status: gatewayResult.httpStatus === 408 ? 504 : 502 }
      );
    }

    const finalOrderId = gatewayResult.providerOrderId || trackingOrderId;

    if (finalOrderId !== trackingOrderId) {
      const { data: attachRes, error: attachErr } = await serviceClient.rpc(
        'attach_gateway_order_reference',
        {
          p_payment_id: reservationPaymentId,
          p_gateway_order_id: finalOrderId,
          p_notes: `Gateway external order attached (${finalOrderId})`,
        }
      );

      if (attachErr || !attachRes || attachRes.success !== true) {
        console.error(
          '[Payments:create-order] CRITICAL PERSISTENCE FAILURE: Do not release blindly.',
          { paymentId: reservationPaymentId, trackingOrderId, finalOrderId, attachErr }
        );
        return NextResponse.json(
          {
            error:
              'Order was created with provider but could not persist order reference cleanly. Reference retained for reconciliation.',
            paymentId: reservationPaymentId,
            trackingId: trackingOrderId,
          },
          { status: 500 }
        );
      }
    }

    return NextResponse.json({
      orderId: finalOrderId,
      trackingId: trackingOrderId,
      paymentId: reservationPaymentId,
      amount: remainingBalance,
      currency: 'INR',
      provider: adapter.providerId,
      mode: adapter.mode,
      paymentLink: gatewayResult.paymentLink || null,
    });
  } catch (error: unknown) {
    if (error instanceof PaymentServiceConfigError) {
      console.error('[Payments:create-order] Service configuration error:', error.message);
      return NextResponse.json({ error: 'Server payment gateway configuration error' }, { status: 500 });
    }
    console.error('[Payments:create-order] Unexpected error:', error);
    return NextResponse.json({ error: 'Internal server error initializing payment' }, { status: 500 });
  }
}

/**
 * POST /api/payments/verify
 * Verifies payment settlement server-side via configured adapter and settles atomically via confirm_gateway_payment RPC.
 */
export async function handleVerifyPayment(
  req: NextRequest,
  deps: PaymentRouteDeps = {}
): Promise<NextResponse> {
  try {
    const getAuthUser = deps.getAuthUser ?? getAuthenticatedUserDefault;
    const authUser = await getAuthUser(req);
    if (!authUser) {
      return NextResponse.json({ error: 'Unauthorized: Authentication required' }, { status: 401 });
    }

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    const { order_id, payment_id, signature } = body || {};
    if (!order_id || typeof order_id !== 'string' || !order_id.trim()) {
      return NextResponse.json({ error: 'Missing required order_id' }, { status: 400 });
    }

    const normalizedOrderId = order_id.trim();
    const adapter = (deps.getAdapter ?? resolvePaymentGatewayAdapter)();
    if (!adapter.isEnabled()) {
      return NextResponse.json(
        {
          error: 'Online payment gateway is disabled pending Phase 2 provider activation.',
          gateway_enabled: false,
        },
        { status: 503 }
      );
    }

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();
    const payment = await findGatewayPaymentRow(serviceClient, normalizedOrderId);

    if (!payment) {
      return NextResponse.json({ error: 'Payment order not found' }, { status: 404 });
    }

    const callerIdentity = await resolveCallerMatchesStudent(
      serviceClient,
      authUser.id,
      payment.student_id
    );
    if (!callerIdentity.matched) {
      return NextResponse.json(
        { error: 'Forbidden: You are not authorized to verify this payment' },
        { status: 403 }
      );
    }

    if (payment.payment_mode === 'manual' && !payment.gateway_order_id) {
      return NextResponse.json(
        { error: 'Manual payment records cannot be verified via gateway verification endpoint' },
        { status: 400 }
      );
    }

    if (
      (payment.status === 'completed' || payment.status === 'verified') &&
      (payment.payment_status === 'completed' ||
        payment.payment_status === 'verified' ||
        payment.payment_status === 'overpaid')
    ) {
      return NextResponse.json({
        success: true,
        already_processed: true,
        payment_id: payment.id,
        fee_id: payment.student_fees_id || payment.fee_id,
      });
    }

    const expectedAmount = Number(payment.amount ?? payment.amount_paid ?? 0);
    if (!Number.isFinite(expectedAmount) || expectedAmount <= 0) {
      return NextResponse.json({ error: 'Invalid stored order amount' }, { status: 400 });
    }

    const verifyResult = await adapter.verifyPayment({
      orderId: normalizedOrderId,
      paymentId: payment_id ? String(payment_id) : null,
      signature: signature ? String(signature) : null,
      expectedAmountInRupees: expectedAmount,
    });

    if (verifyResult.status === 'pending') {
      return NextResponse.json(
        {
          success: false,
          status: 'pending',
          recoverable: true,
          message: verifyResult.reason || 'Payment is still awaiting settlement from the gateway.',
        },
        { status: 202 }
      );
    }

    if (verifyResult.status === 'unconfigured') {
      return NextResponse.json(
        { error: verifyResult.reason || 'Payment verification gateway configuration is incomplete' },
        { status: 503 }
      );
    }

    if (
      !verifyResult.verified &&
      verifyResult.status === 'failed' &&
      typeof verifyResult.reason === 'string' &&
      verifyResult.reason.startsWith('Gateway reported payment status ')
    ) {
      const { error: failErr } = await serviceClient.rpc('fail_gateway_payment', {
        p_order_id: normalizedOrderId,
        p_notes: verifyResult.reason,
        p_provider_event_id: null,
        p_provider: adapter.providerId,
      });
      if (failErr) {
        console.error('[Payments:verify] Failed to record server-verified gateway failure:', failErr);
      }
      return NextResponse.json({ error: verifyResult.reason }, { status: 400 });
    }

    if (!verifyResult.verified || !verifyResult.signatureValid || !verifyResult.providerPaymentId) {
      // Do NOT call fail_gateway_payment on untrusted client proof errors (missing payment_id, bad signature,
      // transient verification failure); leave the reservation recoverable for webhooks or valid retry.
      return NextResponse.json(
        {
          error: verifyResult.reason || 'Payment verification failed',
          recoverable: true,
        },
        { status: 400 }
      );
    }

    if (verifyResult.currency !== 'INR') {
      const { error: failErr } = await serviceClient.rpc('fail_gateway_payment', {
        p_order_id: normalizedOrderId,
        p_notes: `Currency mismatch during verify: ${verifyResult.currency}`,
        p_provider_event_id: null,
        p_provider: adapter.providerId,
      });
      if (failErr) {
        console.error('[Payments:verify] Failed to record currency mismatch failure:', failErr);
      }
      return NextResponse.json(
        { error: `Invalid currency: expected INR, got ${verifyResult.currency}` },
        { status: 400 }
      );
    }

    const capturedAmount = Number(verifyResult.capturedAmountRupees ?? expectedAmount);
    if (Math.abs(capturedAmount - expectedAmount) > 0.01) {
      const { error: failErr } = await serviceClient.rpc('fail_gateway_payment', {
        p_order_id: normalizedOrderId,
        p_notes: `Captured amount mismatch during verify: expected ${expectedAmount}, got ${capturedAmount}`,
        p_provider_event_id: null,
        p_provider: adapter.providerId,
      });
      if (failErr) {
        console.error('[Payments:verify] Failed to record amount mismatch failure:', failErr);
      }
      return NextResponse.json(
        { error: 'Captured amount does not match expected rent amount' },
        { status: 400 }
      );
    }

    const { data: confirmResult, error: confirmErr } = await serviceClient.rpc(
      'confirm_gateway_payment',
      {
        p_order_id: normalizedOrderId,
        p_gateway_payment_id: verifyResult.providerPaymentId,
        p_amount: capturedAmount,
        p_gateway_signature: signature ? String(signature) : null,
        p_notes: `Verified via /api/payments/verify (${adapter.providerId})`,
        p_provider_event_id: null,
        p_provider: adapter.providerId,
      }
    );

    if (confirmErr || !confirmResult || confirmResult.success !== true) {
      return NextResponse.json(
        { error: confirmErr?.message || 'Atomic settlement confirmation failed' },
        { status: 500 }
      );
    }

    if (!confirmResult.already_processed) {
      await notifyOwnerPaymentSuccess(serviceClient, {
        hostelId: confirmResult.hostel_id,
        studentId: confirmResult.student_id,
        monthYear: confirmResult.month_year,
        amount: expectedAmount,
        paymentId: confirmResult.payment_id,
      });
    }

    return NextResponse.json({
      success: true,
      already_processed: Boolean(confirmResult.already_processed),
      overpayment_detected: Boolean(confirmResult.overpayment_detected),
      payment_id: confirmResult.payment_id,
      fee_id: confirmResult.fee_id,
      fee_status: confirmResult.fee_status,
    });
  } catch (error: unknown) {
    if (error instanceof PaymentServiceConfigError) {
      console.error('[Payments:verify] Service configuration error:', error.message);
      return NextResponse.json({ error: 'Server payment gateway configuration error' }, { status: 500 });
    }
    console.error('[Payments:verify] Unexpected error:', error);
    return NextResponse.json({ error: 'Internal server error verifying payment' }, { status: 500 });
  }
}

/**
 * POST /api/payments/webhook
 * Asynchronous cryptographic webhook verification + atomic RPC settlement + event idempotency.
 */
export async function handlePaymentWebhook(
  req: NextRequest,
  deps: PaymentRouteDeps = {}
): Promise<NextResponse> {
  try {
    console.log('Payment webhook received for order inspection');
    const adapter = (deps.getAdapter ?? resolvePaymentGatewayAdapter)();
    if (!adapter.isEnabled()) {
      return NextResponse.json(
        {
          error: 'Online payment gateway is disabled; webhook endpoint is inactive.',
          gateway_enabled: false,
          provider: adapter.providerId,
        },
        { status: 503 }
      );
    }

    const rawBody = await req.text();
    const isProd = (deps.isProduction ?? (() => process.env.NODE_ENV === 'production'))();

    const parsedEvent = adapter.parseAndVerifyWebhook(rawBody, req.headers);

    if (parsedEvent.missingSignature) {
      return NextResponse.json(
        { error: parsedEvent.error || 'Unauthorized: Missing webhook signature header' },
        { status: 401 }
      );
    }

    if (!parsedEvent.secretConfigured) {
      return NextResponse.json(
        {
          error: isProd
            ? 'Server configuration error: webhook secret required'
            : 'Unauthorized: Webhook secret not configured',
        },
        { status: isProd ? 500 : 401 }
      );
    }

    if (!parsedEvent.signatureValid) {
      return NextResponse.json(
        { error: parsedEvent.error || 'Unauthorized: Invalid webhook signature' },
        { status: 401 }
      );
    }

    if (!parsedEvent.orderId) {
      return NextResponse.json(
        { error: parsedEvent.error || 'Webhook payload missing order identifier' },
        { status: 400 }
      );
    }

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();

    const payment = await findGatewayPaymentRow(
      serviceClient,
      parsedEvent.orderId,
      parsedEvent.fallbackPaymentId,
      parsedEvent.fallbackTrackingOrderId
    );

    if (!payment) {
      return NextResponse.json({ error: 'Payment order not found' }, { status: 404 });
    }

    if (
      (payment.payment_status === 'completed' ||
        payment.payment_status === 'verified' ||
        payment.payment_status === 'overpaid') &&
      (payment.status === 'completed' || payment.status === 'verified')
    ) {
      return NextResponse.json({
        received: true,
        already_processed: true,
        payment_id: payment.id,
      });
    }

    const expectedAmount = Number(payment.amount ?? payment.amount_paid ?? 0);
    const resolvedRpcOrderKey =
      payment.gateway_order_id || payment.reference_number || payment.id;

    if (
      parsedEvent.orderId &&
      (!payment.gateway_order_id || payment.gateway_order_id === payment.reference_number) &&
      payment.gateway_order_id !== parsedEvent.orderId &&
      (parsedEvent.fallbackPaymentId === payment.id ||
        parsedEvent.fallbackTrackingOrderId === payment.reference_number)
    ) {
      const { data: attachRes, error: attachErr } = await serviceClient.rpc(
        'attach_gateway_order_reference',
        {
          p_payment_id: payment.id,
          p_gateway_order_id: parsedEvent.orderId,
          p_notes: `Webhook reconciled external gateway order ID (${parsedEvent.orderId})`,
        }
      );
      if (attachErr || !attachRes || attachRes.success !== true) {
        console.error('[Payments:webhook] Failed to attach reconciled external gateway order ID:', attachErr);
        return NextResponse.json(
          { error: 'Failed to attach reconciled gateway order reference' },
          { status: 500 }
        );
      }
    }

    if (parsedEvent.eventType === 'payment.captured') {
      const capturedCurrency = (parsedEvent.currency || '').toUpperCase();
      if (capturedCurrency !== 'INR') {
        await serviceClient.rpc('fail_gateway_payment', {
          p_order_id: resolvedRpcOrderKey,
          p_notes: `Webhook rejected currency mismatch: expected INR, received ${capturedCurrency || 'unknown'}`,
          p_provider_event_id: parsedEvent.providerEventId || null,
          p_provider: adapter.providerId,
        });
        return NextResponse.json(
          { error: `Invalid currency: expected INR, received ${capturedCurrency || 'unknown'}` },
          { status: 400 }
        );
      }

      const capturedAmount = parsedEvent.capturedAmountRupees;
      if (
        capturedAmount === undefined ||
        !Number.isFinite(capturedAmount) ||
        Math.abs(capturedAmount - expectedAmount) > 0.01
      ) {
        await serviceClient.rpc('fail_gateway_payment', {
          p_order_id: resolvedRpcOrderKey,
          p_notes: `Webhook rejected amount mismatch: expected ${expectedAmount}, received ${capturedAmount}`,
          p_provider_event_id: parsedEvent.providerEventId || null,
          p_provider: adapter.providerId,
        });
        return NextResponse.json(
          { error: 'Webhook captured amount does not match stored rent order amount' },
          { status: 400 }
        );
      }

      if (!parsedEvent.providerPaymentId) {
        return NextResponse.json(
          { error: 'Webhook missing gateway payment/transaction identifier' },
          { status: 400 }
        );
      }

      const { data: confirmResult, error: confirmErr } = await serviceClient.rpc(
        'confirm_gateway_payment',
        {
          p_order_id: resolvedRpcOrderKey,
          p_gateway_payment_id: parsedEvent.providerPaymentId,
          p_amount: expectedAmount,
          p_gateway_signature: parsedEvent.signature || null,
          p_notes: `Confirmed via webhook (${adapter.providerId})`,
          p_provider_event_id: parsedEvent.providerEventId || null,
          p_provider: adapter.providerId,
        }
      );

      if (confirmErr || !confirmResult || confirmResult.success !== true) {
        return NextResponse.json(
          { error: confirmErr?.message || 'Atomic webhook confirmation failed' },
          { status: 500 }
        );
      }

      if (!confirmResult.already_processed) {
        await notifyOwnerPaymentSuccess(serviceClient, {
          hostelId: confirmResult.hostel_id,
          studentId: confirmResult.student_id,
          monthYear: confirmResult.month_year,
          amount: expectedAmount,
          paymentId: confirmResult.payment_id,
        });
      }

      return NextResponse.json({
        received: true,
        already_processed: Boolean(confirmResult.already_processed),
        overpayment_detected: Boolean(confirmResult.overpayment_detected),
        payment_id: confirmResult.payment_id,
        fee_id: confirmResult.fee_id,
      });
    }

    if (parsedEvent.eventType === 'payment.failed') {
      const { data: failResult, error: failErr } = await serviceClient.rpc(
        'fail_gateway_payment',
        {
          p_order_id: resolvedRpcOrderKey,
          p_notes: `Payment failed via webhook (${adapter.providerId})`,
          p_provider_event_id: parsedEvent.providerEventId || null,
          p_provider: adapter.providerId,
        }
      );

      if (failErr) {
        return NextResponse.json(
          { error: failErr.message || 'Atomic webhook failure recording failed' },
          { status: 409 }
        );
      }

      return NextResponse.json({
        received: true,
        failed: true,
        payment_id: failResult?.payment_id || payment.id,
      });
    }

    return NextResponse.json({ received: true, ignored: true, event_type: parsedEvent.eventType });
  } catch (error: unknown) {
    if (error instanceof PaymentServiceConfigError) {
      console.error('[Payments:webhook] Service configuration error:', error.message);
      return NextResponse.json({ error: 'Server payment gateway configuration error' }, { status: 500 });
    }
    console.error('[Payments:webhook] Unexpected error:', error);
    return NextResponse.json({ error: 'Internal server error processing webhook' }, { status: 500 });
  }
}
