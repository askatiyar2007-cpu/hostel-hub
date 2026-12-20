import { rupeesToPaiseBigInt } from './youpi-states';
import type { StudentUtrCrossCheckSummary } from './observer-matching';

const VALID_VPA_RE = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z0-9.\-_]{2,64}$/;

export const NO_COMPATIBLE_UPI_APP_MESSAGE =
  'No compatible UPI app is currently available. You can still pay by scanning the QR code using another phone.';

export const UTR_FIELD_LABEL = 'UPI Transaction Reference Number (UTR/RRN)';

// Bounded initial verification window (~14s total across 3 checks inside 10–15s requirement)
export const INITIAL_UTR_VERIFICATION_DELAYS_MS: readonly number[] = [3000, 5000, 6000];

export type CanonicalPaymentLifecycleState =
  | 'DUE'
  | 'AWAITING_PAYMENT'
  | 'PENDING_VERIFICATION'
  | 'PAID';

export interface ValidatedUpiIntentDetails {
  valid: true;
  uri: string;
  payeeVpa: string;
  payeeName: string | null;
  amount: string;
  amountPaise: bigint;
  currency: 'INR';
  transactionRef: string | null;
  transactionNote: string | null;
}

export interface InvalidUpiIntentResult {
  valid: false;
  error: string;
}

export type ParsedUpiIntentResult = ValidatedUpiIntentDetails | InvalidUpiIntentResult;

/**
 * Parses and validates an authoritative server-returned `upi://pay?...` URI against
 * expected StayKosh order amount, payee VPA, and per-attempt transaction reference (`tr`).
 * Prevents client-side amount, receiving-VPA, or reference manipulation before launching Android UPI chooser.
 */
export function parseAndValidateUpiUri(
  rawUpiUri: string | null | undefined,
  expected?: {
    amount?: string | null;
    expectedVpa?: string | null;
    expectedTrRef?: string | null;
  }
): ParsedUpiIntentResult {
  const cleanUri = typeof rawUpiUri === 'string' ? rawUpiUri.trim() : '';
  if (!cleanUri) {
    return { valid: false, error: 'Missing server UPI payment URI for active order.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(cleanUri);
  } catch {
    return { valid: false, error: 'Malformed UPI payment URI.' };
  }

  if (parsed.protocol !== 'upi:') {
    return { valid: false, error: 'Unsupported UPI scheme; expected generic upi://pay intent.' };
  }
  const targetHost = parsed.hostname.toLowerCase();
  const targetPath = parsed.pathname.replace(/^\/+/, '').toLowerCase();
  if (targetHost !== 'pay' && targetPath !== 'pay') {
    return { valid: false, error: 'Invalid UPI intent authority; expected upi://pay.' };
  }

  const payeeVpa = parsed.searchParams.get('pa')?.trim() || '';
  if (!VALID_VPA_RE.test(payeeVpa)) {
    return { valid: false, error: 'UPI URI missing a valid server-authorized payee VPA.' };
  }

  const amountStr = parsed.searchParams.get('am')?.trim() || '';
  if (!/^\d+(?:\.\d{1,2})?$/.test(amountStr)) {
    return { valid: false, error: 'UPI URI missing a valid payable amount.' };
  }

  let uriPaise: bigint;
  try {
    uriPaise = rupeesToPaiseBigInt(amountStr);
  } catch {
    return { valid: false, error: 'Invalid UPI amount precision.' };
  }
  if (uriPaise <= 0n) {
    return { valid: false, error: 'UPI payment amount must be positive.' };
  }

  const currency = (parsed.searchParams.get('cu')?.trim() || 'INR').toUpperCase();
  if (currency !== 'INR') {
    return { valid: false, error: `Unsupported UPI currency: ${currency}` };
  }

  if (expected?.amount) {
    let expectedPaise: bigint;
    try {
      expectedPaise = rupeesToPaiseBigInt(expected.amount);
    } catch {
      return { valid: false, error: 'Invalid server order amount comparison state.' };
    }
    if (uriPaise !== expectedPaise) {
      return {
        valid: false,
        error: 'Security block: UPI URI amount does not match authoritative rent order amount.',
      };
    }
  }

  if (expected?.expectedVpa) {
    if (payeeVpa.toLowerCase() !== expected.expectedVpa.trim().toLowerCase()) {
      return {
        valid: false,
        error: 'Security block: UPI URI payee VPA does not match verified hostel receiving account.',
      };
    }
  }

  const transactionRef = parsed.searchParams.get('tr')?.trim() || null;
  if (
    expected?.expectedTrRef &&
    transactionRef &&
    transactionRef.toUpperCase() !== expected.expectedTrRef.trim().toUpperCase()
  ) {
    return {
      valid: false,
      error: 'Security block: UPI URI transaction reference does not match active attempt.',
    };
  }

  const payeeName = parsed.searchParams.get('pn')?.trim() || null;
  const transactionNote = parsed.searchParams.get('tn')?.trim() || null;

  return {
    valid: true,
    uri: cleanUri,
    payeeVpa,
    payeeName,
    amount: amountStr,
    amountPaise: uriPaise,
    currency: 'INR',
    transactionRef,
    transactionNote,
  };
}

export type CheckoutClientPlatformMode = 'android_browser' | 'ios_browser' | 'desktop';

export interface CheckoutClientPlatform {
  isAndroid: boolean;
  isIos: boolean;
  isMobileBrowser: boolean;
  mode: CheckoutClientPlatformMode;
  defaultPayMethod: 'intent' | 'qr';
}

export function detectCheckoutClientPlatform(userAgentOverride?: string): CheckoutClientPlatform {
  const ua =
    typeof userAgentOverride === 'string'
      ? userAgentOverride
      : typeof navigator !== 'undefined'
      ? navigator.userAgent || ''
      : '';
  const isAndroid = /android/i.test(ua);
  const isIos = /iphone|ipad|ipod/i.test(ua);
  const isMobileBrowser = isAndroid || isIos || /mobile|wv/i.test(ua);

  const mode: CheckoutClientPlatformMode = isAndroid
    ? 'android_browser'
    : isIos
    ? 'ios_browser'
    : 'desktop';

  return {
    isAndroid,
    isIos,
    isMobileBrowser,
    mode,
    defaultPayMethod: mode === 'android_browser' ? 'intent' : 'qr',
  };
}

export type CheckoutProgressStateCode =
  | 'NOT_STARTED'
  | 'PAYMENT_INITIATED'
  | 'WAITING_FOR_CONFIRMATION'
  | 'PAYMENT_VERIFICATION_PENDING'
  | 'PAYMENT_FAILED'
  | 'PAYMENT_EXPIRED'
  | 'PAYMENT_CANCELLED'
  | 'PAYMENT_SUCCESSFUL';

export interface CheckoutProgressPresentation {
  code: CheckoutProgressStateCode;
  lifecycleState: CanonicalPaymentLifecycleState;
  label: string;
  description: string;
  tone: 'pending' | 'verifying' | 'success' | 'danger' | 'neutral';
}

export function toFriendlyCheckoutError(
  raw: string | null | undefined,
  fallback = 'Something went wrong while communicating with the payment service. Please try again.'
): string {
  const text = String(raw || '').trim();
  if (!text) return fallback;
  if (
    /NativeRequest|TypeError|SyntaxError|ReferenceError|RangeError|JSON Parse|fetch failed|NetworkError|AbortError|ECONN|socket hang up|HTTP\s*5\d\d|\b(ord|att|pay|merch|ra)_[a-zA-Z0-9]+/i.test(
      text
    )
  ) {
    if (/abort|timeout|timed out/i.test(text)) {
      return 'The payment service took too long to respond. Please check your status in a moment before trying again.';
    }
    if (/fetch failed|network/i.test(text)) {
      return 'Unable to reach StayKosh right now. Check your internet connection and try again.';
    }
    return fallback;
  }
  return text.length > 220 ? fallback : text;
}

/**
 * Computes canonical student-facing checkout status from server state.
 * Never returns PAYMENT_SUCCESSFUL unless gatewayStatus === 'RECONCILED' and isSettled === true.
 */
export function deriveCheckoutProgressPresentation(params: {
  gatewayStatus: string | null | undefined;
  settlementState: string | null | undefined;
  isSettled: boolean;
  smsCrossVerification?: StudentUtrCrossCheckSummary | null;
  utr?: string | null;
  hasSubmittedUtr?: boolean;
}): CheckoutProgressPresentation {
  const gw = String(params.gatewayStatus || '').toUpperCase();
  const ss = String(params.settlementState || '').toUpperCase();
  const cross = params.smsCrossVerification ?? null;
  const hasSubmittedEvidence = Boolean(
    params.hasSubmittedUtr ||
      (typeof params.utr === 'string' && params.utr.trim().length > 0) ||
      (cross && cross.status !== 'NOT_SUBMITTED')
  );

  if (params.isSettled && gw === 'RECONCILED' && ss === 'RECONCILED') {
    return {
      code: 'PAYMENT_SUCCESSFUL',
      lifecycleState: 'PAID',
      label: 'Paid',
      description: 'Payment successful — bank reconciliation completed and your rent ledger is updated.',
      tone: 'success',
    };
  }

  if (gw === 'EXPIRED' && cross && cross.status !== 'NOT_SUBMITTED') {
    if (cross.status === 'SMS_MATCHED') {
      return {
        code: 'PAYMENT_VERIFICATION_PENDING',
        lifecycleState: 'PENDING_VERIFICATION',
        label: 'Pending verification',
        description:
          'A bank credit alert matched your reference provisionally. Rent remains pending until final bank confirmation.',
        tone: 'verifying',
      };
    }
    return {
      code: 'PAYMENT_VERIFICATION_PENDING',
      lifecycleState: 'PENDING_VERIFICATION',
      label: 'Pending verification',
      description: cross.message,
      tone: 'verifying',
    };
  }

  switch (gw) {
    case 'INITIATED':
      return {
        code: 'PAYMENT_INITIATED',
        lifecycleState: 'AWAITING_PAYMENT',
        label: 'Awaiting payment',
        description: 'Choose any compatible UPI app or scan the QR code below using the same order.',
        tone: 'pending',
      };
    case 'PENDING':
      return {
        code: 'WAITING_FOR_CONFIRMATION',
        lifecycleState: 'AWAITING_PAYMENT',
        label: 'Awaiting payment',
        description: 'Pay using any compatible UPI app or scan the QR code below to complete rent payment.',
        tone: 'pending',
      };
    case 'PROCESSING':
    case 'PENDING_VERIFICATION':
    case 'OBSERVED_SUCCESS':
    case 'MANUAL_REVIEW':
      if (!hasSubmittedEvidence && gw !== 'OBSERVED_SUCCESS' && gw !== 'MANUAL_REVIEW') {
        return {
          code: 'NOT_STARTED',
          lifecycleState: 'DUE',
          label: 'Due — status check needed',
          description:
            'No payment reference or claim has been submitted. A previous checkout attempt did not finish confirming — refresh status before starting another payment.',
          tone: 'pending',
        };
      }
      return {
        code: 'PAYMENT_VERIFICATION_PENDING',
        lifecycleState: 'PENDING_VERIFICATION',
        label: 'Pending verification',
        description:
          cross?.status === 'SMS_MATCHED'
            ? 'A bank credit alert matched your reference provisionally. Final bank confirmation is still pending.'
            : 'Do not pay again. StayKosh is verifying your payment reference against bank credit records.',
        tone: 'verifying',
      };
    case 'FAILED':
      return {
        code: 'PAYMENT_FAILED',
        lifecycleState: 'DUE',
        label: 'Due — attempt failed',
        description: 'This attempt did not complete. Your rent remains due and you can start a fresh checkout safely.',
        tone: 'danger',
      };
    case 'EXPIRED':
      return {
        code: 'PAYMENT_EXPIRED',
        lifecycleState: 'DUE',
        label: 'Due — session expired',
        description: 'This checkout session expired and cannot be reused. Start a new checkout to pay.',
        tone: 'danger',
      };
    case 'CANCELLED':
      return {
        code: 'PAYMENT_CANCELLED',
        lifecycleState: 'DUE',
        label: 'Due — cancelled',
        description: 'This payment session was cancelled before completion. Your rent remains due.',
        tone: 'neutral',
      };
    default:
      return {
        code: 'NOT_STARTED',
        lifecycleState: 'DUE',
        label: 'Not started',
        description: 'No active payment order has been created yet.',
        tone: 'neutral',
      };
  }
}

export function launchBrowserGenericUpiIntent(
  rawUpiUri: string,
  navigateImpl?: (uri: string) => void
): { launched: boolean; error?: string } {
  const checked = parseAndValidateUpiUri(rawUpiUri);
  if (!checked.valid) {
    return { launched: false, error: checked.error };
  }
  try {
    if (navigateImpl) {
      navigateImpl(checked.uri);
      return { launched: true };
    }
    if (typeof window !== 'undefined') {
      const anchor = document.createElement('a');
      anchor.href = checked.uri;
      anchor.rel = 'noopener noreferrer';
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      return { launched: true };
    }
    return { launched: false, error: 'Browser window unavailable for UPI launch.' };
  } catch (err: unknown) {
    return {
      launched: false,
      error: err instanceof Error ? err.message : 'Unable to open UPI application chooser.',
    };
  }
}
