import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import fs from 'node:fs';
import path from 'node:path';
import { Toaster } from '@/components/ui/sonner';
import { YoupiGatewaySetupSection } from '@/components/owner/YoupiGatewaySetupSection';
import { OwnerYoupiReconciliationPanel } from '@/components/owner/OwnerYoupiReconciliationPanel';
import {
  handleOwnerYoupiMappingGet,
  handleOwnerYoupiMappingUpsert,
  handleYoupiCreateOrder,
} from '@/lib/payments/youpi-handlers';
import {
  handleOwnerYoupiObserversGet,
  handleOwnerYoupiVerifyPost,
  handleYoupiStudentOrdersGet,
} from '@/lib/payments/youpi-ui-handlers';
import {
  handleAdminYoupiProvisionPost,
  isPlatformAdminProvisionAuthorized,
} from '@/lib/payments/youpi-admin-handlers';
import { encryptMerchantSecret } from '@/lib/payments/credentials-crypto';

/**
 * Verification Suite — StayKosh Owner YouPI-PG Configuration, Verification & Admin Provisioning
 *
 * ENVIRONMENT & FIDELITY CLASSIFICATION:
 * - UI Component Tests: [REACT TESTING LIBRARY / JSDOM] with mocked fetch & AuthContext
 * - API Handler & Security Guardrail Tests: [IN-MEMORY STATEFUL DB & MOCKED UPSTREAM HTTP]
 * - Navigation & Isolation Assertions: [REAL WORKSPACE SOURCE INSPECTION]
 */

const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_PLATFORM_SECRET = 'staykosh_platform_admin_test_secret_32chars';
const TEST_YOUPI_ADMIN_TOKEN = 'youpi_super_secret_admin_token_never_expose';

const OWNER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const OWNER_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const HOSTEL_A1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const HOSTEL_A2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const HOSTEL_B1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
const STU_USER_A = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const STU_PROF_A = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const STU_REC_A = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
const FEE_RENT_A1 = '11111111-1111-4111-8111-111111111111';

vi.mock('@/lib/auth/context', () => ({
  useAuth: () => ({
    user: { id: OWNER_A, email: 'ownera@staykosh.test' },
    session: { access_token: 'tok-owner-a' },
    profile: { id: 'prof-owner-a', user_id: OWNER_A, role: 'hostel_owner' },
  }),
}));

interface MockDbState {
  hostels: Array<Record<string, unknown>>;
  payment_methods: Array<Record<string, unknown>>;
  payment_gateway_merchants: Array<Record<string, unknown>>;
  payment_gateway_hostel_accounts: Array<Record<string, unknown>>;
  payment_gateway_audit_logs: Array<Record<string, unknown>>;
  profiles: Array<Record<string, unknown>>;
  students: Array<Record<string, unknown>>;
  room_allocations: Array<Record<string, unknown>>;
  student_fees: Array<Record<string, unknown>>;
  payments: Array<Record<string, unknown>>;
  payment_gateway_attempts: Array<Record<string, unknown>>;
  payment_gateway_events: Array<Record<string, unknown>>;
  student_electricity_charges: Array<Record<string, unknown>>;
  electricity_queries_count: number;
}

function createInitialDb(): MockDbState {
  return {
    hostels: [
      { id: HOSTEL_A1, owner_id: OWNER_A, name: 'Sunrise Boys Hostel' },
      { id: HOSTEL_A2, owner_id: OWNER_A, name: 'Sunrise Annex' },
      { id: HOSTEL_B1, owner_id: OWNER_B, name: 'Crescent Residency' },
    ],
    payment_methods: [],
    payment_gateway_merchants: [],
    payment_gateway_hostel_accounts: [],
    payment_gateway_audit_logs: [],
    profiles: [{ id: STU_PROF_A, user_id: STU_USER_A, full_name: 'Rohan Student', role: 'student' }],
    students: [{ id: STU_REC_A, profile_id: STU_PROF_A, hostel_id: HOSTEL_A1 }],
    room_allocations: [
      { id: 'alloc-1', student_id: STU_REC_A, hostel_id: HOSTEL_A1, status: 'active', active: true, created_at: '2026-01-01T00:00:00Z' },
    ],
    student_fees: [
      {
        id: FEE_RENT_A1,
        student_id: STU_REC_A,
        hostel_id: HOSTEL_A1,
        amount: 6500,
        amount_due: 6500,
        paid_amount: 0,
        status: 'pending',
        payment_status: 'pending',
        month_year: '2026-12',
      },
    ],
    payments: [],
    payment_gateway_attempts: [],
    payment_gateway_events: [],
    student_electricity_charges: [{ id: 'elec-1', hostel_id: HOSTEL_A1, amount: 450, status: 'pending' }],
    electricity_queries_count: 0,
  };
}

function createMockSupabaseClient(state: MockDbState): SupabaseClient {
  let seq = 1;
  const nextUuid = () => `99999999-9999-4999-8999-${String(seq++).padStart(12, '0')}`;
  type TableKey = keyof Omit<MockDbState, 'electricity_queries_count'>;

  const makeQuery = (tableName: string) => {
    if (tableName === 'student_electricity_charges') {
      state.electricity_queries_count += 1;
    }
    const table = (state[tableName as TableKey] ?? []) as Array<Record<string, unknown>>;

    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let pendingInsert: Array<Record<string, unknown>> | null = null;
    let pendingUpdate: Record<string, unknown> | null = null;
    let orderCol: string | null = null;
    let orderAsc = true;
    let maxRows: number | null = null;

    const run = (): Array<Record<string, unknown>> => {
      if (pendingInsert) {
        const inserted = pendingInsert.map((item) => ({
          id: item.id ?? nextUuid(),
          created_at: item.created_at ?? new Date().toISOString(),
          updated_at: item.updated_at ?? new Date().toISOString(),
          ...item,
        }));
        table.push(...inserted);
        return inserted;
      }
      if (pendingUpdate) {
        const updated: Array<Record<string, unknown>> = [];
        for (const row of table) {
          if (filters.every((fn) => fn(row))) {
            Object.assign(row, pendingUpdate, { updated_at: new Date().toISOString() });
            updated.push(row);
          }
        }
        return updated;
      }
      let rows = table.filter((row) => filters.every((fn) => fn(row)));
      if (orderCol) {
        const col = orderCol;
        rows = [...rows].sort((a, b) => {
          const av = String(a[col] ?? '');
          const bv = String(b[col] ?? '');
          return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      if (maxRows !== null) {
        rows = rows.slice(0, maxRows);
      }
      return rows;
    };

    const builder: Record<string, unknown> = {
      select: () => builder,
      insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
        pendingInsert = Array.isArray(payload) ? payload : [payload];
        return builder;
      },
      update: (payload: Record<string, unknown>) => {
        pendingUpdate = payload;
        return builder;
      },
      eq: (col: string, val: unknown) => {
        filters.push((row) => row[col] === val);
        return builder;
      },
      neq: (col: string, val: unknown) => {
        filters.push((row) => row[col] !== val);
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((row) => vals.includes(row[col]));
        return builder;
      },
      not: (col: string, op: string, val: unknown) => {
        if (op === 'is' && val === null) {
          filters.push((row) => row[col] !== null && row[col] !== undefined);
        }
        return builder;
      },
      or: (expr: string) => {
        const parts = expr.split(',').map((p) => p.split('.'));
        filters.push((row) => parts.some(([c, , v]) => String(row[c]) === v));
        return builder;
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        orderCol = col;
        orderAsc = opts?.ascending !== false;
        return builder;
      },
      limit: (n: number) => {
        maxRows = n;
        return builder;
      },
      maybeSingle: async () => {
        const rows = run();
        return { data: rows[0] ?? null, error: null };
      },
      single: async () => {
        const rows = run();
        if (rows.length === 0) {
          return { data: null, error: { message: `No row found in ${tableName}` } };
        }
        return { data: rows[0], error: null };
      },
      then: (resolve: (res: { data: Array<Record<string, unknown>>; error: null }) => void) => {
        resolve({ data: run(), error: null });
      },
    };
    return builder;
  };

  return {
    from: (table: string) => makeQuery(table),
    rpc: async (fnName: string, params: Record<string, unknown>) => {
      if (fnName !== 'upsert_youpi_gateway_hostel_mapping') {
        return { data: null, error: { message: `Unsupported RPC: ${fnName}` } };
      }

      const ownerId = String(params.p_owner_id);
      const hostelId = String(params.p_hostel_id);
      const provider = String(params.p_provider || 'youpi');
      const extMerchantId = String(params.p_external_merchant_id);
      const extRaId = String(params.p_external_receiving_account_id);

      const conflictMerchant = state.payment_gateway_merchants.find(
        (m) => m.provider === provider && m.external_merchant_id === extMerchantId && m.owner_id !== ownerId
      );
      if (conflictMerchant) {
        return { data: null, error: { message: 'This merchant ID already belongs to another owner', code: '23505' } };
      }

      let merchant = state.payment_gateway_merchants.find(
        (m) => m.provider === provider && m.owner_id === ownerId && m.external_merchant_id === extMerchantId
      );
      if (!merchant) {
        merchant = {
          id: nextUuid(),
          owner_id: ownerId,
          provider,
          external_merchant_id: extMerchantId,
          api_key_encrypted: params.p_api_key_encrypted ?? null,
          credential_key_id: params.p_credential_key_id ?? null,
          webhook_secret_encrypted: params.p_webhook_secret_encrypted ?? null,
          credential_environment: params.p_credential_environment ?? 'LIVE',
          is_active: true,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        state.payment_gateway_merchants.push(merchant);
      } else {
        Object.assign(merchant, {
          ...(params.p_api_key_encrypted ? { api_key_encrypted: params.p_api_key_encrypted } : {}),
          ...(params.p_credential_key_id ? { credential_key_id: params.p_credential_key_id } : {}),
          ...(params.p_webhook_secret_encrypted ? { webhook_secret_encrypted: params.p_webhook_secret_encrypted } : {}),
          ...(params.p_credential_environment ? { credential_environment: params.p_credential_environment } : {}),
          updated_at: new Date().toISOString(),
        });
      }

      let account = state.payment_gateway_hostel_accounts.find(
        (a) => a.hostel_id === hostelId && a.provider === provider
      );
      if (!account) {
        account = {
          id: nextUuid(),
          merchant_id: merchant.id,
          gateway_merchant_id: merchant.id,
          hostel_id: hostelId,
          owner_id: ownerId,
          provider,
          external_merchant_id: merchant.external_merchant_id,
          external_receiving_account_id: extRaId,
          payee_vpa: params.p_payee_vpa ?? null,
          payee_name: params.p_payee_name ?? null,
          is_active: params.p_is_active !== false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        state.payment_gateway_hostel_accounts.push(account);
      } else {
        Object.assign(account, {
          merchant_id: merchant.id,
          gateway_merchant_id: merchant.id,
          external_merchant_id: merchant.external_merchant_id,
          external_receiving_account_id: extRaId,
          payee_vpa: params.p_payee_vpa ?? account.payee_vpa ?? null,
          payee_name: params.p_payee_name ?? account.payee_name ?? null,
          is_active: params.p_is_active !== undefined ? Boolean(params.p_is_active) : account.is_active,
          updated_at: new Date().toISOString(),
        });
      }

      return {
        data: {
          success: true,
          merchant_id: merchant.id,
          hostel_account_id: account.id,
          hostel_id: hostelId,
          external_merchant_id: merchant.external_merchant_id,
          external_receiving_account_id: account.external_receiving_account_id,
          payee_vpa: account.payee_vpa,
          payee_name: account.payee_name,
          is_active: account.is_active,
          credential_environment: merchant.credential_environment,
          credential_key_id: merchant.credential_key_id,
          has_api_key: Boolean(merchant.api_key_encrypted),
          has_webhook_secret: Boolean(merchant.webhook_secret_encrypted),
        },
        error: null,
      };
    },
  } as unknown as SupabaseClient;
}

describe('Owner YouPI-PG Configuration, Verification & Admin Provisioning', () => {
  const prevEnv = { ...process.env };

  beforeEach(() => {
    if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
    }
    process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = TEST_ENC_KEY;
    process.env.PAYMENT_GATEWAY_ENABLED = 'false';
    process.env.YOUPI_PG_BASE_URL = 'https://youpi-pg-api-fh0c.onrender.com';
    process.env.YOUPI_PG_ADMIN_TOKEN = TEST_YOUPI_ADMIN_TOKEN;
    process.env.STAYKOSH_PLATFORM_ADMIN_SECRET = TEST_PLATFORM_SECRET;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    process.env = { ...prevEnv };
  });

  it('1. Renders "Online UPI Gateway – YouPI-PG" with status indicators, instructions, and live Verify Configuration flow', async () => {
    const fetchCalls: Array<{ url: string; method: string; body?: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      fetchCalls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });

      if (url.includes('/api/payments/youpi/config') && method === 'GET') {
        return new Response(
          JSON.stringify({
            enabled: false,
            provider: 'youpi',
            mode: 'disabled',
            youpiConfigured: true,
            encryptionConfigured: true,
            statementImportConfigured: true,
            hostelConfigured: true,
            schemaReady: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/api/owner/payments/youpi-mapping') && method === 'GET') {
        return new Response(
          JSON.stringify({
            mapping: {
              hostelId: HOSTEL_A1,
              hostelName: 'Sunrise Boys Hostel',
              configured: true,
              merchantConnected: true,
              receivingAccountConnected: true,
              paymentNotificationsConnected: true,
              paymentMethodId: null,
              payeeVpa: 'sunrisehostel@okaxis',
              payeeName: 'Sunrise Boys Hostel',
              credentialEnvironment: 'LIVE',
              isActive: true,
              updatedAt: '2026-12-08T09:00:00.000Z',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/api/owner/payments/youpi-observers') && method === 'GET') {
        return new Response(
          JSON.stringify({
            upstreamReachable: true,
            receivingAccount: {
              vpa: 'sunrisehostel@okaxis',
              payeeName: 'Sunrise Boys Hostel',
              isActive: true,
              paymentMode: 'DIRECT_UPI',
            },
            gmail: null,
            android: { devices: [] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/api/owner/payments/youpi-verify') && method === 'POST') {
        return new Response(
          JSON.stringify({
            verified: true,
            checkedAt: '2026-12-08T10:30:00.000Z',
            hostelId: HOSTEL_A1,
            hostelReady: true,
            gatewayEnabled: false,
            checks: {
              mappingPresent: true,
              upstreamReachable: true,
              merchantActive: true,
              receivingAccountActive: true,
              vpaMatches: true,
              webhookConfigured: true,
            },
            receivingAccount: {
              vpa: 'sunrisehostel@okaxis',
              payeeName: 'Sunrise Boys Hostel',
              isActive: true,
              paymentMode: 'DIRECT_UPI',
              providerEnvironment: 'LIVE',
            },
            warnings: ['Platform PAYMENT_GATEWAY_ENABLED is currently false (safe pre-activation mode).'],
            summary: 'Hostel YouPI-PG configuration verified & ready (awaiting platform PAYMENT_GATEWAY_ENABLED activation).',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ error: 'Unexpected call' }), { status: 404 });
    });

    const { container } = render(
      <YoupiGatewaySetupSection
        hostels={[{ id: HOSTEL_A1, name: 'Sunrise Boys Hostel' }]}
        selectedHostelId={HOSTEL_A1}
        paymentMethods={[]}
      />
    );

    expect(await screen.findByText(/Online UPI Gateway – YouPI-PG/i)).toBeInTheDocument();
    expect(await screen.findByText(/Gateway Setup Status/i)).toBeInTheDocument();
    expect(screen.getByText(/Hostel Receiving-Account Status/i)).toBeInTheDocument();
    expect(screen.getByText('Receiving UPI ID')).toBeInTheDocument();
    expect(screen.getByText('Merchant Connection')).toBeInTheDocument();
    expect(screen.getByText(/Last Verification/i)).toBeInTheDocument();
    expect(screen.getByText(/Receiving account connected/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Payment notifications connected/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('sunrisehostel@okaxis')).toBeInTheDocument();
    expect(screen.getByText(/How YouPI-PG Setup Works/i)).toBeInTheDocument();
    expect(screen.getByText(/Manual Payment Proof UPI/i)).toBeInTheDocument();

    const verifyBtn = await screen.findByRole('button', { name: /^Verify Configuration$/i });
    expect(verifyBtn).toBeEnabled();
    fireEvent.click(verifyBtn);

    await waitFor(() => {
      const verifyCall = fetchCalls.find((c) => c.url.includes('/api/owner/payments/youpi-verify'));
      expect(verifyCall).toBeTruthy();
      expect(JSON.parse(verifyCall!.body || '{}')).toMatchObject({
        hostelId: HOSTEL_A1,
        syncVpa: false,
      });
    });

    const panel = await screen.findByTestId('youpi-verification-result');
    expect(panel).toBeInTheDocument();
    expect(screen.getByText(/Hostel YouPI-PG configuration verified & ready/i)).toBeInTheDocument();
    expect(screen.getByText(/YouPI VPA: sunrisehostel@okaxis/i)).toBeInTheDocument();
    expect(screen.getByText(/Merchant Active/i)).toBeInTheDocument();
    expect(screen.getByText(/Merchant verification successful/i)).toBeInTheDocument();
    expect(container.textContent).not.toContain(TEST_YOUPI_ADMIN_TOKEN);
    expect(container.textContent).not.toContain(TEST_PLATFORM_SECRET);
    expect(container.textContent).not.toContain('merch_sunrise_01');
    expect(container.textContent).not.toContain('ra_sunrise_01');
    expect(container.textContent).not.toContain('External Merchant ID');
    expect(container.textContent).not.toContain('Receiving Account ID');
    expect(container.textContent).not.toContain('YouPI API Key');
    expect(container.textContent).not.toContain('Webhook Signing Secret');
    expect(container.textContent).not.toContain('/api/admin/payments/youpi-provision');
    expect(container.textContent).not.toContain('CASHFREE_PG');
  });

  it('2 & 3. Enforces owner hostel isolation (403 cross-owner) and saves AES-256-GCM encrypted mapping without exposing secrets', async () => {
    const db = createInitialDb();
    const client = createMockSupabaseClient(db);

    const crossOwnerReq = new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-mapping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hostelId: HOSTEL_B1,
        externalMerchantId: 'merch_hacker',
        externalReceivingAccountId: 'ra_hacker',
        apiKey: 'yp_live_cross01.secretvalue1234567890abcdef',
        webhookSecret: 'whsec_cross_owner_secret_0001_abcdef',
        payeeVpa: 'attacker@okicici',
        payeeName: 'Attacker',
        isActive: true,
      }),
    });

    const forbiddenRes = await handleOwnerYoupiMappingUpsert(crossOwnerReq, {
      getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
      getServiceClient: () => client,
      getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
      isGatewayEnabled: () => false,
    });
    expect(forbiddenRes.status).toBe(403);

    const validReq = new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-mapping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hostelId: HOSTEL_A1,
        externalMerchantId: 'merch_sunrise_01',
        externalReceivingAccountId: 'ra_sunrise_01',
        apiKey: 'yp_live_ownerA01.secretvalue1234567890abcdef',
        webhookSecret: 'whsec_owner_a_webhook_secret_1234567890',
        payeeVpa: 'sunrisehostel@okaxis',
        payeeName: 'Sunrise Boys Hostel',
        credentialEnvironment: 'LIVE',
        isActive: true,
      }),
    });

    const okRes = await handleOwnerYoupiMappingUpsert(validReq, {
      getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
      getServiceClient: () => client,
      getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
      isGatewayEnabled: () => false,
    });
    expect(okRes.status).toBe(200);
    const json = await okRes.json();
    const serialized = JSON.stringify(json);
    expect(serialized).not.toContain('yp_live_ownerA01.secretvalue1234567890abcdef');
    expect(serialized).not.toContain('whsec_owner_a_webhook_secret_1234567890');
    expect(serialized).not.toContain('enc:v1:');

    expect(db.payment_gateway_merchants).toHaveLength(1);
    expect(String(db.payment_gateway_merchants[0].api_key_encrypted)).toMatch(/^enc:v1:/);
    expect(String(db.payment_gateway_merchants[0].webhook_secret_encrypted)).toMatch(/^enc:v1:/);
    expect(db.payment_gateway_audit_logs.some((l) => l.action === 'OWNER_YOUPI_MAPPING_SAVED')).toBe(true);

    const getReq = new NextRequest(
      `https://staykosh-phi.vercel.app/api/owner/payments/youpi-mapping?hostelId=${HOSTEL_A1}`
    );
    const getRes = await handleOwnerYoupiMappingGet(getReq, {
      getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
      getServiceClient: () => client,
      getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
      isGatewayEnabled: () => false,
    });
    const getJson = await getRes.json();
    expect(getRes.status).toBe(200);
    expect(getJson.mapping.hostelId).toBe(HOSTEL_A1);
    expect(getJson.mapping.merchantConnected).toBe(true);
    expect(getJson.mapping.receivingAccountConnected).toBe(true);
    expect(getJson.mapping.paymentNotificationsConnected).toBe(true);
    expect(getJson.mapping.payeeVpa).toBe('sunrisehostel@okaxis');
    expect(getJson.mapping).not.toHaveProperty('externalMerchantId');
    expect(getJson.mapping).not.toHaveProperty('externalReceivingAccountId');
    expect(getJson.mapping).not.toHaveProperty('credentialKeyId');
    expect(JSON.stringify(getJson)).not.toContain('merch_sunrise_01');
    expect(JSON.stringify(getJson)).not.toContain('ra_sunrise_01');
    expect(JSON.stringify(getJson)).not.toContain('yp_live_ownerA01.secretvalue1234567890abcdef');

    // HTTP POST /api/owner/payments/youpi-mapping blocks ordinary owners from managing merchant IDs, RA IDs, or keys
    const { POST: mappingRoutePost } = await import('@/app/api/owner/payments/youpi-mapping/route');
    const restrictedOwnerPost = await mappingRoutePost(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-mapping', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostelId: HOSTEL_A1,
          externalMerchantId: 'merch_sunrise_01',
          externalReceivingAccountId: 'ra_sunrise_01',
          apiKey: 'yp_live_ownerA01.secretvalue1234567890abcdef',
        }),
      })
    );
    expect(restrictedOwnerPost.status).toBe(403);

    const crossGetRes = await handleOwnerYoupiMappingGet(
      new NextRequest(
        `https://staykosh-phi.vercel.app/api/owner/payments/youpi-mapping?hostelId=${HOSTEL_B1}`
      ),
      {
        getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
        isGatewayEnabled: () => false,
      }
    );
    expect(crossGetRes.status).toBe(403);
  });

  it('4. Rejects invalid UPI VPA (400), cross-owner merchant binding (409), and duplicate RA across hostels (409)', async () => {
    const db = createInitialDb();
    const client = createMockSupabaseClient(db);

    const invalidVpaReq = new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-mapping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hostelId: HOSTEL_A1,
        externalMerchantId: 'merch_sunrise_01',
        externalReceivingAccountId: 'ra_sunrise_01',
        apiKey: 'yp_live_ownerA01.secretvalue1234567890abcdef',
        webhookSecret: 'whsec_owner_a_webhook_secret_1234567890',
        payeeVpa: 'bad upi vpa@@',
        payeeName: 'Sunrise',
        isActive: true,
      }),
    });
    const badVpaRes = await handleOwnerYoupiMappingUpsert(invalidVpaReq, {
      getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
      getServiceClient: () => client,
      getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
      isGatewayEnabled: () => false,
    });
    expect(badVpaRes.status).toBe(400);

    // Seed HOSTEL_A1 mapping
    const seedRes = await handleOwnerYoupiMappingUpsert(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-mapping', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostelId: HOSTEL_A1,
          externalMerchantId: 'merch_sunrise_01',
          externalReceivingAccountId: 'ra_shared_conflict',
          apiKey: 'yp_live_ownerA01.secretvalue1234567890abcdef',
          webhookSecret: 'whsec_owner_a_webhook_secret_1234567890',
          payeeVpa: 'sunrise@okaxis',
          isActive: true,
        }),
      }),
      {
        getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
        isGatewayEnabled: () => false,
      }
    );
    expect(seedRes.status).toBe(200);

    // Same receiving account on HOSTEL_A2 -> 409 conflict
    const dupRaRes = await handleOwnerYoupiMappingUpsert(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-mapping', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostelId: HOSTEL_A2,
          externalMerchantId: 'merch_sunrise_01',
          externalReceivingAccountId: 'ra_shared_conflict',
          payeeVpa: 'annex@okaxis',
          isActive: true,
        }),
      }),
      {
        getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
        isGatewayEnabled: () => false,
      }
    );
    expect(dupRaRes.status).toBe(409);

    // Cross-owner claiming OWNER_A's merchant ID -> 409 conflict
    const crossMerchantRes = await handleOwnerYoupiMappingUpsert(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-mapping', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostelId: HOSTEL_B1,
          externalMerchantId: 'merch_sunrise_01',
          externalReceivingAccountId: 'ra_other_01',
          apiKey: 'yp_live_ownerB01.secretvalue1234567890abcdef',
          webhookSecret: 'whsec_owner_b_webhook_secret_1234567890',
          payeeVpa: 'crescent@okaxis',
          isActive: true,
        }),
      }),
      {
        getAuthUser: async () => ({ id: OWNER_B, email: 'ownerb@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
        isGatewayEnabled: () => false,
      }
    );
    expect(crossMerchantRes.status).toBe(409);
  });

  it('5. Live configuration verification (/api/owner/payments/youpi-verify) authenticates merchant server-side and syncs VPA safely', async () => {
    const db = createInitialDb();
    db.payment_gateway_merchants.push({
      id: 'm-row-a',
      owner_id: OWNER_A,
      provider: 'youpi',
      external_merchant_id: 'merch_sunrise_01',
      api_key_encrypted: encryptMerchantSecret('yp_live_verify99.secretvalue1234567890abcdef'),
      api_key_id: 'verify99',
      webhook_secret_encrypted: encryptMerchantSecret('whsec_verify_secret_999_1234567890'),
      credential_environment: 'LIVE',
      is_active: true,
    });
    db.payment_gateway_hostel_accounts.push({
      id: 'ha-row-a',
      merchant_id: 'm-row-a',
      gateway_merchant_id: 'm-row-a',
      hostel_id: HOSTEL_A1,
      owner_id: OWNER_A,
      provider: 'youpi',
      external_merchant_id: 'merch_sunrise_01',
      external_receiving_account_id: 'ra_sunrise_01',
      payee_vpa: 'sunrise.new@okaxis',
      payee_name: 'Sunrise Boys Hostel',
      is_active: true,
    });
    const client = createMockSupabaseClient(db);

    const upstreamCalls: Array<{ url: string; method: string; auth?: string | null; merchantKey?: string | null; body?: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      upstreamCalls.push({
        url,
        method: (init?.method || 'GET').toUpperCase(),
        auth: headers.get('authorization'),
        merchantKey: headers.get('x-merchant-key'),
        body: typeof init?.body === 'string' ? init.body : undefined,
      });

      if (url.endsWith('/api/v2/merchant/receiving-accounts/ra_sunrise_01') && (init?.method || 'GET').toUpperCase() === 'PATCH') {
        return new Response(
          JSON.stringify({
            receivingAccount: {
              id: 'ra_sunrise_01',
              merchantId: 'merch_sunrise_01',
              vpa: 'sunrise.new@okaxis',
              payeeName: 'Sunrise Boys Hostel',
              isActive: true,
              paymentMode: 'DIRECT_UPI',
              providerEnvironment: 'LIVE',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/v2/merchant/me')) {
        return new Response(
          JSON.stringify({
            merchant: {
              id: 'merch_sunrise_01',
              name: 'Sunrise Boys Hostel',
              status: 'ACTIVE',
              hasWebhookSecret: true,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/v2/merchant/receiving-accounts/ra_sunrise_01')) {
        return new Response(
          JSON.stringify({
            receivingAccount: {
              id: 'ra_sunrise_01',
              merchantId: 'merch_sunrise_01',
              vpa: 'sunrise.new@okaxis',
              payeeName: 'Sunrise Boys Hostel',
              isActive: true,
              paymentMode: 'DIRECT_UPI',
              providerEnvironment: 'LIVE',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    // Cross-owner verify blocked (403)
    const crossVerifyRes = await handleOwnerYoupiVerifyPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostelId: HOSTEL_A1 }),
      }),
      {
        getAuthUser: async () => ({ id: OWNER_B, email: 'ownerb@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
        isGatewayEnabled: () => false,
      }
    );
    expect(crossVerifyRes.status).toBe(403);

    // Owner A live verify + syncVpa succeeds without ever sending YOUPI_PG_ADMIN_TOKEN
    const verifyRes = await handleOwnerYoupiVerifyPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostelId: HOSTEL_A1, syncVpa: true }),
      }),
      {
        getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
        isGatewayEnabled: () => false,
      }
    );
    expect(verifyRes.status).toBe(200);
    const verifyJson = await verifyRes.json();
    expect(verifyJson.verified).toBe(true);
    expect(verifyJson.checks).toEqual({
      mappingPresent: true,
      upstreamReachable: true,
      merchantActive: true,
      receivingAccountActive: true,
      vpaMatches: true,
      webhookConfigured: true,
    });
    expect(JSON.stringify(verifyJson)).not.toContain('yp_live_verify99.secretvalue1234567890abcdef');
    expect(JSON.stringify(verifyJson)).not.toContain(TEST_YOUPI_ADMIN_TOKEN);
    expect(upstreamCalls.some((c) => c.method === 'PATCH' && c.url.includes('/receiving-accounts/ra_sunrise_01'))).toBe(true);
    expect(upstreamCalls.every((c) => c.auth !== `Bearer ${TEST_YOUPI_ADMIN_TOKEN}`)).toBe(true);
    expect(db.payment_gateway_audit_logs.some((l) => l.action === 'OWNER_YOUPI_CONFIG_VERIFIED')).toBe(true);
  });

  it('6. Restricted platform-admin provisioning (/api/admin/payments/youpi-provision) blocks owners, provisions & encrypts secrets cleanly', async () => {
    const db = createInitialDb();
    const client = createMockSupabaseClient(db);

    const badReq = new NextRequest('https://staykosh-phi.vercel.app/api/admin/payments/youpi-provision', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_YOUPI_ADMIN_TOKEN}`, // Wrong: YouPI admin token != StayKosh platform admin secret
      },
      body: JSON.stringify({ hostelId: HOSTEL_A1, payeeVpa: 'sunrise@okaxis' }),
    });
    expect(isPlatformAdminProvisionAuthorized(badReq)).toBe(false);
    const forbidden = await handleAdminYoupiProvisionPost(badReq, { getServiceClient: () => client });
    expect(forbidden.status).toBe(403);

    const upstreamCalls: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      upstreamCalls.push({
        url,
        body,
        auth: new Headers(init?.headers).get('authorization'),
      });

      if (url.endsWith('/api/v2/health/live')) {
        return new Response(
          JSON.stringify({ status: 'alive', outboxWorker: { workerId: 'worker-test' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.endsWith('/api/v2/health/ready')) {
        return new Response(
          JSON.stringify({ status: 'ready', database: { ok: true, dialect: 'postgres' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.endsWith('/api/v2/ops/metrics')) {
        return new Response(
          JSON.stringify({ status: 'ok', rateLimiter: { backendName: 'redis_rest_shared' }, outbox: { runsTotal: 2 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/api/v2/admin/merchants?limit=')) {
        return new Response(
          JSON.stringify({ count: 1, merchants: [{ id: 'merch_prov_01', name: 'Sunrise Boys Hostel', status: 'ACTIVE', webhookUrl: 'https://staykosh-phi.vercel.app/api/payments/youpi/webhook' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.endsWith('/api/v2/jobs/drain')) {
        return new Response(
          JSON.stringify({ ok: true, summary: { claimed: 0, completed: 0 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.endsWith('/api/v2/admin/merchants')) {
        const metaOwner = (body.metadata as { staykoshOwnerId?: string } | undefined)?.staykoshOwnerId;
        const isOwnerB = metaOwner === OWNER_B;
        return new Response(
          JSON.stringify({
            merchant: { id: isOwnerB ? 'merch_prov_b1' : 'merch_prov_01', name: body.name || 'Hostel' },
            receivingAccount: { id: isOwnerB ? 'ra_prov_b1' : 'ra_prov_01', vpa: body.receivingAccount && (body.receivingAccount as { vpa?: string }).vpa },
            credential: { apiKey: isOwnerB ? 'yp_live_provB001.secretvalue1234567890abcdef' : 'yp_live_prov0001.secretvalue1234567890abcdef' },
            webhookSecret: isOwnerB ? 'whsec_issued_provision_secret_b1_1234567890' : 'whsec_issued_provision_secret_01_1234567890',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.endsWith('/api/v2/admin/merchants/merch_prov_01/receiving-accounts')) {
        return new Response(
          JSON.stringify({
            receivingAccount: { id: 'ra_prov_02', vpa: body.vpa },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ error: 'Unexpected' }), { status: 404 });
    };

    const prov1 = await handleAdminYoupiProvisionPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/admin/payments/youpi-provision', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TEST_PLATFORM_SECRET}`,
        },
        body: JSON.stringify({
          hostelId: HOSTEL_A1,
          payeeVpa: 'sunrise.rent@okicici',
          payeeName: 'Sunrise Boys Hostel',
          environment: 'LIVE',
        }),
      }),
      {
        getServiceClient: () => client,
        fetchImpl: mockFetch,
      }
    );
    expect(prov1.status).toBe(201);
    const prov1Json = await prov1.json();
    expect(prov1Json.provisioned).toBe(true);
    expect(prov1Json.reusedMerchant).toBe(false);
    expect(prov1Json.mapping.externalMerchantId).toBe('merch_prov_01');
    expect(upstreamCalls[0].url).toMatch(/\/api\/v2\/admin\/merchants$/);
    expect(upstreamCalls[0].body.receivingAccount).toMatchObject({
      vpa: 'sunrise.rent@okicici',
      paymentMode: 'DIRECT_UPI',
      providerEnvironment: 'LIVE',
    });
    expect(upstreamCalls[0].body.initialCredential).toMatchObject({
      environment: 'LIVE',
    });
    expect(JSON.stringify(prov1Json)).not.toContain('yp_live_prov0001.secretvalue1234567890abcdef');
    expect(JSON.stringify(prov1Json)).not.toContain('whsec_issued_provision_secret_01_1234567890');
    expect(JSON.stringify(prov1Json)).not.toContain(TEST_YOUPI_ADMIN_TOKEN);
    expect(JSON.stringify(prov1Json)).not.toContain(TEST_PLATFORM_SECRET);
    expect(upstreamCalls[0].auth).toBe(`Bearer ${TEST_YOUPI_ADMIN_TOKEN}`);

    const prov2 = await handleAdminYoupiProvisionPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/admin/payments/youpi-provision', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TEST_PLATFORM_SECRET}`,
        },
        body: JSON.stringify({
          hostelId: HOSTEL_A2,
          payeeVpa: 'annex.rent@okicici',
          payeeName: 'Sunrise Annex',
          environment: 'LIVE',
        }),
      }),
      {
        getServiceClient: () => client,
        fetchImpl: mockFetch,
      }
    );
    expect(prov2.status).toBe(201);
    const prov2Json = await prov2.json();
    expect(prov2Json.reusedMerchant).toBe(true);
    expect(prov2Json.mapping.externalMerchantId).toBe('merch_prov_01');
    expect(prov2Json.mapping.externalReceivingAccountId).toBe('ra_prov_02');
    expect(upstreamCalls[1].url).toMatch(/\/api\/v2\/admin\/merchants\/merch_prov_01\/receiving-accounts$/);
    expect(upstreamCalls[1].body).toMatchObject({
      vpa: 'annex.rent@okicici',
      paymentMode: 'DIRECT_UPI',
      providerEnvironment: 'LIVE',
    });
    expect(db.payment_gateway_audit_logs.filter((l) => l.action === 'ADMIN_PROVISION_YOUPI_HOSTEL')).toHaveLength(2);

    // Duplicate provisioning of HOSTEL_A1 with same UPI is idempotent (no new YouPI API calls!)
    const callCountBeforeReplay = upstreamCalls.length;
    const provReplay = await handleAdminYoupiProvisionPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/admin/payments/youpi-provision', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TEST_PLATFORM_SECRET}`,
        },
        body: JSON.stringify({
          hostelId: HOSTEL_A1,
          payeeVpa: 'sunrise.rent@okicici',
          environment: 'LIVE',
        }),
      }),
      {
        getServiceClient: () => client,
        fetchImpl: mockFetch,
      }
    );
    expect(provReplay.status).toBe(200);
    const provReplayJson = await provReplay.json();
    expect(provReplayJson.idempotentReplay).toBe(true);
    expect(provReplayJson.reusedReceivingAccount).toBe(true);
    expect(upstreamCalls).toHaveLength(callCountBeforeReplay);

    // Provisioning HOSTEL_A1 with a conflicting different VPA returns 409
    const conflictVpaRes = await handleAdminYoupiProvisionPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/admin/payments/youpi-provision', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TEST_PLATFORM_SECRET}`,
        },
        body: JSON.stringify({
          hostelId: HOSTEL_A1,
          payeeVpa: 'different.vpa@okicici',
        }),
      }),
      {
        getServiceClient: () => client,
        fetchImpl: mockFetch,
      }
    );
    expect(conflictVpaRes.status).toBe(409);

    // Auto-lookup verified UPI from payment_methods for HOSTEL_B1 (different owner) without inventing one
    db.payment_methods.push({
      id: 'pm-owner-b',
      hostel_id: HOSTEL_B1,
      owner_id: OWNER_B,
      payment_type: 'upi',
      upi_id: 'crescent.owner@ybl',
      is_active: true,
    });
    const provB = await handleAdminYoupiProvisionPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/admin/payments/youpi-provision', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TEST_PLATFORM_SECRET}`,
        },
        body: JSON.stringify({
          hostelId: HOSTEL_B1,
          environment: 'LIVE',
        }),
      }),
      {
        getServiceClient: () => client,
        fetchImpl: mockFetch,
      }
    );
    expect(provB.status).toBe(201);
    const provBJson = await provB.json();
    expect(provBJson.mapping.payeeVpa).toBe('crescent.owner@ybl');
    expect(provBJson.mapping.externalMerchantId).toBe('merch_prov_b1');

    // Read-only platform-admin ops check verifies YouPI-PG health, Redis, outbox, and merchants without exposing secrets
    const opsRes = await handleAdminYoupiProvisionPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/admin/payments/youpi-provision', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TEST_PLATFORM_SECRET}`,
        },
        body: JSON.stringify({ action: 'verify_ops', drainOutbox: true }),
      }),
      {
        getServiceClient: () => client,
        fetchImpl: mockFetch,
      }
    );
    expect(opsRes.status).toBe(200);
    const opsJson = await opsRes.json();
    expect(opsJson.ok).toBe(true);
    expect(opsJson.opsMetrics.rateLimiter.backendName).toBe('redis_rest_shared');
    expect(opsJson.drainResult.ok).toBe(true);
    expect(JSON.stringify(opsJson)).not.toContain(TEST_YOUPI_ADMIN_TOKEN);
  });

  it('7. Student Pay Online eligibility reflects hostel mapping while PAYMENT_GATEWAY_ENABLED=false keeps payments blocked', async () => {
    const db = createInitialDb();
    const client = createMockSupabaseClient(db);

    const beforeRes = await handleYoupiStudentOrdersGet(
      new NextRequest('https://staykosh-phi.vercel.app/api/payments/youpi/orders'),
      {
        getAuthUser: async () => ({ id: STU_USER_A, email: 'student@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
        isGatewayEnabled: () => false,
      }
    );
    const beforeJson = await beforeRes.json();
    expect(beforeRes.status).toBe(200);
    expect(beforeJson.hostelReady).toBe(false);
    expect(beforeJson.gatewayEnabled).toBe(false);

    const seedTest7Res = await handleOwnerYoupiMappingUpsert(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-mapping', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostelId: HOSTEL_A1,
          externalMerchantId: 'merch_sunrise_01',
          externalReceivingAccountId: 'ra_sunrise_01',
          apiKey: 'yp_live_ownerA01.secretvalue1234567890abcdef',
          webhookSecret: 'whsec_owner_a_webhook_secret_1234567890',
          payeeVpa: 'sunrisehostel@okaxis',
          isActive: true,
        }),
      }),
      {
        getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
        isGatewayEnabled: () => false,
      }
    );
    expect(seedTest7Res.status).toBe(200);

    const afterRes = await handleYoupiStudentOrdersGet(
      new NextRequest('https://staykosh-phi.vercel.app/api/payments/youpi/orders'),
      {
        getAuthUser: async () => ({ id: STU_USER_A, email: 'student@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
        isGatewayEnabled: () => false,
      }
    );
    const afterJson = await afterRes.json();
    expect(afterRes.status).toBe(200);
    expect(afterJson.hostelReady).toBe(true);
    expect(afterJson.gatewayEnabled).toBe(false);

    // Attempting to create an online payment while PAYMENT_GATEWAY_ENABLED=false must still fail closed with 503
    const createOrderRes = await handleYoupiCreateOrder(
      new NextRequest('https://staykosh-phi.vercel.app/api/payments/youpi/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ feeId: FEE_RENT_A1 }),
      }),
      {
        getAuthUser: async () => ({ id: STU_USER_A, email: 'student@staykosh.test' }),
        getServiceClient: () => client,
        isGatewayEnabled: () => false,
      }
    );
    expect(createOrderRes.status).toBe(503);
    expect(db.electricity_queries_count).toBe(0);
  });

  it('8 & 9. Verifies owner UI navigation links, manual UPI preservation, zero client secret exposure, and electricity billing isolation', () => {
    const repoRoot = process.cwd();
    const ownerShell = fs.readFileSync(path.join(repoRoot, 'components/owner/owner-shell.tsx'), 'utf8');
    const ownerDashboard = fs.readFileSync(path.join(repoRoot, 'app/owner/dashboard/page.tsx'), 'utf8');
    const ownerSettings = fs.readFileSync(path.join(repoRoot, 'app/owner/settings/page.tsx'), 'utf8');
    const ownerPayments = fs.readFileSync(path.join(repoRoot, 'app/owner/payments/page.tsx'), 'utf8');
    const paymentMethodsPage = fs.readFileSync(path.join(repoRoot, 'app/owner/settings/payment-methods/page.tsx'), 'utf8');
    const setupSection = fs.readFileSync(path.join(repoRoot, 'components/owner/YoupiGatewaySetupSection.tsx'), 'utf8');

    expect(ownerShell).toContain('/owner/settings/payment-methods#youpi-gateway');
    expect(ownerDashboard).toContain('Online UPI Gateway – YouPI-PG');
    expect(ownerSettings).toContain('Online UPI Gateway – YouPI-PG');
    expect(ownerPayments).toContain('Online UPI Gateway – YouPI-PG');
    expect(paymentMethodsPage).toContain('id="youpi-gateway"');
    expect(paymentMethodsPage).toContain('YoupiGatewaySetupSection');

    // Manual UPI payment methods workflow remains intact on payment-methods page
    expect(paymentMethodsPage).toContain('payment_methods');
    expect(paymentMethodsPage).toContain("payment_type: 'upi'");

    // Zero privileged secrets/admin tokens referenced in any browser component or owner page
    for (const clientSource of [ownerShell, ownerDashboard, ownerSettings, ownerPayments, paymentMethodsPage, setupSection]) {
      expect(clientSource).not.toContain('YOUPI_PG_ADMIN_TOKEN');
      expect(clientSource).not.toContain('STAYKOSH_PLATFORM_ADMIN_SECRET');
      expect(clientSource).not.toContain('PAYMENT_CREDENTIALS_ENCRYPTION_KEY');
      expect(clientSource).not.toContain('PAYMENT_GATEWAY_CREDENTIALS_KEY');
      expect(clientSource).not.toContain('student_electricity_charges');
    }

    // YoupiGatewaySetupSection uses active sonner toast (mounted in app/layout.tsx), not unmounted react-hot-toast
    expect(setupSection).toContain("from 'sonner'");
    expect(setupSection).not.toContain("from 'react-hot-toast'");
  });

  it('10. Verify Configuration UI renders active sonner toast, loading indicator, prevents duplicate clicks, refreshes saved state, and persists across reload', async () => {
    let verifyCompleted = false;
    let resolveVerify!: (res: Response) => void;
    let mappingGetCount = 0;
    let verifyPostCount = 0;

    const baseMapping = {
      hostelId: HOSTEL_A1,
      hostelName: 'Blue Sky',
      configured: true,
      merchantConnected: true,
      receivingAccountConnected: true,
      paymentNotificationsConnected: true,
      paymentMethodId: null,
      payeeVpa: 'bluesky@ybl',
      payeeName: 'Blue Sky',
      credentialEnvironment: 'LIVE' as const,
      isActive: true,
      updatedAt: '2026-12-08T14:20:24.000Z',
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/api/payments/youpi/config') && method === 'GET') {
        return new Response(
          JSON.stringify({
            enabled: false,
            provider: 'youpi',
            mode: 'disabled',
            youpiConfigured: true,
            encryptionConfigured: true,
            statementImportConfigured: true,
            hostelConfigured: true,
            schemaReady: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/api/owner/payments/youpi-mapping') && method === 'GET') {
        mappingGetCount += 1;
        return new Response(
          JSON.stringify({
            mapping: {
              ...baseMapping,
              lastVerification: verifyCompleted
                ? {
                    verified: true,
                    checkedAt: '2026-12-08T14:28:06.000Z',
                    status: 'VERIFIED',
                    summary: 'Hostel YouPI-PG configuration verified & ready (awaiting platform PAYMENT_GATEWAY_ENABLED activation).',
                    checks: {
                      mappingPresent: true,
                      upstreamReachable: true,
                      merchantActive: true,
                      receivingAccountActive: true,
                      vpaMatches: true,
                      webhookConfigured: true,
                    },
                  }
                : null,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/api/owner/payments/youpi-observers') && method === 'GET') {
        return new Response(
          JSON.stringify({
            upstreamReachable: true,
            receivingAccount: { paymentMode: 'DIRECT_UPI', providerEnvironment: 'LIVE' },
            gmail: null,
            android: { devices: [] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/api/owner/payments/youpi-verify') && method === 'POST') {
        verifyPostCount += 1;
        return new Promise<Response>((resolve) => {
          resolveVerify = resolve;
        });
      }

      return new Response(JSON.stringify({ error: 'Unexpected call' }), { status: 404 });
    });

    render(
      <>
        <Toaster position="top-right" />
        <YoupiGatewaySetupSection
          hostels={[{ id: HOSTEL_A1, name: 'Blue Sky' }]}
          selectedHostelId={HOSTEL_A1}
          paymentMethods={[]}
        />
      </>
    );

    const verifyBtn = await screen.findByRole('button', { name: /^Verify Configuration$/i });
    expect(verifyBtn).toBeEnabled();
    expect(mappingGetCount).toBe(1);

    // Trigger duplicate rapid clicks before state settles
    fireEvent.click(verifyBtn);
    fireEvent.click(verifyBtn);

    await waitFor(() => {
      expect(screen.getByTestId('youpi-verification-loading')).toBeInTheDocument();
    });
    expect(verifyPostCount).toBe(1);
    expect(screen.getByRole('button', { name: /Verifying\.\.\./i })).toBeDisabled();

    verifyCompleted = true;
    resolveVerify(
      new Response(
        JSON.stringify({
          verified: true,
          checkedAt: '2026-12-08T14:28:06.000Z',
          hostelId: HOSTEL_A1,
          hostelReady: true,
          gatewayEnabled: false,
          checks: {
            mappingPresent: true,
            upstreamReachable: true,
            merchantActive: true,
            receivingAccountActive: true,
            vpaMatches: true,
            webhookConfigured: true,
          },
          receivingAccount: {
            vpa: 'bluesky@ybl',
            payeeName: 'Blue Sky',
            isActive: true,
            paymentMode: 'DIRECT_UPI',
            providerEnvironment: 'LIVE',
          },
          warnings: ['Platform PAYMENT_GATEWAY_ENABLED is currently false (safe pre-activation mode).'],
          summary: 'Hostel YouPI-PG configuration verified & ready (awaiting platform PAYMENT_GATEWAY_ENABLED activation).',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const resultPanel = await screen.findByTestId('youpi-verification-result');
    expect(resultPanel).toHaveTextContent(/Hostel YouPI-PG configuration verified & ready/i);
    expect(resultPanel).toHaveTextContent(/YouPI VPA: bluesky@ybl/i);
    expect(resultPanel.textContent).not.toContain('merch_blue_sky_01');
    expect(resultPanel.textContent).not.toContain('ra_blue_sky_01');

    // Active app Sonner <Toaster /> receives and renders real visible toast feedback in the DOM
    await waitFor(() => {
      const toastEl = document.querySelector('[data-sonner-toast]');
      expect(toastEl?.textContent || '').toMatch(/Hostel YouPI-PG configuration verified & ready/i);
    });

    // Refreshes saved state cleanly after success
    await waitFor(() => {
      expect(mappingGetCount).toBe(2);
    });
    expect(screen.getByText(/^Verified$/i)).toBeInTheDocument();

    // Re-mounting (page reload) preserves saved verification status from youpi-mapping
    cleanup();
    render(
      <YoupiGatewaySetupSection
        hostels={[{ id: HOSTEL_A1, name: 'Blue Sky' }]}
        selectedHostelId={HOSTEL_A1}
        paymentMethods={[]}
      />
    );
    expect(await screen.findByText(/^Verified$/i)).toBeInTheDocument();
    expect(await screen.findByTestId('youpi-verification-result')).toHaveTextContent(
      /Hostel YouPI-PG configuration verified & ready/i
    );
  });

  it('11. Verify Configuration UI handles HTTP 400/503 errors with checks, timeouts, and network failures cleanly', async () => {
    let scenario: 'error_with_checks' | 'timeout' | 'network' = 'error_with_checks';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/api/payments/youpi/config')) {
        return new Response(
          JSON.stringify({ enabled: false, provider: 'youpi', mode: 'disabled', youpiConfigured: true, encryptionConfigured: true, schemaReady: true }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/owner/payments/youpi-mapping')) {
        return new Response(
          JSON.stringify({
            mapping: {
              hostelId: HOSTEL_A1,
              configured: true,
              merchantConnected: true,
              receivingAccountConnected: true,
              paymentNotificationsConnected: true,
              payeeVpa: 'hostel@ybl',
              payeeName: 'Hostel',
              credentialEnvironment: 'LIVE',
              isActive: true,
              updatedAt: '2026-12-08T10:00:00Z',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/owner/payments/youpi-observers')) {
        return new Response(JSON.stringify({ upstreamReachable: true, receivingAccount: null, gmail: null, android: { devices: [] } }), { status: 200 });
      }
      if (url.includes('/api/owner/payments/youpi-verify') && method === 'POST') {
        if (scenario === 'error_with_checks') {
          return new Response(
            JSON.stringify({
              verified: false,
              checkedAt: '2026-12-08T15:00:00.000Z',
              error: 'YouPI-PG merchant webhookUrl is missing; webhooks cannot deliver to StayKosh.',
              checks: {
                mappingPresent: true,
                upstreamReachable: true,
                merchantActive: true,
                receivingAccountActive: true,
                vpaMatches: true,
                webhookConfigured: false,
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (scenario === 'timeout') {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        }
        throw new TypeError('Failed to fetch');
      }
      return new Response(JSON.stringify({ error: 'Unexpected' }), { status: 404 });
    });

    render(
      <YoupiGatewaySetupSection
        hostels={[{ id: HOSTEL_A1, name: 'Blue Sky' }]}
        selectedHostelId={HOSTEL_A1}
        paymentMethods={[]}
      />
    );

    const verifyBtn = await screen.findByRole('button', { name: /^Verify Configuration$/i });

    // A: HTTP 400 payload with checks & error (no summary field) displays error visibly
    fireEvent.click(verifyBtn);
    expect(await screen.findByTestId('youpi-verification-result')).toHaveTextContent(
      /webhookUrl is missing/i
    );
    expect(screen.getByText(/Incomplete/i)).toBeInTheDocument();

    // B: Timeout error displays clear timeout feedback and re-enables button
    scenario = 'timeout';
    fireEvent.click(verifyBtn);
    await waitFor(() => {
      expect(screen.getByTestId('youpi-verification-result')).toHaveTextContent(/timed out/i);
    });
    expect(verifyBtn).toBeEnabled();

    // C: Network failure displays clear network message and allows retry
    scenario = 'network';
    fireEvent.click(verifyBtn);
    await waitFor(() => {
      expect(screen.getByTestId('youpi-verification-result')).toHaveTextContent(/Network error/i);
    });
    expect(verifyBtn).toBeEnabled();
  });

  it('12. Backend verify checks merchant status, receiving-account ownership, VPA match, webhookUrl readiness, persists audit status safely without raw ID leaks', async () => {
    const db = createInitialDb();
    db.payment_gateway_merchants.push({
      id: 'm-row-sec',
      owner_id: OWNER_A,
      provider: 'youpi',
      external_merchant_id: 'merch_blue_sec',
      api_key_encrypted: encryptMerchantSecret('yp_live_sec01.secretvalue1234567890abcdef'),
      api_key_id: 'sec01',
      webhook_secret_encrypted: encryptMerchantSecret('whsec_sec_secret_999_1234567890'),
      credential_environment: 'LIVE',
      is_active: true,
    });
    db.payment_gateway_hostel_accounts.push({
      id: 'ha-row-sec',
      merchant_id: 'm-row-sec',
      gateway_merchant_id: 'm-row-sec',
      hostel_id: HOSTEL_A1,
      owner_id: OWNER_A,
      provider: 'youpi',
      external_merchant_id: 'merch_blue_sec',
      external_receiving_account_id: 'ra_blue_sec',
      payee_vpa: '9257266461@ybl',
      payee_name: 'Blue Sky',
      is_active: true,
    });
    const client = createMockSupabaseClient(db);

    let mode: 'healthy' | 'bad_webhook_url' | 'wrong_owner_ra' | 'timeout' = 'bad_webhook_url';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (mode === 'timeout') {
        throw new DOMException('timeout', 'TimeoutError');
      }
      if (url.endsWith('/api/v2/merchant/me')) {
        return new Response(
          JSON.stringify({
            merchant: {
              id: 'merch_blue_sec',
              name: 'Blue Sky',
              status: 'ACTIVE',
              hasWebhookSecret: true,
              webhookUrl:
                mode === 'bad_webhook_url'
                  ? ''
                  : 'https://staykosh-phi.vercel.app/api/payments/youpi/webhook',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/v2/merchant/receiving-accounts/ra_blue_sec')) {
        return new Response(
          JSON.stringify({
            receivingAccount: {
              id: 'ra_blue_sec',
              merchantId: mode === 'wrong_owner_ra' ? 'merch_other_owner' : 'merch_blue_sec',
              vpa: '9257266461@ybl',
              payeeName: 'Blue Sky',
              isActive: true,
              paymentMode: 'DIRECT_UPI',
              providerEnvironment: 'LIVE',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    // Missing webhookUrl fails webhookConfigured check honestly
    const badWhRes = await handleOwnerYoupiVerifyPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostelId: HOSTEL_A1 }),
      }),
      {
        getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
        isGatewayEnabled: () => false,
      }
    );
    expect(badWhRes.status).toBe(200);
    const badWhJson = await badWhRes.json();
    expect(badWhJson.verified).toBe(false);
    expect(badWhJson.checks.webhookConfigured).toBe(false);
    expect(badWhJson.error).toMatch(/webhookUrl/i);

    // Cross-merchant receiving account fails receivingAccountActive
    mode = 'wrong_owner_ra';
    const badRaRes = await handleOwnerYoupiVerifyPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostelId: HOSTEL_A1 }),
      }),
      {
        getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
        isGatewayEnabled: () => false,
      }
    );
    const badRaJson = await badRaRes.json();
    expect(badRaJson.verified).toBe(false);
    expect(badRaJson.checks.receivingAccountActive).toBe(false);

    // Upstream timeout returns structured HTTP 504 JSON & marks BOTH merchantActive & webhookConfigured false
    mode = 'timeout';
    const timeoutRes = await handleOwnerYoupiVerifyPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostelId: HOSTEL_A1 }),
      }),
      {
        getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
        isGatewayEnabled: () => false,
      }
    );
    expect(timeoutRes.status).toBe(504);
    const timeoutJson = await timeoutRes.json();
    expect(timeoutJson.verified).toBe(false);
    expect(timeoutJson.checks.upstreamReachable).toBe(false);
    expect(timeoutJson.checks.merchantActive).toBe(false);
    expect(timeoutJson.checks.webhookConfigured).toBe(false);

    // Healthy verification passes cleanly without exposing secrets or unnecessary receivingAccount/merchant IDs
    mode = 'healthy';
    const okRes = await handleOwnerYoupiVerifyPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostelId: HOSTEL_A1 }),
      }),
      {
        getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
        isGatewayEnabled: () => false,
      }
    );
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.verified).toBe(true);
    expect(okJson.checks).toEqual({
      mappingPresent: true,
      upstreamReachable: true,
      merchantActive: true,
      receivingAccountActive: true,
      vpaMatches: true,
      webhookConfigured: true,
    });
    expect(okJson.receivingAccount).not.toHaveProperty('id');
    expect(JSON.stringify(okJson)).not.toContain('merch_blue_sec');
    expect(JSON.stringify(okJson)).not.toContain('ra_blue_sec');
    expect(JSON.stringify(okJson)).not.toContain('yp_live_sec01');
    expect(JSON.stringify(okJson)).not.toContain('whsec_sec_secret');

    // Subsequent GET /api/owner/payments/youpi-mapping hydrates persisted redacted lastVerification without IDs in details
    const mapGetRes = await handleOwnerYoupiMappingGet(
      new NextRequest(`https://staykosh-phi.vercel.app/api/owner/payments/youpi-mapping?hostelId=${HOSTEL_A1}`),
      {
        getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
        getServiceClient: () => client,
      }
    );
    expect(mapGetRes.status).toBe(200);
    const mapGetJson = await mapGetRes.json();
    expect(mapGetJson.mapping.lastVerification).toMatchObject({
      verified: true,
      status: 'VERIFIED',
      checks: {
        merchantActive: true,
        receivingAccountActive: true,
        vpaMatches: true,
        webhookConfigured: true,
      },
    });
    expect(JSON.stringify(mapGetJson.mapping.lastVerification)).not.toContain('merch_blue_sec');
    expect(JSON.stringify(mapGetJson.mapping.lastVerification)).not.toContain('ra_blue_sec');
  });

  it('11. SANDBOX provisioning preserves SANDBOX environment and DIRECT_UPI across initial and reused merchant paths', async () => {
    const db = createInitialDb();
    const client = createMockSupabaseClient(db);
    const upstreamCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      upstreamCalls.push({ url, body });
      if (url.endsWith('/api/v2/admin/merchants')) {
        return new Response(
          JSON.stringify({
            merchant: { id: 'merch_sbx_01', name: body.name || 'Sandbox Hostel' },
            receivingAccount: { id: 'ra_sbx_01', vpa: (body.receivingAccount as { vpa?: string })?.vpa },
            credential: { apiKey: 'yp_test_sbx0001.secretvalue1234567890abcdef' },
            webhookSecret: 'whsec_sbx_provision_secret_01_1234567890',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/v2/admin/merchants/merch_sbx_01/receiving-accounts')) {
        return new Response(
          JSON.stringify({ receivingAccount: { id: 'ra_sbx_02', vpa: body.vpa } }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: 'Unexpected' }), { status: 404 });
    };

    const sbx1 = await handleAdminYoupiProvisionPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/admin/payments/youpi-provision', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TEST_PLATFORM_SECRET}`,
        },
        body: JSON.stringify({
          hostelId: HOSTEL_A1,
          payeeVpa: 'sandbox.a1@okicici',
          environment: 'SANDBOX',
        }),
      }),
      { getServiceClient: () => client, fetchImpl: mockFetch }
    );
    expect(sbx1.status).toBe(201);
    expect(upstreamCalls[0].body.receivingAccount).toMatchObject({
      paymentMode: 'DIRECT_UPI',
      providerEnvironment: 'SANDBOX',
    });
    expect(upstreamCalls[0].body.initialCredential).toMatchObject({
      environment: 'TEST',
    });

    const sbx2 = await handleAdminYoupiProvisionPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/admin/payments/youpi-provision', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TEST_PLATFORM_SECRET}`,
        },
        body: JSON.stringify({
          hostelId: HOSTEL_A2,
          payeeVpa: 'sandbox.a2@okicici',
          environment: 'SANDBOX',
        }),
      }),
      { getServiceClient: () => client, fetchImpl: mockFetch }
    );
    expect(sbx2.status).toBe(201);
    expect(upstreamCalls[1].body).toMatchObject({
      paymentMode: 'DIRECT_UPI',
      providerEnvironment: 'SANDBOX',
    });
  });

  it('12. Owner observer API redacts internal merchantId, receivingAccountId, and secrets from gmail.connection and android.devices', async () => {
    const db = createInitialDb();
    const client = createMockSupabaseClient(db);
    const merchId = 'merch_obs_redacted_01';
    const raId = 'ra_obs_redacted_01';
    const apiKey = 'yp_live_obs01.secretkeyvalue1234567890abcdef';
    const whSecret = 'whsec_obs_secret_value_1234567890abcdef';

    db.payment_gateway_merchants.push({
      id: 'gm-obs-1',
      owner_id: OWNER_A,
      provider: 'youpi',
      external_merchant_id: merchId,
      api_key_encrypted: encryptMerchantSecret(apiKey),
      webhook_secret_encrypted: encryptMerchantSecret(whSecret),
      credential_key_id: 'yp_live_obs01',
      credential_environment: 'LIVE',
      is_active: true,
    });
    db.payment_gateway_hostel_accounts.push({
      id: 'ha-obs-1',
      hostel_id: HOSTEL_A1,
      owner_id: OWNER_A,
      gateway_merchant_id: 'gm-obs-1',
      provider: 'youpi',
      external_merchant_id: merchId,
      external_receiving_account_id: raId,
      payee_vpa: 'blue.sky@ybl',
      payee_name: 'Blue Sky',
      is_active: true,
      updated_at: '2026-12-13T10:00:00.000Z',
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(`/api/v2/merchant/receiving-accounts/${raId}`)) {
        return new Response(
          JSON.stringify({
            receivingAccount: {
              id: raId,
              merchantId: merchId,
              vpa: 'blue.sky@ybl',
              payeeName: 'Blue Sky',
              isActive: true,
              paymentMode: 'DIRECT_UPI',
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/v2/merchant/observers/gmail/status')) {
        return new Response(
          JSON.stringify({
            oauthConfigured: true,
            disclosures: { complianceNote: 'Restricted read-only bank alert scope.' },
            connection: {
              id: 'gconn_internal_1',
              merchantId: merchId,
              receivingAccountId: raId,
              oauthStatus: 'CONNECTED',
              hasRefreshToken: true,
              isEnabled: true,
              connectedEmail: 'owner.bluesky@gmail.com',
              scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
              lastPolledAt: '2026-12-13T11:00:00.000Z',
              lastObservationAt: '2026-12-13T11:05:00.000Z',
              emailsObservedCount: 7,
              consecutiveErrors: 0,
              encryptedRefreshToken: 'secret_refresh_token_leak',
              credentialKeyId: 'yp_live_obs01',
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/v2/merchant/observers/android/devices')) {
        return new Response(
          JSON.stringify({
            count: 1,
            compliance: 'NotificationListenerService only',
            devices: [
              {
                id: 'dev_companion_1',
                merchantId: merchId,
                receivingAccountId: raId,
                deviceName: 'Warden Pixel',
                deviceModel: 'Pixel 7',
                captureMode: 'NOTIFICATION_LISTENER',
                appFlavor: 'PLAY_STORE',
                isActive: true,
                messagesObservedCount: 3,
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ error: 'Unexpected' }), { status: 404 });
    }));

    const obsRes = await handleOwnerYoupiObserversGet(
      new NextRequest(`https://staykosh-phi.vercel.app/api/owner/payments/youpi-observers?hostelId=${HOSTEL_A1}`),
      {
        getAuthUser: async () => ({ id: OWNER_A, email: 'ownera@staykosh.test' }),
        getServiceClient: () => client,
        getBaseUrl: () => 'https://youpi-pg-api-fh0c.onrender.com',
      }
    );
    expect(obsRes.status).toBe(200);
    const rawBody = await obsRes.text();
    const obsJson = JSON.parse(rawBody);

    // Legitimate connection status, scopes, and readiness are preserved
    expect(obsJson.gmail.oauthConfigured).toBe(true);
    expect(obsJson.gmail.disclosures.complianceNote).toContain('Restricted read-only');
    expect(obsJson.gmail.connection).toMatchObject({
      oauthStatus: 'CONNECTED',
      hasRefreshToken: true,
      isEnabled: true,
      connectedEmail: 'owner.bluesky@gmail.com',
      scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      emailsObservedCount: 7,
      consecutiveErrors: 0,
    });
    expect(obsJson.android.devices[0]).toMatchObject({
      id: 'dev_companion_1',
      deviceName: 'Warden Pixel',
      captureMode: 'NOTIFICATION_LISTENER',
      isActive: true,
    });

    // Sensitive identifiers and secrets are strictly absent
    expect(obsJson.gmail.connection).not.toHaveProperty('merchantId');
    expect(obsJson.gmail.connection).not.toHaveProperty('receivingAccountId');
    expect(obsJson.gmail.connection).not.toHaveProperty('id');
    expect(obsJson.gmail.connection).not.toHaveProperty('credentialKeyId');
    expect(obsJson.gmail.connection).not.toHaveProperty('encryptedRefreshToken');
    expect(obsJson.android.devices[0]).not.toHaveProperty('merchantId');
    expect(obsJson.android.devices[0]).not.toHaveProperty('receivingAccountId');
    expect(rawBody).not.toContain(merchId);
    expect(rawBody).not.toContain(raId);
    expect(rawBody).not.toContain(apiKey);
    expect(rawBody).not.toContain(whSecret);
    expect(rawBody).not.toContain(TEST_YOUPI_ADMIN_TOKEN);
    expect(rawBody).not.toContain('yp_live_obs01');
    expect(rawBody).not.toContain('secret_refresh_token_leak');
  });

  it('13. Reconciliation panel separates platform gateway switch, hostel activation, and merchant verification without contradictory Active labels', async () => {
    let gatewayEnabledFlag = false;
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(
        JSON.stringify({
          gatewayEnabled: gatewayEnabledFlag,
          youpiConfigured: gatewayEnabledFlag,
          statementImportConfigured: gatewayEnabledFlag,
          schemaReady: true,
          hostelMappings: [
            {
              hostelId: HOSTEL_A1,
              hostelName: 'Blue Sky',
              configured: true,
              merchantConnected: true,
              receivingAccountConnected: true,
              paymentNotificationsConnected: true,
              payeeVpa: '9257266461@ybl',
              payeeName: 'Blue Sky',
              credentialEnvironment: 'LIVE',
              isActive: true,
              updatedAt: '2026-12-13T10:00:00.000Z',
              lastVerification: {
                verified: true,
                checkedAt: '2026-12-13T10:05:00.000Z',
                status: 'VERIFIED',
              },
            },
            {
              hostelId: HOSTEL_A2,
              hostelName: 'Blue Sky Annex',
              configured: false,
              merchantConnected: true,
              receivingAccountConnected: true,
              paymentNotificationsConnected: false,
              payeeVpa: 'annex@ybl',
              payeeName: 'Annex',
              credentialEnvironment: 'LIVE',
              isActive: false,
              updatedAt: '2026-12-13T10:00:00.000Z',
              lastVerification: null,
            },
          ],
          summary: {
            totalGatewayOrders: 0,
            openPendingCount: 0,
            uncertainHoldCount: 0,
            manualReviewCount: 0,
            reconciledCount: 0,
            refundCount: 0,
            failedExpiredCancelledCount: 0,
            reconciledTotalPaise: '0',
            reconciledTotalRupees: '0.00',
            pendingOrHeldTotalPaise: '0',
            pendingOrHeldTotalRupees: '0.00',
          },
          transactions: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ));

    const { rerender } = render(
      <OwnerYoupiReconciliationPanel
        hostels={[
          { id: HOSTEL_A1, name: 'Blue Sky' },
          { id: HOSTEL_A2, name: 'Blue Sky Annex' },
        ]}
        selectedHostelId={HOSTEL_A1}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('youpi-platform-gateway-badge')).toHaveTextContent('Platform Gateway: Disabled');
    });
    expect(screen.getByTestId('youpi-platform-disabled-notice')).toHaveTextContent(/Online Checkout Disabled/i);
    expect(screen.getByTestId(`hostel-activation-badge-${HOSTEL_A1}`)).toHaveTextContent('Hostel Activation: Enabled');
    expect(screen.getByTestId(`hostel-verification-badge-${HOSTEL_A1}`)).toHaveTextContent('Merchant: Verified');
    expect(screen.getByTestId(`hostel-checkout-badge-${HOSTEL_A1}`)).toHaveTextContent(
      'Online Checkout: Off (Global Switch Disabled)'
    );
    expect(screen.getByTestId(`hostel-activation-badge-${HOSTEL_A2}`)).toHaveTextContent('Hostel Activation: Disabled');
    expect(screen.getByTestId(`hostel-verification-badge-${HOSTEL_A2}`)).toHaveTextContent(
      'Merchant: Pending Verification'
    );
    expect(document.body.textContent).not.toMatch(/Gateway Active|YouPI Active|Online Checkout: Enabled/i);

    gatewayEnabledFlag = true;
    rerender(
      <OwnerYoupiReconciliationPanel
        hostels={[
          { id: HOSTEL_A1, name: 'Blue Sky' },
          { id: HOSTEL_A2, name: 'Blue Sky Annex' },
        ]}
        selectedHostelId={HOSTEL_A2}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('youpi-platform-gateway-badge')).toHaveTextContent('Platform Gateway: Enabled');
    });
    expect(screen.getByTestId(`hostel-checkout-badge-${HOSTEL_A1}`)).toHaveTextContent('Online Checkout: Enabled');
    expect(screen.getByTestId(`hostel-checkout-badge-${HOSTEL_A2}`)).toHaveTextContent(
      'Online Checkout: Off (Hostel Disabled)'
    );
  });
});
