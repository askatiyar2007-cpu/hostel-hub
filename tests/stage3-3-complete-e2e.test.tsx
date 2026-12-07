import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  handleYoupiCreateOrder,
  handleYoupiGetOrderStatus,
  handleYoupiRetryOrder,
  handleYoupiCancelOrder,
} from '@/lib/payments/youpi-handlers';
import {
  handleOwnerYoupiObserversGet,
  handleOwnerYoupiObserversPost,
} from '@/lib/payments/youpi-ui-handlers';
import { encryptMerchantSecret } from '@/lib/payments/credentials-crypto';
import { StudentYoupiCheckoutDialog } from '@/components/student/StudentYoupiCheckoutDialog';

const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const OWNER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const OWNER_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const HOSTEL_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const USER_STU_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const PROF_STU_1 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const STU_1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
const FEE_1 = '11111111-1111-4111-8111-111111111111';
const ALLOC_1 = '55555555-5555-4555-8555-555555555551';
const PAY_1 = '66666666-6666-4666-8666-666666666661';

const MERCH_A_ID = 'merch_stage33_alpha';
const RA_A_ID = 'ra_stage33_alpha_1';
const API_KEY_A = 'yp_test_stage33a.secretvalue1234567890abcdef';
const WH_SECRET_A = 'whsec_stage33_alpha_secret_at_least_24_chars';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

function buildMockStage33Db({ accountActive = true } = {}) {
  const hostels = [{ id: HOSTEL_A, owner_id: OWNER_A, name: 'Hostel Alpha' }];
  const profiles = [{ id: PROF_STU_1, user_id: USER_STU_1, role: 'student', full_name: 'Student One', email: 's1@staykosh.test' }];
  const students = [{ id: STU_1, profile_id: PROF_STU_1 }];
  const allocations = [{ id: ALLOC_1, student_id: STU_1, hostel_id: HOSTEL_A, status: 'active', active: true }];
  const fees: Array<Record<string, unknown>> = [
    {
      id: FEE_1,
      student_id: STU_1,
      allocation_id: ALLOC_1,
      hostel_id: HOSTEL_A,
      month_year: '2026-12',
      amount_due: 5000,
      amount: 5000,
      status: 'pending',
      is_deposit: false,
      electricity_amount: 450,
    },
  ];
  const merchants = [
    {
      id: 'mgm_1',
      owner_id: OWNER_A,
      provider: 'youpi',
      external_merchant_id: MERCH_A_ID,
      api_key_encrypted: encryptMerchantSecret(API_KEY_A),
      webhook_secret_encrypted: encryptMerchantSecret(WH_SECRET_A),
      credential_environment: 'SANDBOX',
      is_active: true,
    },
  ];
  const hostelAccounts = [
    {
      id: 'hga_1',
      hostel_id: HOSTEL_A,
      owner_id: OWNER_A,
      gateway_merchant_id: 'mgm_1',
      provider: 'youpi',
      external_merchant_id: MERCH_A_ID,
      external_receiving_account_id: RA_A_ID,
      payee_vpa: 'hostel@okicici',
      payee_name: 'Hostel Alpha',
      is_active: accountActive,
    },
  ];
  const payments: Array<Record<string, unknown>> = [
    {
      id: PAY_1,
      student_fees_id: FEE_1,
      fee_id: FEE_1,
      student_id: STU_1,
      allocation_id: ALLOC_1,
      hostel_id: HOSTEL_A,
      amount: 5000,
      amount_paid: 5000,
      amount_paise: '500000',
      currency: 'INR',
      status: 'failed',
      payment_status: 'failed',
      payment_mode: 'gateway',
      gateway_provider: 'youpi',
      reference_number: 'SK_EXIST_1',
      gateway_order_id: 'ord_existing_1',
      gateway_status: 'FAILED',
      gateway_settlement_state: 'NOT_RECONCILED',
      gateway_reservation_held: false,
      gateway_is_uncertain: false,
      gateway_attempt_id: 'att_1',
      gateway_attempt_number: 1,
      client_channel: 'WEB',
    },
  ];

  const tables: Record<string, Array<Record<string, unknown>>> = {
    hostels,
    profiles,
    students,
    room_allocations: allocations,
    student_fees: fees,
    payment_gateway_merchants: merchants,
    payment_gateway_hostel_accounts: hostelAccounts,
    payments,
  };

  function makeQuery(table: string) {
    let rows = [...(tables[table] || [])];
    const q = {
      select: () => q,
      eq: (col: string, val: unknown) => {
        rows = rows.filter((r) => r[col] === val);
        return q;
      },
      in: (col: string, vals: unknown[]) => {
        rows = rows.filter((r) => vals.includes(r[col]));
        return q;
      },
      or: () => q,
      not: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
      single: async () => ({ data: rows[0] ?? null, error: null }),
      then: (resolve: (val: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(resolve),
    };
    return q;
  }

  return {
    fees,
    payments,
    from: (table: string) => makeQuery(table),
    rpc: async (fnName: string, params: Record<string, unknown>) => {
      if (fnName === 'attach_youpi_gateway_order_and_attempt') {
        const pay = payments.find((p) => p.id === params.p_payment_id);
        if (pay) {
          pay.gateway_order_id = params.p_external_order_id;
          pay.gateway_attempt_id = params.p_external_attempt_id;
          pay.gateway_attempt_number = params.p_attempt_number;
          pay.gateway_status = params.p_gateway_status;
          pay.status = 'pending';
        }
        return { data: { success: true }, error: null };
      }
      if (fnName === 'settle_youpi_gateway_payment') {
        const pay = payments.find((p) => p.gateway_order_id === params.p_order_id || p.reference_number === params.p_order_id);
        if (pay) {
          pay.status = 'completed';
          pay.payment_status = 'completed';
          pay.gateway_status = 'RECONCILED';
          pay.gateway_settlement_state = 'RECONCILED';
          pay.gateway_utr = params.p_utr;
          const fee = fees.find((f) => f.id === pay.fee_id);
          if (fee) fee.status = 'paid';
        }
        return {
          data: {
            success: true,
            settled: true,
            already_processed: false,
            fee_id: FEE_1,
            payment_id: PAY_1,
            fee_status: 'paid',
            status: 'completed',
            gateway_status: 'RECONCILED',
          },
          error: null,
        };
      }
      if (fnName === 'apply_youpi_gateway_progress_state') {
        const pay = payments.find((p) => p.gateway_order_id === params.p_order_id || p.reference_number === params.p_order_id);
        if (pay) {
          pay.gateway_status = params.p_gateway_status;
          if (params.p_gateway_status === 'CANCELLED') pay.status = 'cancelled';
        }
        return {
          data: {
            success: true,
            payment_id: PAY_1,
            fee_id: FEE_1,
            status: pay?.status || 'pending',
            gateway_status: params.p_gateway_status,
            reservation_held: Boolean(params.p_reservation_held),
            is_uncertain: Boolean(params.p_reservation_held),
          },
          error: null,
        };
      }
      return { data: null, error: { message: `Unhandled RPC: ${fnName}` } };
    },
  } as unknown as SupabaseClient & { fees: typeof fees; payments: typeof payments };
}

describe('Stage 3.3 — End-to-End Cashfree PG, Deactivation Recovery, Observers Proxy & Electricity Isolation', () => {
  beforeEach(() => {
    process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = TEST_ENC_KEY;
    process.env.PAYMENT_GATEWAY_ENABLED = 'true';
    process.env.YOUPI_PG_BASE_URL = 'https://pay.staykosh.example';
  });

  it('allows status sync, retry, and cancel on existing orders even after hostel gateway deactivation while blocking new create-order', async () => {
    const mockDb = buildMockStage33Db({ accountActive: false });

    const fakeAdapter = {
      retryAttemptV2: vi.fn().mockResolvedValue({
        accepted: true,
        outcome: 'created',
        httpStatus: 201,
        order: {
          paymentOrderId: 'ord_existing_1',
          merchantId: MERCH_A_ID,
          merchantOrderId: 'SK_EXIST_1',
          status: 'PENDING',
          settlementState: 'NOT_RECONCILED',
          reservationHeld: false,
          isUncertain: false,
          awaitingReconciliation: false,
          canRetry: false,
          canCancel: true,
          amount: '5000.00',
          amountPaise: '500000',
          currency: 'INR',
          clientChannel: 'WEB',
          attemptId: 'att_2',
          upiUri: 'upi://pay?pa=cashfree@yesbank&am=5000.00',
          payeeName: 'Hostel Alpha',
          checkoutUrl: null,
          externalProvider: 'CASHFREE_PG',
          providerPaymentLinks: { gpay: 'tez://upi/pay?am=5000' },
          activeAttempt: {
            attemptId: 'att_2',
            attemptNumber: 2,
            status: 'PENDING',
            upiTrRef: 'YPI_RETRY_2',
            payeeVpa: 'hostel@okicici',
            upiUri: 'upi://pay?pa=cashfree@yesbank&am=5000.00',
            utr: null,
            failureReason: null,
            expiresAt: null,
            createdAt: null,
          },
          attemptsCount: 2,
          reconciledAt: null,
          expiresAt: null,
          createdAt: null,
          updatedAt: null,
        },
      }),
      getOrderStatusV2: vi.fn().mockResolvedValue({
        accepted: true,
        outcome: 'ok',
        httpStatus: 200,
        order: {
          paymentOrderId: 'ord_existing_1',
          merchantId: MERCH_A_ID,
          merchantOrderId: 'SK_EXIST_1',
          status: 'PENDING',
          settlementState: 'NOT_RECONCILED',
          reservationHeld: false,
          isUncertain: false,
          awaitingReconciliation: false,
          canRetry: false,
          canCancel: true,
          amount: '5000.00',
          amountPaise: '500000',
          currency: 'INR',
          clientChannel: 'WEB',
          attemptId: 'att_2',
          upiUri: 'upi://pay?pa=cashfree@yesbank&am=5000.00',
          payeeName: 'Hostel Alpha',
          checkoutUrl: null,
          externalProvider: 'CASHFREE_PG',
          providerPaymentLinks: { gpay: 'tez://upi/pay?am=5000' },
          activeAttempt: null,
          attemptsCount: 2,
          reconciledAt: null,
          expiresAt: null,
          createdAt: null,
          updatedAt: null,
        },
      }),
      syncOrderWithProviderV2: vi.fn().mockResolvedValue({
        ok: true,
        httpStatus: 200,
        settled: true,
        order: {
          paymentOrderId: 'ord_existing_1',
          merchantId: MERCH_A_ID,
          merchantOrderId: 'SK_EXIST_1',
          status: 'RECONCILED',
          settlementState: 'RECONCILED',
          reservationHeld: false,
          isUncertain: false,
          awaitingReconciliation: false,
          canRetry: false,
          canCancel: false,
          amount: '5000.00',
          amountPaise: '500000',
          currency: 'INR',
          clientChannel: 'WEB',
          attemptId: 'att_2',
          upiUri: null,
          payeeName: 'Hostel Alpha',
          checkoutUrl: null,
          externalProvider: 'CASHFREE_PG',
          activeAttempt: {
            attemptId: 'att_2',
            attemptNumber: 2,
            status: 'RECONCILED',
            upiTrRef: 'YPI_RETRY_2',
            payeeVpa: 'hostel@okicici',
            upiUri: null,
            utr: '445566778899',
            failureReason: null,
            expiresAt: null,
            createdAt: null,
          },
          attemptsCount: 2,
          reconciledAt: new Date().toISOString(),
          expiresAt: null,
          createdAt: null,
          updatedAt: null,
        },
      }),
      cancelOrderV2: vi.fn().mockResolvedValue({
        accepted: true,
        outcome: 'ok',
        httpStatus: 200,
        order: {
          paymentOrderId: 'ord_existing_1',
          merchantId: MERCH_A_ID,
          merchantOrderId: 'SK_EXIST_1',
          status: 'CANCELLED',
          settlementState: 'NOT_RECONCILED',
          reservationHeld: false,
          isUncertain: false,
          awaitingReconciliation: false,
          canRetry: true,
          canCancel: false,
          amount: '5000.00',
          amountPaise: '500000',
          currency: 'INR',
          clientChannel: 'WEB',
          attemptId: 'att_2',
          upiUri: null,
          payeeName: 'Hostel Alpha',
          checkoutUrl: null,
          activeAttempt: null,
          attemptsCount: 2,
          reconciledAt: null,
          expiresAt: null,
          createdAt: null,
          updatedAt: null,
        },
      }),
    };

    const deps = {
      getAuthUser: async () => ({ id: USER_STU_1, email: 's1@staykosh.test' }),
      getServiceClient: () => mockDb,
      buildAdapter: () => fakeAdapter as never,
    };

    // New create-order is BLOCKED because hostel account is deactivated (is_active = false)
    const createBlocked = await handleYoupiCreateOrder(
      new NextRequest('http://localhost/api/payments/youpi/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fee_id: FEE_1, purpose: 'hostel_fee' }),
      }),
      deps
    );
    expect(createBlocked.status).toBe(503);

    // Retry & Cancel & S2S Status Sync STILL SUCCEED for existing order on deactivated hostel!
    const retryRes = await handleYoupiRetryOrder(
      new NextRequest('http://localhost/api/payments/youpi/orders/ord_existing_1/retry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientChannel: 'WEB' }),
      }),
      'ord_existing_1',
      deps
    );
    expect(retryRes.status).toBe(201);
    const retryBody = await retryRes.json();
    expect(retryBody.externalProvider).toBe('CASHFREE_PG');
    expect(retryBody.providerPaymentLinks?.gpay).toBe('tez://upi/pay?am=5000');

    const cancelRes = await handleYoupiCancelOrder(
      new NextRequest('http://localhost/api/payments/youpi/orders/ord_existing_1/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'TEST' }),
      }),
      'ord_existing_1',
      deps
    );
    expect(cancelRes.status).toBe(200);

    // Status triggers S2S syncOrderWithProviderV2 for CASHFREE_PG and atomically settles student_fees!
    const statusRes = await handleYoupiGetOrderStatus(
      new NextRequest('http://localhost/api/payments/youpi/orders/ord_existing_1/status?sync=true'),
      'ord_existing_1',
      deps
    );
    expect(statusRes.status).toBe(200);
    const statusBody = await statusRes.json();
    expect(statusBody.settled).toBe(true);
    expect(statusBody.gatewayStatus).toBe('RECONCILED');
    expect(mockDb.fees[0].status).toBe('paid');
  });

  it('enforces owner isolation on /api/owner/payments/youpi-observers and proxies provider + Gmail + Android requests without leaking secrets', async () => {
    const mockDb = buildMockStage33Db({ accountActive: true });
    const upstreamRequests: Array<{ url: string; method: string; body?: unknown }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      upstreamRequests.push({
        url,
        method: init?.method || 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url.includes('/api/v2/merchant/receiving-accounts/')) {
        return new Response(
          JSON.stringify({ receivingAccount: { id: RA_A_ID, paymentMode: 'CASHFREE_PG', hasProviderCredentials: true } }),
          { status: 200 }
        );
      }
      if (url.includes('/observers/gmail/status')) {
        return new Response(
          JSON.stringify({ oauthConfigured: true, connection: { oauthStatus: 'CONNECTED', connectedEmail: 'owner@hostel.test' } }),
          { status: 200 }
        );
      }
      if (url.includes('/observers/android/devices')) {
        return new Response(JSON.stringify({ devices: [] }), { status: 200 });
      }
      if (url.includes('/observers/android/pair-token')) {
        return new Response(
          JSON.stringify({ pairToken: 'ypair_test_12345', allowedCaptureMode: 'NOTIFICATION_LISTENER' }),
          { status: 201 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    // Cross-owner B MUST receive 403 Forbidden
    const crossOwnerRes = await handleOwnerYoupiObserversGet(
      new NextRequest(`http://localhost/api/owner/payments/youpi-observers?hostelId=${HOSTEL_A}`),
      {
        getAuthUser: async () => ({ id: OWNER_B, email: 'other@staykosh.test' }),
        getServiceClient: () => mockDb,
        fetchImpl,
      }
    );
    expect(crossOwnerRes.status).toBe(403);

    // Owner A receives full redacted observer & provider snapshot
    const ownerGetRes = await handleOwnerYoupiObserversGet(
      new NextRequest(`http://localhost/api/owner/payments/youpi-observers?hostelId=${HOSTEL_A}`),
      {
        getAuthUser: async () => ({ id: OWNER_A, email: 'owner@staykosh.test' }),
        getServiceClient: () => mockDb,
        fetchImpl,
      }
    );
    expect(ownerGetRes.status).toBe(200);
    const getJson = await ownerGetRes.json();
    expect(getJson.receivingAccount.paymentMode).toBe('CASHFREE_PG');
    expect(getJson.gmail.connection.oauthStatus).toBe('CONNECTED');
    expect(JSON.stringify(getJson)).not.toContain(API_KEY_A);

    // Owner A generates single-use Android pairing token (defaults to Play-safe NOTIFICATION_LISTENER)
    const pairPostRes = await handleOwnerYoupiObserversPost(
      new NextRequest('http://localhost/api/owner/payments/youpi-observers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostelId: HOSTEL_A, action: 'android_pair_token' }),
      }),
      {
        getAuthUser: async () => ({ id: OWNER_A, email: 'owner@staykosh.test' }),
        getServiceClient: () => mockDb,
        fetchImpl,
      }
    );
    expect(pairPostRes.status).toBe(200);
    const pairJson = await pairPostRes.json();
    expect(pairJson.pairToken).toBe('ypair_test_12345');
    expect(pairJson.allowedCaptureMode).toBe('NOTIFICATION_LISTENER');
  });

  it('renders Cashfree PG UPI app links & electricity exclusion banner in StudentYoupiCheckoutDialog', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(
        JSON.stringify({
          paymentId: PAY_1,
          feeId: FEE_1,
          paymentOrderId: 'ord_cf_ui_1',
          merchantOrderId: 'SK_CF_UI_1',
          attemptNumber: 1,
          status: 'pending',
          gatewayStatus: 'PENDING',
          settlementState: 'NOT_RECONCILED',
          amount: '5000.00',
          amountPaise: '500000',
          upiUri: 'upi://pay?pa=cashfree@yesbank&am=5000.00',
          payeeName: 'Hostel Alpha',
          externalProvider: 'CASHFREE_PG',
          providerPaymentLinks: {
            gpay: 'tez://upi/pay?am=5000.00',
            phonepe: 'phonepe://pay?am=5000.00',
          },
        }),
        { status: 200 }
      )
    ));

    render(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={() => {}}
        fee={{
          id: FEE_1,
          month_year: '2026-12',
          rent_amount: 5000,
          electricity_amount: 450,
          balance_due: 5000,
          is_deposit: false,
        }}
        existingOrder={{
          paymentId: PAY_1,
          feeId: FEE_1,
          hostelId: HOSTEL_A,
          paymentOrderId: 'ord_cf_ui_1',
          merchantOrderId: 'SK_CF_UI_1',
          attemptId: 'att_1',
          attemptNumber: 1,
          localStatus: 'pending',
          gatewayStatus: 'PENDING',
          settlementState: 'NOT_RECONCILED',
          reservationHeld: false,
          isUncertain: false,
          awaitingReconciliation: false,
          canRetry: false,
          canCancel: true,
          isSettled: false,
          amount: '5000.00',
          amountPaise: '500000',
          currency: 'INR',
          utr: null,
          upiTrRef: 'YPI_123',
          failureReason: null,
          expiresAt: null,
          observedAt: null,
          reconciledAt: null,
          lastError: null,
          createdAt: null,
          attempts: [],
        }}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={() => {}}
      />
    );

    await waitFor(() => {
      expect(screen.getByRole('link', { name: /gpay/i })).toBeTruthy();
      expect(screen.getByRole('link', { name: /phonepe/i })).toBeTruthy();
      expect(screen.getByText(/Cashfree PG/i)).toBeTruthy();
      expect(screen.getByText(/₹450\.00 \(Excluded\)/i)).toBeTruthy();
    });

    vi.unstubAllGlobals();
  });
});
