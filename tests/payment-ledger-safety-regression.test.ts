import { describe, it, expect } from 'vitest';
import { isCollectedPaymentRecord, isPendingOrHeldGatewayPayment } from '@/lib/payments/order-state';
import { deriveCheckoutProgressPresentation } from '@/lib/payments/upi-intent';
import { isAuthoritativeYoupiSettlement } from '@/lib/payments/youpi-states';

describe('Payment ledger safety & status derivation regressions', () => {
  it('never marks a gateway payment as collected unless gateway_status and settlement_state are both RECONCILED', () => {
    const unpaidGatewayVariants = [
      { payment_mode: 'gateway', gateway_order_id: 'ord_1', status: 'expired', payment_status: 'expired', gateway_status: 'EXPIRED', gateway_settlement_state: 'NOT_RECONCILED' },
      { payment_mode: 'gateway', gateway_order_id: 'ord_2', status: 'cancelled', payment_status: 'cancelled', gateway_status: 'CANCELLED', gateway_settlement_state: 'NOT_RECONCILED' },
      { payment_mode: 'gateway', gateway_order_id: 'ord_3', status: 'failed', payment_status: 'failed', gateway_status: 'FAILED', gateway_settlement_state: 'NOT_RECONCILED' },
      { payment_mode: 'gateway', gateway_order_id: 'ord_4', status: 'pending_verification', payment_status: 'pending_verification', gateway_status: 'OBSERVED_SUCCESS', gateway_settlement_state: 'NOT_RECONCILED' },
      { payment_mode: 'gateway', gateway_order_id: 'ord_5', status: 'completed', payment_status: 'completed', gateway_status: 'RECONCILED', gateway_settlement_state: 'NOT_RECONCILED' },
      { payment_mode: 'gateway', gateway_order_id: 'ord_6', status: 'completed', payment_status: 'completed', gateway_status: 'PENDING_VERIFICATION', gateway_settlement_state: 'NOT_RECONCILED' },
      { payment_mode: 'gateway', gateway_order_id: 'ord_7', status: 'completed', payment_status: 'completed' },
    ];
    for (const row of unpaidGatewayVariants) {
      expect(isCollectedPaymentRecord(row)).toBe(false);
    }

    expect(
      isCollectedPaymentRecord({
        payment_mode: 'gateway',
        gateway_order_id: 'ord_ok',
        status: 'completed',
        payment_status: 'completed',
        gateway_status: 'RECONCILED',
        gateway_settlement_state: 'RECONCILED',
      })
    ).toBe(true);

    // Offline manual verified payments continue to work identically
    expect(
      isCollectedPaymentRecord({
        payment_mode: 'manual',
        status: 'completed',
        payment_status: 'completed',
      })
    ).toBe(true);
  });

  it('requires both status and settlementState RECONCILED in authoritative settlement guard', () => {
    expect(isAuthoritativeYoupiSettlement('RECONCILED', 'NOT_RECONCILED')).toBe(false);
    expect(isAuthoritativeYoupiSettlement('OBSERVED_SUCCESS', 'RECONCILED')).toBe(false);
    expect(isAuthoritativeYoupiSettlement('PENDING_VERIFICATION', 'NOT_RECONCILED')).toBe(false);
    expect(isAuthoritativeYoupiSettlement('RECONCILED', 'RECONCILED')).toBe(true);
  });

  it('never reports "Payment initiated" when no order has been created yet', () => {
    const empty = deriveCheckoutProgressPresentation({
      gatewayStatus: null,
      settlementState: null,
      isSettled: false,
    });
    expect(empty.code).toBe('NOT_STARTED');
    expect(empty.label).not.toBe('Payment initiated');
  });

  it('treats expired and cancelled attempts as non-held and non-collected', () => {
    for (const st of ['expired', 'cancelled', 'failed']) {
      const p = {
        payment_mode: 'gateway',
        gateway_order_id: 'ord_x',
        status: st,
        payment_status: st,
        gateway_status: st.toUpperCase(),
        gateway_settlement_state: 'NOT_RECONCILED',
        gateway_reservation_held: false,
      };
      expect(isCollectedPaymentRecord(p)).toBe(false);
      expect(isPendingOrHeldGatewayPayment(p)).toBe(false);
    }
  });
});
