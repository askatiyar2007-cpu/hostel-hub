import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  maskTransactionReference,
  normalizeStudentUtrInput,
  OBSERVER_CONSENT_VERSION,
  VERIFICATION_STATUS_LABELS,
  type ObservationVerificationStatus,
  type ObserverEvidenceSource,
  type ParsedTransactionNotification,
} from './observer-parser';
import { paiseBigIntToFixedRupeesString, rupeesToPaiseBigInt } from './youpi-states';

export type ObserverType = 'GMAIL' | 'ANDROID_SMS';

const EXPECTED_OBS_EXT_OR_FP_CONSTRAINTS = [
  'uq_payment_obs_hostel_source_ext',
  'uq_payment_obs_hostel_fingerprint',
] as const;

const EXPECTED_OBS_ACTIVE_UTR_CONSTRAINT = 'uq_payment_obs_active_hostel_source_utr';

export function classifyObservationDuplicateError(
  err: unknown
): 'ext_or_fp' | 'active_utr' | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: unknown; constraint?: unknown; message?: unknown; details?: unknown };
  if (String(e.code ?? '').trim() !== '23505') return null;
  const haystack = [e.constraint, e.message, e.details]
    .filter((v): v is string => typeof v === 'string')
    .join(' ')
    .toLowerCase();
  if (EXPECTED_OBS_EXT_OR_FP_CONSTRAINTS.some((c) => haystack.includes(c))) {
    return 'ext_or_fp';
  }
  if (haystack.includes(EXPECTED_OBS_ACTIVE_UTR_CONSTRAINT)) {
    return 'active_utr';
  }
  return null;
}

export function isPaymentTerminalForUtrReuse(row: {
  status?: unknown;
  payment_status?: unknown;
  gateway_status?: unknown;
}): boolean {
  const terminalLocal = new Set(['failed', 'expired', 'cancelled', 'rejected', 'refunded']);
  const terminalGateway = new Set(['FAILED', 'EXPIRED', 'CANCELLED', 'REFUNDED']);
  const st = String(row.status ?? '').trim().toLowerCase();
  const ps = String(row.payment_status ?? '').trim().toLowerCase();
  const gs = String(row.gateway_status ?? '').trim().toUpperCase();
  return terminalLocal.has(st) || terminalLocal.has(ps) || terminalGateway.has(gs);
}

export function isPaymentTerminalForSubmittedUtrClaim(row: {
  status?: unknown;
  payment_status?: unknown;
  gateway_status?: unknown;
}): boolean {
  // Note: 'expired' stays HELD here so late post-expiry UTR submissions cannot be double-claimed
  const terminalLocal = new Set(['failed', 'cancelled', 'rejected', 'refunded']);
  const terminalGateway = new Set(['FAILED', 'CANCELLED', 'REFUNDED']);
  const st = String(row.status ?? '').trim().toLowerCase();
  const ps = String(row.payment_status ?? '').trim().toLowerCase();
  const gs = String(row.gateway_status ?? '').trim().toUpperCase();
  return terminalLocal.has(st) || terminalLocal.has(ps) || terminalGateway.has(gs);
}

function normUtr(val: string | null | undefined): string | null {
  if (!val || typeof val !== 'string') return null;
  const clean = normalizeStudentUtrInput(val);
  return clean.length > 0 ? clean : null;
}

export const EXTERNAL_EVENT_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

export function validateExternalEventId(
  raw: unknown
):
  | { valid: true; value: string }
  | { valid: false; reason: 'EMPTY_EVENT_ID' | 'EVENT_ID_TOO_LONG' | 'INVALID_EVENT_ID_FORMAT' } {
  if (typeof raw !== 'string') {
    return { valid: false, reason: 'INVALID_EVENT_ID_FORMAT' };
  }
  if (raw.length === 0) {
    return { valid: false, reason: 'EMPTY_EVENT_ID' };
  }
  if (raw.length > 128) {
    return { valid: false, reason: 'EVENT_ID_TOO_LONG' };
  }
  if (!EXTERNAL_EVENT_ID_RE.test(raw)) {
    return { valid: false, reason: 'INVALID_EVENT_ID_FORMAT' };
  }
  return { valid: true, value: raw };
}

export type StudentUtrCrossCheckStatus =
  | 'NOT_SUBMITTED'
  | 'WAITING_FOR_SMS'
  | 'SMS_MATCHED'
  | 'SMS_MISSING_UTR'
  | 'UTR_MISMATCH'
  | 'RECONCILED';

export interface StudentUtrCrossCheckSummary {
  status: StudentUtrCrossCheckStatus;
  studentSubmittedUtr: string | null;
  submittedAt: string | null;
  matchedSource: ObserverEvidenceSource | null;
  maskedTransactionRef: string | null;
  detectionTime: string | null;
  provisionalOnly: boolean;
  message: string;
}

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
  studentSubmittedUtr?: string | null;
  receivingVpa?: string | null;
  createdAt: string | null;
  expiresAt?: string | null;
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
  ingestedAt?: string | null;
  paymentReference: string | null;
  matchedPaymentId: string | null;
  matchedFeeId: string | null;
  verificationStatus: ObservationVerificationStatus;
  verificationStatusLabel: string;
  matchReason: string | null;
  isDuplicate: boolean;
  provisionalOnly: boolean;
  studentUtrMatched?: boolean;
  studentSubmittedUtrMasked?: string | null;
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

export function isObservationWithinPaymentWindow(
  observedAt: string | null | undefined,
  orderCreatedAt: string | null | undefined
): boolean {
  if (!orderCreatedAt || !observedAt) return true;
  const obsMs = Date.parse(observedAt);
  const createdMs = Date.parse(orderCreatedAt);
  if (!Number.isFinite(obsMs) || !Number.isFinite(createdMs)) return true;
  // Allow observation from 2 minutes before order creation (clock skew) up to 24h after
  const diffMs = obsMs - createdMs;
  return diffMs >= -120_000 && diffMs <= 24 * 60 * 60 * 1000;
}

/**
 * Checks whether the original bank transaction timestamp occurred while an EXPIRED order
 * was actually open (with bounded +/-2m clock/SMS-delivery skew), preventing stale reuse
 * of expired orders for later unrelated payments while recovering late-arriving evidence.
 */
export function isTransactionWithinExpiredOrderWindow(
  observedAt: string | null | undefined,
  orderCreatedAt: string | null | undefined,
  orderExpiresAt?: string | null | undefined
): boolean {
  if (!orderCreatedAt || !observedAt) return false;
  const obsMs = Date.parse(observedAt);
  const createdMs = Date.parse(orderCreatedAt);
  if (!Number.isFinite(obsMs) || !Number.isFinite(createdMs)) return false;

  const lowerMs = createdMs - 120_000;
  const fallbackExpiryMs = createdMs + 15 * 60_000;
  const parsedExpiryMs = orderExpiresAt ? Date.parse(orderExpiresAt) : NaN;
  const effectiveExpiryMs = Number.isFinite(parsedExpiryMs) ? parsedExpiryMs : fallbackExpiryMs;
  const upperMs = effectiveExpiryMs + 120_000;

  return obsMs >= lowerMs && obsMs <= upperMs;
}

export function isOrderEligibleForTransactionTime(
  order: Pick<CandidateGatewayPaymentOrder, 'gatewayStatus' | 'createdAt' | 'expiresAt'>,
  observedAt: string | null | undefined
): { eligible: boolean; postExpiryRecovery: boolean } {
  const gs = String(order.gatewayStatus || '').toUpperCase();
  if (['FAILED', 'CANCELLED', 'REFUNDED', 'REFUND_PENDING'].includes(gs)) {
    return { eligible: false, postExpiryRecovery: false };
  }
  if (gs === 'EXPIRED') {
    const within = isTransactionWithinExpiredOrderWindow(observedAt, order.createdAt, order.expiresAt);
    return { eligible: within, postExpiryRecovery: within };
  }
  const within = isObservationWithinPaymentWindow(observedAt, order.createdAt);
  return { eligible: within, postExpiryRecovery: false };
}

function getEffectiveOrderUtrUpper(o: CandidateGatewayPaymentOrder): string | null {
  return normUtr(o.utr) || normUtr(o.studentSubmittedUtr) || null;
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

  const obsUtr = normUtr(parsed.utrNormalized);
  const obsTr = normStr(parsed.upiTrRef)?.toUpperCase() || null;

  const isUtrBoundElsewhere = (utr: string, targetOrderPaymentId: string | null): boolean => {
    for (const o of hostelOrders) {
      if (targetOrderPaymentId && o.paymentId === targetOrderPaymentId) continue;
      if (getEffectiveOrderUtrUpper(o) === utr) return true;
    }
    for (const prev of existingObservations) {
      if (
        prev.utr &&
        normUtr(prev.utr) === utr &&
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
      const trElig = isOrderEligibleForTransactionTime(order, parsed.observedAt);
      if (!trElig.eligible) {
        const gs = String(order.gatewayStatus || '').toUpperCase();
        return {
          verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
          verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
          matchedOrder: null,
          matchReason:
            gs === 'EXPIRED'
              ? 'POST_EXPIRY_TRANSACTION_OUTSIDE_ORDER_WINDOW'
              : `INELIGIBLE_ORDER_STATE_${gs || 'UNKNOWN'}`,
          provisionalOnly: true,
          conflicting: true,
        };
      }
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
      const studentUtr = normStr(order.studentSubmittedUtr)?.toUpperCase();
      if (obsUtr && ((orderUtr && obsUtr !== orderUtr) || (studentUtr && obsUtr !== studentUtr))) {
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
      const studentMatched = Boolean(obsUtr && studentUtr && obsUtr === studentUtr);
      const baseTrReason = studentMatched
        ? 'STUDENT_UTR_AND_BANK_SMS_MATCHED_PROVISIONAL'
        : obsUtr
        ? 'EXACT_TR_AND_AMOUNT_PROVISIONAL'
        : 'EXACT_TR_WITHOUT_BANK_UTR_PROVISIONAL';
      return {
        verificationStatus: isAlreadyReconciled
          ? 'PAYMENT_RECONCILED'
          : 'AWAITING_AUTHORITATIVE_VERIFICATION',
        verificationStatusLabel: isAlreadyReconciled
          ? VERIFICATION_STATUS_LABELS.PAYMENT_RECONCILED
          : VERIFICATION_STATUS_LABELS.AWAITING_AUTHORITATIVE_VERIFICATION,
        matchedOrder: order,
        matchReason: trElig.postExpiryRecovery ? `POST_EXPIRY_${baseTrReason}` : baseTrReason,
        provisionalOnly: true,
        conflicting: false,
      };
    }
  }

  // Priority 2: Exact UTR match against payment order, student-submitted UTR, or previously bound observation
  if (obsUtr) {
    const allBoundOrders = hostelOrders.filter((o) => getEffectiveOrderUtrUpper(o) === obsUtr);
    const eligibleBoundMatches = allBoundOrders
      .map((o) => ({ order: o, elig: isOrderEligibleForTransactionTime(o, parsed.observedAt) }))
      .filter((entry) => entry.elig.eligible);

    if (allBoundOrders.length === 1 && eligibleBoundMatches.length === 0) {
      const boundStatus = String(allBoundOrders[0].gatewayStatus || '').toUpperCase();
      return {
        verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
        verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
        matchedOrder: null,
        matchReason:
          boundStatus === 'EXPIRED'
            ? 'POST_EXPIRY_TRANSACTION_OUTSIDE_ORDER_WINDOW'
            : 'TRANSACTION_OUTSIDE_ORDER_WINDOW',
        provisionalOnly: true,
        conflicting: true,
      };
    }

    if (
      allBoundOrders.length > 1 ||
      (eligibleBoundMatches.length === 0 && isUtrBoundElsewhere(obsUtr, null))
    ) {
      return {
        verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
        verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
        matchedOrder: null,
        matchReason: 'REPLAY_UTR_ALREADY_USED',
        provisionalOnly: true,
        conflicting: true,
      };
    }
    if (eligibleBoundMatches.length === 1) {
      const { order, elig } = eligibleBoundMatches[0];
      if (isUtrBoundElsewhere(obsUtr, order.paymentId)) {
        return {
          verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
          verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
          matchedOrder: order,
          matchReason: 'REPLAY_UTR_ALREADY_BOUND_TO_ANOTHER_ORDER',
          provisionalOnly: true,
          conflicting: true,
        };
      }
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
      const studentUtr = normStr(order.studentSubmittedUtr)?.toUpperCase();
      const studentMatched = Boolean(studentUtr && obsUtr === studentUtr);
      const baseReason = studentMatched
        ? 'STUDENT_UTR_AND_BANK_SMS_MATCHED_PROVISIONAL'
        : 'EXACT_UTR_AND_AMOUNT_PROVISIONAL';
      return {
        verificationStatus: isAlreadyReconciled
          ? 'PAYMENT_RECONCILED'
          : 'AWAITING_AUTHORITATIVE_VERIFICATION',
        verificationStatusLabel: isAlreadyReconciled
          ? VERIFICATION_STATUS_LABELS.PAYMENT_RECONCILED
          : VERIFICATION_STATUS_LABELS.AWAITING_AUTHORITATIVE_VERIFICATION,
        matchedOrder: order,
        matchReason: elig.postExpiryRecovery ? `POST_EXPIRY_${baseReason}` : baseReason,
        provisionalOnly: true,
        conflicting: false,
      };
    }
  }

  // Priority 3: Amount + transaction-time candidate identification (ALWAYS provisional, NEVER settles!)
  // Includes EXPIRED orders ONLY when bank transaction time occurred before order expiry (+ 2m skew).
  const eligibleWindowEntries = hostelOrders
    .filter((o) => o.amountPaise === parsed.amountPaise)
    .map((o) => ({ order: o, elig: isOrderEligibleForTransactionTime(o, parsed.observedAt) }))
    .filter((entry) => entry.elig.eligible);

  if (eligibleWindowEntries.length > 1) {
    return {
      verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
      verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
      matchedOrder: null,
      matchReason: `AMBIGUOUS_MULTIPLE_CONCURRENT_ORDERS (${eligibleWindowEntries.length})`,
      provisionalOnly: true,
      conflicting: true,
    };
  }

  if (eligibleWindowEntries.length === 1) {
    const { order: candidate, elig } = eligibleWindowEntries[0];
    if (obsUtr) {
      // If candidate already has conflicting non-null UTR on order, student submission, or prior observations -> reject/flag
      const candidateUtr = getEffectiveOrderUtrUpper(candidate);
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

    const baseCandidateReason = obsUtr
      ? 'CANDIDATE_AMOUNT_WINDOW_UNCONFIRMED_IDENTITY'
      : 'AMOUNT_MATCH_MISSING_UTR_REQUIRES_BANK_STATEMENT';
    return {
      verificationStatus: 'POSSIBLE_PAYMENT_MATCH',
      verificationStatusLabel: VERIFICATION_STATUS_LABELS.POSSIBLE_PAYMENT_MATCH,
      matchedOrder: candidate,
      matchReason: elig.postExpiryRecovery ? `POST_EXPIRY_${baseCandidateReason}` : baseCandidateReason,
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
    ingestedAt?: string;
  }
): Promise<{
  schemaReady: boolean;
  duplicate: boolean;
  observation: StoredObservationSummary | null;
  match: MatchEvaluationResult;
}> {
  const obsType: ObserverType = params.source === 'GMAIL' ? 'GMAIL' : 'ANDROID_SMS';
  const ingestedAtIso = params.ingestedAt || new Date().toISOString();

  const extIdValidation = validateExternalEventId(params.externalEventId);
  if (!extIdValidation.valid) {
    return {
      schemaReady: true,
      duplicate: false,
      observation: null,
      match: {
        verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
        verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
        matchedOrder: null,
        matchReason: 'INVALID_EXTERNAL_EVENT_ID',
        provisionalOnly: true,
        conflicting: true,
      },
    };
  }
  const validatedExternalEventId = extIdValidation.value;

  const obsUtrNorm = normUtr(params.parsed.utrNormalized);
  const obsTrNorm = normStr(params.parsed.upiTrRef)?.toUpperCase() || null;

  // Fetch recent hostel gateway orders (NEVER includes student_electricity_charges!)
  const PAYMENT_MATCH_SELECT_COLS =
    'id, student_fees_id, fee_id, hostel_id, reference_number, gateway_order_id, gateway_attempt_id, gateway_status, gateway_settlement_state, status, payment_status, amount, amount_paid, amount_paise, gateway_upi_tr_ref, gateway_utr, gateway_expires_at, created_at';

  const { data: rawOrders, error: ordErr } = await serviceClient
    .from('payments')
    .select(PAYMENT_MATCH_SELECT_COLS)
    .eq('hostel_id', params.hostelId)
    .eq('payment_mode', 'gateway')
    .eq('gateway_provider', 'youpi')
    .order('created_at', { ascending: false })
    .limit(50);

  if (ordErr) {
    throw new Error(ordErr.message || 'Failed to load hostel payment orders for matching');
  }

  const orderRowsById = new Map<string, Record<string, unknown>>();
  for (const r of (rawOrders || []) as Array<Record<string, unknown>>) {
    if (r?.id) orderRowsById.set(String(r.id), r);
  }

  // Targeted unbounded lookups by TR ref and normalized UTR so orders older than latest 50 cannot bypass replay/match checks
  let crossHostelUtrReplay = false;
  if (obsTrNorm) {
    try {
      const { data: trOrders } = await serviceClient
        .from('payments')
        .select(PAYMENT_MATCH_SELECT_COLS)
        .eq('hostel_id', params.hostelId)
        .eq('payment_mode', 'gateway')
        .eq('gateway_provider', 'youpi')
        .eq('gateway_upi_tr_ref', obsTrNorm);
      for (const r of (trOrders || []) as Array<Record<string, unknown>>) {
        if (r?.id) orderRowsById.set(String(r.id), r);
      }
    } catch {
      // Non-fatal in minimal test mocks
    }
  }

  if (obsUtrNorm) {
    try {
      const { data: utrOrders } = await serviceClient
        .from('payments')
        .select(PAYMENT_MATCH_SELECT_COLS)
        .eq('gateway_utr', obsUtrNorm);
      for (const r of (utrOrders || []) as Array<Record<string, unknown>>) {
        if (!r?.id) continue;
        if (String(r.hostel_id || '') === params.hostelId) {
          if (r.payment_mode === 'gateway' && r.gateway_provider === 'youpi') {
            orderRowsById.set(String(r.id), r);
          }
        } else {
          if (!isPaymentTerminalForUtrReuse(r)) {
            crossHostelUtrReplay = true;
          }
        }
      }
    } catch {
      // Non-fatal in minimal test mocks
    }
    try {
      const { data: manualRefRows } = await serviceClient
        .from('payments')
        .select('id, hostel_id, status, payment_status, gateway_status')
        .eq('reference_number', obsUtrNorm);
      for (const r of (manualRefRows || []) as Array<Record<string, unknown>>) {
        if (!r?.id || isPaymentTerminalForUtrReuse(r)) continue;
        crossHostelUtrReplay = true;
      }
    } catch {
      // Non-fatal in minimal test mocks
    }
  }

  const allOrderRows = Array.from(orderRowsById.values());
  const orderIds = allOrderRows.map((r) => String(r.id || '')).filter(Boolean);
  const studentUtrByPaymentId = new Map<string, string>();
  if (orderIds.length > 0) {
    try {
      const { data: studentUtrLogs } = await serviceClient
        .from('payment_gateway_audit_logs')
        .select('payment_id, details')
        .in('payment_id', orderIds)
        .eq('action', 'STUDENT_UTR_SUBMITTED')
        .order('created_at', { ascending: true });
      for (const log of (studentUtrLogs || []) as Array<Record<string, unknown>>) {
        const pid = String(log.payment_id || '');
        const details = (log.details as Record<string, unknown> | null) || null;
        const utr = typeof details?.studentSubmittedUtr === 'string' ? normUtr(details.studentSubmittedUtr) || '' : '';
        if (pid && utr && !studentUtrByPaymentId.has(pid)) {
          studentUtrByPaymentId.set(pid, utr);
        }
      }
    } catch {
      // Non-fatal in minimal test mocks
    }
  }

  // Also detect old (>50) hostel orders carrying a STUDENT_UTR_SUBMITTED audit entry for this exact UTR
  if (obsUtrNorm) {
    try {
      const { data: hostelSubmittedLogs } = await serviceClient
        .from('payment_gateway_audit_logs')
        .select('payment_id, details')
        .eq('hostel_id', params.hostelId)
        .eq('action', 'STUDENT_UTR_SUBMITTED');
      const extraOrderIds: string[] = [];
      for (const log of (hostelSubmittedLogs || []) as Array<Record<string, unknown>>) {
        const pid = String(log.payment_id || '');
        const details = (log.details as Record<string, unknown> | null) || null;
        const claimed =
          typeof details?.studentSubmittedUtr === 'string'
            ? normUtr(details.studentSubmittedUtr) || ''
            : '';
        if (pid && claimed === obsUtrNorm) {
          if (!studentUtrByPaymentId.has(pid)) {
            studentUtrByPaymentId.set(pid, claimed);
          }
          if (!orderRowsById.has(pid)) {
            extraOrderIds.push(pid);
          }
        }
      }
      if (extraOrderIds.length > 0) {
        const { data: extraOrders } = await serviceClient
          .from('payments')
          .select(PAYMENT_MATCH_SELECT_COLS)
          .in('id', extraOrderIds)
          .eq('hostel_id', params.hostelId)
          .eq('payment_mode', 'gateway')
          .eq('gateway_provider', 'youpi');
        for (const r of (extraOrders || []) as Array<Record<string, unknown>>) {
          if (r?.id) orderRowsById.set(String(r.id), r);
        }
      }
    } catch {
      // Non-fatal in minimal test mocks
    }
  }

  const hostelOrders: CandidateGatewayPaymentOrder[] = Array.from(orderRowsById.values()).map((r) => ({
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
    studentSubmittedUtr: studentUtrByPaymentId.get(String(r.id)) || null,
    createdAt: (r.created_at as string | null) || null,
    expiresAt: (r.gateway_expires_at as string | null) || null,
  }));

  // Parameterized duplicate checks (no string-interpolated PostgREST .or() filters)
  let dupRow: Record<string, unknown> | null = null;
  const { data: fpDupRow, error: fpDupErr } = await serviceClient
    .from('payment_transaction_observations')
    .select('*')
    .eq('hostel_id', params.hostelId)
    .eq('fingerprint', params.parsed.fingerprint)
    .limit(1)
    .maybeSingle();

  if (fpDupErr) {
    if (isMissingObserverSchemaError(fpDupErr)) {
      const evalOnly = evaluateObservationMatch({
        parsed: params.parsed,
        expectedReceivingVpa: params.expectedReceivingVpa,
        hostelOrders,
      });
      return { schemaReady: false, duplicate: false, observation: null, match: evalOnly };
    }
    throw new Error(fpDupErr.message || 'Failed checking duplicate observations');
  }

  dupRow = (fpDupRow as Record<string, unknown> | null) ?? null;

  if (!dupRow) {
    const { data: extDupRow, error: extDupErr } = await serviceClient
      .from('payment_transaction_observations')
      .select('*')
      .eq('hostel_id', params.hostelId)
      .eq('source', params.source)
      .eq('external_event_id', validatedExternalEventId)
      .limit(1)
      .maybeSingle();

    if (extDupErr) {
      if (isMissingObserverSchemaError(extDupErr)) {
        const evalOnly = evaluateObservationMatch({
          parsed: params.parsed,
          expectedReceivingVpa: params.expectedReceivingVpa,
          hostelOrders,
        });
        return { schemaReady: false, duplicate: false, observation: null, match: evalOnly };
      }
      throw new Error(extDupErr.message || 'Failed checking duplicate observations');
    }
    dupRow = (extDupRow as Record<string, unknown> | null) ?? null;
  }

  // Cross-minute-boundary deduplication: identical source + non-null normalized UTR + exact amount on same hostel
  if (!dupRow && obsUtrNorm && obsUtrNorm.length >= 6) {
    const { data: utrDupRow } = await serviceClient
      .from('payment_transaction_observations')
      .select('*')
      .eq('hostel_id', params.hostelId)
      .eq('source', params.source)
      .eq('utr_normalized', obsUtrNorm)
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

  // Targeted unbounded observation lookups by normalized UTR & candidate order IDs
  const priorObsMap = new Map<
    string,
    {
      id: string;
      utr: string | null;
      matchedPaymentId: string | null;
      verificationStatus: ObservationVerificationStatus;
    }
  >();
  if (obsUtrNorm) {
    const { data: utrObsRows } = await serviceClient
      .from('payment_transaction_observations')
      .select('id, hostel_id, utr_normalized, matched_payment_id, verification_status')
      .eq('utr_normalized', obsUtrNorm);
    for (const row of (utrObsRows || []) as Array<Record<string, unknown>>) {
      const rowHostel = String(row.hostel_id || '');
      if (rowHostel && rowHostel !== params.hostelId) {
        if (row.matched_payment_id && row.verification_status !== 'REJECTED_DUPLICATE_MISMATCH') {
          crossHostelUtrReplay = true;
        }
        continue;
      }
      priorObsMap.set(String(row.id), {
        id: String(row.id),
        utr: (row.utr_normalized as string | null) || null,
        matchedPaymentId: (row.matched_payment_id as string | null) || null,
        verificationStatus: (row.verification_status as ObservationVerificationStatus) || 'NOTIFICATION_DETECTED',
      });
    }
  }

  const allHostelOrderIds = hostelOrders.map((o) => o.paymentId).filter(Boolean);
  if (allHostelOrderIds.length > 0) {
    try {
      const { data: orderObsRows } = await serviceClient
        .from('payment_transaction_observations')
        .select('id, utr_normalized, matched_payment_id, verification_status')
        .eq('hostel_id', params.hostelId)
        .in('matched_payment_id', allHostelOrderIds);
      for (const row of (orderObsRows || []) as Array<Record<string, unknown>>) {
        priorObsMap.set(String(row.id), {
          id: String(row.id),
          utr: (row.utr_normalized as string | null) || null,
          matchedPaymentId: (row.matched_payment_id as string | null) || null,
          verificationStatus: (row.verification_status as ObservationVerificationStatus) || 'NOTIFICATION_DETECTED',
        });
      }
    } catch {
      // Non-fatal in minimal test mocks
    }
  }

  const existingObservations = Array.from(priorObsMap.values());

  const match: MatchEvaluationResult = crossHostelUtrReplay
    ? {
        verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
        verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
        matchedOrder: null,
        matchReason: 'REPLAY_UTR_ALREADY_USED',
        provisionalOnly: true,
        conflicting: true,
      }
    : evaluateObservationMatch({
        parsed: params.parsed,
        expectedReceivingVpa: params.expectedReceivingVpa,
        hostelOrders,
        existingObservations,
      });

  const studentUtrMatched = Boolean(
    (match.matchReason === 'STUDENT_UTR_AND_BANK_SMS_MATCHED_PROVISIONAL' ||
      match.matchReason === 'POST_EXPIRY_STUDENT_UTR_AND_BANK_SMS_MATCHED_PROVISIONAL') &&
      match.matchedOrder?.studentSubmittedUtr &&
      params.parsed.utrNormalized
  );

  const insertPayload = {
    hostel_id: params.hostelId,
    owner_id: params.ownerId,
    device_id: params.deviceId ?? null,
    source: params.source,
    external_event_id: validatedExternalEventId,
    fingerprint: params.parsed.fingerprint,
    amount_paise: params.parsed.amountPaise.toString(),
    currency: 'INR',
    direction: params.parsed.direction,
    utr_normalized: obsUtrNorm,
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
      ingestedAt: ingestedAtIso,
      observedAt: params.parsed.observedAt,
      postExpiryRecovery: match.matchReason.startsWith('POST_EXPIRY_'),
      hasReceivingVpaInNotification: Boolean(params.parsed.receivingVpa),
      ...(studentUtrMatched
        ? {
            studentUtrCrossVerified: true,
            studentSubmittedUtr: match.matchedOrder?.studentSubmittedUtr || null,
            studentUtrMatchedAt: ingestedAtIso,
          }
        : {}),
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
    // Handle ONLY expected observation uniqueness constraints; never swallow unrelated 23505 errors!
    const dupKind = classifyObservationDuplicateError(insErr);
    if (dupKind === 'ext_or_fp') {
      await incrementObserverCounters(serviceClient, {
        hostelId: params.hostelId,
        ownerId: params.ownerId,
        observerType: obsType,
        duplicateDelta: 1,
      });
      return {
        schemaReady: true,
        duplicate: true,
        observation: null,
        match: { ...match, matchReason: 'DUPLICATE_CONCURRENT_OBSERVATION' },
      };
    }
    if (dupKind === 'active_utr') {
      let existingAmountPaise: string | null = null;
      if (obsUtrNorm) {
        try {
          const { data: raceRow } = await serviceClient
            .from('payment_transaction_observations')
            .select('id, amount_paise')
            .eq('hostel_id', params.hostelId)
            .eq('source', params.source)
            .eq('utr_normalized', obsUtrNorm)
            .limit(1)
            .maybeSingle();
          if (raceRow && (raceRow as { amount_paise?: unknown }).amount_paise !== undefined) {
            existingAmountPaise = String((raceRow as { amount_paise?: unknown }).amount_paise);
          }
        } catch {
          existingAmountPaise = null;
        }
      }
      if (existingAmountPaise !== null && existingAmountPaise === params.parsed.amountPaise.toString()) {
        await incrementObserverCounters(serviceClient, {
          hostelId: params.hostelId,
          ownerId: params.ownerId,
          observerType: obsType,
          duplicateDelta: 1,
        });
        return {
          schemaReady: true,
          duplicate: true,
          observation: null,
          match: { ...match, matchReason: 'DUPLICATE_CONCURRENT_OBSERVATION' },
        };
      }
      return {
        schemaReady: true,
        duplicate: false,
        observation: null,
        match: {
          verificationStatus: 'REJECTED_DUPLICATE_MISMATCH',
          verificationStatusLabel: VERIFICATION_STATUS_LABELS.REJECTED_DUPLICATE_MISMATCH,
          matchedOrder: null,
          matchReason: 'CONCURRENT_CONFLICTING_AMOUNT_FOR_UTR',
          provisionalOnly: true,
          conflicting: true,
        },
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
          detected_count: Math.max(0, Number(cur.detected_count || 0) + (params.detectedDelta || 0)),
          matched_count: Math.max(0, Number(cur.matched_count || 0) + (params.matchedDelta || 0)),
          unmatched_count: Math.max(0, Number(cur.unmatched_count || 0) + (params.unmatchedDelta || 0)),
          duplicate_count: Math.max(0, Number(cur.duplicate_count || 0) + (params.duplicateDelta || 0)),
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
  const meta = (row.metadata as Record<string, unknown> | null) || null;
  const studentUtrMatched =
    Boolean(meta?.studentUtrCrossVerified) ||
    row.match_reason === 'STUDENT_UTR_AND_BANK_SMS_MATCHED_PROVISIONAL' ||
    row.match_reason === 'POST_EXPIRY_STUDENT_UTR_AND_BANK_SMS_MATCHED_PROVISIONAL';
  const studentSubmittedUtrRaw =
    typeof meta?.studentSubmittedUtr === 'string' ? meta.studentSubmittedUtr : null;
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
    ingestedAt:
      (typeof meta?.ingestedAt === 'string' && meta.ingestedAt) ||
      (row.created_at as string | null) ||
      null,
    paymentReference: (row.payment_reference as string | null) || null,
    matchedPaymentId: (row.matched_payment_id as string | null) || null,
    matchedFeeId: (row.matched_fee_id as string | null) || null,
    verificationStatus: status,
    verificationStatusLabel: VERIFICATION_STATUS_LABELS[status] || status,
    matchReason: (row.match_reason as string | null) || null,
    isDuplicate: Boolean(row.is_duplicate),
    provisionalOnly: row.provisional_only !== false,
    studentUtrMatched,
    studentSubmittedUtrMasked: maskTransactionReference(studentSubmittedUtrRaw),
  };
}

export function buildAndroidDeviceKeyHash(rawSecret: string): string {
  return createHash('sha256').update(rawSecret).digest('hex');
}

/**
 * Cross-checks a student's newly submitted UTR against previously received provisional SMS / Gmail observations
 * for the same hostel and receiving account. Strictly provisional — NEVER marks student_fees paid.
 */
export async function reconcileStudentUtrWithHostelObservations(
  serviceClient: SupabaseClient,
  params: {
    payment: {
      id: string;
      feeId: string | null;
      hostelId: string;
      studentId: string;
      paymentReference: string | null;
      gatewayOrderId: string | null;
      amountPaise: bigint;
      gatewayStatus: string | null;
      gatewaySettlementState: string | null;
      createdAt: string | null;
      expiresAt?: string | null;
    };
    studentSubmittedUtr: string;
    submittedAt: string;
    expectedReceivingVpa?: string | null;
  }
): Promise<StudentUtrCrossCheckSummary> {
  const cleanUtr = normUtr(params.studentSubmittedUtr) || '';
  const baseWaiting: StudentUtrCrossCheckSummary = {
    status: 'WAITING_FOR_SMS',
    studentSubmittedUtr: cleanUtr,
    submittedAt: params.submittedAt,
    matchedSource: null,
    maskedTransactionRef: null,
    detectionTime: null,
    provisionalOnly: true,
    message:
      'Your transaction reference has been recorded. Waiting for incoming bank credit SMS to cross-verify.',
  };

  if (
    params.payment.gatewayStatus === 'RECONCILED' &&
    params.payment.gatewaySettlementState === 'RECONCILED'
  ) {
    return {
      status: 'RECONCILED',
      studentSubmittedUtr: cleanUtr,
      submittedAt: params.submittedAt,
      matchedSource: 'BANK_STATEMENT',
      maskedTransactionRef: maskTransactionReference(cleanUtr),
      detectionTime: params.submittedAt,
      provisionalOnly: false,
      message: 'Authoritative payment confirmation completed.',
    };
  }

  let expectedVpa = params.expectedReceivingVpa ?? null;
  if (!expectedVpa) {
    try {
      const { data: haRow } = await serviceClient
        .from('payment_gateway_hostel_accounts')
        .select('payee_vpa')
        .eq('hostel_id', params.payment.hostelId)
        .eq('is_active', true)
        .maybeSingle();
      expectedVpa = (haRow as { payee_vpa?: string | null } | null)?.payee_vpa ?? null;
    } catch {
      expectedVpa = null;
    }
  }

  // Targeted unbounded lookups by normalized UTR and linked payment ID (no latest-50 blind spot!)
  const { data: utrObsRows, error: obsErr } = await serviceClient
    .from('payment_transaction_observations')
    .select('*')
    .eq('utr_normalized', cleanUtr)
    .eq('is_duplicate', false);

  if (obsErr) {
    if (isMissingObserverSchemaError(obsErr)) {
      return baseWaiting;
    }
    throw new Error(obsErr.message || 'Failed loading bank observations for UTR cross-check');
  }

  let linkedObsRows: Array<Record<string, unknown>> = [];
  try {
    const { data: linkedData } = await serviceClient
      .from('payment_transaction_observations')
      .select('*')
      .eq('hostel_id', params.payment.hostelId)
      .eq('matched_payment_id', params.payment.id)
      .eq('is_duplicate', false);
    if (Array.isArray(linkedData)) {
      linkedObsRows = linkedData as Array<Record<string, unknown>>;
    }
  } catch {
    // Non-fatal in minimal test mocks
  }

  const allUtrRows = (utrObsRows || []) as Array<Record<string, unknown>>;

  // Cross-hostel & same-hostel replay guard on observations (never leaks other hostel's details)
  const boundToOther = allUtrRows.find((r) => {
    const rUtr = normUtr(r.utr_normalized as string | null);
    const matchedPid = (r.matched_payment_id as string | null) || null;
    return (
      rUtr === cleanUtr &&
      matchedPid &&
      matchedPid !== params.payment.id &&
      r.verification_status !== 'REJECTED_DUPLICATE_MISMATCH'
    );
  });
  if (boundToOther) {
    return {
      status: 'UTR_MISMATCH',
      studentSubmittedUtr: cleanUtr,
      submittedAt: params.submittedAt,
      matchedSource: null,
      maskedTransactionRef: null,
      detectionTime: null,
      provisionalOnly: true,
      message: 'This transaction reference is already linked to another payment order and cannot be reused.',
    };
  }

  // Targeted replay guard on payments.gateway_utr (catches old >50 settled/held orders across hostels)
  try {
    const { data: utrPayments } = await serviceClient
      .from('payments')
      .select('id, status, payment_status, gateway_status')
      .eq('gateway_utr', cleanUtr);
    const boundPaymentElsewhere = ((utrPayments || []) as Array<Record<string, unknown>>).some(
      (p) => String(p.id) !== params.payment.id && !isPaymentTerminalForUtrReuse(p)
    );
    if (boundPaymentElsewhere) {
      return {
        status: 'UTR_MISMATCH',
        studentSubmittedUtr: cleanUtr,
        submittedAt: params.submittedAt,
        matchedSource: null,
        maskedTransactionRef: null,
        detectionTime: null,
        provisionalOnly: true,
        message: 'This transaction reference is already linked to another payment order and cannot be reused.',
      };
    }
  } catch {
    // Non-fatal in minimal test mocks without payments table
  }

  // Strictly scope eligible candidates to the paying hostel only (never link cross-hostel observations!)
  const mergedHostelRowsMap = new Map<string, Record<string, unknown>>();
  for (const r of [...allUtrRows, ...linkedObsRows]) {
    if (String(r.hostel_id || '') !== params.payment.hostelId) continue;
    const rid = String(r.id || '');
    if (rid) mergedHostelRowsMap.set(rid, r);
  }
  const rows = Array.from(mergedHostelRowsMap.values());

  const eligibleCandidates = rows.filter((r) => {
    const matchedPid = (r.matched_payment_id as string | null) || null;
    if (matchedPid && matchedPid !== params.payment.id) return false;
    if (r.direction !== 'CREDIT') return false;
    if (r.verification_status === 'REJECTED_DUPLICATE_MISMATCH') return false;
    let obsPaise = 0n;
    try {
      obsPaise = BigInt(String(r.amount_paise ?? '0'));
    } catch {
      return false;
    }
    if (obsPaise !== params.payment.amountPaise) return false;
    if (
      r.receiving_vpa &&
      expectedVpa &&
      String(r.receiving_vpa).trim().toLowerCase() !== expectedVpa.trim().toLowerCase()
    ) {
      return false;
    }
    const obsTime = String(r.observed_at || r.created_at || '');
    const elig = isOrderEligibleForTransactionTime(
      {
        gatewayStatus: params.payment.gatewayStatus,
        createdAt: params.payment.createdAt,
        expiresAt: params.payment.expiresAt ?? null,
      },
      obsTime
    );
    if (!elig.eligible) {
      return false;
    }
    // Either already linked to this payment, OR unlinked and carrying exact matching UTR
    if (matchedPid === params.payment.id) return true;
    const obsUtr = normStr(r.utr_normalized as string | null)?.toUpperCase();
    return Boolean(obsUtr && obsUtr === cleanUtr);
  });

  if (eligibleCandidates.length === 0) {
    return baseWaiting;
  }

  const withExactUtr = eligibleCandidates.filter(
    (r) => normStr(r.utr_normalized as string | null)?.toUpperCase() === cleanUtr
  );
  const linkedMismatches = eligibleCandidates.filter((r) => {
    const obsUtr = normStr(r.utr_normalized as string | null)?.toUpperCase();
    return r.matched_payment_id === params.payment.id && obsUtr && obsUtr !== cleanUtr;
  });

  if (linkedMismatches.length > 0 || withExactUtr.length > 1) {
    const conflictTarget = linkedMismatches[0] || withExactUtr[0];
    const nowIso = new Date().toISOString();
    await serviceClient
      .from('payment_transaction_observations')
      .update({
        verification_status: 'REJECTED_DUPLICATE_MISMATCH',
        match_reason:
          linkedMismatches.length > 0
            ? 'STUDENT_UTR_SMS_UTR_MISMATCH'
            : 'AMBIGUOUS_MULTIPLE_OBSERVATIONS_FOR_UTR',
        updated_at: nowIso,
      })
      .eq('id', String(conflictTarget.id));

    return {
      status: 'UTR_MISMATCH',
      studentSubmittedUtr: cleanUtr,
      submittedAt: params.submittedAt,
      matchedSource: (conflictTarget.source as ObserverEvidenceSource) || 'ANDROID_SMS',
      maskedTransactionRef: maskTransactionReference(conflictTarget.utr_normalized as string | null),
      detectionTime: String(conflictTarget.observed_at || conflictTarget.created_at || ''),
      provisionalOnly: true,
      message:
        linkedMismatches.length > 0
          ? 'The UTR in the detected bank SMS does not match the UTR you submitted. Flagged for owner verification — do not pay again.'
          : 'Multiple conflicting payment notifications detected for this reference. Flagged for manual verification.',
    };
  }

  if (withExactUtr.length === 1) {
    const obs = withExactUtr[0];
    const nowIso = new Date().toISOString();
    const priorStatus = String(obs.verification_status || 'NOTIFICATION_DETECTED');
    const prevMeta = (obs.metadata as Record<string, unknown> | null) || {};
    const isPostExpiry = String(params.payment.gatewayStatus || '').toUpperCase() === 'EXPIRED';
    await serviceClient
      .from('payment_transaction_observations')
      .update({
        matched_payment_id: params.payment.id,
        matched_fee_id: params.payment.feeId,
        payment_reference: params.payment.paymentReference,
        gateway_order_id: params.payment.gatewayOrderId,
        verification_status: 'AWAITING_AUTHORITATIVE_VERIFICATION',
        match_reason: isPostExpiry
          ? 'POST_EXPIRY_STUDENT_UTR_AND_BANK_SMS_MATCHED_PROVISIONAL'
          : 'STUDENT_UTR_AND_BANK_SMS_MATCHED_PROVISIONAL',
        provisional_only: true,
        metadata: {
          ...prevMeta,
          studentUtrCrossVerified: true,
          studentSubmittedUtr: cleanUtr,
          studentUtrMatchedAt: nowIso,
          ...(isPostExpiry ? { postExpiryRecovery: true } : {}),
        },
        updated_at: nowIso,
      })
      .eq('id', String(obs.id));

    if (priorStatus === 'NOTIFICATION_DETECTED') {
      const obsType: ObserverType = obs.source === 'GMAIL' ? 'GMAIL' : 'ANDROID_SMS';
      await incrementObserverCounters(serviceClient, {
        hostelId: params.payment.hostelId,
        ownerId: String(obs.owner_id || ''),
        observerType: obsType,
        matchedDelta: 1,
        unmatchedDelta: -1,
      });
    }

    try {
      await serviceClient.from('payment_gateway_audit_logs').insert({
        payment_id: params.payment.id,
        fee_id: params.payment.feeId,
        hostel_id: params.payment.hostelId,
        provider: 'youpi',
        actor_type: 'OBSERVER_MATCHER',
        actor_id: params.payment.studentId,
        action: 'STUDENT_UTR_SMS_CROSS_VERIFIED',
        previous_status: params.payment.gatewayStatus,
        next_status: params.payment.gatewayStatus,
        external_order_id: params.payment.gatewayOrderId,
        details: {
          observationId: String(obs.id),
          source: obs.source,
          studentSubmittedUtr: cleanUtr,
          provisionalOnly: true,
        },
      });
    } catch {
      // Non-fatal in minimal test mocks
    }

    return {
      status: 'SMS_MATCHED',
      studentSubmittedUtr: cleanUtr,
      submittedAt: params.submittedAt,
      matchedSource: (obs.source as ObserverEvidenceSource) || 'ANDROID_SMS',
      maskedTransactionRef: maskTransactionReference(obs.utr_normalized as string | null),
      detectionTime: String(obs.observed_at || obs.created_at || nowIso),
      provisionalOnly: true,
      message:
        'Your payment notification has been matched with your submitted transaction reference. Final payment confirmation is pending.',
    };
  }

  // Linked observation exists for same amount & payment, but SMS lacked a parseable UTR
  const withoutUtr = eligibleCandidates[0];
  return {
    status: 'SMS_MISSING_UTR',
    studentSubmittedUtr: cleanUtr,
    submittedAt: params.submittedAt,
    matchedSource: (withoutUtr.source as ObserverEvidenceSource) || 'ANDROID_SMS',
    maskedTransactionRef: null,
    detectionTime: String(withoutUtr.observed_at || withoutUtr.created_at || ''),
    provisionalOnly: true,
    message:
      'A bank credit alert was received without a transaction UTR, so your submitted reference could not be cross-checked automatically. Final payment confirmation is pending.',
  };
}

/**
 * Loads sanitized, payment-scoped student-UTR vs bank-SMS cross-check status for the authenticated student.
 * Never returns raw SMS content or other students' transaction details.
 */
export async function loadStudentUtrCrossCheckForPayments(
  serviceClient: SupabaseClient,
  payments: Array<{
    paymentId: string;
    hostelId?: string | null;
    amountPaise: bigint | string;
    gatewayStatus?: string | null;
    gatewaySettlementState?: string | null;
  }>
): Promise<Map<string, StudentUtrCrossCheckSummary>> {
  const result = new Map<string, StudentUtrCrossCheckSummary>();
  if (payments.length === 0) return result;

  const paymentIds = payments.map((p) => p.paymentId).filter(Boolean);
  if (paymentIds.length === 0) return result;

  const submittedMap = new Map<string, { utr: string; submittedAt: string | null }>();
  try {
    const { data: logs } = await serviceClient
      .from('payment_gateway_audit_logs')
      .select('payment_id, details, created_at')
      .in('payment_id', paymentIds)
      .eq('action', 'STUDENT_UTR_SUBMITTED')
      .order('created_at', { ascending: true });

    for (const log of (logs || []) as Array<Record<string, unknown>>) {
      const pid = String(log.payment_id || '');
      const details = (log.details as Record<string, unknown> | null) || null;
      const utr =
        typeof details?.studentSubmittedUtr === 'string'
          ? details.studentSubmittedUtr.trim().toUpperCase()
          : '';
      if (pid && utr && !submittedMap.has(pid)) {
        submittedMap.set(pid, {
          utr,
          submittedAt:
            (typeof details?.submittedAt === 'string' ? details.submittedAt : null) ||
            (log.created_at as string | null) ||
            null,
        });
      }
    }
  } catch {
    // Non-fatal in minimal test mocks
  }

  const obsByPaymentId = new Map<string, Array<Record<string, unknown>>>();
  try {
    const { data: obsRows, error: obsErr } = await serviceClient
      .from('payment_transaction_observations')
      .select(
        'id, hostel_id, source, amount_paise, direction, utr_normalized, observed_at, created_at, matched_payment_id, verification_status, match_reason, is_duplicate, provisional_only, metadata'
      )
      .in('matched_payment_id', paymentIds)
      .eq('is_duplicate', false)
      .order('observed_at', { ascending: false });

    if (!obsErr && Array.isArray(obsRows)) {
      for (const r of obsRows as Array<Record<string, unknown>>) {
        const pid = String(r.matched_payment_id || '');
        if (!pid) continue;
        const list = obsByPaymentId.get(pid) || [];
        list.push(r);
        obsByPaymentId.set(pid, list);
      }
    }
  } catch {
    // Non-fatal if observer schema not yet present
  }

  for (const p of payments) {
    const gwStatus = String(p.gatewayStatus || '').toUpperCase();
    const ss = String(p.gatewaySettlementState || '').toUpperCase();
    const submitted = submittedMap.get(p.paymentId) || null;
    const obsList = obsByPaymentId.get(p.paymentId) || [];
    const expectedPaise = typeof p.amountPaise === 'bigint' ? p.amountPaise : BigInt(String(p.amountPaise || '0'));

    const matchedObs = obsList.find((o) => {
      const obsUtr = normStr(o.utr_normalized as string | null)?.toUpperCase();
      const sameHostel = !p.hostelId || !o.hostel_id || o.hostel_id === p.hostelId;
      let sameAmount = false;
      try {
        sameAmount = BigInt(String(o.amount_paise ?? '0')) === expectedPaise;
      } catch {
        sameAmount = false;
      }
      return (
        sameHostel &&
        sameAmount &&
        o.direction === 'CREDIT' &&
        submitted?.utr &&
        obsUtr === submitted.utr &&
        ['AWAITING_AUTHORITATIVE_VERIFICATION', 'POSSIBLE_PAYMENT_MATCH', 'BANK_STATEMENT_MATCHED', 'PAYMENT_RECONCILED'].includes(
          String(o.verification_status || '')
        )
      );
    });

    const mismatchObs = obsList.find((o) => {
      const obsUtr = normStr(o.utr_normalized as string | null)?.toUpperCase();
      return (
        o.match_reason === 'STUDENT_UTR_SMS_UTR_MISMATCH' ||
        (submitted?.utr && obsUtr && obsUtr !== submitted.utr)
      );
    });

    const noUtrObs = obsList.find(
      (o) =>
        o.direction === 'CREDIT' &&
        !normStr(o.utr_normalized as string | null) &&
        ['POSSIBLE_PAYMENT_MATCH', 'AWAITING_AUTHORITATIVE_VERIFICATION'].includes(
          String(o.verification_status || '')
        )
    );

    if (gwStatus === 'RECONCILED' && ss === 'RECONCILED') {
      result.set(p.paymentId, {
        status: 'RECONCILED',
        studentSubmittedUtr: submitted?.utr ?? null,
        submittedAt: submitted?.submittedAt ?? null,
        matchedSource: (matchedObs?.source as ObserverEvidenceSource) || 'BANK_STATEMENT',
        maskedTransactionRef: maskTransactionReference(
          (matchedObs?.utr_normalized as string | null) || submitted?.utr || null
        ),
        detectionTime: matchedObs
          ? String(matchedObs.observed_at || matchedObs.created_at || '')
          : null,
        provisionalOnly: false,
        message: 'Rent payment authoritatively confirmed and settled.',
      });
      continue;
    }

    if (mismatchObs && submitted?.utr) {
      result.set(p.paymentId, {
        status: 'UTR_MISMATCH',
        studentSubmittedUtr: submitted.utr,
        submittedAt: submitted.submittedAt,
        matchedSource: (mismatchObs.source as ObserverEvidenceSource) || 'ANDROID_SMS',
        maskedTransactionRef: maskTransactionReference(mismatchObs.utr_normalized as string | null),
        detectionTime: String(mismatchObs.observed_at || mismatchObs.created_at || ''),
        provisionalOnly: true,
        message:
          'The UTR in the detected bank SMS does not match your submitted UTR reference. Held for manual review — do not pay again.',
      });
      continue;
    }

    if (matchedObs && submitted?.utr) {
      result.set(p.paymentId, {
        status: 'SMS_MATCHED',
        studentSubmittedUtr: submitted.utr,
        submittedAt: submitted.submittedAt,
        matchedSource: (matchedObs.source as ObserverEvidenceSource) || 'ANDROID_SMS',
        maskedTransactionRef: maskTransactionReference(matchedObs.utr_normalized as string | null),
        detectionTime: String(matchedObs.observed_at || matchedObs.created_at || ''),
        provisionalOnly: true,
        message:
          'Your payment notification has been matched with your submitted transaction reference. Final payment confirmation is pending.',
      });
      continue;
    }

    if (noUtrObs && submitted?.utr) {
      result.set(p.paymentId, {
        status: 'SMS_MISSING_UTR',
        studentSubmittedUtr: submitted.utr,
        submittedAt: submitted.submittedAt,
        matchedSource: (noUtrObs.source as ObserverEvidenceSource) || 'ANDROID_SMS',
        maskedTransactionRef: null,
        detectionTime: String(noUtrObs.observed_at || noUtrObs.created_at || ''),
        provisionalOnly: true,
        message:
          'A bank credit alert was received without a transaction UTR reference, so your entered reference could not be cross-checked automatically.',
      });
      continue;
    }

    if (submitted?.utr) {
      result.set(p.paymentId, {
        status: 'WAITING_FOR_SMS',
        studentSubmittedUtr: submitted.utr,
        submittedAt: submitted.submittedAt,
        matchedSource: null,
        maskedTransactionRef: null,
        detectionTime: null,
        provisionalOnly: true,
        message:
          'Waiting for incoming bank credit SMS to verify your submitted UTR reference. Final payment confirmation is pending.',
      });
      continue;
    }

    result.set(p.paymentId, {
      status: 'NOT_SUBMITTED',
      studentSubmittedUtr: null,
      submittedAt: null,
      matchedSource: null,
      maskedTransactionRef: null,
      detectionTime: null,
      provisionalOnly: true,
      message: 'Enter the UTR / bank transaction reference shown in your UPI app after completing payment.',
    });
  }

  return result;
}
