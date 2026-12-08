'use client';

import React from 'react';
import { AlertCircle, Clock, RefreshCw, Smartphone } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { StudentYoupiOrderSummary } from '@/lib/payments/youpi-ui-handlers';

export interface StudentYoupiAvailabilityState {
  loading: boolean;
  loaded: boolean;
  error: string | null;
  gatewayEnabled: boolean;
  youpiConfigured: boolean;
  hostelReady: boolean;
  schemaReady: boolean;
  ordersByFeeId: Record<string, StudentYoupiOrderSummary>;
}

export interface StudentYoupiPayActionFee {
  id: string;
  status?: string | null;
  payment_status?: string | null;
  amount: number;
  total_paid_for_fee?: number | null;
  balance_due?: number | null;
  is_deposit?: boolean | null;
  has_pending_gateway_order?: boolean | null;
}

export type StudentYoupiUnavailableReason =
  | 'loading'
  | 'error'
  | 'gateway_disabled'
  | 'gateway_unconfigured'
  | 'hostel_upi_unconfigured'
  | 'deposit_excluded';

export interface StudentYoupiFeeUiState {
  hasOutstandingRent: boolean;
  remainingDue: number;
  isHeld: boolean;
  canShowAction: boolean;
  actionLabel: string;
  isRetry: boolean;
  unavailableReason: StudentYoupiUnavailableReason | null;
}

/**
 * Computes consistent student online UPI eligibility and unavailable/retry states
 * across both the Current Month Summary card and the Rent & Fee Schedule list.
 */
export function deriveStudentYoupiFeeUiState(params: {
  fee: StudentYoupiPayActionFee;
  existingOrder?: StudentYoupiOrderSummary | null;
  availability: StudentYoupiAvailabilityState;
  variant: 'summary' | 'row';
}): StudentYoupiFeeUiState {
  const { fee, existingOrder, availability, variant } = params;
  const effectiveStatus = String(fee.payment_status || fee.status || '').trim();
  const remainingDue = Number(
    (
      fee.balance_due ??
      Math.max(0, Number(fee.amount || 0) - Number(fee.total_paid_for_fee || 0))
    ).toFixed(2)
  );

  const hasOutstandingRent = Boolean(
    ['pending', 'overdue', 'partially_paid'].includes(effectiveStatus) && remainingDue > 0
  );
  const isBlockedByManualProof = effectiveStatus === 'pending_verification';
  const isHeld = Boolean(
    fee.has_pending_gateway_order ||
      (existingOrder && (existingOrder.isUncertain || existingOrder.reservationHeld))
  );

  if (!hasOutstandingRent || isBlockedByManualProof || isHeld) {
    return {
      hasOutstandingRent,
      remainingDue,
      isHeld,
      canShowAction: false,
      actionLabel: '',
      isRetry: false,
      unavailableReason: null,
    };
  }

  if (fee.is_deposit) {
    return {
      hasOutstandingRent,
      remainingDue,
      isHeld: false,
      canShowAction: false,
      actionLabel: '',
      isRetry: false,
      unavailableReason: 'deposit_excluded',
    };
  }

  const gatewayReady = Boolean(availability.gatewayEnabled && availability.youpiConfigured);
  const isRetry = Boolean(gatewayReady && existingOrder?.canRetry);
  const canInitiate = Boolean(gatewayReady && availability.hostelReady);

  if (canInitiate || isRetry) {
    const actionLabel = isRetry
      ? variant === 'summary'
        ? 'Retry Online UPI'
        : 'Retry UPI'
      : variant === 'summary'
      ? 'Pay Online with UPI'
      : 'Pay Online';

    return {
      hasOutstandingRent,
      remainingDue,
      isHeld: false,
      canShowAction: true,
      actionLabel,
      isRetry,
      unavailableReason: null,
    };
  }

  let unavailableReason: StudentYoupiUnavailableReason | null = null;
  if (availability.loading && !availability.loaded) {
    unavailableReason = 'loading';
  } else if (availability.error) {
    unavailableReason = 'error';
  } else if (!availability.gatewayEnabled) {
    unavailableReason = 'gateway_disabled';
  } else if (!availability.youpiConfigured) {
    unavailableReason = 'gateway_unconfigured';
  } else if (!availability.hostelReady) {
    unavailableReason = 'hostel_upi_unconfigured';
  }

  return {
    hasOutstandingRent,
    remainingDue,
    isHeld: false,
    canShowAction: false,
    actionLabel: '',
    isRetry: false,
    unavailableReason,
  };
}

interface StudentYoupiPayActionProps {
  fee: StudentYoupiPayActionFee;
  existingOrder?: StudentYoupiOrderSummary | null;
  availability: StudentYoupiAvailabilityState;
  variant: 'summary' | 'row';
  onOpenCheckout: () => void;
  onRetryAvailability?: () => void;
}

export function StudentYoupiPayAction({
  fee,
  existingOrder,
  availability,
  variant,
  onOpenCheckout,
  onRetryAvailability,
}: StudentYoupiPayActionProps) {
  const ui = deriveStudentYoupiFeeUiState({ fee, existingOrder, availability, variant });

  if (ui.canShowAction) {
    return (
      <Button
        type="button"
        size={variant === 'row' ? 'sm' : 'default'}
        onClick={onOpenCheckout}
        className={
          variant === 'summary'
            ? 'bg-slate-900 hover:bg-slate-800 text-white font-semibold text-xs flex items-center gap-1.5 h-8 shadow-sm'
            : 'text-xs font-semibold bg-slate-900 hover:bg-slate-800 text-white h-7'
        }
      >
        <Smartphone size={variant === 'summary' ? 14 : 12} className={variant === 'row' ? 'mr-1' : undefined} />
        {ui.actionLabel}
      </Button>
    );
  }

  if (!ui.unavailableReason) {
    return null;
  }

  if (variant === 'row') {
    if (ui.unavailableReason === 'hostel_upi_unconfigured') {
      return (
        <span
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-900/60 text-[11px] font-medium"
          title="Hostel owner has not connected a verified receiving UPI account yet. Use Submit Proof."
        >
          <AlertCircle size={11} />
          Online UPI unavailable
        </span>
      );
    }

    if (ui.unavailableReason === 'error') {
      return (
        <span
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-900/60 text-[11px] font-medium"
          title={availability.error || 'Unable to check online UPI status'}
        >
          <AlertCircle size={11} />
          UPI status error
        </span>
      );
    }

    if (ui.unavailableReason === 'loading') {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
          <Clock size={11} />
          Checking UPI...
        </span>
      );
    }

    return null;
  }

  if (ui.unavailableReason === 'loading') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[11px] font-medium">
        <Clock size={12} />
        Checking online UPI availability...
      </span>
    );
  }

  if (ui.unavailableReason === 'error') {
    return (
      <div className="inline-flex flex-wrap items-center gap-2 px-2.5 py-1 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 text-rose-800 dark:text-rose-300 text-[11px] font-medium">
        <span className="inline-flex items-center gap-1">
          <AlertCircle size={12} />
          Online UPI status unavailable ({availability.error || 'request failed'}).
        </span>
        {onRetryAvailability && (
          <button
            type="button"
            onClick={onRetryAvailability}
            className="inline-flex items-center gap-1 underline font-semibold hover:text-rose-900"
          >
            <RefreshCw size={11} />
            Retry
          </button>
        )}
      </div>
    );
  }

  if (ui.unavailableReason === 'hostel_upi_unconfigured') {
    return (
      <span
        data-testid="youpi-hostel-unavailable"
        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/60 text-amber-800 dark:text-amber-300 text-[11px] font-medium"
      >
        <AlertCircle size={12} />
        Online UPI unavailable: Hostel receiving UPI account is not configured yet. Use Submit Payment Proof below.
      </span>
    );
  }

  if (ui.unavailableReason === 'gateway_disabled' || ui.unavailableReason === 'gateway_unconfigured') {
    return (
      <span
        data-testid="youpi-gateway-disabled"
        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-[11px] font-medium"
      >
        <AlertCircle size={12} />
        Online UPI checkout is currently disabled. Manual payment proof remains available.
      </span>
    );
  }

  if (ui.unavailableReason === 'deposit_excluded') {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[11px] font-medium">
        Security deposits are settled via offline proof only.
      </span>
    );
  }

  return null;
}
