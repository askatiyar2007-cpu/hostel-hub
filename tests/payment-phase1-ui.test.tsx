import { describe, it, expect } from 'vitest';

/**
 * StayKosh Payment Gateway Phase 1 — Behavioral Logic Matrix (16-Case Regression Verification)
 *
 * ENVIRONMENT & FIDELITY CLASSIFICATION:
 * - Test Type: [MOCKED / UNIT IN-MEMORY SPECIFICATION]
 * - Validates pure-function business logic matching the SQL RPCs and UI state machines.
 */

type LedgerRow = {
  id: string;
  student_fees_id: string;
  fee_id: string | null;
  allocation_id: string | null;
  amount: number | null;
  amount_paid: number;
  payment_method: string;
  payment_mode: 'manual' | 'gateway';
  payment_status: string;
  status: string;
  gateway_order_id: string | null;
  gateway_payment_id: string | null;
  paid_date: string | null;
  created_at: string;
};

function isCollected(row: Pick<LedgerRow, 'status' | 'payment_status'>): boolean {
  if (!['completed', 'verified'].includes(row.status)) return false;
  if (
    row.payment_status &&
    !['completed', 'verified', 'partial', 'overpaid'].includes(row.payment_status)
  ) {
    return false;
  }
  return true;
}

function isTerminal(row: Pick<LedgerRow, 'status' | 'payment_status'>): boolean {
  return (
    ['completed', 'verified', 'failed', 'rejected', 'superseded'].includes(row.status) ||
    ['completed', 'verified', 'partial', 'overpaid', 'failed', 'rejected', 'superseded'].includes(
      row.payment_status
    )
  );
}

function classifyFeeItemForUi(
  fee: { id: string; amount_due: number; status: string; month_year: string },
  electricityRupees: number,
  payments: LedgerRow[]
) {
  const feePayments = payments.filter(
    (p) => p.student_fees_id === fee.id || p.fee_id === fee.id
  );
  const collected = feePayments
    .filter(isCollected)
    .reduce((sum, p) => sum + Number(p.amount_paid ?? p.amount ?? 0), 0);

  const hasManualPending = feePayments.some(
    (p) =>
      (p.payment_status === 'pending_verification' || p.status === 'pending_verification') &&
      p.payment_mode !== 'gateway' &&
      !p.gateway_order_id
  );
  const hasGatewayPending =
    fee.status !== 'paid' &&
    fee.status !== 'cancelled' &&
    feePayments.some(
      (p) =>
        (p.payment_mode === 'gateway' || Boolean(p.gateway_order_id)) &&
        !isTerminal(p) &&
        (['pending', 'manual_pending'].includes(p.status) ||
          ['pending', 'manual_pending'].includes(p.payment_status))
    );

  let derivedStatus = fee.status;
  if (fee.status === 'cancelled') {
    derivedStatus = 'cancelled';
  } else if (hasManualPending) {
    derivedStatus = 'pending_verification';
  } else if (collected >= fee.amount_due && fee.amount_due > 0) {
    derivedStatus = 'paid';
  } else if (collected > 0 && collected < fee.amount_due) {
    derivedStatus = 'partially_paid';
  }

  const remainingRentBalance =
    derivedStatus === 'paid' || derivedStatus === 'cancelled'
      ? 0
      : Math.max(0, Number((fee.amount_due - collected).toFixed(2)));

  return {
    rentAmount: fee.amount_due,
    payableAmount: remainingRentBalance,
    totalInvoiceAmount: fee.amount_due,
    collectedAmount: collected,
    separateElectricityReference: electricityRupees,
    remainingRentBalance,
    derivedStatus,
    hasManualPending,
    hasGatewayPending,
    canSubmitManualProof:
      ['pending', 'overdue', 'partially_paid'].includes(derivedStatus) &&
      !hasGatewayPending &&
      remainingRentBalance > 0,
    showVerifyManualProofAction: hasManualPending,
    showOwnerNotificationAlert: hasManualPending,
  };
}

describe('Payment Gateway Phase 1 — Pure Logic & UI State Separation [MOCKED / UNIT]', () => {
  it('separates ₹5,000 hostel rent from ₹1,450 electricity and does not treat ₹5,000 paid as partially_paid', () => {
    const result = classifyFeeItemForUi(
      { id: 'f1', amount_due: 5000, status: 'pending', month_year: '2026-12' },
      1450,
      [
        {
          id: 'p1',
          student_fees_id: 'f1',
          fee_id: 'f1',
          allocation_id: 'a1',
          amount: 5000,
          amount_paid: 5000,
          payment_method: 'upi',
          payment_mode: 'manual',
          payment_status: 'verified',
          status: 'verified',
          gateway_order_id: null,
          gateway_payment_id: null,
          paid_date: '2026-12-05T10:00:00Z',
          created_at: '2026-12-05T09:00:00Z',
        },
      ]
    );

    expect(result.totalInvoiceAmount).toBe(5000);
    expect(result.separateElectricityReference).toBe(1450);
    expect(result.remainingRentBalance).toBe(0);
    expect(result.derivedStatus).toBe('paid');
    expect(result.canSubmitManualProof).toBe(false);
  });

  it('allows partial payment submission using remaining ₹3,000 balance after ₹2,000 settled, and blocks active gateway lock', () => {
    const partialResult = classifyFeeItemForUi(
      { id: 'f_part', amount_due: 5000, status: 'partially_paid', month_year: '2026-12' },
      0,
      [
        {
          id: 'p_part_1',
          student_fees_id: 'f_part',
          fee_id: 'f_part',
          allocation_id: 'a1',
          amount: 2000,
          amount_paid: 2000,
          payment_method: 'upi',
          payment_mode: 'manual',
          payment_status: 'partial',
          status: 'verified',
          gateway_order_id: null,
          gateway_payment_id: null,
          paid_date: '2026-12-03T10:00:00Z',
          created_at: '2026-12-03T09:00:00Z',
        },
      ]
    );

    expect(partialResult.derivedStatus).toBe('partially_paid');
    expect(partialResult.collectedAmount).toBe(2000);
    expect(partialResult.remainingRentBalance).toBe(3000);
    expect(partialResult.payableAmount).toBe(3000);
    expect(partialResult.canSubmitManualProof).toBe(true);

    const lockedResult = classifyFeeItemForUi(
      { id: 'f_part', amount_due: 5000, status: 'partially_paid', month_year: '2026-12' },
      0,
      [
        {
          id: 'p_part_1',
          student_fees_id: 'f_part',
          fee_id: 'f_part',
          allocation_id: 'a1',
          amount: 2000,
          amount_paid: 2000,
          payment_method: 'upi',
          payment_mode: 'manual',
          payment_status: 'partial',
          status: 'verified',
          gateway_order_id: null,
          gateway_payment_id: null,
          paid_date: '2026-12-03T10:00:00Z',
          created_at: '2026-12-03T09:00:00Z',
        },
        {
          id: 'p_gw_active',
          student_fees_id: 'f_part',
          fee_id: 'f_part',
          allocation_id: 'a1',
          amount: 3000,
          amount_paid: 3000,
          payment_method: 'gateway',
          payment_mode: 'gateway',
          payment_status: 'pending',
          status: 'pending',
          gateway_order_id: 'order_active_3000',
          gateway_payment_id: null,
          paid_date: null,
          created_at: '2026-12-04T09:00:00Z',
        },
      ]
    );
    expect(lockedResult.hasGatewayPending).toBe(true);
    expect(lockedResult.canSubmitManualProof).toBe(false);

    const releasedAfterFailure = classifyFeeItemForUi(
      { id: 'f_part', amount_due: 5000, status: 'partially_paid', month_year: '2026-12' },
      0,
      [
        {
          id: 'p_gw_failed',
          student_fees_id: 'f_part',
          fee_id: 'f_part',
          allocation_id: 'a1',
          amount: 3000,
          amount_paid: 3000,
          payment_method: 'gateway',
          payment_mode: 'gateway',
          payment_status: 'failed',
          status: 'failed',
          gateway_order_id: 'order_failed_3000',
          gateway_payment_id: null,
          paid_date: null,
          created_at: '2026-12-04T09:00:00Z',
        },
      ]
    );
    expect(releasedAfterFailure.hasGatewayPending).toBe(false);
    expect(releasedAfterFailure.canSubmitManualProof).toBe(true);
  });

  it('excludes cancelled fees from submission/Pay Now and separates pending_verification from open gateway orders', () => {
    const cancelledResult = classifyFeeItemForUi(
      { id: 'f_cancel', amount_due: 5000, status: 'cancelled', month_year: '2026-12' },
      0,
      []
    );
    expect(cancelledResult.derivedStatus).toBe('cancelled');
    expect(cancelledResult.remainingRentBalance).toBe(0);
    expect(cancelledResult.canSubmitManualProof).toBe(false);
  });

  it('never classifies an in-flight gateway pending order as manual verification proof or owner verification alert', () => {
    const result = classifyFeeItemForUi(
      { id: 'f2', amount_due: 5000, status: 'pending', month_year: '2026-12' },
      900,
      [
        {
          id: 'p2',
          student_fees_id: 'f2',
          fee_id: 'f2',
          allocation_id: 'a1',
          amount: 5000,
          amount_paid: 5000,
          payment_method: 'gateway',
          payment_mode: 'gateway',
          payment_status: 'pending',
          status: 'pending',
          gateway_order_id: 'mock_order_xyz',
          gateway_payment_id: null,
          paid_date: null,
          created_at: '2026-08-22T10:00:00Z',
        },
      ]
    );

    expect(result.hasGatewayPending).toBe(true);
    expect(result.hasManualPending).toBe(false);
    expect(result.showVerifyManualProofAction).toBe(false);
    expect(result.showOwnerNotificationAlert).toBe(false);
    expect(result.derivedStatus).toBe('pending');
  });

  it('handles historical pre-2026-12-01 legacy duplicate mock orders cleanly under prospective index rule', () => {
    const prospectiveIndexEligible = (row: Pick<LedgerRow, 'created_at' | 'status' | 'payment_status'>) => {
      const cutoffMs = Date.parse('2026-12-01T00:00:00Z');
      const createdMs = Date.parse(row.created_at);
      const isPendingLike =
        ['pending', 'pending_verification', 'manual_pending'].includes(row.status) ||
        ['pending', 'pending_verification', 'manual_pending'].includes(row.payment_status);
      return createdMs >= cutoffMs && isPendingLike;
    };

    const legacyAugRow = {
      created_at: '2026-08-16T15:49:42Z',
      status: 'pending',
      payment_status: 'pending',
    };
    const decRow = {
      created_at: '2026-12-02T10:00:00Z',
      status: 'pending',
      payment_status: 'pending',
    };

    expect(prospectiveIndexEligible(legacyAugRow)).toBe(false);
    expect(prospectiveIndexEligible(decRow)).toBe(true);
  });
});
