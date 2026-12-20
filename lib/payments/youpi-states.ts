import type { GatewayCaptureStatus } from './types';

export const YOUPI_PAYMENT_STATUSES = [
  'INITIATED',
  'PENDING',
  'PROCESSING',
  'OBSERVED_SUCCESS',
  'PENDING_VERIFICATION',
  'RECONCILED',
  'FAILED',
  'EXPIRED',
  'CANCELLED',
  'MANUAL_REVIEW',
  'REFUND_PENDING',
  'REFUNDED',
] as const;

export type YoupiPaymentStatus = (typeof YOUPI_PAYMENT_STATUSES)[number];

export const YOUPI_SETTLEMENT_STATES = [
  'NOT_RECONCILED',
  'RECONCILED',
  'REFUND_PENDING',
  'REFUNDED',
] as const;

export type YoupiSettlementState = (typeof YOUPI_SETTLEMENT_STATES)[number];

export type YoupiClientChannel = 'WEB' | 'MOBILE' | 'API';

export type StaykoshLocalPaymentStatus =
  | 'pending'
  | 'pending_verification'
  | 'manual_pending'
  | 'completed'
  | 'failed'
  | 'expired'
  | 'cancelled'
  | 'refund_pending'
  | 'refunded';

export interface YoupiStateMappingResult {
  gatewayStatus: YoupiPaymentStatus;
  settlementState: YoupiSettlementState;
  localStatus: StaykoshLocalPaymentStatus;
  localPaymentStatus: StaykoshLocalPaymentStatus;
  adapterVerifyStatus: GatewayCaptureStatus;
  canSettleFee: boolean;
  reservationHeld: boolean;
  isUncertain: boolean;
  awaitingReconciliation: boolean;
  canRetry: boolean;
}

const VALID_YOUPI_STATUS_SET = new Set<string>(YOUPI_PAYMENT_STATUSES);

export function normalizeYoupiStatus(raw: unknown): YoupiPaymentStatus | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (!VALID_YOUPI_STATUS_SET.has(upper)) return null;
  return upper as YoupiPaymentStatus;
}

export function normalizeYoupiSettlementState(raw: unknown): YoupiSettlementState {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (upper === 'RECONCILED') return 'RECONCILED';
  if (upper === 'REFUND_PENDING') return 'REFUND_PENDING';
  if (upper === 'REFUNDED') return 'REFUNDED';
  return 'NOT_RECONCILED';
}

export function normalizeYoupiClientChannel(raw: unknown): YoupiClientChannel {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (upper === 'MOBILE' || upper === 'ANDROID' || upper === 'ANDROID_APP' || upper === 'IOS_APP') {
    return 'MOBILE';
  }
  if (upper === 'API') return 'API';
  return 'WEB';
}

/**
 * Authoritative settlement truth guard:
 * ONLY `status === 'RECONCILED' && settlementState === 'RECONCILED'` may settle a StayKosh fee.
 * `OBSERVED_SUCCESS`, `PROCESSING`, `PENDING_VERIFICATION`, and `MANUAL_REVIEW` NEVER settle.
 */
export function isAuthoritativeYoupiSettlement(
  status: string | null | undefined,
  settlementState: string | null | undefined
): boolean {
  return (
    normalizeYoupiStatus(status) === 'RECONCILED' &&
    normalizeYoupiSettlementState(settlementState) === 'RECONCILED'
  );
}

export function mapYoupiStatusToStaykoshState(
  rawStatus: YoupiPaymentStatus,
  rawSettlementState?: YoupiSettlementState | string | null,
  reservationHeldOverride?: boolean | null
): YoupiStateMappingResult {
  const settlementState = normalizeYoupiSettlementState(rawSettlementState);

  switch (rawStatus) {
    case 'INITIATED':
    case 'PENDING':
      return {
        gatewayStatus: rawStatus,
        settlementState: 'NOT_RECONCILED',
        localStatus: 'pending',
        localPaymentStatus: 'pending',
        adapterVerifyStatus: 'pending',
        canSettleFee: false,
        reservationHeld: false,
        isUncertain: false,
        awaitingReconciliation: false,
        canRetry: true,
      };

    case 'PROCESSING':
    case 'PENDING_VERIFICATION':
    case 'OBSERVED_SUCCESS':
      // Provisional / uncertain holds MUST NOT settle student_fees even on OBSERVED_SUCCESS
      return {
        gatewayStatus: rawStatus,
        settlementState: 'NOT_RECONCILED',
        localStatus: 'pending_verification',
        localPaymentStatus: 'pending_verification',
        adapterVerifyStatus: 'pending',
        canSettleFee: false,
        reservationHeld: true,
        isUncertain: true,
        awaitingReconciliation: true,
        canRetry: false,
      };

    case 'MANUAL_REVIEW':
      return {
        gatewayStatus: 'MANUAL_REVIEW',
        settlementState: 'NOT_RECONCILED',
        localStatus: 'manual_pending',
        localPaymentStatus: 'manual_pending',
        adapterVerifyStatus: 'pending',
        canSettleFee: false,
        reservationHeld: true,
        isUncertain: true,
        awaitingReconciliation: true,
        canRetry: false,
      };

    case 'RECONCILED': {
      const authoritative = settlementState === 'RECONCILED';
      if (!authoritative) {
        // Fail closed if payload claimed RECONCILED without matching settlementState='RECONCILED'
        return {
          gatewayStatus: 'MANUAL_REVIEW',
          settlementState: 'NOT_RECONCILED',
          localStatus: 'manual_pending',
          localPaymentStatus: 'manual_pending',
          adapterVerifyStatus: 'pending',
          canSettleFee: false,
          reservationHeld: true,
          isUncertain: true,
          awaitingReconciliation: true,
          canRetry: false,
        };
      }
      return {
        gatewayStatus: 'RECONCILED',
        settlementState: 'RECONCILED',
        localStatus: 'completed',
        localPaymentStatus: 'completed',
        adapterVerifyStatus: 'captured',
        canSettleFee: true,
        reservationHeld: false,
        isUncertain: false,
        awaitingReconciliation: false,
        canRetry: false,
      };
    }

    case 'FAILED':
      if (reservationHeldOverride === true) {
        return {
          gatewayStatus: 'MANUAL_REVIEW',
          settlementState: 'NOT_RECONCILED',
          localStatus: 'manual_pending',
          localPaymentStatus: 'manual_pending',
          adapterVerifyStatus: 'pending',
          canSettleFee: false,
          reservationHeld: true,
          isUncertain: true,
          awaitingReconciliation: true,
          canRetry: false,
        };
      }
      return {
        gatewayStatus: 'FAILED',
        settlementState: 'NOT_RECONCILED',
        localStatus: 'failed',
        localPaymentStatus: 'failed',
        adapterVerifyStatus: 'failed',
        canSettleFee: false,
        reservationHeld: false,
        isUncertain: false,
        awaitingReconciliation: false,
        canRetry: true,
      };

    case 'CANCELLED':
      if (reservationHeldOverride === true) {
        return {
          gatewayStatus: 'MANUAL_REVIEW',
          settlementState: 'NOT_RECONCILED',
          localStatus: 'manual_pending',
          localPaymentStatus: 'manual_pending',
          adapterVerifyStatus: 'pending',
          canSettleFee: false,
          reservationHeld: true,
          isUncertain: true,
          awaitingReconciliation: true,
          canRetry: false,
        };
      }
      return {
        gatewayStatus: 'CANCELLED',
        settlementState: 'NOT_RECONCILED',
        localStatus: 'cancelled',
        localPaymentStatus: 'cancelled',
        adapterVerifyStatus: 'failed',
        canSettleFee: false,
        reservationHeld: false,
        isUncertain: false,
        awaitingReconciliation: false,
        canRetry: true,
      };

    case 'EXPIRED':
      if (reservationHeldOverride === true) {
        return {
          gatewayStatus: 'MANUAL_REVIEW',
          settlementState: 'NOT_RECONCILED',
          localStatus: 'manual_pending',
          localPaymentStatus: 'manual_pending',
          adapterVerifyStatus: 'pending',
          canSettleFee: false,
          reservationHeld: true,
          isUncertain: true,
          awaitingReconciliation: true,
          canRetry: false,
        };
      }
      return {
        gatewayStatus: 'EXPIRED',
        settlementState: 'NOT_RECONCILED',
        localStatus: 'expired',
        localPaymentStatus: 'expired',
        adapterVerifyStatus: 'failed',
        canSettleFee: false,
        reservationHeld: false,
        isUncertain: false,
        awaitingReconciliation: false,
        canRetry: false,
      };

    case 'REFUND_PENDING':
      return {
        gatewayStatus: 'REFUND_PENDING',
        settlementState: 'REFUND_PENDING',
        localStatus: 'refund_pending',
        localPaymentStatus: 'refund_pending',
        adapterVerifyStatus: 'pending',
        canSettleFee: false,
        reservationHeld: true,
        isUncertain: true,
        awaitingReconciliation: false,
        canRetry: false,
      };

    case 'REFUNDED':
      return {
        gatewayStatus: 'REFUNDED',
        settlementState: 'REFUNDED',
        localStatus: 'refunded',
        localPaymentStatus: 'refunded',
        adapterVerifyStatus: 'failed',
        canSettleFee: false,
        reservationHeld: false,
        isUncertain: false,
        awaitingReconciliation: false,
        canRetry: false,
      };
  }
}

export function isHoldOrUncertainYoupiStatus(status: YoupiPaymentStatus | string | null | undefined): boolean {
  const norm = normalizeYoupiStatus(status);
  return (
    norm === 'PROCESSING' ||
    norm === 'OBSERVED_SUCCESS' ||
    norm === 'PENDING_VERIFICATION' ||
    norm === 'MANUAL_REVIEW' ||
    norm === 'REFUND_PENDING'
  );
}

export function isYoupiRetryPermittedStatus(status: YoupiPaymentStatus | string | null | undefined): boolean {
  const norm = normalizeYoupiStatus(status);
  return norm === 'PENDING' || norm === 'FAILED' || norm === 'CANCELLED';
}

export function rupeesToPaiseBigInt(amountInRupees: number | string | null | undefined): bigint {
  if (amountInRupees === null || amountInRupees === undefined || amountInRupees === '') {
    throw new Error('Amount is required');
  }
  const str = String(amountInRupees).trim();
  const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(str);
  if (!match) {
    throw new Error(`Invalid rupee amount format: ${str}`);
  }
  if (match[1] === '-') {
    return -rupeesToPaiseBigInt(str.slice(1));
  }
  const whole = BigInt(match[2]);
  const fracRaw = (match[3] || '').padEnd(2, '0');
  if (fracRaw.length > 2 && !/^0+$/.test(fracRaw.slice(2))) {
    // Support rounding strictly to 2 decimal places when coming from SQL NUMERIC
    const rounded = Math.round(Number(str) * 100);
    if (!Number.isSafeInteger(rounded)) {
      throw new Error(`Amount out of safe integer paise range: ${str}`);
    }
    return BigInt(rounded);
  }
  return whole * 100n + BigInt(fracRaw.slice(0, 2));
}

export function parsePositivePaiseBigInt(raw: unknown): bigint {
  if (typeof raw === 'bigint') {
    if (raw <= 0n) throw new Error('Paise amount must be positive');
    return raw;
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) {
      throw new Error(`Invalid integer paise value: ${raw}`);
    }
    return BigInt(raw);
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const val = BigInt(raw.trim());
    if (val <= 0n) throw new Error('Paise amount must be positive');
    return val;
  }
  throw new Error(`Invalid positive paise value: ${String(raw)}`);
}

export function paiseBigIntToFixedRupeesString(paise: bigint): string {
  const sign = paise < 0n ? '-' : '';
  const abs = paise < 0n ? -paise : paise;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${sign}${whole.toString()}.${frac}`;
}

export function paiseBigIntToRupeesNumber(paise: bigint): number {
  return Number(paiseBigIntToFixedRupeesString(paise));
}

export function isRegressiveYoupiTransition(
  currentStatusRaw: string | null | undefined,
  incomingStatus: YoupiPaymentStatus
): boolean {
  const current = normalizeYoupiStatus(currentStatusRaw);
  if (!current) return false;

  if (current === 'RECONCILED') {
    return incomingStatus !== 'RECONCILED' && incomingStatus !== 'REFUND_PENDING' && incomingStatus !== 'REFUNDED';
  }
  if (current === 'REFUNDED') {
    return incomingStatus !== 'REFUNDED';
  }
  if (current === 'REFUND_PENDING') {
    return (
      incomingStatus !== 'REFUND_PENDING' &&
      incomingStatus !== 'REFUNDED' &&
      incomingStatus !== 'MANUAL_REVIEW'
    );
  }
  if (current === 'OBSERVED_SUCCESS' || current === 'MANUAL_REVIEW') {
    return (
      incomingStatus === 'INITIATED' ||
      incomingStatus === 'PENDING' ||
      incomingStatus === 'EXPIRED' ||
      incomingStatus === 'CANCELLED' ||
      incomingStatus === 'FAILED'
    );
  }
  if (current === 'PROCESSING' || current === 'PENDING_VERIFICATION') {
    return (
      incomingStatus === 'INITIATED' ||
      incomingStatus === 'PENDING' ||
      incomingStatus === 'EXPIRED' ||
      incomingStatus === 'CANCELLED'
    );
  }
  return false;
}
