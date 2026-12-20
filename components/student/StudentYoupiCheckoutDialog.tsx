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
  ShieldCheck,
  RotateCcw,
  XCircle,
  Loader2,
  Copy,
  Zap,
  QrCode,
  Building2,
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
import type { StudentUtrCrossCheckSummary } from '@/lib/payments/observer-matching';
import { validateStudentUtrInput } from '@/lib/payments/utr-utils';
import {
  INITIAL_UTR_VERIFICATION_DELAYS_MS,
  NO_COMPATIBLE_UPI_APP_MESSAGE,
  UTR_FIELD_LABEL,
  deriveCheckoutProgressPresentation,
  detectCheckoutClientPlatform,
  launchBrowserGenericUpiIntent,
  parseAndValidateUpiUri,
  toFriendlyCheckoutError,
} from '@/lib/payments/upi-intent';
import {
  PREFLIGHT_CONNECTING_MESSAGE,
  PREFLIGHT_UNAVAILABLE_MESSAGE,
  runBoundedCheckoutPreflight,
  type YoupiPreflightState,
} from '@/lib/payments/youpi-preflight-client';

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
  payeeVpa: string | null;
  checkoutUrl: string | null;
  externalProvider?: string | null;
  providerPaymentLinks?: Record<string, string> | null;
  utr: string | null;
  smsCrossVerification?: StudentUtrCrossCheckSummary | null;
  failureReason: string | null;
  expiresAt: string | null;
  reconciledAt: string | null;
}

function formatRupeesDisplay(amountStr: string): string {
  const num = Number(amountStr);
  if (!Number.isFinite(num)) return amountStr;
  return Number.isInteger(num) ? num.toLocaleString('en-IN') : num.toFixed(2);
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
  hostelName?: string | null;
  existingOrder?: StudentYoupiOrderSummary | null;
  hostelReady: boolean;
  gatewayEnabled: boolean;
  onPaymentStateChanged: () => Promise<void> | void;
  userAgentOverride?: string;
  onLaunchUpiUri?: (uri: string) => boolean | Promise<boolean>;
}

function getOrderIdentityKey(
  item:
    | Pick<ActiveCheckoutOrderState, 'paymentOrderId' | 'merchantOrderId' | 'paymentId'>
    | Pick<StudentYoupiOrderSummary, 'paymentOrderId' | 'merchantOrderId' | 'paymentId'>
    | null
    | undefined
): string | null {
  if (!item) return null;
  return item.paymentOrderId || item.merchantOrderId || item.paymentId || null;
}

function parseUpiUriPayeeInfo(upiUri: string | null | undefined): {
  payeeVpa: string | null;
  payeeName: string | null;
} {
  if (!upiUri || typeof upiUri !== 'string') {
    return { payeeVpa: null, payeeName: null };
  }
  try {
    const parsed = new URL(upiUri);
    const pa = parsed.searchParams.get('pa')?.trim() || null;
    const pn = parsed.searchParams.get('pn')?.trim() || null;
    return { payeeVpa: pa, payeeName: pn };
  } catch {
    return { payeeVpa: null, payeeName: null };
  }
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
    payeeVpa: null,
    checkoutUrl: null,
    utr: summary.utr,
    smsCrossVerification: summary.smsCrossVerification ?? null,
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
  const isPayableOpen = gwStatus === 'INITIATED' || gwStatus === 'PENDING';

  const incomingUpiUri =
    typeof json.upiUri === 'string' && json.upiUri.trim() ? json.upiUri.trim() : null;
  const resolvedUpiUri = isPayableOpen
    ? incomingUpiUri ?? prev?.upiUri ?? null
    : json.upiUri === null
    ? null
    : incomingUpiUri ?? null;

  const parsedUpi = parseUpiUriPayeeInfo(resolvedUpiUri);
  const incomingPayeeName =
    typeof json.payeeName === 'string' && json.payeeName.trim() ? json.payeeName.trim() : null;
  const incomingPayeeVpa =
    typeof json.payeeVpa === 'string' && json.payeeVpa.trim() ? json.payeeVpa.trim() : null;
  const incomingCheckoutUrl =
    typeof json.checkoutUrl === 'string' && json.checkoutUrl.trim() ? json.checkoutUrl.trim() : null;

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
    upiUri: resolvedUpiUri,
    upiTrRef: (json.upiTrRef as string | null) ?? prev?.upiTrRef ?? null,
    payeeName: incomingPayeeName ?? parsedUpi.payeeName ?? prev?.payeeName ?? null,
    payeeVpa: incomingPayeeVpa ?? parsedUpi.payeeVpa ?? prev?.payeeVpa ?? null,
    checkoutUrl: isPayableOpen ? incomingCheckoutUrl ?? prev?.checkoutUrl ?? null : null,
    externalProvider:
      typeof json.externalProvider === 'string'
        ? json.externalProvider
        : prev?.externalProvider ?? null,
    providerPaymentLinks: isPayableOpen
      ? json.providerPaymentLinks && typeof json.providerPaymentLinks === 'object'
        ? (json.providerPaymentLinks as Record<string, string>)
        : prev?.providerPaymentLinks ?? null
      : null,
    utr: (json.utr as string | null) ?? prev?.utr ?? null,
    smsCrossVerification:
      json.smsCrossVerification !== undefined
        ? ((json.smsCrossVerification as StudentUtrCrossCheckSummary | null) ?? null)
        : prev?.smsCrossVerification ?? null,
    failureReason: (json.failureReason as string | null) ?? prev?.failureReason ?? null,
    expiresAt: (json.expiresAt as string | null) ?? prev?.expiresAt ?? null,
    reconciledAt: (json.reconciledAt as string | null) ?? prev?.reconciledAt ?? null,
  };
}

export function StudentYoupiCheckoutDialog({
  open,
  onOpenChange,
  fee,
  hostelName,
  existingOrder,
  hostelReady,
  gatewayEnabled,
  onPaymentStateChanged,
  userAgentOverride,
  onLaunchUpiUri,
}: StudentYoupiCheckoutDialogProps) {
  const clientPlatform = React.useMemo(
    () => detectCheckoutClientPlatform(userAgentOverride),
    [userAgentOverride]
  );

  const [order, setOrder] = useState<ActiveCheckoutOrderState | null>(null);
  const [busyAction, setBusyAction] = useState<'create' | 'sync' | 'submitted' | 'retry' | 'cancel' | null>(null);
  const [networkWarning, setNetworkWarning] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [utrInput, setUtrInput] = useState<string>('');
  const [utrValidationError, setUtrValidationError] = useState<string | null>(null);
  const [qrExpanded, setQrExpanded] = useState<boolean>(true);
  const [upiLaunchState, setUpiLaunchState] = useState<
    'idle' | 'launching' | 'returned' | 'no_app_detected' | 'launch_error'
  >('idle');
  const [upiLaunchNote, setUpiLaunchNote] = useState<string | null>(null);
  const [verificationWindowState, setVerificationWindowState] = useState<
    'idle' | 'checking' | 'queued_for_owner'
  >('idle');
  const [preflightState, setPreflightState] = useState<'idle' | YoupiPreflightState>('idle');
  const [preflightMessage, setPreflightMessage] = useState<string>(PREFLIGHT_CONNECTING_MESSAGE);

  const createAttemptIdemRef = useRef<string>('');
  const feeRef = useRef(fee);
  feeRef.current = fee;
  const onPaymentStateChangedRef = useRef(onPaymentStateChanged);
  onPaymentStateChangedRef.current = onPaymentStateChanged;
  const latestOrderRef = useRef<ActiveCheckoutOrderState | null>(null);
  latestOrderRef.current = order;

  const syncInFlightRef = useRef(false);
  const actionInFlightRef = useRef(false);
  const launchInFlightRef = useRef(false);
  const leftDocumentDuringLaunchRef = useRef(false);
  const launchFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const utrCheckTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const pollAbortRef = useRef<AbortController | null>(null);
  const preflightAbortRef = useRef<AbortController | null>(null);
  const expirySyncKeyRef = useRef<string | null>(null);
  const prevSessionRef = useRef<{ open: boolean; feeId: string | null; orderKey: string | null }>({
    open: false,
    feeId: null,
    orderKey: null,
  });

  const clearUtrCheckTimers = useCallback(() => {
    for (const id of utrCheckTimersRef.current) {
      clearTimeout(id);
    }
    utrCheckTimersRef.current = [];
  }, []);

  const stopPreflight = useCallback(() => {
    if (preflightAbortRef.current) {
      preflightAbortRef.current.abort();
      preflightAbortRef.current = null;
    }
  }, []);

  const runCheckoutPreflight = useCallback(async () => {
    stopPreflight();
    const controller = new AbortController();
    preflightAbortRef.current = controller;
    setPreflightState('starting');
    setPreflightMessage(PREFLIGHT_CONNECTING_MESSAGE);

    try {
      await runBoundedCheckoutPreflight({
        probe: async (signal) => {
          const res = await fetch('/api/payments/youpi/preflight', {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
            ...(signal ? { signal } : {}),
          });
          if (!res.ok) {
            return {
              ready: false,
              state:
                res.status === 401 || res.status === 403 || res.status === 404
                  ? 'unavailable'
                  : 'starting',
              message:
                res.status === 401 || res.status === 403 || res.status === 404
                  ? PREFLIGHT_UNAVAILABLE_MESSAGE
                  : PREFLIGHT_CONNECTING_MESSAGE,
              retryAfterMs: 2500,
            };
          }
          const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          const state =
            json.state === 'ready' || json.state === 'unavailable' || json.state === 'starting'
              ? json.state
              : 'starting';
          return {
            ready: Boolean(json.ready === true && state === 'ready'),
            state,
            message:
              typeof json.message === 'string' && json.message.trim()
                ? json.message.trim()
                : state === 'ready'
                ? 'Payment service is ready.'
                : state === 'unavailable'
                ? PREFLIGHT_UNAVAILABLE_MESSAGE
                : PREFLIGHT_CONNECTING_MESSAGE,
            retryAfterMs:
              typeof json.retryAfterMs === 'number' && Number.isFinite(json.retryAfterMs)
                ? json.retryAfterMs
                : null,
          };
        },
        signal: controller.signal,
        onStateChange: (next) => {
          if (controller.signal.aborted || preflightAbortRef.current !== controller) return;
          setPreflightState(next.state);
          setPreflightMessage(next.message);
        },
      });
    } finally {
      if (preflightAbortRef.current === controller) {
        preflightAbortRef.current = null;
      }
    }
  }, [stopPreflight]);

  const setStableOrder = useCallback(
    (
      updater:
        | ActiveCheckoutOrderState
        | null
        | ((prev: ActiveCheckoutOrderState | null) => ActiveCheckoutOrderState | null)
    ) => {
      setOrder((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        latestOrderRef.current = next;
        return next;
      });
    },
    []
  );

  const syncOrderStatus = useCallback(
    async (orderKey: string, silent = false) => {
      const currentFee = feeRef.current;
      if (!currentFee || !orderKey) return;
      if (silent && (syncInFlightRef.current || actionInFlightRef.current)) return;

      syncInFlightRef.current = true;
      if (!silent) {
        setBusyAction('sync');
        setErrorBanner(null);
      }

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      if (controller) {
        if (silent && pollAbortRef.current) {
          pollAbortRef.current.abort();
        }
        pollAbortRef.current = controller;
      }
      const timeoutId = controller
        ? setTimeout(() => {
            controller.abort();
          }, 15_000)
        : null;

      try {
        const res = await fetch(
          `/api/payments/youpi/orders/${encodeURIComponent(orderKey)}/status?sync=true`,
          {
            credentials: 'same-origin',
            ...(controller ? { signal: controller.signal } : {}),
          }
        );
        const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok) {
          throw new Error(
            (typeof json.error === 'string' && json.error) ||
              'Status request timed out or could not complete.'
          );
        }

        const prevStatus = latestOrderRef.current?.gatewayStatus || null;
        let nextOrder: ActiveCheckoutOrderState | null = null;
        let ignoredStale = false;
        setStableOrder((prev) => {
          const prevGw = String(prev?.gatewayStatus || '').toUpperCase();
          const incGw = String(json.gatewayStatus || '').toUpperCase();
          const incPid = typeof json.paymentId === 'string' ? json.paymentId : null;
          // Never allow a delayed EXPIRED response for an older paymentId to overwrite a newer active/verifying/settled order
          if (
            prev &&
            prev.paymentId &&
            incPid &&
            prev.paymentId !== incPid &&
            incGw === 'EXPIRED' &&
            prevGw !== 'EXPIRED'
          ) {
            ignoredStale = true;
            nextOrder = prev;
            return prev;
          }
          nextOrder = mergeOrderResponse(prev, json, currentFee.id);
          return nextOrder;
        });
        if (ignoredStale) return;

        setNetworkWarning(null);
        const nextStatus = (nextOrder as ActiveCheckoutOrderState | null)?.gatewayStatus || null;
        const nextCrossStatus =
          (nextOrder as ActiveCheckoutOrderState | null)?.smsCrossVerification?.status || null;
        const settledNow = Boolean((nextOrder as ActiveCheckoutOrderState | null)?.isSettled);

        if (settledNow || nextStatus === 'RECONCILED' || nextCrossStatus === 'SMS_MATCHED') {
          clearUtrCheckTimers();
          setVerificationWindowState('idle');
        }

        if (settledNow || nextStatus === 'RECONCILED') {
          toast.success('Rent payment confirmed and reconciled!');
          await onPaymentStateChangedRef.current();
        } else if (
          !silent ||
          (prevStatus !== nextStatus &&
            ['OBSERVED_SUCCESS', 'MANUAL_REVIEW', 'EXPIRED', 'FAILED', 'CANCELLED', 'REFUNDED'].includes(
              nextStatus || ''
            ))
        ) {
          await onPaymentStateChangedRef.current();
        }
      } catch (err: unknown) {
        const isAbort = err instanceof Error && err.name === 'AbortError';
        const message = isAbort
          ? 'Status check timed out waiting for gateway response.'
          : toFriendlyCheckoutError(
              err instanceof Error ? err.message : null,
              'Unable to reach server for status check.'
            );
        // Keep existing QR intact and show calm Retry Status action without regenerating the order
        setNetworkWarning(
          `${message} Please do NOT pay again — wait a moment and click "Refresh Status" to verify your transaction safely.`
        );
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
        if (controller && pollAbortRef.current === controller) {
          pollAbortRef.current = null;
        }
        syncInFlightRef.current = false;
        if (!silent) setBusyAction(null);
      }
    },
    [setStableOrder, clearUtrCheckTimers]
  );

  const scheduleBoundedUtrVerificationChecks = useCallback(
    (targetOrderKey: string) => {
      clearUtrCheckTimers();
      setVerificationWindowState('checking');
      let cumulativeMs = 0;
      const totalSteps = INITIAL_UTR_VERIFICATION_DELAYS_MS.length;
      INITIAL_UTR_VERIFICATION_DELAYS_MS.forEach((delayMs, idx) => {
        cumulativeMs += delayMs;
        const timerId = setTimeout(() => {
          void syncOrderStatus(targetOrderKey, true).finally(() => {
            if (idx === totalSteps - 1) {
              setVerificationWindowState((prev) =>
                prev === 'checking' ? 'queued_for_owner' : prev
              );
            }
          });
        }, cumulativeMs);
        utrCheckTimersRef.current.push(timerId);
      });
    },
    [clearUtrCheckTimers, syncOrderStatus]
  );

  const feeId = fee?.id ?? null;
  const existingOrderKey = getOrderIdentityKey(existingOrder);

  // Sync or initialize state only when dialog opens, switches fee, or switches to a distinct external order
  useEffect(() => {
    if (!open || !feeId) {
      if (pollAbortRef.current) {
        pollAbortRef.current.abort();
        pollAbortRef.current = null;
      }
      if (launchFallbackTimerRef.current) {
        clearTimeout(launchFallbackTimerRef.current);
        launchFallbackTimerRef.current = null;
      }
      clearUtrCheckTimers();
      stopPreflight();
      syncInFlightRef.current = false;
      actionInFlightRef.current = false;
      launchInFlightRef.current = false;
      leftDocumentDuringLaunchRef.current = false;
      expirySyncKeyRef.current = null;
      prevSessionRef.current = { open: false, feeId: null, orderKey: null };
      setStableOrder(null);
      setBusyAction(null);
      setNetworkWarning(null);
      setErrorBanner(null);
      setUtrInput('');
      setUtrValidationError(null);
      setVerificationWindowState('idle');
      setUpiLaunchState('idle');
      setUpiLaunchNote(null);
      setQrExpanded(true);
      setPreflightState('idle');
      setPreflightMessage(PREFLIGHT_CONNECTING_MESSAGE);
      return;
    }

    const prevSession = prevSessionRef.current;
    const isFreshOpenOrFeeSwitch = !prevSession.open || prevSession.feeId !== feeId;

    if (isFreshOpenOrFeeSwitch) {
      clearUtrCheckTimers();
      prevSessionRef.current = { open: true, feeId, orderKey: existingOrderKey };
      expirySyncKeyRef.current = null;
      createAttemptIdemRef.current = `sk_web_${feeId.slice(0, 8)}_${Date.now()}`;
      setUtrInput('');
      setUtrValidationError(null);
      setVerificationWindowState('idle');
      setUpiLaunchState('idle');
      setUpiLaunchNote(null);
      setQrExpanded(true);
      if (existingOrder) {
        const initial = fromSummary(existingOrder);
        setStableOrder(initial);
        if (
          existingOrderKey &&
          existingOrder.gatewayStatus !== 'RECONCILED' &&
          existingOrder.gatewayStatus !== 'REFUNDED'
        ) {
          void syncOrderStatus(existingOrderKey, true);
        }
      } else {
        setStableOrder(null);
      }
      return;
    }

    // Same dialog session & feeId stayed open across parent re-renders: never wipe active QR
    const currentOrder = latestOrderRef.current;
    const currentOrderKey = getOrderIdentityKey(currentOrder);

    if (existingOrder && existingOrderKey && existingOrderKey !== currentOrderKey) {
      prevSessionRef.current = { open: true, feeId, orderKey: existingOrderKey };
      expirySyncKeyRef.current = null;
      setStableOrder(fromSummary(existingOrder));
      if (
        existingOrder.gatewayStatus !== 'RECONCILED' &&
        existingOrder.gatewayStatus !== 'REFUNDED'
      ) {
        void syncOrderStatus(existingOrderKey, true);
      }
      return;
    }

    if (existingOrder && currentOrder && existingOrderKey === currentOrderKey) {
      prevSessionRef.current.orderKey = existingOrderKey;
      if (
        existingOrder.gatewayStatus !== currentOrder.gatewayStatus ||
        existingOrder.utr !== currentOrder.utr ||
        existingOrder.isSettled !== currentOrder.isSettled ||
        existingOrder.smsCrossVerification?.status !== currentOrder.smsCrossVerification?.status ||
        existingOrder.smsCrossVerification?.studentSubmittedUtr !==
          currentOrder.smsCrossVerification?.studentSubmittedUtr
      ) {
        setStableOrder((prev) =>
          prev
            ? mergeOrderResponse(
                prev,
                {
                  paymentId: existingOrder.paymentId,
                  feeId: existingOrder.feeId,
                  paymentOrderId: existingOrder.paymentOrderId,
                  merchantOrderId: existingOrder.merchantOrderId,
                  attemptId: existingOrder.attemptId,
                  attemptNumber: existingOrder.attemptNumber,
                  status: existingOrder.localStatus,
                  gatewayStatus: existingOrder.gatewayStatus,
                  settlementState: existingOrder.settlementState,
                  reservationHeld: existingOrder.reservationHeld,
                  isUncertain: existingOrder.isUncertain,
                  awaitingReconciliation: existingOrder.awaitingReconciliation,
                  canRetry: existingOrder.canRetry,
                  canCancel: existingOrder.canCancel,
                  settled: existingOrder.isSettled,
                  amount: existingOrder.amount,
                  amountPaise: existingOrder.amountPaise,
                  upiTrRef: existingOrder.upiTrRef,
                  utr: existingOrder.utr,
                  smsCrossVerification: existingOrder.smsCrossVerification ?? null,
                  failureReason: existingOrder.failureReason,
                  expiresAt: existingOrder.expiresAt,
                  reconciledAt: existingOrder.reconciledAt,
                },
                feeId
              )
            : prev
        );
      }
    }
  }, [open, feeId, existingOrder, existingOrderKey, setStableOrder, syncOrderStatus, clearUtrCheckTimers, stopPreflight]);

  const preflightCandidate = order ?? existingOrder ?? null;
  const preflightCandidateStatus = preflightCandidate?.gatewayStatus ?? null;
  const preflightCandidateUncertain = Boolean(
    preflightCandidate &&
      (preflightCandidate.isUncertain ||
        preflightCandidate.reservationHeld ||
        ['PROCESSING', 'PENDING_VERIFICATION', 'OBSERVED_SUCCESS', 'MANUAL_REVIEW'].includes(
          preflightCandidateStatus || ''
        ))
  );
  const preflightCandidatePostExpiryHold = Boolean(
    preflightCandidateStatus === 'EXPIRED' &&
      preflightCandidate?.smsCrossVerification &&
      preflightCandidate.smsCrossVerification.status !== 'NOT_SUBMITTED'
  );
  const needsCreatePreflight = Boolean(
    open &&
      feeId &&
      gatewayEnabled &&
      hostelReady &&
      (!preflightCandidate ||
        preflightCandidateStatus === 'EXPIRED' ||
        preflightCandidateStatus === 'FAILED' ||
        preflightCandidateStatus === 'CANCELLED') &&
      !preflightCandidateUncertain &&
      !preflightCandidatePostExpiryHold
  );

  // Bounded read-only GET preflight before exposing Continue to Payment / Start Fresh Payment Order.
  // Opening, polling, retrying preflight, closing, and unmounting NEVER create an order.
  useEffect(() => {
    if (!needsCreatePreflight) {
      stopPreflight();
      return;
    }
    void runCheckoutPreflight();
    return () => {
      stopPreflight();
    };
  }, [needsCreatePreflight, feeId, runCheckoutPreflight, stopPreflight]);

  const activeOrderKey = getOrderIdentityKey(order);
  const activeGatewayStatus = order?.gatewayStatus ?? null;
  const isPollableStatus = Boolean(
    activeGatewayStatus &&
      ([
        'INITIATED',
        'PENDING',
        'PROCESSING',
        'PENDING_VERIFICATION',
        'OBSERVED_SUCCESS',
      ].includes(activeGatewayStatus) ||
        (activeGatewayStatus === 'EXPIRED' &&
          order?.smsCrossVerification?.status === 'WAITING_FOR_SMS'))
  );

  // Bounded live countdown for open PENDING orders (single confirmation check when timer hits 0)
  useEffect(() => {
    if (!open || !order?.expiresAt || activeGatewayStatus !== 'PENDING') {
      setSecondsLeft(null);
      return;
    }
    const expiresMs = Date.parse(order.expiresAt);
    const updateTick = () => {
      const diff = Math.max(0, Math.floor((expiresMs - Date.now()) / 1000));
      setSecondsLeft(Number.isFinite(diff) ? diff : null);
      if (diff === 0 && activeOrderKey && expirySyncKeyRef.current !== activeOrderKey) {
        expirySyncKeyRef.current = activeOrderKey;
        void syncOrderStatus(activeOrderKey, true);
      }
    };
    updateTick();
    const timer = setInterval(updateTick, 1000);
    return () => clearInterval(timer);
  }, [open, order?.expiresAt, activeGatewayStatus, activeOrderKey, syncOrderStatus]);

  // Independent polling interval keyed only on primitives so status updates never reset QR or interval
  useEffect(() => {
    if (!open || !feeId || !activeOrderKey || !isPollableStatus) return;

    const timer = setInterval(() => {
      void syncOrderStatus(activeOrderKey, true);
    }, 5000);
    return () => clearInterval(timer);
  }, [open, feeId, activeOrderKey, isPollableStatus, syncOrderStatus]);

  // Refresh the existing active YouPI order when student returns from PhonePe / GPay / Paytm / BHIM
  useEffect(() => {
    if (!open || upiLaunchState !== 'launching' || !activeOrderKey) return;

    const handleReturned = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        leftDocumentDuringLaunchRef.current = true;
        return;
      }
      if (!leftDocumentDuringLaunchRef.current) return;
      if (launchFallbackTimerRef.current) {
        clearTimeout(launchFallbackTimerRef.current);
        launchFallbackTimerRef.current = null;
      }
      setUpiLaunchState('returned');
      setUpiLaunchNote(
        'Returned from UPI app — order status refreshed. Rent stays pending until verified bank confirmation.'
      );
      void syncOrderStatus(activeOrderKey, true);
    };

    const handleBlur = () => {
      leftDocumentDuringLaunchRef.current = true;
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleReturned);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('blur', handleBlur);
      window.addEventListener('focus', handleReturned);
    }
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleReturned);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('blur', handleBlur);
        window.removeEventListener('focus', handleReturned);
      }
    };
  }, [open, upiLaunchState, activeOrderKey, syncOrderStatus]);

  const validatedUpi = React.useMemo(() => {
    if (!order?.upiUri) return null;
    return parseAndValidateUpiUri(order.upiUri, {
      amount: order.amount,
      expectedVpa: order.payeeVpa,
      expectedTrRef: order.upiTrRef,
    });
  }, [order?.upiUri, order?.amount, order?.payeeVpa, order?.upiTrRef]);

  if (!fee) return null;

  const handleStartPaymentOrder = async () => {
    if (fee.is_deposit || fee.balance_due <= 0) {
      toast.error('Only positive outstanding rent ledger balances can be paid online.');
      return;
    }
    if (preflightState !== 'ready') {
      return;
    }
    if (actionInFlightRef.current) return;
    const current = latestOrderRef.current;
    if (
      current &&
      ['INITIATED', 'PENDING', 'PROCESSING', 'PENDING_VERIFICATION', 'OBSERVED_SUCCESS'].includes(
        current.gatewayStatus || ''
      )
    ) {
      return;
    }

    actionInFlightRef.current = true;
    setBusyAction('create');
    setErrorBanner(null);
    setNetworkWarning(null);
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const returnUrl = origin ? `${origin}/student/bills?youpiFeeId=${encodeURIComponent(fee.id)}` : undefined;
      const shouldForceFreshKey = Boolean(
        current && ['EXPIRED', 'FAILED', 'CANCELLED'].includes(current.gatewayStatus || '')
      );
      if (shouldForceFreshKey || !createAttemptIdemRef.current) {
        const randSuffix = Math.random().toString(36).slice(2, 8);
        createAttemptIdemRef.current = `sk_web_${fee.id.slice(0, 8)}_${Date.now()}_${randSuffix}`;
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
          payeeVpa: null,
          checkoutUrl: null,
          utr: null,
          failureReason: null,
          expiresAt: null,
          reconciledAt: null,
        };
        setStableOrder(heldFallback);
        setNetworkWarning(
          `${(typeof json.error === 'string' && json.error) || 'Gateway confirmation timed out.'} Do NOT pay again — use Refresh Status below.`
        );
        if (holdKey) {
          await syncOrderStatus(holdKey, true);
        }
        await onPaymentStateChangedRef.current();
        return;
      }

      if (!res.ok) {
        throw new Error(
          toFriendlyCheckoutError(
            typeof json.error === 'string' ? json.error : null,
            'Failed to initiate online UPI payment.'
          )
        );
      }

      const next = mergeOrderResponse(null, json, fee.id);
      prevSessionRef.current.orderKey = getOrderIdentityKey(next);
      expirySyncKeyRef.current = null;
      clearUtrCheckTimers();
      setVerificationWindowState('idle');
      setUpiLaunchState('idle');
      setUpiLaunchNote(null);
      setQrExpanded(true);
      setStableOrder(next);
      toast.success('Checkout ready. Choose a UPI app or scan the QR code.');
      void onPaymentStateChangedRef.current();
    } catch (err: unknown) {
      const message = toFriendlyCheckoutError(
        err instanceof Error ? err.message : null,
        'Unable to start payment right now.'
      );
      setErrorBanner(message);
      toast.error(message);
    } finally {
      actionInFlightRef.current = false;
      setBusyAction(null);
    }
  };

  const handleCustomerSubmitted = async () => {
    if (!order || actionInFlightRef.current) return;
    if (order.smsCrossVerification?.studentSubmittedUtr) {
      toast.info('Your reference number has already been submitted for this payment.');
      return;
    }
    const key = getOrderIdentityKey(order);
    if (!key) return;

    const check = validateStudentUtrInput(utrInput);
    if (!check.valid) {
      setUtrValidationError(check.error);
      return;
    }
    const normalizedUtr = check.normalized;
    setUtrValidationError(null);

    actionInFlightRef.current = true;
    setBusyAction('submitted');
    setErrorBanner(null);
    try {
      const res = await fetch(
        `/api/payments/youpi/orders/${encodeURIComponent(key)}/customer-submitted`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Client-Channel': 'WEB' },
          credentials: 'same-origin',
          body: JSON.stringify({
            clientChannel: 'WEB',
            utr: normalizedUtr,
            requireUtr: true,
          }),
        }
      );
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.status === 400 || res.status === 409) {
        const msg = toFriendlyCheckoutError(
          typeof json.error === 'string' ? json.error : null,
          'Unable to accept this reference for verification.'
        );
        setUtrValidationError(msg);
        toast.error(msg);
        return;
      }
      if (!res.ok && res.status !== 202) {
        throw new Error(
          toFriendlyCheckoutError(
            typeof json.error === 'string' ? json.error : null,
            'Unable to save your reference right now.'
          )
        );
      }

      setUtrInput('');
      const fallbackCrossCheck: StudentUtrCrossCheckSummary =
        (json.smsCrossVerification as StudentUtrCrossCheckSummary | null | undefined) ?? {
          status: 'WAITING_FOR_SMS',
          studentSubmittedUtr: normalizedUtr,
          submittedAt: new Date().toISOString(),
          matchedSource: null,
          maskedTransactionRef: null,
          detectionTime: null,
          provisionalOnly: true,
          message:
            'Your transaction reference has been recorded. Checking incoming bank credit evidence.',
        };

      const isPostExpiryResponse = json.gatewayStatus === 'EXPIRED';
      setStableOrder((prev) =>
        mergeOrderResponse(
          prev,
          {
            ...json,
            smsCrossVerification: fallbackCrossCheck,
            upiUri: null,
            canRetry: false,
            canCancel: false,
            awaitingReconciliation: true,
            isUncertain: isPostExpiryResponse ? false : true,
            reservationHeld: isPostExpiryResponse ? false : true,
          },
          fee.id
        )
      );
      if (fallbackCrossCheck.status === 'SMS_MATCHED') {
        clearUtrCheckTimers();
        setVerificationWindowState('idle');
        toast.success('Bank SMS matched with your reference! Final confirmation is pending.');
      } else {
        toast.success('Reference saved. Checking bank credit evidence for up to 15 seconds.');
        scheduleBoundedUtrVerificationChecks(key);
      }
      await onPaymentStateChangedRef.current();
    } catch (err: unknown) {
      const message = toFriendlyCheckoutError(
        err instanceof Error ? err.message : null,
        'Unable to save your reference right now.'
      );
      setNetworkWarning(
        `${message} If money left your bank account, do NOT pay again — use Refresh Status below.`
      );
    } finally {
      actionInFlightRef.current = false;
      setBusyAction(null);
    }
  };

  const handleRetryOrder = async () => {
    if (!order || actionInFlightRef.current) return;
    const key = getOrderIdentityKey(order);
    if (!key) return;
    actionInFlightRef.current = true;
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
        throw new Error(
          toFriendlyCheckoutError(
            typeof json.error === 'string' ? json.error : null,
            'Retry not permitted right now.'
          )
        );
      }

      expirySyncKeyRef.current = null;
      clearUtrCheckTimers();
      setVerificationWindowState('idle');
      setUpiLaunchState('idle');
      setUpiLaunchNote(null);
      setQrExpanded(true);
      setStableOrder((prev) => mergeOrderResponse(prev, json, fee.id));
      toast.success('Fresh payment session ready.');
      void onPaymentStateChangedRef.current();
    } catch (err: unknown) {
      const message = toFriendlyCheckoutError(
        err instanceof Error ? err.message : null,
        'Unable to retry payment right now.'
      );
      setErrorBanner(message);
      toast.error(message);
    } finally {
      actionInFlightRef.current = false;
      setBusyAction(null);
    }
  };

  const handleCancelOrder = async () => {
    if (!order || actionInFlightRef.current) return;
    const key = getOrderIdentityKey(order);
    if (!key) return;
    actionInFlightRef.current = true;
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
        throw new Error(
          toFriendlyCheckoutError(
            typeof json.error === 'string' ? json.error : null,
            'Unable to cancel session.'
          )
        );
      }
      clearUtrCheckTimers();
      setVerificationWindowState('idle');
      setStableOrder((prev) => mergeOrderResponse(prev, { ...json, upiUri: null }, fee.id));
      toast.success('Open payment session cancelled. Your rent remains due.');
      await onPaymentStateChangedRef.current();
    } catch (err: unknown) {
      const message = toFriendlyCheckoutError(
        err instanceof Error ? err.message : null,
        'Unable to cancel session right now.'
      );
      setErrorBanner(message);
      toast.error(message);
    } finally {
      actionInFlightRef.current = false;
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
  const postExpiryCross = gwStatus === 'EXPIRED' ? order?.smsCrossVerification ?? null : null;
  const hasPostExpiryCrossCheckHold = Boolean(
    postExpiryCross && postExpiryCross.status !== 'NOT_SUBMITTED'
  );
  const canStartFresh = Boolean(
    gatewayEnabled &&
      hostelReady &&
      (!order || gwStatus === 'EXPIRED' || gwStatus === 'FAILED' || gwStatus === 'CANCELLED') &&
      !isUncertainHold &&
      !hasPostExpiryCrossCheckHold
  );

  const progressPresentation = deriveCheckoutProgressPresentation({
    gatewayStatus: gwStatus,
    settlementState: order?.settlementState,
    isSettled: Boolean(order?.isSettled),
    smsCrossVerification: order?.smsCrossVerification ?? null,
    utr: order?.utr ?? null,
  });

  const handlePayWithAnyUpiApp = async () => {
    if (!order || !activeOrderKey || launchInFlightRef.current) return;
    if (!validatedUpi || !validatedUpi.valid) {
      const errMsg =
        validatedUpi && !validatedUpi.valid
          ? validatedUpi.error
          : 'UPI payment details are still loading for this order.';
      setErrorBanner(errMsg);
      toast.error(errMsg);
      return;
    }

    launchInFlightRef.current = true;
    leftDocumentDuringLaunchRef.current = false;
    if (launchFallbackTimerRef.current) {
      clearTimeout(launchFallbackTimerRef.current);
      launchFallbackTimerRef.current = null;
    }

    setErrorBanner(null);
    setUpiLaunchState('launching');
    setUpiLaunchNote(
      'Opening your device selector for compatible UPI apps. Complete or cancel payment, then return to StayKosh.'
    );

    try {
      let launched = false;
      if (onLaunchUpiUri) {
        launched = await onLaunchUpiUri(validatedUpi.uri);
      } else {
        const res = launchBrowserGenericUpiIntent(validatedUpi.uri);
        launched = res.launched;
        if (!launched) {
          setUpiLaunchState('launch_error');
          setUpiLaunchNote(NO_COMPATIBLE_UPI_APP_MESSAGE);
          setQrExpanded(true);
          return;
        }
      }

      if (!launched) {
        setUpiLaunchState('no_app_detected');
        setUpiLaunchNote(NO_COMPATIBLE_UPI_APP_MESSAGE);
        setQrExpanded(true);
        return;
      }

      // If browser stays visible after ~2.2s and never blurred/backgrounded, likely no active UPI handler exists
      launchFallbackTimerRef.current = setTimeout(() => {
        if (
          typeof document !== 'undefined' &&
          document.visibilityState === 'visible' &&
          !leftDocumentDuringLaunchRef.current
        ) {
          setUpiLaunchState((prev) => (prev === 'launching' ? 'no_app_detected' : prev));
          setUpiLaunchNote(NO_COMPATIBLE_UPI_APP_MESSAGE);
          setQrExpanded(true);
        }
      }, 2200);
    } finally {
      setTimeout(() => {
        launchInFlightRef.current = false;
      }, 600);
    }
  };

  const displayHostelName = hostelName || order?.payeeName || 'StayKosh Hostel Rent';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[560px] max-h-[90vh] overflow-y-auto bg-white dark:bg-[#0e222e] rounded-2xl p-5 sm:p-6 border border-slate-200 dark:border-[#1a3d52] shadow-xl">
        <DialogHeader>
          <div className="flex items-center justify-between gap-2 flex-wrap pr-6">
            <DialogTitle className="text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <div className="h-8 w-8 rounded-lg bg-teal-600/10 text-teal-700 dark:text-teal-300 flex items-center justify-center">
                <ShieldCheck className="h-4 w-4" />
              </div>
              Online UPI Checkout
            </DialogTitle>
            {order && (
              <span
                data-testid="youpi-canonical-progress-label"
                className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${
                  progressPresentation.tone === 'success'
                    ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
                    : progressPresentation.tone === 'danger'
                    ? 'bg-rose-100 text-rose-800 border-rose-200'
                    : progressPresentation.tone === 'verifying'
                    ? 'bg-sky-100 text-sky-800 border-sky-200'
                    : progressPresentation.tone === 'pending'
                    ? 'bg-amber-100 text-amber-800 border-amber-200'
                    : 'bg-slate-100 text-slate-700 border-slate-200'
                }`}
              >
                {progressPresentation.label}
              </span>
            )}
          </div>
          <DialogDescription className="text-xs text-slate-500 dark:text-slate-400">
            Rent amount locked from your hostel ledger. Rent updates to Paid only after bank confirmation.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 pt-1 text-xs">
          {/* Authoritative Rent Breakdown */}
          <div
            data-testid="youpi-checkout-summary-card"
            className="p-4 rounded-xl bg-gradient-to-br from-slate-50 to-teal-50/40 dark:from-white/[0.03] dark:to-teal-950/20 border border-slate-200 dark:border-white/10 space-y-2.5"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                  <Building2 size={12} className="text-teal-600 shrink-0" />
                  <span className="truncate capitalize" data-testid="youpi-checkout-hostel-name">
                    {displayHostelName}
                  </span>
                </div>
                <div className="font-bold text-slate-900 dark:text-slate-100 truncate">
                  {fee.month_year || 'Hostel Rent Bill'}
                </div>
                {fee.due_date && (
                  <div className="text-[10px] text-slate-500">
                    Due {new Date(fee.due_date).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}
                  </div>
                )}
              </div>
              <div className="text-right shrink-0">
                <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
                  Amount Payable
                </div>
                <div className="text-xl font-black text-teal-700 dark:text-teal-400 tabular-nums">
                  ₹{order ? (Number.isFinite(Number(order.amount)) ? Number(order.amount).toFixed(2) : order.amount) : Number(fee.balance_due).toFixed(2)}
                </div>
              </div>
            </div>

            {order?.merchantOrderId && !isUncertainHold && (
              <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-200/80 dark:border-white/10 text-[11px]">
                <span className="text-slate-500">Payment Order Reference</span>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(order.merchantOrderId || '');
                    toast.success('Order reference copied');
                  }}
                  className="inline-flex items-center gap-1 font-mono font-semibold text-slate-700 dark:text-slate-200 hover:text-teal-700"
                >
                  <span>{order.merchantOrderId}</span>
                  <Copy size={11} />
                </button>
              </div>
            )}

            <div className="flex items-center justify-between text-[11px] text-slate-500 pt-1.5 border-t border-slate-200/80 dark:border-white/10">
              <span className="flex items-center gap-1">
                <Zap size={12} className="text-amber-500" />
                Separate Electricity Ledger
              </span>
              <span>₹{Number(fee.electricity_amount || 0).toFixed(2)} (Excluded)</span>
            </div>
          </div>

          {networkWarning && (
            <div
              data-testid="youpi-network-warning"
              className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
            >
              <div className="flex items-start gap-2">
                <AlertCircle size={16} className="shrink-0 mt-0.5 text-amber-600" />
                <div>
                  <p className="font-bold">Verification Recovery Notice</p>
                  <p className="mt-0.5">{networkWarning}</p>
                </div>
              </div>
              {activeOrderKey && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={() => void syncOrderStatus(activeOrderKey, false)}
                  className="shrink-0 bg-white border-amber-300 text-amber-900 hover:bg-amber-100 font-semibold text-xs"
                >
                  <RefreshCw size={12} className={`mr-1.5 ${busyAction === 'sync' ? 'animate-spin' : ''}`} />
                  Retry Status Check
                </Button>
              )}
            </div>
          )}

          {errorBanner && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 flex items-start gap-2">
              <XCircle size={15} className="shrink-0 mt-0.5 text-rose-600" />
              <span>{errorBanner}</span>
            </div>
          )}

          {/* State 1: No active order yet -> Show online payment methods immediately alongside preflight status */}
          {!order && (
            <div className="space-y-4">
              {!gatewayEnabled || !hostelReady ? (
                <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-amber-800">
                  Online UPI gateway payment is currently unavailable for this hostel. Please use offline payment proof submission or contact your hostel owner.
                </div>
              ) : (
                <>
                  <div className="space-y-2.5" data-testid="youpi-dual-payment-methods-preview">
                    {clientPlatform.isMobileBrowser && (
                      <div
                        data-testid="youpi-mobile-intent-card-preview"
                        className="p-3.5 rounded-xl bg-white dark:bg-[#0e222e] border border-slate-200 dark:border-[#1a3d52] flex items-start gap-3"
                      >
                        <div className="h-8 w-8 rounded-lg bg-teal-50 dark:bg-teal-900/40 text-teal-700 dark:text-teal-300 flex items-center justify-center shrink-0">
                          <Smartphone size={16} />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="text-[10px] font-bold uppercase tracking-wider text-teal-700 dark:text-teal-300">
                            Option A
                          </div>
                          <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                            Pay Using Any UPI App
                          </div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            Opens your phone&apos;s selector for any compatible UPI app after you continue.
                          </p>
                        </div>
                      </div>
                    )}
                    <div
                      data-testid="youpi-qr-card-preview"
                      className="p-3.5 rounded-xl bg-white dark:bg-[#0e222e] border border-slate-200 dark:border-[#1a3d52] flex items-start gap-3"
                    >
                      <div className="h-8 w-8 rounded-lg bg-teal-50 dark:bg-teal-900/40 text-teal-700 dark:text-teal-300 flex items-center justify-center shrink-0">
                        <QrCode size={16} />
                      </div>
                      <div className="min-w-0 flex-1">
                        {clientPlatform.isMobileBrowser && (
                          <div className="text-[10px] font-bold uppercase tracking-wider text-teal-700 dark:text-teal-300">
                            Option B
                          </div>
                        )}
                        <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                          Pay Using QR Code
                        </div>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          Scan with any compatible UPI app once your payment session is ready.
                        </p>
                      </div>
                    </div>
                  </div>

                  {preflightState === 'idle' || preflightState === 'starting' ? (
                    <div
                      data-testid="youpi-preflight-connecting"
                      className="p-3 rounded-xl border border-teal-200 bg-teal-50/50 text-teal-900 flex items-center gap-2.5"
                    >
                      <Loader2 size={15} className="animate-spin text-teal-600 shrink-0" />
                      <span className="font-medium">
                        {preflightMessage || PREFLIGHT_CONNECTING_MESSAGE}
                      </span>
                    </div>
                  ) : preflightState === 'unavailable' ? (
                    <div
                      data-testid="youpi-preflight-unavailable"
                      className="p-3.5 rounded-xl border border-amber-200 bg-amber-50 text-amber-900 space-y-2.5"
                    >
                      <div className="flex items-start gap-2">
                        <AlertCircle size={15} className="shrink-0 mt-0.5 text-amber-600" />
                        <span>{preflightMessage || PREFLIGHT_UNAVAILABLE_MESSAGE}</span>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => void runCheckoutPreflight()}
                        data-testid="youpi-preflight-retry-btn"
                        className="w-full bg-white border-amber-300 text-amber-900 hover:bg-amber-100 font-semibold"
                      >
                        <RefreshCw size={13} className="mr-1.5" />
                        Retry Connection
                      </Button>
                    </div>
                  ) : null}

                  <div className="p-4 rounded-xl border border-teal-200 bg-teal-50/50 space-y-2">
                    <p className="font-semibold text-teal-900">Ready to pay ₹{Number(fee.balance_due).toFixed(2)}</p>
                    <p className="text-teal-800/90">
                      Continue to create your verified StayKosh payment order—no order is created until you click.
                    </p>
                    <Button
                      type="button"
                      onClick={handleStartPaymentOrder}
                      disabled={preflightState !== 'ready' || busyAction !== null}
                      className="w-full bg-teal-600 hover:bg-teal-700 text-white font-bold h-10 disabled:opacity-60"
                    >
                      {busyAction === 'create' ? (
                        <>
                          <Loader2 size={14} className="mr-2 animate-spin" /> Creating Payment Session...
                        </>
                      ) : preflightState === 'ready' ? (
                        'Continue to Payment'
                      ) : preflightState === 'unavailable' ? (
                        'Continue to Payment (Unavailable)'
                      ) : (
                        'Checking payment service...'
                      )}
                    </Button>
                  </div>
                </>
              )}
            </div>
          )}

          {/* State 2: RECONCILED (Final authoritative settlement) */}
          {order && gwStatus === 'RECONCILED' && (
            <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 space-y-2">
              <div className="flex items-center gap-2 font-bold text-sm">
                <CheckCircle2 size={18} className="text-emerald-600" />
                Payment Successful — Rent Payment Confirmed &amp; Reconciled
              </div>
              <p>
                Your ₹{formatRupeesDisplay(order.amount)} rent payment is authoritatively settled.
              </p>
              <div className="font-mono text-[11px] bg-white/80 rounded-lg p-2.5 border border-emerald-200 space-y-1">
                {order.merchantOrderId && <div>Reference: {order.merchantOrderId}</div>}
                {order.utr && <div>Bank UTR/RRN: <strong>{order.utr}</strong></div>}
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
          {order && gwStatus !== 'RECONCILED' && isUncertainHold && (() => {
            const smsCross = order.smsCrossVerification ?? null;
            const isSmsMatched = smsCross?.status === 'SMS_MATCHED';
            const isUtrMismatch = smsCross?.status === 'UTR_MISMATCH';
            const isMissingSmsUtr = smsCross?.status === 'SMS_MISSING_UTR';
            const isWaitingForSms = smsCross?.status === 'WAITING_FOR_SMS';
            const needsStudentUtr = !smsCross?.studentSubmittedUtr;

            return (
              <div
                data-testid={isSmsMatched ? 'youpi-sms-matched-banner' : undefined}
                className={`p-4 rounded-xl border space-y-3 ${
                  isSmsMatched
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                    : gwStatus === 'MANUAL_REVIEW' || isUtrMismatch
                    ? 'bg-rose-50 border-rose-200 text-rose-900'
                    : gwStatus === 'OBSERVED_SUCCESS'
                    ? 'bg-sky-50 border-sky-200 text-sky-900'
                    : 'bg-amber-50 border-amber-200 text-amber-900'
                }`}
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 font-bold text-sm">
                    {isSmsMatched ? (
                      <CheckCircle2 size={18} className="text-emerald-600 shrink-0" />
                    ) : gwStatus === 'MANUAL_REVIEW' || isUtrMismatch ? (
                      <ShieldAlert size={18} className="text-rose-600 shrink-0" />
                    ) : (
                      <Clock size={18} className="text-amber-600 shrink-0" />
                    )}
                    <span>
                      {isSmsMatched
                        ? 'Bank SMS Matched'
                        : isUtrMismatch
                        ? 'Transaction Reference Mismatch — Verification Hold'
                        : gwStatus === 'OBSERVED_SUCCESS'
                        ? 'Payment Signal Observed — Final Bank Confirmation Pending'
                        : gwStatus === 'MANUAL_REVIEW'
                        ? 'Payment Under Manual Verification Review'
                        : 'Payment Confirmation In Progress'}
                    </span>
                  </div>
                  <span
                    data-testid="youpi-checkout-status-badge"
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide border ${
                      isSmsMatched
                        ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                        : 'bg-white/80 border-current/20'
                    }`}
                  >
                    {isSmsMatched
                      ? 'SMS matched'
                      : gwStatus === 'MANUAL_REVIEW' || isUtrMismatch
                      ? 'Manual Verification'
                      : 'Verifying payment...'}
                  </span>
                </div>

                {isSmsMatched ? (
                  <>
                    <p className="font-medium text-emerald-900">
                      Your payment notification has been matched with your submitted transaction reference. Final payment confirmation is pending.
                    </p>
                    <div className="font-mono text-[11px] bg-white rounded-lg p-3 border border-emerald-200 space-y-1.5 text-slate-800">
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-500">Amount:</span>
                        <strong>₹{formatRupeesDisplay(order.amount)}</strong>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-500">Student-submitted UTR:</span>
                        <strong>{smsCross.studentSubmittedUtr}</strong>
                      </div>
                      {smsCross.maskedTransactionRef && (
                        <div className="flex justify-between gap-2">
                          <span className="text-slate-500">Transaction reference:</span>
                          <strong>{smsCross.maskedTransactionRef}</strong>
                        </div>
                      )}
                      {smsCross.detectionTime && (
                        <div className="flex justify-between gap-2">
                          <span className="text-slate-500">Detection time:</span>
                          <strong>{new Date(smsCross.detectionTime).toLocaleString()}</strong>
                        </div>
                      )}
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-500">Status:</span>
                        <strong className="text-emerald-700">SMS matched</strong>
                      </div>
                    </div>
                    <p className="text-[11px] text-emerald-800/90">
                      This is a provisional match. Your rent bill remains pending until final authoritative bank settlement completes.
                    </p>
                  </>
                ) : (
                  <>
                    <p className="font-semibold">
                      Do NOT pay again or retry. Your payment session reservation is safely held while StayKosh completes bank verification.
                    </p>

                    {isMissingSmsUtr && smsCross && (
                      <div className="p-2.5 rounded-lg bg-white/80 border border-amber-300 text-amber-900 space-y-1">
                        <div className="font-bold">Bank SMS did not contain a UTR reference</div>
                        <p>{smsCross.message}</p>
                      </div>
                    )}

                    {isUtrMismatch && smsCross && (
                      <div className="p-2.5 rounded-lg bg-white/80 border border-rose-300 text-rose-900 space-y-1">
                        <div className="font-bold">UTR Mismatch Detected</div>
                        <p>{smsCross.message}</p>
                      </div>
                    )}

                    {isWaitingForSms && smsCross && (
                      <div
                        data-testid="youpi-waiting-for-sms"
                        className="p-2.5 rounded-lg bg-white/90 border border-amber-300 text-amber-900 space-y-1"
                      >
                        <div className="font-bold flex items-center gap-1.5">
                          {verificationWindowState === 'checking' ? (
                            <Loader2 size={12} className="animate-spin text-amber-700" />
                          ) : (
                            <Clock size={12} className="text-amber-700" />
                          )}
                          {verificationWindowState === 'checking'
                            ? 'Checking bank credit evidence (up to 15 seconds)...'
                            : 'Pending owner verification'}
                        </div>
                        <div className="font-mono text-[11px]">
                          Submitted UTR/RRN: <strong>{smsCross.studentSubmittedUtr}</strong>
                        </div>
                        <p className="text-[11px] text-amber-800">
                          {verificationWindowState === 'queued_for_owner'
                            ? 'Automatic bank credit evidence is not available yet. Your reference is saved in the owner verification queue — you do not need to pay again.'
                            : 'Your reference is recorded and locked against duplicate submissions.'}
                        </p>
                      </div>
                    )}

                    {needsStudentUtr && (
                      <div
                        data-testid="youpi-utr-entry-card"
                        className="p-3 rounded-lg bg-white border border-slate-200 text-slate-800 space-y-2.5"
                      >
                        <div className="space-y-0.5">
                          <div className="font-bold text-slate-900">Have you completed the payment?</div>
                          <p className="text-[11px] text-slate-600">
                            Enter your reference number from your UPI app to start verification.
                          </p>
                        </div>
                        <div className="space-y-1">
                          <label
                            htmlFor="youpi-held-utr-input"
                            className="block text-[11px] font-semibold text-slate-700"
                          >
                            {UTR_FIELD_LABEL}
                          </label>
                          <input
                            id="youpi-held-utr-input"
                            data-testid="youpi-student-utr-input"
                            type="text"
                            value={utrInput}
                            onChange={(e) => {
                              setUtrInput(e.target.value);
                              if (utrValidationError) setUtrValidationError(null);
                            }}
                            disabled={busyAction !== null}
                            placeholder="e.g. 612345678901"
                            maxLength={35}
                            className="w-full h-9 px-3 rounded-lg border border-slate-300 bg-white font-mono text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-500"
                          />
                          {utrValidationError && (
                            <p className="text-[11px] text-rose-600 font-medium">{utrValidationError}</p>
                          )}
                        </div>
                        <Button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={() => void handleCustomerSubmitted()}
                          className="w-full bg-slate-900 hover:bg-slate-800 text-white font-bold h-9 text-xs"
                        >
                          {busyAction === 'submitted' ? (
                            <>
                              <Loader2 size={13} className="mr-1.5 animate-spin" /> Submitting Reference...
                            </>
                          ) : (
                            'Submit Reference for Verification'
                          )}
                        </Button>
                        <p className="text-[10px] text-slate-500">
                          Submitting a reference does not settle rent on its own; bank confirmation is required.
                        </p>
                      </div>
                    )}

                    <div className="font-mono text-[11px] bg-white/80 rounded-lg p-2.5 border border-current/15 space-y-1">
                      <div>Status: <strong>{progressPresentation.label}</strong></div>
                      {order.merchantOrderId && <div>Reference: {order.merchantOrderId}</div>}
                      {smsCross?.studentSubmittedUtr && (
                        <div>Submitted UTR/RRN: {smsCross.studentSubmittedUtr}</div>
                      )}
                      {order.utr && !smsCross?.studentSubmittedUtr && <div>Bank UTR/RRN: {order.utr}</div>}
                    </div>
                  </>
                )}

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
            );
          })()}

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
              {order.merchantOrderId && (
                <div className="font-mono text-[11px]">Reference: {order.merchantOrderId}</div>
              )}
            </div>
          )}

          {/* State 5: Open Payable (INITIATED / PENDING) — Awaiting payment */}
          {order && (gwStatus === 'INITIATED' || gwStatus === 'PENDING') && !isUncertainHold && (
            <div className="space-y-4">
              {/* Session status + countdown + payee bar */}
              <div className="p-3.5 rounded-xl border border-slate-200 dark:border-[#1a3d52] bg-slate-50/70 dark:bg-white/[0.02] space-y-2.5">
                <div className="flex items-center justify-between w-full gap-2 flex-wrap text-[11px] text-slate-600 dark:text-slate-300">
                  <div className="flex items-center gap-2">
                    <span
                      data-testid="youpi-checkout-status-badge"
                      className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-200"
                    >
                      <Clock size={10} /> {progressPresentation.label}
                    </span>
                    <span className="font-semibold text-slate-500">
                      Rent Only · Excludes Electricity
                    </span>
                  </div>
                  <div className="min-w-[84px] text-right">
                    {secondsLeft !== null && (
                      <span className="font-mono font-bold text-amber-700 dark:text-amber-400">
                        Expires in {Math.floor(secondsLeft / 60)}:
                        {String(secondsLeft % 60).padStart(2, '0')}
                      </span>
                    )}
                  </div>
                </div>

                <div className="w-full grid grid-cols-1 sm:grid-cols-2 gap-2 text-left bg-white dark:bg-[#0e222e] rounded-lg border border-slate-200/90 dark:border-white/10 px-3 py-2">
                  <div>
                    <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
                      Payable Amount
                    </div>
                    <div className="text-sm font-black text-teal-700 dark:text-teal-400">
                      ₹{Number.isFinite(Number(order.amount)) ? Number(order.amount).toFixed(2) : order.amount}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
                      Receiving Payee
                    </div>
                    <div className="text-xs font-semibold text-slate-800 dark:text-slate-100 truncate">
                      {order.payeeVpa || order.payeeName || 'Verified Hostel UPI'}
                    </div>
                    {order.payeeVpa && order.payeeName && (
                      <div className="text-[10px] text-slate-500 truncate">{order.payeeName}</div>
                    )}
                  </div>
                </div>
              </div>

              {order.upiUri ? (
                validatedUpi && !validatedUpi.valid ? (
                  <div
                    data-testid="youpi-uri-security-error"
                    className="w-full p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-900 space-y-1.5 text-left"
                  >
                    <div className="font-bold flex items-center gap-1.5">
                      <ShieldAlert size={15} className="text-rose-600" />
                      Payment Link Integrity Check Failed
                    </div>
                    <p>{validatedUpi.error}</p>
                  </div>
                ) : (
                  <div className="space-y-3" data-testid="youpi-dual-payment-methods">
                    {/* Mobile Web: BOTH Option A (Any UPI App) and Option B (QR Code) visible without hidden tabs */}
                    {clientPlatform.isMobileBrowser && (
                      <div
                        data-testid="youpi-mobile-intent-card"
                        className="w-full p-4 rounded-xl bg-white dark:bg-[#0e222e] border border-teal-200/90 dark:border-teal-800/60 space-y-3 text-left shadow-xs"
                      >
                        <div className="flex items-start gap-3">
                          <div className="h-9 w-9 rounded-lg bg-teal-50 dark:bg-teal-900/40 text-teal-700 dark:text-teal-300 flex items-center justify-center shrink-0">
                            <Smartphone size={18} />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="text-[10px] font-bold uppercase tracking-wider text-teal-700 dark:text-teal-300">
                              Option A
                            </div>
                            <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                              Pay Using Any UPI App
                            </div>
                            <p className="text-[11px] text-slate-500 dark:text-slate-400">
                              Opens your phone&apos;s selector for any compatible UPI app. Your PIN stays inside your banking app.
                            </p>
                          </div>
                        </div>

                        <Button
                          type="button"
                          data-testid="youpi-pay-with-upi-app-btn"
                          disabled={busyAction !== null}
                          onClick={() => void handlePayWithAnyUpiApp()}
                          className="w-full h-11 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-bold text-sm shadow-sm"
                        >
                          <Smartphone size={16} className="mr-2" />
                          Pay with any UPI app
                        </Button>

                        {upiLaunchState === 'returned' && (
                          <div
                            data-testid="youpi-upi-returned-banner"
                            className="p-3 rounded-lg bg-sky-50 border border-sky-200 text-sky-950 text-left space-y-1"
                          >
                            <div className="font-bold flex items-center gap-1.5">
                              <Clock size={13} className="text-sky-700 shrink-0" />
                              Returned from UPI app — rent remains due until verified
                            </div>
                            <p className="text-[11px] text-sky-900">
                              {upiLaunchNote ||
                                'If payment completed, enter your reference number below. If you cancelled, try again or scan the QR code below.'}
                            </p>
                          </div>
                        )}

                        {(upiLaunchState === 'no_app_detected' || upiLaunchState === 'launch_error') && (
                          <div
                            data-testid="youpi-no-app-fallback"
                            className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-950 text-left flex items-start gap-2"
                          >
                            <AlertCircle size={14} className="text-amber-700 shrink-0 mt-0.5" />
                            <p className="text-[11px] text-amber-900 leading-relaxed">
                              {upiLaunchNote || NO_COMPATIBLE_UPI_APP_MESSAGE}
                            </p>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Option B (Primary on Desktop, Always-Visible Card on Mobile Web) — Same Order, Zero Duplicates */}
                    <div
                      data-testid="youpi-qr-card"
                      className="w-full p-4 rounded-xl bg-white dark:bg-[#0e222e] border border-slate-200 dark:border-[#1a3d52] space-y-3 text-left shadow-xs"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-3 min-w-0 flex-1">
                          <div className="h-9 w-9 rounded-lg bg-teal-50 dark:bg-teal-900/40 text-teal-700 dark:text-teal-300 flex items-center justify-center shrink-0">
                            <QrCode size={18} />
                          </div>
                          <div className="min-w-0 flex-1">
                            {clientPlatform.isMobileBrowser && (
                              <div className="text-[10px] font-bold uppercase tracking-wider text-teal-700 dark:text-teal-300">
                                Option B
                              </div>
                            )}
                            <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                              Pay Using QR Code
                            </div>
                            <p className="text-[11px] text-slate-500 dark:text-slate-400">
                              {clientPlatform.isMobileBrowser
                                ? 'Scan using any compatible UPI app on another phone. Uses this exact same order.'
                                : `Scan this QR code from your phone using any compatible UPI app to pay ₹${
                                    Number.isFinite(Number(order.amount))
                                      ? Number(order.amount).toFixed(2)
                                      : order.amount
                                  }.`}
                            </p>
                          </div>
                        </div>

                        {clientPlatform.isMobileBrowser && (
                          <button
                            type="button"
                            data-testid="youpi-toggle-qr-btn"
                            onClick={() => setQrExpanded((prev) => !prev)}
                            className="shrink-0 px-2.5 py-1 rounded-lg border border-teal-200 bg-teal-50 text-teal-800 text-[11px] font-bold hover:bg-teal-100"
                          >
                            {qrExpanded ? 'Hide QR' : 'Show QR Code'}
                          </button>
                        )}
                      </div>

                      {(!clientPlatform.isMobileBrowser || qrExpanded) && (
                        <div className="flex flex-col items-center space-y-3 pt-1">
                          <div
                            data-testid="youpi-qr-container"
                            className="min-h-[248px] w-full flex flex-col items-center justify-center"
                          >
                            <div className="p-4 bg-white rounded-2xl border-2 border-teal-200/90 shadow-xs">
                              <QRCodeSVG
                                value={validatedUpi ? validatedUpi.uri : order.upiUri}
                                size={220}
                              />
                            </div>
                          </div>

                          <div className="w-full grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                navigator.clipboard?.writeText(order.payeeVpa || order.upiUri || '');
                                toast.success(
                                  order.payeeVpa ? 'Receiving UPI ID copied' : 'Payment link copied'
                                );
                              }}
                              className="inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-bold text-xs"
                            >
                              <Copy size={13} />{' '}
                              {order.payeeVpa ? 'Copy Receiving UPI ID' : 'Copy UPI Link'}
                            </button>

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
                                  navigator.clipboard?.writeText(order.upiUri || '');
                                  toast.success('UPI payment link copied');
                                }}
                                className="inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-semibold text-xs"
                              >
                                <Copy size={13} /> Copy UPI Link
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )
              ) : (
                <div className="min-h-[220px] flex flex-col items-center justify-center py-4 text-slate-600 space-y-2 rounded-xl border border-slate-200 bg-slate-50/70">
                  <Loader2 size={20} className="animate-spin text-teal-600" />
                  <p>Loading live payment details for your active order...</p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busyAction !== null}
                    onClick={() =>
                      syncOrderStatus(order.paymentOrderId || order.merchantOrderId || order.paymentId)
                    }
                  >
                    <RefreshCw size={12} className="mr-1.5" /> Refresh Status
                  </Button>
                </div>
              )}

              {/* Have you completed the payment? -> Single UTR/RRN field */}
              <div
                data-testid="youpi-utr-entry-card"
                className="p-3.5 rounded-xl border border-slate-200 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] space-y-2.5"
              >
                <div className="font-bold text-slate-900 dark:text-slate-100">
                  Have you completed the payment?
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="youpi-open-utr-input"
                    className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300"
                  >
                    {UTR_FIELD_LABEL}
                  </label>
                  <input
                    id="youpi-open-utr-input"
                    data-testid="youpi-student-utr-input"
                    type="text"
                    value={utrInput}
                    onChange={(e) => {
                      setUtrInput(e.target.value);
                      if (utrValidationError) setUtrValidationError(null);
                    }}
                    disabled={busyAction !== null}
                    placeholder="Enter 12-digit UPI reference (e.g. 612345678901)"
                    maxLength={35}
                    className="w-full h-9 px-3 rounded-lg border border-slate-300 dark:border-[#1a3d52] bg-white dark:bg-[#122b3b] font-mono text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-teal-500"
                  />
                  {utrValidationError && (
                    <p className="text-[11px] text-rose-600 font-medium">{utrValidationError}</p>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <Button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleCustomerSubmitted()}
                    className="sm:col-span-2 bg-slate-900 hover:bg-slate-800 text-white font-bold"
                  >
                    {busyAction === 'submitted' ? (
                      <>
                        <Loader2 size={13} className="mr-1.5 animate-spin" /> Submitting Reference...
                      </>
                    ) : (
                      'Submit Reference for Verification'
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
                    {busyAction === 'sync' ? 'Checking...' : 'Refresh Status'}
                  </Button>
                </div>
                <p className="text-[10px] text-slate-500 dark:text-slate-400">
                  Submitting a reference starts verification and does not mark rent paid by itself.
                </p>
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
            <div
              data-testid={hasPostExpiryCrossCheckHold ? 'youpi-post-expiry-recovery' : undefined}
              className="p-4 rounded-xl border border-slate-200 bg-slate-50 space-y-3"
            >
              {gwStatus === 'EXPIRED' && hasPostExpiryCrossCheckHold && postExpiryCross ? (
                postExpiryCross.status === 'SMS_MATCHED' ? (
                  <div
                    data-testid="youpi-sms-matched-banner"
                    className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-950 space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 font-bold text-sm">
                        <CheckCircle2 size={18} className="text-emerald-600 shrink-0" />
                        <span>Bank SMS Matched</span>
                      </div>
                      <span
                        data-testid="youpi-checkout-status-badge"
                        className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide border bg-emerald-100 text-emerald-800 border-emerald-300"
                      >
                        SMS matched
                      </span>
                    </div>
                    <p className="font-medium text-emerald-900">
                      Your payment notification has been matched with your submitted transaction reference. Final payment confirmation is pending.
                    </p>
                    <div className="font-mono text-[11px] bg-white rounded-lg p-3 border border-emerald-200 space-y-1.5 text-slate-800">
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-500">Amount:</span>
                        <strong>₹{formatRupeesDisplay(order.amount)}</strong>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-500">Student-submitted UTR:</span>
                        <strong>{postExpiryCross.studentSubmittedUtr}</strong>
                      </div>
                      {postExpiryCross.maskedTransactionRef && (
                        <div className="flex justify-between gap-2">
                          <span className="text-slate-500">Transaction reference:</span>
                          <strong>{postExpiryCross.maskedTransactionRef}</strong>
                        </div>
                      )}
                      {postExpiryCross.detectionTime && (
                        <div className="flex justify-between gap-2">
                          <span className="text-slate-500">Detection time:</span>
                          <strong>{new Date(postExpiryCross.detectionTime).toLocaleString()}</strong>
                        </div>
                      )}
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-500">Status:</span>
                        <strong className="text-emerald-700">SMS matched</strong>
                      </div>
                    </div>
                    <p className="text-[11px] text-emerald-800/90">
                      Provisional post-expiry verification recorded; the expired QR remains locked and your rent bill stays pending until final bank settlement.
                    </p>
                  </div>
                ) : (
                  <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-950 space-y-2.5">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 font-bold text-sm">
                        {postExpiryCross.status === 'UTR_MISMATCH' ? (
                          <ShieldAlert size={17} className="text-rose-600" />
                        ) : (
                          <Clock size={17} className="text-amber-600" />
                        )}
                        <span>
                          {postExpiryCross.status === 'UTR_MISMATCH'
                            ? 'UTR Mismatch — Verification Hold'
                            : postExpiryCross.status === 'SMS_MISSING_UTR'
                            ? 'Bank SMS Without UTR Reference'
                            : 'Late Payment Reference Recorded — Waiting for Bank SMS'}
                        </span>
                      </div>
                    </div>
                    <p className="text-xs">{postExpiryCross.message}</p>
                    {postExpiryCross.studentSubmittedUtr && (
                      <div className="font-mono text-[11px] bg-white rounded-lg p-2.5 border border-amber-200">
                        Student-submitted UTR: <strong>{postExpiryCross.studentSubmittedUtr}</strong>
                      </div>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busyAction !== null}
                      onClick={() =>
                        syncOrderStatus(order.paymentOrderId || order.merchantOrderId || order.paymentId)
                      }
                      className="bg-white"
                    >
                      <RefreshCw size={12} className={`mr-1.5 ${busyAction === 'sync' ? 'animate-spin' : ''}`} />
                      {busyAction === 'sync' ? 'Refreshing Status...' : 'Refresh Verification Status'}
                    </Button>
                  </div>
                )
              ) : (
                <>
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
                      ? 'This UPI session timed out and its QR is locked. If you completed the payment right before expiry, enter your UTR below to check bank SMS evidence — otherwise start a fresh payment session.'
                      : order.failureReason || 'Your previous payment attempt did not complete.'}
                  </p>

                  {gwStatus === 'EXPIRED' && (
                    <div
                      data-testid="youpi-utr-entry-card"
                      className="p-3 rounded-lg bg-white border border-slate-200 text-slate-800 space-y-2"
                    >
                      <div className="font-bold text-slate-900">
                        Completed payment right before expiry?
                      </div>
                      <label
                        htmlFor="youpi-expired-utr-input"
                        className="block text-[11px] font-semibold text-slate-700"
                      >
                        {UTR_FIELD_LABEL}
                      </label>
                      <input
                        id="youpi-expired-utr-input"
                        data-testid="youpi-student-utr-input"
                        type="text"
                        value={utrInput}
                        onChange={(e) => {
                          setUtrInput(e.target.value);
                          if (utrValidationError) setUtrValidationError(null);
                        }}
                        disabled={busyAction !== null}
                        placeholder="Enter 12-digit UPI reference (e.g. 612345678901)"
                        maxLength={35}
                        className="w-full h-9 px-3 rounded-lg border border-slate-300 bg-white font-mono text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-500"
                      />
                      {utrValidationError && (
                        <p className="text-[11px] text-rose-600 font-medium">{utrValidationError}</p>
                      )}
                      <Button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => void handleCustomerSubmitted()}
                        className="w-full bg-slate-900 hover:bg-slate-800 text-white font-bold h-9 text-xs"
                      >
                        {busyAction === 'submitted' ? (
                          <>
                            <Loader2 size={13} className="mr-1.5 animate-spin" /> Submitting Reference...
                          </>
                        ) : (
                          'Submit Reference for Verification'
                        )}
                      </Button>
                    </div>
                  )}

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
                    {canStartFresh && preflightState !== 'ready' && (
                      <div
                        data-testid={
                          preflightState === 'unavailable'
                            ? 'youpi-preflight-unavailable'
                            : 'youpi-preflight-connecting'
                        }
                        className="flex-1 flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-amber-200 bg-amber-50 text-amber-900"
                      >
                        <span className="flex items-center gap-1.5 text-[11px] font-medium">
                          {preflightState === 'unavailable' ? (
                            <AlertCircle size={13} className="shrink-0 text-amber-600" />
                          ) : (
                            <Loader2 size={13} className="shrink-0 animate-spin text-teal-600" />
                          )}
                          {preflightMessage ||
                            (preflightState === 'unavailable'
                              ? PREFLIGHT_UNAVAILABLE_MESSAGE
                              : PREFLIGHT_CONNECTING_MESSAGE)}
                        </span>
                        {preflightState === 'unavailable' && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => void runCheckoutPreflight()}
                            data-testid="youpi-preflight-retry-btn"
                            className="shrink-0 bg-white border-amber-300 text-amber-900 hover:bg-amber-100 text-[11px] h-7"
                          >
                            Retry Connection
                          </Button>
                        )}
                      </div>
                    )}
                    {canStartFresh && (
                      <Button
                        type="button"
                        variant={
                          (order.canRetry && gwStatus !== 'EXPIRED') || gwStatus === 'EXPIRED'
                            ? 'outline'
                            : 'default'
                        }
                        onClick={() => {
                          createAttemptIdemRef.current = `sk_web_${fee.id.slice(0, 8)}_${Date.now()}`;
                          handleStartPaymentOrder();
                        }}
                        disabled={preflightState !== 'ready' || busyAction !== null}
                        className={
                          (order.canRetry && gwStatus !== 'EXPIRED') || gwStatus === 'EXPIRED'
                            ? 'flex-1 disabled:opacity-60'
                            : 'flex-1 bg-teal-600 hover:bg-teal-700 text-white font-bold disabled:opacity-60'
                        }
                      >
                        {preflightState === 'ready'
                          ? 'Start Fresh Payment Order'
                          : preflightState === 'unavailable'
                          ? 'Start Fresh Payment Order (Unavailable)'
                          : 'Checking payment service...'}
                      </Button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {/* Clear post-payment settlement expectation */}
          <div
            data-testid="youpi-what-happens-next"
            className="p-3 rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-white/[0.02] text-[11px] text-slate-600 dark:text-slate-300 space-y-1"
          >
            <div className="font-bold text-slate-800 dark:text-slate-100">What happens after you pay</div>
            <p>
              Closing this screen or cancelling a UPI app leaves your rent due. Submitting your reference starts verification, and your rent updates to <strong>Paid</strong> only after bank credit confirmation.
            </p>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
