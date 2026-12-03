export type PaymentGatewayMode = 'disabled' | 'sandbox' | 'live';

export type PaymentPurpose = 'hostel_fee';

export interface CreateGatewayOrderInput {
  paymentId: string;
  trackingOrderId: string;
  feeId: string;
  amountInRupees: number;
  currency: 'INR';
  studentEmail?: string | null;
  studentPhone?: string | null;
  studentName?: string | null;
  description: string;
  metadata?: Record<string, string | number | null | undefined>;
}

export interface CreateGatewayOrderResult {
  accepted: boolean;
  outcome: 'created' | 'definitive_rejection' | 'ambiguous' | 'disabled';
  providerOrderId?: string;
  paymentLink?: string | null;
  checkoutSession?: Record<string, unknown>;
  httpStatus?: number;
  message?: string;
}

export interface VerifyGatewayOrderInput {
  orderId: string;
  paymentId?: string | null;
  signature?: string | null;
  expectedAmountInRupees: number;
}

export type GatewayCaptureStatus =
  | 'captured'
  | 'pending'
  | 'failed'
  | 'unconfigured'
  | 'mismatch';

export interface VerifyGatewayPaymentResult {
  verified: boolean;
  status: GatewayCaptureStatus;
  providerOrderId: string;
  providerPaymentId?: string;
  capturedAmountRupees?: number;
  currency?: string;
  signatureValid: boolean;
  reason?: string;
}

export interface ParsedWebhookEvent {
  signatureValid: boolean;
  missingSignature: boolean;
  secretConfigured: boolean;
  providerEventId?: string;
  eventType: 'payment.captured' | 'payment.failed' | 'unknown';
  orderId?: string;
  fallbackPaymentId?: string;
  fallbackTrackingOrderId?: string;
  providerPaymentId?: string;
  capturedAmountRupees?: number;
  currency?: string;
  signature?: string;
  error?: string;
}

export interface PaymentGatewayAdapter {
  readonly providerId: string;
  readonly mode: PaymentGatewayMode;
  isEnabled(): boolean;
  createOrder(input: CreateGatewayOrderInput): Promise<CreateGatewayOrderResult>;
  verifyPayment(input: VerifyGatewayOrderInput): Promise<VerifyGatewayPaymentResult>;
  parseAndVerifyWebhook(
    rawBody: string,
    headers: Headers | Record<string, string | undefined>
  ): ParsedWebhookEvent;
}
