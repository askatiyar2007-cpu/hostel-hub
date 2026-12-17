import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  OBSERVER_CONSENT_VERSION,
  VERIFICATION_STATUS_LABELS,
  type ObservationVerificationStatus,
  type ObserverEvidenceSource,
  type ParsedTransactionNotification,
} from './observer-parser';
import { paiseBigIntToFixedRupeesString, rupeesToPaiseBigInt } from './youpi-states';

export type ObserverType = 'GMAIL' | 'ANDROID_SMS';

export interface CandidateGatewayPaymentOrder {
  paymentId: string;
  feeId: string | null;
  hostelId: string;
  paymentReference: string | null;
  gatewayOrderId: string | null;
  gatewayAttemptId: string | null;
  gatewayStatus: string | null;
  gatewaySettlementState: string | null;
  localStatus: string | null;
  amountPaise: bigint;
  upiTrRef: string | null;
  utr: string | null;
  receivingVpa?: string | null;
  createdAt: string | null;
}

export interface StoredObservationSummary {
  id: string;
  source: ObserverEvidenceSource;
  externalEventId: string;
  fingerprint: string;
  amountPaise: string;
  amountRupees: string;
  direction: 'CREDIT' | 'DEBIT';
  utr: string | null;
  upiTrRef: string | null;
  senderOrBank: string | null;
  receivingVpa: string | null;
  observedAt: string;
  paymentReference: string | null;
  matchedPaymentId: string | null;
  matchedFeeId: string | null;
  verificationStatus: ObservationVerificationStatus;
  verificationStatusLabel: string;
  matchReason: string | null;
  isDuplicate: boolean;
  provisionalOnly: boolean;
}

export interface MatchEvaluationResult {
  verificationStatus: ObservationVerificationStatus;
  verificationStatusLabel: string;
  matchedOrder: CandidateGatewayPaymentOrder | null;
  matchReason: string;
  provisionalOnly: true;
  conflicting: boolean;
}

export function isMissingObserverSchemaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string; details?: string; hint?: string };
  const code = String(e.code || '').toUpperCase();
  const msg = `${e.message || ''} ${e.details || ''} ${e.hint || ''}`.toLowerCase();
  if (code === '42P01' || code === '42703' || code === 'PGRST205' || code === 'PGRST202') {
    return true;
  }
  return (
    msg.includes('payment_observer_') ||
    msg.includes('payment_transaction_observations') ||
    msg.includes('does not exist') ||
    msg.includes('schema cache')
  );
}

export function resolveOrderPaise(row: {
  amount_paise?: number | string | null;
  amount?: number | string | null;
  amount_paid?: number | string | null;
}): bigint {
  if (row.amount_paise !== null && row.amount_paise !== undefined && String(row.amount_paise).trim() !== '') {
    try {
      const b = BigInt(String(row.amount_paise));
      if (b > 0n) return b;
    } catch {
      // fall through
    }
  }
  for (const val of [row.amount, row.amount_paid]) {
    if (val !== null && val !== undefined && String(val).trim() !== '') {
      try {
        const b = rupeesToPaiseBigInt(val);
        if (b > 0n) return b;
      } catch {
        // fall through
      }
    }
  }
  return 0n;
}

function normStr(val: string | null | undefined): string | null {
  if (!val || typeof val !== 'string') return null;
  const clean = val.trim();
  return clean.length > 0 ? clean : null;
}

export function evaluateObservationMatch(input: {
  parsed: ParsedTransactionNotification;
  expectedReceivingVpa: string | null;
  hostelOrders: CandidateGatewayPaymentOrder[];
  existingObservations?: Array<{
    id?: string;
    utr: string | null;
    matchedPaymentId: string | null;
    verificationStatus: ObservationVerificationStatus;
  }>;
}): MatchEvaluationResult {
  const { parsed, expectedReceivingVpa, hostelOrders, existingObservations = [] } = input;

  if (parsed.direction !== 'CREDIT' || parsed.amountPaise <= 0n) {
    return {
      verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
      verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
      matchedOrder: null,
      matchReason: 'NON_CREDIT_DIRECTION',
      provisionalOnly: true,
      conflicting: false,
    };
  }

  // Reject immediately if notification carries a different receiving UPI VPA than hostel mapping
  if (
    parsed.receivingVpa &&
    expectedReceivingVpa &&
    parsed.receivingVpa.trim().toLowerCase() !== expectedReceivingVpa.trim().toLowerCase()
  ) {
    return {
      verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
      verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
      matchedOrder: null,
      matchReason: 'RECEIVING_ACCOUNT_VPA_MISMATCH',
      provisionalOnly: true,
      conflicting: true,
    };
  }

  const obsUtr = normStr(parsed.utrNormalized)?.toUpperCase() || null;
  const obsTr = normStr(parsed.upiTrRef)?.toUpperCase() || null;

  const isUtrBoundElsewhere = (utr: string, targetOrderPaymentId: string | null): boolean => {
    for (const o of hostelOrders) {
      if (targetOrderPaymentId && o.paymentId === targetOrderPaymentId) continue;
      if (normStr(o.utr)?.toUpperCase() === utr) return true;
    }
    for (const prev of existingObservations) {
      if (
        prev.utr &&
        prev.utr.toUpperCase() === utr &&
        prev.matchedPaymentId &&
        (!targetOrderPaymentId || prev.matchedPaymentId !== targetOrderPaymentId) &&
        prev.verificationStatus !== 'REJECTED_DUPLICATE_MISMATCH'
      ) {
        return true;
      }
    }
    return false;
  };

  // Priority 1: Exact YouPI tr ref match
  if (obsTr) {
    const trMatches = hostelOrders.filter((o) => normStr(o.upiTrRef)?.toUpperCase() === obsTr);
    if (trMatches.length > 1) {
      return {
        verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
        verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
        matchedOrder: null,
        matchReason: 'AMBIGUOUS_DUPLICATE_TR_REF',
        provisionalOnly: true,
        conflicting: true,
      };
    }
    if (trMatches.length === 1) {
      const order = trMatches[0];
      if (order.amountPaise !== parsed.amountPaise) {
        return {
          verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
          verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
          matchedOrder: order,
          matchReason: `AMOUNT_MISMATCH_EXPECTED_${order.amountPaise}_GOT_${parsed.amountPaise}`,
          provisionalOnly: true,
          conflicting: true,
        };
      }
      if (obsUtr && isUtrBoundElsewhere(obsUtr, order.paymentId)) {
        return {
          verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
          verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
          matchedOrder: order,
          matchReason: 'REPLAY_UTR_ALREADY_BOUND_TO_ANOTHER_ORDER',
          provisionalOnly: true,
          conflicting: true,
        };
      }
      const orderUtr = normStr(order.utr)?.toUpperCase();
      if (obsUtr && orderUtr && obsUtr !== orderUtr) {
        return {
          verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
          verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
          matchedOrder: order,
          matchReason: 'CONFLICTING_UTR_FOR_ORDER',
          provisionalOnly: true,
          conflicting: true,
        };
      }
      const isAlreadyReconciled =
        order.gatewayStatus === 'RECONCILED' && order.gatewaySettlementState === 'RECONCILED';
      return {
        verificationStatus: isAlreadyReconciled
          ? 'PAYMENT_RECONCILED'
          : 'AWAITING_AUTHORITATIVE_VERIFICATION',
        verificationStatusLabel: isAlreadyReconciled
          ? VERIFICATION_STATUS_LABELS.PAYMENT_RECONCILED
          : VERIFICATION_STATUS_LABELS.AWAITING_AUTHORITATIVE_VERIFICATION,
        matchedOrder: order,
        matchReason: obsUtr ? 'EXACT_TR_AND_AMOUNT_PROVISIONAL' : 'EXACT_TR_WITHOUT_BANK_UTR_PROVISIONAL',
        provisionalOnly: true,
        conflicting: false,
      };
    }
  }

  // Priority 2: Exact UTR match against payment order or previously bound observation
  if (obsUtr) {
    const utrOrders = hostelOrders.filter((o) => normStr(o.utr)?.toUpperCase() === obsUtr);
    if (utrOrders.length > 1 || (utrOrders.length === 0 && isUtrBoundElsewhere(obsUtr, null))) {
      return {
        verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
        verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
        matchedOrder: null,
        matchReason: 'REPLAY_UTR_ALREADY_USED',
        provisionalOnly: true,
        conflicting: true,
      };
    }
    if (utrOrders.length === 1) {
      const order = utrOrders[0];
      if (order.amountPaise !== parsed.amountPaise) {
        return {
          verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
          verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
          matchedOrder: order,
          matchReason: `AMOUNT_MISMATCH_ON_UTR_${order.amountPaise}_VS_${parsed.amountPaise}`,
          provisionalOnly: true,
          conflicting: true,
        };
      }
      const isAlreadyReconciled =
        order.gatewayStatus === 'RECONCILED' && order.gatewaySettlementState === 'RECONCILED';
      return {
        verificationStatus: isAlreadyReconciled
          ? 'PAYMENT_RECONCILED'
          : 'AWAITING_AUTHORITATIVE_VERIFICATION',
        verificationStatusLabel: isAlreadyReconciled
          ? VERIFICATION_STATUS_LABELS.PAYMENT_RECONCILED
          : VERIFICATION_STATUS_LABELS.AWAITING_AUTHORITATIVE_VERIFICATION,
        matchedOrder: order,
        matchReason: 'EXACT_UTR_AND_AMOUNT_PROVISIONAL',
        provisionalOnly: true,
        conflicting: false,
      };
    }
  }

  // Priority 3: Amount + open/held time-window match (ALWAYS provisional, NEVER settles!)
  const obsMs = Date.parse(parsed.observedAt);
  const windowOrders = hostelOrders.filter((o) => {
    if (o.amountPaise !== parsed.amountPaise) return false;
    const gs = String(o.gatewayStatus || '').toUpperCase();
    if (['FAILED', 'EXPIRED', 'CANCELLED', 'REFUNDED', 'REFUND_PENDING'].includes(gs)) {
      return false;
    }
    if (!o.createdAt || !Number.isFinite(obsMs)) return true;
    const createdMs = Date.parse(o.createdAt);
    if (!Number.isFinite(createdMs)) return true;
    // Allow observation up to 24h after order creation (covers delayed bank/email syncs),
    // but never more than 2 minutes before order creation
    const diffMs = obsMs - createdMs;
    return diffMs >= -120_000 && diffMs <= 24 * 60 * 60 * 1000;
  });

  if (windowOrders.length > 1) {
    return {
      verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
      verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
      matchedOrder: null,
      matchReason: `AMBIGUOUS_MULTIPLE_CONCURRENT_ORDERS (${windowOrders.length})`,
      provisionalOnly: true,
      conflicting: true,
    };
  }

  if (windowOrders.length === 1) {
    const candidate = windowOrders[0];
    if (obsUtr) {
      // If candidate already has conflicting non-null UTR on order or prior observations -> reject/flag
      const candidateUtr = normStr(candidate.utr)?.toUpperCase();
      if (candidateUtr && candidateUtr !== obsUtr) {
        return {
          verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
          verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
          matchedOrder: candidate,
          matchReason: 'CONFLICTING_UTR_FOR_CANDIDATE_ORDER',
          provisionalOnly: true,
          conflicting: true,
        };
      }
      const priorConflictingObs = existingObservations.find(
        (prev) =>
          prev.matchedPaymentId === candidate.paymentId &&
          prev.utr &&
          prev.utr.toUpperCase() !== obsUtr &&
          prev.verificationStatus !== 'REJECTED_DUPLICATE_MISMATCH'
      );
      if (priorConflictingObs) {
        return {
          verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
          verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
          matchedOrder: candidate,
          matchReason: 'CONFLICTING_UTR_OBSERVATIONS_DETECTED',
          provisionalOnly: true,
          conflicting: true,
        };
      }
    }

    return {
      verificationStatus: 'POSSIBLE_PAYMENT_MATCH',
      verificationStatusLabel: VERIFICATION_STATUS_LABELS.POSSIBLE_PAYMENT_MATCH,
      matchedOrder: candidate,
      matchReason: obsUtr
        ? 'SINGLE_ORDER_AMOUNT_AND_UTR_AWAITING_STATEMENT'
        : 'AMOUNT_MATCH_MISSING_UTR_REQUIRES_BANK_STATEMENT',
      provisionalOnly: true,
      conflicting: false,
    };
  }

  return {
    verificationStatus: 'NOTIFICATION_DETECTED',
    verificationStatusLabel: VERIFICATION_STATUS_LABELS.NOTIFICATION_DETECTED,
    matchedOrder: null,
    matchReason: 'NO_MATCHING_ORDER_IN_HOSTEL_LEDGER',
    provisionalOnly: true,
    conflicting: false,
  };
}

export async function recordObserverConsentAudit(
  serviceClient: SupabaseClient,
  entry: {
    hostelId: string;
    ownerId: string;
    observerType: ObserverType;
    action: string;
    details?: Record<string, unknown>;
  }
): Promise<void> {
  try {
    await serviceClient.from('payment_observer_consent_logs').insert({
      hostel_id: entry.hostelId,
      owner_id: entry.ownerId,
      observer_type: entry.observerType,
      action: entry.action,
      consent_version: OBSERVER_CONSENT_VERSION,
      details: entry.details ?? {},
    });
  } catch {
    // Non-fatal if migration not yet applied
  }
}

export async function grantObserverConsent(
  serviceClient: SupabaseClient,
  params: {
    hostelId: string;
    ownerId: string;
    observerType: ObserverType;
    consentText: string;
    receivingVpa?: string | null;
  }
): Promise<{ schemaReady: boolean; status: string }> {
  const nowIso = new Date().toISOString();
  const nextStatus = params.observerType === 'GMAIL' ? 'DISCONNECTED' : 'PERMISSION_REQUIRED';

  const { data: existing, error: fetchErr } = await serviceClient
    .from('payment_observer_connections')
    .select('id, status')
    .eq('hostel_id', params.hostelId)
    .eq('observer_type', params.observerType)
    .maybeSingle();

  if (fetchErr) {
    if (isMissingObserverSchemaError(fetchErr)) {
      return { schemaReady: false, status: nextStatus };
    }
    throw new Error(fetchErr.message || 'Failed to read observer connection');
  }

  const effectiveStatus =
    existing && (existing as { status?: string }).status === 'CONNECTED'
      ? 'CONNECTED'
      : nextStatus;

  const { error: upsertErr } = await serviceClient
    .from('payment_observer_connections')
    .upsert(
      {
        hostel_id: params.hostelId,
        owner_id: params.ownerId,
        observer_type: params.observerType,
        receiving_vpa: params.receivingVpa ?? null,
        status: effectiveStatus,
        consent_granted: true,
        consent_version: OBSERVER_CONSENT_VERSION,
        consent_text: params.consentText,
        consent_granted_at: nowIso,
        consent_revoked_at: null,
        updated_at: nowIso,
      },
      { onConflict: 'hostel_id,observer_type' }
    );

  if (upsertErr) {
    if (isMissingObserverSchemaError(upsertErr)) {
      return { schemaReady: false, status: effectiveStatus };
    }
    throw new Error(upsertErr.message || 'Failed to store explicit observer consent');
  }

  await recordObserverConsentAudit(serviceClient, {
    hostelId: params.hostelId,
    ownerId: params.ownerId,
    observerType: params.observerType,
    action: 'CONSENT_GRANTED',
    details: { consentVersion: OBSERVER_CONSENT_VERSION },
  });

  return { schemaReady: true, status: effectiveStatus };
}

export async function revokeObserverConsentAndPurge(
  serviceClient: SupabaseClient,
  params: {
    hostelId: string;
    ownerId: string;
    observerType: ObserverType;
    purgeUnmatchedObservations?: boolean;
    reason?: string;
  }
): Promise<{ schemaReady: boolean; purgedCount: number }> {
  const nowIso = new Date().toISOString();

  const updateFields: Record<string, unknown> = {
    status: 'REVOKED',
    consent_granted: false,
    consent_revoked_at: nowIso,
    last_error: null,
    updated_at: nowIso,
  };
  if (params.observerType === 'GMAIL') {
    updateFields.connected_email = null;
    updateFields.encrypted_refresh_token = null;
    updateFields.token_expires_at = null;
    updateFields.oauth_scopes = [];
  }

  const { error: connErr } = await serviceClient
    .from('payment_observer_connections')
    .upsert(
      {
        hostel_id: params.hostelId,
        owner_id: params.ownerId,
        observer_type: params.observerType,
        ...updateFields,
      },
      { onConflict: 'hostel_id,observer_type' }
    );

  if (connErr) {
    if (isMissingObserverSchemaError(connErr)) {
      return { schemaReady: false, purgedCount: 0 };
    }
    throw new Error(connErr.message || 'Failed to revoke observer consent');
  }

  if (params.observerType === 'ANDROID_SMS') {
    await serviceClient
      .from('payment_observer_devices')
      .update({
        is_active: false,
        permission_status: 'REVOKED',
        consent_granted: false,
        device_secret_encrypted: null,
        revoked_at: nowIso,
        revoked_reason: params.reason || 'OWNER_REVOKED_CONSENT',
        updated_at: nowIso,
      })
      .eq('hostel_id', params.hostelId)
      .eq('owner_id', params.ownerId);
  }

  let purgedCount = 0;
  if (params.purgeUnmatchedObservations) {
    const sourceFilter =
      params.observerType === 'GMAIL' ? ['GMAIL'] : ['ANDROID_SMS', 'ANDROID_NOTIFICATION'];
    const { data: deletedRows } = await serviceClient
      .from('payment_transaction_observations')
      .delete()
      .eq('hostel_id', params.hostelId)
      .eq('owner_id', params.ownerId)
      .in('source', sourceFilter)
      .in('verification_status', ['NOTIFICATION_DETECTED', 'REJECTED_DUPLICATE_MISMATCH'])
      .select('id');
    purgedCount = Array.isArray(deletedRows) ? deletedRows.length : 0;
  }

  await recordObserverConsentAudit(serviceClient, {
    hostelId: params.hostelId,
    ownerId: params.ownerId,
    observerType: params.observerType,
    action: 'CONSENT_REVOKED',
    details: {
      reason: params.reason || 'OWNER_REVOKED_CONSENT',
      purgeUnmatchedObservations: Boolean(params.purgeUnmatchedObservations),
      purgedCount,
    },
  });

  return { schemaReady: true, purgedCount };
}

export async function ingestAndMatchTransactionObservation(
  serviceClient: SupabaseClient,
  params: {
    hostelId: string;
    ownerId: string;
    deviceId?: string | null;
    source: ObserverEvidenceSource;
    externalEventId: string;
    parsed: ParsedTransactionNotification;
    expectedReceivingVpa: string | null;
  }
): Promise<{
  schemaReady: boolean;
  duplicate: boolean;
  observation: StoredObservationSummary | null;
  match: MatchEvaluationResult;
}> {
  const obsType: ObserverType = params.source === 'GMAIL' ? 'GMAIL' : 'ANDROID_SMS';

  // Fetch current hostel gateway orders (NEVER includes student_electricity_charges!)
  const { data: rawOrders, error: ordErr } = await serviceClient
    .from('payments')
    .select(
      'id, student_fees_id, fee_id, hostel_id, reference_number, gateway_order_id, gateway_attempt_id, gateway_status, gateway_settlement_state, status, amount, amount_paid, amount_paise, gateway_upi_tr_ref, gateway_utr, created_at'
    )
    .eq('hostel_id', params.hostelId)
    .eq('payment_mode', 'gateway')
    .eq('gateway_provider', 'youpi')
    .order('created_at', { ascending: false })
    .limit(50);

  if (ordErr) {
    throw new Error(ordErr.message || 'Failed to load hostel payment orders for matching');
  }

  const hostelOrders: CandidateGatewayPaymentOrder[] = ((rawOrders || []) as Array<
    Record<string, unknown>
  >).map((r) => ({
    paymentId: String(r.id),
    feeId: (r.student_fees_id as string | null) || (r.fee_id as string | null) || null,
    hostelId: String(r.hostel_id),
    paymentReference: (r.reference_number as string | null) || null,
    gatewayOrderId: (r.gateway_order_id as string | null) || null,
    gatewayAttemptId: (r.gateway_attempt_id as string | null) || null,
    gatewayStatus: (r.gateway_status as string | null) || null,
    gatewaySettlementState: (r.gateway_settlement_state as string | null) || null,
    localStatus: (r.status as string | null) || null,
    amountPaise: resolveOrderPaise(r as { amount_paise?: number | string | null; amount?: number | string | null }),
    upiTrRef: (r.gateway_upi_tr_ref as string | null) || null,
    utr: (r.gateway_utr as string | null) || null,
    createdAt: (r.created_at as string | null) || null,
  }));

  // Check duplicate / existing observations on this hostel cleanly
  let dupRow: Record<string, unknown> | null = null;
  const { data: fpDupRow, error: dupErr } = await serviceClient
    .from('payment_transaction_observations')
    .select('*')
    .eq('hostel_id', params.hostelId)
    .or(
      `fingerprint.eq.${params.parsed.fingerprint},and(source.eq.${params.source},external_event_id.eq.${params.externalEventId})`
    )
    .limit(1)
    .maybeSingle();

  if (dupErr) {
    if (isMissingObserverSchemaError(dupErr)) {
      const evalOnly = evaluateObservationMatch({
        parsed: params.parsed,
        expectedReceivingVpa: params.expectedReceivingVpa,
        hostelOrders,
      });
      return { schemaReady: false, duplicate: false, observation: null, match: evalOnly };
    }
    throw new Error(dupErr.message || 'Failed checking duplicate observations');
  }

  dupRow = (fpDupRow as Record<string, unknown> | null) ?? null;

  // Cross-minute-boundary deduplication: identical source + non-null UTR + exact amount on same hostel
  if (!dupRow && params.parsed.utrNormalized && params.parsed.utrNormalized.length >= 6) {
    const { data: utrDupRow } = await serviceClient
      .from('payment_transaction_observations')
      .select('*')
      .eq('hostel_id', params.hostelId)
      .eq('source', params.source)
      .eq('utr_normalized', params.parsed.utrNormalized)
      .eq('amount_paise', params.parsed.amountPaise.toString())
      .limit(1)
      .maybeSingle();
    if (utrDupRow) {
      dupRow = utrDupRow as Record<string, unknown>;
    }
  }

  if (dupRow) {
    const existing = dupRow as Record<string, unknown>;
    await incrementObserverCounters(serviceClient, {
      hostelId: params.hostelId,
      ownerId: params.ownerId,
      observerType: obsType,
      duplicateDelta: 1,
    });
    const status = (existing.verification_status as ObservationVerificationStatus) || 'NOTIFICATION_DETECTED';
    const matchedOrder =
      hostelOrders.find((o) => o.paymentId === existing.matched_payment_id) || null;
    return {
      schemaReady: true,
      duplicate: true,
      observation: mapObservationRow(existing),
      match: {
        verificationStatus: status,
        verificationStatusLabel: VERIFICATION_STATUS_LABELS[status] || status,
        matchedOrder,
        matchReason: 'DUPLICATE_OBSERVATION_IGNORED',
        provisionalOnly: true,
        conflicting: status === 'REJECTED_DUPLICATE_MISMATCH',
      },
    };
  }

  const { data: priorObsData } = await serviceClient
    .from('payment_transaction_observations')
    .select('id, utr_normalized, matched_payment_id, verification_status')
    .eq('hostel_id', params.hostelId)
    .order('observed_at', { ascending: false })
    .limit(50);

  const existingObservations = ((priorObsData || []) as Array<Record<string, unknown>>).map((row) => ({
    id: String(row.id),
    utr: (row.utr_normalized as string | null) || null,
    matchedPaymentId: (row.matched_payment_id as string | null) || null,
    verificationStatus: (row.verification_status as ObservationVerificationStatus) || 'NOTIFICATION_DETECTED',
  }));

  const match = evaluateObservationMatch({
    parsed: params.parsed,
    expectedReceivingVpa: params.expectedReceivingVpa,
    hostelOrders,
    existingObservations,
  });

  const insertPayload = {
    hostel_id: params.hostelId,
    owner_id: params.ownerId,
    device_id: params.deviceId ?? null,
    source: params.source,
    external_event_id: params.externalEventId,
    fingerprint: params.parsed.fingerprint,
    amount_paise: params.parsed.amountPaise.toString(),
    currency: 'INR',
    direction: params.parsed.direction,
    utr_normalized: params.parsed.utrNormalized,
    upi_tr_ref: params.parsed.upiTrRef,
    sender_or_bank: params.parsed.senderOrBank,
    receiving_vpa: params.parsed.receivingVpa,
    observed_at: params.parsed.observedAt,
    matched_payment_id: match.matchedOrder?.paymentId ?? null,
    matched_fee_id: match.matchedOrder?.feeId ?? null,
    payment_reference: match.matchedOrder?.paymentReference ?? null,
    gateway_order_id: match.matchedOrder?.gatewayOrderId ?? null,
    verification_status: match.verificationStatus,
    match_reason: match.matchReason,
    is_duplicate: false,
    provisional_only: true,
    metadata: {
      redactedSnippet: params.parsed.redactedSnippet,
      receivingAccountLast4: params.parsed.receivingAccountLast4,
    },
  };

  const { data: inserted, error: insErr } = await serviceClient
    .from('payment_transaction_observations')
    .insert(insertPayload)
    .select('*')
    .single();

  if (insErr) {
    if (isMissingObserverSchemaError(insErr)) {
      return { schemaReady: false, duplicate: false, observation: null, match };
    }
    // Race condition on unique key -> treat cleanly as duplicate
    if (String(insErr.code || '') === '23505') {
      return {
        schemaReady: true,
        duplicate: true,
        observation: null,
        match: { ...match, matchReason: 'DUPLICATE_CONCURRENT_OBSERVATION' },
      };
    }
    throw new Error(insErr.message || 'Failed to persist transaction observation');
  }

  const isMatched =
    match.verificationStatus === 'POSSIBLE_PAYMENT_MATCH' ||
    match.verificationStatus === 'AWAITING_AUTHORITATIVE_VERIFICATION' ||
    match.verificationStatus === 'BANK_STATEMENT_MATCHED' ||
    match.verificationStatus === 'PAYMENT_RECONCILED';

  await incrementObserverCounters(serviceClient, {
    hostelId: params.hostelId,
    ownerId: params.ownerId,
    observerType: obsType,
    detectedDelta: 1,
    matchedDelta: isMatched ? 1 : 0,
    unmatchedDelta: isMatched ? 0 : 1,
    observedAt: params.parsed.observedAt,
  });

  // Note: NEVER marks student_fees paid here! Only appends provisional observation audit log.
  await recordObserverConsentAudit(serviceClient, {
    hostelId: params.hostelId,
    ownerId: params.ownerId,
    observerType: obsType,
    action: 'OBSERVATION_RECORDED_PROVISIONAL',
    details: {
      source: params.source,
      verificationStatus: match.verificationStatus,
      matchReason: match.matchReason,
      amountPaise: params.parsed.amountPaise.toString(),
      hasUtr: Boolean(params.parsed.utrNormalized),
      paymentReference: match.matchedOrder?.paymentReference ?? null,
    },
  });

  return {
    schemaReady: true,
    duplicate: false,
    observation: mapObservationRow(inserted as Record<string, unknown>),
    match,
  };
}

async function incrementObserverCounters(
  serviceClient: SupabaseClient,
  params: {
    hostelId: string;
    ownerId: string;
    observerType: ObserverType;
    detectedDelta?: number;
    matchedDelta?: number;
    unmatchedDelta?: number;
    duplicateDelta?: number;
    observedAt?: string;
  }
): Promise<void> {
  try {
    const { data: row } = await serviceClient
      .from('payment_observer_connections')
      .select('id, detected_count, matched_count, unmatched_count, duplicate_count')
      .eq('hostel_id', params.hostelId)
      .eq('observer_type', params.observerType)
      .maybeSingle();

    const cur = (row || {}) as Record<string, number | undefined>;
    const nowIso = new Date().toISOString();
    await serviceClient
      .from('payment_observer_connections')
      .upsert(
        {
          hostel_id: params.hostelId,
          owner_id: params.ownerId,
          observer_type: params.observerType,
          detected_count: Number(cur.detected_count || 0) + (params.detectedDelta || 0),
          matched_count: Number(cur.matched_count || 0) + (params.matchedDelta || 0),
          unmatched_count: Number(cur.unmatched_count || 0) + (params.unmatchedDelta || 0),
          duplicate_count: Number(cur.duplicate_count || 0) + (params.duplicateDelta || 0),
          ...(params.observedAt ? { last_observation_at: params.observedAt } : {}),
          last_synced_at: nowIso,
          updated_at: nowIso,
        },
        { onConflict: 'hostel_id,observer_type' }
      );
  } catch {
    // Non-fatal counter bump
  }
}

export function mapObservationRow(row: Record<string, unknown>): StoredObservationSummary {
  const status = (row.verification_status as ObservationVerificationStatus) || 'NOTIFICATION_DETECTED';
  const paiseStr = String(row.amount_paise ?? '0');
  let rupees = '0.00';
  try {
    rupees = paiseBigIntToFixedRupeesString(BigInt(paiseStr));
  } catch {
    rupees = '0.00';
  }
  return {
    id: String(row.id),
    source: (row.source as ObserverEvidenceSource) || 'ANDROID_SMS',
    externalEventId: String(row.external_event_id || ''),
    fingerprint: String(row.fingerprint || ''),
    amountPaise: paiseStr,
    amountRupees: rupees,
    direction: row.direction === 'DEBIT' ? 'DEBIT' : 'CREDIT',
    utr: (row.utr_normalized as string | null) || null,
    upiTrRef: (row.upi_tr_ref as string | null) || null,
    senderOrBank: (row.sender_or_bank as string | null) || null,
    receivingVpa: (row.receiving_vpa as string | null) || null,
    observedAt: String(row.observed_at || row.created_at || ''),
    paymentReference: (row.payment_reference as string | null) || null,
    matchedPaymentId: (row.matched_payment_id as string | null) || null,
    matchedFeeId: (row.matched_fee_id as string | null) || null,
    verificationStatus: status,
    verificationStatusLabel: VERIFICATION_STATUS_LABELS[status] || status,
    matchReason: (row.match_reason as string | null) || null,
    isDuplicate: Boolean(row.is_duplicate),
    provisionalOnly: row.provisional_only !== false,
  };
}

export function buildAndroidDeviceKeyHash(rawSecret: string): string {
  return createHash('sha256').update(rawSecret).digest('hex');
}
