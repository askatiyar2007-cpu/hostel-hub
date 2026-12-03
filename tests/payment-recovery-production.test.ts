import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import * as fs from 'fs';
import * as path from 'path';
import {
  hasActiveGatewayOrderReference,
  isManualPendingVerificationPayment,
} from '@/lib/payments/order-state';

const mockGetUser = vi.fn();
const mockFrom = vi.fn();
const mockCreateSignedUrl = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({
    auth: {
      getUser: (...args: unknown[]) => mockGetUser(...args),
    },
  }),
  supabaseServer: {
    from: (...args: unknown[]) => mockFrom(...args),
    storage: {
      from: () => ({
        createSignedUrl: (...args: unknown[]) => mockCreateSignedUrl(...args),
      }),
    },
  },
}));

describe('Production Recovery Compatibility & Private Receipt Signing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  });

  it('excludes legacy pre-2026-12-01 manual mock_order_* rows from active gateway locks', () => {
    expect(
      hasActiveGatewayOrderReference({
        payment_mode: 'manual',
        gateway_order_id: 'mock_order_u123',
        created_at: '2026-08-22T10:00:00Z',
      })
    ).toBe(false);

    expect(
      isManualPendingVerificationPayment({
        status: 'pending_verification',
        payment_status: 'pending_verification',
        payment_mode: 'manual',
        gateway_order_id: 'mock_order_u123',
        created_at: '2026-08-22T10:00:00Z',
      })
    ).toBe(true);
  });

  it('always treats payment_mode="gateway" or post-cutoff gateway_order_id as active gateway order', () => {
    expect(
      hasActiveGatewayOrderReference({
        payment_mode: 'gateway',
        gateway_order_id: 'mock_order_xyz',
        created_at: '2026-08-22T10:00:00Z',
      })
    ).toBe(true);

    expect(
      hasActiveGatewayOrderReference({
        payment_mode: 'manual',
        gateway_order_id: 'youpi_ord_123',
        created_at: '2026-12-02T10:00:00Z',
      })
    ).toBe(true);
  });

  it('verifies lib/payments/handlers.ts never selects non-existent students.phone_number', () => {
    const handlersCode = fs.readFileSync(
      path.resolve(__dirname, '..', 'lib', 'payments', 'handlers.ts'),
      'utf-8'
    );
    expect(handlersCode).not.toContain("select('id, profile_id, phone_number')");
  });

  it('enforces authorization on POST /api/payments/receipt-url and signs valid private receipts', async () => {
    const { POST } = await import('@/app/api/payments/receipt-url/route');

    mockGetUser.mockResolvedValue({ data: { user: { id: 'owner-1' } }, error: null });
    mockCreateSignedUrl.mockResolvedValue({
      data: { signedUrl: 'https://signed.example.com/receipt.png?token=abc' },
      error: null,
    });

    mockFrom.mockImplementation((table: string) => {
      if (table === 'payments') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: '11111111-1111-1111-1111-111111111111',
                  hostel_id: 'h-1',
                  student_id: 's-1',
                  student_fees_id: 'f-1',
                  fee_id: 'f-1',
                  notes:
                    'Paid [Receipt: https://proj.supabase.co/storage/v1/object/public/payments/receipts/s-1/f-1.png]',
                },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'profiles') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { id: 'prof-1', role: 'hostel_owner' }, error: null }),
            }),
          }),
        };
      }
      if (table === 'user_roles') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: null, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'hostels') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { owner_id: 'owner-1' }, error: null }),
            }),
          }),
        };
      }
      return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) };
    });

    const req = new NextRequest('http://localhost/api/payments/receipt-url', {
      method: 'POST',
      body: JSON.stringify({ paymentId: '11111111-1111-1111-1111-111111111111' }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.signedUrl).toBe('https://signed.example.com/receipt.png?token=abc');
    expect(mockCreateSignedUrl).toHaveBeenCalledWith('receipts/s-1/f-1.png', 3600);
  });

  it('fails closed on POST /api/payments/receipt-url for missing key, unauthenticated callers, bad IDs, and unauthorized cross-student/owner requests', async () => {
    const { POST } = await import('@/app/api/payments/receipt-url/route');

    // 1. Missing SUPABASE_SERVICE_ROLE_KEY -> 500 fail-closed
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    const missingKeyRes = await POST(
      new NextRequest('http://localhost/api/payments/receipt-url', {
        method: 'POST',
        body: JSON.stringify({ paymentId: '11111111-1111-1111-1111-111111111111' }),
      })
    );
    expect(missingKeyRes.status).toBe(500);
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';

    // 2. Unauthenticated -> 401
    mockGetUser.mockResolvedValueOnce({ data: { user: null }, error: null });
    const unauthRes = await POST(
      new NextRequest('http://localhost/api/payments/receipt-url', {
        method: 'POST',
        body: JSON.stringify({ paymentId: '11111111-1111-1111-1111-111111111111' }),
      })
    );
    expect(unauthRes.status).toBe(401);

    // 3. Invalid paymentId -> 400
    mockGetUser.mockResolvedValueOnce({ data: { user: { id: 'stu-user-other' } }, error: null });
    const badIdRes = await POST(
      new NextRequest('http://localhost/api/payments/receipt-url', {
        method: 'POST',
        body: JSON.stringify({ paymentId: 'not-a-uuid' }),
      })
    );
    expect(badIdRes.status).toBe(400);

    // 4. Authenticated unrelated student / non-owner -> 403 without calling createSignedUrl
    mockGetUser.mockResolvedValueOnce({ data: { user: { id: 'unrelated-user-99' } }, error: null });
    mockFrom.mockImplementation((table: string) => {
      if (table === 'payments') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: '11111111-1111-1111-1111-111111111111',
                  hostel_id: 'h-1',
                  student_id: 's-1',
                  student_fees_id: 'f-1',
                  fee_id: 'f-1',
                  notes: '[Receipt: receipts/s-1/f-1.png]',
                },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'profiles') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { id: 'prof-unrelated', role: 'student' }, error: null }),
            }),
          }),
        };
      }
      if (table === 'hostels') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { owner_id: 'owner-1' }, error: null }),
            }),
          }),
        };
      }
      if (table === 'student_fees') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { hostels: { owner_id: 'owner-1' } }, error: null }),
            }),
          }),
        };
      }
      if (table === 'students') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { profile_id: 'prof-owner-student' }, error: null }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
            maybeSingle: async () => ({ data: null, error: null }),
          }),
        }),
      };
    });

    const forbiddenRes = await POST(
      new NextRequest('http://localhost/api/payments/receipt-url', {
        method: 'POST',
        body: JSON.stringify({ paymentId: '11111111-1111-1111-1111-111111111111' }),
      })
    );
    expect(forbiddenRes.status).toBe(403);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();

    // 5. Authorized owner requesting payment with no private receipt storage object -> 404
    mockGetUser.mockResolvedValueOnce({ data: { user: { id: 'owner-1' } }, error: null });
    mockFrom.mockImplementation((table: string) => {
      if (table === 'payments') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: '11111111-1111-1111-1111-111111111111',
                  hostel_id: 'h-1',
                  student_id: 's-1',
                  student_fees_id: 'f-1',
                  fee_id: 'f-1',
                  notes: 'Cash paid in person',
                },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'profiles') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { id: 'prof-owner', role: 'hostel_owner' }, error: null }),
            }),
          }),
        };
      }
      if (table === 'hostels') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { owner_id: 'owner-1' }, error: null }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
            maybeSingle: async () => ({ data: null, error: null }),
          }),
        }),
      };
    });

    const missingObjRes = await POST(
      new NextRequest('http://localhost/api/payments/receipt-url', {
        method: 'POST',
        body: JSON.stringify({ paymentId: '11111111-1111-1111-1111-111111111111' }),
      })
    );
    expect(missingObjRes.status).toBe(404);
  });
});
