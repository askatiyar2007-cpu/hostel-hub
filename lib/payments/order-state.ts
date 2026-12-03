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
