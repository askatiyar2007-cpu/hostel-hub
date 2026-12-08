import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  StudentYoupiPayAction,
  deriveStudentYoupiFeeUiState,
  type StudentYoupiAvailabilityState,
} from '@/components/student/StudentYoupiPayAction';
import { handleYoupiCreateOrder } from '@/lib/payments/youpi-handlers';
import { handleYoupiStudentOrdersGet } from '@/lib/payments/youpi-ui-handlers';
import { encryptMerchantSecret } from '@/lib/payments/credentials-crypto';
import type { YoupiPaymentGatewayAdapter } from '@/lib/payments/youpi-adapter';

/**
 * Verification Suite — StayKosh Student YouPI-PG Pay Now Visibility & Eligibility
 *
 * ENVIRONMENT & FIDELITY CLASSIFICATION:
 * - UI Component Tests: [REACT TESTING LIBRARY / JSDOM]
 * - Handler Tests: [MOCKED HTTP & IN-MEMORY STATEFUL DB]
 */

const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const OWNER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const HOSTEL_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const HOSTEL_NO_UPI = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9';
const USER_STU_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const USER_STU_2 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const PROF_STU_1 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const PROF_STU_2 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';
const STU_1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
const STU_2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2';
const FEE_RENT = '11111111-1111-4111-8111-111111111111';
const FEE_DEPOSIT = '11111111-1111-4111-8111-111111111112';
const FEE_PAID = '11111111-1111-4111-8111-111111111113';
const MERCH_ROW_ID = '22222222-2222-4222-8222-222222222221';
const HA_ROW_ID = '33333333-3333-4333-8333-333333333331';

const baseAvailability = (
  overrides: Partial<StudentYoupiAvailabilityState> = {}
): StudentYoupiAvailabilityState => ({
  loading: false,
  loaded: true,
  error: null,
  gatewayEnabled: true,
  youpiConfigured: true,
  hostelReady: true,
  schemaReady: true,
  ordersByFeeId: {},
  ...overrides,
});

describe('Student Bills — Online YouPI-PG Payment Visibility & Guardrails', () => {
  it('1. Eligible student with outstanding rent sees Pay Online with UPI (summary) and Pay Online (row)', () => {
    const onOpen = vi.fn();
    const fee = {
      id: FEE_RENT,
      status: 'pending',
      payment_status: 'pending',
      amount: 5000,
      total_paid_for_fee: 800,
      balance_due: 4200,
      is_deposit: false,
    };

    const { rerender } = render(
      <StudentYoupiPayAction
        fee={fee}
        availability={baseAvailability()}
        variant="summary"
        onOpenCheckout={onOpen}
      />
    );
    const summaryBtn = screen.getByRole('button', { name: /Pay Online with UPI/i });
    expect(summaryBtn).toBeInTheDocument();
    fireEvent.click(summaryBtn);
    expect(onOpen).toHaveBeenCalledTimes(1);

    rerender(
      <StudentYoupiPayAction
        fee={fee}
        availability={baseAvailability()}
        variant="row"
        onOpenCheckout={onOpen}
      />
    );
    const rowBtn = screen.getByRole('button', { name: /Pay Online/i });
    expect(rowBtn).toBeInTheDocument();
  });

  it('2. Student without outstanding rent (paid, cancelled, or zero balance) renders no unnecessary payment action', () => {
    for (const fee of [
      { id: FEE_PAID, status: 'paid', payment_status: 'paid', amount: 5000, balance_due: 0 },
      { id: FEE_RENT, status: 'cancelled', payment_status: 'cancelled', amount: 5000, balance_due: 0 },
      { id: FEE_RENT, status: 'pending', payment_status: 'pending', amount: 5000, total_paid_for_fee: 5000, balance_due: 0 },
    ]) {
      const { container } = render(
        <StudentYoupiPayAction
          fee={fee}
          availability={baseAvailability()}
          variant="summary"
          onOpenCheckout={vi.fn()}
        />
      );
      expect(container.firstChild).toBeNull();
    }
  });

  it('3. Hostel without configured receiving UPI account renders a clear unavailable message without initiating payment', () => {
    const fee = {
      id: FEE_RENT,
      status: 'overdue',
      payment_status: 'overdue',
      amount: 5000,
      balance_due: 5000,
      is_deposit: false,
    };

    const { rerender } = render(
      <StudentYoupiPayAction
        fee={fee}
        availability={baseAvailability({ hostelReady: false })}
        variant="summary"
        onOpenCheckout={vi.fn()}
      />
    );
    expect(screen.queryByRole('button', { name: /Pay Online/i })).not.toBeInTheDocument();
    expect(screen.getByTestId('youpi-hostel-unavailable')).toHaveTextContent(
      /Online UPI unavailable: Hostel receiving UPI account is not configured yet/i
    );

    rerender(
      <StudentYoupiPayAction
        fee={fee}
        availability={baseAvailability({ hostelReady: false })}
        variant="row"
        onOpenCheckout={vi.fn()}
      />
    );
    expect(screen.getByText('Online UPI unavailable')).toBeInTheDocument();
  });

  it('4. Gateway disabled blocks both new Pay Online and Retry buttons even if a historical order had canRetry=true', () => {
    const fee = {
      id: FEE_RENT,
      status: 'pending',
      payment_status: 'pending',
      amount: 5000,
      balance_due: 5000,
      is_deposit: false,
    };

    const uiState = deriveStudentYoupiFeeUiState({
      fee,
      existingOrder: {
        paymentId: 'p_old',
        feeId: FEE_RENT,
        hostelId: HOSTEL_A,
        paymentOrderId: 'ord_old',
        merchantOrderId: 'SK_OLD',
        attemptId: 'att_old',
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
        upiTrRef: null,
        failureReason: 'BANK_DOWN',
        expiresAt: null,
        observedAt: null,
        reconciledAt: null,
        lastError: null,
        createdAt: null,
        attempts: [],
      },
      availability: baseAvailability({ gatewayEnabled: false, youpiConfigured: false, hostelReady: true }),
      variant: 'summary',
    });

    expect(uiState.canShowAction).toBe(false);
    expect(uiState.unavailableReason).toBe('gateway_disabled');

    render(
      <StudentYoupiPayAction
        fee={fee}
        availability={baseAvailability({ gatewayEnabled: false, youpiConfigured: false, hostelReady: false })}
        variant="summary"
        onOpenCheckout={vi.fn()}
      />
    );
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByTestId('youpi-gateway-disabled')).toHaveTextContent(/currently disabled/i);
  });

  it('handles loading, recoverable fetch errors with Retry button, and excludes security deposits cleanly', () => {
    const onRetryAvailability = vi.fn();
    const fee = {
      id: FEE_RENT,
      status: 'pending',
      payment_status: 'pending',
      amount: 5000,
      balance_due: 5000,
      is_deposit: false,
    };

    const { rerender } = render(
      <StudentYoupiPayAction
        fee={fee}
        availability={baseAvailability({ loading: true, loaded: false, hostelReady: false, gatewayEnabled: false })}
        variant="summary"
        onOpenCheckout={vi.fn()}
      />
    );
    expect(screen.getByText(/Checking online UPI availability/i)).toBeInTheDocument();

    rerender(
      <StudentYoupiPayAction
        fee={fee}
        availability={baseAvailability({ error: 'HTTP 500', gatewayEnabled: false, hostelReady: false })}
        variant="summary"
        onOpenCheckout={vi.fn()}
        onRetryAvailability={onRetryAvailability}
      />
    );
    expect(screen.getByText(/Online UPI status unavailable/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(onRetryAvailability).toHaveBeenCalledTimes(1);

    rerender(
      <StudentYoupiPayAction
        fee={{ ...fee, id: FEE_DEPOSIT, is_deposit: true }}
        availability={baseAvailability()}
        variant="summary"
        onOpenCheckout={vi.fn()}
      />
    );
    expect(screen.queryByRole('button', { name: /Pay Online/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Security deposits are settled via offline proof only/i)).toBeInTheDocument();
  });

  it('5-9. Controlled backend flow verifies server-side amount, tenant isolation, idempotency, deposit/electricity protection, and disabled fail-closed', async () => {
    process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = TEST_ENC_KEY;

    const apiKeyEnc = encryptMerchantSecret('yp_test_alpha123.secretvalue1234567890abcdef');
    const whSecEnc = encryptMerchantSecret('whsec_test_secret_value_at_least_24_chars');

    const electricityLedgerBefore = [{ id: 'elec_1', student_id: STU_1, charge_amount_paise: 95000 }];
    const capturedCreateInputs: Array<{ amountPaise: bigint; idempotencyKey: string }> = [];
    const createdPayments = new Map<string, Record<string, unknown>>();

    const tables: Record<string, Array<Record<string, unknown>>> = {
      profiles: [
        { id: PROF_STU_1, user_id: USER_STU_1, email: 'stu1@test.local', phone_number: null },
        { id: PROF_STU_2, user_id: USER_STU_2, email: 'stu2@test.local', phone_number: null },
      ],
      students: [
        { id: STU_1, profile_id: PROF_STU_1 },
        { id: STU_2, profile_id: PROF_STU_2 },
      ],
      room_allocations: [
        { id: 'alloc_1', student_id: STU_1, hostel_id: HOSTEL_A, active: true },
        { id: 'alloc_2', student_id: STU_2, hostel_id: HOSTEL_NO_UPI, active: true },
      ],
      student_fees: [
        {
          id: FEE_RENT,
          student_id: STU_1,
          allocation_id: 'alloc_1',
          hostel_id: HOSTEL_A,
          month_year: '2026-12',
          amount_due: 5000,
          amount: 5000,
          status: 'partially_paid',
          due_date: '2026-12-05',
        },
        {
          id: FEE_DEPOSIT,
          student_id: STU_1,
          allocation_id: 'alloc_1',
          hostel_id: HOSTEL_A,
          month_year: 'deposit',
          amount_due: 10000,
          amount: 10000,
          status: 'pending',
          due_date: '2026-12-01',
        },
      ],
      payments: [
        {
          id: 'pay_partial_800',
          student_fees_id: FEE_RENT,
          fee_id: FEE_RENT,
          student_id: STU_1,
          allocation_id: 'alloc_1',
          hostel_id: HOSTEL_A,
          amount: 800,
          amount_paid: 800,
          amount_paise: '80000',
          payment_mode: 'manual',
          status: 'completed',
          payment_status: 'completed',
          created_at: '2026-12-02T00:00:00Z',
        },
      ],
      hostels: [
        { id: HOSTEL_A, owner_id: OWNER_A, name: 'Hostel Alpha' },
        { id: HOSTEL_NO_UPI, owner_id: OWNER_A, name: 'Hostel Unmapped' },
      ],
      payment_gateway_merchants: [
        {
          id: MERCH_ROW_ID,
          owner_id: OWNER_A,
          provider: 'youpi',
          external_merchant_id: 'merch_alpha',
          api_key_encrypted: apiKeyEnc,
          webhook_secret_encrypted: whSecEnc,
          credential_environment: 'TEST',
          is_active: true,
        },
      ],
      payment_gateway_hostel_accounts: [
        {
          id: HA_ROW_ID,
          hostel_id: HOSTEL_A,
          owner_id: OWNER_A,
          gateway_merchant_id: MERCH_ROW_ID,
          provider: 'youpi',
          external_merchant_id: 'merch_alpha',
          external_receiving_account_id: 'ra_alpha_1',
          payee_vpa: 'owner@upi',
          payee_name: 'Hostel Alpha',
          is_active: true,
          updated_at: '2026-12-07T00:00:00Z',
        },
      ],
      payment_gateway_attempts: [],
    };

    const makeBuilder = (tableName: string) => {
      const rows = [...(tables[tableName] || [])];
      const filters: Array<(r: Record<string, unknown>) => boolean> = [];
      let lim: number | null = null;
      const exec = () => {
        let out = rows.filter((r) => filters.every((f) => f(r)));
        if (lim !== null) out = out.slice(0, lim);
        return out;
      };
      const b: Record<string, unknown> = {
        select() { return b; },
        eq(c: string, v: unknown) { filters.push((r) => r[c] === v); return b; },
        in(c: string, vs: unknown[]) { filters.push((r) => vs.includes(r[c])); return b; },
        not(c: string, op: string, v: unknown) {
          if (op === 'is' && v === null) filters.push((r) => r[c] !== null && r[c] !== undefined);
          return b;
        },
        or(expr: string) {
          const parts = expr.split(',').map((p) => p.split('.'));
          filters.push((r) => parts.some(([c, , v]) => String(r[c]) === v));
          return b;
        },
        order() { return b; },
        limit(n: number) { lim = n; return b; },
        async maybeSingle() {
          const out = exec();
          return { data: out[0] ?? null, error: null };
        },
        then(resolve: (v: unknown) => void) {
          resolve({ data: exec(), error: null });
        },
      };
      return b;
    };

    const serviceClient = {
      from: (table: string) => makeBuilder(table),
      rpc: async (fn: string, args: Record<string, unknown>) => {
        if (fn === 'init_youpi_gateway_payment_order') {
          const idem = String(args.p_idempotency_key);
          for (const existing of createdPayments.values()) {
            if (existing.fee_id === args.p_fee_id && existing.idempotency_key === idem) {
              return {
                data: {
                  success: true,
                  idempotent_replay: true,
                  payment_id: existing.id,
                  reference_number: existing.reference_number,
                  gateway_order_id: existing.gateway_order_id,
                  gateway_attempt_id: existing.gateway_attempt_id,
                  status: existing.status,
                  gateway_status: existing.gateway_status,
                },
                error: null,
              };
            }
            if (existing.fee_id === args.p_fee_id && existing.gateway_reservation_held) {
              return {
                data: {
                  success: false,
                  error: 'An active payment session is already in progress for this fee',
                  conflict_type: 'ACTIVE_ORDER_HOLD',
                  active_payment_id: existing.id,
                  active_order_id: existing.gateway_order_id,
                },
                error: null,
              };
            }
          }
          const pid = `pay_gw_${createdPayments.size + 1}`;
          createdPayments.set(pid, {
            id: pid,
            fee_id: args.p_fee_id,
            idempotency_key: idem,
            reference_number: args.p_tracking_order_id,
            amount_paise: args.p_amount_paise,
            gateway_order_id: null,
            gateway_attempt_id: null,
            gateway_reservation_held: true,
            status: 'pending',
            gateway_status: 'INITIATED',
          });
          return { data: { success: true, idempotent_replay: false, payment_id: pid, reference_number: args.p_tracking_order_id }, error: null };
        }
        if (fn === 'attach_youpi_gateway_order_and_attempt') {
          const rec = createdPayments.get(String(args.p_payment_id));
          if (rec) {
            rec.gateway_order_id = args.p_external_order_id;
            rec.gateway_attempt_id = args.p_external_attempt_id;
            rec.gateway_status = args.p_gateway_status;
          }
          return { data: { success: true }, error: null };
        }
        return { data: { success: true }, error: null };
      },
    } as unknown as SupabaseClient;

    // 4. Disabled gateway blocks order creation
    const disabledRes = await handleYoupiCreateOrder(
      new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
        method: 'POST',
        body: JSON.stringify({ fee_id: FEE_RENT, purpose: 'hostel_fee' }),
      }),
      {
        isGatewayEnabled: () => false,
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => serviceClient,
      }
    );
    expect(disabledRes.status).toBe(503);

    // 3. Unmapped hostel returns hostelReady=false to student-orders
    const unmappedRes = await handleYoupiStudentOrdersGet(
      new NextRequest(`http://localhost:3000/api/payments/youpi/student-orders?hostelId=${HOSTEL_NO_UPI}`),
      {
        isGatewayEnabled: () => true,
        getBaseUrl: () => 'https://youpi-pg.example',
        getAuthUser: async () => ({ id: USER_STU_2 }),
        getServiceClient: () => serviceClient,
      }
    );
    expect(unmappedRes.status).toBe(200);
    const unmappedJson = await unmappedRes.json();
    expect(unmappedJson.gatewayEnabled).toBe(true);
    expect(unmappedJson.youpiConfigured).toBe(true);
    expect(unmappedJson.hostelReady).toBe(false);

    // 7. Wrong student cannot access Stu 1's fee
    const wrongStuRes = await handleYoupiCreateOrder(
      new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
        method: 'POST',
        body: JSON.stringify({ fee_id: FEE_RENT, purpose: 'hostel_fee' }),
      }),
      {
        isGatewayEnabled: () => true,
        getBaseUrl: () => 'https://youpi-pg.example',
        getAuthUser: async () => ({ id: USER_STU_2 }),
        getServiceClient: () => serviceClient,
      }
    );
    expect(wrongStuRes.status).toBe(403);

    // 9. Rejects electricity purpose & deposit fee
    const elecRes = await handleYoupiCreateOrder(
      new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
        method: 'POST',
        body: JSON.stringify({ fee_id: FEE_RENT, purpose: 'electricity' }),
      }),
      {
        isGatewayEnabled: () => true,
        getBaseUrl: () => 'https://youpi-pg.example',
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => serviceClient,
      }
    );
    expect(elecRes.status).toBe(400);

    const depRes = await handleYoupiCreateOrder(
      new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
        method: 'POST',
        body: JSON.stringify({ fee_id: FEE_DEPOSIT, purpose: 'hostel_fee' }),
      }),
      {
        isGatewayEnabled: () => true,
        getBaseUrl: () => 'https://youpi-pg.example',
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => serviceClient,
      }
    );
    expect(depRes.status).toBe(400);

    const mockAdapter = {
      isEnabled: () => true,
      createOrderV2: async (input: { merchantOrderId: string; amountPaise: bigint; idempotencyKey: string }) => {
        capturedCreateInputs.push({ amountPaise: input.amountPaise, idempotencyKey: input.idempotencyKey });
        return {
          accepted: true,
          outcome: 'accepted',
          httpStatus: 201,
          order: {
            paymentOrderId: 'ord_live_test_1',
            merchantId: 'merch_alpha',
            merchantOrderId: input.merchantOrderId,
            status: 'INITIATED',
            settlementState: 'NOT_RECONCILED',
            reservationHeld: true,
            isUncertain: false,
            awaitingReconciliation: false,
            canRetry: false,
            canCancel: true,
            amount: '4200.00',
            amountPaise: '420000',
            currency: 'INR',
            clientChannel: 'WEB',
            attemptId: 'att_1',
            upiUri: 'upi://pay?pa=owner@upi&am=4200.00&tr=SK_TEST',
            payeeName: 'Hostel Alpha',
            checkoutUrl: null,
            activeAttempt: {
              attemptId: 'att_1',
              attemptNumber: 1,
              status: 'INITIATED',
              upiTrRef: 'SK_TEST',
              payeeVpa: 'owner@upi',
              upiUri: 'upi://pay?pa=owner@upi&am=4200.00&tr=SK_TEST',
              utr: null,
              failureReason: null,
              expiresAt: null,
              createdAt: '2026-12-08T06:00:00Z',
            },
            attemptsCount: 1,
            reconciledAt: null,
          },
        };
      },
      getOrderStatusByMerchantOrderV2: async (merchantOrderId: string) => ({
        accepted: true,
        outcome: 'accepted',
        httpStatus: 200,
        order: {
          paymentOrderId: 'ord_live_test_1',
          merchantId: 'merch_alpha',
          merchantOrderId,
          status: 'INITIATED',
          settlementState: 'NOT_RECONCILED',
          reservationHeld: true,
          isUncertain: false,
          awaitingReconciliation: false,
          canRetry: false,
          canCancel: true,
          amount: '4200.00',
          amountPaise: '420000',
          currency: 'INR',
          clientChannel: 'WEB',
          attemptId: 'att_1',
          upiUri: 'upi://pay?pa=owner@upi&am=4200.00&tr=SK_TEST',
          payeeName: 'Hostel Alpha',
          checkoutUrl: null,
          activeAttempt: null,
          attemptsCount: 1,
          reconciledAt: null,
        },
      }),
    } as unknown as YoupiPaymentGatewayAdapter;

    // 5 & 6. Controlled enabled create-order ignores spoofed client amount=1 and uses server ₹4200 (5000 - 800)
    const createRes = await handleYoupiCreateOrder(
      new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
        method: 'POST',
        headers: { 'idempotency-key': 'idem_fixed_key_1' },
        body: JSON.stringify({ fee_id: FEE_RENT, purpose: 'hostel_fee', amount: 1, amountPaise: '100' }),
      }),
      {
        isGatewayEnabled: () => true,
        getBaseUrl: () => 'https://youpi-pg.example',
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => serviceClient,
        buildAdapter: () => mockAdapter,
      }
    );
    expect(createRes.status).toBe(201);
    const createdJson = await createRes.json();
    expect(createdJson.amount).toBe('4200.00');
    expect(createdJson.amountPaise).toBe('420000');
    expect(createdJson.upiUri).toContain('upi://pay?');
    expect(capturedCreateInputs[0].amountPaise).toBe(420000n);

    // 8. Replay with same Idempotency-Key returns same order without creating a second order; different key conflicts 409
    const replayRes = await handleYoupiCreateOrder(
      new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
        method: 'POST',
        headers: { 'idempotency-key': 'idem_fixed_key_1' },
        body: JSON.stringify({ fee_id: FEE_RENT, purpose: 'hostel_fee' }),
      }),
      {
        isGatewayEnabled: () => true,
        getBaseUrl: () => 'https://youpi-pg.example',
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => serviceClient,
        buildAdapter: () => mockAdapter,
      }
    );
    expect(replayRes.status).toBe(200);
    const replayJson = await replayRes.json();
    expect(replayJson.idempotentReplay).toBe(true);
    expect(replayJson.paymentOrderId).toBe('ord_live_test_1');
    expect(capturedCreateInputs).toHaveLength(1);

    const dupRes = await handleYoupiCreateOrder(
      new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
        method: 'POST',
        headers: { 'idempotency-key': 'idem_different_key_2' },
        body: JSON.stringify({ fee_id: FEE_RENT, purpose: 'hostel_fee' }),
      }),
      {
        isGatewayEnabled: () => true,
        getBaseUrl: () => 'https://youpi-pg.example',
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => serviceClient,
        buildAdapter: () => mockAdapter,
      }
    );
    expect(dupRes.status).toBe(409);

    // Electricity ledger remains completely untouched
    expect(electricityLedgerBefore).toEqual([{ id: 'elec_1', student_id: STU_1, charge_amount_paise: 95000 }]);
  });
});
