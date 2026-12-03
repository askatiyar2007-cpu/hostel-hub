import { describe, test, expect, vi, beforeEach } from 'vitest';
import { createHmac } from 'crypto';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

// Mock lib/supabase/server
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => ({
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: new Error('No session') })
    },
    from: vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: null, error: null })
    }))
  })),
  supabaseServer: {
    from: vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: null, error: null }),
      update: vi.fn().mockReturnThis()
    }))
  }
}));

// Mock @supabase/ssr for middleware
vi.mock('@supabase/ssr', () => ({
  createServerClient: vi.fn(() => ({
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: new Error('No user session') })
    },
    rpc: vi.fn().mockResolvedValue({ data: null, error: null })
  }))
}));

import { POST as createOrderPOST } from '../app/api/payments/create-order/route';
import { POST as verifyPOST } from '../app/api/payments/verify/route';
import { POST as webhookPOST } from '../app/api/payments/webhook/route';
import { handlePaymentWebhook, handleVerifyPayment } from '../lib/payments/handlers';
import { parseStandardWebhookEvent } from '../lib/payments/adapter';
import type { PaymentGatewayAdapter } from '../lib/payments/types';
import { supabaseServer } from '../lib/supabase/server';
import { middleware } from '../middleware';

describe('P0/P1 Security Lockdown Verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://mock-supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'mock-anon-key';
    delete process.env.PAYMENT_GATEWAY_ENABLED;
    delete process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET;
    delete process.env.PAYMENT_WEBHOOK_SECRET;
    process.env.KNITPAY_WEBHOOK_SECRET = 'test_secret_key_12345';
  });

  describe('P0-1: Middleware Route Protection', () => {
    test('blocks unauthenticated access to /owner/dashboard and redirects to /auth/login', async () => {
      const req = new NextRequest('http://localhost:3000/owner/dashboard');
      const res = await middleware(req);
      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe('http://localhost:3000/auth/login');
    });

    test('blocks unauthenticated access to /student/dashboard and redirects to /auth/login', async () => {
      const req = new NextRequest('http://localhost:3000/student/dashboard');
      const res = await middleware(req);
      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe('http://localhost:3000/auth/login');
    });

    test('blocks unauthenticated access to /admin/dashboard and redirects to /auth/login', async () => {
      const req = new NextRequest('http://localhost:3000/admin/dashboard');
      const res = await middleware(req);
      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe('http://localhost:3000/auth/login');
    });

    test('blocks unauthenticated access to /parent/dashboard and redirects to /auth/login', async () => {
      const req = new NextRequest('http://localhost:3000/parent/dashboard');
      const res = await middleware(req);
      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe('http://localhost:3000/auth/login');
    });

    test('allows public access to landing page / without redirecting to login', async () => {
      const req = new NextRequest('http://localhost:3000/');
      const res = await middleware(req);
      expect(res.status).toBe(200);
      expect(res.headers.get('location')).toBeNull();
    });

    test('allows public access to /find-hostel without redirecting to login', async () => {
      const req = new NextRequest('http://localhost:3000/find-hostel');
      const res = await middleware(req);
      expect(res.status).toBe(200);
      expect(res.headers.get('location')).toBeNull();
    });
  });

  describe('P1 & P0-5: Payment Authorization & Verification', () => {
    test('P1: /api/payments/create-order rejects unauthenticated callers', async () => {
      const req = new NextRequest('http://localhost:3000/api/payments/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fee_id: '00000000-0000-0000-0000-000000000001',
          amount: 5000,
          purpose: 'hostel_fee'
        })
      });
      const res = await createOrderPOST(req);
      expect(res.status).toBe(401);
      const json = await res.json();
      expect(json.error).toMatch(/Authentication required|Unauthorized/i);
    });

    test('P0-5: /api/payments/verify rejects unauthenticated callers', async () => {
      const req = new NextRequest('http://localhost:3000/api/payments/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          order_id: 'order_123',
          payment_id: 'pay_123',
          signature: 'mock_signature'
        })
      });
      const res = await verifyPOST(req);
      expect(res.status).toBe(401);
      const json = await res.json();
      expect(json.error).toMatch(/Authentication required|Unauthorized/i);
    });
  });

  describe('P0-4: Payment Webhook Cryptographic Verification & Fail-Closed Gateway Behavior', () => {
    function makeEnabledTestAdapter(overrides: Partial<PaymentGatewayAdapter> = {}): PaymentGatewayAdapter {
      return {
        providerId: 'test_sandbox',
        mode: 'sandbox',
        isEnabled: () => true,
        createOrder: async (input) => ({
          accepted: true,
          outcome: 'created',
          providerOrderId: `ext_${input.trackingOrderId}`,
        }),
        verifyPayment: async (input) => ({
          verified: false,
          status: 'failed',
          providerOrderId: input.orderId,
          signatureValid: false,
          reason: 'Invalid payment signature',
        }),
        parseAndVerifyWebhook: parseStandardWebhookEvent,
        ...overrides,
      };
    }

    test('disabled gateway fails closed with 503 before signature parsing or DB lookup (missing header)', async () => {
      const fromSpy = vi.mocked(supabaseServer.from);
      const req = new NextRequest('http://localhost:3000/api/payments/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          order_id: 'order_123',
          status: 'SUCCESS'
        })
      });
      const res = await webhookPOST(req);
      expect(res.status).toBe(503);
      const json = await res.json();
      expect(json.gateway_enabled).toBe(false);
      expect(fromSpy).not.toHaveBeenCalled();
    });

    test('disabled gateway fails closed with 503 without parsing legacy signature headers or touching DB', async () => {
      const fromSpy = vi.mocked(supabaseServer.from);
      const req = new NextRequest('http://localhost:3000/api/payments/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-knitpay-signature': '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
        },
        body: JSON.stringify({
          order_id: 'order_123',
          status: 'SUCCESS'
        })
      });
      const res = await webhookPOST(req);
      expect(res.status).toBe(503);
      const json = await res.json();
      expect(json.gateway_enabled).toBe(false);
      expect(fromSpy).not.toHaveBeenCalled();
    });

    test('enabled gateway enforces dedicated webhook HMAC verification, blocks client-verify poisoning, and settles via signed webhook', async () => {
      const webhookSecret = 'dedicated_webhook_secret_only';
      process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET = webhookSecret;
      process.env.PAYMENT_GATEWAY_API_SECRET = 'separate_api_secret_must_not_verify_webhook';

      const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
      const mockServiceDb = {
        rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
          rpcCalls.push({ fn, args });
          return {
            data: {
              success: true,
              already_processed: false,
              overpayment_detected: false,
              payment_id: 'pay-row-1',
              fee_id: 'fee-row-1',
              hostel_id: 'hostel-1',
              student_id: 'stu-1',
              month_year: '2026-12',
            },
            error: null,
          };
        }),
        from: vi.fn((table: string) => {
          if (table === 'profiles') {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: { id: 'prof-1', user_id: 'user-1', full_name: 'Test Student' },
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
                    data: { id: 'stu-1', profile_id: 'prof-1', profiles: { full_name: 'Test Student' } },
                    error: null,
                  }),
                }),
              }),
            };
          }
          if (table === 'payments') {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: 'pay-row-1',
                      student_fees_id: 'fee-row-1',
                      fee_id: 'fee-row-1',
                      student_id: 'stu-1',
                      hostel_id: 'hostel-1',
                      amount: 5000,
                      amount_paid: 5000,
                      payment_mode: 'gateway',
                      payment_status: 'pending',
                      status: 'pending',
                      gateway_order_id: 'order_sec_1',
                    },
                    error: null,
                  }),
                }),
              }),
            };
          }
          if (table === 'hostels') {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: { owner_id: 'owner-1', name: 'Test Hostel' }, error: null }),
                }),
              }),
            };
          }
          if (table === 'notifications') {
            return {
              insert: async () => ({ data: null, error: null }),
            };
          }
          return {};
        }),
      };

      // 1. Missing signature when enabled -> 401 and zero DB queries
      const missingSigRes = await handlePaymentWebhook(
        new NextRequest('http://localhost:3000/api/payments/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: 'order_sec_1', status: 'SUCCESS' }),
        }),
        {
          getAdapter: () => makeEnabledTestAdapter(),
          getServiceClient: () => mockServiceDb as unknown as SupabaseClient,
          isProduction: () => false,
        }
      );
      expect(missingSigRes.status).toBe(401);
      expect(mockServiceDb.from).not.toHaveBeenCalled();

      // 2. Forged signature / API secret fallback rejected -> 401 and zero DB queries
      const payload = JSON.stringify({
        event_id: 'evt_sec_1',
        status: 'SUCCESS',
        orderId: 'order_sec_1',
        paymentId: 'pg_pay_1',
        amount: 5000,
        currency: 'INR',
      });
      const forgedWithApiSecret = createHmac('sha256', 'separate_api_secret_must_not_verify_webhook')
        .update(payload)
        .digest('hex');
      const invalidSigRes = await handlePaymentWebhook(
        new NextRequest('http://localhost:3000/api/payments/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-payment-signature': forgedWithApiSecret },
          body: payload,
        }),
        {
          getAdapter: () => makeEnabledTestAdapter(),
          getServiceClient: () => mockServiceDb as unknown as SupabaseClient,
          isProduction: () => false,
        }
      );
      expect(invalidSigRes.status).toBe(401);
      expect(mockServiceDb.from).not.toHaveBeenCalled();

      // 3. Invalid client proof in handleVerifyPayment cannot poison pending reservation
      const badVerifyRes = await handleVerifyPayment(
        new NextRequest('http://localhost:3000/api/payments/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ order_id: 'order_sec_1', payment_id: 'pg_bad', signature: 'bad' }),
        }),
        {
          getAuthUser: async () => ({ id: 'user-1' }),
          getAdapter: () => makeEnabledTestAdapter(),
          getServiceClient: () => mockServiceDb as unknown as SupabaseClient,
        }
      );
      expect(badVerifyRes.status).toBe(400);
      expect(rpcCalls.some((c) => c.fn === 'fail_gateway_payment')).toBe(false);

      // 4. Subsequent signed webhook succeeds and calls confirm_gateway_payment
      const validSig = createHmac('sha256', webhookSecret).update(payload).digest('hex');
      const validWebhookRes = await handlePaymentWebhook(
        new NextRequest('http://localhost:3000/api/payments/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-payment-signature': validSig },
          body: payload,
        }),
        {
          getAdapter: () => makeEnabledTestAdapter(),
          getServiceClient: () => mockServiceDb as unknown as SupabaseClient,
          isProduction: () => false,
        }
      );
      expect(validWebhookRes.status).toBe(200);
      expect(rpcCalls.some((c) => c.fn === 'confirm_gateway_payment')).toBe(true);
    });
  });
});
