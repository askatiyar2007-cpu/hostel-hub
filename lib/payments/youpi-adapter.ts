import { createHmac, timingSafeEqual } from 'crypto';
import type {
  CreateGatewayOrderInput,
  CreateGatewayOrderResult,
  ParsedWebhookEvent,
  PaymentGatewayAdapter,
  PaymentGatewayMode,
  VerifyGatewayOrderInput,
  VerifyGatewayPaymentResult,
} from './types';
import {
  isAuthoritativeYoupiSettlement,
  mapYoupiStatusToStaykoshState,
  normalizeYoupiClientChannel,
  normalizeYoupiSettlementState,
  normalizeYoupiStatus,
  paiseBigIntToFixedRupeesString,
  paiseBigIntToRupeesNumber,
  parsePositivePaiseBigInt,
  rupeesToPaiseBigInt,
  type YoupiClientChannel,
  type YoupiPaymentStatus,
  type YoupiSettlementState,
} from './youpi-states';

export const YOUPI_DEFINITIVE_REJECTION_CODES = [400, 401, 403, 422] as const;
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

export interface YoupiAdapterConfig {
  baseUrl?: string;
  merchantId?: string;
  apiKey?: string;
  webhookSecret?: string;
  previousWebhookSecrets?: string[];
  mode?: PaymentGatewayMode;
  timeoutMs?: number;
  allowInsecureHttp?: boolean;
  fetchImpl?: typeof fetch;
  onDiagnostic?: (event: YoupiUpstreamDiagnostics) => void;
}

export type YoupiUpstreamDiagnosticCategory =
  | 'INVALID_JSON'
  | 'INVALID_DTO'
  | 'EMPTY_BODY'
  | 'RESPONSE_TOO_LARGE'
  | 'BODY_STREAM_FAILURE'
  | 'UPSTREAM_TIMEOUT'
  | 'UPSTREAM_HTTP_ERROR'
  | 'UNKNOWN_RESPONSE_ERROR';

export interface YoupiUpstreamDiagnostics {
  operation: 'createOrderV2';
  httpStatus: number | null;
  contentType: string | null;
  contentLengthHeader: number | null;
  bytesRead: number;
  elapsedMs: number;
  errorCategory: YoupiUpstreamDiagnosticCategory;
  sanitizedErrorName: string | null;
}

export interface YoupiCreateOrderV2Input {
  merchantOrderId: string;
  amountPaise: bigint;
  currency?: 'INR';
  clientChannel: YoupiClientChannel;
  receivingAccountId: string;
  idempotencyKey: string;
  expiresInSeconds?: number;
  returnUrl?: string | null;
  callbackUrl?: string | null;
  customer?: {
    studentId?: string;
    hostelId?: string;
    email?: string | null;
    phoneNumber?: string | null;
  };
  metadata?: Record<string, string | number | boolean | null | undefined>;
}

export interface YoupiAttemptDto {
  attemptId: string;
  attemptNumber: number;
  status: YoupiPaymentStatus;
  upiTrRef: string;
  payeeVpa: string | null;
  upiUri: string | null;
  utr: string | null;
  failureReason: string | null;
  expiresAt: string | null;
  createdAt: string | null;
}

export interface YoupiOrderViewDto {
  paymentOrderId: string;
  merchantId: string;
  merchantOrderId: string;
  status: YoupiPaymentStatus;
  settlementState: YoupiSettlementState;
  reservationHeld: boolean;
  isUncertain: boolean;
  awaitingReconciliation: boolean;
  canRetry: boolean;
  canCancel: boolean;
  amount: string;
  amountPaise: string;
  currency: 'INR';
  clientChannel: YoupiClientChannel;
  attemptId: string | null;
  upiUri: string | null;
  payeeName: string | null;
  checkoutUrl: string | null;
  externalProvider?: string | null;
  providerPaymentLinks?: Record<string, string> | null;
  idempotentReplay?: boolean;
  activeAttempt: YoupiAttemptDto | null;
  attemptsCount: number;
  attemptHistory?: YoupiAttemptDto[];
  reconciledAt: string | null;
  expiresAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  statusToken?: string | null;
}

export interface YoupiV2OperationResult {
  accepted: boolean;
  outcome: 'created' | 'ok' | 'definitive_rejection' | 'ambiguous' | 'disabled' | 'conflict';
  httpStatus: number;
  errorCode?: string;
  message?: string;
  order?: YoupiOrderViewDto;
  diagnostics?: YoupiUpstreamDiagnostics;
  /** Non-enumerable internal error reference (never serialized to HTTP responses or logs). */
  readonly internalCause?: unknown;
}

export interface VerifiedYoupiWebhookEvent {
  valid: boolean;
  httpStatus: number;
  code: string;
  error?: string;
  missingSignature?: boolean;
  secretConfigured?: boolean;
  eventId?: string;
  deliveryId?: string;
  event?: string;
  eventVersion?: string;
  merchantId?: string;
  paymentOrderId?: string;
  attemptId?: string | null;
  merchantOrderId?: string;
  amount?: string;
  amountPaise?: bigint;
  currency?: string;
  status?: YoupiPaymentStatus;
  settlementState?: YoupiSettlementState;
  reservationHeld?: boolean;
  utr?: string | null;
  settledAt?: string | null;
  emittedAt?: string | null;
  timestampSeconds?: number;
  mappedState?: ReturnType<typeof mapYoupiStatusToStaykoshState>;
}

function readHeader(
  headers: Headers | Record<string, string | undefined>,
  name: string
): string | null {
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name);
  }
  const lower = name.toLowerCase();
  const record = headers as Record<string, string | undefined>;
  for (const [k, v] of Object.entries(record)) {
    if (k.toLowerCase() === lower && v !== undefined) {
      return v;
    }
  }
  return null;
}

export function validateYoupiBaseUrl(
  rawUrl: string | undefined,
  allowInsecureHttp = false
): string | null {
  const clean = typeof rawUrl === 'string' ? rawUrl.trim().replace(/\/+$/, '') : '';
  if (!clean) return null;

  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) {
    return null;
  }

  const isLocal =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '::1';

  const isProd = process.env.NODE_ENV === 'production';
  if (parsed.protocol === 'https:') {
    return clean;
  }
  if (parsed.protocol === 'http:' && (!isProd || allowInsecureHttp || isLocal)) {
    return clean;
  }
  return null;
}

function sanitizeContentType(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const mime = trimmed.split(';')[0]?.trim().toLowerCase() || '';
  if (!mime || mime.length > 80) return 'invalid';
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime) ? mime : 'invalid';
}

function parseContentLengthHeader(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function sanitizeErrorName(err: unknown): string | null {
  if (typeof err !== 'object' || err === null || !('name' in err)) return null;
  const raw = (err as { name?: unknown }).name;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(trimmed) ? trimmed : null;
}

function isTimeoutAbortError(err: unknown): boolean {
  const name = sanitizeErrorName(err);
  return name === 'TimeoutError' || name === 'AbortError';
}

function isPlainJsonObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

class YoupiResponseReadError extends Error {
  readonly category: Exclude<YoupiUpstreamDiagnosticCategory, 'UPSTREAM_HTTP_ERROR'>;
  readonly bytesRead: number;
  readonly contentType: string | null;
  readonly contentLengthHeader: number | null;
  readonly originalCause: unknown;

  constructor(
    category: Exclude<YoupiUpstreamDiagnosticCategory, 'UPSTREAM_HTTP_ERROR'>,
    meta: {
      bytesRead: number;
      contentType: string | null;
      contentLengthHeader: number | null;
      cause: unknown;
    }
  ) {
    super(`YouPI response read failed: ${category}`);
    this.name = 'YoupiResponseReadError';
    this.category = category;
    this.bytesRead = meta.bytesRead;
    this.contentType = meta.contentType;
    this.contentLengthHeader = meta.contentLengthHeader;
    this.originalCause = meta.cause;
  }
}

interface BoundedJsonReadResult {
  payload: Record<string, unknown>;
  bytesRead: number;
  contentType: string | null;
  contentLengthHeader: number | null;
}

function attachInternalCause<T extends YoupiV2OperationResult>(result: T, cause: unknown): T {
  if (cause !== undefined) {
    Object.defineProperty(result, 'internalCause', {
      value: cause,
      enumerable: false,
      configurable: false,
    });
  }
  return result;
}

export function formatYoupiDiagnosticsSummary(d: YoupiUpstreamDiagnostics): string {
  return [
    `cat=${d.errorCategory}`,
    `status=${d.httpStatus ?? 'none'}`,
    `ct=${d.contentType ?? 'none'}`,
    `cl=${d.contentLengthHeader ?? 'none'}`,
    `bytes=${d.bytesRead}`,
    `ms=${d.elapsedMs}`,
  ].join(' ');
}

function parseBoundedJsonText(
  text: string,
  meta: { bytesRead: number; contentType: string | null; contentLengthHeader: number | null }
): Record<string, unknown> {
  if (!text.trim()) {
    throw new YoupiResponseReadError('EMPTY_BODY', {
      ...meta,
      cause: new Error('Response body was empty'),
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err: unknown) {
    throw new YoupiResponseReadError('INVALID_JSON', { ...meta, cause: err });
  }
  if (!isPlainJsonObject(parsed)) {
    throw new YoupiResponseReadError('INVALID_JSON', {
      ...meta,
      cause: new TypeError('Response JSON root must be an object'),
    });
  }
  return parsed;
}

async function readResponseJsonBoundedDetailed(
  response: Response,
  maxBytes = MAX_RESPONSE_BYTES
): Promise<BoundedJsonReadResult> {
  const contentType = sanitizeContentType(response.headers?.get?.('content-type'));
  const contentLengthHeader = parseContentLengthHeader(response.headers?.get?.('content-length'));
  if (contentLengthHeader !== null && contentLengthHeader > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new YoupiResponseReadError('RESPONSE_TOO_LARGE', {
      bytesRead: 0,
      contentType,
      contentLengthHeader,
      cause: new RangeError(`YouPI response exceeded max size limit (${maxBytes} bytes)`),
    });
  }

  if (!response.body) {
    let text: string;
    try {
      text = await response.text();
    } catch (err: unknown) {
      throw new YoupiResponseReadError(
        isTimeoutAbortError(err) ? 'UPSTREAM_TIMEOUT' : 'BODY_STREAM_FAILURE',
        { bytesRead: 0, contentType, contentLengthHeader, cause: err }
      );
    }
    const byteLen = Buffer.byteLength(text, 'utf8');
    if (byteLen > maxBytes) {
      throw new YoupiResponseReadError('RESPONSE_TOO_LARGE', {
        bytesRead: maxBytes,
        contentType,
        contentLengthHeader,
        cause: new RangeError(`YouPI response exceeded max size limit (${maxBytes} bytes)`),
      });
    }
    const payload = parseBoundedJsonText(text, {
      bytesRead: byteLen,
      contentType,
      contentLengthHeader,
    });
    return { payload, bytesRead: byteLen, contentType, contentLengthHeader };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        if (total + value.byteLength > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new YoupiResponseReadError('RESPONSE_TOO_LARGE', {
            bytesRead: total,
            contentType,
            contentLengthHeader,
            cause: new RangeError(`YouPI response exceeded max size limit (${maxBytes} bytes)`),
          });
        }
        total += value.byteLength;
        chunks.push(value);
      }
    }
  } catch (err: unknown) {
    if (err instanceof YoupiResponseReadError) {
      throw err;
    }
    throw new YoupiResponseReadError(
      isTimeoutAbortError(err) ? 'UPSTREAM_TIMEOUT' : 'BODY_STREAM_FAILURE',
      { bytesRead: total, contentType, contentLengthHeader, cause: err }
    );
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released after cancel/error.
    }
  }

  const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
  const payload = parseBoundedJsonText(text, {
    bytesRead: total,
    contentType,
    contentLengthHeader,
  });
  return { payload, bytesRead: total, contentType, contentLengthHeader };
}

async function readResponseJsonBounded(
  response: Response,
  maxBytes = MAX_RESPONSE_BYTES
): Promise<Record<string, unknown>> {
  const { payload } = await readResponseJsonBoundedDetailed(response, maxBytes);
  return payload;
}

function parseAttemptDto(raw: unknown): YoupiAttemptDto | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const attemptId = typeof obj.attemptId === 'string' ? obj.attemptId.trim() : '';
  const status = normalizeYoupiStatus(obj.status);
  if (!attemptId || !status) return null;

  return {
    attemptId,
    attemptNumber: Math.max(1, Number(obj.attemptNumber ?? 1)),
    status,
    upiTrRef: typeof obj.upiTrRef === 'string' ? obj.upiTrRef : '',
    payeeVpa: typeof obj.payeeVpa === 'string' ? obj.payeeVpa : null,
    upiUri: typeof obj.upiUri === 'string' ? obj.upiUri : null,
    utr: typeof obj.utr === 'string' ? obj.utr : null,
    failureReason: typeof obj.failureReason === 'string' ? obj.failureReason : null,
    expiresAt: typeof obj.expiresAt === 'string' ? obj.expiresAt : null,
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : null,
  };
}

export function validateAndNormalizeYoupiOrderDto(
  data: Record<string, unknown>,
  expectedMerchantId?: string
): YoupiOrderViewDto {
  const paymentOrderId =
    typeof data.paymentOrderId === 'string' ? data.paymentOrderId.trim() : '';
  const merchantId = typeof data.merchantId === 'string' ? data.merchantId.trim() : '';
  const merchantOrderId =
    typeof data.merchantOrderId === 'string' ? data.merchantOrderId.trim() : '';
  const status = normalizeYoupiStatus(data.status);
  const currency = typeof data.currency === 'string' ? data.currency.trim().toUpperCase() : '';

  if (!paymentOrderId || !merchantId || !merchantOrderId || !status) {
    throw new Error('YouPI response missing required order identity or valid canonical status');
  }
  if (expectedMerchantId && merchantId !== expectedMerchantId) {
    throw new Error(
      `YouPI response merchantId (${merchantId}) does not match configured merchant (${expectedMerchantId})`
    );
  }
  if (currency !== 'INR') {
    throw new Error(`Unsupported currency returned by YouPI: ${currency || 'unknown'}`);
  }

  const amountPaise = parsePositivePaiseBigInt(data.amountPaise);
  const settlementState = normalizeYoupiSettlementState(data.settlementState);
  const activeAttempt = parseAttemptDto(data.activeAttempt);
  const attemptId =
    (typeof data.attemptId === 'string' && data.attemptId.trim()) ||
    activeAttempt?.attemptId ||
    null;

  const attemptHistory = Array.isArray(data.attemptHistory)
    ? data.attemptHistory.map(parseAttemptDto).filter((x): x is YoupiAttemptDto => Boolean(x))
    : undefined;

  return {
    paymentOrderId,
    merchantId,
    merchantOrderId,
    status,
    settlementState,
    reservationHeld: Boolean(data.reservationHeld),
    isUncertain: Boolean(data.isUncertain),
    awaitingReconciliation: Boolean(data.awaitingReconciliation),
    canRetry: Boolean(data.canRetry),
    canCancel: Boolean(data.canCancel),
    amount:
      typeof data.amount === 'string'
        ? data.amount
        : paiseBigIntToFixedRupeesString(amountPaise),
    amountPaise: amountPaise.toString(),
    currency: 'INR',
    clientChannel: normalizeYoupiClientChannel(data.clientChannel),
    attemptId,
    upiUri:
      (typeof data.upiUri === 'string' && data.upiUri) ||
      activeAttempt?.upiUri ||
      null,
    payeeName: typeof data.payeeName === 'string' ? data.payeeName : null,
    checkoutUrl: typeof data.checkoutUrl === 'string' ? data.checkoutUrl : null,
    externalProvider: typeof data.externalProvider === 'string' ? data.externalProvider : null,
    providerPaymentLinks:
      data.providerPaymentLinks && typeof data.providerPaymentLinks === 'object' && !Array.isArray(data.providerPaymentLinks)
        ? (data.providerPaymentLinks as Record<string, string>)
        : null,
    idempotentReplay: Boolean(data.idempotentReplay),
    activeAttempt,
    attemptsCount: Number(data.attemptsCount ?? attemptHistory?.length ?? (activeAttempt ? 1 : 0)),
    ...(attemptHistory ? { attemptHistory } : {}),
    reconciledAt: typeof data.reconciledAt === 'string' ? data.reconciledAt : null,
    expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : null,
    createdAt: typeof data.createdAt === 'string' ? data.createdAt : null,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
    statusToken: typeof data.statusToken === 'string' ? data.statusToken : null,
  };
}

/**
 * Verifies a YouPI-PG V2 signed webhook request against the exact raw request body
 * (`X-YouPI-Signature: t=<unix>,v2=<hmacSha256Hex>` over `${ts}.${rawBody}`)
 * using per-merchant secrets looked up strictly via `X-YouPI-Merchant-Id`.
 */
export async function verifyAndParseYoupiWebhook(params: {
  rawBody: string;
  headers: Headers | Record<string, string | undefined>;
  resolveSecretsByMerchantId: (merchantId: string) => Promise<string[]>;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): Promise<VerifiedYoupiWebhookEvent> {
  const {
    rawBody,
    headers,
    resolveSecretsByMerchantId,
    toleranceSeconds = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = params;

  const signatureHeader = readHeader(headers, 'x-youpi-signature')?.trim() || '';
  const timestampHeader = readHeader(headers, 'x-youpi-timestamp')?.trim() || '';
  const deliveryHeader = readHeader(headers, 'x-youpi-delivery')?.trim() || '';
  const merchantHeader = readHeader(headers, 'x-youpi-merchant-id')?.trim() || '';

  if (!signatureHeader || !timestampHeader || !merchantHeader) {
    return {
      valid: false,
      httpStatus: 401,
      code: 'MISSING_WEBHOOK_HEADERS',
      missingSignature: !signatureHeader,
      secretConfigured: true,
      error: 'Unauthorized: Missing required X-YouPI-Signature, X-YouPI-Timestamp, or X-YouPI-Merchant-Id header',
    };
  }

  const parsedParts: Record<string, string> = {};
  for (const segment of signatureHeader.split(',')) {
    const idx = segment.indexOf('=');
    if (idx > 0) {
      parsedParts[segment.slice(0, idx).trim()] = segment.slice(idx + 1).trim();
    }
  }

  const ts = Number(parsedParts.t);
  const sig = parsedParts.v2 || '';
  if (!Number.isSafeInteger(ts) || ts <= 0 || !/^[0-9a-f]{64}$/i.test(sig)) {
    return {
      valid: false,
      httpStatus: 401,
      code: 'MALFORMED_SIGNATURE_HEADER',
      secretConfigured: true,
      error: 'Unauthorized: Malformed X-YouPI-Signature header',
    };
  }

  if (String(ts) !== timestampHeader) {
    return {
      valid: false,
      httpStatus: 401,
      code: 'TIMESTAMP_HEADER_MISMATCH',
      secretConfigured: true,
      error: 'Unauthorized: X-YouPI-Timestamp does not match signature timestamp',
    };
  }

  if (Math.abs(nowSeconds - ts) > toleranceSeconds) {
    return {
      valid: false,
      httpStatus: 401,
      code: 'TIMESTAMP_OUT_OF_TOLERANCE',
      secretConfigured: true,
      timestampSeconds: ts,
      error: 'Unauthorized: Webhook timestamp outside allowed replay window',
    };
  }

  const candidateSecrets = (await resolveSecretsByMerchantId(merchantHeader))
    .map((s) => s.trim())
    .filter(Boolean);

  if (candidateSecrets.length === 0) {
    return {
      valid: false,
      httpStatus: 401,
      code: 'MERCHANT_WEBHOOK_SECRET_NOT_FOUND',
      secretConfigured: false,
      error: 'Unauthorized: Unknown YouPI merchant or webhook secret not configured',
    };
  }

  if (!rawBody || typeof rawBody !== 'string') {
    return {
      valid: false,
      httpStatus: 400,
      code: 'EMPTY_WEBHOOK_BODY',
      secretConfigured: true,
      error: 'Empty webhook request body',
    };
  }

  const canonicalInput = `${ts}.${rawBody}`;
  const providedBuf = Buffer.from(sig.toLowerCase(), 'hex');
  let signatureVerified = false;
  for (const secret of candidateSecrets) {
    const expectedHex = createHmac('sha256', secret).update(canonicalInput, 'utf8').digest('hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    if (providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf)) {
      signatureVerified = true;
      break;
    }
  }

  if (!signatureVerified) {
    return {
      valid: false,
      httpStatus: 401,
      code: 'INVALID_HMAC_SIGNATURE',
      secretConfigured: true,
      timestampSeconds: ts,
      error: 'Unauthorized: Invalid YouPI webhook HMAC signature',
    };
  }

  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Webhook JSON root must be an object');
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return {
      valid: false,
      httpStatus: 400,
      code: 'MALFORMED_JSON_PAYLOAD',
      secretConfigured: true,
      timestampSeconds: ts,
      error: 'Malformed JSON webhook payload',
    };
  }

  const eventVersion = typeof payload.eventVersion === 'string' ? payload.eventVersion.trim() : '';
  const eventId = typeof payload.eventId === 'string' ? payload.eventId.trim() : '';
  const deliveryId =
    (typeof payload.deliveryId === 'string' && payload.deliveryId.trim()) || deliveryHeader;
  const event = typeof payload.event === 'string' ? payload.event.trim().toUpperCase() : '';
  const bodyMerchantId = typeof payload.merchantId === 'string' ? payload.merchantId.trim() : '';
  const paymentOrderId =
    typeof payload.paymentOrderId === 'string' ? payload.paymentOrderId.trim() : '';
  const merchantOrderId =
    typeof payload.merchantOrderId === 'string' ? payload.merchantOrderId.trim() : '';
  const attemptId =
    typeof payload.attemptId === 'string' && payload.attemptId.trim()
      ? payload.attemptId.trim()
      : null;
  const currency = typeof payload.currency === 'string' ? payload.currency.trim().toUpperCase() : '';
  const status = normalizeYoupiStatus(payload.status);
  const settlementState = normalizeYoupiSettlementState(payload.settlementState);
  const utr = typeof payload.utr === 'string' && payload.utr.trim() ? payload.utr.trim() : null;

  if (eventVersion !== '2.0') {
    return {
      valid: false,
      httpStatus: 400,
      code: 'UNSUPPORTED_EVENT_VERSION',
      secretConfigured: true,
      error: `Unsupported YouPI webhook eventVersion: ${eventVersion || 'missing'}`,
    };
  }

  if (bodyMerchantId !== merchantHeader) {
    return {
      valid: false,
      httpStatus: 401,
      code: 'MERCHANT_HEADER_BODY_MISMATCH',
      secretConfigured: true,
      error: 'Signed payload merchantId does not match X-YouPI-Merchant-Id header',
    };
  }

  if (deliveryHeader && deliveryId !== deliveryHeader) {
    return {
      valid: false,
      httpStatus: 400,
      code: 'DELIVERY_HEADER_MISMATCH',
      secretConfigured: true,
      error: 'X-YouPI-Delivery header does not match payload deliveryId',
    };
  }

  if (!eventId || !deliveryId || !paymentOrderId || !merchantOrderId || !status) {
    return {
      valid: false,
      httpStatus: 400,
      code: 'MISSING_REQUIRED_EVENT_FIELDS',
      secretConfigured: true,
      error: 'Webhook payload missing eventId, deliveryId, paymentOrderId, merchantOrderId, or valid status',
    };
  }

  if (event !== `PAYMENT.${status}`) {
    return {
      valid: false,
      httpStatus: 400,
      code: 'EVENT_STATUS_MISMATCH',
      secretConfigured: true,
      error: `Webhook event (${event}) does not match status (${status})`,
    };
  }

  if (currency !== 'INR') {
    return {
      valid: false,
      httpStatus: 400,
      code: 'INVALID_CURRENCY',
      secretConfigured: true,
      error: `Unsupported currency: expected INR, got ${currency || 'unknown'}`,
    };
  }

  let amountPaise: bigint;
  try {
    amountPaise = parsePositivePaiseBigInt(payload.amountPaise);
  } catch {
    return {
      valid: false,
      httpStatus: 400,
      code: 'INVALID_AMOUNT_PAISE',
      secretConfigured: true,
      error: 'Webhook payload missing valid positive amountPaise',
    };
  }

  const reservationHeldFlag =
    typeof payload.reservationHeld === 'boolean' ? payload.reservationHeld : null;
  const mappedState = mapYoupiStatusToStaykoshState(
    status,
    settlementState,
    reservationHeldFlag
  );

  if (status === 'RECONCILED' && (!isAuthoritativeYoupiSettlement(status, settlementState) || !utr)) {
    return {
      valid: false,
      httpStatus: 400,
      code: 'MISSING_RECONCILIATION_PROOF',
      secretConfigured: true,
      error: 'RECONCILED webhook requires settlementState=RECONCILED and authoritative utr',
    };
  }

  return {
    valid: true,
    httpStatus: 200,
    code: 'OK',
    secretConfigured: true,
    eventId,
    deliveryId,
    event,
    eventVersion,
    merchantId: bodyMerchantId,
    paymentOrderId,
    attemptId,
    merchantOrderId,
    amount:
      typeof payload.amount === 'string'
        ? payload.amount
        : paiseBigIntToFixedRupeesString(amountPaise),
    amountPaise,
    currency: 'INR',
    status,
    settlementState,
    reservationHeld: reservationHeldFlag ?? mappedState.reservationHeld,
    utr,
    settledAt: typeof payload.settledAt === 'string' ? payload.settledAt : null,
    emittedAt: typeof payload.emittedAt === 'string' ? payload.emittedAt : null,
    timestampSeconds: ts,
    mappedState,
  };
}

export class YoupiPaymentGatewayAdapter implements PaymentGatewayAdapter {
  readonly providerId = 'youpi';
  readonly mode: PaymentGatewayMode;
  private readonly baseUrl: string | null;
  private readonly merchantId: string | null;
  private readonly apiKey: string | null;
  private readonly webhookSecret: string | null;
  private readonly previousWebhookSecrets: string[];
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onDiagnostic?: (event: YoupiUpstreamDiagnostics) => void;

  constructor(config: YoupiAdapterConfig = {}) {
    this.mode =
      config.mode ??
      ((process.env.PAYMENT_GATEWAY_MODE as PaymentGatewayMode | undefined) || 'sandbox');
    const allowHttp =
      config.allowInsecureHttp ??
      process.env.YOUPI_ALLOW_INSECURE_HTTP?.trim().toLowerCase() === 'true';
    const rawBase =
      config.baseUrl ??
      process.env.YOUPI_PG_BASE_URL ??
      process.env.PAYMENT_GATEWAY_BASE_URL;
    this.baseUrl = validateYoupiBaseUrl(rawBase, Boolean(allowHttp));
    this.merchantId = config.merchantId?.trim() || null;
    this.apiKey = config.apiKey?.trim() || null;
    this.webhookSecret = config.webhookSecret?.trim() || null;
    this.previousWebhookSecrets = (config.previousWebhookSecrets || [])
      .map((s) => s.trim())
      .filter(Boolean);
    this.timeoutMs = Math.max(1000, config.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.onDiagnostic = config.onDiagnostic;
  }

  private emitDiagnostic(event: YoupiUpstreamDiagnostics): void {
    try {
      if (this.onDiagnostic) {
        this.onDiagnostic(event);
      } else {
        console.warn('[YouPI:upstream-diagnostic]', JSON.stringify(event));
      }
    } catch {
      // Telemetry failures must NEVER disrupt payment handling or reservation safety.
    }
  }

  isEnabled(): boolean {
    return (
      this.mode !== 'disabled' &&
      Boolean(this.baseUrl) &&
      Boolean(this.merchantId) &&
      Boolean(this.apiKey)
    );
  }

  private buildMerchantHeaders(extra?: Record<string, string>): Record<string, string> {
    if (!this.apiKey || !this.merchantId) {
      throw new Error('YouPI adapter missing merchantId or merchant API key');
    }
    return {
      'Content-Type': 'application/json',
      'X-Merchant-Key': this.apiKey,
      'X-Merchant-Id': this.merchantId,
      ...(extra || {}),
    };
  }

  async createOrderV2(input: YoupiCreateOrderV2Input): Promise<YoupiV2OperationResult> {
    if (!this.isEnabled() || !this.baseUrl || !this.merchantId) {
      return {
        accepted: false,
        outcome: 'disabled',
        httpStatus: 503,
        errorCode: 'YOUPI_ADAPTER_UNCONFIGURED',
        message: 'YouPI payment gateway adapter is missing required merchant credentials or base URL.',
      };
    }

    if (input.amountPaise <= 0n) {
      return {
        accepted: false,
        outcome: 'definitive_rejection',
        httpStatus: 400,
        errorCode: 'INVALID_AMOUNT',
        message: 'Order amount in paise must be positive.',
      };
    }

    const startedAtMs = Date.now();
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/v2/payments/orders`, {
        method: 'POST',
        headers: this.buildMerchantHeaders({
          'Idempotency-Key': input.idempotencyKey,
          'X-Client-Channel': normalizeYoupiClientChannel(input.clientChannel),
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
        body: JSON.stringify({
          merchantOrderId: input.merchantOrderId,
          amount: paiseBigIntToFixedRupeesString(input.amountPaise),
          amountPaise: input.amountPaise.toString(),
          currency: input.currency || 'INR',
          clientChannel: normalizeYoupiClientChannel(input.clientChannel),
          receivingAccountId: input.receivingAccountId,
          ...(input.expiresInSeconds !== undefined ? { expiresInSeconds: input.expiresInSeconds } : {}),
          ...(input.returnUrl ? { returnUrl: input.returnUrl } : {}),
          ...(input.callbackUrl ? { callbackUrl: input.callbackUrl } : {}),
          ...(input.customer ? { customer: input.customer } : {}),
          ...(input.metadata ? { metadata: input.metadata } : {}),
        }),
      });

      const headerContentType = sanitizeContentType(response.headers?.get?.('content-type'));
      const headerContentLength = parseContentLengthHeader(response.headers?.get?.('content-length'));

      let payload: Record<string, unknown> = {};
      let bytesRead = 0;
      let contentType = headerContentType;
      let contentLengthHeader = headerContentLength;
      try {
        const readResult = await readResponseJsonBoundedDetailed(response);
        payload = readResult.payload;
        bytesRead = readResult.bytesRead;
        contentType = readResult.contentType;
        contentLengthHeader = readResult.contentLengthHeader;
      } catch (readErr: unknown) {
        const isReadErr = readErr instanceof YoupiResponseReadError;
        const category: YoupiUpstreamDiagnosticCategory = isReadErr
          ? readErr.category
          : isTimeoutAbortError(readErr)
            ? 'UPSTREAM_TIMEOUT'
            : 'UNKNOWN_RESPONSE_ERROR';
        const originalCause = isReadErr ? readErr.originalCause : readErr;
        const diagnostics: YoupiUpstreamDiagnostics = {
          operation: 'createOrderV2',
          httpStatus: response.status,
          contentType: isReadErr ? readErr.contentType : headerContentType,
          contentLengthHeader: isReadErr ? readErr.contentLengthHeader : headerContentLength,
          bytesRead: isReadErr ? readErr.bytesRead : 0,
          elapsedMs: Math.max(0, Date.now() - startedAtMs),
          errorCategory: category,
          sanitizedErrorName: sanitizeErrorName(originalCause),
        };
        this.emitDiagnostic(diagnostics);
        if (category === 'UPSTREAM_TIMEOUT') {
          return attachInternalCause(
            {
              accepted: false,
              outcome: 'ambiguous',
              httpStatus: 408,
              errorCode: 'UPSTREAM_TIMEOUT',
              message: 'YouPI create-order request timed out; reservation retained for reconciliation.',
              diagnostics,
            },
            originalCause
          );
        }
        return attachInternalCause(
          {
            accepted: false,
            outcome: 'ambiguous',
            httpStatus: response.ok ? 502 : response.status,
            errorCode: 'MALFORMED_OR_OVERSIZED_RESPONSE',
            message: 'Received invalid or oversized response from YouPI create-order; retaining reservation.',
            diagnostics,
          },
          originalCause
        );
      }

      if (!response.ok) {
        const diagnostics: YoupiUpstreamDiagnostics = {
          operation: 'createOrderV2',
          httpStatus: response.status,
          contentType,
          contentLengthHeader,
          bytesRead,
          elapsedMs: Math.max(0, Date.now() - startedAtMs),
          errorCategory: 'UPSTREAM_HTTP_ERROR',
          sanitizedErrorName: null,
        };
        this.emitDiagnostic(diagnostics);
        const isDefinitive = (YOUPI_DEFINITIVE_REJECTION_CODES as readonly number[]).includes(
          response.status
        );
        return {
          accepted: false,
          outcome: response.status === 409 ? 'conflict' : isDefinitive ? 'definitive_rejection' : 'ambiguous',
          httpStatus: response.status,
          errorCode: typeof payload.code === 'string' ? payload.code : `HTTP_${response.status}`,
          message:
            typeof payload.error === 'string'
              ? payload.error
              : `YouPI create-order returned HTTP ${response.status}`,
          diagnostics,
        };
      }

      let order: YoupiOrderViewDto;
      try {
        order = validateAndNormalizeYoupiOrderDto(payload, this.merchantId);
      } catch (dtoErr: unknown) {
        const diagnostics: YoupiUpstreamDiagnostics = {
          operation: 'createOrderV2',
          httpStatus: response.status,
          contentType,
          contentLengthHeader,
          bytesRead,
          elapsedMs: Math.max(0, Date.now() - startedAtMs),
          errorCategory: 'INVALID_DTO',
          sanitizedErrorName: sanitizeErrorName(dtoErr),
        };
        this.emitDiagnostic(diagnostics);
        return attachInternalCause(
          {
            accepted: false,
            outcome: 'ambiguous',
            httpStatus: 502,
            errorCode: 'MALFORMED_OR_OVERSIZED_RESPONSE',
            message: 'Received invalid order payload from YouPI create-order; retaining reservation.',
            diagnostics,
          },
          dtoErr
        );
      }
      if (order.merchantOrderId !== input.merchantOrderId) {
        return {
          accepted: false,
          outcome: 'ambiguous',
          httpStatus: 502,
          errorCode: 'MERCHANT_ORDER_MISMATCH',
          message: 'YouPI returned mismatched merchantOrderId; retaining reservation for review.',
        };
      }
      if (BigInt(order.amountPaise) !== input.amountPaise) {
        return {
          accepted: false,
          outcome: 'ambiguous',
          httpStatus: 502,
          errorCode: 'ORDER_AMOUNT_MISMATCH',
          message: 'YouPI returned mismatched order amountPaise; retaining reservation for review.',
        };
      }

      return {
        accepted: true,
        outcome: 'created',
        httpStatus: response.status,
        order,
      };
    } catch (err: unknown) {
      const isTimeout = isTimeoutAbortError(err);
      const diagnostics: YoupiUpstreamDiagnostics = {
        operation: 'createOrderV2',
        httpStatus: null,
        contentType: null,
        contentLengthHeader: null,
        bytesRead: 0,
        elapsedMs: Math.max(0, Date.now() - startedAtMs),
        errorCategory: isTimeout
          ? 'UPSTREAM_TIMEOUT'
          : err instanceof TypeError
            ? 'BODY_STREAM_FAILURE'
            : 'UNKNOWN_RESPONSE_ERROR',
        sanitizedErrorName: sanitizeErrorName(err),
      };
      this.emitDiagnostic(diagnostics);
      return attachInternalCause(
        {
          accepted: false,
          outcome: 'ambiguous',
          httpStatus: isTimeout ? 408 : 504,
          errorCode: isTimeout ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_NETWORK_ERROR',
          message: isTimeout
            ? 'YouPI create-order request timed out; reservation retained for reconciliation.'
            : 'Network error reaching YouPI create-order; reservation retained for reconciliation.',
          diagnostics,
        },
        err
      );
    }
  }

  async getOrderStatusV2(paymentOrderId: string): Promise<YoupiV2OperationResult> {
    return this.getJsonOrderEndpoint(
      `/api/v2/payments/orders/${encodeURIComponent(paymentOrderId)}/status`
    );
  }

  async getOrderStatusByMerchantOrderV2(merchantOrderId: string): Promise<YoupiV2OperationResult> {
    return this.getJsonOrderEndpoint(
      `/api/v2/payments/orders/by-merchant-order/${encodeURIComponent(merchantOrderId)}/status`
    );
  }

  private async getJsonOrderEndpoint(path: string): Promise<YoupiV2OperationResult> {
    if (!this.isEnabled() || !this.baseUrl || !this.merchantId) {
      return {
        accepted: false,
        outcome: 'disabled',
        httpStatus: 503,
        errorCode: 'YOUPI_ADAPTER_UNCONFIGURED',
        message: 'YouPI payment gateway adapter is unconfigured.',
      };
    }

    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'GET',
        headers: this.buildMerchantHeaders(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      let payload: Record<string, unknown> = {};
      try {
        payload = await readResponseJsonBounded(response);
      } catch {
        return {
          accepted: false,
          outcome: 'ambiguous',
          httpStatus: 502,
          errorCode: 'MALFORMED_RESPONSE',
          message: 'Malformed status response from YouPI.',
        };
      }

      if (!response.ok) {
        return {
          accepted: false,
          outcome: response.status === 404 ? 'definitive_rejection' : 'ambiguous',
          httpStatus: response.status,
          errorCode: typeof payload.code === 'string' ? payload.code : `HTTP_${response.status}`,
          message:
            typeof payload.error === 'string'
              ? payload.error
              : `YouPI status lookup returned HTTP ${response.status}`,
        };
      }

      const order = validateAndNormalizeYoupiOrderDto(payload, this.merchantId);
      return {
        accepted: true,
        outcome: 'ok',
        httpStatus: response.status,
        order,
      };
    } catch {
      return {
        accepted: false,
        outcome: 'ambiguous',
        httpStatus: 504,
        errorCode: 'UPSTREAM_NETWORK_ERROR',
        message: 'Unable to reach YouPI order status endpoint; retaining reservation.',
      };
    }
  }

  async markCustomerSubmittedV2(params: {
    paymentOrderId: string;
    utr?: string | null;
    payerVpa?: string | null;
    clientChannel?: YoupiClientChannel;
    actorId?: string;
  }): Promise<YoupiV2OperationResult> {
    return this.postOrderAction(
      `/api/v2/payments/orders/${encodeURIComponent(params.paymentOrderId)}/customer-submitted`,
      {
        ...(params.utr ? { utr: params.utr } : {}),
        ...(params.payerVpa ? { payerVpa: params.payerVpa } : {}),
        clientChannel: normalizeYoupiClientChannel(params.clientChannel),
        ...(params.actorId ? { actorId: params.actorId } : {}),
      },
      { 'X-Client-Channel': normalizeYoupiClientChannel(params.clientChannel) }
    );
  }

  async retryAttemptV2(params: {
    paymentOrderId: string;
    clientChannel: YoupiClientChannel;
    idempotencyKey: string;
    expiresInSeconds?: number;
  }): Promise<YoupiV2OperationResult> {
    return this.postOrderAction(
      `/api/v2/payments/orders/${encodeURIComponent(params.paymentOrderId)}/retry`,
      {
        clientChannel: normalizeYoupiClientChannel(params.clientChannel),
        ...(params.expiresInSeconds !== undefined ? { expiresInSeconds: params.expiresInSeconds } : {}),
      },
      {
        'Idempotency-Key': params.idempotencyKey,
        'X-Client-Channel': normalizeYoupiClientChannel(params.clientChannel),
      }
    );
  }

  async cancelOrderV2(params: {
    paymentOrderId: string;
    reason?: string;
  }): Promise<YoupiV2OperationResult> {
    return this.postOrderAction(
      `/api/v2/payments/orders/${encodeURIComponent(params.paymentOrderId)}/cancel`,
      { reason: params.reason || 'CANCELLED_BY_STUDENT' }
    );
  }

  async syncOrderWithProviderV2(paymentOrderId: string): Promise<{
    ok: boolean;
    httpStatus: number;
    settled?: boolean;
    conflict?: boolean;
    error?: string;
    order?: YoupiOrderViewDto;
  }> {
    if (!this.isEnabled() || !this.baseUrl || !this.merchantId) {
      return { ok: false, httpStatus: 503, error: 'YouPI payment gateway adapter is unconfigured.' };
    }
    try {
      const response = await this.fetchImpl(
        `${this.baseUrl}/api/v2/payments/orders/${encodeURIComponent(paymentOrderId)}/sync`,
        {
          method: 'POST',
          headers: this.buildMerchantHeaders(),
          signal: AbortSignal.timeout(this.timeoutMs),
          body: JSON.stringify({ merchantId: this.merchantId }),
        }
      );
      const payload = await readResponseJsonBounded(response).catch(() => ({} as Record<string, unknown>));
      if (!response.ok) {
        return {
          ok: false,
          httpStatus: response.status,
          conflict: response.status === 409 || Boolean(payload.conflict),
          error: typeof payload.error === 'string' ? payload.error : `Sync failed (${response.status})`,
        };
      }
      const orderObj =
        payload.order && typeof payload.order === 'object'
          ? validateAndNormalizeYoupiOrderDto(payload.order as Record<string, unknown>, this.merchantId)
          : undefined;
      return {
        ok: true,
        httpStatus: response.status,
        settled: Boolean(payload.settled),
        conflict: Boolean(payload.conflict),
        order: orderObj,
      };
    } catch {
      return { ok: false, httpStatus: 504, error: 'Network error syncing order with payment provider.' };
    }
  }

  async getMerchantMeV2(): Promise<{
    ok: boolean;
    httpStatus: number;
    data?: Record<string, unknown>;
    error?: string;
  }> {
    return this.merchantRequest('GET', '/api/v2/merchant/me');
  }

  async getReceivingAccountV2(receivingAccountId: string): Promise<{
    ok: boolean;
    httpStatus: number;
    receivingAccount?: Record<string, unknown>;
    error?: string;
  }> {
    return this.merchantRequest('GET', `/api/v2/merchant/receiving-accounts/${encodeURIComponent(receivingAccountId)}`, 'receivingAccount');
  }

  async updateReceivingAccountV2(
    receivingAccountId: string,
    patch: {
      paymentMode?: 'DIRECT_UPI' | 'CASHFREE_PG';
      providerEnvironment?: 'SANDBOX' | 'LIVE';
      providerConfig?: Record<string, unknown>;
      providerCredentials?: Record<string, string> | null;
      mergeProviderConfig?: boolean;
      vpa?: string;
      payeeName?: string;
    }
  ): Promise<{ ok: boolean; httpStatus: number; receivingAccount?: Record<string, unknown>; error?: string }> {
    return this.merchantRequest(
      'PATCH',
      `/api/v2/merchant/receiving-accounts/${encodeURIComponent(receivingAccountId)}`,
      'receivingAccount',
      patch as Record<string, unknown>
    );
  }

  async getGmailObserverStatusV2(receivingAccountId: string) {
    return this.merchantRequest(
      'GET',
      `/api/v2/merchant/observers/gmail/status?receivingAccountId=${encodeURIComponent(receivingAccountId)}`
    );
  }

  async startGmailOAuthV2(receivingAccountId: string, returnUrl?: string) {
    return this.merchantRequest('POST', '/api/v2/merchant/observers/gmail/oauth/start', undefined, {
      receivingAccountId,
      ...(returnUrl ? { returnUrl } : {}),
    });
  }

  async pollGmailObserverV2(receivingAccountId: string) {
    return this.merchantRequest('POST', '/api/v2/merchant/observers/gmail/poll', undefined, {
      receivingAccountId,
    });
  }

  async disconnectGmailObserverV2(receivingAccountId: string, reason = 'OWNER_DISCONNECTED') {
    return this.merchantRequest('POST', '/api/v2/merchant/observers/gmail/disconnect', undefined, {
      receivingAccountId,
      reason,
    });
  }

  async createAndroidPairTokenV2(
    receivingAccountId: string,
    allowedCaptureMode: 'NOTIFICATION_LISTENER' | 'SIDELOAD_SMS' = 'NOTIFICATION_LISTENER'
  ) {
    return this.merchantRequest('POST', '/api/v2/merchant/observers/android/pair-token', undefined, {
      receivingAccountId,
      allowedCaptureMode,
    });
  }

  async listAndroidDevicesV2(receivingAccountId: string) {
    return this.merchantRequest(
      'GET',
      `/api/v2/merchant/observers/android/devices?receivingAccountId=${encodeURIComponent(receivingAccountId)}`
    );
  }

  async revokeAndroidDeviceV2(deviceId: string, reason = 'OWNER_REVOKED') {
    return this.merchantRequest(
      'POST',
      `/api/v2/merchant/observers/android/devices/${encodeURIComponent(deviceId)}/revoke`,
      undefined,
      { reason }
    );
  }

  private async merchantRequest(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    extractKey?: string,
    bodyObj?: Record<string, unknown>
  ): Promise<{ ok: boolean; httpStatus: number; data?: Record<string, unknown>; receivingAccount?: Record<string, unknown>; error?: string }> {
    if (!this.baseUrl || !this.merchantId) {
      return { ok: false, httpStatus: 503, error: 'YouPI base URL or merchantId is unconfigured.' };
    }
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: this.buildMerchantHeaders(),
        signal: AbortSignal.timeout(this.timeoutMs),
        ...(bodyObj !== undefined ? { body: JSON.stringify(bodyObj) } : {}),
      });
      const payload = await readResponseJsonBounded(response).catch(() => ({} as Record<string, unknown>));
      if (!response.ok) {
        return {
          ok: false,
          httpStatus: response.status,
          data: payload,
          error: typeof payload.error === 'string' ? payload.error : `YouPI returned HTTP ${response.status}`,
        };
      }
      return {
        ok: true,
        httpStatus: response.status,
        data: payload,
        ...(extractKey && payload[extractKey] && typeof payload[extractKey] === 'object'
          ? { [extractKey]: payload[extractKey] as Record<string, unknown> }
          : {}),
      };
    } catch {
      return { ok: false, httpStatus: 504, error: 'Unable to reach YouPI-PG service.' };
    }
  }

  private async postOrderAction(
    path: string,
    bodyObj: Record<string, unknown>,
    extraHeaders?: Record<string, string>
  ): Promise<YoupiV2OperationResult> {
    if (!this.isEnabled() || !this.baseUrl || !this.merchantId) {
      return {
        accepted: false,
        outcome: 'disabled',
        httpStatus: 503,
        errorCode: 'YOUPI_ADAPTER_UNCONFIGURED',
        message: 'YouPI payment gateway adapter is unconfigured.',
      };
    }

    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: this.buildMerchantHeaders(extraHeaders),
        signal: AbortSignal.timeout(this.timeoutMs),
        body: JSON.stringify(bodyObj),
      });

      let payload: Record<string, unknown> = {};
      try {
        payload = await readResponseJsonBounded(response);
      } catch {
        return {
          accepted: false,
          outcome: 'ambiguous',
          httpStatus: 502,
          errorCode: 'MALFORMED_RESPONSE',
          message: 'Malformed response from YouPI.',
        };
      }

      if (!response.ok) {
        return {
          accepted: false,
          outcome:
            response.status === 409
              ? 'conflict'
              : (YOUPI_DEFINITIVE_REJECTION_CODES as readonly number[]).includes(response.status)
                ? 'definitive_rejection'
                : 'ambiguous',
          httpStatus: response.status,
          errorCode: typeof payload.code === 'string' ? payload.code : `HTTP_${response.status}`,
          message:
            typeof payload.error === 'string'
              ? payload.error
              : `YouPI action returned HTTP ${response.status}`,
        };
      }

      const order = validateAndNormalizeYoupiOrderDto(payload, this.merchantId);
      return {
        accepted: true,
        outcome: 'ok',
        httpStatus: response.status,
        order,
      };
    } catch {
      return {
        accepted: false,
        outcome: 'ambiguous',
        httpStatus: 504,
        errorCode: 'UPSTREAM_NETWORK_ERROR',
        message: 'Network error reaching YouPI; preserving existing reservation.',
      };
    }
  }

  // ---- Generic PaymentGatewayAdapter conformance ----

  async createOrder(input: CreateGatewayOrderInput): Promise<CreateGatewayOrderResult> {
    const receivingAccountId =
      typeof input.metadata?.receivingAccountId === 'string'
        ? input.metadata.receivingAccountId.trim()
        : '';
    if (!receivingAccountId) {
      return {
        accepted: false,
        outcome: 'definitive_rejection',
        httpStatus: 400,
        message: 'receivingAccountId is required for YouPI order creation.',
      };
    }

    const amountPaise = rupeesToPaiseBigInt(input.amountInRupees);
    const res = await this.createOrderV2({
      merchantOrderId: input.trackingOrderId,
      amountPaise,
      currency: input.currency,
      clientChannel: normalizeYoupiClientChannel(input.metadata?.clientChannel),
      receivingAccountId,
      idempotencyKey:
        typeof input.metadata?.idempotencyKey === 'string'
          ? input.metadata.idempotencyKey
          : input.trackingOrderId,
      customer: {
        email: input.studentEmail,
        phoneNumber: input.studentPhone,
      },
      metadata: input.metadata,
    });

    if (!res.accepted || !res.order) {
      return {
        accepted: false,
        outcome:
          res.outcome === 'disabled'
            ? 'disabled'
            : res.outcome === 'definitive_rejection'
              ? 'definitive_rejection'
              : 'ambiguous',
        httpStatus: res.httpStatus,
        message: res.message,
      };
    }

    return {
      accepted: true,
      outcome: 'created',
      httpStatus: res.httpStatus,
      providerOrderId: res.order.paymentOrderId,
      paymentLink: res.order.checkoutUrl || res.order.upiUri || null,
      checkoutSession: res.order as unknown as Record<string, unknown>,
    };
  }

  async verifyPayment(input: VerifyGatewayOrderInput): Promise<VerifyGatewayPaymentResult> {
    const res = await this.getOrderStatusV2(input.orderId);
    if (!res.accepted || !res.order) {
      return {
        verified: false,
        status: res.outcome === 'disabled' ? 'unconfigured' : 'pending',
        providerOrderId: input.orderId,
        signatureValid: false,
        reason: res.message || 'Unable to fetch authoritative YouPI order status.',
      };
    }

    const order = res.order;
    const mapped = mapYoupiStatusToStaykoshState(
      order.status,
      order.settlementState,
      order.reservationHeld
    );
    if (!mapped.canSettleFee) {
      return {
        verified: false,
        status: mapped.adapterVerifyStatus,
        providerOrderId: order.paymentOrderId,
        providerPaymentId: order.activeAttempt?.utr || undefined,
        currency: order.currency,
        signatureValid: true,
        reason:
          order.status === 'OBSERVED_SUCCESS'
            ? 'Payment observation detected (OBSERVED_SUCCESS); awaiting authoritative RECONCILED settlement.'
            : `Order status is ${order.status} (${order.settlementState}).`,
      };
    }

    const authoritativeUtr = order.activeAttempt?.utr?.trim();
    if (!authoritativeUtr) {
      return {
        verified: false,
        status: 'pending',
        providerOrderId: order.paymentOrderId,
        currency: order.currency,
        signatureValid: true,
        reason: 'Reconciled order missing authoritative UTR.',
      };
    }

    const expectedPaise = rupeesToPaiseBigInt(input.expectedAmountInRupees);
    const actualPaise = BigInt(order.amountPaise);
    if (actualPaise !== expectedPaise) {
      return {
        verified: false,
        status: 'mismatch',
        providerOrderId: order.paymentOrderId,
        capturedAmountRupees: paiseBigIntToRupeesNumber(actualPaise),
        currency: order.currency,
        signatureValid: true,
        reason: `Reconciled amount (${order.amount}) does not match expected rent balance.`,
      };
    }

    return {
      verified: true,
      status: 'captured',
      providerOrderId: order.paymentOrderId,
      providerPaymentId: authoritativeUtr,
      capturedAmountRupees: paiseBigIntToRupeesNumber(actualPaise),
      currency: order.currency,
      signatureValid: true,
    };
  }

  parseAndVerifyWebhook(
    rawBody: string,
    headers: Headers | Record<string, string | undefined>
  ): ParsedWebhookEvent {
    const signatureHeader = readHeader(headers, 'x-youpi-signature')?.trim() || '';
    const timestampHeader = readHeader(headers, 'x-youpi-timestamp')?.trim() || '';
    const deliveryHeader = readHeader(headers, 'x-youpi-delivery')?.trim() || '';
    const merchantHeader = readHeader(headers, 'x-youpi-merchant-id')?.trim() || '';

    const secrets = [this.webhookSecret, ...this.previousWebhookSecrets].filter(
      (s): s is string => Boolean(s)
    );
    if (!signatureHeader || !timestampHeader) {
      return {
        signatureValid: false,
        missingSignature: !signatureHeader,
        secretConfigured: secrets.length > 0,
        eventType: 'unknown',
        error: 'Missing X-YouPI-Signature or X-YouPI-Timestamp header',
      };
    }
    if (secrets.length === 0) {
      return {
        signatureValid: false,
        missingSignature: false,
        secretConfigured: false,
        eventType: 'unknown',
        error: 'Webhook secret not configured',
      };
    }
    if (this.merchantId && merchantHeader && merchantHeader !== this.merchantId) {
      return {
        signatureValid: false,
        missingSignature: false,
        secretConfigured: true,
        eventType: 'unknown',
        error: 'Merchant header mismatch',
      };
    }

    const parts: Record<string, string> = {};
    for (const seg of signatureHeader.split(',')) {
      const idx = seg.indexOf('=');
      if (idx > 0) parts[seg.slice(0, idx).trim()] = seg.slice(idx + 1).trim();
    }
    const ts = Number(parts.t);
    const sig = parts.v2 || '';
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      !Number.isSafeInteger(ts) ||
      String(ts) !== timestampHeader ||
      Math.abs(nowSec - ts) > DEFAULT_WEBHOOK_TOLERANCE_SECONDS ||
      !/^[0-9a-f]{64}$/i.test(sig)
    ) {
      return {
        signatureValid: false,
        missingSignature: false,
        secretConfigured: true,
        eventType: 'unknown',
        error: 'Invalid or expired YouPI webhook timestamp/signature',
      };
    }

    const provided = Buffer.from(sig.toLowerCase(), 'hex');
    const canonical = `${ts}.${rawBody}`;
    const ok = secrets.some((s) => {
      const exp = Buffer.from(createHmac('sha256', s).update(canonical, 'utf8').digest('hex'), 'hex');
      return provided.length === exp.length && timingSafeEqual(provided, exp);
    });
    if (!ok) {
      return {
        signatureValid: false,
        missingSignature: false,
        secretConfigured: true,
        eventType: 'unknown',
        error: 'Invalid YouPI webhook HMAC signature',
      };
    }

    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return {
        signatureValid: true,
        missingSignature: false,
        secretConfigured: true,
        eventType: 'unknown',
        error: 'Invalid JSON webhook payload',
      };
    }

    const status = normalizeYoupiStatus(payload.status);
    const settlement = normalizeYoupiSettlementState(payload.settlementState);
    const eventType: ParsedWebhookEvent['eventType'] =
      status && isAuthoritativeYoupiSettlement(status, settlement)
        ? 'payment.captured'
        : status === 'FAILED' || status === 'CANCELLED' || status === 'EXPIRED'
          ? 'payment.failed'
          : 'unknown';

    let capturedAmountRupees: number | undefined;
    try {
      capturedAmountRupees = paiseBigIntToRupeesNumber(parsePositivePaiseBigInt(payload.amountPaise));
    } catch {
      capturedAmountRupees = undefined;
    }

    return {
      signatureValid: true,
      missingSignature: false,
      secretConfigured: true,
      providerEventId:
        (typeof payload.deliveryId === 'string' && payload.deliveryId) ||
        (typeof payload.eventId === 'string' && payload.eventId) ||
        deliveryHeader ||
        undefined,
      eventType,
      orderId: typeof payload.paymentOrderId === 'string' ? payload.paymentOrderId : undefined,
      fallbackTrackingOrderId:
        typeof payload.merchantOrderId === 'string' ? payload.merchantOrderId : undefined,
      providerPaymentId: typeof payload.utr === 'string' ? payload.utr : undefined,
      capturedAmountRupees,
      currency: typeof payload.currency === 'string' ? payload.currency.toUpperCase() : 'INR',
      signature: signatureHeader,
    };
  }
}
