import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createHmac } from 'crypto';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  handleCreateOrder,
  handleVerifyPayment,
  handlePaymentWebhook,
} from '@/lib/payments/handlers';
import {
  ConfigurableWebhookHttpAdapter,
  DisabledPaymentGatewayAdapter,
  parseStandardWebhookEvent,
} from '@/lib/payments/adapter';
import { getPaymentServiceClient, PaymentServiceConfigError } from '@/lib/payments/service-client';
import type { PaymentGatewayAdapter } from '@/lib/payments/types';

/**
 * StayKosh Payment Gateway Phase 1 — Route Handler & Adapter Unit Tests
 *
 * ENVIRONMENT & FIDELITY CLASSIFICATION:
 * - Test Type: [MOCKED / UNIT]
 * - Exercises real NextRequest / NextResponse handlers (`handleCreateOrder`,
 *   `handleVerifyPayment`, `handlePaymentWebhook`), real crypto HMAC verification,
 *   and mocked Supabase service-role DB / adapter stubs via dependency injection.
 */

const FEE_ID = '11111111-1111-4111-8111-111111111111';
const STUDENT_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const PAYMENT_ID = '44444444-4444-4444-8444-444444444444';

function buildMockServiceClient(options: {
  fee?: Record<string, unknown> | null;
  existingPayments?: Record<string, unknown>[];
  paymentLookup?: Record<string, unknown> | null;
  onRpc?: (fnName: string, args: Record<string, unknown>) => { data: unknown; error: { message: string } | null };
}) {
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const notificationsInserted: Array<Record<string, unknown>> = [];

  const client = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      if (options.onRpc) return options.onRpc(fn, args);
      return { data: { success: true, payment_id: PAYMENT_ID, fee_id: FEE_ID }, error: null };
    }),
    from: vi.fn((table: string) => {
      if (table === 'profiles') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: 'prof-1', user_id: USER_ID, full_name: 'Test Student', email: 'test@example.com' },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'students') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: STUDENT_ID, profile_id: 'prof-1', phone_number: '9999999999', profiles: { full_name: 'Test Student' } },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'student_fees') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: options.fee ?? null,
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'payments') {
        return {
          select: () => ({
            or: async () => ({
              data: options.existingPayments ?? [],
              error: null,
            }),
            eq: (col: string, val: string) => ({
              maybeSingle: async () => {
                const match =
                  options.paymentLookup &&
                  ((col === 'gateway_order_id' && options.paymentLookup.gateway_order_id === val) ||
                    (col === 'reference_number' && options.paymentLookup.reference_number === val) ||
                    (col === 'id' && options.paymentLookup.id === val))
                    ? options.paymentLookup
                    : null;
                return { data: match, error: null };
              },
            }),
          }),
        };
      }
      if (table === 'hostels') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { owner_id: 'owner-user-1', name: 'Test Hostel' },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'notifications') {
        return {
          insert: async (row: Record<string, unknown>) => {
            notificationsInserted.push(row);
            return { data: row, error: null };
          },
        };
      }
      return {};
    }),
    _rpcCalls: rpcCalls,
    _notificationsInserted: notificationsInserted,
  };

  return client;
}

function makeEnabledAdapter(overrides: Partial<PaymentGatewayAdapter> = {}): PaymentGatewayAdapter {
  return {
    providerId: 'mock_sandbox',
    mode: 'sandbox',
    isEnabled: () => true,
    createOrder: async (input) => ({
      accepted: true,
      outcome: 'created',
      providerOrderId: `ext_${input.trackingOrderId}`,
      paymentLink: 'https://sandbox.example.invalid/pay',
    }),
    verifyPayment: async (input) => ({
      verified: true,
      status: 'captured',
      providerOrderId: input.orderId,
      providerPaymentId: input.paymentId || 'pay_cap_123',
      capturedAmountRupees: input.expectedAmountInRupees,
      currency: 'INR',
      signatureValid: true,
    }),
    parseAndVerifyWebhook: parseStandardWebhookEvent,
    ...overrides,
  };
}

describe('Payment Gateway Phase 1 — API Handlers & Service Client [MOCKED / UNIT]', () => {
  const webhookSecret = 'phase1_unit_webhook_secret';

  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://mock.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'mock-anon';
    process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET = webhookSecret;
  });

  it('fails closed when SUPABASE_SERVICE_ROLE_KEY is missing or equals anon key (no anon fallback)', () => {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect(() => getPaymentServiceClient()).toThrow(PaymentServiceConfigError);

    process.env.SUPABASE_SERVICE_ROLE_KEY = '   ';
    expect(() => getPaymentServiceClient()).toThrow(PaymentServiceConfigError);

    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-anon';
    expect(() => getPaymentServiceClient()).toThrow(PaymentServiceConfigError);
  });

  it('keeps online gateway disabled by default (503) without creating pending DB orders', async () => {
    const rpcMock = vi.fn();
    const req = new NextRequest('http://localhost:3000/api/payments/create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fee_id: FEE_ID, amount: 5000, purpose: 'hostel_fee' }),
    });

    const res = await handleCreateOrder(req, {
      getAuthUser: async () => ({ id: USER_ID, email: 'test@example.com' }),
      getAdapter: () => new DisabledPaymentGatewayAdapter(),
      getServiceClient: () => ({ rpc: rpcMock } as unknown as SupabaseClient),
    });

    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.gateway_enabled).toBe(false);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('rejects electricity-inflated client amounts and computes authoritative rent-only balance from student_fees', async () => {
    const mockDb = buildMockServiceClient({
      fee: {
        id: FEE_ID,
        student_id: STUDENT_ID,
        allocation_id: 'alloc-1',
        hostel_id: 'hostel-1',
        month_year: '2026-12',
        amount_due: 5000,
        amount: 5000,
        status: 'pending',
        due_date: '2026-12-15',
      },
      existingPayments: [],
    });

    // Student attempts to pay ₹6,250 (₹5,000 rent + ₹1,250 separate electricity)
    const inflatedReq = new NextRequest('http://localhost:3000/api/payments/create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fee_id: FEE_ID, amount: 6250, purpose: 'hostel_fee' }),
    });

    const rejectedRes = await handleCreateOrder(inflatedReq, {
      getAuthUser: async () => ({ id: USER_ID }),
      getAdapter: () => makeEnabledAdapter(),
      getServiceClient: () => mockDb as unknown as SupabaseClient,
    });
    expect(rejectedRes.status).toBe(400);
    const rejectedJson = await rejectedRes.json();
    expect(rejectedJson.expected_rent_balance).toBe(5000);
    expect(mockDb._rpcCalls.length).toBe(0);

    // Non-hostel_fee purpose rejected upfront
    const elecPurposeReq = new NextRequest('http://localhost:3000/api/payments/create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fee_id: FEE_ID, amount: 1250, purpose: 'electricity' }),
    });
    const purposeRes = await handleCreateOrder(elecPurposeReq, {
      getAuthUser: async () => ({ id: USER_ID }),
      getAdapter: () => makeEnabledAdapter(),
      getServiceClient: () => mockDb as unknown as SupabaseClient,
    });
    expect(purposeRes.status).toBe(400);

    // Valid rent-only request succeeds and reserves authoritative ₹5,000
    const validReq = new NextRequest('http://localhost:3000/api/payments/create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fee_id: FEE_ID, amount: 5000, purpose: 'hostel_fee' }),
    });
    const okRes = await handleCreateOrder(validReq, {
      getAuthUser: async () => ({ id: USER_ID }),
      getAdapter: () => makeEnabledAdapter(),
      getServiceClient: () => mockDb as unknown as SupabaseClient,
    });
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.amount).toBe(5000);
    expect(okJson.currency).toBe('INR');
    expect(mockDb._rpcCalls[0].fn).toBe('create_gateway_payment_order');
    expect(mockDb._rpcCalls[0].args.p_amount).toBe(5000);
    expect(mockDb._rpcCalls[1].fn).toBe('attach_gateway_order_reference');
  });

  it('rejects cancelled fees, paid fees, and active pending/manual conflicts in create-order', async () => {
    const cancelledDb = buildMockServiceClient({
      fee: {
        id: FEE_ID,
        student_id: STUDENT_ID,
        hostel_id: 'hostel-1',
        month_year: '2026-12',
        amount_due: 5000,
        status: 'cancelled',
      },
    });
    const reqCancelled = new NextRequest('http://localhost:3000/api/payments/create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fee_id: FEE_ID, purpose: 'hostel_fee' }),
    });
    expect(
      (
        await handleCreateOrder(reqCancelled, {
          getAuthUser: async () => ({ id: USER_ID }),
          getAdapter: () => makeEnabledAdapter(),
          getServiceClient: () => cancelledDb as unknown as SupabaseClient,
        })
      ).status
    ).toBe(400);

    const conflictDb = buildMockServiceClient({
      fee: {
        id: FEE_ID,
        student_id: STUDENT_ID,
        hostel_id: 'hostel-1',
        month_year: '2026-12',
        amount_due: 5000,
        status: 'pending',
      },
      onRpc: (fn) => {
        if (fn === 'create_gateway_payment_order') {
          return {
            data: {
              success: false,
              conflict_type: 'manual_pending_verification',
              error: 'A manual payment proof submission is already pending verification for this fee',
            },
            error: null,
          };
        }
        return { data: { success: true }, error: null };
      },
    });
    const reqConflict = new NextRequest('http://localhost:3000/api/payments/create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fee_id: FEE_ID, purpose: 'hostel_fee' }),
    });
    const conflictRes = await handleCreateOrder(reqConflict, {
      getAuthUser: async () => ({ id: USER_ID }),
      getAdapter: () => makeEnabledAdapter(),
      getServiceClient: () => conflictDb as unknown as SupabaseClient,
    });
    expect(conflictRes.status).toBe(409);
  });

  it('rejects verify currency/amount tampering and triggers fail_gateway_payment RPC only', async () => {
    const mockDb = buildMockServiceClient({
      paymentLookup: {
        id: PAYMENT_ID,
        student_fees_id: FEE_ID,
        fee_id: FEE_ID,
        student_id: STUDENT_ID,
        amount: 5000,
        amount_paid: 5000,
        payment_mode: 'gateway',
        payment_status: 'pending',
        status: 'pending',
        gateway_order_id: 'order_tamper_1',
      },
    });

    const req = new NextRequest('http://localhost:3000/api/payments/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: 'order_tamper_1', payment_id: 'pay_1', signature: 'sig_1' }),
    });

    const mismatchRes = await handleVerifyPayment(req, {
      getAuthUser: async () => ({ id: USER_ID }),
      getAdapter: () =>
        makeEnabledAdapter({
          verifyPayment: async () => ({
            verified: true,
            status: 'captured',
            providerOrderId: 'order_tamper_1',
            providerPaymentId: 'pay_1',
            capturedAmountRupees: 100, // tampered!
            currency: 'INR',
            signatureValid: true,
          }),
        }),
      getServiceClient: () => mockDb as unknown as SupabaseClient,
    });

    expect(mismatchRes.status).toBe(400);
    expect(mockDb._rpcCalls[0].fn).toBe('fail_gateway_payment');
  });

  it('handles webhook recovery via fallback metadata, idempotency, and notification using month_year', async () => {
    const payload = JSON.stringify({
      event_id: 'evt_recovery_001',
      status: 'SUCCESS',
      orderId: 'ext_new_order_999',
      paymentId: 'pay_ext_999',
      amount: 5000,
      currency: 'INR',
      metadata: {
        paymentId: PAYMENT_ID,
        trackingOrderId: 'order_local_123',
      },
    });
    const sig = createHmac('sha256', webhookSecret).update(payload).digest('hex');

    const mockDb = buildMockServiceClient({
      paymentLookup: {
        id: PAYMENT_ID,
        student_fees_id: FEE_ID,
        fee_id: FEE_ID,
        student_id: STUDENT_ID,
        hostel_id: 'hostel-1',
        amount: 5000,
        amount_paid: 5000,
        payment_mode: 'gateway',
        payment_status: 'pending',
        status: 'pending',
        gateway_order_id: 'order_local_123',
        reference_number: 'order_local_123',
      },
      onRpc: (fn) => {
        if (fn === 'confirm_gateway_payment') {
          return {
            data: {
              success: true,
              already_processed: false,
              overpayment_detected: false,
              payment_id: PAYMENT_ID,
              fee_id: FEE_ID,
              hostel_id: 'hostel-1',
              student_id: STUDENT_ID,
              month_year: '2026-12',
            },
            error: null,
          };
        }
        return { data: { success: true }, error: null };
      },
    });

    const req = new NextRequest('http://localhost:3000/api/payments/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-payment-signature': sig,
      },
      body: payload,
    });

    const res = await handlePaymentWebhook(req, {
      getAdapter: () => makeEnabledAdapter(),
      getServiceClient: () => mockDb as unknown as SupabaseClient,
      isProduction: () => false,
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.received).toBe(true);
    expect(mockDb._rpcCalls.map((c: { fn: string }) => c.fn)).toContain('attach_gateway_order_reference');
    expect(mockDb._rpcCalls.map((c: { fn: string }) => c.fn)).toContain('confirm_gateway_payment');
    expect(mockDb._notificationsInserted[0].message).toContain('(2026-12)');
  });

  it('returns idempotent already_processed without mutation on repeated completed webhook', async () => {
    const payload = JSON.stringify({
      event_id: 'evt_repeat_001',
      status: 'SUCCESS',
      orderId: 'order_done_1',
      paymentId: 'pay_done_1',
      amount: 5000,
      currency: 'INR',
    });
    const sig = createHmac('sha256', webhookSecret).update(payload).digest('hex');

    const mockDb = buildMockServiceClient({
      paymentLookup: {
        id: PAYMENT_ID,
        student_fees_id: FEE_ID,
        student_id: STUDENT_ID,
        amount: 5000,
        amount_paid: 5000,
        payment_mode: 'gateway',
        payment_status: 'completed',
        status: 'completed',
        gateway_order_id: 'order_done_1',
      },
    });

    const req = new NextRequest('http://localhost:3000/api/payments/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-signature': sig,
      },
      body: payload,
    });

    const res = await handlePaymentWebhook(req, {
      getAdapter: () => makeEnabledAdapter(),
      getServiceClient: () => mockDb as unknown as SupabaseClient,
      isProduction: () => false,
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.already_processed).toBe(true);
    expect(mockDb._rpcCalls.length).toBe(0);
  });

  // =========================================================================
  // Phase 1.5 Security Stabilization Tests (SEC-01, SEC-02, SEC-03)
  // =========================================================================

  it('SEC-01: webhook fails closed with HTTP 503 when gateway is disabled, without verifying signatures or hitting DB', async () => {
    const rpcSpy = vi.fn();
    const disabledAdapter = new DisabledPaymentGatewayAdapter();
    expect(disabledAdapter.parseAndVerifyWebhook().signatureValid).toBe(false);
    expect(disabledAdapter.parseAndVerifyWebhook().secretConfigured).toBe(false);

    const req = new NextRequest('http://localhost:3000/api/payments/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'SUCCESS', orderId: 'ord_1' }),
    });

    const res = await handlePaymentWebhook(req, {
      getAdapter: () => disabledAdapter,
      getServiceClient: () => ({ rpc: rpcSpy } as unknown as SupabaseClient),
      isProduction: () => false,
    });

    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.gateway_enabled).toBe(false);
    expect(rpcSpy).not.toHaveBeenCalled();
  });

  it('SEC-01: webhook never accepts legacy KnitPay API/webhook secrets or x-knitpay-signature headers', () => {
    const prevGwWebhook = process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET;
    const prevWebhook = process.env.PAYMENT_WEBHOOK_SECRET;
    const prevKnitWebhook = process.env.KNITPAY_WEBHOOK_SECRET;
    const prevKnitApi = process.env.KNITPAY_API_SECRET;
    const prevGwApi = process.env.PAYMENT_GATEWAY_API_SECRET;

    try {
      delete process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET;
      delete process.env.PAYMENT_WEBHOOK_SECRET;
      process.env.KNITPAY_WEBHOOK_SECRET = 'legacy_knit_secret';
      process.env.KNITPAY_API_SECRET = 'legacy_knit_api';
      process.env.PAYMENT_GATEWAY_API_SECRET = 'gateway_api_secret_only';

      const body = JSON.stringify({ status: 'SUCCESS', orderId: 'order_1' });
      const apiSignedSig = createHmac('sha256', 'gateway_api_secret_only').update(body).digest('hex');

      const missingRes = parseStandardWebhookEvent(body, {
        'x-payment-signature': apiSignedSig,
      });
      expect(missingRes.secretConfigured).toBe(false);
      expect(missingRes.signatureValid).toBe(false);

      process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET = webhookSecret;
      const validWebhookSig = createHmac('sha256', webhookSecret).update(body).digest('hex');
      const legacyHeaderRes = parseStandardWebhookEvent(body, {
        'x-knitpay-signature': validWebhookSig,
      });
      expect(legacyHeaderRes.missingSignature).toBe(true);
      expect(legacyHeaderRes.signatureValid).toBe(false);
    } finally {
      if (prevGwWebhook === undefined) delete process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET;
      else process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET = prevGwWebhook;
      if (prevWebhook === undefined) delete process.env.PAYMENT_WEBHOOK_SECRET;
      else process.env.PAYMENT_WEBHOOK_SECRET = prevWebhook;
      if (prevKnitWebhook === undefined) delete process.env.KNITPAY_WEBHOOK_SECRET;
      else process.env.KNITPAY_WEBHOOK_SECRET = prevKnitWebhook;
      if (prevKnitApi === undefined) delete process.env.KNITPAY_API_SECRET;
      else process.env.KNITPAY_API_SECRET = prevKnitApi;
      if (prevGwApi === undefined) delete process.env.PAYMENT_GATEWAY_API_SECRET;
      else process.env.PAYMENT_GATEWAY_API_SECRET = prevGwApi;
    }
  });

  it('SEC-02: ConfigurableWebhookHttpAdapter never captures when verifyStatusUrl/apiKey are missing or upstream errors', async () => {
    const adapterWithoutVerifyUrl = new ConfigurableWebhookHttpAdapter({
      providerId: 'generic',
      mode: 'sandbox',
      createOrderUrl: 'https://gateway.example.invalid/orders',
      apiSecret: 'api_secret_123',
    });

    const validHmac = createHmac('sha256', 'api_secret_123').update('ord_1|pay_1').digest('hex');
    const unconfiguredResult = await adapterWithoutVerifyUrl.verifyPayment({
      orderId: 'ord_1',
      paymentId: 'pay_1',
      signature: validHmac,
      expectedAmountInRupees: 5000,
    });
    expect(unconfiguredResult.verified).toBe(false);
    expect(unconfiguredResult.status).toBe('unconfigured');

    const adapterWithServerCheck = new ConfigurableWebhookHttpAdapter({
      providerId: 'generic',
      mode: 'sandbox',
      createOrderUrl: 'https://gateway.example.invalid/orders',
      verifyStatusUrl: 'https://gateway.example.invalid/verify',
      apiKey: 'merchant_key_1',
      apiSecret: 'api_secret_123',
    });

    try {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Upstream Error' }), { status: 500 }))
      );
      const upstreamErrorResult = await adapterWithServerCheck.verifyPayment({
        orderId: 'ord_1',
        paymentId: 'pay_1',
        signature: validHmac,
        expectedAmountInRupees: 5000,
      });
      expect(upstreamErrorResult.verified).toBe(false);
      expect(upstreamErrorResult.status).toBe('pending');

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              status: 'SUCCESS',
              orderId: 'different_order',
              paymentId: 'pay_1',
              amount: 5000,
              currency: 'INR',
            }),
            { status: 200 }
          )
        )
      );
      const spoofedOrderResult = await adapterWithServerCheck.verifyPayment({
        orderId: 'ord_1',
        paymentId: 'pay_1',
        signature: validHmac,
        expectedAmountInRupees: 5000,
      });
      expect(spoofedOrderResult.verified).toBe(false);
      expect(spoofedOrderResult.status).toBe('mismatch');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('SEC-03: bad client proof never calls fail_gateway_payment so valid webhook can still settle', async () => {
    let failedInDb = false;
    let settledInDb = false;

    const mockDb = buildMockServiceClient({
      paymentLookup: {
        id: PAYMENT_ID,
        student_fees_id: FEE_ID,
        fee_id: FEE_ID,
        student_id: STUDENT_ID,
        hostel_id: 'hostel-1',
        amount: 5000,
        amount_paid: 5000,
        payment_mode: 'gateway',
        payment_status: 'pending',
        status: 'pending',
        gateway_order_id: 'order_race_001',
      },
      onRpc: (fn) => {
        if (fn === 'fail_gateway_payment') failedInDb = true;
        if (fn === 'confirm_gateway_payment') settledInDb = true;
        return {
          data: {
            success: true,
            payment_id: PAYMENT_ID,
            fee_id: FEE_ID,
            hostel_id: 'hostel-1',
            student_id: STUDENT_ID,
            month_year: '2026-12',
          },
          error: null,
        };
      },
    });

    const badVerifyReq = new NextRequest('http://localhost:3000/api/payments/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        order_id: 'order_race_001',
        payment_id: 'pay_bad',
        signature: 'forged_sig',
      }),
    });

    const verifyRes = await handleVerifyPayment(badVerifyReq, {
      getAuthUser: async () => ({ id: USER_ID }),
      getAdapter: () =>
        makeEnabledAdapter({
          verifyPayment: async () => ({
            verified: false,
            status: 'failed',
            providerOrderId: 'order_race_001',
            signatureValid: false,
            reason: 'Invalid payment signature',
          }),
        }),
      getServiceClient: () => mockDb as unknown as SupabaseClient,
    });

    expect(verifyRes.status).toBe(400);
    expect(failedInDb).toBe(false);
    expect(mockDb._rpcCalls.some((c) => c.fn === 'fail_gateway_payment')).toBe(false);

    // Subsequent authoritative signed webhook completes the order cleanly
    const webhookBody = JSON.stringify({
      event_id: 'evt_after_bad_verify',
      status: 'SUCCESS',
      orderId: 'order_race_001',
      paymentId: 'pay_real_001',
      amount: 5000,
      currency: 'INR',
    });
    const webhookSig = createHmac('sha256', webhookSecret).update(webhookBody).digest('hex');

    const webhookRes = await handlePaymentWebhook(
      new NextRequest('http://localhost:3000/api/payments/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-payment-signature': webhookSig },
        body: webhookBody,
      }),
      {
        getAdapter: () => makeEnabledAdapter(),
        getServiceClient: () => mockDb as unknown as SupabaseClient,
        isProduction: () => false,
      }
    );

    expect(webhookRes.status).toBe(200);
    expect(settledInDb).toBe(true);
  });

  it('rejects security deposit fees in handleCreateOrder without touching create_gateway_payment_order', async () => {
    const mockDb = buildMockServiceClient({
      fee: {
        id: FEE_ID,
        student_id: STUDENT_ID,
        allocation_id: 'alloc-1',
        hostel_id: 'hostel-1',
        month_year: 'deposit',
        amount_due: 10000,
        status: 'pending',
      },
    });

    const req = new NextRequest('http://localhost:3000/api/payments/create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fee_id: FEE_ID, purpose: 'hostel_fee' }),
    });

    const res = await handleCreateOrder(req, {
      getAuthUser: async () => ({ id: USER_ID }),
      getAdapter: () => makeEnabledAdapter(),
      getServiceClient: () => mockDb as unknown as SupabaseClient,
    });

    expect(res.status).toBe(400);
    expect(mockDb._rpcCalls.length).toBe(0);
  });

  it('SEC-03: sanitized 500 on PaymentServiceConfigError and definitive upstream failure calls fail_gateway_payment', async () => {
    const configErrReq = new NextRequest('http://localhost:3000/api/payments/create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fee_id: FEE_ID, purpose: 'hostel_fee' }),
    });
    const configRes = await handleCreateOrder(configErrReq, {
      getAuthUser: async () => ({ id: USER_ID }),
      getAdapter: () => makeEnabledAdapter(),
      getServiceClient: () => {
        throw new PaymentServiceConfigError('Missing SUPABASE_SERVICE_ROLE_KEY in environment');
      },
    });
    expect(configRes.status).toBe(500);
    const configJson = await configRes.json();
    expect(configJson.error).toBe('Server payment gateway configuration error');
    expect(configJson.error).not.toContain('SUPABASE_SERVICE_ROLE_KEY');

    const mockDb = buildMockServiceClient({
      paymentLookup: {
        id: PAYMENT_ID,
        student_fees_id: FEE_ID,
        fee_id: FEE_ID,
        student_id: STUDENT_ID,
        amount: 5000,
        amount_paid: 5000,
        payment_mode: 'gateway',
        payment_status: 'pending',
        status: 'pending',
        gateway_order_id: 'order_definitive_fail',
      },
    });
    const failRes = await handleVerifyPayment(
      new NextRequest('http://localhost:3000/api/payments/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: 'order_definitive_fail' }),
      }),
      {
        getAuthUser: async () => ({ id: USER_ID }),
        getAdapter: () =>
          makeEnabledAdapter({
            verifyPayment: async () => ({
              verified: false,
              status: 'failed',
              providerOrderId: 'order_definitive_fail',
              signatureValid: true,
              reason: 'Gateway reported payment status FAILED',
            }),
          }),
        getServiceClient: () => mockDb as unknown as SupabaseClient,
      }
    );
    expect(failRes.status).toBe(400);
    expect(mockDb._rpcCalls[0]?.fn).toBe('fail_gateway_payment');
  });
});
