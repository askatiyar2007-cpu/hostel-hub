export const LEGACY_ABANDONED_ORDER_CUTOFF_MS = Date.parse('2026-12-01T00:00:00Z');

export interface GatewayOrderLike {
  payment_mode?: string | null;
  gateway_order_id?: string | null;
  created_at?: string | null;
}

/**
 * Identifies whether a payment row represents a live/active online gateway order.
 * Explicit `payment_mode === 'gateway'` always counts as a gateway row.
 * Historical pre-2026-12-01 `payment_mode = 'manual'` rows with legacy `mock_order_*`
 * references are treated as abandoned non-gateway rows so they do not lock active invoices
 * while still preserving audit history untouched.
 */
export function hasActiveGatewayOrderReference(payment?: GatewayOrderLike | null): boolean {
  if (!payment) return false;
  if (payment.payment_mode === 'gateway') return true;
  if (!payment.gateway_order_id) return false;
  if (!payment.created_at) return true;
  const createdMs = Date.parse(payment.created_at);
  return Number.isNaN(createdMs) || createdMs >= LEGACY_ABANDONED_ORDER_CUTOFF_MS;
}

export function isManualPendingVerificationPayment(
  payment?: (GatewayOrderLike & { status?: string | null; payment_status?: string | null }) | null
): boolean {
  if (!payment) return false;
  const isPendingVerification =
    payment.payment_status === 'pending_verification' ||
    payment.status === 'pending_verification';
  return isPendingVerification && !hasActiveGatewayOrderReference(payment);
}

const TERMINAL_PAYMENT_STATUSES = new Set([
  'completed',
  'verified',
  'failed',
  'rejected',
  'superseded',
  'expired',
  'cancelled',
  'refunded',
]);

const TERMINAL_PAYMENT_PAYMENT_STATUSES = new Set([
  'completed',
  'verified',
  'partial',
  'overpaid',
  'failed',
  'rejected',
  'superseded',
  'expired',
  'cancelled',
  'refunded',
]);

const ACTIVE_OR_HELD_GATEWAY_STATUSES = new Set([
  'pending',
  'manual_pending',
  'pending_verification',
  'refund_pending',
]);

const HELD_CANONICAL_YOUPI_STATUSES = new Set([
  'INITIATED',
  'PENDING',
  'PROCESSING',
  'OBSERVED_SUCCESS',
  'PENDING_VERIFICATION',
  'MANUAL_REVIEW',
  'REFUND_PENDING',
]);

export function isTerminalPaymentRecord(
  payment?: { status?: string | null; payment_status?: string | null } | null
): boolean {
  if (!payment) return false;
  return (
    TERMINAL_PAYMENT_STATUSES.has(String(payment.status || '').toLowerCase()) ||
    TERMINAL_PAYMENT_PAYMENT_STATUSES.has(String(payment.payment_status || '').toLowerCase())
  );
}

export function isCollectedPaymentRecord(
  payment?:
    | (GatewayOrderLike & {
        status?: string | null;
        payment_status?: string | null;
        gateway_status?: string | null;
        gateway_settlement_state?: string | null;
      })
    | null
): boolean {
  if (!payment) return false;
  const status = String(payment.status || '').toLowerCase();
  const payStatus = String(payment.payment_status || '').toLowerCase();
  if (status !== 'completed' && status !== 'verified') return false;
  if (payStatus && !['completed', 'verified', 'partial', 'overpaid'].includes(payStatus)) {
    return false;
  }
  if (hasActiveGatewayOrderReference(payment)) {
    const gwStatus = String(payment.gateway_status || '').trim().toUpperCase();
    const settlement = String(payment.gateway_settlement_state || '').trim().toUpperCase();
    if (gwStatus !== 'RECONCILED' || settlement !== 'RECONCILED') {
      return false;
    }
  }
  return true;
}

export function isPendingOrHeldGatewayPayment(
  payment?:
    | (GatewayOrderLike & {
        status?: string | null;
        payment_status?: string | null;
        gateway_status?: string | null;
        gateway_reservation_held?: boolean | null;
        gateway_is_uncertain?: boolean | null;
      })
    | null
): boolean {
  if (!payment || !hasActiveGatewayOrderReference(payment)) return false;
  if (isTerminalPaymentRecord(payment)) return false;
  if (payment.gateway_reservation_held === true || payment.gateway_is_uncertain === true) {
    return true;
  }
  const gwStatus = String(payment.gateway_status || '').trim().toUpperCase();
  if (gwStatus && HELD_CANONICAL_YOUPI_STATUSES.has(gwStatus)) {
    return true;
  }
  const status = String(payment.status || '').toLowerCase();
  const payStatus = String(payment.payment_status || '').toLowerCase();
  return ACTIVE_OR_HELD_GATEWAY_STATUSES.has(status) || ACTIVE_OR_HELD_GATEWAY_STATUSES.has(payStatus);
}
