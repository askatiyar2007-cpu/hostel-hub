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

export const DEFINITIVE_REJECTION_STATUS_CODES = [400, 401, 403, 422] as const;

const SIGNATURE_HEADER_CANDIDATES = [
  'x-payment-signature',
  'x-webhook-signature',
  'x-gateway-signature',
  'x-razorpay-signature',
] as const;

const GATEWAY_HTTP_TIMEOUT_MS = 10_000;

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
    if (k.toLowerCase() === lower && v) return v;
  }
  return null;
}

function resolveSignatureHeader(
  headers: Headers | Record<string, string | undefined>
): string | null {
  for (const headerName of SIGNATURE_HEADER_CANDIDATES) {
    const val = readHeader(headers, headerName);
    if (val && val.trim()) return val.trim();
  }
  return null;
}

function resolveWebhookSecret(): string | null {
  // Dedicated webhook secrets only — NEVER reuse API signing secrets as webhook HMAC keys.
  const candidates = [
    process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET,
    process.env.PAYMENT_WEBHOOK_SECRET,
  ];
  for (const candidate of candidates) {
    if (candidate && candidate.trim()) return candidate.trim();
  }
  return null;
}

export function verifyHmacSha256Hex(
  payload: string,
  providedHexSignature: string,
  secret: string
): boolean {
  try {
    const normalized = providedHexSignature.replace(/^sha256=/i, '').trim();
    if (!/^[a-fA-F0-9]+$/.test(normalized)) return false;

    const expectedHex = createHmac('sha256', secret).update(payload).digest('hex');
    const providedBuf = Buffer.from(normalized, 'hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');

    if (providedBuf.length === 0 || providedBuf.length !== expectedBuf.length) {
      return false;
    }
    return timingSafeEqual(providedBuf, expectedBuf);
  } catch {
    return false;
  }
}

export function parseStandardWebhookEvent(
  rawBody: string,
  headers: Headers | Record<string, string | undefined>,
  explicitSecret?: string | null
): ParsedWebhookEvent {
  const secret = (explicitSecret && explicitSecret.trim()) || resolveWebhookSecret();
  const signature = resolveSignatureHeader(headers);
  if (!signature) {
    return {
      signatureValid: false,
      missingSignature: true,
      secretConfigured: Boolean(secret),
      eventType: 'unknown',
      error: 'Unauthorized: Missing webhook signature header',
    };
  }

  if (!secret) {
    return {
      signatureValid: false,
      missingSignature: false,
      secretConfigured: false,
      eventType: 'unknown',
      error: 'Webhook secret not configured',
    };
  }

  if (!verifyHmacSha256Hex(rawBody, signature, secret)) {
    return {
      signatureValid: false,
      missingSignature: false,
      secretConfigured: true,
      eventType: 'unknown',
      error: 'Unauthorized: Invalid webhook signature',
    };
  }

  let payload: Record<string, unknown> = {};
  try {
    payload = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
  } catch {
    return {
      signatureValid: true,
      missingSignature: false,
      secretConfigured: true,
      eventType: 'unknown',
      signature,
      error: 'Invalid JSON webhook payload',
    };
  }

  const payloadData = (payload.data as Record<string, unknown> | undefined) || {};
  const rawEvent = String(payload.event || payload.event_type || payload.type || '').toLowerCase();
  const rawStatus = String(
    payload.status || payload.payment_status || payloadData.status || ''
  ).toUpperCase();

  let eventType: ParsedWebhookEvent['eventType'] = 'unknown';
  if (
    rawStatus === 'SUCCESS' ||
    rawStatus === 'PAID' ||
    rawStatus === 'COMPLETED' ||
    rawStatus === 'CAPTURED' ||
    rawEvent === 'payment.captured' ||
    rawEvent === 'payment.succeeded'
  ) {
    eventType = 'payment.captured';
  } else if (
    rawStatus === 'FAILED' ||
    rawStatus === 'FAILURE' ||
    rawStatus === 'CANCELLED' ||
    rawEvent === 'payment.failed'
  ) {
    eventType = 'payment.failed';
  }

  const metadata = (payload.metadata || payload.notes || payloadData.metadata || {}) as Record<
    string,
    unknown
  >;

  const orderId =
    payload.orderId ||
    payload.order_id ||
    payloadData.order_id ||
    payloadData.orderId ||
    undefined;

  const providerPaymentId =
    payload.paymentId ||
    payload.payment_id ||
    payload.transaction_id ||
    payloadData.payment_id ||
    payloadData.id ||
    undefined;

  const rawAmount = payload.amount ?? payloadData.amount;
  const parsedAmount =
    rawAmount !== undefined && rawAmount !== null && !Number.isNaN(Number(rawAmount))
      ? Number(rawAmount)
      : undefined;

  const currency = payload.currency || payloadData.currency
    ? String(payload.currency || payloadData.currency).toUpperCase()
    : 'INR';

  const providerEventId =
    payload.event_id ||
    payload.eventId ||
    payload.id ||
    readHeader(headers, 'x-webhook-event-id') ||
    undefined;

  return {
    signatureValid: true,
    missingSignature: false,
    secretConfigured: true,
    providerEventId: providerEventId ? String(providerEventId) : undefined,
    eventType,
    orderId: orderId ? String(orderId) : undefined,
    fallbackPaymentId: metadata?.paymentId ? String(metadata.paymentId) : undefined,
    fallbackTrackingOrderId: metadata?.trackingOrderId ? String(metadata.trackingOrderId) : undefined,
    providerPaymentId: providerPaymentId ? String(providerPaymentId) : undefined,
    capturedAmountRupees: parsedAmount,
    currency,
    signature,
  };
}

/**
 * Safe Phase 1 default adapter: keeps online checkout disabled until a provider
 * (evaluated in Phase 2) is explicitly approved and configured via env variables.
 * Never activates live payments or hardcodes vendor endpoints.
 */
export class DisabledPaymentGatewayAdapter implements PaymentGatewayAdapter {
  readonly providerId = 'disabled';
  readonly mode: PaymentGatewayMode = 'disabled';

  isEnabled(): boolean {
    return false;
  }

  async createOrder(): Promise<CreateGatewayOrderResult> {
    return {
      accepted: false,
      outcome: 'disabled',
      httpStatus: 503,
      message: 'Online payment gateway is disabled pending Phase 2 provider activation.',
    };
  }

  async verifyPayment(input: VerifyGatewayOrderInput): Promise<VerifyGatewayPaymentResult> {
    return {
      verified: false,
      status: 'unconfigured',
      providerOrderId: input.orderId,
      signatureValid: false,
      reason: 'Online payment gateway is disabled pending Phase 2 provider activation.',
    };
  }

  parseAndVerifyWebhook(): ParsedWebhookEvent {
    return {
      signatureValid: false,
      missingSignature: false,
      secretConfigured: false,
      eventType: 'unknown',
      error: 'Online payment gateway is disabled pending Phase 2 provider activation.',
    };
  }
}

/**
 * Env-configured generic HTTP/HMAC adapter (activated ONLY when PAYMENT_GATEWAY_ENABLED=true
 * and provider endpoints are supplied through environment configuration).
 * Contains zero hardcoded third-party payment vendor URLs.
 */
export class ConfigurableWebhookHttpAdapter implements PaymentGatewayAdapter {
  readonly providerId: string;
  readonly mode: PaymentGatewayMode;
  private readonly createOrderUrl?: string;
  private readonly verifyStatusUrl?: string;
  private readonly apiKey?: string;
  private readonly apiSecret?: string;
  private readonly webhookSecret?: string;

  constructor(config?: {
    providerId?: string;
    mode?: PaymentGatewayMode;
    createOrderUrl?: string;
    verifyStatusUrl?: string;
    apiKey?: string;
    apiSecret?: string;
    webhookSecret?: string;
  }) {
    this.providerId =
      (config?.providerId ?? process.env.PAYMENT_GATEWAY_PROVIDER ?? 'gateway').trim().toLowerCase() ||
      'gateway';
    this.mode =
      config?.mode ??
      ((process.env.PAYMENT_GATEWAY_MODE as PaymentGatewayMode | undefined) || 'sandbox');
    this.createOrderUrl = config?.createOrderUrl ?? process.env.PAYMENT_GATEWAY_CREATE_ORDER_URL?.trim();
    this.verifyStatusUrl = config?.verifyStatusUrl ?? process.env.PAYMENT_GATEWAY_VERIFY_URL?.trim();
    this.apiKey = config?.apiKey ?? process.env.PAYMENT_GATEWAY_API_KEY?.trim();
    this.apiSecret = config?.apiSecret ?? process.env.PAYMENT_GATEWAY_API_SECRET?.trim();
    this.webhookSecret = config?.webhookSecret;
  }

  isEnabled(): boolean {
    return this.mode !== 'disabled' && Boolean(this.createOrderUrl);
  }

  async createOrder(input: CreateGatewayOrderInput): Promise<CreateGatewayOrderResult> {
    if (!this.createOrderUrl) {
      return {
        accepted: false,
        outcome: 'disabled',
        httpStatus: 503,
        message: 'PAYMENT_GATEWAY_CREATE_ORDER_URL is not configured.',
      };
    }

    try {
      const response = await fetch(this.createOrderUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        signal: AbortSignal.timeout(GATEWAY_HTTP_TIMEOUT_MS),
        body: JSON.stringify({
          orderId: input.trackingOrderId,
          amount: input.amountInRupees,
          currency: input.currency,
          customerEmail: input.studentEmail || undefined,
          customerPhone: input.studentPhone || undefined,
          customerName: input.studentName || undefined,
          description: input.description,
          metadata: {
            paymentId: input.paymentId,
            trackingOrderId: input.trackingOrderId,
            feeId: input.feeId,
            ...(input.metadata || {}),
          },
        }),
      });

      const isDefinitiveRejection = (DEFINITIVE_REJECTION_STATUS_CODES as readonly number[]).includes(
        response.status
      );

      if (!response.ok) {
        let errPayload: Record<string, unknown> = {};
        try {
          errPayload = (await response.json()) as Record<string, unknown>;
        } catch {
          errPayload = {};
        }
        return {
          accepted: false,
          outcome: isDefinitiveRejection ? 'definitive_rejection' : 'ambiguous',
          httpStatus: response.status,
          message:
            typeof errPayload.message === 'string'
              ? errPayload.message
              : `Gateway returned HTTP ${response.status}`,
        };
      }

      const data = (await response.json()) as Record<string, unknown>;
      return {
        accepted: true,
        outcome: 'created',
        httpStatus: response.status,
        providerOrderId: String(data.orderId || data.order_id || input.trackingOrderId),
        paymentLink: (data.paymentLink || data.payment_link || data.checkoutUrl || null) as string | null,
        checkoutSession: data,
      };
    } catch (err: unknown) {
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      return {
        accepted: false,
        outcome: 'ambiguous',
        httpStatus: isTimeout ? 408 : 504,
        message: isTimeout
          ? 'Gateway order request timed out; reservation retained for reconciliation'
          : 'Gateway request failed due to network uncertainty',
      };
    }
  }

  async verifyPayment(input: VerifyGatewayOrderInput): Promise<VerifyGatewayPaymentResult> {
    if (!this.verifyStatusUrl || !this.apiKey) {
      return {
        verified: false,
        status: 'unconfigured',
        providerOrderId: input.orderId,
        signatureValid: false,
        reason: 'Payment verification status endpoint or API key is not configured.',
      };
    }

    let signatureValid = false;

    if (this.apiSecret) {
      if (!input.signature || !input.signature.trim() || !input.paymentId || !input.paymentId.trim()) {
        return {
          verified: false,
          status: 'failed',
          providerOrderId: input.orderId,
          providerPaymentId: input.paymentId || undefined,
          signatureValid: false,
          reason: 'Missing required payment signature or payment identifier',
        };
      }

      signatureValid = verifyHmacSha256Hex(
        `${input.orderId}|${input.paymentId}`,
        input.signature,
        this.apiSecret
      );
      if (!signatureValid) {
        return {
          verified: false,
          status: 'failed',
          providerOrderId: input.orderId,
          providerPaymentId: input.paymentId,
          signatureValid: false,
          reason: 'Invalid cryptographic payment signature',
        };
      }
    }

    try {
      const targetUrl = `${this.verifyStatusUrl.replace(/\/$/, '')}/${encodeURIComponent(input.orderId)}`;
      const response = await fetch(targetUrl, {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        signal: AbortSignal.timeout(GATEWAY_HTTP_TIMEOUT_MS),
      });

      if (!response.ok) {
        return {
          verified: false,
          status: 'pending',
          providerOrderId: input.orderId,
          signatureValid,
          reason: `Gateway status check returned HTTP ${response.status}; settlement remains pending confirmation.`,
        };
      }

      const data = (await response.json()) as Record<string, unknown>;
      const providerOrderId = String(data.orderId || data.order_id || input.orderId).trim();
      if (providerOrderId !== input.orderId) {
        return {
          verified: false,
          status: 'mismatch',
          providerOrderId: input.orderId,
          signatureValid,
          reason: `Gateway order ID (${providerOrderId}) does not match reservation (${input.orderId})`,
        };
      }

      const rawStatus = String(data.status || '').toUpperCase();
      const currency = String(data.currency || '').toUpperCase();
      const amount = Number(data.amount ?? data.amount_in_rupees);
      const authoritativePaymentId = String(
        data.paymentId || data.payment_id || data.transaction_id || ''
      ).trim();

      if (['SUCCESS', 'PAID', 'COMPLETED', 'CAPTURED'].includes(rawStatus)) {
        if (!authoritativePaymentId) {
          return {
            verified: false,
            status: 'pending',
            providerOrderId: input.orderId,
            signatureValid,
            reason: 'Gateway captured response missing authoritative payment identifier',
          };
        }
        if (input.paymentId && input.paymentId.trim() !== authoritativePaymentId) {
          return {
            verified: false,
            status: 'mismatch',
            providerOrderId: input.orderId,
            signatureValid,
            reason: 'Client payment ID does not match authoritative gateway payment ID',
          };
        }
        if (currency !== 'INR') {
          return {
            verified: false,
            status: 'mismatch',
            providerOrderId: input.orderId,
            currency,
            signatureValid,
            reason: `Invalid gateway currency: expected INR, got ${currency || 'unknown'}`,
          };
        }
        if (!Number.isFinite(amount) || Math.abs(amount - input.expectedAmountInRupees) > 0.01) {
          return {
            verified: false,
            status: 'mismatch',
            providerOrderId: input.orderId,
            capturedAmountRupees: amount,
            currency,
            signatureValid,
            reason: `Captured amount (${amount}) does not match expected rent balance (${input.expectedAmountInRupees})`,
          };
        }
        return {
          verified: true,
          status: 'captured',
          providerOrderId: input.orderId,
          providerPaymentId: authoritativePaymentId,
          capturedAmountRupees: amount,
          currency,
          signatureValid: this.apiSecret ? signatureValid : true,
        };
      }

      if (['FAILED', 'CANCELLED'].includes(rawStatus)) {
        return {
          verified: false,
          status: 'failed',
          providerOrderId: input.orderId,
          providerPaymentId: authoritativePaymentId || undefined,
          signatureValid: this.apiSecret ? signatureValid : true,
          reason: `Gateway reported payment status ${rawStatus}`,
        };
      }

      return {
        verified: false,
        status: 'pending',
        providerOrderId: input.orderId,
        signatureValid,
        reason: `Gateway reported non-final status ${rawStatus || 'PENDING'}`,
      };
    } catch (err: unknown) {
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      return {
        verified: false,
        status: 'pending',
        providerOrderId: input.orderId,
        signatureValid,
        reason: isTimeout
          ? 'Gateway status verification timed out; settlement remains pending confirmation.'
          : 'Unable to reach gateway status API; settlement remains pending confirmation.',
      };
    }
  }

  parseAndVerifyWebhook(
    rawBody: string,
    headers: Headers | Record<string, string | undefined>
  ): ParsedWebhookEvent {
    return parseStandardWebhookEvent(rawBody, headers, this.webhookSecret);
  }
}

export function resolvePaymentGatewayAdapter(): PaymentGatewayAdapter {
  const enabled = process.env.PAYMENT_GATEWAY_ENABLED?.trim().toLowerCase() === 'true';
  const configuredProvider = process.env.PAYMENT_GATEWAY_PROVIDER?.trim().toLowerCase();

  if (!enabled || !configuredProvider || configuredProvider === 'disabled' || configuredProvider === 'none') {
    return new DisabledPaymentGatewayAdapter();
  }

  const httpAdapter = new ConfigurableWebhookHttpAdapter({
    providerId: configuredProvider,
  });

  if (!httpAdapter.isEnabled()) {
    return new DisabledPaymentGatewayAdapter();
  }

  return httpAdapter;
}
