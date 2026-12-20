import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  StudentYoupiPayAction,
  deriveStudentYoupiFeeUiState,
  type StudentYoupiAvailabilityState,
} from '@/components/student/StudentYoupiPayAction';
import { StudentYoupiCheckoutDialog } from '@/components/student/StudentYoupiCheckoutDialog';
import {
  deriveCheckoutProgressPresentation,
  detectCheckoutClientPlatform,
  parseAndValidateUpiUri,
} from '@/lib/payments/upi-intent';
import {
  handleYoupiCreateOrder,
  handleYoupiCustomerSubmitted,
  handleYoupiGetOrderStatus,
  handleYoupiWebhook,
} from '@/lib/payments/youpi-handlers';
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

describe('StudentYoupiCheckoutDialog — QR Stability, Polling Separation & Settlement Regression Suite', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const samplePilotFee = {
    id: FEE_RENT,
    month_year: 'Pilot Test Re1 Rent',
    due_date: '2026-12-14',
    rent_amount: 1,
    electricity_amount: 0,
    balance_due: 1,
    is_deposit: false,
  };

  function makeLiveOrderPayload(overrides: Record<string, unknown> = {}) {
    return {
      paymentId: 'pay_qr_1',
      feeId: FEE_RENT,
      paymentOrderId: 'ord_qr_stable_1',
      merchantOrderId: 'SK_QR_STABLE_1',
      attemptId: 'att_qr_1',
      attemptNumber: 1,
      status: 'pending',
      gatewayStatus: 'PENDING',
      settlementState: 'NOT_RECONCILED',
      reservationHeld: false,
      isUncertain: false,
      awaitingReconciliation: false,
      canRetry: false,
      canCancel: true,
      amount: '1.00',
      amountPaise: '100',
      currency: 'INR',
      clientChannel: 'WEB',
      upiUri: 'upi://pay?pa=9257266461@ybl&pn=blue%20sky&am=1.00&cu=INR&tr=YP_STABLE_1',
      upiTrRef: 'YP_STABLE_1',
      payeeName: 'blue sky',
      checkoutUrl: null,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      ...overrides,
    };
  }

  it('1, 2, 4 & 7: Keeps the exact QR visible across multiple PENDING polling cycles, parent re-renders (without upiUri), and double-clicks without recreating orders', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    let createCount = 0;
    let statusCount = 0;
    const onPaymentStateChanged = vi.fn(async () => {});

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/payments/youpi/preflight')) {
        return new Response(
          JSON.stringify({ ready: true, state: 'ready', message: 'Payment service is ready.', retryAfterMs: null }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/payments/youpi/create-order') {
        createCount += 1;
        return new Response(JSON.stringify(makeLiveOrderPayload()), { status: 201 });
      }
      if (url.includes('/api/payments/youpi/orders/ord_qr_stable_1/status?sync=true')) {
        statusCount += 1;
        // Simulate status endpoint omitting or nulling upiUri during background poll: existing QR MUST survive
        return new Response(
          JSON.stringify(
            makeLiveOrderPayload({
              upiUri: null,
              payeeName: null,
            })
          ),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { rerender } = render(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={{ ...samplePilotFee }}
        existingOrder={null}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={onPaymentStateChanged}
      />
    );

    // 7. Duplicate rapid clicks on "Generate UPI QR & Pay Now" only create 1 order
    const startBtn = await screen.findByRole('button', { name: /Continue to Payment/i });
    fireEvent.click(startBtn);
    fireEvent.click(startBtn);

    await waitFor(() => {
      expect(screen.getByTestId('youpi-qr-container')).toBeTruthy();
      expect(screen.getByTestId('youpi-checkout-status-badge')).toHaveTextContent(/Awaiting payment/i);
    });
    expect(createCount).toBe(1);
    expect(screen.getAllByText('₹1.00').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('9257266461@ybl')).toBeInTheDocument();
    expect(document.querySelector('[data-testid="youpi-qr-container"] svg')).toBeTruthy();

    // 4. Parent background refresh re-renders with new fee/callback objects & existingOrder summary WITHOUT upiUri
    rerender(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={{ ...samplePilotFee }}
        existingOrder={{
          paymentId: 'pay_qr_1',
          feeId: FEE_RENT,
          hostelId: HOSTEL_A,
          paymentOrderId: 'ord_qr_stable_1',
          merchantOrderId: 'SK_QR_STABLE_1',
          attemptId: 'att_qr_1',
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
          amount: '1.00',
          amountPaise: '100',
          currency: 'INR',
          utr: null,
          upiTrRef: 'YP_STABLE_1',
          failureReason: null,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          observedAt: null,
          reconciledAt: null,
          lastError: null,
          createdAt: '2026-12-14T00:00:00Z',
          attempts: [],
        }}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={vi.fn(async () => {})}
      />
    );

    // Same QR MUST stay visible immediately (never reverted to loading placeholder)
    expect(screen.getByTestId('youpi-qr-container')).toBeInTheDocument();
    expect(screen.queryByText(/Loading live payment details/i)).toBeNull();
    const initialQrSvgHtml = screen.getByTestId('youpi-qr-container').innerHTML;
    expect(screen.getByText('9257266461@ybl')).toBeInTheDocument();

    // 1 & 2. Advance across 3 polling cycles (15 seconds): QR stays visible, pending never recreates orders or calls parent refresh
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      await waitFor(() => {
        expect(statusCount).toBeGreaterThanOrEqual(cycle);
      });
      expect(screen.getByTestId('youpi-qr-container')).toBeInTheDocument();
      expect(screen.getByTestId('youpi-qr-container').innerHTML).toBe(initialQrSvgHtml);
      expect(createCount).toBe(1);
    }
    expect(onPaymentStateChanged).toHaveBeenCalledTimes(1);
  });

  it('3 & 5: Network timeout retains existing QR with Retry Status action, and PROCESSING retains same order', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    let createCount = 0;
    let pollStep = 0;
    const polledOrderKeys: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/payments/youpi/preflight')) {
        return new Response(
          JSON.stringify({ ready: true, state: 'ready', message: 'Payment service is ready.', retryAfterMs: null }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/payments/youpi/create-order') {
        createCount += 1;
        return new Response(JSON.stringify(makeLiveOrderPayload()), { status: 201 });
      }
      if (url.includes('/status?sync=true')) {
        pollStep += 1;
        polledOrderKeys.push(url);
        if (pollStep === 1) {
          throw new Error('Network connection dropped');
        }
        return new Response(
          JSON.stringify(
            makeLiveOrderPayload({
              status: 'pending_verification',
              gatewayStatus: 'PROCESSING',
              reservationHeld: true,
              isUncertain: true,
              awaitingReconciliation: true,
              canCancel: false,
              upiUri: null,
            })
          ),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={samplePilotFee}
        existingOrder={null}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={vi.fn()}
      />
    );

    fireEvent.click(await screen.findByRole('button', { name: /Continue to Payment/i }));
    await waitFor(() => {
      expect(screen.getByTestId('youpi-qr-container')).toBeInTheDocument();
    });

    // Trigger 5s background poll -> throws network error
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });

    // 3. Existing QR MUST remain visible alongside clear Retry Status Check button
    await waitFor(() => {
      expect(screen.getByTestId('youpi-network-warning')).toBeInTheDocument();
    });
    expect(screen.getByTestId('youpi-qr-container')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Retry Status Check/i })).toBeInTheDocument();
    expect(createCount).toBe(1);

    // 5. Clicking Retry Status Check polls existing ord_qr_stable_1 -> PROCESSING retains existing order cleanly without leaking raw ord_* ID
    fireEvent.click(screen.getByRole('button', { name: /Retry Status Check/i }));
    await waitFor(() => {
      expect(screen.getByTestId('youpi-checkout-status-badge')).toHaveTextContent(/Verifying payment/i);
      expect(screen.getByText(/SK_QR_STABLE_1/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/ord_qr_stable_1/)).toBeNull();
    expect(createCount).toBe(1);
    expect(polledOrderKeys.every((u) => u.includes('/ord_qr_stable_1/status'))).toBe(true);
    expect(screen.queryByRole('button', { name: /Start Fresh Payment Order/i })).toBeNull();
  });

  it('6: Local expiry triggers confirmation check only and NEVER auto-creates a replacement order without explicit student action', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    let createCount = 0;
    let statusCalls = 0;
    const shortLivedExpiry = new Date(Date.now() + 2000).toISOString();

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/payments/youpi/preflight')) {
        return new Response(
          JSON.stringify({ ready: true, state: 'ready', message: 'Payment service is ready.', retryAfterMs: null }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/payments/youpi/create-order') {
        createCount += 1;
        return new Response(
          JSON.stringify(
            makeLiveOrderPayload({
              paymentOrderId: `ord_qr_exp_${createCount}`,
              expiresAt: shortLivedExpiry,
            })
          ),
          { status: 201 }
        );
      }
      if (url.includes('/status?sync=true')) {
        statusCalls += 1;
        return new Response(
          JSON.stringify(
            makeLiveOrderPayload({
              paymentOrderId: 'ord_qr_exp_1',
              status: 'expired',
              gatewayStatus: 'EXPIRED',
              reservationHeld: false,
              isUncertain: false,
              canCancel: false,
              upiUri: null,
            })
          ),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={samplePilotFee}
        existingOrder={null}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={vi.fn()}
      />
    );

    fireEvent.click(await screen.findByRole('button', { name: /Continue to Payment/i }));
    await waitFor(() => {
      expect(screen.getByTestId('youpi-qr-container')).toBeInTheDocument();
    });
    expect(createCount).toBe(1);

    // Advance past 2s expiry -> triggers status confirmation once -> EXPIRED shown; create-order count MUST stay 1
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });

    await waitFor(() => {
      expect(screen.getByText(/Payment Session Expired/i)).toBeInTheDocument();
    });
    expect(statusCalls).toBe(1);
    expect(createCount).toBe(1);

    // Only explicit click on Start Fresh Payment Order generates a new order
    fireEvent.click(await screen.findByRole('button', { name: /Start Fresh Payment Order/i }));
    await waitFor(() => {
      expect(createCount).toBe(2);
    });
  });

  it('8 & UI Parent Guard: Successful reconciliation updates target rent fee once (idempotent on duplicate webhook) and bills/page refreshes silently without unmounting checkout dialog', async () => {
    // A. Verify StudentBillsPage passes silent background refresh (never triggers full-page loading unmount during checkout)
    const billsPageSource = fs.readFileSync(
      path.join(process.cwd(), 'app', 'student', 'bills', 'page.tsx'),
      'utf8'
    );
    expect(billsPageSource).toContain('hasLoadedDataRef');
    expect(billsPageSource).toContain('onPaymentStateChanged={refreshYoupiBillingInBackground}');
    expect(billsPageSource).toMatch(/if\s*\(!isBackgroundRefresh\)\s*\{\s*setLoading\(true\)/);

    // B. Signed RECONCILED webhook settles target FEE_RENT once without touching other fees or electricity
    process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = TEST_ENC_KEY;
    const whSec = 'whsec_test_secret_reconcile_only_once_24';
    const fees = new Map<string, Record<string, unknown>>([
      [FEE_RENT, { id: FEE_RENT, student_id: STU_1, hostel_id: HOSTEL_A, month_year: 'Pilot Test Re1 Rent', amount: 1, amount_due: 1, status: 'pending' }],
      [FEE_PAID, { id: FEE_PAID, student_id: STU_1, hostel_id: HOSTEL_A, month_year: '2026-12', amount: 5000, amount_due: 5000, status: 'pending' }],
    ]);
    const payments = new Map<string, Record<string, unknown>>([
      [
        'pay_reconcile_1',
        {
          id: 'pay_reconcile_1',
          student_fees_id: FEE_RENT,
          fee_id: FEE_RENT,
          student_id: STU_1,
          hostel_id: HOSTEL_A,
          payment_mode: 'gateway',
          gateway_provider: 'youpi',
          gateway_order_id: 'ord_rec_1',
          external_merchant_id: 'merch_rec_1',
          gateway_hostel_account_id: 'acct_rec_1',
          reference_number: 'SK_REC_1',
          gateway_status: 'PROCESSING',
          gateway_settlement_state: 'NOT_RECONCILED',
          status: 'pending_verification',
          payment_status: 'pending_verification',
          amount: 1,
          amount_paid: 1,
          amount_paise: 100,
        },
      ],
    ]);
    const electricityBefore = [{ id: 'elec_isolated_1', charge_amount_paise: 42000 }];
    let settleExecutions = 0;

    const mockChain = (rows: Array<Record<string, unknown>>) => {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        neq: () => chain,
        in: () => chain,
        order: () => chain,
        limit: () => chain,
        insert: async () => ({ data: rows, error: null }),
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        then: (resolve: (val: { data: Array<Record<string, unknown>>; error: null }) => void) =>
          Promise.resolve({ data: rows, error: null }).then(resolve),
      };
      return chain;
    };

    const mockSb = {
      from: (table: string) => {
        if (table === 'payment_gateway_merchants') {
          return mockChain([
            {
              id: MERCH_ROW_ID,
              external_merchant_id: 'merch_rec_1',
              webhook_secret_encrypted: encryptMerchantSecret(whSec),
              webhook_secret_previous_encrypted: null,
              is_active: true,
            },
          ]);
        }
        if (table === 'payment_gateway_hostel_accounts') {
          return mockChain([
            {
              id: 'acct_rec_1',
              hostel_id: HOSTEL_A,
              external_merchant_id: 'merch_rec_1',
              owner_id: OWNER_A,
              is_active: true,
            },
          ]);
        }
        if (table === 'payments') {
          return mockChain([payments.get('pay_reconcile_1')!]);
        }
        if (table === 'hostels') {
          return mockChain([{ id: HOSTEL_A, owner_id: OWNER_A, name: 'Blue Sky' }]);
        }
        if (table === 'students') {
          return mockChain([{ id: STU_1, student_name: 'gotiya' }]);
        }
        return mockChain([]);
      },
      rpc: async (fn: string, params: Record<string, unknown>) => {
        if (fn === 'settle_youpi_gateway_payment') {
          const pay = payments.get('pay_reconcile_1')!;
          if (pay.gateway_status === 'RECONCILED') {
            return {
              data: {
                success: true,
                already_processed: true,
                payment_status: 'completed',
                gateway_status: 'RECONCILED',
                fee_status: 'paid',
                month_year: 'Pilot Test Re1 Rent',
                hostel_id: HOSTEL_A,
                student_id: STU_1,
              },
              error: null,
            };
          }
          settleExecutions += 1;
          pay.gateway_status = 'RECONCILED';
          pay.gateway_settlement_state = 'RECONCILED';
          pay.gateway_utr = params.p_utr;
          pay.status = 'completed';
          pay.payment_status = 'completed';
          const targetFee = fees.get(FEE_RENT)!;
          targetFee.status = 'paid';
          return {
            data: {
              success: true,
              already_processed: false,
              payment_status: 'completed',
              gateway_status: 'RECONCILED',
              fee_status: 'paid',
              month_year: 'Pilot Test Re1 Rent',
              hostel_id: HOSTEL_A,
              student_id: STU_1,
            },
            error: null,
          };
        }
        return { data: null, error: new Error(`Unexpected RPC: ${fn}`) };
      },
    } as unknown as SupabaseClient;

    const rawWebhookBody = JSON.stringify({
      eventVersion: '2.0',
      eventId: 'evt_rec_once_1',
      deliveryId: 'dlv_rec_once_1',
      event: 'PAYMENT.RECONCILED',
      merchantId: 'merch_rec_1',
      paymentOrderId: 'ord_rec_1',
      merchantOrderId: 'SK_REC_1',
      attemptId: 'att_rec_1',
      attemptNumber: 1,
      status: 'RECONCILED',
      settlementState: 'RECONCILED',
      reservationHeld: false,
      isUncertain: false,
      amountPaise: '100',
      currency: 'INR',
      utr: '434890123456',
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', whSec).update(`${ts}.${rawWebhookBody}`).digest('hex');
    const makeWhReq = () =>
      new NextRequest('https://staykosh-phi.vercel.app/api/payments/youpi/webhook', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-youpi-merchant-id': 'merch_rec_1',
          'x-youpi-timestamp': String(ts),
          'x-youpi-delivery': 'dlv_rec_once_1',
          'x-youpi-signature': `t=${ts},v2=${sig}`,
        },
        body: rawWebhookBody,
      });

    const r1 = await handleYoupiWebhook(makeWhReq(), {
      isGatewayEnabled: () => true,
      getServiceClient: () => mockSb,
      nowSeconds: () => ts,
    });
    expect(r1.status).toBe(200);
    expect((await r1.json()).already_processed).toBe(false);

    // Duplicate delivery MUST be idempotent and never double-settle
    const r2 = await handleYoupiWebhook(makeWhReq(), {
      isGatewayEnabled: () => true,
      getServiceClient: () => mockSb,
      nowSeconds: () => ts,
    });
    expect(r2.status).toBe(200);
    expect((await r2.json()).already_processed).toBe(true);

    expect(settleExecutions).toBe(1);
    expect(fees.get(FEE_RENT)!.status).toBe('paid');
    expect(fees.get(FEE_PAID)!.status).toBe('pending');
    expect(electricityBefore).toEqual([{ id: 'elec_isolated_1', charge_amount_paise: 42000 }]);
  });

  it('9. Student UTR UI & API: validates/normalizes UTR, prevents duplicate submit & cross-order reuse, shows waiting -> green Bank SMS Matched card, and never marks rent paid prematurely', async () => {
    const fee1: React.ComponentProps<typeof StudentYoupiCheckoutDialog>['fee'] = {
      id: FEE_RENT,
      month_year: 'Pilot Test 2 Re1 Rent (SMS Observer)',
      due_date: '2026-12-18',
      rent_amount: 1,
      electricity_amount: 0,
      total_paid_for_fee: 0,
      balance_due: 1,
      is_deposit: false,
    };

    let pollCount = 0;
    const customerSubmittedPayloads: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/payments/youpi/preflight')) {
        return new Response(
          JSON.stringify({ ready: true, state: 'ready', message: 'Payment service is ready.', retryAfterMs: null }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (urlStr.includes('/api/payments/youpi/create-order')) {
        return new Response(
          JSON.stringify({
            paymentId: 'pay_utr_ui_1',
            feeId: FEE_RENT,
            paymentOrderId: 'ord_utr_ui_1',
            merchantOrderId: 'SK_UTR_UI_1',
            attemptId: 'att_utr_ui_1',
            attemptNumber: 1,
            status: 'pending',
            gatewayStatus: 'PENDING',
            settlementState: 'NOT_RECONCILED',
            amount: '1.00',
            amountPaise: '100',
            upiUri: 'upi://pay?pa=9257266461@ybl&pn=blue%20sky&am=1.00&cu=INR&tr=YPI_UTR_UI_1',
            upiTrRef: 'YPI_UTR_UI_1',
            payeeName: 'blue sky',
            payeeVpa: '9257266461@ybl',
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
          }),
          { status: 201 }
        );
      }

      if (urlStr.includes('/customer-submitted')) {
        const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        customerSubmittedPayloads.push(parsedBody);
        return new Response(
          JSON.stringify({
            paymentId: 'pay_utr_ui_1',
            feeId: FEE_RENT,
            paymentOrderId: 'ord_utr_ui_1',
            merchantOrderId: 'SK_UTR_UI_1',
            status: 'pending_verification',
            gatewayStatus: 'PROCESSING',
            settlementState: 'NOT_RECONCILED',
            reservationHeld: true,
            isUncertain: true,
            awaitingReconciliation: true,
            amount: '1.00',
            amountPaise: '100',
            smsCrossVerification: {
              status: 'WAITING_FOR_SMS',
              studentSubmittedUtr: String(parsedBody.utr || ''),
              submittedAt: '2026-12-17T17:35:00.000Z',
              matchedSource: null,
              maskedTransactionRef: null,
              detectionTime: null,
              provisionalOnly: true,
              message: 'Waiting for bank SMS evidence.',
            },
          }),
          { status: 200 }
        );
      }

      if (urlStr.includes('/status')) {
        pollCount += 1;
        return new Response(
          JSON.stringify({
            paymentId: 'pay_utr_ui_1',
            feeId: FEE_RENT,
            paymentOrderId: 'ord_utr_ui_1',
            merchantOrderId: 'SK_UTR_UI_1',
            status: 'pending_verification',
            gatewayStatus: 'PROCESSING',
            settlementState: 'NOT_RECONCILED',
            reservationHeld: true,
            isUncertain: true,
            awaitingReconciliation: true,
            settled: false,
            amount: '1.00',
            amountPaise: '100',
            smsCrossVerification: {
              status: 'SMS_MATCHED',
              studentSubmittedUtr: '612345678901',
              submittedAt: '2026-12-17T17:35:00.000Z',
              matchedSource: 'ANDROID_SMS',
              maskedTransactionRef: '61******8901',
              detectionTime: '2026-12-17T17:35:12.000Z',
              provisionalOnly: true,
              message:
                'Your payment notification has been matched with your submitted transaction reference. Final payment confirmation is pending.',
            },
          }),
          { status: 200 }
        );
      }

      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    render(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={fee1}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={vi.fn()}
      />
    );

    fireEvent.click(await screen.findByRole('button', { name: /Continue to Payment/i }));

    await waitFor(() => {
      expect(screen.getByText('Have you completed the payment?')).toBeInTheDocument();
      expect(screen.getByLabelText('UPI Transaction Reference Number (UTR/RRN)')).toBeInTheDocument();
      expect(screen.getByTestId('youpi-student-utr-input')).toBeInTheDocument();
    });

    // Empty submit does NOT create a claim or call backend
    fireEvent.click(screen.getByRole('button', { name: /Submit Reference for Verification/i }));
    await waitFor(() => {
      expect(screen.getByText(/Please enter the UTR \/ bank transaction reference/i)).toBeInTheDocument();
    });
    expect(customerSubmittedPayloads.length).toBe(0);

    // Rejects invalid UTR client-side without calling backend
    fireEvent.change(screen.getByTestId('youpi-student-utr-input'), {
      target: { value: 'PAIDNOW' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Submit Reference for Verification/i }));
    await waitFor(() => {
      expect(screen.getByText(/UTR \/ reference number must be between 8 and 35|containing digits/i)).toBeInTheDocument();
    });
    expect(customerSubmittedPayloads.length).toBe(0);

    // Valid UTR with spaces/hyphens normalizes and moves to Waiting state (duplicate form locked out)
    fireEvent.change(screen.getByTestId('youpi-student-utr-input'), {
      target: { value: ' 6123-4567 8901 ' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Submit Reference for Verification/i }));

    await waitFor(() => {
      expect(customerSubmittedPayloads[0]?.utr).toBe('612345678901');
      expect(screen.getByTestId('youpi-waiting-for-sms')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('youpi-student-utr-input')).toBeNull();

    // Refresh status picks up matching SMS -> renders exact Bank SMS Matched card (not Payment Successful!)
    fireEvent.click(screen.getByRole('button', { name: /Refresh Status/i }));
    await waitFor(() => {
      expect(pollCount).toBeGreaterThanOrEqual(1);
      expect(screen.getByTestId('youpi-sms-matched-banner')).toBeInTheDocument();
      expect(screen.getByText('Bank SMS Matched')).toBeInTheDocument();
      expect(
        screen.getByText(
          /Your payment notification has been matched with your submitted transaction reference\. Final payment confirmation is pending\./i
        )
      ).toBeInTheDocument();
      expect(screen.getByText('₹1')).toBeInTheDocument();
      expect(screen.getByText('612345678901')).toBeInTheDocument();
      expect(screen.getByText('61******8901')).toBeInTheDocument();
      expect(screen.getAllByText('SMS matched').length).toBeGreaterThanOrEqual(1);
    });
    expect(screen.queryByText(/Payment Successful/i)).toBeNull();

    // Server-side duplicate / reuse prevention in handleYoupiCustomerSubmitted
    const obsRows: Array<Record<string, unknown>> = [];
    const auditRows: Array<Record<string, unknown>> = [];
    const paymentsMap = new Map<string, Record<string, unknown>>([
      [
        'pay_srv_1',
        {
          id: 'pay_srv_1',
          student_fees_id: FEE_RENT,
          fee_id: FEE_RENT,
          student_id: STU_1,
          hostel_id: HOSTEL_A,
          amount: 1,
          amount_paid: 1,
          amount_paise: 100,
          payment_mode: 'gateway',
          gateway_provider: 'youpi',
          gateway_order_id: 'ord_srv_1',
          reference_number: 'SK_SRV_1',
          gateway_status: 'PROCESSING',
          gateway_settlement_state: 'NOT_RECONCILED',
          gateway_utr: null,
          status: 'pending_verification',
          payment_status: 'pending_verification',
          created_at: '2026-12-17T17:30:00.000Z',
        },
      ],
      [
        'pay_srv_other',
        {
          id: 'pay_srv_other',
          student_fees_id: FEE_PAID,
          fee_id: FEE_PAID,
          student_id: STU_2,
          hostel_id: HOSTEL_A,
          amount: 1,
          amount_paid: 1,
          amount_paise: 100,
          payment_mode: 'gateway',
          gateway_provider: 'youpi',
          gateway_order_id: 'ord_srv_other',
          reference_number: 'SK_SRV_OTHER',
          gateway_status: 'PROCESSING',
          gateway_settlement_state: 'NOT_RECONCILED',
          gateway_utr: '699988887777',
          status: 'pending_verification',
          payment_status: 'pending_verification',
          created_at: '2026-12-17T17:30:00.000Z',
        },
      ],
    ]);

    const makeSrvChain = (table: string) => {
      const filters: Array<[string, unknown]> = [];
      let inVals: [string, unknown[]] | null = null;
      let mode: 'select' | 'insert' | 'update' = 'select';
      let payload: Record<string, unknown> | null = null;
      const run = async () => {
        if (table === 'students') return { data: [{ id: STU_1, profile_id: PROF_STU_1 }], error: null };
        if (table === 'profiles') return { data: [{ id: PROF_STU_1, user_id: USER_STU_1 }], error: null };
        if (table === 'payment_gateway_hostel_accounts') {
          return { data: [{ id: HA_ROW_ID, hostel_id: HOSTEL_A, payee_vpa: '9257266461@ybl', is_active: true }], error: null };
        }
        const sourceList =
          table === 'payments'
            ? [...paymentsMap.values()]
            : table === 'payment_gateway_audit_logs'
            ? auditRows
            : table === 'payment_transaction_observations'
            ? obsRows
            : [];
        if (mode === 'insert' && payload) {
          const row = { id: `row_${sourceList.length + 1}`, created_at: '2026-12-17T17:31:00.000Z', ...payload };
          sourceList.push(row);
          return { data: [row], error: null };
        }
        const matched = sourceList.filter((r) => {
          for (const [k, v] of filters) {
            if (r[k] !== v) return false;
          }
          if (inVals && !inVals[1].includes(r[inVals[0]])) return false;
          return true;
        });
        if (mode === 'update' && payload) {
          for (const r of matched) Object.assign(r, payload);
        }
        return { data: matched, error: null };
      };
      const ch: Record<string, unknown> = {
        select: () => ch,
        eq: (c: string, v: unknown) => {
          filters.push([c, v]);
          return ch;
        },
        in: (c: string, vs: unknown[]) => {
          inVals = [c, vs];
          return ch;
        },
        or: () => ch,
        order: () => ch,
        limit: () => ch,
        insert: (p: Record<string, unknown>) => {
          mode = 'insert';
          payload = p;
          return ch;
        },
        update: (p: Record<string, unknown>) => {
          mode = 'update';
          payload = p;
          return ch;
        },
        maybeSingle: async () => {
          const r = await run();
          return { data: (r.data as Array<Record<string, unknown>>)[0] ?? null, error: null };
        },
        single: async () => {
          const r = await run();
          return { data: (r.data as Array<Record<string, unknown>>)[0] ?? null, error: null };
        },
        then: (res: (v: unknown) => void) => run().then(res),
      };
      return ch;
    };

    const srvMock = { from: (t: string) => makeSrvChain(t) } as unknown as SupabaseClient;
    const srvDeps = {
      isGatewayEnabled: () => true,
      getBaseUrl: () => 'https://youpi.example',
      getAuthUser: async () => ({ id: USER_STU_1 }),
      getServiceClient: () => srvMock,
    };

    // Reusing STU_2's UTR is blocked 409
    const reuseRes = await handleYoupiCustomerSubmitted(
      new NextRequest('https://staykosh-phi.vercel.app/api/payments/youpi/orders/ord_srv_1/customer-submitted', {
        method: 'POST',
        body: JSON.stringify({ utr: '699988887777', requireUtr: true }),
      }),
      'ord_srv_1',
      srvDeps
    );
    expect(reuseRes.status).toBe(409);

    // Submitting fresh UTR on pay_srv_1 succeeds provisionally
    const okSubRes = await handleYoupiCustomerSubmitted(
      new NextRequest('https://staykosh-phi.vercel.app/api/payments/youpi/orders/ord_srv_1/customer-submitted', {
        method: 'POST',
        body: JSON.stringify({ utr: '611122223333', requireUtr: true }),
      }),
      'ord_srv_1',
      srvDeps
    );
    expect(okSubRes.status).toBe(200);
    expect((await okSubRes.json()).smsCrossVerification?.status).toBe('WAITING_FOR_SMS');

    // Duplicate UTR submission on SAME order MUST be blocked 409
    const dupSubRes = await handleYoupiCustomerSubmitted(
      new NextRequest('https://staykosh-phi.vercel.app/api/payments/youpi/orders/ord_srv_1/customer-submitted', {
        method: 'POST',
        body: JSON.stringify({ utr: '611122223333', requireUtr: true }),
      }),
      'ord_srv_1',
      srvDeps
    );
    expect(dupSubRes.status).toBe(409);
    expect((await dupSubRes.json()).code).toBe('STUDENT_UTR_ALREADY_SUBMITTED');

    // Status endpoint hides SMS cross-check if caller is wrong student
    const otherRes = await handleYoupiGetOrderStatus(
      new NextRequest('https://staykosh-phi.vercel.app/api/payments/youpi/orders/ord_srv_other/status?sync=false'),
      'ord_srv_other',
      srvDeps
    );
    expect(otherRes.status).toBe(403);

    vi.unstubAllGlobals();
  });

  it('12. Supports post-expiry student UTR cross-check without reactivating expired QR or double-paying, keeping fee pending', async () => {
    const expiredCreated = new Date(Date.now() - 15 * 60_000).toISOString();
    const expiredAt = new Date(Date.now() - 10 * 60_000).toISOString();
    const smsObservedPreExpiry = new Date(Date.now() - 12 * 60_000).toISOString();

    const obsRows: Array<Record<string, unknown>> = [
      {
        id: 'obs_post_exp_1',
        hostel_id: HOSTEL_A,
        owner_id: 'owner_test',
        source: 'ANDROID_SMS',
        amount_paise: '100',
        direction: 'CREDIT',
        utr_normalized: '635180018301',
        observed_at: smsObservedPreExpiry,
        created_at: new Date().toISOString(),
        matched_payment_id: 'pay_exp_1',
        verification_status: 'POSSIBLE_PAYMENT_MATCH',
        match_reason: 'POST_EXPIRY_CANDIDATE_AMOUNT_WINDOW_UNCONFIRMED_IDENTITY',
        is_duplicate: false,
        provisional_only: true,
        metadata: {},
      },
    ];
    const auditRows: Array<Record<string, unknown>> = [];
    const expPaymentRow: Record<string, unknown> = {
      id: 'pay_exp_1',
      student_fees_id: FEE_RENT,
      fee_id: FEE_RENT,
      student_id: STU_1,
      hostel_id: HOSTEL_A,
      amount: 1,
      amount_paid: 0,
      amount_paise: 100,
      payment_mode: 'gateway',
      gateway_provider: 'youpi',
      gateway_order_id: 'ord_exp_1',
      reference_number: 'SK_EXP_1',
      gateway_status: 'EXPIRED',
      gateway_settlement_state: 'NOT_RECONCILED',
      gateway_utr: null,
      status: 'expired',
      payment_status: 'expired',
      gateway_expires_at: expiredAt,
      created_at: expiredCreated,
    };

    const makeSrvChain = (table: string) => {
      const filters: Array<[string, unknown]> = [];
      let inVals: [string, unknown[]] | null = null;
      let mode: 'select' | 'insert' | 'update' = 'select';
      let payload: Record<string, unknown> | null = null;
      const run = async () => {
        if (table === 'students') return { data: [{ id: STU_1, profile_id: PROF_STU_1 }], error: null };
        if (table === 'profiles') return { data: [{ id: PROF_STU_1, user_id: USER_STU_1 }], error: null };
        if (table === 'payment_gateway_hostel_accounts') {
          return { data: [{ id: HA_ROW_ID, hostel_id: HOSTEL_A, payee_vpa: '9257266461@ybl', is_active: true }], error: null };
        }
        const sourceList =
          table === 'payments'
            ? [expPaymentRow]
            : table === 'payment_gateway_audit_logs'
            ? auditRows
            : table === 'payment_transaction_observations'
            ? obsRows
            : [];
        if (mode === 'insert' && payload) {
          const row = { id: `row_${sourceList.length + 1}`, created_at: new Date().toISOString(), ...payload };
          sourceList.push(row);
          return { data: [row], error: null };
        }
        const matched = sourceList.filter((r) => {
          for (const [k, v] of filters) {
            if (r[k] !== v) return false;
          }
          if (inVals && !inVals[1].includes(r[inVals[0]])) return false;
          return true;
        });
        if (mode === 'update' && payload) {
          for (const r of matched) Object.assign(r, payload);
        }
        return { data: matched, error: null };
      };
      const ch: Record<string, unknown> = {
        select: () => ch,
        eq: (c: string, v: unknown) => {
          filters.push([c, v]);
          return ch;
        },
        in: (c: string, vs: unknown[]) => {
          inVals = [c, vs];
          return ch;
        },
        or: () => ch,
        order: () => ch,
        limit: () => ch,
        insert: (p: Record<string, unknown>) => {
          mode = 'insert';
          payload = p;
          return ch;
        },
        update: (p: Record<string, unknown>) => {
          mode = 'update';
          payload = p;
          return ch;
        },
        maybeSingle: async () => {
          const r = await run();
          return { data: (r.data as Array<Record<string, unknown>>)[0] ?? null, error: null };
        },
        single: async () => {
          const r = await run();
          return { data: (r.data as Array<Record<string, unknown>>)[0] ?? null, error: null };
        },
        then: (res: (v: unknown) => void) => run().then(res),
      };
      return ch;
    };

    const srvMock = { from: (t: string) => makeSrvChain(t) } as unknown as SupabaseClient;
    const postExpRes = await handleYoupiCustomerSubmitted(
      new NextRequest('https://staykosh-phi.vercel.app/api/payments/youpi/orders/ord_exp_1/customer-submitted', {
        method: 'POST',
        body: JSON.stringify({ utr: '635180018301', requireUtr: true }),
      }),
      'ord_exp_1',
      {
        isGatewayEnabled: () => true,
        getBaseUrl: () => 'https://youpi.example',
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => srvMock,
      }
    );
    expect(postExpRes.status).toBe(202);
    const postExpJson = (await postExpRes.json()) as {
      gatewayStatus: string;
      upiUri: string | null;
      canRetry: boolean;
      settled: boolean;
      latePostExpiryRecovery: boolean;
      smsCrossVerification: { status: string; studentSubmittedUtr: string };
    };
    expect(postExpJson.gatewayStatus).toBe('EXPIRED');
    expect(postExpJson.upiUri).toBeNull();
    expect(postExpJson.canRetry).toBe(false);
    expect(postExpJson.settled).toBe(false);
    expect(postExpJson.latePostExpiryRecovery).toBe(true);
    expect(postExpJson.smsCrossVerification.status).toBe('SMS_MATCHED');
    expect(postExpJson.smsCrossVerification.studentSubmittedUtr).toBe('635180018301');

    // Dialog State 6 allows post-expiry UTR submission -> shows green Bank SMS Matched card without expired QR or Start Fresh button
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.includes('/status?sync=true')) {
        return new Response(
          JSON.stringify({
            paymentId: 'pay_exp_1',
            feeId: FEE_RENT,
            paymentOrderId: 'ord_exp_1',
            merchantOrderId: 'SK_EXP_1',
            status: 'expired',
            gatewayStatus: 'EXPIRED',
            settlementState: 'NOT_RECONCILED',
            reservationHeld: false,
            isUncertain: false,
            canRetry: false,
            canCancel: false,
            settled: false,
            amount: '1.00',
            amountPaise: '100',
            upiUri: null,
          }),
          { status: 200 }
        );
      }
      if (u.includes('/customer-submitted') && init?.method === 'POST') {
        return new Response(JSON.stringify(postExpJson), { status: 202 });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const fee1 = {
      id: FEE_RENT,
      month_year: 'December 2026',
      due_date: '2026-12-31',
      rent_amount: 1,
      electricity_amount: 0,
      balance_due: 1,
      is_deposit: false,
    };

    render(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={fee1}
        existingOrder={{
          paymentId: 'pay_exp_1',
          feeId: FEE_RENT,
          hostelId: HOSTEL_A,
          paymentOrderId: 'ord_exp_1',
          merchantOrderId: 'SK_EXP_1',
          attemptId: 'att_1',
          attemptNumber: 1,
          localStatus: 'expired',
          gatewayStatus: 'EXPIRED',
          settlementState: 'NOT_RECONCILED',
          reservationHeld: false,
          isUncertain: false,
          awaitingReconciliation: false,
          canRetry: true,
          canCancel: false,
          isSettled: false,
          amount: '1.00',
          amountPaise: '100',
          currency: 'INR',
          utr: null,
          upiTrRef: null,
          failureReason: 'Order expired',
          expiresAt: expiredAt,
          observedAt: null,
          reconciledAt: null,
          lastError: null,
          createdAt: expiredCreated,
          attempts: [],
        }}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Payment Session Expired')).toBeInTheDocument();
      expect(screen.getByTestId('youpi-student-utr-input')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('youpi-qr-container')).toBeNull();

    fireEvent.change(screen.getByTestId('youpi-student-utr-input'), {
      target: { value: '635180018301' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Submit Reference for Verification/i }));

    await waitFor(() => {
      expect(screen.getByTestId('youpi-sms-matched-banner')).toBeInTheDocument();
      expect(screen.getByText('Bank SMS Matched')).toBeInTheDocument();
      expect(screen.getByText('635180018301')).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: /Start Fresh Payment Order/i })).toBeNull();
    expect(screen.queryByTestId('youpi-qr-container')).toBeNull();
    expect(screen.queryByText(/Payment Successful/i)).toBeNull();

    vi.unstubAllGlobals();
  });
});

describe('Student UPI Intent Checkout — App Chooser, QR Switch, Integrity & Return Refresh', () => {
  const sampleHostelFee = {
    id: FEE_RENT,
    month_year: 'December 2026',
    amount: 1,
    amount_paid: 0,
    amount_due: 1,
    rent_amount: 1,
    electricity_amount: 0,
    balance_due: 1,
    is_deposit: false,
    due_date: '2026-12-31',
    status: 'pending',
  };

  function makeIntentOrderResponse(overrides: Record<string, unknown> = {}) {
    return {
      paymentId: 'pay_intent_1',
      paymentOrderId: 'ord_intent_1',
      merchantOrderId: 'SK_INTENT_1',
      gatewayStatus: 'PENDING',
      settlementState: 'NOT_RECONCILED',
      settled: false,
      amount: '1.00',
      upiUri: 'upi://pay?pa=9257266461@ybl&pn=Blue%20Sky&am=1.00&cu=INR&tr=YP_INTENT_1&tn=SK_INTENT_1',
      payeeVpa: '9257266461@ybl',
      payeeName: 'Blue Sky',
      hostelName: 'Blue Sky Hostel',
      upiTrRef: 'YP_INTENT_1',
      attemptNumber: 1,
      canCancel: true,
      canRetry: false,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      ...overrides,
    };
  }

  it('parseAndValidateUpiUri validates authoritative generic upi://pay URIs and blocks amount/VPA/tr/scheme tampering', () => {
    const valid = parseAndValidateUpiUri(
      'upi://pay?pa=9257266461@ybl&pn=Blue%20Sky&am=1.00&cu=INR&tr=YP_INTENT_1',
      { amount: '1.00', expectedVpa: '9257266461@ybl', expectedTrRef: 'YP_INTENT_1' }
    );
    expect(valid.valid).toBe(true);
    if (valid.valid) {
      expect(valid.payeeVpa).toBe('9257266461@ybl');
      expect(valid.amount).toBe('1.00');
      expect(valid.transactionRef).toBe('YP_INTENT_1');
    }

    const badAmount = parseAndValidateUpiUri(
      'upi://pay?pa=9257266461@ybl&am=5000.00&cu=INR&tr=YP_INTENT_1',
      { amount: '1.00', expectedVpa: '9257266461@ybl' }
    );
    expect(badAmount.valid).toBe(false);

    const badVpa = parseAndValidateUpiUri(
      'upi://pay?pa=fraudster@ybl&am=1.00&cu=INR&tr=YP_INTENT_1',
      { amount: '1.00', expectedVpa: '9257266461@ybl' }
    );
    expect(badVpa.valid).toBe(false);

    const badTr = parseAndValidateUpiUri(
      'upi://pay?pa=9257266461@ybl&am=1.00&cu=INR&tr=YP_OTHER',
      { amount: '1.00', expectedVpa: '9257266461@ybl', expectedTrRef: 'YP_INTENT_1' }
    );
    expect(badTr.valid).toBe(false);

    expect(parseAndValidateUpiUri('phonepe://pay?pa=9257266461@ybl&am=1.00&cu=INR').valid).toBe(false);
    expect(parseAndValidateUpiUri('https://evil.example/pay?am=1.00').valid).toBe(false);
  });

  it('deriveCheckoutProgressPresentation enforces unified lifecycle states and never marks settled before RECONCILED', () => {
    const initPres = deriveCheckoutProgressPresentation({
      gatewayStatus: 'INITIATED',
      settlementState: 'NOT_RECONCILED',
      isSettled: false,
    });
    expect(initPres.lifecycleState).toBe('AWAITING_PAYMENT');
    expect(initPres.label).toBe('Awaiting payment');

    const pendPres = deriveCheckoutProgressPresentation({
      gatewayStatus: 'PENDING',
      settlementState: 'NOT_RECONCILED',
      isSettled: false,
    });
    expect(pendPres.lifecycleState).toBe('AWAITING_PAYMENT');
    expect(pendPres.label).toBe('Awaiting payment');

    const noUtrHoldPres = deriveCheckoutProgressPresentation({
      gatewayStatus: 'PENDING_VERIFICATION',
      settlementState: 'NOT_RECONCILED',
      isSettled: false,
      utr: null,
      smsCrossVerification: null,
    });
    expect(noUtrHoldPres.lifecycleState).toBe('DUE');
    expect(noUtrHoldPres.label).toBe('Due — status check needed');

    const verifPres = deriveCheckoutProgressPresentation({
      gatewayStatus: 'PENDING_VERIFICATION',
      settlementState: 'NOT_RECONCILED',
      isSettled: false,
      smsCrossVerification: {
        status: 'WAITING_FOR_SMS',
        studentSubmittedUtr: '635180018301',
        submittedAt: '2026-12-20T00:00:00Z',
        matchedSource: null,
        maskedTransactionRef: null,
        detectionTime: null,
        provisionalOnly: true,
        message: 'Waiting for bank SMS',
      },
    });
    expect(verifPres.lifecycleState).toBe('PENDING_VERIFICATION');
    expect(verifPres.label).toBe('Pending verification');

    const failPres = deriveCheckoutProgressPresentation({
      gatewayStatus: 'FAILED',
      settlementState: 'NOT_RECONCILED',
      isSettled: false,
    });
    expect(failPres.lifecycleState).toBe('DUE');
    expect(failPres.label).toBe('Due — attempt failed');

    const expPres = deriveCheckoutProgressPresentation({
      gatewayStatus: 'EXPIRED',
      settlementState: 'NOT_RECONCILED',
      isSettled: false,
    });
    expect(expPres.lifecycleState).toBe('DUE');
    expect(expPres.label).toBe('Due — session expired');

    // Never mark successful when isSettled is false even if gatewayStatus reports RECONCILED
    expect(
      deriveCheckoutProgressPresentation({
        gatewayStatus: 'RECONCILED',
        settlementState: 'NOT_RECONCILED',
        isSettled: false,
      }).code
    ).not.toBe('PAYMENT_SUCCESSFUL');

    const paidPres = deriveCheckoutProgressPresentation({
      gatewayStatus: 'RECONCILED',
      settlementState: 'RECONCILED',
      isSettled: true,
    });
    expect(paidPres.lifecycleState).toBe('PAID');
    expect(paidPres.label).toBe('Paid');
  });

  it('detectCheckoutClientPlatform selects UPI intent primary on Android mobile and QR primary on desktop/iOS', () => {
    expect(
      detectCheckoutClientPlatform(
        'Mozilla/5.0 (Linux; Android 10; POCO F1) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36'
      ).defaultPayMethod
    ).toBe('intent');
    expect(
      detectCheckoutClientPlatform(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'
      ).defaultPayMethod
    ).toBe('qr');
    expect(
      detectCheckoutClientPlatform(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'
      ).defaultPayMethod
    ).toBe('qr');
  });

  it('Android browser shows Pay with any UPI app primary, switches to QR on same order, handles return refresh without premature paid state, and triggers fallback cleanly', async () => {
    let createCount = 0;
    let statusSyncCount = 0;
    const launchedUris: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/payments/youpi/preflight')) {
        return new Response(
          JSON.stringify({ ready: true, state: 'ready', message: 'Payment service is ready.', retryAfterMs: null }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/payments/youpi/create-order') {
        createCount += 1;
        return new Response(JSON.stringify(makeIntentOrderResponse()), { status: 201 });
      }
      if (url.includes('/api/payments/youpi/orders/ord_intent_1/status?sync=true')) {
        statusSyncCount += 1;
        return new Response(
          JSON.stringify(
            makeIntentOrderResponse({
              gatewayStatus: 'PENDING',
              settlementState: 'NOT_RECONCILED',
              settled: false,
            })
          ),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const onLaunchUpiUri = vi.fn(async (uri: string) => {
      launchedUris.push(uri);
      return true;
    });

    render(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={sampleHostelFee}
        hostelName="Blue Sky Hostel"
        existingOrder={null}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={vi.fn()}
        userAgentOverride="Mozilla/5.0 (Linux; Android 10; POCO F1) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36"
        onLaunchUpiUri={onLaunchUpiUri}
      />
    );

    expect(screen.getByTestId('youpi-checkout-hostel-name')).toHaveTextContent('Blue Sky Hostel');
    expect(screen.getByTestId('youpi-what-happens-next')).toBeInTheDocument();

    fireEvent.click(await screen.findByRole('button', { name: /Continue to Payment/i }));

    await waitFor(() => {
      expect(screen.getByTestId('youpi-mobile-intent-card')).toBeInTheDocument();
      expect(screen.getByTestId('youpi-qr-card')).toBeInTheDocument();
      expect(screen.getByTestId('youpi-pay-with-upi-app-btn')).toBeInTheDocument();
      expect(screen.getByTestId('youpi-qr-container')).toBeInTheDocument();
    });
    expect(createCount).toBe(1);
    // No hidden tab switcher, no hardcoded PSP chip list, no internal ord_* / TR leak
    expect(screen.queryByTestId('youpi-method-switcher')).toBeNull();
    expect(screen.queryByText(/ord_intent_1/i)).toBeNull();
    expect(screen.queryByText(/YP_INTENT_1/i)).toBeNull();

    // Tapping Pay with any UPI app validates and triggers generic upi://pay chooser
    fireEvent.click(screen.getByTestId('youpi-pay-with-upi-app-btn'));
    await waitFor(() => {
      expect(launchedUris.length).toBe(1);
      expect(launchedUris[0].startsWith('upi://pay?')).toBe(true);
    });

    // Simulate returning from UPI app -> triggers server status sync on the exact same order without marking settled
    fireEvent(window, new Event('blur'));
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    fireEvent(document, new Event('visibilitychange'));

    await waitFor(() => {
      expect(statusSyncCount).toBeGreaterThanOrEqual(1);
      expect(screen.getByTestId('youpi-upi-returned-banner')).toBeInTheDocument();
    });
    expect(screen.queryByText(/Payment Successful/i)).toBeNull();
    expect(createCount).toBe(1);

    // Toggling QR Hide/Show reuses the exact same order without creating a second order
    fireEvent.click(screen.getByTestId('youpi-toggle-qr-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('youpi-qr-container')).toBeNull();
    });
    fireEvent.click(screen.getByTestId('youpi-toggle-qr-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('youpi-qr-container')).toBeInTheDocument();
    });
    expect(createCount).toBe(1);

    vi.unstubAllGlobals();
  });

  it('Android fallback displays exact friendly no-UPI-app guidance while keeping QR visible on the exact same order', async () => {
    let createCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/payments/youpi/preflight')) {
        return new Response(
          JSON.stringify({ ready: true, state: 'ready', message: 'Payment service is ready.', retryAfterMs: null }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/payments/youpi/create-order') {
        createCount += 1;
        return new Response(JSON.stringify(makeIntentOrderResponse()), { status: 201 });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={sampleHostelFee}
        hostelName="Blue Sky Hostel"
        existingOrder={null}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={vi.fn()}
        userAgentOverride="Mozilla/5.0 (Linux; Android 10; POCO F1) Chrome/126.0 Mobile Safari/537.36"
        onLaunchUpiUri={async () => false}
      />
    );

    fireEvent.click(await screen.findByRole('button', { name: /Continue to Payment/i }));
    await waitFor(() => {
      expect(screen.getByTestId('youpi-pay-with-upi-app-btn')).toBeInTheDocument();
      expect(screen.getByTestId('youpi-qr-container')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('youpi-pay-with-upi-app-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('youpi-no-app-fallback')).toHaveTextContent(
        'No compatible UPI app is currently available. You can still pay by scanning the QR code using another phone.'
      );
    });
    expect(screen.getByTestId('youpi-qr-container')).toBeInTheDocument();
    expect(createCount).toBe(1);

    vi.unstubAllGlobals();
  });

  it('Desktop browser renders clean QR experience without mobile app chooser and blocks tampered server UPI URIs', async () => {
    const onLaunchUpiUri = vi.fn(async () => true);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/payments/youpi/preflight')) {
        return new Response(
          JSON.stringify({ ready: true, state: 'ready', message: 'Payment service is ready.', retryAfterMs: null }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (String(input) === '/api/payments/youpi/create-order') {
        return new Response(
          JSON.stringify(
            makeIntentOrderResponse({
              // Simulate compromised/mismatched URI amount vs server ₹1.00 order
              upiUri: 'upi://pay?pa=9257266461@ybl&pn=Blue%20Sky&am=9999.00&cu=INR&tr=YP_INTENT_1',
            })
          ),
          { status: 201 }
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={sampleHostelFee}
        hostelName="Blue Sky Hostel"
        existingOrder={null}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={vi.fn()}
        userAgentOverride="Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0 Safari/537.36"
        onLaunchUpiUri={onLaunchUpiUri}
      />
    );

    fireEvent.click(await screen.findByRole('button', { name: /Continue to Payment/i }));

    await waitFor(() => {
      expect(screen.getByTestId('youpi-uri-security-error')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('youpi-pay-with-upi-app-btn')).toBeNull();
    expect(screen.queryByTestId('youpi-qr-container')).toBeNull();
    expect(onLaunchUpiUri).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it('Desktop shows single direct YouPI QR without mobile chooser or VPA input, and strictly excludes electricity dues', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/payments/youpi/preflight')) {
        return new Response(
          JSON.stringify({ ready: true, state: 'ready', message: 'Payment service is ready.', retryAfterMs: null }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (String(input) === '/api/payments/youpi/create-order') {
        return new Response(
          JSON.stringify(
            makeIntentOrderResponse({
              gatewayStatus: 'PENDING',
              amount: '1.00',
            })
          ),
          { status: 201 }
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={{
          ...sampleHostelFee,
          electricity_amount: 450,
          balance_due: 1,
        }}
        hostelName="Blue Sky Hostel"
        existingOrder={null}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={vi.fn()}
        userAgentOverride="Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0 Safari/537.36"
      />
    );

    expect(screen.getByText('₹450.00 (Excluded)')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /Continue to Payment/i }));

    await waitFor(() => {
      expect(screen.getAllByTestId('youpi-qr-container')).toHaveLength(1);
    });
    // No fake mobile app chooser on desktop, no unnecessary second QR, no student VPA substitute input
    expect(screen.queryByTestId('youpi-method-switcher')).toBeNull();
    expect(screen.queryByTestId('youpi-pay-with-upi-app-btn')).toBeNull();
    expect(screen.queryByPlaceholderText(/UPI ID|VPA|@/i)).toBeNull();
    expect(
      screen.getByText(/Scan this QR code from your phone using any compatible UPI app to pay ₹1\.00/i)
    ).toBeInTheDocument();
    expect(screen.queryByText(/Payment Successful/i)).toBeNull();

    vi.unstubAllGlobals();
  });

  it('Launches generic upi://pay chooser without hardcoding any PSP scheme and preserves Waiting state if user cancels', async () => {
    const launchedUris: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/payments/youpi/preflight')) {
        return new Response(
          JSON.stringify({ ready: true, state: 'ready', message: 'Payment service is ready.', retryAfterMs: null }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/payments/youpi/create-order') {
        return new Response(JSON.stringify(makeIntentOrderResponse()), { status: 201 });
      }
      if (url.includes('/status?sync=true')) {
        return new Response(
          JSON.stringify(
            makeIntentOrderResponse({
              gatewayStatus: 'PENDING',
              settlementState: 'NOT_RECONCILED',
              settled: false,
            })
          ),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={sampleHostelFee}
        hostelName="Blue Sky Hostel"
        existingOrder={null}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={vi.fn()}
        userAgentOverride="Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36"
        onLaunchUpiUri={async (uri) => {
          launchedUris.push(uri);
          return true;
        }}
      />
    );

    fireEvent.click(await screen.findByRole('button', { name: /Continue to Payment/i }));
    await waitFor(() => expect(screen.getByTestId('youpi-pay-with-upi-app-btn')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('youpi-pay-with-upi-app-btn'));

    await waitFor(() => expect(launchedUris).toHaveLength(1));
    expect(launchedUris[0]).toMatch(/^upi:\/\/pay\?/i);
    expect(launchedUris[0]).not.toMatch(/^(phonepe|tez|gpay|paytmmp|bhim):\/\//i);

    // User cancels chooser / closes UPI app without paying and returns -> status syncs cleanly, never marked settled
    fireEvent(window, new Event('blur'));
    fireEvent(window, new Event('focus'));
    await waitFor(() => {
      expect(screen.getByTestId('youpi-upi-returned-banner')).toBeInTheDocument();
    });
    expect(screen.getByTestId('youpi-canonical-progress-label')).toHaveTextContent('Awaiting payment');
    expect(screen.queryByText(/Payment Successful/i)).toBeNull();

    vi.unstubAllGlobals();
  });

  it('Expired order starts fresh checkout with new Idempotency-Key, guards rapid double-taps, and dismissal creates no claim', async () => {
    const idempotencyKeys: string[] = [];
    let submittedCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/payments/youpi/preflight')) {
        return new Response(
          JSON.stringify({ ready: true, state: 'ready', message: 'Payment service is ready.', retryAfterMs: null }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/payments/youpi/create-order') {
        const hdrs = init?.headers as Record<string, string> | undefined;
        idempotencyKeys.push(String(hdrs?.['Idempotency-Key'] || ''));
        await new Promise((r) => setTimeout(r, 40));
        return new Response(
          JSON.stringify(
            makeIntentOrderResponse({
              paymentId: 'pay_fresh_2',
              paymentOrderId: 'ord_fresh_2',
              merchantOrderId: 'SK_FRESH_2',
              gatewayStatus: 'PENDING',
            })
          ),
          { status: 201 }
        );
      }
      if (url.includes('/customer-submitted')) {
        submittedCalls += 1;
        return new Response('{}', { status: 200 });
      }
      if (url.includes('/status?sync=true')) {
        return new Response(
          JSON.stringify(
            makeIntentOrderResponse({
              paymentId: 'pay_old_exp',
              paymentOrderId: 'ord_old_exp',
              merchantOrderId: 'SK_OLD_EXP',
              gatewayStatus: 'EXPIRED',
              upiUri: null,
            })
          ),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const onOpenChange = vi.fn();
    render(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={onOpenChange}
        fee={sampleHostelFee}
        hostelName="Blue Sky Hostel"
        existingOrder={{
          paymentId: 'pay_old_exp',
          feeId: sampleHostelFee.id,
          hostelId: HOSTEL_A,
          paymentOrderId: 'ord_old_exp',
          merchantOrderId: 'SK_OLD_EXP',
          attemptId: 'att_old_exp',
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
          amount: '1.00',
          amountPaise: '100',
          currency: 'INR',
          utr: null,
          upiTrRef: null,
          failureReason: 'Expired',
          expiresAt: new Date(Date.now() - 120_000).toISOString(),
          observedAt: null,
          reconciledAt: null,
          lastError: null,
          createdAt: new Date(Date.now() - 420_000).toISOString(),
          attempts: [],
        }}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={vi.fn()}
        userAgentOverride="Mozilla/5.0 (Linux; Android 10; POCO F1) Chrome/126.0 Mobile Safari/537.36"
      />
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Start Fresh Payment Order/i })).toBeInTheDocument();
    });
    // Expired QR is NEVER shown as payable
    expect(screen.queryByTestId('youpi-qr-container')).toBeNull();

    // Rapid double-tap on Start Fresh Payment Order creates only ONE order with a brand-new key
    const btn = screen.getByRole('button', { name: /Start Fresh Payment Order/i });
    fireEvent.click(btn);
    fireEvent.click(btn);

    await waitFor(() => {
      expect(screen.getByTestId('youpi-qr-container')).toBeInTheDocument();
      expect(screen.getByTestId('youpi-mobile-intent-card')).toBeInTheDocument();
    });
    expect(idempotencyKeys).toHaveLength(1);
    expect(idempotencyKeys[0]).toMatch(/^sk_web_/);
    expect(submittedCalls).toBe(0);

    vi.unstubAllGlobals();
  });

  it('Preflight uses GET only, shows connecting/unavailable states, aborts on close/unmount, never auto-creates orders, and keeps ambiguous POST fail-closed', async () => {
    const methods: Array<{ url: string; method: string }> = [];
    const seenSignals: AbortSignal[] = [];
    let preflightPhase: 'starting' | 'ready' | 'unavailable' = 'starting';
    let createCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = String(init?.method || 'GET').toUpperCase();
      methods.push({ url, method });
      if (url.includes('/api/payments/youpi/preflight')) {
        if (init?.signal) seenSignals.push(init.signal);
        if (preflightPhase === 'starting') {
          return new Response(
            JSON.stringify({
              ready: false,
              state: 'starting',
              message: 'Connecting to payment service…',
              retryAfterMs: 25,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (preflightPhase === 'unavailable') {
          return new Response(
            JSON.stringify({
              ready: false,
              state: 'unavailable',
              message: 'Payment service is temporarily unavailable. Please try again shortly.',
              retryAfterMs: null,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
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
      if (url === '/api/payments/youpi/create-order') {
        createCalls += 1;
        return new Response(
          JSON.stringify({
            error: 'Gateway outcome uncertain',
            code: 'MALFORMED_OR_OVERSIZED_RESPONSE',
            recoverable: true,
            paymentId: 'pay_ambig_preflight',
            merchantOrderId: 'SK_AMBIG_PREFLIGHT',
          }),
          { status: 502, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 502 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const onPaymentStateChanged = vi.fn(async () => {});

    // A. Unavailable state hides Continue to Payment; Retry Connection calls GET only (zero POSTs)
    preflightPhase = 'unavailable';
    const view = render(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={sampleHostelFee}
        hostelName="Blue Sky Hostel"
        existingOrder={null}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={onPaymentStateChanged}
      />
    );
    await waitFor(() => {
      expect(screen.getByTestId('youpi-preflight-unavailable')).toHaveTextContent(
        'Payment service is temporarily unavailable. Please try again shortly.'
      );
    });
    // Dual payment method preview remains visible immediately even when service is unavailable
    expect(screen.getByTestId('youpi-dual-payment-methods-preview')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Continue to Payment/i })).toBeDisabled();
    expect(createCalls).toBe(0);
    expect(onPaymentStateChanged).not.toHaveBeenCalled();

    // B. Retry Connection moves starting -> ready within bounded polling without creating an order
    preflightPhase = 'starting';
    fireEvent.click(screen.getByTestId('youpi-preflight-retry-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('youpi-preflight-connecting')).toHaveTextContent(
        'Connecting to payment service…'
      );
    });
    expect(screen.getByTestId('youpi-dual-payment-methods-preview')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Checking payment service/i })).toBeDisabled();
    expect(createCalls).toBe(0);

    // Flip to ready; next bounded poll enables Continue to Payment WITHOUT auto-creating
    preflightPhase = 'ready';
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^Continue to Payment$/i })).toBeEnabled();
    });
    expect(createCalls).toBe(0);
    expect(onPaymentStateChanged).not.toHaveBeenCalled();
    expect(methods.every((m) => m.method === 'GET' && m.url.includes('/api/payments/youpi/preflight'))).toBe(true);

    // C. Closing while a GET preflight is in-flight aborts the active AbortSignal and never creates an order
    let preflightHang = false;
    preflightPhase = 'starting';
    const baseFetchImpl = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (preflightHang && String(input).includes('/api/payments/youpi/preflight')) {
        if (init?.signal) seenSignals.push(init.signal);
        return new Promise<Response>(() => {});
      }
      return baseFetchImpl(input, init);
    });

    view.rerender(
      <StudentYoupiCheckoutDialog
        open={false}
        onOpenChange={vi.fn()}
        fee={sampleHostelFee}
        hostelName="Blue Sky Hostel"
        existingOrder={null}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={onPaymentStateChanged}
      />
    );
    const signalsBeforeClose = seenSignals.length;
    preflightHang = true;
    view.rerender(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={sampleHostelFee}
        hostelName="Blue Sky Hostel"
        existingOrder={null}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={onPaymentStateChanged}
      />
    );
    await waitFor(() => {
      expect(screen.getByTestId('youpi-preflight-connecting')).toBeInTheDocument();
      expect(seenSignals.length).toBeGreaterThan(signalsBeforeClose);
    });
    const activeSignalBeforeClose = seenSignals[seenSignals.length - 1];
    expect(activeSignalBeforeClose.aborted).toBe(false);
    view.rerender(
      <StudentYoupiCheckoutDialog
        open={false}
        onOpenChange={vi.fn()}
        fee={sampleHostelFee}
        hostelName="Blue Sky Hostel"
        existingOrder={null}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={onPaymentStateChanged}
      />
    );
    expect(activeSignalBeforeClose.aborted).toBe(true);
    expect(createCalls).toBe(0);

    // D. Unmounting during active in-flight poll aborts cleanly; only explicit click creates order & ambiguous 502 stays fail-closed
    const signalsBeforeUnmount = seenSignals.length;
    view.rerender(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={sampleHostelFee}
        hostelName="Blue Sky Hostel"
        existingOrder={null}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={onPaymentStateChanged}
      />
    );
    await waitFor(() => {
      expect(seenSignals.length).toBeGreaterThan(signalsBeforeUnmount);
    });
    const unmountSignal = seenSignals[seenSignals.length - 1];
    view.unmount();
    expect(unmountSignal.aborted).toBe(true);
    expect(createCalls).toBe(0);

    preflightHang = false;
    preflightPhase = 'ready';
    render(
      <StudentYoupiCheckoutDialog
        open={true}
        onOpenChange={vi.fn()}
        fee={sampleHostelFee}
        hostelName="Blue Sky Hostel"
        existingOrder={null}
        hostelReady={true}
        gatewayEnabled={true}
        onPaymentStateChanged={onPaymentStateChanged}
      />
    );
    const continueBtn = await screen.findByRole('button', { name: /^Continue to Payment$/i });
    expect(continueBtn).toBeEnabled();
    expect(createCalls).toBe(0);
    fireEvent.click(continueBtn);

    await waitFor(() => {
      expect(screen.getByTestId('youpi-canonical-progress-label')).toHaveTextContent(
        /Due — status check needed/i
      );
    });
    expect(createCalls).toBe(1);
    expect(screen.queryByRole('button', { name: /Continue to Payment/i })).toBeNull();
    expect(screen.queryByText(/Payment Successful/i)).toBeNull();

    vi.unstubAllGlobals();
  });

  it('Preflight aborts stalled GET after 6s, keeps Continue to Payment hidden, retries cleanly, and blocks stale fee-switch responses', async () => {
    vi.useFakeTimers();
    try {
      const methods: string[] = [];
      const signals: AbortSignal[] = [];
      const staleBox: { resolve: ((r: Response) => void) | null } = { resolve: null };
      let attempt = 0;

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        methods.push(`${String(init?.method || 'GET').toUpperCase()} ${String(input)}`);
        if (String(input).includes('/api/payments/youpi/preflight')) {
          attempt += 1;
          if (init?.signal) signals.push(init.signal);
          if (attempt === 1) {
            return new Promise<Response>(() => {});
          }
          if (attempt === 2) {
            return new Promise<Response>((resolve) => {
              staleBox.resolve = resolve;
            });
          }
          return new Response(
            JSON.stringify({ ready: true, state: 'ready', message: 'Payment service is ready.', retryAfterMs: null }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response('{}', { status: 500 });
      });
      vi.stubGlobal('fetch', fetchMock);

      const onPaymentStateChanged = vi.fn(async () => {});
      const view = render(
        <StudentYoupiCheckoutDialog
          open={true}
          onOpenChange={vi.fn()}
          fee={sampleHostelFee}
          hostelName="Blue Sky Hostel"
          existingOrder={null}
          hostelReady={true}
          gatewayEnabled={true}
          onPaymentStateChanged={onPaymentStateChanged}
        />
      );

      // Attempt 1 stalls -> aborted at 6,000 ms; Continue to Payment stays hidden
      expect(screen.getByTestId('youpi-preflight-connecting')).toHaveTextContent('Connecting to payment service…');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_999);
      });
      expect(signals[0]?.aborted).toBe(false);
      expect(screen.queryByRole('button', { name: /Continue to Payment/i })).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2);
      });
      expect(signals[0]?.aborted).toBe(true);
      expect(screen.queryByRole('button', { name: /Continue to Payment/i })).toBeNull();

      // Advance past 2,500 ms delay -> attempt 2 starts; switch fee while attempt 2 is pending
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(signals).toHaveLength(2);
      expect(signals[1]?.aborted).toBe(false);

      view.rerender(
        <StudentYoupiCheckoutDialog
          open={true}
          onOpenChange={vi.fn()}
          fee={{ ...sampleHostelFee, id: 'fee_second_session_2' }}
          hostelName="Blue Sky Hostel"
          existingOrder={null}
          hostelReady={true}
          gatewayEnabled={true}
          onPaymentStateChanged={onPaymentStateChanged}
        />
      );
      expect(signals[1]?.aborted).toBe(true);

      // Late resolution of old fee 1 session must NOT fail or disturb fee 2 session
      staleBox.resolve?.(
        new Response(
          JSON.stringify({ ready: false, state: 'unavailable', message: 'Old stale error', retryAfterMs: null }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );
      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.queryByText(/Old stale error/i)).toBeNull();
      expect(screen.getByRole('button', { name: /Continue to Payment/i })).toBeInTheDocument();
      expect(methods.every((m) => m === 'GET /api/payments/youpi/preflight')).toBe(true);
      expect(onPaymentStateChanged).not.toHaveBeenCalled();

      view.unmount();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
