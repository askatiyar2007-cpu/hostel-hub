import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createHmac } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  decryptMerchantSecret,
  encryptMerchantSecret,
  MerchantCredentialCryptoError,
} from '@/lib/payments/credentials-crypto';
import {
  isRegressiveYoupiTransition,
  mapYoupiStatusToStaykoshState,
  rupeesToPaiseBigInt,
  YOUPI_PAYMENT_STATUSES,
} from '@/lib/payments/youpi-states';
import {
  resolveHostelYoupiRuntimeConfig,
  upsertOwnerYoupiHostelMapping,
} from '@/lib/payments/youpi-merchant-store';
import {
  verifyAndParseYoupiWebhook,
  YoupiPaymentGatewayAdapter,
} from '@/lib/payments/youpi-adapter';
import {
  handleOwnerYoupiMappingGet,
  handleOwnerYoupiMappingUpsert,
  handleYoupiCancelOrder,
  handleYoupiCreateOrder,
  handleYoupiCustomerSubmitted,
  handleYoupiGetOrderStatus,
  handleYoupiRetryOrder,
  handleYoupiWebhook,
} from '@/lib/payments/youpi-handlers';

/**
 * Stage 3.1 — StayKosh Backend Integration with YouPI-PG V2 Test Suite
 *
 * ENVIRONMENT & FIDELITY CLASSIFICATION:
 * - Unit / Adapter / Webhook / Handler Tests: [MOCKED HTTP & STATEFUL IN-MEMORY PG LOCK SIMULATION]
 * - SQL Migration Checks: [STATIC SQL ANALYSIS]
 * - Why not live DB execution: Local `psql` is absent and production Supabase (`pcwlceklvjuddghogfbf`)
 *   must not be modified or migrated in Stage 3.1.
 */

const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_PREV_ENC_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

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
const FEE_2 = '22222222-2222-4222-8222-222222222222';
const FEE_ZERO = '33333333-3333-4333-8333-333333333333';
const FEE_DEPOSIT = '44444444-4444-4444-8444-444444444444';
const ALLOC_1 = '55555555-5555-4555-8555-555555555551';
const ALLOC_2 = '55555555-5555-4555-8555-555555555552';

const MERCH_A_ID = 'merch_staykosh_alpha';
const RA_A_ID = 'ra_hostel_alpha_1';
const API_KEY_A = 'yp_test_alpha1.secretvalue1234567890abcdef';
const WH_SECRET_A = 'whsec_test_alpha_secret_at_least_24_chars';
const WH_SECRET_A_PREV = 'whsec_test_alpha_prev_secret_at_least_24_chars';

const MERCH_B_ID = 'merch_staykosh_beta';
const RA_B_ID = 'ra_hostel_beta_1';
const API_KEY_B = 'yp_test_beta01.secretvalue0987654321fedcba';
const WH_SECRET_B = 'whsec_test_beta_secret_at_least_24_chars';

interface MockFeeRow {
  id: string;
  student_id: string;
  allocation_id: string;
  hostel_id: string;
  month_year: string;
  amount_due: number;
  amount: number;
  status: string;
  due_date: string;
  paid_date: string | null;
  payment_method: string | null;
}

interface MockPaymentRow {
  id: string;
  student_fees_id: string;
  fee_id: string;
  student_id: string;
  allocation_id: string;
  hostel_id: string;
  amount: number;
  amount_paid: number;
  amount_paise: string;
  payment_method: string;
  payment_type: string;
  payment_mode: 'gateway' | 'manual';
  gateway_provider: string | null;
  external_merchant_id: string | null;
  external_receiving_account_id: string | null;
  gateway_merchant_mapping_id: string | null;
  gateway_hostel_account_id: string | null;
  gateway_order_id: string | null;
  reference_number: string | null;
  idempotency_key: string | null;
  client_channel: string | null;
  status: string;
  payment_status: string;
  gateway_payment_id: string | null;
  gateway_attempt_id: string | null;
  gateway_attempt_number: number | null;
  gateway_upi_tr_ref: string | null;
  gateway_utr: string | null;
  gateway_status: string | null;
  gateway_settlement_state: string | null;
  gateway_reservation_held: boolean;
  gateway_is_uncertain: boolean;
  gateway_expires_at: string | null;
  paid_date: string | null;
  notes: string | null;
  created_at: string;
}

/**
 * Stateful PostgreSQL transaction & `FOR UPDATE` serializer for StayKosh RPCs.
 * Enforces deterministic serialization per `fee_id` across concurrent async callers.
 */
class StatefulStaykoshDbSimulator {
  hostels = new Map<string, { id: string; owner_id: string; name: string }>();
  profiles = new Map<string, { id: string; user_id: string; full_name: string; email: string; phone_number: string }>();
  students = new Map<string, { id: string; profile_id: string }>();
  paymentMethods = new Map<string, Record<string, unknown>>();
  merchants = new Map<string, Record<string, unknown>>();
  hostelAccounts = new Map<string, Record<string, unknown>>();
  fees = new Map<string, MockFeeRow>();
  payments = new Map<string, MockPaymentRow>();
  attempts = new Map<string, Record<string, unknown>>();
  gatewayEvents = new Map<string, Record<string, unknown>>();
  auditLogs: Array<Record<string, unknown>> = [];
  notifications: Array<Record<string, unknown>> = [];

  private feeLocks = new Map<string, Promise<void>>();
  private idSeq = 1;

  constructor() {
    this.hostels.set(HOSTEL_A, { id: HOSTEL_A, owner_id: OWNER_A, name: 'Hostel Alpha' });
    this.hostels.set(HOSTEL_B, { id: HOSTEL_B, owner_id: OWNER_B, name: 'Hostel Beta' });

    this.profiles.set(PROF_STU_1, {
      id: PROF_STU_1,
      user_id: USER_STU_1,
      full_name: 'Student One',
      email: 'student1@example.test',
      phone_number: '9000000001',
    });
    this.profiles.set(PROF_STU_2, {
      id: PROF_STU_2,
      user_id: USER_STU_2,
      full_name: 'Student Two',
      email: 'student2@example.test',
      phone_number: '9000000002',
    });
    this.students.set(STU_1, { id: STU_1, profile_id: PROF_STU_1 });
    this.students.set(STU_2, { id: STU_2, profile_id: PROF_STU_2 });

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
      paid_date: null,
      payment_method: null,
    });
    this.fees.set(FEE_2, {
      id: FEE_2,
      student_id: STU_2,
      allocation_id: ALLOC_2,
      hostel_id: HOSTEL_B,
      month_year: '2026-12',
      amount_due: 5000,
      amount: 5000,
      status: 'pending',
      due_date: '2026-12-10',
      paid_date: null,
      payment_method: null,
    });
    this.fees.set(FEE_ZERO, {
      id: FEE_ZERO,
      student_id: STU_1,
      allocation_id: ALLOC_1,
      hostel_id: HOSTEL_A,
      month_year: '2026-11',
      amount_due: 0,
      amount: 0,
      status: 'pending',
      due_date: '2026-11-10',
      paid_date: null,
      payment_method: null,
    });
    this.fees.set(FEE_DEPOSIT, {
      id: FEE_DEPOSIT,
      student_id: STU_1,
      allocation_id: ALLOC_1,
      hostel_id: HOSTEL_A,
      month_year: 'deposit',
      amount_due: 10000,
      amount: 10000,
      status: 'pending',
      due_date: '2026-12-01',
      paid_date: null,
      payment_method: null,
    });
  }

  seedMerchantAndHostel(params: {
    ownerId: string;
    hostelId: string;
    externalMerchantId: string;
    externalRaId: string;
    apiKey: string;
    webhookSecret: string;
    previousWebhookSecret?: string;
    merchantActive?: boolean;
    accountActive?: boolean;
  }) {
    const merchUuid = `99999999-0000-4000-8000-00000000000${this.idSeq++}`;
    const accUuid = `88888888-0000-4000-8000-00000000000${this.idSeq++}`;
    this.merchants.set(merchUuid, {
      id: merchUuid,
      owner_id: params.ownerId,
      provider: 'youpi',
      external_merchant_id: params.externalMerchantId,
      api_key_encrypted: encryptMerchantSecret(params.apiKey),
      webhook_secret_encrypted: encryptMerchantSecret(params.webhookSecret),
      webhook_secret_previous_encrypted: params.previousWebhookSecret
        ? encryptMerchantSecret(params.previousWebhookSecret)
        : null,
      credential_key_id: params.apiKey.split('.')[0],
      credential_environment: 'TEST',
      is_active: params.merchantActive ?? true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    this.hostelAccounts.set(accUuid, {
      id: accUuid,
      hostel_id: params.hostelId,
      owner_id: params.ownerId,
      gateway_merchant_id: merchUuid,
      provider: 'youpi',
      external_merchant_id: params.externalMerchantId,
      external_receiving_account_id: params.externalRaId,
      payee_vpa: 'hostel@icici',
      payee_name: 'Hostel Payee',
      is_active: params.accountActive ?? true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    return { merchUuid, accUuid };
  }

  private async withFeeLock<T>(feeId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.feeLocks.get(feeId) || Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const chained = prev.then(() => gate);
    this.feeLocks.set(feeId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private enforcePaymentIndexes(candidate: MockPaymentRow, excludeId?: string) {
    const feeKey = candidate.student_fees_id || candidate.fee_id;
    if (!feeKey) return;
    const isPendingVerif =
      candidate.status === 'pending_verification' ||
      candidate.payment_status === 'pending_verification';
    const isProspectiveActive =
      candidate.created_at >= '2026-12-01T00:00:00Z' &&
      (['pending', 'pending_verification', 'manual_pending'].includes(candidate.status) ||
        ['pending', 'pending_verification', 'manual_pending'].includes(candidate.payment_status));

    for (const existing of this.payments.values()) {
      if (excludeId && existing.id === excludeId) continue;
      if (
        candidate.gateway_provider &&
        candidate.idempotency_key &&
        existing.gateway_provider === candidate.gateway_provider &&
        existing.idempotency_key === candidate.idempotency_key
      ) {
        throw new Error('23505: duplicate key value violates unique constraint "uq_payments_gateway_idempotency_key"');
      }
      const existingFeeKey = existing.student_fees_id || existing.fee_id;
      if (existingFeeKey !== feeKey) continue;

      if (
        isPendingVerif &&
        (existing.status === 'pending_verification' ||
          existing.payment_status === 'pending_verification')
      ) {
        throw new Error('23505: duplicate key value violates unique constraint "idx_payments_single_pending_per_fee"');
      }

      const existingProspectiveActive =
        existing.created_at >= '2026-12-01T00:00:00Z' &&
        (['pending', 'pending_verification', 'manual_pending'].includes(existing.status) ||
          ['pending', 'pending_verification', 'manual_pending'].includes(existing.payment_status));

      if (isProspectiveActive && existingProspectiveActive) {
        throw new Error('23505: duplicate key value violates unique constraint "uq_payments_prospective_single_active_per_fee"');
      }
    }
  }

  private findPaymentByOrderKey(orderKey: string): MockPaymentRow | null {
    const rows = [...this.payments.values()].sort((a, b) => {
      const score = (r: MockPaymentRow) => {
        const tier =
          r.gateway_order_id === orderKey ? 0 : r.reference_number === orderKey ? 1 : 2;
        const gwBias = r.payment_mode === 'gateway' && r.gateway_provider === 'youpi' ? 0 : 1;
        return tier * 10 + gwBias;
      };
      return score(a) - score(b);
    });
    for (const row of rows) {
      if (row.gateway_order_id === orderKey || row.reference_number === orderKey || row.id === orderKey) {
        return row;
      }
    }
    return null;
  }

  rpcOverrides = new Map<string, (args: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }> | null>();

  asSupabaseClient(): SupabaseClient {
    const self = this;

    const makeQuery = (table: string) => {
      const filters: Array<(r: Record<string, unknown>) => boolean> = [];
      let pendingInsert: Record<string, unknown> | null = null;
      let pendingUpdate: Record<string, unknown> | null = null;
      let wantSingle = false;

      const getSourceRows = (): Record<string, unknown>[] => {
        if (table === 'hostels') return [...self.hostels.values()];
        if (table === 'profiles') return [...self.profiles.values()];
        if (table === 'students') {
          return [...self.students.values()].map((s) => ({
            ...s,
            profiles: self.profiles.get(s.profile_id) || null,
          }));
        }
        if (table === 'payment_methods') return [...self.paymentMethods.values()];
        if (table === 'payment_gateway_merchants') return [...self.merchants.values()];
        if (table === 'payment_gateway_hostel_accounts') return [...self.hostelAccounts.values()];
        if (table === 'student_fees') return [...self.fees.values()] as unknown as Record<string, unknown>[];
        if (table === 'payments') return [...self.payments.values()] as unknown as Record<string, unknown>[];
        return [];
      };

      const executeSelect = async () => {
        if (pendingUpdate) {
          const rows = getSourceRows().filter((r) => filters.every((f) => f(r)));
          for (const row of rows) {
            Object.assign(row, pendingUpdate);
          }
          return { data: rows, error: null };
        }
        if (pendingInsert) {
          const id = `77777777-0000-4000-8000-${String(self.idSeq++).padStart(12, '0')}`;
          const row = { id, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...pendingInsert };
          if (table === 'payment_gateway_merchants') self.merchants.set(id, row);
          if (table === 'payment_gateway_hostel_accounts') self.hostelAccounts.set(id, row);
          if (table === 'notifications') self.notifications.push(row);
          return { data: wantSingle ? row : [row], error: null };
        }
        const matched = getSourceRows().filter((r) => filters.every((f) => f(r)));
        if (wantSingle) return { data: matched[0] ?? null, error: null };
        return { data: matched, error: null };
      };

      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (col: string, val: unknown) => {
          filters.push((r) => r[col] === val);
          return builder;
        },
        neq: (col: string, val: unknown) => {
          filters.push((r) => r[col] !== val);
          return builder;
        },
        or: (expr: string) => {
          const parts = expr.split(',').map((p) => p.split('.eq.'));
          filters.push((r) => parts.some(([col, val]) => r[col] === val));
          return builder;
        },
        order: () => builder,
        limit: () => builder,
        insert: (obj: Record<string, unknown>) => {
          pendingInsert = obj;
          if (table === 'notifications') {
            self.notifications.push({ ...obj });
            return Promise.resolve({ data: [obj], error: null });
          }
          return builder;
        },
        update: (obj: Record<string, unknown>) => {
          pendingUpdate = obj;
          return builder;
        },
        maybeSingle: async () => {
          wantSingle = true;
          return executeSelect();
        },
        single: async () => {
          wantSingle = true;
          return executeSelect();
        },
        then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
          executeSelect().then(resolve, reject),
      };
      return builder;
    };

    return {
      from: (table: string) => makeQuery(table),
      rpc: async (fn: string, args: Record<string, unknown>) => {
        const override = self.rpcOverrides.get(fn);
        if (override) {
          const overrideRes = await override(args);
          if (overrideRes !== null) return overrideRes;
        }

        if (fn === 'upsert_youpi_gateway_hostel_mapping') {
          const ownerId = String(args.p_owner_id);
          const hostelId = String(args.p_hostel_id);
          const extMerchId = String(args.p_external_merchant_id || '').trim();
          const extRaId = String(args.p_external_receiving_account_id || '').trim();
          const hostel = self.hostels.get(hostelId);
          if (!hostel) return { data: null, error: { message: 'Hostel not found' } };
          if (hostel.owner_id !== ownerId) {
            return { data: null, error: { message: 'Forbidden: Only the hostel owner may configure YouPI merchant mapping' } };
          }
          if (!extMerchId || !extRaId) {
            return { data: null, error: { message: 'owner_id, hostel_id, external_merchant_id, and external_receiving_account_id are required' } };
          }

          let existingMerch: Record<string, unknown> | undefined;
          for (const m of self.merchants.values()) {
            if (m.provider === 'youpi' && m.external_merchant_id === extMerchId) {
              existingMerch = m;
              break;
            }
          }
          if (existingMerch && existingMerch.owner_id !== ownerId) {
            return {
              data: null,
              error: { message: 'Conflict: externalMerchantId is already registered to a different hostel owner' },
            };
          }

          const nextAccountActive = args.p_is_active === undefined || args.p_is_active === null ? true : Boolean(args.p_is_active);
          let merchantId: string;
          if (!existingMerch) {
            if (!args.p_api_key_encrypted || !args.p_webhook_secret_encrypted) {
              return { data: null, error: { message: 'Initial merchant setup requires both encrypted apiKey and webhookSecret' } };
            }
            merchantId = `99999999-0000-4000-8000-${String(self.idSeq++).padStart(12, '0')}`;
            self.merchants.set(merchantId, {
              id: merchantId,
              owner_id: ownerId,
              provider: 'youpi',
              external_merchant_id: extMerchId,
              api_key_encrypted: args.p_api_key_encrypted,
              webhook_secret_encrypted: args.p_webhook_secret_encrypted,
              webhook_secret_previous_encrypted: null,
              credential_key_id: args.p_credential_key_id ?? null,
              credential_environment: args.p_credential_environment || 'LIVE',
              is_active: true,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            });
          } else {
            merchantId = String(existingMerch.id);
            if (args.p_credential_environment) existingMerch.credential_environment = args.p_credential_environment;
            if (args.p_api_key_encrypted) existingMerch.api_key_encrypted = args.p_api_key_encrypted;
            if (args.p_credential_key_id) existingMerch.credential_key_id = args.p_credential_key_id;
            if (args.p_webhook_secret_encrypted) {
              existingMerch.webhook_secret_previous_encrypted = existingMerch.webhook_secret_encrypted;
              existingMerch.webhook_secret_encrypted = args.p_webhook_secret_encrypted;
            }
            if (nextAccountActive) {
              existingMerch.is_active = true;
            }
            existingMerch.updated_at = new Date().toISOString();
          }

          // Simulate atomic hostel account update inside tx (snapshot for atomic rollback)
          let existingAcc: Record<string, unknown> | undefined;
          for (const a of self.hostelAccounts.values()) {
            if (
              a.provider === 'youpi' &&
              a.hostel_id === hostelId &&
              a.external_receiving_account_id === extRaId
            ) {
              existingAcc = a;
              break;
            }
          }
          if (!existingAcc && !extRaId) {
            return { data: null, error: { message: 'Hostel receiving account failed' } };
          }
          if (nextAccountActive) {
            for (const a of self.hostelAccounts.values()) {
              if (
                a.hostel_id === hostelId &&
                a.provider === 'youpi' &&
                a.is_active === true &&
                a.external_receiving_account_id !== extRaId
              ) {
                a.is_active = false;
              }
            }
          }
          const accId = existingAcc
            ? String(existingAcc.id)
            : `88888888-0000-4000-8000-${String(self.idSeq++).padStart(12, '0')}`;
          self.hostelAccounts.set(accId, {
            id: accId,
            hostel_id: hostelId,
            owner_id: ownerId,
            gateway_merchant_id: merchantId,
            provider: 'youpi',
            external_merchant_id: extMerchId,
            external_receiving_account_id: extRaId,
            payment_method_id: args.p_payment_method_id ?? null,
            payee_vpa: args.p_payee_vpa ?? null,
            payee_name: args.p_payee_name ?? hostel.name,
            is_active: nextAccountActive,
            created_at: existingAcc?.created_at ?? new Date().toISOString(),
            updated_at: new Date().toISOString(),
          });
          return {
            data: {
              success: true,
              gateway_merchant_id: merchantId,
              hostel_account_id: accId,
              hostel_id: hostelId,
              is_active: nextAccountActive,
            },
            error: null,
          };
        }

        if (fn === 'init_youpi_gateway_payment_order') {
          const feeId = String(args.p_fee_id);
          return self.withFeeLock(feeId, async () => {
            const fee = self.fees.get(feeId);
            if (!fee) return { data: null, error: { message: 'Hostel fee record not found' } };
            if (fee.status === 'cancelled' || fee.status === 'paid') {
              return { data: null, error: { message: `Fee status is ${fee.status}` } };
            }
            const amountPaise = BigInt(String(args.p_amount_paise));
            if (amountPaise <= 0n) {
              return { data: null, error: { message: 'Invalid amount_paise: must be positive integer paise' } };
            }

            const feePayments = [...self.payments.values()].filter(
              (p) => p.student_fees_id === feeId || p.fee_id === feeId
            );
            const idem = String(args.p_idempotency_key);
            const existingIdem = feePayments.find(
              (p) => p.gateway_provider === 'youpi' && p.idempotency_key === idem
            );
            if (existingIdem) {
              if (BigInt(existingIdem.amount_paise) !== amountPaise) {
                return { data: null, error: { message: 'Idempotency conflict' } };
              }
              return {
                data: {
                  success: true,
                  idempotent_replay: true,
                  payment_id: existingIdem.id,
                  gateway_order_id: existingIdem.gateway_order_id,
                  reference_number: existingIdem.reference_number,
                  gateway_attempt_id: existingIdem.gateway_attempt_id,
                  gateway_status: existingIdem.gateway_status,
                  gateway_settlement_state: existingIdem.gateway_settlement_state,
                  gateway_reservation_held: existingIdem.gateway_reservation_held,
                  gateway_is_uncertain: existingIdem.gateway_is_uncertain,
                  status: existingIdem.status,
                  amount_paise: existingIdem.amount_paise,
                },
                error: null,
              };
            }

            let paidPaise = 0n;
            for (const p of feePayments) {
              if (
                (p.status === 'completed' || p.status === 'verified') &&
                (!p.payment_status || ['completed', 'verified', 'partial', 'overpaid'].includes(p.payment_status))
              ) {
                paidPaise += p.amount_paise
                  ? BigInt(p.amount_paise)
                  : rupeesToPaiseBigInt(p.amount_paid > 0 ? p.amount_paid : p.amount);
              }
            }
            const feeTotalRupees = fee.amount_due > 0 ? fee.amount_due : fee.amount;
            const remainingPaise = rupeesToPaiseBigInt(feeTotalRupees) - paidPaise;
            if (remainingPaise <= 0n || amountPaise > remainingPaise || amountPaise !== remainingPaise) {
              return {
                data: null,
                error: { message: `Overpayment or mismatch rejected: expected ${remainingPaise}, got ${amountPaise}` },
              };
            }

            const isHeldRow = (p: MockPaymentRow) =>
              ['pending', 'pending_verification', 'manual_pending', 'refund_pending'].includes(p.status) ||
              ['pending', 'pending_verification', 'manual_pending', 'refund_pending'].includes(p.payment_status) ||
              (p.payment_mode === 'gateway' &&
                (p.gateway_reservation_held ||
                  p.gateway_is_uncertain ||
                  ['PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'REFUND_PENDING'].includes(
                    p.gateway_status || ''
                  )));

            const activeManual = feePayments.find((p) => p.payment_mode === 'manual' && isHeldRow(p));
            if (activeManual) {
              return {
                data: { success: false, conflict_type: 'manual_pending_verification', active_payment_id: activeManual.id },
                error: null,
              };
            }
            const activeGw = feePayments.find((p) => p.payment_mode === 'gateway' && isHeldRow(p));
            if (activeGw) {
              return {
                data: {
                  success: false,
                  conflict_type: 'gateway_order_pending',
                  active_payment_id: activeGw.id,
                  active_order_id: activeGw.gateway_order_id,
                },
                error: null,
              };
            }

            const acc = self.hostelAccounts.get(String(args.p_hostel_account_id));
            const merch = acc ? self.merchants.get(String(acc.gateway_merchant_id)) : undefined;
            if (!acc || !acc.is_active || !merch || !merch.is_active || acc.hostel_id !== fee.hostel_id) {
              return { data: null, error: { message: 'Active YouPI merchant mapping is not configured for this hostel' } };
            }

            const payId = `66666666-0000-4000-8000-${String(self.idSeq++).padStart(12, '0')}`;
            const orderRef = String(args.p_tracking_order_id);
            const row: MockPaymentRow = {
              id: payId,
              student_fees_id: feeId,
              fee_id: feeId,
              student_id: fee.student_id,
              allocation_id: fee.allocation_id,
              hostel_id: fee.hostel_id,
              amount: Number(amountPaise) / 100,
              amount_paid: Number(amountPaise) / 100,
              amount_paise: amountPaise.toString(),
              payment_method: 'youpi',
              payment_type: 'rent',
              payment_mode: 'gateway',
              gateway_provider: 'youpi',
              external_merchant_id: String(acc.external_merchant_id),
              external_receiving_account_id: String(acc.external_receiving_account_id),
              gateway_merchant_mapping_id: String(acc.gateway_merchant_id),
              gateway_hostel_account_id: String(acc.id),
              gateway_order_id: orderRef,
              reference_number: orderRef,
              idempotency_key: idem,
              client_channel: String(args.p_client_channel || 'WEB'),
              status: 'pending',
              payment_status: 'pending',
              gateway_payment_id: null,
              gateway_attempt_id: null,
              gateway_attempt_number: null,
              gateway_upi_tr_ref: null,
              gateway_utr: null,
              gateway_status: 'INITIATED',
              gateway_settlement_state: 'NOT_RECONCILED',
              gateway_reservation_held: false,
              gateway_is_uncertain: false,
              gateway_expires_at: null,
              paid_date: null,
              notes: String(args.p_notes || ''),
              created_at: new Date().toISOString(),
            };
            try {
              self.enforcePaymentIndexes(row);
            } catch (e) {
              return { data: null, error: { message: (e as Error).message } };
            }
            self.payments.set(payId, row);
            return {
              data: {
                success: true,
                idempotent_replay: false,
                payment_id: payId,
                fee_id: feeId,
                gateway_order_id: orderRef,
                reference_number: orderRef,
                amount_paise: amountPaise.toString(),
              },
              error: null,
            };
          });
        }

        if (fn === 'attach_youpi_gateway_order_and_attempt') {
          const pay = self.payments.get(String(args.p_payment_id));
          if (!pay) return { data: null, error: { message: 'Payment reservation not found' } };
          return self.withFeeLock(pay.fee_id, async () => {
            if (!self.fees.has(pay.fee_id)) {
              return { data: null, error: { message: 'Associated student_fees record not found' } };
            }
            if (pay.payment_mode !== 'gateway' || pay.gateway_provider !== 'youpi') {
              return { data: null, error: { message: 'Cannot attach YouPI gateway order to non-YouPI payment' } };
            }

            const extOrderId = String(args.p_external_order_id || '').trim();
            const extAttemptId = String(args.p_external_attempt_id || '').trim();
            const gwStatus = String(args.p_gateway_status || 'PENDING').trim().toUpperCase();
            if (!['INITIATED', 'PENDING', 'PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'FAILED', 'EXPIRED', 'CANCELLED'].includes(gwStatus)) {
              return { data: null, error: { message: `Invalid YouPI attach status ${gwStatus}` } };
            }

            const sameAttempt = pay.gateway_attempt_id && pay.gateway_attempt_id === extAttemptId;
            const otherUncertain = [...self.attempts.values()].some(
              (a) =>
                a.payment_id === pay.id &&
                a.external_attempt_id !== extAttemptId &&
                (['PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'RECONCILED'].includes(String(a.status)) ||
                  Boolean(a.utr))
            );
            if (
              (!sameAttempt &&
                (['completed', 'verified', 'superseded', 'rejected', 'refund_pending', 'refunded'].includes(pay.status) ||
                  ['PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'RECONCILED', 'EXPIRED', 'REFUND_PENDING', 'REFUNDED'].includes(pay.gateway_status || '') ||
                  pay.gateway_reservation_held ||
                  pay.gateway_is_uncertain)) ||
              otherUncertain
            ) {
              return { data: null, error: { message: `Cannot attach new payment attempt while order is in status ${pay.gateway_status || pay.status}` } };
            }

            const existingAtt = self.attempts.get(extAttemptId);
            const paymentAtts = [...self.attempts.values()].filter((a) => a.payment_id === pay.id);
            const maxNum = paymentAtts.reduce((mx, a) => Math.max(mx, Number(a.attempt_number || 0)), 0);
            const requestedNum = args.p_attempt_number !== undefined && args.p_attempt_number !== null ? Number(args.p_attempt_number) : null;
            const resolvedNum = existingAtt
              ? Number(existingAtt.attempt_number)
              : requestedNum && requestedNum >= 1 && !paymentAtts.some((a) => Number(a.attempt_number) === requestedNum)
                ? requestedNum
                : maxNum + 1;

            if (!existingAtt && paymentAtts.some((a) => Number(a.attempt_number) === resolvedNum)) {
              return { data: null, error: { message: '23505: duplicate key value violates unique constraint "uq_pg_attempts_payment_number"' } };
            }

            const mapped = mapYoupiStatusToStaykoshState(gwStatus as (typeof YOUPI_PAYMENT_STATUSES)[number], 'NOT_RECONCILED');
            const alreadyProgressed =
              ['completed', 'verified', 'refund_pending', 'refunded'].includes(pay.status) ||
              ['PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'RECONCILED', 'EXPIRED', 'REFUND_PENDING', 'REFUNDED'].includes(pay.gateway_status || '');

            if (alreadyProgressed) {
              if (!pay.gateway_order_id || pay.gateway_order_id === pay.reference_number || pay.gateway_order_id === pay.id) {
                pay.gateway_order_id = extOrderId;
              }
            } else {
              const candidate: MockPaymentRow = {
                ...pay,
                gateway_order_id: extOrderId,
                gateway_attempt_id: extAttemptId,
                gateway_attempt_number: resolvedNum,
                gateway_upi_tr_ref: (args.p_upi_tr_ref as string) || pay.gateway_upi_tr_ref,
                gateway_status: gwStatus,
                gateway_expires_at: (args.p_expires_at as string) || pay.gateway_expires_at,
                status: mapped.localStatus,
                payment_status: mapped.localPaymentStatus,
                gateway_reservation_held: mapped.reservationHeld,
                gateway_is_uncertain: mapped.isUncertain,
              };
              self.enforcePaymentIndexes(candidate, pay.id);
              Object.assign(pay, candidate);
            }

            self.attempts.set(extAttemptId, {
              payment_id: pay.id,
              fee_id: pay.fee_id,
              external_order_id: extOrderId,
              external_attempt_id: extAttemptId,
              attempt_number: resolvedNum,
              status: existingAtt && ['RECONCILED', 'REFUND_PENDING', 'REFUNDED', 'MANUAL_REVIEW', 'OBSERVED_SUCCESS', 'PROCESSING'].includes(String(existingAtt.status)) && ['INITIATED', 'PENDING'].includes(gwStatus)
                ? existingAtt.status
                : gwStatus,
              upi_tr_ref: (args.p_upi_tr_ref as string) || existingAtt?.upi_tr_ref || null,
              utr: existingAtt?.utr || null,
            });
            return { data: { success: true, payment_id: pay.id, attempt_number: resolvedNum }, error: null };
          });
        }

        if (fn === 'apply_youpi_gateway_progress_state') {
          const orderKey = String(args.p_order_id);
          const found = self.findPaymentByOrderKey(orderKey);
          if (!found) return { data: null, error: { message: 'Order not found' } };
          return self.withFeeLock(found.fee_id, async () => {
            if (found.payment_mode !== 'gateway' || found.gateway_provider !== 'youpi') {
              return { data: null, error: { message: 'Non-YouPI payment cannot be updated via YouPI handler' } };
            }
            const extOrderId = args.p_external_order_id ? String(args.p_external_order_id).trim() : null;
            if (
              extOrderId &&
              found.gateway_order_id &&
              found.gateway_order_id !== found.reference_number &&
              found.gateway_order_id !== found.id &&
              extOrderId !== found.gateway_order_id
            ) {
              return { data: null, error: { message: 'External order identity mismatch' } };
            }
            const healedOrderId =
              extOrderId && (!found.gateway_order_id || found.gateway_order_id === found.reference_number || found.gateway_order_id === found.id)
                ? extOrderId
                : found.gateway_order_id || extOrderId || found.reference_number || found.id;

            const delKey = args.p_delivery_id ? `youpi:del:${args.p_delivery_id}` : null;
            const evtKey = args.p_provider_event_id ? `youpi:evt:${args.p_provider_event_id}` : null;
            if ((delKey && self.gatewayEvents.has(delKey)) || (evtKey && self.gatewayEvents.has(evtKey))) {
              return {
                data: { success: true, already_processed: true, payment_id: found.id, fee_id: found.fee_id, fee_status: self.fees.get(found.fee_id)?.status },
                error: null,
              };
            }

            if (args.p_amount_paise !== undefined && args.p_amount_paise !== null) {
              const expPaise = BigInt(found.amount_paise);
              if (BigInt(String(args.p_amount_paise)) !== expPaise) {
                return { data: null, error: { message: 'Amount mismatch' } };
              }
            }

            let gwStatus = String(args.p_gateway_status).toUpperCase();
            if (gwStatus === 'RECONCILED') {
              return { data: null, error: { message: 'Authoritative RECONCILED state must use settle_youpi_gateway_payment' } };
            }

            const attemptId = args.p_attempt_id ? String(args.p_attempt_id).trim() : null;
            const incomingExists = Boolean(attemptId && self.attempts.has(attemptId));
            const paymentAtts = [...self.attempts.values()].filter((a) => a.payment_id === found.id);
            const hasOtherUncertainAtt = paymentAtts.some(
              (a) =>
                a.external_attempt_id !== attemptId &&
                (['PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'RECONCILED'].includes(String(a.status)) ||
                  Boolean(a.utr))
            );
            const isUnattachedNewAttempt =
              Boolean(attemptId) &&
              !incomingExists &&
              ['INITIATED', 'PENDING', 'FAILED', 'CANCELLED'].includes(found.gateway_status || 'INITIATED') &&
              !found.gateway_reservation_held &&
              !found.gateway_is_uncertain &&
              !hasOtherUncertainAtt;

            let delayedOld = false;
            if (attemptId && found.gateway_attempt_id && attemptId !== found.gateway_attempt_id && !isUnattachedNewAttempt) {
              if (['OBSERVED_SUCCESS', 'PROCESSING', 'PENDING_VERIFICATION', 'MANUAL_REVIEW'].includes(gwStatus)) {
                delayedOld = true;
              }
            }

            const fee = self.fees.get(found.fee_id)!;
            const isPostReconcileRegress =
              (found.gateway_status === 'RECONCILED' || (['completed', 'verified'].includes(found.status) && found.gateway_settlement_state === 'RECONCILED')) &&
              !['REFUND_PENDING', 'REFUNDED'].includes(gwStatus);
            const isPostRefundRegress =
              (found.gateway_status === 'REFUNDED' || found.status === 'refunded' || found.payment_status === 'refunded') &&
              gwStatus !== 'REFUNDED';
            const isRefundPendingRegress =
              (found.gateway_status === 'REFUND_PENDING' || found.status === 'refund_pending' || found.payment_status === 'refund_pending') &&
              !['REFUND_PENDING', 'REFUNDED', 'MANUAL_REVIEW'].includes(gwStatus);

            if (isPostReconcileRegress || isPostRefundRegress || isRefundPendingRegress) {
              if (delKey) self.gatewayEvents.set(delKey, { processing_status: 'ignored_regression' });
              if (evtKey) self.gatewayEvents.set(evtKey, { processing_status: 'ignored_regression' });
              self.auditLogs.push({
                action: delayedOld ? 'DELAYED_OLDER_ATTEMPT_AFTER_RECONCILED' : 'IGNORED_REGRESSIVE_EVENT',
                payment_id: found.id,
                previous_status: found.gateway_status,
                next_status: gwStatus,
              });
              return {
                data: {
                  success: true,
                  already_processed: false,
                  ignored_regression: true,
                  delayed_old_attempt_detected: delayedOld,
                  payment_id: found.id,
                  fee_id: found.fee_id,
                  status: found.status,
                  gateway_status: found.gateway_status,
                  reservation_held: found.gateway_reservation_held,
                  is_uncertain: found.gateway_is_uncertain,
                  fee_status: fee.status,
                },
                error: null,
              };
            }

            if ((found.gateway_status === 'REFUNDED' || found.status === 'refunded') && gwStatus === 'REFUNDED') {
              if (delKey) self.gatewayEvents.set(delKey, { processing_status: 'already_processed' });
              if (evtKey) self.gatewayEvents.set(evtKey, { processing_status: 'already_processed' });
              return {
                data: { success: true, already_processed: true, payment_id: found.id, fee_id: found.fee_id, status: found.status, gateway_status: found.gateway_status, fee_status: fee.status },
                error: null,
              };
            }

            const insertOrUpdateAttempt = (attStatus: string, attUtr?: unknown) => {
              if (!attemptId) return null;
              const prevAtt = self.attempts.get(attemptId);
              if (prevAtt) {
                prevAtt.external_order_id = healedOrderId;
                prevAtt.status = attStatus;
                if (attUtr) prevAtt.utr = attUtr;
                return Number(prevAtt.attempt_number);
              }
              const maxNum = paymentAtts.reduce((mx, a) => Math.max(mx, Number(a.attempt_number || 0)), 0);
              const reqNum = args.p_attempt_number !== undefined && args.p_attempt_number !== null ? Number(args.p_attempt_number) : null;
              const nextNum = reqNum && reqNum >= 1 && !paymentAtts.some((a) => Number(a.attempt_number) === reqNum) ? reqNum : maxNum + 1;
              if (paymentAtts.some((a) => Number(a.attempt_number) === nextNum)) {
                throw new Error('23505: duplicate key value violates unique constraint "uq_pg_attempts_payment_number"');
              }
              self.attempts.set(attemptId, {
                payment_id: found.id,
                fee_id: found.fee_id,
                external_order_id: healedOrderId,
                external_attempt_id: attemptId,
                attempt_number: nextNum,
                status: attStatus,
                utr: attUtr || null,
              });
              return nextNum;
            };

            if (attemptId && found.gateway_attempt_id && attemptId !== found.gateway_attempt_id && !isUnattachedNewAttempt && ['FAILED', 'EXPIRED', 'CANCELLED'].includes(gwStatus)) {
              insertOrUpdateAttempt(gwStatus);
              if (delKey) self.gatewayEvents.set(delKey, { processing_status: 'older_attempt_recorded' });
              if (evtKey) self.gatewayEvents.set(evtKey, { processing_status: 'older_attempt_recorded' });
              self.auditLogs.push({ action: 'OLDER_ATTEMPT_TERMINAL_RECORDED', payment_id: found.id, external_attempt_id: attemptId });
              return {
                data: {
                  success: true,
                  already_processed: false,
                  older_attempt_recorded: true,
                  payment_id: found.id,
                  fee_id: found.fee_id,
                  status: found.status,
                  gateway_status: found.gateway_status,
                  reservation_held: found.gateway_reservation_held,
                  is_uncertain: found.gateway_is_uncertain,
                  fee_status: fee.status,
                },
                error: null,
              };
            }

            const currentHeld =
              ['PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'REFUND_PENDING'].includes(found.gateway_status || '') ||
              found.gateway_reservation_held ||
              found.gateway_is_uncertain;
            const unsafeFailed =
              gwStatus === 'FAILED' &&
              (['OBSERVED_SUCCESS', 'MANUAL_REVIEW', 'REFUND_PENDING'].includes(found.gateway_status || '') ||
                Boolean(args.p_reservation_held) ||
                hasOtherUncertainAtt ||
                Boolean(found.gateway_utr) ||
                !attemptId ||
                (Boolean(found.gateway_attempt_id) && attemptId !== found.gateway_attempt_id));
            if (currentHeld && (['EXPIRED', 'INITIATED', 'PENDING', 'CANCELLED'].includes(gwStatus) || unsafeFailed)) {
              if (delKey) self.gatewayEvents.set(delKey, { processing_status: 'ignored_hold_regression' });
              if (evtKey) self.gatewayEvents.set(evtKey, { processing_status: 'ignored_hold_regression' });
              self.auditLogs.push({ action: 'IGNORED_HOLD_REGRESSION', payment_id: found.id, previous_status: found.gateway_status, next_status: gwStatus });
              return {
                data: {
                  success: true,
                  already_processed: false,
                  ignored_regression: true,
                  payment_id: found.id,
                  fee_id: found.fee_id,
                  status: found.status,
                  gateway_status: found.gateway_status,
                  reservation_held: true,
                  is_uncertain: true,
                  fee_status: fee.status,
                },
                error: null,
              };
            }

            if (delayedOld && ['OBSERVED_SUCCESS', 'PROCESSING', 'PENDING_VERIFICATION'].includes(gwStatus)) {
              gwStatus = 'MANUAL_REVIEW';
            }
            if (gwStatus === 'EXPIRED' && (Boolean(args.p_reservation_held) || hasOtherUncertainAtt || Boolean(found.gateway_utr))) {
              gwStatus = 'MANUAL_REVIEW';
            }

            const mapped = mapYoupiStatusToStaykoshState(
              gwStatus as (typeof YOUPI_PAYMENT_STATUSES)[number],
              String(args.p_settlement_state || 'NOT_RECONCILED')
            );
            let nextLocalStatus: string = mapped.localStatus;
            let nextLocalPaymentStatus: string = mapped.localPaymentStatus;
            let nextHeld = gwStatus === 'INITIATED' || gwStatus === 'PENDING' ? Boolean(args.p_reservation_held) : mapped.reservationHeld;
            let nextUncertain = gwStatus === 'INITIATED' || gwStatus === 'PENDING' ? Boolean(args.p_reservation_held) : mapped.isUncertain;
            let lateOrderConflict = false;

            const hasOtherConflict = [...self.payments.values()].some((p) => {
              if (p.id === found.id) return false;
              if ((p.student_fees_id || p.fee_id) !== found.fee_id) return false;
              const pPendingVerif = p.status === 'pending_verification' || p.payment_status === 'pending_verification';
              const pProspectiveActive =
                p.created_at >= '2026-12-01T00:00:00Z' &&
                (['pending', 'pending_verification', 'manual_pending'].includes(p.status) ||
                  ['pending', 'pending_verification', 'manual_pending'].includes(p.payment_status));
              return (
                (nextLocalStatus === 'pending_verification' && pPendingVerif) ||
                (['pending', 'pending_verification', 'manual_pending'].includes(nextLocalStatus) &&
                  (pPendingVerif || (found.created_at >= '2026-12-01T00:00:00Z' && pProspectiveActive)))
              );
            });

            if (hasOtherConflict) {
              if (['PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW'].includes(gwStatus)) {
                lateOrderConflict = true;
                gwStatus = 'MANUAL_REVIEW';
                nextLocalStatus = 'superseded';
                nextLocalPaymentStatus = 'superseded';
                nextHeld = true;
                nextUncertain = true;
              } else {
                self.auditLogs.push({ action: 'IGNORED_ACTIVE_ORDER_CONFLICT', payment_id: found.id });
                return {
                  data: {
                    success: true,
                    already_processed: false,
                    ignored_regression: true,
                    late_order_conflict: true,
                    payment_id: found.id,
                    fee_id: found.fee_id,
                    status: found.status,
                    gateway_status: found.gateway_status,
                    reservation_held: found.gateway_reservation_held,
                    is_uncertain: found.gateway_is_uncertain,
                    fee_status: fee.status,
                  },
                  error: null,
                };
              }
            }

            const resolvedNum = insertOrUpdateAttempt(gwStatus, args.p_utr);
            const candidate: MockPaymentRow = {
              ...found,
              status: nextLocalStatus,
              payment_status: nextLocalPaymentStatus,
              gateway_order_id: healedOrderId,
              gateway_attempt_id: attemptId && (!found.gateway_attempt_id || isUnattachedNewAttempt) ? attemptId : found.gateway_attempt_id,
              gateway_attempt_number: attemptId && resolvedNum && (!found.gateway_attempt_id || isUnattachedNewAttempt) ? resolvedNum : found.gateway_attempt_number,
              gateway_status: gwStatus,
              gateway_settlement_state:
                gwStatus === 'REFUND_PENDING' ? 'REFUND_PENDING' : gwStatus === 'REFUNDED' ? 'REFUNDED' : mapped.settlementState,
              gateway_reservation_held: nextHeld,
              gateway_is_uncertain: nextUncertain,
              gateway_utr: args.p_utr ? String(args.p_utr) : found.gateway_utr,
            };
            self.enforcePaymentIndexes(candidate, found.id);
            Object.assign(found, candidate);

            if (gwStatus === 'REFUNDED' && fee.status !== 'cancelled') {
              let otherCollected = 0n;
              let otherManualPending = false;
              for (const p of self.payments.values()) {
                if ((p.student_fees_id || p.fee_id) === fee.id && p.id !== found.id) {
                  if (['completed', 'verified'].includes(p.status) && (!p.payment_status || ['completed', 'verified', 'partial', 'overpaid'].includes(p.payment_status))) {
                    otherCollected += BigInt(p.amount_paise);
                  }
                  if (p.payment_mode === 'manual' && ['pending', 'pending_verification', 'manual_pending'].includes(p.status)) {
                    otherManualPending = true;
                  }
                }
              }
              const feeTotalPaise = rupeesToPaiseBigInt(fee.amount_due > 0 ? fee.amount_due : fee.amount);
              if (otherCollected >= feeTotalPaise && feeTotalPaise > 0n) fee.status = 'paid';
              else if (otherManualPending) fee.status = 'pending_verification';
              else if (otherCollected > 0n) fee.status = 'partially_paid';
              else fee.status = 'pending';
              if (fee.status !== 'paid') fee.paid_date = null;
            }

            if (delKey) self.gatewayEvents.set(delKey, { delivery_id: args.p_delivery_id, gateway_status: gwStatus });
            if (evtKey) self.gatewayEvents.set(evtKey, { provider_event_id: args.p_provider_event_id, gateway_status: gwStatus });
            self.auditLogs.push({
              action: lateOrderConflict ? 'LATE_ORDER_CONFLICT_MANUAL_REVIEW' : delayedOld ? 'DELAYED_OLD_ATTEMPT_ESCALATED_MANUAL_REVIEW' : `PROGRESS_STATE_${gwStatus}`,
              payment_id: found.id,
              delayedOld,
              lateOrderConflict,
            });

            return {
              data: {
                success: true,
                already_processed: false,
                delayed_old_attempt_detected: delayedOld,
                late_order_conflict: lateOrderConflict,
                payment_id: found.id,
                fee_id: found.fee_id,
                fee_status: fee.status,
                status: found.status,
                gateway_status: found.gateway_status,
                reservation_held: found.gateway_reservation_held,
                is_uncertain: found.gateway_is_uncertain,
              },
              error: null,
            };
          });
        }

        if (fn === 'settle_youpi_gateway_payment') {
          const found = self.findPaymentByOrderKey(String(args.p_order_id));
          if (!found) return { data: null, error: { message: 'Order not found' } };
          return self.withFeeLock(found.fee_id, async () => {
            if (found.payment_mode !== 'gateway' || found.gateway_provider !== 'youpi') {
              return { data: null, error: { message: 'Only YouPI gateway payments can be settled by settle_youpi_gateway_payment' } };
            }
            const extOrderId = args.p_external_order_id ? String(args.p_external_order_id).trim() : null;
            if (
              extOrderId &&
              found.gateway_order_id &&
              found.gateway_order_id !== found.reference_number &&
              found.gateway_order_id !== found.id &&
              extOrderId !== found.gateway_order_id
            ) {
              return { data: null, error: { message: 'External order identity mismatch' } };
            }
            const healedOrderId =
              extOrderId && (!found.gateway_order_id || found.gateway_order_id === found.reference_number || found.gateway_order_id === found.id)
                ? extOrderId
                : found.gateway_order_id || extOrderId || found.reference_number || found.id;

            const fee = self.fees.get(found.fee_id)!;
            const delKey = args.p_delivery_id ? `youpi:del:${args.p_delivery_id}` : null;
            const evtKey = args.p_provider_event_id ? `youpi:evt:${args.p_provider_event_id}` : null;
            if ((delKey && self.gatewayEvents.has(delKey)) || (evtKey && self.gatewayEvents.has(evtKey))) {
              return {
                data: {
                  success: true,
                  already_processed: true,
                  idempotent_event: true,
                  post_refund_blocked: ['REFUND_PENDING', 'REFUNDED'].includes(found.gateway_status || '') || ['refund_pending', 'refunded'].includes(found.status),
                  payment_id: found.id,
                  fee_id: found.fee_id,
                  hostel_id: found.hostel_id,
                  student_id: found.student_id,
                  status: found.status,
                  payment_status: found.payment_status,
                  gateway_status: found.gateway_status,
                  fee_status: fee.status,
                },
                error: null,
              };
            }

            if (
              ['REFUND_PENDING', 'REFUNDED'].includes(found.gateway_status || '') ||
              ['REFUND_PENDING', 'REFUNDED'].includes(found.gateway_settlement_state || '') ||
              ['refund_pending', 'refunded'].includes(found.status) ||
              ['refund_pending', 'refunded'].includes(found.payment_status)
            ) {
              if (delKey) self.gatewayEvents.set(delKey, { processing_status: 'ignored_post_refund' });
              if (evtKey) self.gatewayEvents.set(evtKey, { processing_status: 'ignored_post_refund' });
              self.auditLogs.push({ action: 'IGNORED_POST_REFUND_SETTLEMENT', payment_id: found.id, utr: args.p_utr });
              return {
                data: {
                  success: true,
                  already_processed: true,
                  ignored_regression: true,
                  post_refund_blocked: true,
                  payment_id: found.id,
                  fee_id: found.fee_id,
                  hostel_id: fee.hostel_id,
                  student_id: fee.student_id,
                  month_year: fee.month_year,
                  status: found.status,
                  payment_status: found.payment_status,
                  gateway_status: found.gateway_status,
                  fee_status: fee.status,
                },
                error: null,
              };
            }

            if (
              (['completed', 'verified'].includes(found.status) && ['completed', 'verified', 'partial', 'overpaid'].includes(found.payment_status)) ||
              found.gateway_status === 'RECONCILED'
            ) {
              const delayedAttempt = Boolean(
                args.p_attempt_id && found.gateway_attempt_id && String(args.p_attempt_id) !== found.gateway_attempt_id
              );
              if (delKey) self.gatewayEvents.set(delKey, { already_processed: true });
              if (evtKey) self.gatewayEvents.set(evtKey, { already_processed: true });
              self.auditLogs.push({ action: delayedAttempt ? 'DUPLICATE_OR_DELAYED_ATTEMPT_IGNORED' : 'IDEMPOTENT_SETTLEMENT_REPLAY', payment_id: found.id });
              return {
                data: {
                  success: true,
                  already_processed: true,
                  delayed_old_attempt_detected: delayedAttempt,
                  payment_id: found.id,
                  fee_id: found.fee_id,
                  status: found.status,
                  payment_status: found.payment_status,
                  gateway_status: found.gateway_status,
                  fee_status: fee.status,
                },
                error: null,
              };
            }

            let otherCollectedPaise = 0n;
            for (const p of self.payments.values()) {
              if ((p.student_fees_id === fee.id || p.fee_id === fee.id) && p.id !== found.id) {
                if (['completed', 'verified'].includes(p.status) && (!p.payment_status || ['completed', 'verified', 'partial', 'overpaid'].includes(p.payment_status))) {
                  otherCollectedPaise += BigInt(p.amount_paise);
                }
              }
            }
            const reconciledPaise = BigInt(String(args.p_amount_paise));
            const feeTotalPaise = rupeesToPaiseBigInt(fee.amount_due > 0 ? fee.amount_due : fee.amount);
            const totalAfter = otherCollectedPaise + reconciledPaise;

            const overpay = totalAfter > feeTotalPaise;
            const newPayStatus = overpay ? 'overpaid' : totalAfter < feeTotalPaise ? 'partial' : 'completed';
            const newFeeStatus = totalAfter < feeTotalPaise ? 'partially_paid' : 'paid';

            const attemptId = args.p_attempt_id ? String(args.p_attempt_id).trim() : null;
            let resolvedNum: number | null = null;
            if (attemptId) {
              const prevAtt = self.attempts.get(attemptId);
              if (prevAtt) {
                prevAtt.external_order_id = healedOrderId;
                prevAtt.status = 'RECONCILED';
                prevAtt.utr = args.p_utr;
                resolvedNum = Number(prevAtt.attempt_number);
              } else {
                const paymentAtts = [...self.attempts.values()].filter((a) => a.payment_id === found.id);
                const maxNum = paymentAtts.reduce((mx, a) => Math.max(mx, Number(a.attempt_number || 0)), 0);
                const reqNum = args.p_attempt_number !== undefined && args.p_attempt_number !== null ? Number(args.p_attempt_number) : null;
                resolvedNum = reqNum && reqNum >= 1 && !paymentAtts.some((a) => Number(a.attempt_number) === reqNum) ? reqNum : maxNum + 1;
                if (paymentAtts.some((a) => Number(a.attempt_number) === resolvedNum)) {
                  return { data: null, error: { message: '23505: duplicate key value violates unique constraint "uq_pg_attempts_payment_number"' } };
                }
                self.attempts.set(attemptId, {
                  payment_id: found.id,
                  fee_id: found.fee_id,
                  external_order_id: healedOrderId,
                  external_attempt_id: attemptId,
                  attempt_number: resolvedNum,
                  status: 'RECONCILED',
                  utr: args.p_utr,
                });
              }
            }

            found.status = 'completed';
            found.payment_status = newPayStatus;
            found.gateway_order_id = healedOrderId;
            if (attemptId) found.gateway_attempt_id = attemptId;
            if (resolvedNum) found.gateway_attempt_number = resolvedNum;
            found.gateway_status = 'RECONCILED';
            found.gateway_settlement_state = 'RECONCILED';
            found.gateway_reservation_held = false;
            found.gateway_is_uncertain = false;
            found.gateway_payment_id = String(args.p_utr);
            found.gateway_utr = String(args.p_utr);
            found.paid_date = new Date().toISOString();

            fee.status = newFeeStatus;
            fee.paid_date = new Date().toISOString().slice(0, 10);
            fee.payment_method = 'youpi';

            if (delKey) self.gatewayEvents.set(delKey, { processed: true });
            if (evtKey) self.gatewayEvents.set(evtKey, { processed: true });
            self.auditLogs.push({ action: 'AUTHORITATIVE_RECONCILED_SETTLEMENT', payment_id: found.id, utr: args.p_utr, overpay });

            return {
              data: {
                success: true,
                already_processed: false,
                overpayment_detected: overpay,
                payment_id: found.id,
                fee_id: fee.id,
                hostel_id: fee.hostel_id,
                student_id: fee.student_id,
                month_year: fee.month_year,
                payment_status: newPayStatus,
                fee_status: newFeeStatus,
                utr: args.p_utr,
              },
              error: null,
            };
          });
        }

        return { data: null, error: { message: `Unknown RPC ${fn}` } };
      },
    } as unknown as SupabaseClient;
  }
}

function buildSignedYoupiWebhook(
  secret: string,
  overrides: Record<string, unknown> = {},
  options: { ts?: number; deliveryHeaderOverride?: string; merchantHeaderOverride?: string; sigOverride?: string } = {}
) {
  const ts = options.ts ?? Math.floor(Date.now() / 1000);
  const status = String(overrides.status || 'RECONCILED');
  const payload = {
    eventId: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    deliveryId: `order-status:${overrides.paymentOrderId || 'ord_1'}:v2:${status}`,
    event: `PAYMENT.${status}`,
    eventVersion: '2.0',
    merchantId: MERCH_A_ID,
    paymentOrderId: 'ord_1',
    attemptId: 'att_1',
    merchantOrderId: 'SK_ORDER_1',
    amount: '5000.00',
    amountPaise: '500000',
    currency: 'INR',
    status,
    settlementState: status === 'RECONCILED' ? 'RECONCILED' : 'NOT_RECONCILED',
    reservationHeld: ['PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'REFUND_PENDING'].includes(status),
    utr: status === 'RECONCILED' ? '412345678901' : null,
    settledAt: status === 'RECONCILED' ? new Date().toISOString() : null,
    emittedAt: new Date().toISOString(),
    ...overrides,
  };
  const rawBody = JSON.stringify(payload);
  const hmac = createHmac('sha256', secret).update(`${ts}.${rawBody}`, 'utf8').digest('hex');

  return {
    payload,
    rawBody,
    headers: {
      'content-type': 'application/json',
      'x-youpi-merchant-id': options.merchantHeaderOverride ?? String(payload.merchantId),
      'x-youpi-timestamp': String(ts),
      'x-youpi-delivery': options.deliveryHeaderOverride ?? String(payload.deliveryId),
      'x-youpi-signature': options.sigOverride ?? `t=${ts},v2=${hmac}`,
    },
  };
}

function makeSuccessYoupiFetch(behavior?: {
  createOrderId?: string;
  attemptId?: string;
  statusOnGet?: string;
  utrOnGet?: string;
  failMode?: 'timeout' | 'http502' | 'reject400';
}) {
  let seq = 1;
  return vi.fn(async (url: string | URL, init?: RequestInit) => {
    const urlStr = String(url);
    if (behavior?.failMode === 'timeout') {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    }
    if (behavior?.failMode === 'http502') {
      return new Response(JSON.stringify({ error: 'Upstream unavailable' }), { status: 502 });
    }
    if (behavior?.failMode === 'reject400') {
      return new Response(JSON.stringify({ error: 'Invalid receivingAccountId', code: 'NO_RECEIVING_ACCOUNT' }), { status: 400 });
    }

    const reqBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const ordId = behavior?.createOrderId || 'ord_youpi_001';
    const attId = behavior?.attemptId || 'att_youpi_001';

    if (urlStr.endsWith('/api/v2/payments/orders')) {
      return new Response(
        JSON.stringify({
          paymentOrderId: ordId,
          merchantId: MERCH_A_ID,
          merchantOrderId: reqBody.merchantOrderId,
          status: 'PENDING',
          settlementState: 'NOT_RECONCILED',
          reservationHeld: false,
          isUncertain: false,
          awaitingReconciliation: false,
          canRetry: true,
          canCancel: true,
          amount: reqBody.amount,
          amountPaise: reqBody.amountPaise,
          currency: 'INR',
          clientChannel: reqBody.clientChannel || 'WEB',
          attemptId: attId,
          upiUri: `upi://pay?pa=hostel@icici&pn=Hostel%20Alpha&am=${reqBody.amount}&cu=INR&tr=YP_REF_${seq}`,
          payeeName: 'Hostel Alpha',
          checkoutUrl: `https://checkout.youpi.example/checkout/${ordId}`,
          activeAttempt: {
            attemptId: attId,
            attemptNumber: 1,
            status: 'PENDING',
            upiTrRef: `YP_REF_${seq}`,
            payeeVpa: 'hostel@icici',
            upiUri: `upi://pay?pa=hostel@icici&am=${reqBody.amount}&tr=YP_REF_${seq}`,
            utr: null,
            failureReason: null,
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            createdAt: new Date().toISOString(),
          },
          attemptsCount: 1,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          statusToken: 'sttok_internal_should_never_leak',
        }),
        { status: 201 }
      );
    }

    if (urlStr.includes('/customer-submitted')) {
      return new Response(
        JSON.stringify({
          paymentOrderId: ordId,
          merchantId: MERCH_A_ID,
          merchantOrderId: 'SK_ORDER',
          status: 'PROCESSING',
          settlementState: 'NOT_RECONCILED',
          reservationHeld: true,
          isUncertain: true,
          awaitingReconciliation: true,
          canRetry: false,
          canCancel: false,
          amount: '5000.00',
          amountPaise: '500000',
          currency: 'INR',
          clientChannel: 'WEB',
          attemptId: attId,
          activeAttempt: {
            attemptId: attId,
            attemptNumber: 1,
            status: 'PROCESSING',
            upiTrRef: 'YP_REF_1',
            utr: reqBody.utr || null,
          },
          attemptsCount: 1,
        }),
        { status: 200 }
      );
    }

    if (urlStr.includes('/retry')) {
      return new Response(
        JSON.stringify({
          paymentOrderId: ordId,
          merchantId: MERCH_A_ID,
          merchantOrderId: 'SK_ORDER',
          status: 'PENDING',
          settlementState: 'NOT_RECONCILED',
          reservationHeld: false,
          isUncertain: false,
          awaitingReconciliation: false,
          canRetry: true,
          canCancel: true,
          amount: '5000.00',
          amountPaise: '500000',
          currency: 'INR',
          clientChannel: reqBody.clientChannel || 'WEB',
          attemptId: 'att_retry_002',
          upiUri: 'upi://pay?pa=hostel@icici&am=5000.00&tr=YP_REF_RETRY2',
          activeAttempt: {
            attemptId: 'att_retry_002',
            attemptNumber: 2,
            status: 'PENDING',
            upiTrRef: 'YP_REF_RETRY2',
            payeeVpa: 'hostel@icici',
            upiUri: 'upi://pay?pa=hostel@icici&am=5000.00&tr=YP_REF_RETRY2',
            utr: null,
          },
          attemptsCount: 2,
        }),
        { status: 201 }
      );
    }

    if (urlStr.includes('/cancel')) {
      return new Response(
        JSON.stringify({
          paymentOrderId: ordId,
          merchantId: MERCH_A_ID,
          merchantOrderId: 'SK_ORDER',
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
          attemptId: attId,
          attemptsCount: 1,
        }),
        { status: 200 }
      );
    }

    // Status GET endpoints
    const status = behavior?.statusOnGet || 'PENDING';
    const isReconciled = status === 'RECONCILED';
    return new Response(
      JSON.stringify({
        paymentOrderId: ordId,
        merchantId: MERCH_A_ID,
        merchantOrderId: 'SK_ORDER',
        status,
        settlementState: isReconciled ? 'RECONCILED' : 'NOT_RECONCILED',
        reservationHeld: ['PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW'].includes(status),
        isUncertain: ['PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW'].includes(status),
        awaitingReconciliation: ['PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW'].includes(status),
        canRetry: status === 'FAILED' || status === 'CANCELLED' || status === 'PENDING',
        canCancel: status === 'PENDING',
        amount: '5000.00',
        amountPaise: '500000',
        currency: 'INR',
        clientChannel: 'WEB',
        attemptId: attId,
        activeAttempt: {
          attemptId: attId,
          attemptNumber: 1,
          status,
          upiTrRef: 'YP_REF_1',
          payeeVpa: 'hostel@icici',
          upiUri: status === 'PENDING' ? 'upi://pay?pa=hostel@icici&am=5000.00&tr=YP_REF_1' : null,
          utr: behavior?.utrOnGet ?? (isReconciled ? '412345678999' : null),
        },
        attemptsCount: 1,
      }),
      { status: 200 }
    );
  });
}

describe('Stage 3.1 — StayKosh Backend YouPI-PG V2 Integration [MOCKED / STATIC SQL / STATEFUL LOCK SIM]', () => {
  let db: StatefulStaykoshDbSimulator;

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = TEST_ENC_KEY;
    delete process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.PAYMENT_GATEWAY_ENABLED;
    delete process.env.PAYMENT_GATEWAY_PROVIDER;
    delete process.env.YOUPI_PG_BASE_URL;
    db = new StatefulStaykoshDbSimulator();
    db.seedMerchantAndHostel({
      ownerId: OWNER_A,
      hostelId: HOSTEL_A,
      externalMerchantId: MERCH_A_ID,
      externalRaId: RA_A_ID,
      apiKey: API_KEY_A,
      webhookSecret: WH_SECRET_A,
      previousWebhookSecret: WH_SECRET_A_PREV,
    });
    db.seedMerchantAndHostel({
      ownerId: OWNER_B,
      hostelId: HOSTEL_B,
      externalMerchantId: MERCH_B_ID,
      externalRaId: RA_B_ID,
      apiKey: API_KEY_B,
      webhookSecret: WH_SECRET_B,
    });
  });

  // =========================================================================
  // 1. CREDENTIAL CRYPTOGRAPHY, HOSTEL MAPPING & SAFE DEFAULTS
  // =========================================================================
  describe('1. Multi-Hostel Merchant Mapping & Credential Security', () => {
    it('encrypts secrets with AES-256-GCM, supports key rotation, and fails closed on missing/tampered keys', () => {
      const cipher = encryptMerchantSecret(API_KEY_A);
      expect(cipher).toMatch(/^enc:v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
      expect(cipher).not.toContain(API_KEY_A);
      expect(decryptMerchantSecret(cipher)).toBe(API_KEY_A);

      // Rotation: switch primary key and move old key to PREVIOUS
      process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = TEST_PREV_ENC_KEY;
      process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY_PREVIOUS = TEST_ENC_KEY;
      expect(decryptMerchantSecret(cipher)).toBe(API_KEY_A);

      // Tampering auth tag fails closed
      const parts = cipher.split(':');
      parts[2] = 'f'.repeat(32);
      expect(() => decryptMerchantSecret(parts.join(':'))).toThrow(MerchantCredentialCryptoError);

      // Missing master key fails closed
      delete process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY;
      expect(() => encryptMerchantSecret(API_KEY_A)).toThrow(MerchantCredentialCryptoError);
    });

    it('rejects cross-owner hostel mapping reads/writes and never leaks API keys or webhook secrets in responses', async () => {
      const client = db.asSupabaseClient();

      const ownerBForbiddenRead = await handleOwnerYoupiMappingGet(
        new NextRequest(`http://localhost:3000/api/owner/payments/youpi-mapping?hostelId=${HOSTEL_A}`),
        { getAuthUser: async () => ({ id: OWNER_B }), getServiceClient: () => client }
      );
      expect(ownerBForbiddenRead.status).toBe(403);

      const ownerARead = await handleOwnerYoupiMappingGet(
        new NextRequest(`http://localhost:3000/api/owner/payments/youpi-mapping?hostelId=${HOSTEL_A}`),
        { getAuthUser: async () => ({ id: OWNER_A }), getServiceClient: () => client }
      );
      expect(ownerARead.status).toBe(200);
      const rawJson = await ownerARead.text();
      expect(rawJson).not.toContain(API_KEY_A);
      expect(rawJson).not.toContain(WH_SECRET_A);
      expect(rawJson).not.toContain('enc:v1:');

      // Owner B attempting to hijack Owner A merchant ID fails 409
      const crossOwnerMerchRes = await handleOwnerYoupiMappingUpsert(
        new NextRequest('http://localhost:3000/api/owner/payments/youpi-mapping', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            hostelId: HOSTEL_B,
            externalMerchantId: MERCH_A_ID,
            externalReceivingAccountId: 'ra_evil',
            apiKey: API_KEY_B,
            webhookSecret: WH_SECRET_B,
          }),
        }),
        { getAuthUser: async () => ({ id: OWNER_B }), getServiceClient: () => client }
      );
      expect(crossOwnerMerchRes.status).toBe(409);

      // Confusing API key as webhook secret is rejected
      const confusedRes = await handleOwnerYoupiMappingUpsert(
        new NextRequest('http://localhost:3000/api/owner/payments/youpi-mapping', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            hostelId: HOSTEL_A,
            externalMerchantId: MERCH_A_ID,
            externalReceivingAccountId: RA_A_ID,
            apiKey: API_KEY_A,
            webhookSecret: API_KEY_A,
          }),
        }),
        { getAuthUser: async () => ({ id: OWNER_A }), getServiceClient: () => client }
      );
      expect(confusedRes.status).toBe(400);
    });

    it('keeps PAYMENT_GATEWAY_ENABLED disabled by default across legacy and YouPI routes', async () => {
      const { POST: legacyWebhook } = await import('@/app/api/payments/webhook/route');
      const { POST: youpiCreate } = await import('@/app/api/payments/youpi/create-order/route');
      const res1 = await youpiCreate(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_1 }),
        })
      );
      expect(res1.status).toBe(503);

      const res2 = await legacyWebhook(
        new NextRequest('http://localhost:3000/api/payments/webhook', {
          method: 'POST',
          body: JSON.stringify({}),
        })
      );
      expect(res2.status).toBe(503);
    });
  });

  // =========================================================================
  // 2. ORDER CREATION REQUIREMENTS
  // =========================================================================
  describe('2. Order Creation Validation, Tenant Isolation & Fail-Closed Guarantees', () => {
    it('creates order with server-computed remaining rent paise, ignores client-supplied amount, excludes electricity, and leaks no secrets', async () => {
      const fetchMock = makeSuccessYoupiFetch();
      const client = db.asSupabaseClient();

      // Add a prior manual partial payment of ₹1,500 so remaining rent = ₹3,500 (350000 paise)
      db.payments.set('00000000-0000-4000-8000-000000000099', {
        id: '00000000-0000-4000-8000-000000000099',
        student_fees_id: FEE_1,
        fee_id: FEE_1,
        student_id: STU_1,
        allocation_id: ALLOC_1,
        hostel_id: HOSTEL_A,
        amount: 1500,
        amount_paid: 1500,
        amount_paise: '150000',
        payment_method: 'cash',
        payment_type: 'rent',
        payment_mode: 'manual',
        gateway_provider: null,
        external_merchant_id: null,
        external_receiving_account_id: null,
        gateway_merchant_mapping_id: null,
        gateway_hostel_account_id: null,
        gateway_order_id: null,
        reference_number: 'MANUAL_1',
        idempotency_key: null,
        client_channel: null,
        status: 'verified',
        payment_status: 'partial',
        gateway_payment_id: null,
        gateway_attempt_id: null,
        gateway_attempt_number: null,
        gateway_upi_tr_ref: null,
        gateway_utr: null,
        gateway_status: null,
        gateway_settlement_state: null,
        gateway_reservation_held: false,
        gateway_is_uncertain: false,
        gateway_expires_at: null,
        paid_date: new Date().toISOString(),
        notes: 'Partial cash payment',
        created_at: new Date().toISOString(),
      });

      const req = new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem_create_1',
          'X-Client-Channel': 'MOBILE',
        },
        body: JSON.stringify({
          fee_id: FEE_1,
          amount: 1, // tampered client amount MUST be ignored
          amountPaise: 100, // tampered client paise MUST be ignored
          merchantId: MERCH_B_ID, // spoofed merchant MUST be ignored
          hostelId: HOSTEL_B, // spoofed hostel MUST be ignored
          studentId: STU_2, // spoofed student MUST be ignored
        }),
      });

      const res = await handleYoupiCreateOrder(req, {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1, email: 'student1@example.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
        buildAdapter: (r) =>
          new YoupiPaymentGatewayAdapter({
            baseUrl: 'https://youpi.example',
            merchantId: r.externalMerchantId,
            apiKey: r.apiKey,
            webhookSecret: r.webhookSecret,
            fetchImpl: fetchMock as unknown as typeof fetch,
          }),
      });

      expect(res.status).toBe(201);
      const bodyText = await res.text();
      expect(bodyText).not.toContain(API_KEY_A);
      expect(bodyText).not.toContain(WH_SECRET_A);
      expect(bodyText).not.toContain('sttok_');
      const data = JSON.parse(bodyText);
      expect(data.amountPaise).toBe('350000');
      expect(data.amount).toBe('3500.00');
      expect(data.clientChannel).toBe('MOBILE');
      expect(data.paymentOrderId).toBe('ord_youpi_001');
      expect(data.upiUri).toContain('upi://pay?');

      // Assert YouPI HTTP call received Hostel Alpha's credentials & RA_A_ID, NOT Hostel Beta
      const [calledUrl, calledInit] = fetchMock.mock.calls[0];
      expect(String(calledUrl)).toBe('https://youpi.example/api/v2/payments/orders');
      const headers = calledInit?.headers as Record<string, string>;
      expect(headers['X-Merchant-Key']).toBe(API_KEY_A);
      expect(headers['X-Merchant-Id']).toBe(MERCH_A_ID);
      expect(headers['Idempotency-Key']).toBe('idem_create_1');
      expect(headers['X-Client-Channel']).toBe('MOBILE');
      const sentBody = JSON.parse(String(calledInit?.body));
      expect(sentBody.receivingAccountId).toBe(RA_A_ID);
      expect(sentBody.amountPaise).toBe('350000');
    });

    it('denies cross-student fee access (403) and rejects electricity/deposit/zero/overpayment attempts', async () => {
      const client = db.asSupabaseClient();
      const baseDeps = {
        isGatewayEnabled: () => true,
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
      };

      // Cross-student blocked
      const crossStu = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_1 }),
        }),
        { ...baseDeps, getAuthUser: async () => ({ id: USER_STU_2 }) }
      );
      expect(crossStu.status).toBe(403);

      // Deposit rejected
      const depositRes = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_DEPOSIT }),
        }),
        { ...baseDeps, getAuthUser: async () => ({ id: USER_STU_1 }) }
      );
      expect(depositRes.status).toBe(400);

      // Unsupported electricity purpose rejected
      const elecPurpose = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_1, purpose: 'electricity' }),
        }),
        { ...baseDeps, getAuthUser: async () => ({ id: USER_STU_1 }) }
      );
      expect(elecPurpose.status).toBe(400);

      // Zero amount rejected
      const zeroRes = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_ZERO }),
        }),
        { ...baseDeps, getAuthUser: async () => ({ id: USER_STU_1 }) }
      );
      expect(zeroRes.status).toBe(400);

      // Overpayment / already-settled fee rejected (API + direct RPC guard)
      db.fees.get(FEE_1)!.status = 'paid';
      const paidRes = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_1 }),
        }),
        { ...baseDeps, getAuthUser: async () => ({ id: USER_STU_1 }) }
      );
      expect(paidRes.status).toBe(400);

      // Direct SQL simulator overpayment guard check
      db.fees.get(FEE_1)!.status = 'pending';
      const acc = [...db.hostelAccounts.values()].find((a) => a.hostel_id === HOSTEL_A)!;
      const overpayRpc = await client.rpc('init_youpi_gateway_payment_order', {
        p_fee_id: FEE_1,
        p_tracking_order_id: 'SK_OVERPAY',
        p_idempotency_key: 'idem_overpay',
        p_amount_paise: '600000',
        p_client_channel: 'WEB',
        p_hostel_account_id: acc.id,
      });
      expect(overpayRpc.error?.message).toMatch(/Overpayment or mismatch rejected/i);
    });

    it('fails closed when hostel merchant mapping is missing, cross-owner tampered, or encryption key/credentials are missing', async () => {
      const HOSTEL_UNMAPPED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9';
      db.hostels.set(HOSTEL_UNMAPPED, { id: HOSTEL_UNMAPPED, owner_id: OWNER_A, name: 'Unmapped' });
      const FEE_UNMAPPED = '11111111-1111-4111-8111-111111111199';
      db.fees.set(FEE_UNMAPPED, {
        id: FEE_UNMAPPED,
        student_id: STU_1,
        allocation_id: ALLOC_1,
        hostel_id: HOSTEL_UNMAPPED,
        month_year: '2026-12',
        amount_due: 5000,
        amount: 5000,
        status: 'pending',
        due_date: '2026-12-10',
        paid_date: null,
        payment_method: null,
      });

      const client = db.asSupabaseClient();
      const missingMapRes = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_UNMAPPED }),
        }),
        {
          isGatewayEnabled: () => true,
          getAuthUser: async () => ({ id: USER_STU_1 }),
          getServiceClient: () => client,
          getBaseUrl: () => 'https://youpi.example',
        }
      );
      expect(missingMapRes.status).toBe(503);
      expect((await missingMapRes.json()).code).toBe('MERCHANT_MAPPING_NOT_CONFIGURED');

      // Cross-hostel owner mismatch in mapping fails closed 403
      const accA = [...db.hostelAccounts.values()].find((a) => a.hostel_id === HOSTEL_A)!;
      accA.owner_id = OWNER_B;
      const crossOwnerRes = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_1 }),
        }),
        {
          isGatewayEnabled: () => true,
          getAuthUser: async () => ({ id: USER_STU_1 }),
          getServiceClient: () => client,
          getBaseUrl: () => 'https://youpi.example',
        }
      );
      expect(crossOwnerRes.status).toBe(403);
      accA.owner_id = OWNER_A;

      // Missing encryption key fails closed 500
      delete process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY;
      const missingKeyRes = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_1 }),
        }),
        {
          isGatewayEnabled: () => true,
          getAuthUser: async () => ({ id: USER_STU_1 }),
          getServiceClient: () => client,
          getBaseUrl: () => 'https://youpi.example',
        }
      );
      expect(missingKeyRes.status).toBe(500);
    });

    it('replays duplicate Idempotency-Key create requests without creating a second payment order', async () => {
      const fetchMock = makeSuccessYoupiFetch();
      const client = db.asSupabaseClient();
      const deps: Parameters<typeof handleYoupiCreateOrder>[1] = {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
        buildAdapter: (r) =>
          new YoupiPaymentGatewayAdapter({
            baseUrl: 'https://youpi.example',
            merchantId: r.externalMerchantId,
            apiKey: r.apiKey,
            fetchImpl: fetchMock as unknown as typeof fetch,
          }),
      };

      const res1 = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          headers: { 'Idempotency-Key': 'same_idem_key_123' },
          body: JSON.stringify({ fee_id: FEE_1 }),
        }),
        deps
      );
      expect(res1.status).toBe(201);
      const res2 = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          headers: { 'Idempotency-Key': 'same_idem_key_123' },
          body: JSON.stringify({ fee_id: FEE_1 }),
        }),
        deps
      );
      expect(res2.status).toBe(200);
      const j2 = await res2.json();
      expect(j2.idempotentReplay).toBe(true);
      expect(db.payments.size).toBe(1);
    });
  });

  // =========================================================================
  // 3. STATE TRANSITIONS, RETRIES & UNCERTAIN RESERVATION SAFETY
  // =========================================================================
  describe('3. State Mapping, Reservation Hold, Retry & Recovery Semantics', () => {
    it('maps all 12 YouPI canonical states strictly and only permits RECONCILED to settle fees', () => {
      for (const status of YOUPI_PAYMENT_STATUSES) {
        const mapped = mapYoupiStatusToStaykoshState(
          status,
          status === 'RECONCILED' ? 'RECONCILED' : 'NOT_RECONCILED'
        );
        if (status === 'RECONCILED') {
          expect(mapped.canSettleFee).toBe(true);
        } else {
          expect(mapped.canSettleFee).toBe(false);
        }
      }
      expect(mapYoupiStatusToStaykoshState('OBSERVED_SUCCESS', 'NOT_RECONCILED').canSettleFee).toBe(false);
      expect(mapYoupiStatusToStaykoshState('RECONCILED', 'NOT_RECONCILED').canSettleFee).toBe(false);
      expect(mapYoupiStatusToStaykoshState('EXPIRED').localStatus).toBe('expired');
      expect(mapYoupiStatusToStaykoshState('EXPIRED').canRetry).toBe(false);
      expect(mapYoupiStatusToStaykoshState('CANCELLED').localStatus).toBe('cancelled');
      expect(mapYoupiStatusToStaykoshState('CANCELLED').canRetry).toBe(true);
      expect(mapYoupiStatusToStaykoshState('MANUAL_REVIEW').localStatus).toBe('manual_pending');
      expect(mapYoupiStatusToStaykoshState('MANUAL_REVIEW').reservationHeld).toBe(true);
    });

    it('retains reservation on network timeout / unknown outcome and browser customer-submitted timeout', async () => {
      const client = db.asSupabaseClient();
      const timeoutFetch = makeSuccessYoupiFetch({ failMode: 'timeout' });

      const res = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_1 }),
        }),
        {
          isGatewayEnabled: () => true,
          getAuthUser: async () => ({ id: USER_STU_1 }),
          getServiceClient: () => client,
          getBaseUrl: () => 'https://youpi.example',
          buildAdapter: (r) =>
            new YoupiPaymentGatewayAdapter({
              baseUrl: 'https://youpi.example',
              merchantId: r.externalMerchantId,
              apiKey: r.apiKey,
              fetchImpl: timeoutFetch as unknown as typeof fetch,
            }),
        }
      );

      expect(res.status).toBe(504);
      const paymentRow = [...db.payments.values()][0];
      expect(paymentRow.gateway_status).toBe('PENDING_VERIFICATION');
      expect(paymentRow.status).toBe('pending_verification');
      expect(paymentRow.gateway_reservation_held).toBe(true);
      expect(db.fees.get(FEE_1)!.status).toBe('pending');
    });

    it('blocks unsafe retry on uncertain/expired states, permits retry on FAILED, preserves attempt history, and escalates delayed old-attempt credit', async () => {
      const client = db.asSupabaseClient();
      const mockFetch = makeSuccessYoupiFetch({ createOrderId: 'ord_retry_flow', attemptId: 'att_1' });
      const deps: Parameters<typeof handleYoupiCreateOrder>[1] = {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
        buildAdapter: (r) =>
          new YoupiPaymentGatewayAdapter({
            baseUrl: 'https://youpi.example',
            merchantId: r.externalMerchantId,
            apiKey: r.apiKey,
            webhookSecret: r.webhookSecret,
            fetchImpl: mockFetch as unknown as typeof fetch,
          }),
      };

      const createRes = await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_1 }),
        }),
        deps
      );
      expect(createRes.status).toBe(201);

      // Move to PROCESSING via customer-submitted -> retry MUST be blocked 409
      const submitRes = await handleYoupiCustomerSubmitted(
        new NextRequest('http://localhost:3000/api/payments/youpi/orders/ord_retry_flow/customer-submitted', {
          method: 'POST',
          body: JSON.stringify({}),
        }),
        'ord_retry_flow',
        deps
      );
      expect(submitRes.status).toBe(200);

      const blockedRetry = await handleYoupiRetryOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/orders/ord_retry_flow/retry', {
          method: 'POST',
        }),
        'ord_retry_flow',
        deps
      );
      expect(blockedRetry.status).toBe(409);

      // Move to FAILED via webhook -> retry creates Attempt #2 cleanly and keeps Attempt #1
      const failWebhook = buildSignedYoupiWebhook(WH_SECRET_A, {
        paymentOrderId: 'ord_retry_flow',
        attemptId: 'att_1',
        merchantOrderId: [...db.payments.values()][0].reference_number,
        status: 'FAILED',
      });
      const failWhRes = await handleYoupiWebhook(
        new NextRequest('http://localhost:3000/api/payments/youpi/webhook', {
          method: 'POST',
          headers: failWebhook.headers,
          body: failWebhook.rawBody,
        }),
        deps
      );
      expect(failWhRes.status).toBe(200);

      const okRetry = await handleYoupiRetryOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/orders/ord_retry_flow/retry', {
          method: 'POST',
        }),
        'ord_retry_flow',
        deps
      );
      expect(okRetry.status).toBe(201);
      expect(db.attempts.size).toBe(2);
      expect(db.attempts.has('att_1')).toBe(true);
      expect(db.attempts.has('att_retry_002')).toBe(true);

      // Delayed OBSERVED_SUCCESS arrives for old att_1 while att_retry_002 is active -> escalates to MANUAL_REVIEW without settling
      const delayedOldWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        paymentOrderId: 'ord_retry_flow',
        attemptId: 'att_1',
        merchantOrderId: [...db.payments.values()][0].reference_number,
        status: 'OBSERVED_SUCCESS',
        utr: '412345670001',
      });
      const delayedRes = await handleYoupiWebhook(
        new NextRequest('http://localhost:3000/api/payments/youpi/webhook', {
          method: 'POST',
          headers: delayedOldWh.headers,
          body: delayedOldWh.rawBody,
        }),
        deps
      );
      const delayedJson = await delayedRes.json();
      expect(delayedJson.delayed_old_attempt_detected).toBe(true);
      expect(delayedJson.gateway_status).toBe('MANUAL_REVIEW');
      expect(delayedJson.settled).toBe(false);
      expect(db.fees.get(FEE_1)!.status).toBe('pending');
    });

    it('cancels open PENDING order explicitly and supports OBSERVED_SUCCESS status sync without settling', async () => {
      const client = db.asSupabaseClient();
      const statusFetch = makeSuccessYoupiFetch({
        createOrderId: 'ord_cancel_sync',
        statusOnGet: 'OBSERVED_SUCCESS',
        utrOnGet: '499999999999',
      });
      const deps: Parameters<typeof handleYoupiCreateOrder>[1] = {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
        buildAdapter: (r) =>
          new YoupiPaymentGatewayAdapter({
            baseUrl: 'https://youpi.example',
            merchantId: r.externalMerchantId,
            apiKey: r.apiKey,
            fetchImpl: statusFetch as unknown as typeof fetch,
          }),
      };

      await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_1 }),
        }),
        deps
      );

      const syncRes = await handleYoupiGetOrderStatus(
        new NextRequest('http://localhost:3000/api/payments/youpi/orders/ord_cancel_sync/status?sync=true'),
        'ord_cancel_sync',
        deps
      );
      expect(syncRes.status).toBe(200);
      const syncJson = await syncRes.json();
      expect(syncJson.gatewayStatus).toBe('OBSERVED_SUCCESS');
      expect(syncJson.settled).toBe(false);
      expect(syncJson.reservationHeld).toBe(true);
      expect(db.fees.get(FEE_1)!.status).toBe('pending');

      // Cancelling while uncertain hold is active is blocked 409
      const cancelBlocked = await handleYoupiCancelOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/orders/ord_cancel_sync/cancel', { method: 'POST' }),
        'ord_cancel_sync',
        deps
      );
      expect(cancelBlocked.status).toBe(409);
    });
  });

  // =========================================================================
  // 4. WEBHOOK VERIFICATION & SECURITY
  // =========================================================================
  describe('4. YouPI V2 Raw-Body Webhook Verification & Idempotency', () => {
    beforeEach(async () => {
      const client = db.asSupabaseClient();
      await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_1 }),
        }),
        {
          isGatewayEnabled: () => true,
          getAuthUser: async () => ({ id: USER_STU_1 }),
          getServiceClient: () => client,
          getBaseUrl: () => 'https://youpi.example',
          buildAdapter: (r) =>
            new YoupiPaymentGatewayAdapter({
              baseUrl: 'https://youpi.example',
              merchantId: r.externalMerchantId,
              apiKey: r.apiKey,
              fetchImpl: makeSuccessYoupiFetch({ createOrderId: 'ord_wh_1', attemptId: 'att_wh_1' }) as unknown as typeof fetch,
            }),
        }
      );
    });

    it('rejects invalid signatures, replayed timestamps, wrong merchant, wrong amount, wrong currency, and malformed payloads', async () => {
      const client = db.asSupabaseClient();
      const payRow = [...db.payments.values()][0];
      const deps = { isGatewayEnabled: () => true, getServiceClient: () => client };

      // 1. Invalid HMAC
      const badHmac = buildSignedYoupiWebhook('wrong_secret_12345678901234', {
        paymentOrderId: 'ord_wh_1',
        merchantOrderId: payRow.reference_number,
      });
      expect(
        (await handleYoupiWebhook(new NextRequest('http://localhost/wh', { method: 'POST', headers: badHmac.headers, body: badHmac.rawBody }), deps)).status
      ).toBe(401);

      // 2. Stale / replayed timestamp (> 300s)
      const oldTs = Math.floor(Date.now() / 1000) - 600;
      const stale = buildSignedYoupiWebhook(WH_SECRET_A, {
        paymentOrderId: 'ord_wh_1',
        merchantOrderId: payRow.reference_number,
      }, { ts: oldTs });
      expect(
        (await handleYoupiWebhook(new NextRequest('http://localhost/wh', { method: 'POST', headers: stale.headers, body: stale.rawBody }), deps)).status
      ).toBe(401);

      // 3. Wrong merchant (signed by Merchant B trying to settle Hostel A order)
      const wrongMerch = buildSignedYoupiWebhook(WH_SECRET_B, {
        merchantId: MERCH_B_ID,
        paymentOrderId: 'ord_wh_1',
        merchantOrderId: payRow.reference_number,
      });
      expect(
        (await handleYoupiWebhook(new NextRequest('http://localhost/wh', { method: 'POST', headers: wrongMerch.headers, body: wrongMerch.rawBody }), deps)).status
      ).toBe(403);

      // 4. Wrong currency
      const wrongCur = buildSignedYoupiWebhook(WH_SECRET_A, {
        paymentOrderId: 'ord_wh_1',
        merchantOrderId: payRow.reference_number,
        currency: 'USD',
      });
      expect(
        (await handleYoupiWebhook(new NextRequest('http://localhost/wh', { method: 'POST', headers: wrongCur.headers, body: wrongCur.rawBody }), deps)).status
      ).toBe(400);

      // 5. Wrong amount -> 400 and escalates to MANUAL_REVIEW
      const wrongAmt = buildSignedYoupiWebhook(WH_SECRET_A, {
        paymentOrderId: 'ord_wh_1',
        merchantOrderId: payRow.reference_number,
        amount: '100.00',
        amountPaise: '10000',
      });
      expect(
        (await handleYoupiWebhook(new NextRequest('http://localhost/wh', { method: 'POST', headers: wrongAmt.headers, body: wrongAmt.rawBody }), deps)).status
      ).toBe(400);
      expect(payRow.gateway_status).toBe('MANUAL_REVIEW');
      expect(db.fees.get(FEE_1)!.status).toBe('pending');

      // 6. Wrong / unknown order ID
      const unknownOrd = buildSignedYoupiWebhook(WH_SECRET_A, {
        paymentOrderId: 'ord_does_not_exist',
        merchantOrderId: 'SK_UNKNOWN',
      });
      expect(
        (await handleYoupiWebhook(new NextRequest('http://localhost/wh', { method: 'POST', headers: unknownOrd.headers, body: unknownOrd.rawBody }), deps)).status
      ).toBe(404);

      // 7. Malformed JSON payload signed validly -> 400
      const tsNow = Math.floor(Date.now() / 1000);
      const rawMalformed = '{not-json';
      const malformedSig = createHmac('sha256', WH_SECRET_A).update(`${tsNow}.${rawMalformed}`).digest('hex');
      const malRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', {
          method: 'POST',
          headers: {
            'x-youpi-merchant-id': MERCH_A_ID,
            'x-youpi-timestamp': String(tsNow),
            'x-youpi-delivery': 'del_malformed',
            'x-youpi-signature': `t=${tsNow},v2=${malformedSig}`,
          },
          body: rawMalformed,
        }),
        deps
      );
      expect(malRes.status).toBe(400);
    });

    it('accepts OBSERVED_SUCCESS without settling fee, settles ONCE on RECONCILED (including rotated previous secret), and ignores out-of-order regression', async () => {
      const client = db.asSupabaseClient();
      const payRow = [...db.payments.values()][0];
      const deps = { isGatewayEnabled: () => true, getServiceClient: () => client };

      // 1. OBSERVED_SUCCESS never settles fee
      const obs = buildSignedYoupiWebhook(WH_SECRET_A, {
        paymentOrderId: 'ord_wh_1',
        attemptId: 'att_wh_1',
        merchantOrderId: payRow.reference_number,
        status: 'OBSERVED_SUCCESS',
        utr: '412345678901',
      });
      const obsRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: obs.headers, body: obs.rawBody }),
        deps
      );
      expect(obsRes.status).toBe(200);
      expect((await obsRes.json()).settled).toBe(false);
      expect(db.fees.get(FEE_1)!.status).toBe('pending');
      expect(payRow.gateway_reservation_held).toBe(true);

      // 2. RECONCILED using rotated previous webhook secret succeeds & marks fee paid ONCE
      const rec = buildSignedYoupiWebhook(WH_SECRET_A_PREV, {
        eventId: 'evt_rec_1',
        deliveryId: 'del_rec_1',
        paymentOrderId: 'ord_wh_1',
        attemptId: 'att_wh_1',
        merchantOrderId: payRow.reference_number,
        status: 'RECONCILED',
        settlementState: 'RECONCILED',
        utr: '412345678901',
      });
      const recRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: rec.headers, body: rec.rawBody }),
        deps
      );
      expect(recRes.status).toBe(200);
      const recJson = await recRes.json();
      expect(recJson.settled).toBe(true);
      expect(recJson.already_processed).toBe(false);
      expect(db.fees.get(FEE_1)!.status).toBe('paid');
      expect(db.notifications).toHaveLength(1);

      // 3. Duplicate delivery replay returns already_processed=true and sends ZERO extra notifications
      const recDup = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: rec.headers, body: rec.rawBody }),
        deps
      );
      expect((await recDup.json()).already_processed).toBe(true);
      expect(db.notifications).toHaveLength(1);

      // 4. Out-of-order late EXPIRED / OBSERVED_SUCCESS webhook cannot reverse RECONCILED fee
      const lateExpired = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_late_exp',
        deliveryId: 'del_late_exp',
        paymentOrderId: 'ord_wh_1',
        merchantOrderId: payRow.reference_number,
        status: 'EXPIRED',
      });
      const regRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: lateExpired.headers, body: lateExpired.rawBody }),
        deps
      );
      expect((await regRes.json()).ignored_regression).toBe(true);
      expect(db.fees.get(FEE_1)!.status).toBe('paid');
      expect(payRow.gateway_status).toBe('RECONCILED');
    });
  });

  // =========================================================================
  // 5. CONCURRENCY & SQL STATIC INVARIANT CHECKS
  // =========================================================================
  describe('5. Concurrency, Same-Amount Multi-Student Isolation & Static SQL Audit', () => {
    it('serializes simultaneous order creation for one fee: 1 created, 1 blocked 409 [STATEFUL LOCK SIM]', async () => {
      const client = db.asSupabaseClient();
      const deps: Parameters<typeof handleYoupiCreateOrder>[1] = {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
        buildAdapter: (r) =>
          new YoupiPaymentGatewayAdapter({
            baseUrl: 'https://youpi.example',
            merchantId: r.externalMerchantId,
            apiKey: r.apiKey,
            fetchImpl: makeSuccessYoupiFetch() as unknown as typeof fetch,
          }),
      };

      const [r1, r2] = await Promise.all([
        handleYoupiCreateOrder(
          new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
            method: 'POST',
            headers: { 'Idempotency-Key': 'race_a' },
            body: JSON.stringify({ fee_id: FEE_1 }),
          }),
          deps
        ),
        handleYoupiCreateOrder(
          new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
            method: 'POST',
            headers: { 'Idempotency-Key': 'race_b' },
            body: JSON.stringify({ fee_id: FEE_1 }),
          }),
          deps
        ),
      ]);

      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 409]);
      expect(db.payments.size).toBe(1);
    });

    it('handles concurrent duplicate webhooks, two workers claiming same delivery, and concurrent status-sync settlement without double settling [STATEFUL LOCK SIM]', async () => {
      const client = db.asSupabaseClient();
      const fetchMock = makeSuccessYoupiFetch({
        createOrderId: 'ord_conc_1',
        attemptId: 'att_conc_1',
        statusOnGet: 'RECONCILED',
        utrOnGet: '412345678999',
      });
      await handleYoupiCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
          method: 'POST',
          body: JSON.stringify({ fee_id: FEE_1 }),
        }),
        {
          isGatewayEnabled: () => true,
          getAuthUser: async () => ({ id: USER_STU_1 }),
          getServiceClient: () => client,
          getBaseUrl: () => 'https://youpi.example',
          buildAdapter: (r) =>
            new YoupiPaymentGatewayAdapter({
              baseUrl: 'https://youpi.example',
              merchantId: r.externalMerchantId,
              apiKey: r.apiKey,
              fetchImpl: fetchMock as unknown as typeof fetch,
            }),
        }
      );

      const payRow = [...db.payments.values()][0];
      const wh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_conc_same',
        deliveryId: 'del_conc_same',
        paymentOrderId: 'ord_conc_1',
        attemptId: 'att_conc_1',
        merchantOrderId: payRow.reference_number,
        status: 'RECONCILED',
        settlementState: 'RECONCILED',
        utr: '412345678999',
      });

      const [w1, w2, syncCall] = await Promise.all([
        handleYoupiWebhook(
          new NextRequest('http://localhost/wh', { method: 'POST', headers: wh.headers, body: wh.rawBody }),
          { isGatewayEnabled: () => true, getServiceClient: () => client }
        ),
        handleYoupiWebhook(
          new NextRequest('http://localhost/wh', { method: 'POST', headers: wh.headers, body: wh.rawBody }),
          { isGatewayEnabled: () => true, getServiceClient: () => client }
        ),
        handleYoupiGetOrderStatus(
          new NextRequest('http://localhost/status?sync=true'),
          'ord_conc_1',
          {
            isGatewayEnabled: () => true,
            getAuthUser: async () => ({ id: USER_STU_1 }),
            getServiceClient: () => client,
            getBaseUrl: () => 'https://youpi.example',
            buildAdapter: (r) =>
              new YoupiPaymentGatewayAdapter({
                baseUrl: 'https://youpi.example',
                merchantId: r.externalMerchantId,
                apiKey: r.apiKey,
                fetchImpl: fetchMock as unknown as typeof fetch,
              }),
          }
        ),
      ]);

      const resBodies = [await w1.json(), await w2.json(), await syncCall.json()];
      const settledFreshCount = resBodies.filter(
        (b) => b.settled === true && !b.already_processed && !b.alreadyProcessed
      ).length;
      expect(settledFreshCount).toBe(1);
      expect(db.fees.get(FEE_1)!.status).toBe('paid');
      expect(db.notifications).toHaveLength(1);
    });

    it('isolates identical-amount (₹5,000) concurrent payments from two students across different hostels with zero FIFO/amount-only matching', async () => {
      const client = db.asSupabaseClient();
      const makeHostelFetch = (merchantId: string, ordId: string) =>
        vi.fn(async (_url: string | URL, init?: RequestInit) => {
          const reqBody = JSON.parse(String(init?.body || '{}'));
          return new Response(
            JSON.stringify({
              paymentOrderId: ordId,
              merchantId,
              merchantOrderId: reqBody.merchantOrderId,
              status: 'PENDING',
              settlementState: 'NOT_RECONCILED',
              reservationHeld: false,
              isUncertain: false,
              awaitingReconciliation: false,
              canRetry: true,
              canCancel: true,
              amount: '5000.00',
              amountPaise: '500000',
              currency: 'INR',
              clientChannel: 'WEB',
              attemptId: `att_${ordId}`,
              upiUri: `upi://pay?pa=h@icici&am=5000.00&tr=TR_${ordId}`,
              activeAttempt: { attemptId: `att_${ordId}`, attemptNumber: 1, status: 'PENDING', upiTrRef: `TR_${ordId}` },
              attemptsCount: 1,
            }),
            { status: 201 }
          );
        });

      const [resA, resB] = await Promise.all([
        handleYoupiCreateOrder(
          new NextRequest('http://localhost/create', { method: 'POST', body: JSON.stringify({ fee_id: FEE_1 }) }),
          {
            isGatewayEnabled: () => true,
            getAuthUser: async () => ({ id: USER_STU_1 }),
            getServiceClient: () => client,
            getBaseUrl: () => 'https://youpi.example',
            buildAdapter: (r) =>
              new YoupiPaymentGatewayAdapter({
                baseUrl: 'https://youpi.example',
                merchantId: r.externalMerchantId,
                apiKey: r.apiKey,
                fetchImpl: makeHostelFetch(MERCH_A_ID, 'ord_stu_1') as unknown as typeof fetch,
              }),
          }
        ),
        handleYoupiCreateOrder(
          new NextRequest('http://localhost/create', { method: 'POST', body: JSON.stringify({ fee_id: FEE_2 }) }),
          {
            isGatewayEnabled: () => true,
            getAuthUser: async () => ({ id: USER_STU_2 }),
            getServiceClient: () => client,
            getBaseUrl: () => 'https://youpi.example',
            buildAdapter: (r) =>
              new YoupiPaymentGatewayAdapter({
                baseUrl: 'https://youpi.example',
                merchantId: r.externalMerchantId,
                apiKey: r.apiKey,
                fetchImpl: makeHostelFetch(MERCH_B_ID, 'ord_stu_2') as unknown as typeof fetch,
              }),
          }
        ),
      ]);

      expect(resA.status).toBe(201);
      expect(resB.status).toBe(201);

      // Reconciling only Student 2 via Merchant B webhook leaves Student 1 fee pending
      const payB = [...db.payments.values()].find((p) => p.fee_id === FEE_2)!;
      const whB = buildSignedYoupiWebhook(WH_SECRET_B, {
        merchantId: MERCH_B_ID,
        paymentOrderId: 'ord_stu_2',
        attemptId: 'att_ord_stu_2',
        merchantOrderId: payB.reference_number,
        status: 'RECONCILED',
        settlementState: 'RECONCILED',
        utr: '422222222222',
      });
      await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: whB.headers, body: whB.rawBody }),
        { isGatewayEnabled: () => true, getServiceClient: () => client }
      );
      expect(db.fees.get(FEE_2)!.status).toBe('paid');
      expect(db.fees.get(FEE_1)!.status).toBe('pending');
    });

    it('verifies additive SQL migration security, RLS closures, lock hierarchy, and zero destructive DDL [STATIC SQL]', () => {
      const sqlPath = path.resolve(
        __dirname,
        '..',
        'supabase',
        'migrations',
        '20261206000000_youpi_pg_stage3_1_backend_foundation.sql'
      );
      const sql = fs.readFileSync(sqlPath, 'utf8');
      const sqlNoComments = sql
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n');

      // Non-destructive + RLS closed tables
      expect(sqlNoComments).not.toMatch(/\bDROP\s+TABLE\b/i);
      expect(sqlNoComments).not.toMatch(/\bTRUNCATE\b/i);
      expect(sqlNoComments).not.toContain('student_electricity_charges');
      expect(sql).toContain('REVOKE ALL PRIVILEGES ON TABLE public.payment_gateway_merchants FROM PUBLIC, anon, authenticated;');
      expect(sql).toContain('REVOKE ALL PRIVILEGES ON TABLE public.payment_gateway_hostel_accounts FROM PUBLIC, anon, authenticated;');
      expect(sql).toContain('REVOKE ALL PRIVILEGES ON TABLE public.payment_gateway_attempts FROM PUBLIC, anon, authenticated;');
      expect(sql).toContain('REVOKE ALL PRIVILEGES ON TABLE public.payment_gateway_audit_logs FROM PUBLIC, anon, authenticated;');

      // Ciphertext format CHECK constraint
      expect(sql).toContain("^enc:v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$");

      // Every SECURITY DEFINER function has SET search_path = '' and zero unqualified gen_random_uuid()
      const secDefs = sqlNoComments.match(/SECURITY DEFINER/g) || [];
      const searchPaths = sqlNoComments.match(/SET search_path = ''/g) || [];
      expect(secDefs.length).toBe(6);
      expect(searchPaths.length).toBe(6);
      expect(sqlNoComments).not.toMatch(/(?<!pg_catalog\.)\bgen_random_uuid\s*\(/);

      // All 4 payment RPCs check service_role and lock student_fees before payments
      for (const fnName of [
        'init_youpi_gateway_payment_order(',
        'attach_youpi_gateway_order_and_attempt(',
        'apply_youpi_gateway_progress_state(',
        'settle_youpi_gateway_payment(',
      ]) {
        const start = sqlNoComments.indexOf(`CREATE OR REPLACE FUNCTION public.${fnName}`);
        const end = sqlNoComments.indexOf('$$;', start);
        const body = sqlNoComments.slice(start, end);
        expect(body).toContain("v_jwt_role IS DISTINCT FROM 'service_role'");
        const feeLockIdx = body.search(/FROM\s+public\.student_fees[^;]*FOR UPDATE/);
        const payLockIdx = body.search(/FROM\s+public\.payments[^;]*FOR UPDATE/);
        expect(feeLockIdx).toBeGreaterThan(0);
        expect(payLockIdx).toBeGreaterThan(feeLockIdx);
      }

      // Atomic merchant mapping RPC + remediated SQL safety guards present
      expect(sqlNoComments).toContain('CREATE OR REPLACE FUNCTION public.upsert_youpi_gateway_hostel_mapping(');
      expect(sqlNoComments).toContain('GRANT EXECUTE ON FUNCTION public.upsert_youpi_gateway_hostel_mapping(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, BOOLEAN) TO service_role;');
      expect(sqlNoComments).toContain('IGNORED_POST_REFUND_SETTLEMENT');
      expect(sqlNoComments).toContain('LATE_ORDER_CONFLICT_MANUAL_REVIEW');
      expect(sqlNoComments).toContain('IGNORED_HOLD_REGRESSION');
      expect(sqlNoComments).toContain('COALESCE(MAX(a.attempt_number), 0) + 1');

      // Direct verification of webhook signature parser edge case
      const missingHeaderCheck = verifyAndParseYoupiWebhook({
        rawBody: '{}',
        headers: {},
        resolveSecretsByMerchantId: async () => [WH_SECRET_A],
      });
      return missingHeaderCheck.then((res) => {
        expect(res.valid).toBe(false);
        expect(res.httpStatus).toBe(401);
      });
    });

    it('handles EXPIRED vs CANCELLED transitions, detects late overpayment after manual settlement, and supports WEB/API channels without logging secrets', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const client = db.asSupabaseClient();
      const mockFetch = makeSuccessYoupiFetch({ createOrderId: 'ord_exp_late', attemptId: 'att_exp_1' });
      const deps: Parameters<typeof handleYoupiCreateOrder>[1] = {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
        buildAdapter: (r) =>
          new YoupiPaymentGatewayAdapter({
            baseUrl: 'https://youpi.example',
            merchantId: r.externalMerchantId,
            apiKey: r.apiKey,
            fetchImpl: mockFetch as unknown as typeof fetch,
          }),
      };

      const createRes = await handleYoupiCreateOrder(
        new NextRequest('http://localhost/create', {
          method: 'POST',
          headers: { 'X-Client-Channel': 'API' },
          body: JSON.stringify({ fee_id: FEE_1 }),
        }),
        deps
      );
      expect(createRes.status).toBe(201);
      expect((await createRes.json()).clientChannel).toBe('API');

      const payRow = [...db.payments.values()][0];
      const expWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_exp_late',
        deliveryId: 'del_exp_late',
        paymentOrderId: 'ord_exp_late',
        attemptId: 'att_exp_1',
        merchantOrderId: payRow.reference_number,
        status: 'EXPIRED',
      });
      const expRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: expWh.headers, body: expWh.rawBody }),
        deps
      );
      expect((await expRes.json()).status).toBe('expired');
      expect(payRow.gateway_reservation_held).toBe(false);

      // EXPIRED order blocks retry 409 (new order should be initiated instead)
      const retryExpRes = await handleYoupiRetryOrder(
        new NextRequest('http://localhost/retry', { method: 'POST' }),
        'ord_exp_late',
        deps
      );
      expect(retryExpRes.status).toBe(409);

      // Suppose fee was meanwhile settled manually before bank delayed credit arrives
      db.payments.set('00000000-0000-4000-8000-000000000777', {
        ...payRow,
        id: '00000000-0000-4000-8000-000000000777',
        payment_mode: 'manual',
        payment_method: 'cash',
        status: 'verified',
        payment_status: 'verified',
        gateway_order_id: null,
        reference_number: 'CASH_MANUAL',
      });

      const lateRecWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_late_rec',
        deliveryId: 'del_late_rec',
        paymentOrderId: 'ord_exp_late',
        attemptId: 'att_exp_1',
        merchantOrderId: payRow.reference_number,
        status: 'RECONCILED',
        settlementState: 'RECONCILED',
        utr: '488888888888',
      });
      const lateRecRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: lateRecWh.headers, body: lateRecWh.rawBody }),
        deps
      );
      const lateJson = await lateRecRes.json();
      expect(lateJson.settled).toBe(true);
      expect(lateJson.overpayment_detected).toBe(true);
      expect(lateJson.payment_status).toBe('overpaid');

      // Verify zero console logs ever leaked merchant API keys or webhook secrets
      for (const call of errSpy.mock.calls) {
        const msg = call.map(String).join(' ');
        expect(msg).not.toContain(API_KEY_A);
        expect(msg).not.toContain(WH_SECRET_A);
      }
    });
  });

  // =========================================================================
  // 6. STAGE 3.1.6 SETTLEMENT SAFETY & REAL SQL CONSTRAINT REGRESSION TESTS
  // =========================================================================
  describe('6. Stage 3.1.6 — Settlement Safety, Real Constraint & Recovery Regression Suite', () => {
    it('BLK-1: handles Attempt #2 webhook arriving without attemptNumber BEFORE attachment, plus duplicate delivery replay', async () => {
      const client = db.asSupabaseClient();
      const mockFetch = makeSuccessYoupiFetch({ createOrderId: 'ord_blk1', attemptId: 'att_1' });
      const deps: Parameters<typeof handleYoupiCreateOrder>[1] = {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
        buildAdapter: (r) =>
          new YoupiPaymentGatewayAdapter({
            baseUrl: 'https://youpi.example',
            merchantId: r.externalMerchantId,
            apiKey: r.apiKey,
            fetchImpl: mockFetch as unknown as typeof fetch,
          }),
      };

      await handleYoupiCreateOrder(
        new NextRequest('http://localhost/create', { method: 'POST', body: JSON.stringify({ fee_id: FEE_1 }) }),
        deps
      );
      const payRow = [...db.payments.values()][0];

      // Att #1 fails
      const failWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b1_fail1',
        deliveryId: 'del_b1_fail1',
        paymentOrderId: 'ord_blk1',
        attemptId: 'att_1',
        merchantOrderId: payRow.reference_number,
        status: 'FAILED',
      });
      await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: failWh.headers, body: failWh.rawBody }),
        deps
      );
      expect(payRow.gateway_status).toBe('FAILED');
      expect(payRow.gateway_attempt_number).toBe(1);

      // Unattached Att #2 OBSERVED_SUCCESS webhook arrives BEFORE attach_youpi_gateway_order_and_attempt updates att_2
      const att2ObsWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b1_obs2',
        deliveryId: 'del_b1_obs2',
        paymentOrderId: 'ord_blk1',
        attemptId: 'att_2_unattached',
        merchantOrderId: payRow.reference_number,
        status: 'OBSERVED_SUCCESS',
        utr: '411111111112',
      });
      const att2ObsRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: att2ObsWh.headers, body: att2ObsWh.rawBody }),
        deps
      );
      expect(att2ObsRes.status).toBe(200);
      const obsJson = await att2ObsRes.json();
      expect(obsJson.settled).toBe(false);
      expect(obsJson.reservation_held).toBe(true);
      expect(payRow.gateway_attempt_id).toBe('att_2_unattached');
      expect(payRow.gateway_attempt_number).toBe(2);
      expect(db.attempts.get('att_2_unattached')?.attempt_number).toBe(2);
      expect(db.fees.get(FEE_1)!.status).toBe('pending');

      // Duplicate Attempt #2 webhook replay is idempotent
      const dupAtt2Res = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: att2ObsWh.headers, body: att2ObsWh.rawBody }),
        deps
      );
      expect((await dupAtt2Res.json()).already_processed).toBe(true);

      // Authoritative RECONCILED for Att #2 settles cleanly without 23505
      const att2RecWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b1_rec2',
        deliveryId: 'del_b1_rec2',
        paymentOrderId: 'ord_blk1',
        attemptId: 'att_2_unattached',
        merchantOrderId: payRow.reference_number,
        status: 'RECONCILED',
        settlementState: 'RECONCILED',
        utr: '411111111112',
      });
      const att2RecRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: att2RecWh.headers, body: att2RecWh.rawBody }),
        deps
      );
      expect(att2RecRes.status).toBe(200);
      expect((await att2RecRes.json()).settled).toBe(true);
      expect(db.fees.get(FEE_1)!.status).toBe('paid');

      // Direct unattached Att #3 settlement test (skipping OBSERVED_SUCCESS) also resolves monotonic attempt_number=3
      db.fees.get(FEE_1)!.status = 'pending';
      payRow.status = 'failed';
      payRow.payment_status = 'failed';
      payRow.gateway_status = 'FAILED';
      payRow.gateway_settlement_state = 'NOT_RECONCILED';
      const directAtt3Wh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b1_rec3',
        deliveryId: 'del_b1_rec3',
        paymentOrderId: 'ord_blk1',
        attemptId: 'att_3_direct_settle',
        merchantOrderId: payRow.reference_number,
        status: 'RECONCILED',
        settlementState: 'RECONCILED',
        utr: '411111111113',
      });
      const att3Res = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: directAtt3Wh.headers, body: directAtt3Wh.rawBody }),
        deps
      );
      expect(att3Res.status).toBe(200);
      expect(payRow.gateway_attempt_number).toBe(3);
      expect(db.attempts.get('att_3_direct_settle')?.attempt_number).toBe(3);
      expect(db.fees.get(FEE_1)!.status).toBe('paid');
    });

    it('BLK-2: preserves reservation on EXPIRED while older attempt is uncertain, FAILED with null attempt_id, and CANCELLED during PROCESSING/OBSERVED_SUCCESS', async () => {
      const client = db.asSupabaseClient();
      const mockFetch = makeSuccessYoupiFetch({ createOrderId: 'ord_blk2', attemptId: 'att_1' });
      const deps: Parameters<typeof handleYoupiCreateOrder>[1] = {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
        buildAdapter: (r) =>
          new YoupiPaymentGatewayAdapter({
            baseUrl: 'https://youpi.example',
            merchantId: r.externalMerchantId,
            apiKey: r.apiKey,
            fetchImpl: mockFetch as unknown as typeof fetch,
          }),
      };

      await handleYoupiCreateOrder(
        new NextRequest('http://localhost/create', { method: 'POST', body: JSON.stringify({ fee_id: FEE_1 }) }),
        deps
      );
      const payRow = [...db.payments.values()][0];

      // 1. Move att_1 -> PROCESSING -> attempt CANCELLED via webhook -> MUST retain hold
      const procWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b2_proc',
        deliveryId: 'del_b2_proc',
        paymentOrderId: 'ord_blk2',
        attemptId: 'att_1',
        merchantOrderId: payRow.reference_number,
        status: 'PROCESSING',
      });
      await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: procWh.headers, body: procWh.rawBody }),
        deps
      );
      expect(payRow.gateway_reservation_held).toBe(true);

      const cancelProcWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b2_cancel_proc',
        deliveryId: 'del_b2_cancel_proc',
        paymentOrderId: 'ord_blk2',
        attemptId: 'att_1',
        merchantOrderId: payRow.reference_number,
        status: 'CANCELLED',
      });
      const cancelProcRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: cancelProcWh.headers, body: cancelProcWh.rawBody }),
        deps
      );
      expect((await cancelProcRes.json()).ignored_regression).toBe(true);
      expect(payRow.gateway_status).toBe('PROCESSING');
      expect(payRow.gateway_reservation_held).toBe(true);

      // 2. FAILED with null attempt_id during PENDING_VERIFICATION / OBSERVED_SUCCESS MUST preserve hold
      expect(isRegressiveYoupiTransition('OBSERVED_SUCCESS', 'FAILED')).toBe(true);
      expect(isRegressiveYoupiTransition('PROCESSING', 'CANCELLED')).toBe(true);
      expect(isRegressiveYoupiTransition('OBSERVED_SUCCESS', 'CANCELLED')).toBe(true);

      const nullFailDuringProc = await client.rpc('apply_youpi_gateway_progress_state', {
        p_order_id: 'ord_blk2',
        p_gateway_status: 'FAILED',
        p_settlement_state: 'NOT_RECONCILED',
        p_reservation_held: false,
        p_attempt_id: null,
        p_notes: 'Unattributed 422 fallback failure',
      });
      expect(nullFailDuringProc.error).toBeNull();
      expect(nullFailDuringProc.data.ignored_regression).toBe(true);
      expect(payRow.gateway_reservation_held).toBe(true);
      expect(payRow.gateway_status).toBe('PROCESSING');

      // 3. Move -> OBSERVED_SUCCESS, test CANCELLED and null-attempt FAILED both blocked
      const obsWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b2_obs',
        deliveryId: 'del_b2_obs',
        paymentOrderId: 'ord_blk2',
        attemptId: 'att_1',
        merchantOrderId: payRow.reference_number,
        status: 'OBSERVED_SUCCESS',
        utr: '422222222001',
      });
      await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: obsWh.headers, body: obsWh.rawBody }),
        deps
      );

      const cancelObsWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b2_cancel_obs',
        deliveryId: 'del_b2_cancel_obs',
        paymentOrderId: 'ord_blk2',
        attemptId: 'att_1',
        merchantOrderId: payRow.reference_number,
        status: 'CANCELLED',
      });
      const cancelObsRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: cancelObsWh.headers, body: cancelObsWh.rawBody }),
        deps
      );
      expect((await cancelObsRes.json()).ignored_regression).toBe(true);
      expect(payRow.gateway_status).toBe('OBSERVED_SUCCESS');
      expect(payRow.gateway_reservation_held).toBe(true);

      const nullFailObsWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b2_fail_obs_null',
        deliveryId: 'del_b2_fail_obs_null',
        paymentOrderId: 'ord_blk2',
        attemptId: null,
        merchantOrderId: payRow.reference_number,
        status: 'FAILED',
      });
      const nullFailObsRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: nullFailObsWh.headers, body: nullFailObsWh.rawBody }),
        deps
      );
      expect((await nullFailObsRes.json()).ignored_regression).toBe(true);
      expect(payRow.gateway_status).toBe('OBSERVED_SUCCESS');
      expect(payRow.gateway_reservation_held).toBe(true);

      // 4. Expiry while an older attempt (att_1) is uncertain / settleable (even if att_2 FAILED is current!)
      db.attempts.set('att_2', {
        payment_id: payRow.id,
        fee_id: payRow.fee_id,
        external_order_id: 'ord_blk2',
        external_attempt_id: 'att_2',
        attempt_number: 2,
        status: 'FAILED',
        utr: null,
      });
      payRow.gateway_attempt_id = 'att_2';
      payRow.gateway_attempt_number = 2;
      payRow.gateway_status = 'FAILED';
      payRow.status = 'failed';
      payRow.payment_status = 'failed';
      payRow.gateway_reservation_held = false;
      payRow.gateway_is_uncertain = false;

      const expWithOldUncertainWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b2_exp_old',
        deliveryId: 'del_b2_exp_old',
        paymentOrderId: 'ord_blk2',
        attemptId: 'att_2',
        merchantOrderId: payRow.reference_number,
        status: 'EXPIRED',
        reservationHeld: true,
      });
      const expRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: expWithOldUncertainWh.headers, body: expWithOldUncertainWh.rawBody }),
        deps
      );
      const expJson = await expRes.json();
      expect(expJson.gateway_status).toBe('MANUAL_REVIEW');
      expect(expJson.reservation_held).toBe(true);
      expect(payRow.gateway_reservation_held).toBe(true);
      expect(payRow.gateway_is_uncertain).toBe(true);
      expect(db.fees.get(FEE_1)!.status).toBe('pending');
      expect(db.auditLogs.some((l) => l.action === 'IGNORED_HOLD_REGRESSION')).toBe(true);

      // Attempting a new order creation while reservation is held MUST be blocked 409
      const newOrderRes = await handleYoupiCreateOrder(
        new NextRequest('http://localhost/create', { method: 'POST', body: JSON.stringify({ fee_id: FEE_1 }) }),
        deps
      );
      expect(newOrderRes.status).toBe(409);
    });

    it('BLK-3 & MED-1: blocks replayed RECONCILED after REFUND_PENDING and REFUNDED, and recalculates fee status back to pending after REFUNDED', async () => {
      const client = db.asSupabaseClient();
      const mockFetch = makeSuccessYoupiFetch({ createOrderId: 'ord_blk3', attemptId: 'att_1' });
      const deps: Parameters<typeof handleYoupiCreateOrder>[1] = {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
        buildAdapter: (r) =>
          new YoupiPaymentGatewayAdapter({
            baseUrl: 'https://youpi.example',
            merchantId: r.externalMerchantId,
            apiKey: r.apiKey,
            fetchImpl: mockFetch as unknown as typeof fetch,
          }),
      };

      await handleYoupiCreateOrder(
        new NextRequest('http://localhost/create', { method: 'POST', body: JSON.stringify({ fee_id: FEE_1 }) }),
        deps
      );
      const payRow = [...db.payments.values()][0];

      // Settle first
      const recWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b3_rec',
        deliveryId: 'del_b3_rec',
        paymentOrderId: 'ord_blk3',
        attemptId: 'att_1',
        merchantOrderId: payRow.reference_number,
        status: 'RECONCILED',
        settlementState: 'RECONCILED',
        utr: '433333333331',
      });
      await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: recWh.headers, body: recWh.rawBody }),
        deps
      );
      expect(db.fees.get(FEE_1)!.status).toBe('paid');

      // 1. Transition -> REFUND_PENDING, then replay RECONCILED (with fresh deliveryId)
      const refPendingWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b3_refp',
        deliveryId: 'del_b3_refp',
        paymentOrderId: 'ord_blk3',
        attemptId: 'att_1',
        merchantOrderId: payRow.reference_number,
        status: 'REFUND_PENDING',
        settlementState: 'REFUND_PENDING',
      });
      await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: refPendingWh.headers, body: refPendingWh.rawBody }),
        deps
      );
      expect(payRow.gateway_status).toBe('REFUND_PENDING');

      const replayAfterPendingWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b3_replay_after_pending',
        deliveryId: 'del_b3_replay_after_pending',
        paymentOrderId: 'ord_blk3',
        attemptId: 'att_1',
        merchantOrderId: payRow.reference_number,
        status: 'RECONCILED',
        settlementState: 'RECONCILED',
        utr: '433333333331',
      });
      const replayPendingRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: replayAfterPendingWh.headers, body: replayAfterPendingWh.rawBody }),
        deps
      );
      const replayPendingJson = await replayPendingRes.json();
      expect(replayPendingJson.post_refund_blocked).toBe(true);
      expect(replayPendingJson.settled).toBe(false);
      expect(payRow.status).toBe('refund_pending');
      expect(db.auditLogs.some((l) => l.action === 'IGNORED_POST_REFUND_SETTLEMENT')).toBe(true);

      // 2. Transition -> REFUNDED (MED-1 recalculates student_fees back to 'pending'!)
      const refundedWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b3_refdone',
        deliveryId: 'del_b3_refdone',
        paymentOrderId: 'ord_blk3',
        attemptId: 'att_1',
        merchantOrderId: payRow.reference_number,
        status: 'REFUNDED',
        settlementState: 'REFUNDED',
      });
      const refundedRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: refundedWh.headers, body: refundedWh.rawBody }),
        deps
      );
      const refundedJson = await refundedRes.json();
      expect(refundedJson.fee_status).toBe('pending');
      expect(payRow.status).toBe('refunded');
      expect(db.fees.get(FEE_1)!.status).toBe('pending');
      expect(db.fees.get(FEE_1)!.paid_date).toBeNull();

      // Replay RECONCILED after REFUNDED MUST NOT flip fee back to paid!
      const replayAfterRefundWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b3_replay_after_refund',
        deliveryId: 'del_b3_replay_after_refund',
        paymentOrderId: 'ord_blk3',
        attemptId: 'att_1',
        merchantOrderId: payRow.reference_number,
        status: 'RECONCILED',
        settlementState: 'RECONCILED',
        utr: '433333333331',
      });
      const replayRefundRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: replayAfterRefundWh.headers, body: replayAfterRefundWh.rawBody }),
        deps
      );
      const replayRefundJson = await replayRefundRes.json();
      expect(replayRefundJson.post_refund_blocked).toBe(true);
      expect(replayRefundJson.settled).toBe(false);
      expect(payRow.status).toBe('refunded');
      expect(db.fees.get(FEE_1)!.status).toBe('pending');

      // Status sync returning RECONCILED after REFUNDED MUST also block re-settlement cleanly
      const syncAfterRefundRes = await handleYoupiGetOrderStatus(
        new NextRequest('http://localhost/status?sync=true'),
        'ord_blk3',
        {
          ...deps,
          getAuthUser: async () => ({ id: USER_STU_1 }),
          buildAdapter: (r) =>
            new YoupiPaymentGatewayAdapter({
              baseUrl: 'https://youpi.example',
              merchantId: r.externalMerchantId,
              apiKey: r.apiKey,
              fetchImpl: makeSuccessYoupiFetch({
                createOrderId: 'ord_blk3',
                statusOnGet: 'RECONCILED',
                utrOnGet: '433333333331',
              }) as unknown as typeof fetch,
            }),
        }
      );
      expect(syncAfterRefundRes.status).toBe(200);
      const syncAfterRefundJson = await syncAfterRefundRes.json();
      expect(syncAfterRefundJson.settled).toBe(false);
      expect(payRow.status).toBe('refunded');
      expect(db.fees.get(FEE_1)!.status).toBe('pending');
    });

    it('BLK-4: handles late OBSERVED_SUCCESS on Order #1 while Order #2 is active without 23505 collision and retains uncertainty reservation', async () => {
      const client = db.asSupabaseClient();
      const orderSeqFetch = makeSuccessYoupiFetch({ createOrderId: 'ord_first_1', attemptId: 'att_first_1' });
      const deps: Parameters<typeof handleYoupiCreateOrder>[1] = {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
        buildAdapter: (r) =>
          new YoupiPaymentGatewayAdapter({
            baseUrl: 'https://youpi.example',
            merchantId: r.externalMerchantId,
            apiKey: r.apiKey,
            fetchImpl: orderSeqFetch as unknown as typeof fetch,
          }),
      };

      // Order #1 created then EXPIRED cleanly
      await handleYoupiCreateOrder(
        new NextRequest('http://localhost/create', { method: 'POST', body: JSON.stringify({ fee_id: FEE_1 }) }),
        deps
      );
      const order1 = [...db.payments.values()][0];
      const expWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b4_exp1',
        deliveryId: 'del_b4_exp1',
        paymentOrderId: 'ord_first_1',
        attemptId: 'att_first_1',
        merchantOrderId: order1.reference_number,
        status: 'EXPIRED',
      });
      await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: expWh.headers, body: expWh.rawBody }),
        deps
      );
      expect(order1.status).toBe('expired');

      // Order #2 created and currently ACTIVE ('pending') on the same FEE_1
      const order2Fetch = makeSuccessYoupiFetch({ createOrderId: 'ord_second_2', attemptId: 'att_second_2' });
      const order2Res = await handleYoupiCreateOrder(
        new NextRequest('http://localhost/create', { method: 'POST', body: JSON.stringify({ fee_id: FEE_1 }) }),
        {
          ...deps,
          buildAdapter: (r) =>
            new YoupiPaymentGatewayAdapter({
              baseUrl: 'https://youpi.example',
              merchantId: r.externalMerchantId,
              apiKey: r.apiKey,
              fetchImpl: order2Fetch as unknown as typeof fetch,
            }),
        }
      );
      expect(order2Res.status).toBe(201);
      expect(db.payments.size).toBe(2);

      // Late OBSERVED_SUCCESS arrives for expired Order #1 while Order #2 occupies partial unique indexes
      const lateObsOrder1 = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b4_late_obs1',
        deliveryId: 'del_b4_late_obs1',
        paymentOrderId: 'ord_first_1',
        attemptId: 'att_first_1',
        merchantOrderId: order1.reference_number,
        status: 'OBSERVED_SUCCESS',
        utr: '444444444441',
      });
      const lateObsRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: lateObsOrder1.headers, body: lateObsOrder1.rawBody }),
        deps
      );
      expect(lateObsRes.status).toBe(200);
      const lateObsJson = await lateObsRes.json();
      expect(lateObsJson.settled).toBe(false);
      expect(lateObsJson.reservation_held).toBe(true);
      expect(lateObsJson.gateway_status).toBe('MANUAL_REVIEW');
      expect(order1.status).toBe('superseded');
      expect(order1.gateway_reservation_held).toBe(true);
      expect(order1.gateway_is_uncertain).toBe(true);
      expect(db.fees.get(FEE_1)!.status).toBe('pending');
      expect(db.auditLogs.some((l) => l.action === 'LATE_ORDER_CONFLICT_MANUAL_REVIEW')).toBe(true);

      // Even if Order #2 later expires, Order #1's held reservation prevents creating Order #3
      const expOrder2 = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_b4_exp2',
        deliveryId: 'del_b4_exp2',
        paymentOrderId: 'ord_second_2',
        attemptId: 'att_second_2',
        merchantOrderId: [...db.payments.values()][1].reference_number,
        status: 'EXPIRED',
      });
      await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: expOrder2.headers, body: expOrder2.rawBody }),
        deps
      );
      const order3Blocked = await handleYoupiCreateOrder(
        new NextRequest('http://localhost/create', { method: 'POST', body: JSON.stringify({ fee_id: FEE_1 }) }),
        deps
      );
      expect(order3Blocked.status).toBe(409);
    });

    it('HIGH-1, HIGH-3 & HIGH-4: blocks wrong provider/mode, isolates multi-hostel deactivation, handles amount_due=0, recovers SK_* order IDs, and propagates failed fallback RPCs', async () => {
      const client = db.asSupabaseClient();

      // 1. HIGH-3: Shared merchant used by HOSTEL_A and HOSTEL_A2; deactivating HOSTEL_A2 keeps HOSTEL_A active
      const HOSTEL_A2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
      db.hostels.set(HOSTEL_A2, { id: HOSTEL_A2, owner_id: OWNER_A, name: 'Hostel Alpha Wing 2' });
      const mapA2 = await upsertOwnerYoupiHostelMapping(client, {
        ownerUserId: OWNER_A,
        hostelId: HOSTEL_A2,
        externalMerchantId: MERCH_A_ID,
        externalReceivingAccountId: 'ra_hostel_alpha_2',
        payeeVpa: 'alpha2@icici',
        isActive: true,
      });
      expect(mapA2.configured).toBe(true);

      // Now deactivate HOSTEL_A2 -> HOSTEL_A MUST remain configured and active!
      const deactivatedA2 = await upsertOwnerYoupiHostelMapping(client, {
        ownerUserId: OWNER_A,
        hostelId: HOSTEL_A2,
        externalMerchantId: MERCH_A_ID,
        externalReceivingAccountId: 'ra_hostel_alpha_2',
        isActive: false,
      });
      expect(deactivatedA2.isActive).toBe(false);
      const runtimeA = await resolveHostelYoupiRuntimeConfig(client, HOSTEL_A);
      expect(runtimeA.externalMerchantId).toBe(MERCH_A_ID);

      // 2. HIGH-1: Wrong provider ('razorpay') & wrong payment_mode ('manual') rejected
      db.payments.set('12345678-1234-4123-8123-123456789012', {
        id: '12345678-1234-4123-8123-123456789012',
        student_fees_id: FEE_1,
        fee_id: FEE_1,
        student_id: STU_1,
        allocation_id: ALLOC_1,
        hostel_id: HOSTEL_A,
        amount: 5000,
        amount_paid: 5000,
        amount_paise: '500000',
        payment_method: 'razorpay',
        payment_type: 'rent',
        payment_mode: 'gateway',
        gateway_provider: 'razorpay',
        external_merchant_id: MERCH_A_ID,
        external_receiving_account_id: RA_A_ID,
        gateway_merchant_mapping_id: null,
        gateway_hostel_account_id: null,
        gateway_order_id: 'ord_wrong_provider',
        reference_number: 'SK_WRONG_PROV',
        idempotency_key: null,
        client_channel: 'WEB',
        status: 'pending',
        payment_status: 'pending',
        gateway_payment_id: null,
        gateway_attempt_id: null,
        gateway_attempt_number: null,
        gateway_upi_tr_ref: null,
        gateway_utr: null,
        gateway_status: 'PENDING',
        gateway_settlement_state: 'NOT_RECONCILED',
        gateway_reservation_held: false,
        gateway_is_uncertain: false,
        gateway_expires_at: null,
        paid_date: null,
        notes: null,
        created_at: new Date().toISOString(),
      });
      const wrongProvWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_wrong_prov',
        deliveryId: 'del_wrong_prov',
        paymentOrderId: 'ord_wrong_provider',
        merchantOrderId: 'SK_WRONG_PROV',
        status: 'RECONCILED',
        settlementState: 'RECONCILED',
        utr: '455555555551',
      });
      const wrongProvRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: wrongProvWh.headers, body: wrongProvWh.rawBody }),
        { isGatewayEnabled: () => true, getServiceClient: () => client }
      );
      expect(wrongProvRes.status).toBe(403);
      const wrongSettleRpc = await client.rpc('settle_youpi_gateway_payment', {
        p_order_id: 'ord_wrong_provider',
        p_utr: '455555555551',
        p_amount_paise: '500000',
      });
      expect(wrongSettleRpc.error).not.toBeNull();
      db.payments.delete('12345678-1234-4123-8123-123456789012');

      // Manual mode check
      db.payments.set('12345678-1234-4123-8123-123456789013', {
        id: '12345678-1234-4123-8123-123456789013',
        student_fees_id: FEE_1,
        fee_id: FEE_1,
        student_id: STU_1,
        allocation_id: ALLOC_1,
        hostel_id: HOSTEL_A,
        amount: 5000,
        amount_paid: 5000,
        amount_paise: '500000',
        payment_method: 'cash',
        payment_type: 'rent',
        payment_mode: 'manual',
        gateway_provider: null,
        external_merchant_id: MERCH_A_ID,
        external_receiving_account_id: null,
        gateway_merchant_mapping_id: null,
        gateway_hostel_account_id: null,
        gateway_order_id: null,
        reference_number: 'MANUAL_REF_ONLY',
        idempotency_key: null,
        client_channel: null,
        status: 'manual_pending',
        payment_status: 'manual_pending',
        gateway_payment_id: null,
        gateway_attempt_id: null,
        gateway_attempt_number: null,
        gateway_upi_tr_ref: null,
        gateway_utr: null,
        gateway_status: null,
        gateway_settlement_state: null,
        gateway_reservation_held: false,
        gateway_is_uncertain: false,
        gateway_expires_at: null,
        paid_date: null,
        notes: null,
        created_at: new Date().toISOString(),
      });
      const wrongModeWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_wrong_mode',
        deliveryId: 'del_wrong_mode',
        paymentOrderId: 'ord_manual_hijack',
        merchantOrderId: 'MANUAL_REF_ONLY',
        status: 'RECONCILED',
        settlementState: 'RECONCILED',
        utr: '455555555552',
      });
      const wrongModeRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: wrongModeWh.headers, body: wrongModeWh.rawBody }),
        { isGatewayEnabled: () => true, getServiceClient: () => client }
      );
      expect(wrongModeRes.status).toBe(403);
      db.payments.delete('12345678-1234-4123-8123-123456789013');

      // 3. HIGH-4(a): amount_due = 0 with valid positive amount = 4500 creates order cleanly
      db.fees.set(FEE_ZERO, {
        ...db.fees.get(FEE_ZERO)!,
        amount_due: 0,
        amount: 4500,
        status: 'pending',
      });
      const feeZeroAmtFetch = makeSuccessYoupiFetch({ createOrderId: 'ord_amt_fallback', attemptId: 'att_amt_1' });
      const fallbackAmtDeps: Parameters<typeof handleYoupiCreateOrder>[1] = {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
        buildAdapter: (r) =>
          new YoupiPaymentGatewayAdapter({
            baseUrl: 'https://youpi.example',
            merchantId: r.externalMerchantId,
            apiKey: r.apiKey,
            fetchImpl: feeZeroAmtFetch as unknown as typeof fetch,
          }),
      };
      const zeroDueValidRes = await handleYoupiCreateOrder(
        new NextRequest('http://localhost/create', { method: 'POST', body: JSON.stringify({ fee_id: FEE_ZERO }) }),
        fallbackAmtDeps
      );
      expect(zeroDueValidRes.status).toBe(201);
      expect((await zeroDueValidRes.json()).amountPaise).toBe('450000');
      db.payments.clear();

      // 4. HIGH-4(b): Recovery when local tracking ID (SK_...) has not yet been replaced by YouPI ord_*
      const skOnlyDeps: Parameters<typeof handleYoupiCreateOrder>[1] = {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
        buildAdapter: (r) =>
          new YoupiPaymentGatewayAdapter({
            baseUrl: 'https://youpi.example',
            merchantId: r.externalMerchantId,
            apiKey: r.apiKey,
            fetchImpl: makeSuccessYoupiFetch({ createOrderId: 'ord_recovered_999', attemptId: 'att_rec_999' }) as unknown as typeof fetch,
          }),
      };
      // Seed unattached local SK_ row (simulating post-create attach failure or create timeout)
      const accA = [...db.hostelAccounts.values()].find((a) => a.hostel_id === HOSTEL_A)!;
      await client.rpc('init_youpi_gateway_payment_order', {
        p_fee_id: FEE_1,
        p_tracking_order_id: 'SK_UNATTACHED_999',
        p_idempotency_key: 'idem_unattached_999',
        p_amount_paise: '500000',
        p_client_channel: 'WEB',
        p_hostel_account_id: accA.id,
      });
      const unattachedPay = [...db.payments.values()][0];
      expect(unattachedPay.gateway_order_id).toBe('SK_UNATTACHED_999');

      const custSubmitRecovered = await handleYoupiCustomerSubmitted(
        new NextRequest('http://localhost/orders/SK_UNATTACHED_999/customer-submitted', {
          method: 'POST',
          body: JSON.stringify({ utr: '466666666661' }),
        }),
        'SK_UNATTACHED_999',
        skOnlyDeps
      );
      expect(custSubmitRecovered.status).toBe(200);
      expect(unattachedPay.gateway_order_id).toBe('ord_recovered_999');
      expect(unattachedPay.gateway_status).toBe('PROCESSING');

      // 5. HIGH-4(c): Failed fallback RPC MUST return HTTP 500 instead of falsely reporting success
      db.payments.clear();
      db.rpcOverrides.set('apply_youpi_gateway_progress_state', async () => ({
        data: null,
        error: { message: 'Simulated database write error' },
      }));
      const failFallbackRes = await handleYoupiCreateOrder(
        new NextRequest('http://localhost/create', { method: 'POST', body: JSON.stringify({ fee_id: FEE_1 }) }),
        {
          ...fallbackAmtDeps,
          buildAdapter: (r) =>
            new YoupiPaymentGatewayAdapter({
              baseUrl: 'https://youpi.example',
              merchantId: r.externalMerchantId,
              apiKey: r.apiKey,
              fetchImpl: makeSuccessYoupiFetch({ failMode: 'timeout' }) as unknown as typeof fetch,
            }),
        }
      );
      expect(failFallbackRes.status).toBe(500);
      expect((await failFallbackRes.json()).code).toBe('RESERVATION_HOLD_PERSIST_FAILED');
      db.rpcOverrides.clear();
    });
  });

  describe('7. Consolidated Readiness — V2 Contract Hardening & Mid-Flight Deactivation Suite', () => {
    it('promotes FAILED and CANCELLED with reservationHeldOverride=true to MANUAL_REVIEW and fails closed when RECONCILED lacks settlementState', async () => {
      for (const status of ['FAILED', 'CANCELLED', 'EXPIRED'] as const) {
        const mappedHeld = mapYoupiStatusToStaykoshState(status, 'NOT_RECONCILED', true);
        expect(mappedHeld.gatewayStatus).toBe('MANUAL_REVIEW');
        expect(mappedHeld.localStatus).toBe('manual_pending');
        expect(mappedHeld.reservationHeld).toBe(true);
        expect(mappedHeld.isUncertain).toBe(true);
        expect(mappedHeld.canSettleFee).toBe(false);
        expect(mappedHeld.canRetry).toBe(false);
      }

      const client = db.asSupabaseClient();
      const baseFetch = makeSuccessYoupiFetch({
        createOrderId: 'ord_contract_1',
        attemptId: 'att_contract_1',
      });
      const unauthGetMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('/status')) {
          return new Response(
            JSON.stringify({
              paymentOrderId: 'ord_contract_1',
              merchantId: MERCH_A_ID,
              merchantOrderId: 'SK_CONTRACT_1',
              status: 'RECONCILED',
              settlementState: 'NOT_RECONCILED',
              reservationHeld: false,
              isUncertain: false,
              awaitingReconciliation: false,
              canRetry: false,
              canCancel: false,
              amount: '5000.00',
              amountPaise: '500000',
              currency: 'INR',
              clientChannel: 'WEB',
              attemptId: 'att_contract_1',
              activeAttempt: {
                attemptId: 'att_contract_1',
                attemptNumber: 1,
                status: 'RECONCILED',
                upiTrRef: 'YP_CON_1',
                payeeVpa: 'hostel@icici',
                utr: '499988887777',
              },
              attemptsCount: 1,
            }),
            { status: 200 }
          );
        }
        return baseFetch(url, init);
      });

      const deps: Parameters<typeof handleYoupiCreateOrder>[1] = {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
        buildAdapter: (r) =>
          new YoupiPaymentGatewayAdapter({
            baseUrl: 'https://youpi.example',
            merchantId: r.externalMerchantId,
            apiKey: r.apiKey,
            fetchImpl: unauthGetMock as unknown as typeof fetch,
          }),
      };

      const cr = await handleYoupiCreateOrder(
        new NextRequest('http://localhost/create', { method: 'POST', body: JSON.stringify({ fee_id: FEE_1 }) }),
        deps
      );
      expect(cr.status).toBe(201);
      const { paymentId } = await cr.json();

      // Upstream returns status=RECONCILED but settlementState=NOT_RECONCILED -> must fail closed into MANUAL_REVIEW!
      const st = await handleYoupiGetOrderStatus(
        new NextRequest(`http://localhost/orders/${paymentId}/status?sync=true`),
        paymentId,
        deps
      );
      expect(st.status).toBe(200);
      const stJson = await st.json();
      expect(stJson.settled).toBe(false);
      expect(stJson.gatewayStatus).toBe('MANUAL_REVIEW');
      expect(stJson.reservationHeld).toBe(true);
      expect(db.fees.get(FEE_1)!.status).toBe('pending');
    });

    it('blocks new orders when deactivated mid-flight while allowing existing status reads and HMAC-verified settlement/refund webhooks', async () => {
      const client = db.asSupabaseClient();
      const deps: Parameters<typeof handleYoupiCreateOrder>[1] = {
        isGatewayEnabled: () => true,
        getAuthUser: async () => ({ id: USER_STU_1 }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi.example',
        buildAdapter: (r) =>
          new YoupiPaymentGatewayAdapter({
            baseUrl: 'https://youpi.example',
            merchantId: r.externalMerchantId,
            apiKey: r.apiKey,
            fetchImpl: makeSuccessYoupiFetch({
              createOrderId: 'ord_midflight_1',
              attemptId: 'att_midflight_1',
            }) as unknown as typeof fetch,
          }),
      };

      const cr = await handleYoupiCreateOrder(
        new NextRequest('http://localhost/create', { method: 'POST', body: JSON.stringify({ fee_id: FEE_1 }) }),
        deps
      );
      expect(cr.status).toBe(201);
      const crJson = await cr.json();

      // Owner deactivates hostel mapping & merchant mid-flight
      for (const acc of db.hostelAccounts.values()) {
        if (acc.hostel_id === HOSTEL_A) acc.is_active = false;
      }
      for (const m of db.merchants.values()) {
        if (m.external_merchant_id === MERCH_A_ID) m.is_active = false;
      }

      // New order for rent fee FEE_RENT_EXTRA on HOSTEL_A MUST fail 503
      const FEE_RENT_EXTRA = '11111111-1111-4111-8111-111111111155';
      db.fees.set(FEE_RENT_EXTRA, {
        id: FEE_RENT_EXTRA,
        student_id: STU_1,
        allocation_id: ALLOC_1,
        hostel_id: HOSTEL_A,
        month_year: '2027-01',
        amount_due: 5000,
        amount: 5000,
        status: 'pending',
        due_date: '2027-01-10',
        paid_date: null,
        payment_method: null,
      });
      const blockedNew = await handleYoupiCreateOrder(
        new NextRequest('http://localhost/create', { method: 'POST', body: JSON.stringify({ fee_id: FEE_RENT_EXTRA }) }),
        deps
      );
      expect(blockedNew.status).toBe(503);

      // Existing payment status inspection MUST still succeed 200
      const stExisting = await handleYoupiGetOrderStatus(
        new NextRequest(`http://localhost/orders/${crJson.paymentId}/status?sync=true`),
        crJson.paymentId,
        deps
      );
      expect(stExisting.status).toBe(200);

      // Authoritative RECONCILED webhook for in-flight order MUST STILL settle cleanly!
      const recWh = buildSignedYoupiWebhook(WH_SECRET_A, {
        eventId: 'evt_midflight_rec',
        deliveryId: 'del_midflight_rec',
        paymentOrderId: 'ord_midflight_1',
        attemptId: 'att_midflight_1',
        merchantOrderId: crJson.merchantOrderId,
        status: 'RECONCILED',
        settlementState: 'RECONCILED',
        utr: '488877776666',
      });
      const recRes = await handleYoupiWebhook(
        new NextRequest('http://localhost/wh', { method: 'POST', headers: recWh.headers, body: recWh.rawBody }),
        { isGatewayEnabled: () => true, getServiceClient: () => client }
      );
      expect(recRes.status).toBe(200);
      expect((await recRes.json()).settled).toBe(true);
      expect(db.fees.get(FEE_1)!.status).toBe('paid');
    });
  });
});
