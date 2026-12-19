import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  isCollectedPaymentRecord,
  isManualPendingVerificationPayment,
  isPendingOrHeldGatewayPayment,
} from '@/lib/payments/order-state';
import {
  handleYoupiConfigGet,
  handleYoupiStudentOrdersGet,
  handleOwnerYoupiTransactionsGet,
  handleOwnerYoupiStatementImportPost,
} from '@/lib/payments/youpi-ui-handlers';
import {
  handleYoupiCreateOrder,
  handleYoupiGetOrderStatus,
} from '@/lib/payments/youpi-handlers';
import { encryptMerchantSecret } from '@/lib/payments/credentials-crypto';
import { YoupiPaymentGatewayAdapter } from '@/lib/payments/youpi-adapter';
import { YoupiGatewaySetupSection } from '@/components/owner/YoupiGatewaySetupSection';
import { OwnerYoupiReconciliationPanel } from '@/components/owner/OwnerYoupiReconciliationPanel';
import { StudentYoupiCheckoutDialog } from '@/components/student/StudentYoupiCheckoutDialog';

/**
 * Stage 3.2 — StayKosh Website & UI Integration with YouPI-PG V2 Test Suite
 *
 * ENVIRONMENT & FIDELITY CLASSIFICATION:
 * - Handler Tests: [MOCKED HTTP & IN-MEMORY STATEFUL DB]
 * - UI Component Tests: [REACT TESTING LIBRARY / JSDOM + MOCKED FETCH]
 */

const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const OWNER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const OWNER_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const HOSTEL_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const HOSTEL_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const USER_STU_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const USER_STU_2 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const PROF_STU_1 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const PROF_STU_2 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';
const STU_1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
const STU_2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2';
const FEE_1 = '11111111-1111-4111-8111-111111111111';
const ALLOC_1 = '55555555-5555-4555-8555-555555555551';
const PAY_1 = '66666666-6666-4666-8666-666666666661';

const MERCH_A_ID = 'merch_stage32_alpha';
const RA_A_ID = 'ra_stage32_alpha_1';
const API_KEY_A = 'yp_test_stage32a.secretvalue1234567890abcdef';
const WH_SECRET_A = 'whsec_stage32_alpha_secret_at_least_24_chars';

const mockUseAuth = vi.fn(() => ({
  user: { id: OWNER_A, email: 'owner@staykosh.test' },
  profile: { id: OWNER_A, user_id: OWNER_A, role: 'hostel_owner', full_name: 'Owner Alpha' },
}));

vi.mock('@/lib/auth/context', () => ({
  useAuth: () => mockUseAuth(),
}));

vi.mock('react-hot-toast', () => ({
  default: {
    success: vi.fn(),
    error: vi.fn(),
    loading: vi.fn(),
  },
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

class InMemoryStage32Db {
  hostels = new Map<string, Record<string, unknown>>();
  profiles = new Map<string, Record<string, unknown>>();
  students = new Map<string, Record<string, unknown>>();
  allocations = new Map<string, Record<string, unknown>>();
  fees = new Map<string, Record<string, unknown>>();
  merchants = new Map<string, Record<string, unknown>>();
  hostelAccounts = new Map<string, Record<string, unknown>>();
  payments = new Map<string, Record<string, unknown>>();
  attempts = new Map<string, Record<string, unknown>>();
  auditLogs: Array<Record<string, unknown>> = [];
  selectedColumnsLog: Array<{ table: string; cols: string }> = [];
  simulateMissingSchema = false;

  constructor() {
    this.hostels.set(HOSTEL_A, { id: HOSTEL_A, owner_id: OWNER_A, name: 'Hostel Alpha' });
    this.hostels.set(HOSTEL_B, { id: HOSTEL_B, owner_id: OWNER_B, name: 'Hostel Beta' });

    this.profiles.set(PROF_STU_1, {
      id: PROF_STU_1,
      user_id: USER_STU_1,
      full_name: 'Aarav Sharma',
      email: 'aarav@staykosh.test',
      phone_number: '9000000001',
    });
    this.profiles.set(PROF_STU_2, {
      id: PROF_STU_2,
      user_id: USER_STU_2,
      full_name: 'Vikram Patel',
      email: 'vikram@staykosh.test',
      phone_number: '9000000002',
    });
    this.students.set(STU_1, { id: STU_1, profile_id: PROF_STU_1 });
    this.students.set(STU_2, { id: STU_2, profile_id: PROF_STU_2 });

    this.allocations.set(ALLOC_1, {
      id: ALLOC_1,
      student_id: STU_1,
      hostel_id: HOSTEL_A,
      status: 'active',
      active: true,
      student_name: 'Aarav Sharma',
      student_email: 'aarav@staykosh.test',
      rooms: { room_number: '101' },
      created_at: '2026-12-01T00:00:00Z',
    });

    this.fees.set(FEE_1, {
      id: FEE_1,
      student_id: STU_1,
      allocation_id: ALLOC_1,
      hostel_id: HOSTEL_A,
      month_year: '2026-12',
      amount_due: 5000,
      amount: 5000,
      status: 'pending',
      due_date: '2026-12-10',
    });

    const merchUuid = '99999999-0000-4000-8000-000000000001';
    const accUuid = '88888888-0000-4000-8000-000000000001';
    this.merchants.set(merchUuid, {
      id: merchUuid,
      owner_id: OWNER_A,
      provider: 'youpi',
      external_merchant_id: MERCH_A_ID,
      api_key_encrypted: encryptMerchantSecret(API_KEY_A),
      webhook_secret_encrypted: encryptMerchantSecret(WH_SECRET_A),
      credential_key_id: 'yp_test_stage32a',
      credential_environment: 'TEST',
      is_active: true,
    });
    this.hostelAccounts.set(accUuid, {
      id: accUuid,
      hostel_id: HOSTEL_A,
      owner_id: OWNER_A,
      gateway_merchant_id: merchUuid,
      provider: 'youpi',
      external_merchant_id: MERCH_A_ID,
      external_receiving_account_id: RA_A_ID,
      payee_vpa: 'alpha@icici',
      payee_name: 'Hostel Alpha',
      is_active: true,
      updated_at: '2026-12-06T12:00:00Z',
    });
  }

  asSupabaseClient(): SupabaseClient {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const db = this;

    const getCollection = (table: string): Array<Record<string, unknown>> => {
      switch (table) {
        case 'hostels':
          return Array.from(db.hostels.values());
        case 'profiles':
          return Array.from(db.profiles.values());
        case 'students':
          return Array.from(db.students.values()).map((s) => ({
            ...s,
            profiles: db.profiles.get(String(s.profile_id)) || null,
          }));
        case 'room_allocations':
          return Array.from(db.allocations.values());
        case 'student_fees':
          return Array.from(db.fees.values());
        case 'payment_gateway_merchants':
          return Array.from(db.merchants.values());
        case 'payment_gateway_hostel_accounts':
          return Array.from(db.hostelAccounts.values());
        case 'payments':
          return Array.from(db.payments.values());
        case 'payment_gateway_attempts':
          return Array.from(db.attempts.values());
        case 'payment_gateway_audit_logs':
          return db.auditLogs;
        default:
          return [];
      }
    };

    const makeQuery = (table: string) => {
      const filters: Array<(r: Record<string, unknown>) => boolean> = [];
      let orderCol: string | null = null;
      let orderAsc = true;
      let maxLimit: number | null = null;

      const exec = (): { data: Array<Record<string, unknown>> | null; error: Record<string, unknown> | null } => {
        if (
          db.simulateMissingSchema &&
          (table.startsWith('payment_gateway_') || table === 'payments')
        ) {
          return {
            data: null,
            error: { code: '42P01', message: `relation "public.${table}" does not exist` },
          };
        }

        let rows = getCollection(table).filter((r) => filters.every((fn) => fn(r)));
        if (orderCol) {
          rows = [...rows].sort((a, b) => {
            const va = String(a[orderCol!] ?? '');
            const vb = String(b[orderCol!] ?? '');
            return orderAsc ? va.localeCompare(vb) : vb.localeCompare(va);
          });
        }
        if (maxLimit !== null) {
          rows = rows.slice(0, maxLimit);
        }
        return { data: rows, error: null };
      };

      const chain: Record<string, unknown> = {
        select(cols = '*') {
          db.selectedColumnsLog.push({ table, cols });
          return chain;
        },
        eq(col: string, val: unknown) {
          filters.push((r) => r[col] === val);
          return chain;
        },
        in(col: string, vals: unknown[]) {
          filters.push((r) => vals.includes(r[col]));
          return chain;
        },
        or(expr: string) {
          const clauses = expr.split(',').map((part) => {
            const [col, op, val] = part.split('.');
            return { col, op, val };
          });
          filters.push((r) =>
            clauses.some((c) => (c.op === 'eq' ? String(r[c.col] ?? '') === c.val : false))
          );
          return chain;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          orderCol = col;
          orderAsc = opts?.ascending !== false;
          return chain;
        },
        limit(n: number) {
          maxLimit = n;
          return chain;
        },
        async maybeSingle() {
          const res = exec();
          if (res.error) return { data: null, error: res.error };
          return { data: res.data?.[0] ?? null, error: null };
        },
        then(
          onFulfilled?: (value: { data: unknown; error: unknown }) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) {
          return Promise.resolve(exec()).then(onFulfilled, onRejected);
        },
      };
      return chain;
    };

    return {
      from: (table: string) => makeQuery(table),
      rpc: async (fn: string, params: Record<string, unknown>) => {
        if (fn === 'settle_youpi_gateway_payment') {
          const ordId = String(params.p_order_id);
          const target = Array.from(db.payments.values()).find(
            (p) => p.gateway_order_id === ordId || p.reference_number === ordId || p.id === ordId
          );
          if (!target) return { data: { success: false, error: 'Payment not found' }, error: null };
          target.status = 'completed';
          target.payment_status = 'completed';
          target.gateway_status = 'RECONCILED';
          target.gateway_settlement_state = 'RECONCILED';
          target.gateway_reservation_held = false;
          target.gateway_is_uncertain = false;
          target.gateway_utr = params.p_utr || null;
          target.gateway_payment_id = params.p_utr || null;
          const fee = db.fees.get(String(target.student_fees_id));
          if (fee) fee.status = 'paid';
          return { data: { success: true, gateway_status: 'RECONCILED', settled: true }, error: null };
        }
        if (fn === 'init_youpi_gateway_payment_order') {
          const newId = PAY_1;
          db.payments.set(newId, {
            id: newId,
            student_fees_id: params.p_fee_id,
            fee_id: params.p_fee_id,
            student_id: STU_1,
            allocation_id: ALLOC_1,
            hostel_id: HOSTEL_A,
            amount: 5000,
            amount_paid: 5000,
            amount_paise: String(params.p_amount_paise),
            payment_method: 'youpi',
            payment_mode: 'gateway',
            gateway_provider: 'youpi',
            external_merchant_id: MERCH_A_ID,
            external_receiving_account_id: RA_A_ID,
            gateway_hostel_account_id: '88888888-0000-4000-8000-000000000001',
            gateway_order_id: String(params.p_tracking_order_id),
            reference_number: String(params.p_tracking_order_id),
            status: 'pending',
            payment_status: 'pending',
            gateway_status: 'INITIATED',
            gateway_settlement_state: 'NOT_RECONCILED',
            gateway_reservation_held: false,
            gateway_is_uncertain: false,
            created_at: new Date().toISOString(),
          });
          return {
            data: {
              success: true,
              payment_id: newId,
              reference_number: params.p_tracking_order_id,
              idempotent_replay: false,
            },
            error: null,
          };
        }
        if (fn === 'attach_youpi_gateway_order_and_attempt') {
          const pay = db.payments.get(String(params.p_payment_id));
          if (pay) {
            pay.gateway_order_id = params.p_external_order_id;
            pay.gateway_attempt_id = params.p_external_attempt_id;
            pay.gateway_attempt_number = params.p_attempt_number;
            pay.gateway_status = params.p_gateway_status;
          }
          return { data: { success: true }, error: null };
        }
        return { data: { success: true }, error: null };
      },
    } as unknown as SupabaseClient;
  }
}

describe('Stage 3.2 — Website Integration (Order State, API Handlers, Owner & Student UI)', () => {
  let db: InMemoryStage32Db;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = TEST_ENC_KEY;
    db = new InMemoryStage32Db();
    mockUseAuth.mockReturnValue({
      user: { id: OWNER_A, email: 'owner@staykosh.test' },
      profile: { id: OWNER_A, user_id: OWNER_A, role: 'hostel_owner', full_name: 'Owner Alpha' },
    });
  });

  // ---------------------------------------------------------------------------
  // PART A: Order-state helpers & Create-Order returnUrl sanitization [UNIT]
  // ---------------------------------------------------------------------------
  describe('A. Gateway State Guards & returnUrl Sanitization [UNIT]', () => {
    it('classifies uncertain/held gateway states cleanly while releasing terminal failed/expired/cancelled/refunded states', () => {
      for (const gwStatus of ['PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'REFUND_PENDING']) {
        expect(
          isPendingOrHeldGatewayPayment({
            payment_mode: 'gateway',
            gateway_order_id: 'ord_1',
            status: gwStatus === 'REFUND_PENDING' ? 'refund_pending' : 'pending_verification',
            payment_status: gwStatus === 'REFUND_PENDING' ? 'refund_pending' : 'pending_verification',
            gateway_status: gwStatus,
            gateway_reservation_held: true,
          })
        ).toBe(true);
      }

      for (const terminalStatus of ['expired', 'cancelled', 'failed', 'refunded']) {
        expect(
          isPendingOrHeldGatewayPayment({
            payment_mode: 'gateway',
            gateway_order_id: 'ord_1',
            status: terminalStatus,
            payment_status: terminalStatus,
            gateway_reservation_held: false,
          })
        ).toBe(false);
        expect(
          isCollectedPaymentRecord({
            status: terminalStatus,
            payment_status: terminalStatus,
          })
        ).toBe(false);
      }

      expect(
        isManualPendingVerificationPayment({
          payment_mode: 'gateway',
          gateway_order_id: 'ord_1',
          status: 'pending_verification',
          payment_status: 'pending_verification',
        })
      ).toBe(false);
    });

    it('rejects javascript: and cross-origin returnUrl inputs while allowing same-origin /student/bills', async () => {
      const client = db.asSupabaseClient();
      const baseDeps = {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1, email: 'aarav@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
      };

      const jsRes = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_1, returnUrl: 'javascript:alert(1)' }),
        }),
        baseDeps
      );
      expect(jsRes.status).toBe(400);
      expect((await jsRes.json()).code).toBe('INVALID_RETURN_URL');

      const phishingRes = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_1, returnUrl: 'https://evil.example/steal' }),
        }),
        baseDeps
      );
      expect(phishingRes.status).toBe(400);

      let capturedBody: Record<string, unknown> | null = null;
      const okFetch = vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body || '{}'));
        return new Response(
          JSON.stringify({
            paymentOrderId: 'ord_ret_1',
            merchantId: MERCH_A_ID,
            merchantOrderId: String(capturedBody?.merchantOrderId || 'SK_RET'),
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
            attemptId: 'att_ret_1',
            upiUri: 'upi://pay?pa=alpha@icici&am=5000.00&tr=YP_RET_1',
            checkoutUrl: 'https://youpi.example/checkout/ord_ret_1',
            expiresAt: '2026-12-07T10:00:00Z',
          }),
          { status: 201 }
        );
      });

      const okRes = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_1, returnUrl: `/student/bills?youpiFeeId=${FEE_1}` }),
        }),
        {
          ...baseDeps,
          buildAdapter: (r) =>
            new YoupiPaymentGatewayAdapter({
              baseUrl: 'https://youpi.example',
              merchantId: r.externalMerchantId,
              apiKey: r.apiKey,
              fetchImpl: okFetch as unknown as typeof fetch,
            }),
        }
      );
      expect(okRes.status).toBe(201);
      expect((capturedBody as Record<string, unknown> | null)?.returnUrl).toBe(
        `http://localhost:3000/student/bills?youpiFeeId=${FEE_1}`
      );
    });
  });

  // ---------------------------------------------------------------------------
  // PART B: Stage 3.2 Server API Handlers [MOCKED HTTP & IN-MEMORY DB]
  // ---------------------------------------------------------------------------
  describe('B. Server API Handlers (config, student-orders, youpi-transactions, youpi-statements/import)', () => {
    it('enforces auth & hostel isolation on GET /api/payments/youpi/config and leaks zero secrets', async () => {
      const client = db.asSupabaseClient();
      const deps = {
        getServiceClient: () => client,
        isGatewayEnabled: () => true,
        getGatewayMode: () => 'sandbox' as const,
        getBaseUrl: () => 'https://internal-youpi.secret.local',
        getAdminToken: () => 'super_secret_admin_token_12345',
      };

      const unauth = await handleYoupiConfigGet(
        new NextRequest(`http://localhost:3000/api/payments/youpi/config?hostelId=${HOSTEL_A}`),
        { ...deps, getAuthUser: async () => null }
      );
      expect(unauth.status).toBe(401);

      const crossUser = await handleYoupiConfigGet(
        new NextRequest(`http://localhost:3000/api/payments/youpi/config?hostelId=${HOSTEL_A}`),
        { ...deps, getAuthUser: async () => ({ id: OWNER_B }) }
      );
      expect(crossUser.status).toBe(403);

      const okRes = await handleYoupiConfigGet(
        new NextRequest(`http://localhost:3000/api/payments/youpi/config?hostelId=${HOSTEL_A}`),
        { ...deps, getAuthUser: async () => ({ id: USER_STU_1 }) }
      );
      expect(okRes.status).toBe(200);
      const rawText = await okRes.text();
      expect(rawText).not.toContain('internal-youpi.secret.local');
      expect(rawText).not.toContain('super_secret_admin_token');
      const data = JSON.parse(rawText);
      expect(data.enabled).toBe(true);
      expect(data.youpiConfigured).toBe(true);
      expect(data.statementImportConfigured).toBe(true);
      expect(data.hostelConfigured).toBe(true);
    });

    it('scopes GET /api/payments/youpi/student-orders strictly to caller, tolerates deactivation, and handles pre-migration schema', async () => {
      const client = db.asSupabaseClient();
      db.payments.set(PAY_1, {
        id: PAY_1,
        student_fees_id: FEE_1,
        fee_id: FEE_1,
        student_id: STU_1,
        allocation_id: ALLOC_1,
        hostel_id: HOSTEL_A,
        amount: 5000,
        amount_paid: 5000,
        amount_paise: '500000',
        payment_mode: 'gateway',
        gateway_provider: 'youpi',
        gateway_order_id: 'ord_stu_1',
        reference_number: 'SK_STU_1',
        gateway_attempt_id: 'att_stu_1',
        gateway_attempt_number: 1,
        gateway_status: 'OBSERVED_SUCCESS',
        gateway_settlement_state: 'NOT_RECONCILED',
        gateway_reservation_held: true,
        gateway_is_uncertain: true,
        status: 'pending_verification',
        payment_status: 'pending_verification',
        created_at: '2026-12-06T12:00:00Z',
      });

      const forbiddenCrossStudent = await handleYoupiStudentOrdersGet(
        new NextRequest(`http://localhost:3000/api/payments/youpi/student-orders?feeId=${FEE_1}`),
        {
          getAuthUser: async () => ({ id: USER_STU_2 }),
          getServiceClient: () => client,
          isGatewayEnabled: () => true,
          getBaseUrl: () => 'https://youpi.example',
        }
      );
      expect(forbiddenCrossStudent.status).toBe(403);

      // Deactivate hostel merchant -> hostelReady false, yet existing held order MUST still remain visible!
      for (const acc of db.hostelAccounts.values()) acc.is_active = false;

      const stuRes = await handleYoupiStudentOrdersGet(
        new NextRequest(`http://localhost:3000/api/payments/youpi/student-orders?hostelId=${HOSTEL_A}`),
        {
          getAuthUser: async () => ({ id: USER_STU_1 }),
          getServiceClient: () => client,
          isGatewayEnabled: () => true,
          getBaseUrl: () => 'https://youpi.example',
        }
      );
      expect(stuRes.status).toBe(200);
      const rawJson = await stuRes.text();
      expect(rawJson).not.toContain(API_KEY_A);
      expect(rawJson).not.toContain(WH_SECRET_A);
      const parsed = JSON.parse(rawJson);
      expect(parsed.hostelReady).toBe(false);
      expect(parsed.orders).toHaveLength(1);
      expect(parsed.orders[0].gatewayStatus).toBe('OBSERVED_SUCCESS');
      expect(parsed.orders[0].canRetry).toBe(false);
      expect(parsed.orders[0].isUncertain).toBe(true);

      // Simulate pre-migration schema gracefully without 500
      db.simulateMissingSchema = true;
      const preMigRes = await handleYoupiStudentOrdersGet(
        new NextRequest(`http://localhost:3000/api/payments/youpi/student-orders`),
        {
          getAuthUser: async () => ({ id: USER_STU_1 }),
          getServiceClient: () => client,
          isGatewayEnabled: () => false,
          getBaseUrl: () => null,
        }
      );
      expect(preMigRes.status).toBe(200);
      const preMigJson = await preMigRes.json();
      expect(preMigJson.schemaReady).toBe(false);
      expect(preMigJson.orders).toEqual([]);
    });

    it('isolates owner transaction ledger, aggregates manual-review & refund KPIs, and avoids students.phone_number', async () => {
      const client = db.asSupabaseClient();
      db.payments.set(PAY_1, {
        id: PAY_1,
        student_fees_id: FEE_1,
        fee_id: FEE_1,
        student_id: STU_1,
        allocation_id: ALLOC_1,
        hostel_id: HOSTEL_A,
        amount: 5000,
        amount_paid: 5000,
        amount_paise: '500000',
        payment_mode: 'gateway',
        gateway_provider: 'youpi',
        gateway_order_id: 'ord_mr_1',
        reference_number: 'SK_MR_1',
        gateway_status: 'MANUAL_REVIEW',
        gateway_settlement_state: 'NOT_RECONCILED',
        gateway_reservation_held: true,
        gateway_is_uncertain: true,
        gateway_last_error: 'Stripped UPI tr across concurrent orders',
        status: 'pending_verification',
        payment_status: 'pending_verification',
        created_at: '2026-12-06T12:00:00Z',
      });

      const forbiddenOwner = await handleOwnerYoupiTransactionsGet(
        new NextRequest(`http://localhost:3000/api/owner/payments/youpi-transactions?hostelId=${HOSTEL_A}`),
        {
          getAuthUser: async () => ({ id: OWNER_B }),
          getServiceClient: () => client,
          isGatewayEnabled: () => true,
          getBaseUrl: () => 'https://youpi.example',
        }
      );
      expect(forbiddenOwner.status).toBe(403);

      const okRes = await handleOwnerYoupiTransactionsGet(
        new NextRequest(`http://localhost:3000/api/owner/payments/youpi-transactions?hostelId=${HOSTEL_A}`),
        {
          getAuthUser: async () => ({ id: OWNER_A }),
          getServiceClient: () => client,
          isGatewayEnabled: () => true,
          getBaseUrl: () => 'https://youpi.example',
        }
      );
      expect(okRes.status).toBe(200);
      const data = await okRes.json();
      expect(data.summary.manualReviewCount).toBe(1);
      expect(data.transactions).toHaveLength(1);
      expect(data.transactions[0].studentName).toBe('Aarav Sharma');
      expect(data.transactions[0].gatewayStatus).toBe('MANUAL_REVIEW');

      // Invariant: never query non-existent students.phone_number
      const studentSelects = db.selectedColumnsLog.filter((l) => l.table === 'students');
      for (const s of studentSelects) {
        expect(s.cols).not.toContain('phone_number');
      }
    });

    it('enforces owner & merchant scoping on CSV statement import, forwards with Bearer admin token, and settles reconciled orders', async () => {
      const client = db.asSupabaseClient();
      db.payments.set(PAY_1, {
        id: PAY_1,
        student_fees_id: FEE_1,
        fee_id: FEE_1,
        student_id: STU_1,
        allocation_id: ALLOC_1,
        hostel_id: HOSTEL_A,
        amount: 5000,
        amount_paid: 5000,
        amount_paise: '500000',
        payment_mode: 'gateway',
        gateway_provider: 'youpi',
        gateway_order_id: 'ord_csv_1',
        reference_number: 'SK_CSV_1',
        gateway_attempt_id: 'att_csv_1',
        gateway_attempt_number: 1,
        gateway_status: 'OBSERVED_SUCCESS',
        gateway_settlement_state: 'NOT_RECONCILED',
        gateway_reservation_held: true,
        gateway_is_uncertain: true,
        status: 'pending_verification',
        payment_status: 'pending_verification',
        created_at: '2026-12-06T12:00:00Z',
      });

      const csvSample =
        'Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance\n' +
        '06/12/2026,UPI-STUDENT-stu@okaxis-ICIC0001-412345678901-Rent,412345678901,06/12/2026,,5000.00,15000.00';

      // Fail closed 503 if YOUPI_PG_ADMIN_TOKEN absent
      const missingTokenRes = await handleOwnerYoupiStatementImportPost(
        new NextRequest('http://localhost:3000/api/owner/payments/youpi-statements/import', {
          method: 'POST',
          body: JSON.stringify({ hostelId: HOSTEL_A, csvText: csvSample }),
        }),
        {
          getAuthUser: async () => ({ id: OWNER_A }),
          getServiceClient: () => client,
          isGatewayEnabled: () => true,
          getBaseUrl: () => 'https://youpi.example',
          getAdminToken: () => null,
        }
      );
      expect(missingTokenRes.status).toBe(503);
      expect((await missingTokenRes.json()).code).toBe('STATEMENT_IMPORT_NOT_CONFIGURED');

      // Block cross-owner
      const crossOwnerRes = await handleOwnerYoupiStatementImportPost(
        new NextRequest('http://localhost:3000/api/owner/payments/youpi-statements/import', {
          method: 'POST',
          body: JSON.stringify({ hostelId: HOSTEL_A, csvText: csvSample }),
        }),
        {
          getAuthUser: async () => ({ id: OWNER_B }),
          getServiceClient: () => client,
          isGatewayEnabled: () => true,
          getBaseUrl: () => 'https://youpi.example',
          getAdminToken: () => 'adm_secret_test_token',
        }
      );
      expect(crossOwnerRes.status).toBe(403);

      // Reject spoofed merchantId
      const spoofMerchantRes = await handleOwnerYoupiStatementImportPost(
        new NextRequest('http://localhost:3000/api/owner/payments/youpi-statements/import', {
          method: 'POST',
          body: JSON.stringify({
            hostelId: HOSTEL_A,
            merchantId: 'merch_other_owner',
            csvText: csvSample,
          }),
        }),
        {
          getAuthUser: async () => ({ id: OWNER_A }),
          getServiceClient: () => client,
          isGatewayEnabled: () => true,
          getBaseUrl: () => 'https://youpi.example',
          getAdminToken: () => 'adm_secret_test_token',
        }
      );
      expect(spoofMerchantRes.status).toBe(403);
      expect((await spoofMerchantRes.json()).code).toBe('CROSS_MERCHANT_STATEMENT_FORBIDDEN');

      // End-to-end CSV import -> YouPI statement response -> status sync -> StayKosh fee settled
      const youpiCsvFetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/api/v2/admin/statements/import')) {
          const authHeader = (init?.headers as Record<string, string>)?.Authorization;
          expect(authHeader).toBe('Bearer adm_secret_test_token');
          const sent = JSON.parse(String(init?.body || '{}'));
          expect(sent.merchantId).toBe(MERCH_A_ID);
          expect(sent.receivingAccountId).toBe(RA_A_ID);
          return new Response(
            JSON.stringify({
              idempotentReplay: false,
              importId: 'imp_stage32_001',
              totalRows: 1,
              acceptedRows: 1,
              rejectedRows: 0,
              reconciled: 1,
              duplicates: 0,
              conflicts: 0,
              unmatched: 0,
              ignored: 0,
              lines: [{ rowNumber: 1, outcome: 'RECONCILED', paymentOrderId: 'ord_csv_1', utr: '412345678901' }],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            paymentOrderId: 'ord_csv_1',
            merchantId: MERCH_A_ID,
            merchantOrderId: 'SK_CSV_1',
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
            attemptId: 'att_csv_1',
            reconciledAt: '2026-12-06T13:00:00Z',
            activeAttempt: {
              attemptId: 'att_csv_1',
              attemptNumber: 1,
              status: 'RECONCILED',
              utr: '412345678901',
            },
          }),
          { status: 200 }
        );
      });

      const okImportRes = await handleOwnerYoupiStatementImportPost(
        new NextRequest('http://localhost:3000/api/owner/payments/youpi-statements/import', {
          method: 'POST',
          body: JSON.stringify({ hostelId: HOSTEL_A, csvText: csvSample }),
        }),
        {
          getAuthUser: async () => ({ id: OWNER_A }),
          getServiceClient: () => client,
          isGatewayEnabled: () => true,
          getBaseUrl: () => 'https://youpi.example',
          getAdminToken: () => 'adm_secret_test_token',
          fetchImpl: youpiCsvFetch as unknown as typeof fetch,
        }
      );

      expect(okImportRes.status).toBe(200);
      const importJson = await okImportRes.json();
      expect(importJson.imported).toBe(true);
      expect(importJson.batch.reconciled).toBe(1);
      expect(importJson.settledCount).toBe(1);
      expect(db.fees.get(FEE_1)!.status).toBe('paid');
      expect(db.payments.get(PAY_1)!.gateway_utr).toBe('412345678901');
    });
  });

  // ---------------------------------------------------------------------------
  // PART C: Owner Setup & Reconciliation Components [RTL / JSDOM]
  // ---------------------------------------------------------------------------
  describe('C. Owner Gateway Setup & CSV Reconciliation Components [RTL / JSDOM]', () => {
    it('renders YoupiGatewaySetupSection with redacted credentials, honest observer disclosure, and update/toggle submits', async () => {
      const fetchCalls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
      const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method || 'GET';
        const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        fetchCalls.push({ url, method, body: parsedBody });

        if (url.startsWith('/api/payments/youpi/config')) {
          return new Response(
            JSON.stringify({
              enabled: true,
              provider: 'youpi',
              mode: 'sandbox',
              youpiConfigured: true,
              encryptionConfigured: true,
              statementImportConfigured: true,
              hostelConfigured: true,
              schemaReady: true,
            }),
            { status: 200 }
          );
        }

        if (url.startsWith('/api/owner/payments/youpi-observers')) {
          return new Response(
            JSON.stringify({
              hostelId: HOSTEL_A,
              mapped: true,
              youpiConfigured: true,
              upstreamReachable: true,
              receivingAccount: {
                paymentMode: 'DIRECT_UPI',
                providerEnvironment: 'SANDBOX',
                providerConfig: {},
                hasProviderCredentials: false,
              },
              gmail: {
                oauthConfigured: true,
                connection: { oauthStatus: 'DISCONNECTED', emailsObservedCount: 0 },
              },
              android: { devices: [] },
            }),
            { status: 200 }
          );
        }

        if (url.startsWith('/api/owner/payments/youpi-mapping') && method === 'GET') {
          return new Response(
            JSON.stringify({
              mapping: {
                hostelId: HOSTEL_A,
                hostelName: 'Hostel Alpha',
                configured: true,
                merchantConnected: true,
                receivingAccountConnected: true,
                paymentNotificationsConnected: true,
                paymentMethodId: 'pm_upi_1',
                payeeVpa: 'alpha@icici',
                payeeName: 'Hostel Alpha',
                credentialEnvironment: 'TEST',
                isActive: true,
                updatedAt: '2026-12-06T12:00:00Z',
              },
            }),
            { status: 200 }
          );
        }

        return new Response(
          JSON.stringify({
            mapping: {
              hostelId: HOSTEL_A,
              hostelName: 'Hostel Alpha',
              configured: parsedBody?.isActive !== false,
              merchantConnected: true,
              receivingAccountConnected: true,
              paymentNotificationsConnected: true,
              paymentMethodId: 'pm_upi_1',
              payeeVpa: 'alpha@icici',
              payeeName: 'Hostel Alpha',
              credentialEnvironment: 'TEST',
              isActive: Boolean(parsedBody?.isActive ?? true),
              updatedAt: '2026-12-06T12:30:00Z',
            },
          }),
          { status: 200 }
        );
      });
      vi.stubGlobal('fetch', fetchSpy);

      const { container } = render(
        <YoupiGatewaySetupSection
          hostels={[{ id: HOSTEL_A, name: 'Hostel Alpha' }]}
          selectedHostelId={HOSTEL_A}
          paymentMethods={[
            {
              id: 'pm_upi_1',
              hostel_id: HOSTEL_A,
              payment_type: 'upi',
              upi_id: 'alpha@icici',
              account_holder_name: 'Hostel Alpha',
              is_active: true,
            },
          ]}
        />
      );

      await waitFor(() => {
        expect(screen.getByDisplayValue('alpha@icici')).toBeTruthy();
      });

      // Internal merchant IDs, receiving-account IDs, secrets, and Cashfree controls NEVER appear in owner UI
      expect(container.innerHTML).not.toContain(MERCH_A_ID);
      expect(container.innerHTML).not.toContain(RA_A_ID);
      expect(container.innerHTML).not.toContain(API_KEY_A);
      expect(container.innerHTML).not.toContain(WH_SECRET_A);
      expect(container.innerHTML).not.toContain('CASHFREE_PG');
      expect(screen.getByText(/Central Gmail OAuth V2/i)).toBeTruthy();
      expect(screen.getByText(/Google Verification Disclosure/i)).toBeTruthy();
      expect(screen.getByText(/zero passwords/i)).toBeTruthy();

      // Save UPI settings -> submits owner UPI display settings without merchant IDs or credentials
      fireEvent.click(screen.getByRole('button', { name: /Save UPI Settings/i }));
      await waitFor(() => {
        const postCall = fetchCalls.find((c) => c.method === 'POST');
        expect(postCall).toBeTruthy();
        expect(postCall!.body).not.toHaveProperty('apiKey');
        expect(postCall!.body).not.toHaveProperty('webhookSecret');
        expect(postCall!.body).not.toHaveProperty('externalMerchantId');
        expect(postCall!.body).not.toHaveProperty('externalReceivingAccountId');
        expect(postCall!.body?.payeeVpa).toBe('alpha@icici');
      });

      // Click Deactivate -> submits isActive: false
      fireEvent.click(screen.getByRole('button', { name: /Deactivate Hostel Gateway/i }));
      await waitFor(() => {
        const deactivateCall = fetchCalls.filter((c) => c.method === 'POST')[1];
        expect(deactivateCall?.body?.isActive).toBe(false);
        expect(deactivateCall?.body).not.toHaveProperty('externalMerchantId');
      });

      vi.unstubAllGlobals();
    });

    it('renders OwnerYoupiReconciliationPanel with OBSERVED_SUCCESS hold, MANUAL_REVIEW reason, CSV import, and order sync', async () => {
      const onUpdated = vi.fn();
      const postBodies: Array<{ url: string; body: Record<string, unknown> }> = [];

      const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/owner/payments/youpi-transactions')) {
          return new Response(
            JSON.stringify({
              gatewayEnabled: true,
              youpiConfigured: true,
              statementImportConfigured: true,
              schemaReady: true,
              hostelMappings: [
                {
                  hostelId: HOSTEL_A,
                  hostelName: 'Hostel Alpha',
                  configured: true,
                  merchantConnected: true,
                  receivingAccountConnected: true,
                  paymentNotificationsConnected: true,
                  payeeVpa: 'alpha@icici',
                  payeeName: 'Hostel Alpha',
                  isActive: true,
                },
              ],
              summary: {
                totalGatewayOrders: 2,
                openPendingCount: 0,
                uncertainHoldCount: 1,
                manualReviewCount: 1,
                reconciledCount: 0,
                refundCount: 0,
                failedExpiredCancelledCount: 0,
                reconciledTotalPaise: '0',
                reconciledTotalRupees: '0.00',
                pendingOrHeldTotalPaise: '1000000',
                pendingOrHeldTotalRupees: '10000.00',
              },
              transactions: [
                {
                  paymentId: PAY_1,
                  feeId: FEE_1,
                  hostelId: HOSTEL_A,
                  hostelName: 'Hostel Alpha',
                  studentId: STU_1,
                  studentName: 'Aarav Sharma',
                  studentEmail: 'aarav@staykosh.test',
                  roomNumber: '101',
                  billingPeriod: '2026-12',
                  paymentOrderId: 'ord_obs_1',
                  merchantOrderId: 'SK_OBS_1',
                  attemptId: 'att_obs_1',
                  attemptNumber: 1,
                  localStatus: 'pending_verification',
                  gatewayStatus: 'OBSERVED_SUCCESS',
                  settlementState: 'NOT_RECONCILED',
                  reservationHeld: true,
                  isUncertain: true,
                  awaitingReconciliation: true,
                  isManualReview: false,
                  amount: '5000.00',
                  amountPaise: '500000',
                  currency: 'INR',
                  utr: '412345678901',
                  upiTrRef: 'YP_TR_1',
                  clientChannel: 'WEB',
                  expiresAt: null,
                  observedAt: '2026-12-06T12:00:00Z',
                  reconciledAt: null,
                  lastError: null,
                  createdAt: '2026-12-06T11:55:00Z',
                  notes: null,
                  attempts: [],
                  recentAuditEvents: [],
                },
                {
                  paymentId: 'pay_mr_2',
                  feeId: 'fee_mr_2',
                  hostelId: HOSTEL_A,
                  hostelName: 'Hostel Alpha',
                  studentId: STU_2,
                  studentName: 'Vikram Patel',
                  studentEmail: 'vikram@staykosh.test',
                  roomNumber: '102',
                  billingPeriod: '2026-12',
                  paymentOrderId: 'ord_mr_2',
                  merchantOrderId: 'SK_MR_2',
                  attemptId: 'att_mr_2',
                  attemptNumber: 2,
                  localStatus: 'pending_verification',
                  gatewayStatus: 'MANUAL_REVIEW',
                  settlementState: 'NOT_RECONCILED',
                  reservationHeld: true,
                  isUncertain: true,
                  awaitingReconciliation: true,
                  isManualReview: true,
                  amount: '5000.00',
                  amountPaise: '500000',
                  currency: 'INR',
                  utr: null,
                  upiTrRef: 'YP_TR_2',
                  clientChannel: 'WEB',
                  expiresAt: null,
                  observedAt: null,
                  reconciledAt: null,
                  lastError: 'Amount mismatch detected between bank webhook and rent fee',
                  createdAt: '2026-12-06T11:50:00Z',
                  notes: null,
                  attempts: [],
                  recentAuditEvents: [],
                },
              ],
            }),
            { status: 200 }
          );
        }

        if (url === '/api/owner/payments/youpi-statements/import') {
          const body = JSON.parse(String(init?.body || '{}'));
          postBodies.push({ url, body });
          return new Response(
            JSON.stringify({
              imported: true,
              hostelId: HOSTEL_A,
              batch: {
                importId: 'imp_ui_1',
                idempotentReplay: false,
                totalRows: 1,
                acceptedRows: 1,
                rejectedRows: 0,
                reconciled: 1,
                duplicates: 0,
                conflicts: 0,
                unmatched: 0,
                ignored: 0,
              },
              syncedOrdersCount: 1,
              settledCount: 1,
              settledOrderIds: ['ord_obs_1'],
            }),
            { status: 200 }
          );
        }

        return new Response(JSON.stringify({ gatewayStatus: 'OBSERVED_SUCCESS', settled: false }), { status: 200 });
      });
      vi.stubGlobal('fetch', fetchSpy);

      render(
        <OwnerYoupiReconciliationPanel
          hostels={[{ id: HOSTEL_A, name: 'Hostel Alpha' }]}
          selectedHostelId={HOSTEL_A}
          onReconciliationUpdated={onUpdated}
        />
      );

      await waitFor(() => {
        expect(screen.getByText(/OBSERVED_SUCCESS \(Hold\)/i)).toBeTruthy();
        expect(screen.getByText(/MANUAL_REVIEW \(Hold\)/i)).toBeTruthy();
        expect(screen.getByText(/Amount mismatch detected between bank webhook and rent fee/i)).toBeTruthy();
      });

      const csvInput = screen.getByPlaceholderText(/UPI-STUDENT-stu@okaxis/i);
      fireEvent.change(csvInput, {
        target: {
          value: 'Date,Narration,Deposit Amt.\n06/12/2026,UPI-PAY-412345678901,5000.00',
        },
      });
      fireEvent.click(screen.getByRole('button', { name: /Import & Reconcile Bank CSV/i }));

      await waitFor(() => {
        expect(postBodies).toHaveLength(1);
        expect(postBodies[0].body.hostelId).toBe(HOSTEL_A);
        expect(screen.getByText(/Batch Reconciled \(imp_ui_1\)/i)).toBeTruthy();
        expect(onUpdated).toHaveBeenCalled();
      });

      const bodyText = document.body.textContent ?? '';
      expect(bodyText).not.toContain(MERCH_A_ID);
      expect(bodyText).not.toContain(RA_A_ID);
      expect(bodyText).not.toContain('YOUPI_PG_ADMIN_TOKEN');

      vi.unstubAllGlobals();
    });
  });

  // ---------------------------------------------------------------------------
  // PART D: Student Checkout & Recovery Dialog Component [RTL / JSDOM]
  // ---------------------------------------------------------------------------
  describe('D. Student Checkout, Timeout Recovery & Retry Dialog [RTL / JSDOM]', () => {
    const sampleFee = {
      id: FEE_1,
      month_year: '2026-12',
      due_date: '2026-12-10',
      rent_amount: 5000,
      electricity_amount: 850,
      balance_due: 5000,
      is_deposit: false,
    };

    it('creates order cleanly without client amount, renders QR + UPI URI, holds calmly on customer-submitted & timeout, and supports retry only on FAILED', async () => {
      const apiCalls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
      let statusShouldTimeout = false;

      const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method || 'GET';
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        apiCalls.push({ url, method, body });

        if (url === '/api/payments/youpi/create-order') {
          return new Response(
            JSON.stringify({
              paymentId: PAY_1,
              feeId: FEE_1,
              paymentOrderId: 'ord_ui_1',
              merchantOrderId: 'SK_UI_1',
              attemptId: 'att_ui_1',
              attemptNumber: 1,
              status: 'pending',
              gatewayStatus: 'PENDING',
              settlementState: 'NOT_RECONCILED',
              reservationHeld: false,
              isUncertain: false,
              awaitingReconciliation: false,
              canRetry: false,
              canCancel: true,
              amount: '5000.00',
              amountPaise: '500000',
              upiUri: 'upi://pay?pa=alpha@icici&pn=Hostel%20Alpha&am=5000.00&tr=YP_UI_1',
              upiTrRef: 'YP_UI_1',
              payeeName: 'Hostel Alpha',
              checkoutUrl: 'https://checkout.youpi.test/checkout/ord_ui_1',
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
            }),
            { status: 201 }
          );
        }

        if (url.includes('/api/payments/youpi/preflight')) {
          return new Response(
            JSON.stringify({
              ready: true,
              state: 'ready',
              message: 'Payment service is ready.',
              retryAfterMs: null,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }

        if (url.endsWith('/customer-submitted')) {
          return new Response(
            JSON.stringify({
              status: 'pending_verification',
              gatewayStatus: 'PROCESSING',
              settlementState: 'NOT_RECONCILED',
              reservationHeld: true,
              isUncertain: true,
              awaitingReconciliation: true,
            }),
            { status: 200 }
          );
        }

        if (url.includes('/status?sync=true')) {
          if (statusShouldTimeout) {
            return new Response(JSON.stringify({ error: 'Upstream gateway timeout' }), { status: 504 });
          }
          if (url.includes('/ord_ui_fail/')) {
            return new Response(
              JSON.stringify({
                paymentId: PAY_1,
                feeId: FEE_1,
                paymentOrderId: 'ord_ui_fail',
                merchantOrderId: 'SK_UI_FAIL',
                gatewayStatus: 'FAILED',
                settlementState: 'NOT_RECONCILED',
                reservationHeld: false,
                isUncertain: false,
                canRetry: true,
                canCancel: false,
                amount: '5000.00',
                amountPaise: '500000',
              }),
              { status: 200 }
            );
          }
          if (url.includes('/ord_ui_exp/')) {
            return new Response(
              JSON.stringify({
                paymentId: PAY_1,
                feeId: FEE_1,
                paymentOrderId: 'ord_ui_exp',
                merchantOrderId: 'SK_UI_EXP',
                gatewayStatus: 'EXPIRED',
                settlementState: 'NOT_RECONCILED',
                reservationHeld: false,
                isUncertain: false,
                canRetry: false,
                canCancel: false,
                amount: '5000.00',
                amountPaise: '500000',
              }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({
              paymentId: PAY_1,
              feeId: FEE_1,
              paymentOrderId: 'ord_ui_1',
              merchantOrderId: 'SK_UI_1',
              gatewayStatus: 'PROCESSING',
              settlementState: 'NOT_RECONCILED',
              reservationHeld: true,
              isUncertain: true,
              canRetry: false,
              canCancel: false,
              amount: '5000.00',
              amountPaise: '500000',
            }),
            { status: 200 }
          );
        }

        if (url.endsWith('/retry')) {
          return new Response(
            JSON.stringify({
              paymentId: PAY_1,
              feeId: FEE_1,
              paymentOrderId: 'ord_ui_fail',
              merchantOrderId: 'SK_UI_FAIL',
              attemptId: 'att_ui_2',
              attemptNumber: 2,
              status: 'pending',
              gatewayStatus: 'PENDING',
              settlementState: 'NOT_RECONCILED',
              reservationHeld: false,
              isUncertain: false,
              canRetry: false,
              canCancel: true,
              amount: '5000.00',
              amountPaise: '500000',
              upiUri: 'upi://pay?pa=alpha@icici&am=5000.00&tr=YP_UI_2',
              upiTrRef: 'YP_UI_2',
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
            }),
            { status: 201 }
          );
        }

        return new Response('{}', { status: 200 });
      });
      vi.stubGlobal('fetch', fetchSpy);

      const onChanged = vi.fn();
      const { rerender } = render(
        <StudentYoupiCheckoutDialog
          open={true}
          onOpenChange={vi.fn()}
          fee={sampleFee}
          hostelReady={true}
          gatewayEnabled={true}
          onPaymentStateChanged={onChanged}
        />
      );

      // Start fresh payment -> sends ONLY fee_id & clientChannel (never amount)
      fireEvent.click(await screen.findByRole('button', { name: /Continue to Payment/i }));

      await waitFor(() => {
        expect(screen.getByTestId('youpi-qr-container')).toBeTruthy();
        expect(screen.getByText(/Hosted Checkout/i)).toBeTruthy();
        expect(screen.getByLabelText('UPI Transaction Reference Number (UTR/RRN)')).toBeTruthy();
        expect(document.querySelector('[role="dialog"] svg')).toBeTruthy();
      });

      const createReq = apiCalls.find((c) => c.url === '/api/payments/youpi/create-order');
      expect(createReq?.body).not.toHaveProperty('amount');
      expect(createReq?.body).not.toHaveProperty('amountPaise');
      expect(createReq?.body?.fee_id).toBe(FEE_1);
      expect(createReq?.body?.purpose).toBe('hostel_fee');

      // Enter valid UTR/RRN and submit -> transitions to calm PROCESSING hold, blocks Retry/Cancel
      fireEvent.change(screen.getByTestId('youpi-student-utr-input'), {
        target: { value: '612345678901' },
      });
      fireEvent.click(screen.getByRole('button', { name: /Submit Reference for Verification/i }));
      await waitFor(() => {
        expect(screen.getByText(/Payment Confirmation In Progress/i)).toBeTruthy();
        expect(screen.getByText(/Do NOT pay again or retry/i)).toBeTruthy();
        expect(screen.queryByRole('button', { name: /Retry/i })).toBeNull();
      });

      // Trigger timeout during status check -> calm warning (never says "pay again")
      statusShouldTimeout = true;
      fireEvent.click(screen.getByRole('button', { name: /Refresh Status/i }));
      await waitFor(() => {
        expect(screen.getByText(/Please do NOT pay again — wait a moment and click "Refresh Status"/i)).toBeTruthy();
      });

      // Rerender with a FAILED order -> "Retry Same Order" is permitted and generates Attempt #2
      statusShouldTimeout = false;
      rerender(
        <StudentYoupiCheckoutDialog
          open={true}
          onOpenChange={vi.fn()}
          fee={sampleFee}
          existingOrder={{
            paymentId: PAY_1,
            feeId: FEE_1,
            hostelId: HOSTEL_A,
            paymentOrderId: 'ord_ui_fail',
            merchantOrderId: 'SK_UI_FAIL',
            attemptId: 'att_ui_1',
            attemptNumber: 1,
            localStatus: 'failed',
            gatewayStatus: 'FAILED',
            settlementState: 'NOT_RECONCILED',
            reservationHeld: false,
            isUncertain: false,
            awaitingReconciliation: false,
            canRetry: true,
            canCancel: false,
            isSettled: false,
            amount: '5000.00',
            amountPaise: '500000',
            currency: 'INR',
            utr: null,
            upiTrRef: 'YP_UI_1',
            failureReason: 'Bank timeout on attempt 1',
            expiresAt: null,
            observedAt: null,
            reconciledAt: null,
            lastError: null,
            createdAt: '2026-12-06T12:00:00Z',
            attempts: [],
          }}
          hostelReady={true}
          gatewayEnabled={true}
          onPaymentStateChanged={onChanged}
        />
      );

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Retry Same Order/i })).toBeTruthy();
      });

      fireEvent.click(screen.getByRole('button', { name: /Retry Same Order/i }));
      await waitFor(() => {
        expect(apiCalls.some((c) => c.url === '/api/payments/youpi/orders/ord_ui_fail/retry')).toBe(true);
        expect(screen.getByTestId('youpi-checkout-status-badge')).toHaveTextContent(/Awaiting payment/i);
      });

      // Rerender with an EXPIRED order -> Retry MUST be absent; Start Fresh Payment Order is shown
      rerender(
        <StudentYoupiCheckoutDialog
          open={true}
          onOpenChange={vi.fn()}
          fee={sampleFee}
          existingOrder={{
            paymentId: PAY_1,
            feeId: FEE_1,
            hostelId: HOSTEL_A,
            paymentOrderId: 'ord_ui_exp',
            merchantOrderId: 'SK_UI_EXP',
            attemptId: 'att_ui_exp',
            attemptNumber: 1,
            localStatus: 'expired',
            gatewayStatus: 'EXPIRED',
            settlementState: 'NOT_RECONCILED',
            reservationHeld: false,
            isUncertain: false,
            awaitingReconciliation: false,
            canRetry: false,
            canCancel: false,
            isSettled: false,
            amount: '5000.00',
            amountPaise: '500000',
            currency: 'INR',
            utr: null,
            upiTrRef: 'YP_UI_EXP',
            failureReason: null,
            expiresAt: null,
            observedAt: null,
            reconciledAt: null,
            lastError: null,
            createdAt: '2026-12-06T12:00:00Z',
            attempts: [],
          }}
          hostelReady={true}
          gatewayEnabled={true}
          onPaymentStateChanged={onChanged}
        />
      );
      await waitFor(() => {
        expect(screen.getByText(/Payment Session Expired/i)).toBeTruthy();
        expect(screen.queryByRole('button', { name: /Retry/i })).toBeNull();
        expect(screen.getByRole('button', { name: /Start Fresh Payment Order/i })).toBeTruthy();
      });

      // Rerender with RECONCILED settled order -> shows UTR and confirmed banner
      rerender(
        <StudentYoupiCheckoutDialog
          open={true}
          onOpenChange={vi.fn()}
          fee={sampleFee}
          existingOrder={{
            paymentId: PAY_1,
            feeId: FEE_1,
            hostelId: HOSTEL_A,
            paymentOrderId: 'ord_ui_rec',
            merchantOrderId: 'SK_UI_REC',
            attemptId: 'att_ui_rec',
            attemptNumber: 1,
            localStatus: 'completed',
            gatewayStatus: 'RECONCILED',
            settlementState: 'RECONCILED',
            reservationHeld: false,
            isUncertain: false,
            awaitingReconciliation: false,
            canRetry: false,
            canCancel: false,
            isSettled: true,
            amount: '5000.00',
            amountPaise: '500000',
            currency: 'INR',
            utr: '499988887777',
            upiTrRef: 'YP_UI_REC',
            failureReason: null,
            expiresAt: null,
            observedAt: null,
            reconciledAt: '2026-12-06T14:00:00Z',
            lastError: null,
            createdAt: '2026-12-06T12:00:00Z',
            attempts: [],
          }}
          hostelReady={true}
          gatewayEnabled={true}
          onPaymentStateChanged={onChanged}
        />
      );
      await waitFor(() => {
        expect(screen.getByText(/Rent Payment Confirmed & Reconciled/i)).toBeTruthy();
        expect(screen.getByText(/499988887777/)).toBeTruthy();
      });

      vi.unstubAllGlobals();
    });
  });

  // ---------------------------------------------------------------------------
  // PART E: Stage 3.4 Contract & Recovery Resilience Hardening
  // ---------------------------------------------------------------------------
  describe('E. Stage 3.4 Contract, Timeout & Recovery Resilience', () => {
    it('returns utr, payeeName, attemptNumber, upiTrRef, and failureReason from handleYoupiGetOrderStatus live sync', async () => {
      const client = db.asSupabaseClient();
      db.payments.set(PAY_1, {
        id: PAY_1,
        student_fees_id: FEE_1,
        fee_id: FEE_1,
        student_id: STU_1,
        allocation_id: ALLOC_1,
        hostel_id: HOSTEL_A,
        amount: 5000,
        amount_paid: 5000,
        amount_paise: '500000',
        payment_mode: 'gateway',
        gateway_provider: 'youpi',
        gateway_order_id: 'ord_sync_details',
        reference_number: 'SK_SYNC_DETAILS',
        gateway_attempt_id: 'att_sync_2',
        gateway_attempt_number: 2,
        gateway_status: 'PROCESSING',
        gateway_settlement_state: 'NOT_RECONCILED',
        gateway_reservation_held: true,
        gateway_is_uncertain: true,
        status: 'pending_verification',
        payment_status: 'pending_verification',
      });

      const statusFetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            paymentOrderId: 'ord_sync_details',
            merchantId: MERCH_A_ID,
            merchantOrderId: 'SK_SYNC_DETAILS',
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
            attemptId: 'att_sync_2',
            payeeName: 'Alpha Hostel Residency',
            activeAttempt: {
              attemptId: 'att_sync_2',
              attemptNumber: 2,
              status: 'RECONCILED',
              upiTrRef: 'YP_TR_SYNC_2',
              payeeVpa: 'alpha@icici',
              utr: '412399998888',
            },
            reconciledAt: '2026-12-07T02:00:00Z',
          }),
          { status: 200 }
        )
      );

      const res = await handleYoupiGetOrderStatus(
        new NextRequest('http://localhost:3000/api/payments/youpi/orders/ord_sync_details/status?sync=true'),
        'ord_sync_details',
        {
          getAuthUser: async () => ({ id: USER_STU_1 }),
          getServiceClient: () => client,
          isGatewayEnabled: () => true,
          getBaseUrl: () => 'https://youpi.example',
          buildAdapter: (r) =>
            new YoupiPaymentGatewayAdapter({
              baseUrl: 'https://youpi.example',
              merchantId: r.externalMerchantId,
              apiKey: r.apiKey,
              fetchImpl: statusFetch as unknown as typeof fetch,
            }),
        }
      );

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.settled).toBe(true);
      expect(data.attemptNumber).toBe(2);
      expect(data.upiTrRef).toBe('YP_TR_SYNC_2');
      expect(data.payeeName).toBe('Alpha Hostel Residency');
      expect(data.utr).toBe('412399998888');
    });

    it('fails closed on insecure production CSV URL and returns 504 on YouPI statement timeout', async () => {
      const client = db.asSupabaseClient();
      const origEnv = process.env.NODE_ENV;
      const origAllowHttp = process.env.YOUPI_ALLOW_INSECURE_HTTP;
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      delete process.env.YOUPI_ALLOW_INSECURE_HTTP;

      try {
        const insecureRes = await handleOwnerYoupiStatementImportPost(
          new NextRequest('http://localhost:3000/api/owner/payments/youpi-statements/import', {
            method: 'POST',
            body: JSON.stringify({ hostelId: HOSTEL_A, csvText: 'Date,Amt\n06/12/2026,5000.00' }),
          }),
          {
            getAuthUser: async () => ({ id: OWNER_A }),
            getServiceClient: () => client,
            isGatewayEnabled: () => true,
            getBaseUrl: () => 'http://insecure-youpi.example.com',
            getAdminToken: () => 'adm_secret_test_token',
          }
        );
        expect(insecureRes.status).toBe(503);
        expect((await insecureRes.json()).code).toBe('YOUPI_BASE_URL_INVALID');
      } finally {
        (process.env as Record<string, string | undefined>).NODE_ENV = origEnv;
        if (origAllowHttp !== undefined) process.env.YOUPI_ALLOW_INSECURE_HTTP = origAllowHttp;
      }

      const timeoutErr = new Error('Signal timed out');
      timeoutErr.name = 'TimeoutError';
      const timeoutRes = await handleOwnerYoupiStatementImportPost(
        new NextRequest('http://localhost:3000/api/owner/payments/youpi-statements/import', {
          method: 'POST',
          body: JSON.stringify({ hostelId: HOSTEL_A, csvText: 'Date,Amt\n06/12/2026,5000.00' }),
        }),
        {
          getAuthUser: async () => ({ id: OWNER_A }),
          getServiceClient: () => client,
          isGatewayEnabled: () => true,
          getBaseUrl: () => 'https://youpi.example',
          getAdminToken: () => 'adm_secret_test_token',
          fetchImpl: (async () => {
            throw timeoutErr;
          }) as unknown as typeof fetch,
        }
      );
      expect(timeoutRes.status).toBe(504);
      expect((await timeoutRes.json()).code).toBe('STATEMENT_IMPORT_TIMEOUT');
    });

    it('StudentYoupiCheckoutDialog enters PENDING_VERIFICATION hold safely when create-order returns 504 recoverable=true', async () => {
      const fetchMock = vi.fn(async (url: string) => {
        if (String(url).includes('/api/payments/youpi/preflight')) {
          return new Response(
            JSON.stringify({
              ready: true,
              state: 'ready',
              message: 'Payment service is ready.',
              retryAfterMs: null,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (String(url).includes('/api/payments/youpi/create-order')) {
          return new Response(
            JSON.stringify({
              error: 'Gateway timeout during order creation',
              code: 'UPSTREAM_TIMEOUT',
              recoverable: true,
              paymentId: PAY_1,
              merchantOrderId: 'SK_RECOVER_TIMEOUT',
            }),
            { status: 504 }
          );
        }
        return new Response(
          JSON.stringify({ error: 'Upstream still unavailable' }),
          { status: 502 }
        );
      });
      vi.stubGlobal('fetch', fetchMock);

      const onChanged = vi.fn(async () => {});
      const recoverySampleFee = {
        id: FEE_1,
        month_year: '2026-12',
        due_date: '2026-12-10',
        rent_amount: 5000,
        electricity_amount: 850,
        balance_due: 5000,
        is_deposit: false,
      };
      render(
        <StudentYoupiCheckoutDialog
          open={true}
          onOpenChange={vi.fn()}
          fee={recoverySampleFee}
          existingOrder={null}
          hostelReady={true}
          gatewayEnabled={true}
          onPaymentStateChanged={onChanged}
        />
      );

      fireEvent.click(await screen.findByRole('button', { name: /Continue to Payment/i }));

      await waitFor(() => {
        expect(screen.getByText(/Do NOT pay again or retry/i)).toBeTruthy();
        expect(screen.getByText(/SK_RECOVER_TIMEOUT/)).toBeTruthy();
        expect(screen.queryByRole('button', { name: /Continue to Payment/i })).toBeNull();
      });

      vi.unstubAllGlobals();
    });
  });
});
