'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { toast } from 'sonner';
import {
  CheckCircle2,
  Clock,
  AlertCircle,
  RefreshCw,
  ExternalLink,
  Smartphone,
  ShieldAlert,
  RotateCcw,
  XCircle,
  Loader2,
  Copy,
  Zap,
} from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import type { StudentYoupiOrderSummary } from '@/lib/payments/youpi-ui-handlers';

export interface ActiveCheckoutOrderState {
  paymentId: string;
  feeId: string;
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
  upiUri: string | null;
  upiTrRef: string | null;
  payeeName: string | null;
  checkoutUrl: string | null;
  externalProvider?: string | null;
  providerPaymentLinks?: Record<string, string> | null;
  utr: string | null;
  failureReason: string | null;
  expiresAt: string | null;
  reconciledAt: string | null;
}

export interface StudentYoupiFeeInput {
  id: string;
  month_year?: string | null;
  due_date?: string | null;
  rent_amount: number;
  electricity_amount: number;
  total_paid_for_fee?: number;
  balance_due: number;
  is_deposit: boolean;
}

interface StudentYoupiCheckoutDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  fee: StudentYoupiFeeInput | null;
  existingOrder?: StudentYoupiOrderSummary | null;
  hostelReady: boolean;
  gatewayEnabled: boolean;
  onPaymentStateChanged: () => Promise<void> | void;
}

function fromSummary(summary: StudentYoupiOrderSummary): ActiveCheckoutOrderState {
  return {
    paymentId: summary.paymentId,
    feeId: summary.feeId || '',
    paymentOrderId: summary.paymentOrderId,
    merchantOrderId: summary.merchantOrderId,
    attemptId: summary.attemptId,
    attemptNumber: summary.attemptNumber,
    localStatus: summary.localStatus,
    gatewayStatus: summary.gatewayStatus,
    settlementState: summary.settlementState,
    reservationHeld: summary.reservationHeld,
    isUncertain: summary.isUncertain,
    awaitingReconciliation: summary.awaitingReconciliation,
    canRetry: summary.canRetry,
    canCancel: summary.canCancel,
    isSettled: summary.isSettled,
    amount: summary.amount,
    amountPaise: summary.amountPaise,
    upiUri: null,
    upiTrRef: summary.upiTrRef,
    payeeName: null,
    checkoutUrl: null,
    utr: summary.utr,
    failureReason: summary.failureReason,
    expiresAt: summary.expiresAt,
    reconciledAt: summary.reconciledAt,
  };
}

function mergeOrderResponse(
  prev: ActiveCheckoutOrderState | null,
  json: Record<string, unknown>,
  fallbackFeeId: string
): ActiveCheckoutOrderState {
  const gwStatus = (json.gatewayStatus as string | null) ?? prev?.gatewayStatus ?? 'PENDING';
  const settled =
    typeof json.settled === 'boolean'
      ? json.settled
      : gwStatus === 'RECONCILED' && json.settlementState === 'RECONCILED';
  return {
    paymentId: String(json.paymentId || prev?.paymentId || ''),
    feeId: String(json.feeId || prev?.feeId || fallbackFeeId),
    paymentOrderId: (json.paymentOrderId as string | null) ?? prev?.paymentOrderId ?? null,
    merchantOrderId: (json.merchantOrderId as string | null) ?? prev?.merchantOrderId ?? null,
    attemptId: (json.attemptId as string | null) ?? prev?.attemptId ?? null,
    attemptNumber:
      typeof json.attemptNumber === 'number'
        ? json.attemptNumber
        : prev?.attemptNumber ?? 1,
    localStatus: String(json.status || json.localStatus || prev?.localStatus || 'pending'),
    gatewayStatus: gwStatus,
    settlementState: (json.settlementState as string | null) ?? prev?.settlementState ?? 'NOT_RECONCILED',
    reservationHeld:
      typeof json.reservationHeld === 'boolean'
        ? json.reservationHeld
        : Boolean(prev?.reservationHeld),
    isUncertain:
      typeof json.isUncertain === 'boolean'
        ? json.isUncertain
        : Boolean(prev?.isUncertain),
    awaitingReconciliation:
      typeof json.awaitingReconciliation === 'boolean'
        ? json.awaitingReconciliation
        : Boolean(prev?.awaitingReconciliation),
    canRetry:
      typeof json.canRetry === 'boolean'
        ? json.canRetry
        : Boolean(prev?.canRetry),
    canCancel:
      typeof json.canCancel === 'boolean'
        ? json.canCancel
        : Boolean(prev?.canCancel),
    isSettled: settled,
    amount: String(json.amount || prev?.amount || '0.00'),
    amountPaise: String(json.amountPaise || prev?.amountPaise || '0'),
    upiUri:
      json.upiUri !== undefined
        ? (json.upiUri as string | null)
        : prev?.upiUri ?? null,
    upiTrRef: (json.upiTrRef as string | null) ?? prev?.upiTrRef ?? null,
    payeeName: (json.payeeName as string | null) ?? prev?.payeeName ?? null,
    checkoutUrl:
      json.checkoutUrl !== undefined
        ? (json.checkoutUrl as string | null)
        : prev?.checkoutUrl ?? null,
    externalProvider:
      typeof json.externalProvider === 'string'
        ? json.externalProvider
        : prev?.externalProvider ?? null,
    providerPaymentLinks:
      json.providerPaymentLinks && typeof json.providerPaymentLinks === 'object'
        ? (json.providerPaymentLinks as Record<string, string>)
        : prev?.providerPaymentLinks ?? null,
    utr: (json.utr as string | null) ?? prev?.utr ?? null,
    failureReason: (json.failureReason as string | null) ?? prev?.failureReason ?? null,
    expiresAt: (json.expiresAt as string | null) ?? prev?.expiresAt ?? null,
    reconciledAt: (json.reconciledAt as string | null) ?? prev?.reconciledAt ?? null,
  };
}

export function StudentYoupiCheckoutDialog({
  open,
  onOpenChange,
  fee,
  existingOrder,
  hostelReady,
  gatewayEnabled,
  onPaymentStateChanged,
}: StudentYoupiCheckoutDialogProps) {
  const [order, setOrder] = useState<ActiveCheckoutOrderState | null>(null);
  const [busyAction, setBusyAction] = useState<'create' | 'sync' | 'submitted' | 'retry' | 'cancel' | null>(null);
  const [networkWarning, setNetworkWarning] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);

  const createAttemptIdemRef = useRef<string>('');

  const syncOrderStatus = useCallback(
    async (orderKey: string, silent = false) => {
      if (!fee || !orderKey) return;
      if (!silent) {
        setBusyAction('sync');
        setErrorBanner(null);
      }
      try {
        const res = await fetch(
          `/api/payments/youpi/orders/${encodeURIComponent(orderKey)}/status?sync=true`,
          { credentials: 'same-origin' }
        );
        const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok) {
          throw new Error(
            (typeof json.error === 'string' && json.error) ||
              'Status request timed out or could not complete.'
          );
        }

        setNetworkWarning(null);
        let settledNow = false;
        setOrder((prev) => {
          const next = mergeOrderResponse(prev, json, fee.id);
          settledNow = next.isSettled;
          return next;
        });

        if (settledNow || json.gatewayStatus === 'RECONCILED') {
          toast.success('Rent payment confirmed and reconciled!');
          await onPaymentStateChanged();
        } else if (!silent) {
          await onPaymentStateChanged();
        }
      } catch (err: unknown) {
        // Critical recovery safety rule: never instruct student to pay again if status check fails/times out
        const message =
          err instanceof Error ? err.message : 'Unable to reach server for status check.';
        setNetworkWarning(
          `${message} Please do NOT pay again — wait a moment and click "Refresh Status" to verify your transaction safely.`
        );
      } finally {
        if (!silent) setBusyAction(null);
      }
    },
    [fee, onPaymentStateChanged]
  );

  // Sync or initialize state whenever dialog opens for a fee
  useEffect(() => {
    if (!open || !fee) {
      setOrder(null);
      setNetworkWarning(null);
      setErrorBanner(null);
      return;
    }

    createAttemptIdemRef.current = `sk_web_${fee.id.slice(0, 8)}_${Date.now()}`;
    if (existingOrder) {
      const initial = fromSummary(existingOrder);
      setOrder(initial);
      const key = existingOrder.paymentOrderId || existingOrder.merchantOrderId || existingOrder.paymentId;
      if (key && existingOrder.gatewayStatus !== 'RECONCILED' && existingOrder.gatewayStatus !== 'REFUNDED') {
        syncOrderStatus(key, true);
      }
    } else {
      setOrder(null);
    }
  }, [open, fee, existingOrder, syncOrderStatus]);

  // Bounded live countdown for open PENDING orders
  useEffect(() => {
    if (!open || !order?.expiresAt || order.gatewayStatus !== 'PENDING') {
      setSecondsLeft(null);
      return;
    }
    const updateTick = () => {
      const diff = Math.max(0, Math.floor((Date.parse(order.expiresAt!) - Date.now()) / 1000));
      setSecondsLeft(Number.isFinite(diff) ? diff : null);
    };
    updateTick();
    const timer = setInterval(updateTick, 1000);
    return () => clearInterval(timer);
  }, [open, order?.expiresAt, order?.gatewayStatus]);

  // Bounded periodic sync while waiting on in-flight PENDING/PROCESSING/OBSERVED_SUCCESS/PENDING_VERIFICATION
  useEffect(() => {
    if (!open || !order) return;
    const key = order.paymentOrderId || order.merchantOrderId || order.paymentId;
    if (!key) return;
    const pollable = [
      'INITIATED',
      'PENDING',
      'PROCESSING',
      'PENDING_VERIFICATION',
      'OBSERVED_SUCCESS',
    ].includes(order.gatewayStatus || '');
    if (!pollable) return;

    const timer = setInterval(() => {
      syncOrderStatus(key, true);
    }, 5000);
    return () => clearInterval(timer);
  }, [open, order, syncOrderStatus]);

  if (!fee) return null;

  const handleStartPaymentOrder = async () => {
    if (fee.is_deposit || fee.balance_due <= 0) {
      toast.error('Only positive outstanding rent ledger balances can be paid online.');
      return;
    }
    setBusyAction('create');
    setErrorBanner(null);
    setNetworkWarning(null);
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const returnUrl = origin ? `${origin}/student/bills?youpiFeeId=${encodeURIComponent(fee.id)}` : undefined;
      if (!createAttemptIdemRef.current) {
        createAttemptIdemRef.current = `sk_web_${fee.id.slice(0, 8)}_${Date.now()}`;
      }

      const res = await fetch('/api/payments/youpi/create-order', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': createAttemptIdemRef.current,
          'X-Client-Channel': 'WEB',
        },
        credentials: 'same-origin',
        body: JSON.stringify({
          fee_id: fee.id,
          purpose: 'hostel_fee',
          clientChannel: 'WEB',
          returnUrl,
        }),
      });

      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.status === 409) {
        const resumeKey =
          (typeof json.active_order_id === 'string' && json.active_order_id) ||
          (typeof json.active_payment_id === 'string' && json.active_payment_id) ||
          (typeof json.merchantOrderId === 'string' && json.merchantOrderId) ||
          (typeof json.paymentId === 'string' && json.paymentId) ||
          '';
        if (resumeKey) {
          await syncOrderStatus(resumeKey, false);
          toast.info('Resumed your existing YouPI payment session.');
          return;
        }
      }

      if ((res.status === 502 || res.status === 504) && json.recoverable === true) {
        const holdKey =
          (typeof json.paymentOrderId === 'string' && json.paymentOrderId) ||
          (typeof json.merchantOrderId === 'string' && json.merchantOrderId) ||
          (typeof json.paymentId === 'string' && json.paymentId) ||
          '';
        const heldFallback: ActiveCheckoutOrderState = {
          paymentId: typeof json.paymentId === 'string' ? json.paymentId : '',
          feeId: fee.id,
          paymentOrderId: typeof json.paymentOrderId === 'string' ? json.paymentOrderId : null,
          merchantOrderId: typeof json.merchantOrderId === 'string' ? json.merchantOrderId : null,
          attemptId: null,
          attemptNumber: 1,
          localStatus: 'pending_verification',
          gatewayStatus: 'PENDING_VERIFICATION',
          settlementState: 'NOT_RECONCILED',
          reservationHeld: true,
          isUncertain: true,
          awaitingReconciliation: true,
          canRetry: false,
          canCancel: false,
          isSettled: false,
          amount: Number(fee.balance_due).toFixed(2),
          amountPaise: String(Math.round(Number(fee.balance_due) * 100)),
          upiUri: null,
          upiTrRef: null,
          payeeName: null,
          checkoutUrl: null,
          utr: null,
          failureReason: null,
          expiresAt: null,
          reconciledAt: null,
        };
        setOrder(heldFallback);
        setNetworkWarning(
          `${(typeof json.error === 'string' && json.error) || 'Gateway confirmation timed out.'} Do NOT pay again — use Refresh Status below.`
        );
        if (holdKey) {
          await syncOrderStatus(holdKey, true);
        }
        await onPaymentStateChanged();
        return;
      }

      if (!res.ok) {
        throw new Error(
          (typeof json.error === 'string' && json.error) || 'Failed to initiate online UPI payment.'
        );
      }

      const next = mergeOrderResponse(null, json, fee.id);
      setOrder(next);
      toast.success('UPI payment session ready. Scan QR or launch your UPI app.');
      await onPaymentStateChanged();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unable to start payment';
      setErrorBanner(message);
      toast.error(message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleCustomerSubmitted = async () => {
    if (!order) return;
    const key = order.paymentOrderId || order.merchantOrderId || order.paymentId;
    if (!key) return;
    setBusyAction('submitted');
    setErrorBanner(null);
    try {
      const res = await fetch(
        `/api/payments/youpi/orders/${encodeURIComponent(key)}/customer-submitted`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Client-Channel': 'WEB' },
          credentials: 'same-origin',
          body: JSON.stringify({ clientChannel: 'WEB' }),
        }
      );
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok && res.status !== 202) {
        throw new Error(
          (typeof json.error === 'string' && json.error) || 'Unable to confirm payment submission.'
        );
      }

      setOrder((prev) =>
        mergeOrderResponse(
          prev,
          {
            ...json,
            upiUri: null,
            canRetry: false,
            canCancel: false,
            awaitingReconciliation: true,
            isUncertain: true,
            reservationHeld: true,
          },
          fee.id
        )
      );
      toast.success('Payment submitted for bank verification. Please do not pay again.');
      await onPaymentStateChanged();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unable to update submission status';
      setNetworkWarning(
        `${message} If money left your bank account, do NOT pay again — use Refresh Status below.`
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleRetryOrder = async () => {
    if (!order) return;
    const key = order.paymentOrderId || order.merchantOrderId || order.paymentId;
    if (!key) return;
    setBusyAction('retry');
    setErrorBanner(null);
    setNetworkWarning(null);
    try {
      const res = await fetch(`/api/payments/youpi/orders/${encodeURIComponent(key)}/retry`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': `sk_web_retry_${key.slice(0, 8)}_${Date.now()}`,
          'X-Client-Channel': 'WEB',
        },
        credentials: 'same-origin',
        body: JSON.stringify({ clientChannel: 'WEB' }),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        throw new Error((typeof json.error === 'string' && json.error) || 'Retry not permitted right now.');
      }

      setOrder((prev) => mergeOrderResponse(prev, json, fee.id));
      toast.success('Fresh UPI payment attempt created.');
      await onPaymentStateChanged();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Retry failed';
      setErrorBanner(message);
      toast.error(message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelOrder = async () => {
    if (!order) return;
    const key = order.paymentOrderId || order.merchantOrderId || order.paymentId;
    if (!key) return;
    setBusyAction('cancel');
    setErrorBanner(null);
    try {
      const res = await fetch(`/api/payments/youpi/orders/${encodeURIComponent(key)}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ reason: 'CANCELLED_BY_STUDENT' }),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        throw new Error((typeof json.error === 'string' && json.error) || 'Unable to cancel order.');
      }
      setOrder((prev) => mergeOrderResponse(prev, { ...json, upiUri: null }, fee.id));
      toast.success('Open payment session cancelled.');
      await onPaymentStateChanged();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Cancel failed';
      setErrorBanner(message);
      toast.error(message);
    } finally {
      setBusyAction(null);
    }
  };

  const gwStatus = order?.gatewayStatus || null;
  const isUncertainHold = Boolean(
    order &&
      (order.isUncertain ||
        order.reservationHeld ||
        ['PROCESSING', 'PENDING_VERIFICATION', 'OBSERVED_SUCCESS', 'MANUAL_REVIEW'].includes(gwStatus || ''))
  );
  const canStartFresh = Boolean(
    gatewayEnabled &&
      hostelReady &&
      (!order || gwStatus === 'EXPIRED' || gwStatus === 'FAILED' || gwStatus === 'CANCELLED') &&
      !isUncertainHold
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[540px] max-h-[90vh] overflow-y-auto bg-white dark:bg-[#0e222e] rounded-2xl p-6 border border-slate-200 dark:border-[#1a3d52] shadow-xl">
        <DialogHeader>
          <DialogTitle className="text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <Smartphone className="h-5 w-5 text-teal-600" />
            Online UPI Rent Payment (YouPI-PG)
          </DialogTitle>
          <DialogDescription className="text-xs text-slate-500 dark:text-slate-400">
            Authoritative amount is locked from your hostel rent ledger. Final settlement requires verified bank confirmation.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 pt-2 text-xs">
          {/* Authoritative Rent Breakdown */}
          <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-white/[0.03] border border-slate-200 dark:border-white/10 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-slate-500">Hostel Rent Remaining</span>
              <span className="text-base font-black text-teal-700 dark:text-teal-400">
                ₹{order ? order.amount : Number(fee.balance_due).toFixed(2)}
              </span>
            </div>
            <div className="flex items-center justify-between text-[11px] text-slate-500 pt-1 border-t border-slate-200/80 dark:border-white/10">
              <span className="flex items-center gap-1">
                <Zap size={12} className="text-amber-500" />
                Separate Electricity Ledger
              </span>
              <span>₹{Number(fee.electricity_amount || 0).toFixed(2)} (Excluded)</span>
            </div>
          </div>

          {networkWarning && (
            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 flex items-start gap-2">
              <AlertCircle size={16} className="shrink-0 mt-0.5 text-amber-600" />
              <div>
                <p className="font-bold">Verification Recovery Notice</p>
                <p className="mt-0.5">{networkWarning}</p>
              </div>
            </div>
          )}

          {errorBanner && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 flex items-start gap-2">
              <XCircle size={15} className="shrink-0 mt-0.5 text-rose-600" />
              <span>{errorBanner}</span>
            </div>
          )}

          {/* State 1: No active order yet -> Launch confirmation */}
          {!order && (
            <div className="space-y-4">
              {!gatewayEnabled || !hostelReady ? (
                <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-amber-800">
                  Online UPI gateway payment is currently unavailable for this hostel. Please use offline payment proof submission or contact your hostel owner.
                </div>
              ) : (
                <div className="p-4 rounded-xl border border-teal-200 bg-teal-50/50 space-y-2">
                  <p className="font-semibold text-teal-900">Ready to pay ₹{Number(fee.balance_due).toFixed(2)}</p>
                  <p className="text-teal-800/90">
                    Clicking below creates a unique tracking order, QR code, and UPI intent link for your rent invoice.
                  </p>
                  <Button
                    type="button"
                    onClick={handleStartPaymentOrder}
                    disabled={busyAction !== null}
                    className="w-full bg-teal-600 hover:bg-teal-700 text-white font-bold h-10"
                  >
                    {busyAction === 'create' ? (
                      <>
                        <Loader2 size={14} className="mr-2 animate-spin" /> Creating Payment Session...
                      </>
                    ) : (
                      'Generate UPI QR & Pay Now'
                    )}
                  </Button>
                </div>
              )}
            </div>
          )}

          {/* State 2: RECONCILED (Final authoritative settlement) */}
          {order && gwStatus === 'RECONCILED' && (
            <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 space-y-2">
              <div className="flex items-center gap-2 font-bold text-sm">
                <CheckCircle2 size={18} className="text-emerald-600" />
                Rent Payment Confirmed & Reconciled
              </div>
              <p>
                Your ₹{order.amount} rent payment is authoritatively settled.
              </p>
              <div className="font-mono text-[11px] bg-white/80 rounded-lg p-2.5 border border-emerald-200 space-y-1">
                <div>Order Ref: {order.merchantOrderId || order.paymentOrderId}</div>
                {order.utr && <div>Bank UTR: <strong>{order.utr}</strong></div>}
                {order.reconciledAt && <div>Settled: {new Date(order.reconciledAt).toLocaleString()}</div>}
              </div>
              <Button
                type="button"
                onClick={() => onOpenChange(false)}
                className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold"
              >
                Done
              </Button>
            </div>
          )}

          {/* State 3: Uncertain / Held (PROCESSING, PENDING_VERIFICATION, OBSERVED_SUCCESS, MANUAL_REVIEW) */}
          {order && gwStatus !== 'RECONCILED' && isUncertainHold && (
            <div
              className={`p-4 rounded-xl border space-y-3 ${
                gwStatus === 'MANUAL_REVIEW'
                  ? 'bg-rose-50 border-rose-200 text-rose-900'
                  : gwStatus === 'OBSERVED_SUCCESS'
                  ? 'bg-sky-50 border-sky-200 text-sky-900'
                  : 'bg-amber-50 border-amber-200 text-amber-900'
              }`}
            >
              <div className="flex items-center gap-2 font-bold text-sm">
                {gwStatus === 'MANUAL_REVIEW' ? (
                  <ShieldAlert size={18} className="text-rose-600" />
                ) : (
                  <Clock size={18} className="text-amber-600" />
                )}
                <span>
                  {gwStatus === 'OBSERVED_SUCCESS'
                    ? 'Payment Signal Observed — Final Bank Confirmation Pending'
                    : gwStatus === 'MANUAL_REVIEW'
                    ? 'Payment Under Manual Verification Review'
                    : 'Payment Confirmation In Progress'}
                </span>
              </div>
              <p className="font-semibold">
                Do NOT pay again or retry. Your payment session reservation is safely held while StayKosh completes bank verification.
              </p>
              <div className="font-mono text-[11px] bg-white/80 rounded-lg p-2.5 border border-current/15 space-y-1">
                <div>Status: <strong>{gwStatus}</strong></div>
                <div>Tracking Ref: {order.merchantOrderId || '—'}</div>
                {order.paymentOrderId && <div>Order ID: {order.paymentOrderId}</div>}
                {order.utr && <div>Observed UTR: {order.utr}</div>}
              </div>
              <Button
                type="button"
                variant="outline"
                disabled={busyAction !== null}
                onClick={() =>
                  syncOrderStatus(order.paymentOrderId || order.merchantOrderId || order.paymentId)
                }
                className="w-full bg-white font-semibold"
              >
                <RefreshCw size={13} className={`mr-1.5 ${busyAction === 'sync' ? 'animate-spin' : ''}`} />
                Refresh Status
              </Button>
            </div>
          )}

          {/* State 4: REFUND_PENDING or REFUNDED */}
          {order && (gwStatus === 'REFUND_PENDING' || gwStatus === 'REFUNDED') && (
            <div className="p-4 rounded-xl bg-purple-50 border border-purple-200 text-purple-900 space-y-2">
              <div className="font-bold text-sm">
                {gwStatus === 'REFUNDED' ? 'Payment Refunded' : 'Refund In Progress'}
              </div>
              <p>
                {gwStatus === 'REFUNDED'
                  ? 'This online payment was refunded and does not settle this rent invoice.'
                  : 'A refund is currently being processed for this payment.'}
              </p>
              <div className="font-mono text-[11px]">Ref: {order.merchantOrderId || order.paymentOrderId}</div>
            </div>
          )}

          {/* State 5: Open Payable (INITIATED / PENDING) */}
          {order && (gwStatus === 'INITIATED' || gwStatus === 'PENDING') && !isUncertainHold && (
            <div className="space-y-4">
              <div className="p-4 rounded-xl border border-slate-200 bg-slate-50/70 flex flex-col items-center text-center space-y-3">
                <div className="flex items-center justify-between w-full text-[11px] text-slate-600">
                  <span className="font-semibold">
                    Attempt #{order.attemptNumber ?? 1}
                    {order.payeeName ? ` • ${order.payeeName}` : ''}
                  </span>
                  {secondsLeft !== null && (
                    <span className="font-mono font-bold text-amber-700">
                      Expires in {Math.floor(secondsLeft / 60)}:
                      {String(secondsLeft % 60).padStart(2, '0')}
                    </span>
                  )}
                </div>

                {order.upiUri ? (
                  <>
                    <div className="p-3 bg-white rounded-xl border border-slate-200 shadow-xs">
                      <QRCodeSVG value={order.upiUri} size={184} />
                    </div>
                    <p className="text-[11px] text-slate-500">
                      Scan this QR with GPay, PhonePe, Paytm, or BHIM — or tap below on mobile.
                    </p>
                    <div className="w-full grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <a
                        href={order.upiUri}
                        className="inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-bold text-xs"
                      >
                        <Smartphone size={13} /> Open UPI App
                      </a>
                      {order.checkoutUrl ? (
                        <a
                          href={order.checkoutUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-semibold text-xs"
                        >
                          <ExternalLink size={13} /> Hosted Checkout
                        </a>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            navigator.clipboard.writeText(order.upiUri || '');
                            toast.success('UPI payment link copied');
                          }}
                          className="inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-semibold text-xs"
                        >
                          <Copy size={13} /> Copy UPI Link
                        </button>
                      )}
                    </div>
                    {order.providerPaymentLinks && (
                      <div className="w-full flex flex-wrap items-center justify-center gap-1.5 pt-1">
                        {(['gpay', 'phonepe', 'paytm', 'bhim'] as const)
                          .filter((k) => Boolean(order.providerPaymentLinks?.[k]))
                          .map((appKey) => (
                            <a
                              key={appKey}
                              href={order.providerPaymentLinks?.[appKey]}
                              className="px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 text-[11px] font-semibold uppercase text-slate-700"
                            >
                              {appKey}
                            </a>
                          ))}
                      </div>
                    )}
                    {order.externalProvider === 'CASHFREE_PG' && (
                      <p className="text-[10px] font-medium text-emerald-700">
                        Processed via RBI-authorized Payment Aggregator (Cashfree PG) — automatic UTR verification active.
                      </p>
                    )}
                  </>
                ) : (
                  <div className="py-3 text-slate-600 space-y-2">
                    <p>Fetching live UPI QR details for your active order...</p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busyAction !== null}
                      onClick={() =>
                        syncOrderStatus(order.paymentOrderId || order.merchantOrderId || order.paymentId)
                      }
                    >
                      <RefreshCw size={12} className="mr-1.5" /> Load Active QR
                    </Button>
                  </div>
                )}

                <div className="w-full text-[10px] font-mono text-slate-400 flex flex-wrap justify-between gap-2 pt-1 border-t border-slate-200">
                  <span>Ref: {order.merchantOrderId}</span>
                  {order.upiTrRef && <span>TR: {order.upiTrRef}</span>}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <Button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={handleCustomerSubmitted}
                  className="sm:col-span-2 bg-slate-900 hover:bg-slate-800 text-white font-bold"
                >
                  {busyAction === 'submitted' ? (
                    <>
                      <Loader2 size={13} className="mr-1.5 animate-spin" /> Holding Verification...
                    </>
                  ) : (
                    'I Have Completed Payment'
                  )}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={() =>
                    syncOrderStatus(order.paymentOrderId || order.merchantOrderId || order.paymentId)
                  }
                >
                  <RefreshCw size={12} className={`mr-1 ${busyAction === 'sync' ? 'animate-spin' : ''}`} />
                  Refresh
                </Button>
              </div>

              {order.canCancel && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={handleCancelOrder}
                    className="text-[11px] text-slate-500 hover:text-rose-600 font-semibold"
                  >
                    {busyAction === 'cancel' ? 'Cancelling...' : 'Cancel this open payment order'}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* State 6: FAILED / CANCELLED / EXPIRED */}
          {order && ['FAILED', 'CANCELLED', 'EXPIRED'].includes(gwStatus || '') && !isUncertainHold && (
            <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 space-y-3">
              <div className="flex items-center gap-2 font-bold text-slate-900 text-sm">
                <AlertCircle size={17} className="text-rose-600" />
                <span>
                  {gwStatus === 'EXPIRED'
                    ? 'Payment Session Expired'
                    : gwStatus === 'CANCELLED'
                    ? 'Payment Session Cancelled'
                    : 'Payment Attempt Failed'}
                </span>
              </div>
              <p className="text-slate-600">
                {gwStatus === 'EXPIRED'
                  ? 'This UPI session timed out before a payment was submitted. Expired sessions cannot be reused — start a fresh payment session below.'
                  : order.failureReason || 'Your previous payment attempt did not complete.'}
              </p>

              <div className="flex flex-col sm:flex-row gap-2">
                {order.canRetry && gwStatus !== 'EXPIRED' && hostelReady && gatewayEnabled && (
                  <Button
                    type="button"
                    onClick={handleRetryOrder}
                    disabled={busyAction !== null}
                    className="flex-1 bg-teal-600 hover:bg-teal-700 text-white font-bold"
                  >
                    <RotateCcw size={13} className="mr-1.5" />
                    {busyAction === 'retry' ? 'Starting Retry...' : 'Retry Same Order (New Attempt)'}
                  </Button>
                )}
                {canStartFresh && (
                  <Button
                    type="button"
                    variant={order.canRetry && gwStatus !== 'EXPIRED' ? 'outline' : 'default'}
                    onClick={() => {
                      createAttemptIdemRef.current = `sk_web_${fee.id.slice(0, 8)}_${Date.now()}`;
                      handleStartPaymentOrder();
                    }}
                    disabled={busyAction !== null}
                    className={
                      order.canRetry && gwStatus !== 'EXPIRED'
                        ? 'flex-1'
                        : 'flex-1 bg-teal-600 hover:bg-teal-700 text-white font-bold'
                    }
                  >
                    Start Fresh Payment Order
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
