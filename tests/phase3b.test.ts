/**
 * Phase 3B Tests — Mobile Bearer Authentication
 *
 * Requirements covered:
 * 1. Existing cookie authentication still works
 * 2. Valid Bearer authentication works
 * 3. Missing authentication is rejected
 * 4. Invalid Bearer token is rejected
 * 5. Payment authorization cannot be bypassed with client-supplied IDs
 * 6. Electricity reading authorization cannot be bypassed
 * 7. Client-supplied owner/user/student identity cannot override authenticated identity
 *
 * Plus architectural contract verification:
 * - lib/supabase/server.ts exports & implementations
 * - API route integration
 * - Webhook route preserved
 * - Zero migrations created
 */

import { describe, it, expect, vi } from 'vitest';
import { createHmac } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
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
import type { PaymentGatewayAdapter } from '@/lib/payments/types';

const ROOT = path.resolve(__dirname, '..');

describe('Phase 3B — Mobile Bearer Authentication', () => {

  // ══════════════════════════════════════════════════════════════════════
  // Section A: Architecture & Contract Verification
  // ══════════════════════════════════════════════════════════════════════

  describe('Contract: lib/supabase/server.ts exports and implementation', () => {
    const serverPath = path.join(ROOT, 'lib', 'supabase', 'server.ts');
    let serverContent: string;

    it('lib/supabase/server.ts exists', () => {
      expect(fs.existsSync(serverPath)).toBe(true);
      serverContent = fs.readFileSync(serverPath, 'utf-8');
    });

    it('exports createClient function that accepts optional NextRequest', () => {
      serverContent = fs.readFileSync(serverPath, 'utf-8');
      expect(serverContent).toMatch(/export\s+function\s+createClient\s*\(\s*req\?\s*:\s*NextRequest\s*\)/);
    });

    it('exports createClientFromRequest function for explicit mobile caller use', () => {
      serverContent = fs.readFileSync(serverPath, 'utf-8');
      expect(serverContent).toContain('export function createClientFromRequest');
    });

    it('imports NextRequest type from next/server', () => {
      serverContent = fs.readFileSync(serverPath, 'utf-8');
      expect(serverContent).toMatch(/import\s+.*NextRequest.*from\s+['"]next\/server['"]/);
    });

    it('detects Authorization: Bearer <token> in request headers', () => {
      serverContent = fs.readFileSync(serverPath, 'utf-8');
      expect(serverContent).toContain("get('authorization')");
      expect(serverContent).toMatch(/bearer\s/i);
    });

    it('instantiates @supabase/supabase-js client with global Authorization header for Bearer tokens', () => {
      serverContent = fs.readFileSync(serverPath, 'utf-8');
      expect(serverContent).toContain('createSupabaseClient(supabaseUrl, supabaseKey');
      expect(serverContent).toContain('global:');
      expect(serverContent).toContain('Authorization:');
      expect(serverContent).toMatch(/`Bearer \$\{token\}`/);
    });

    it('falls back to cookie-based SSR client when no Bearer token is present', () => {
      serverContent = fs.readFileSync(serverPath, 'utf-8');
      expect(serverContent).toContain('createSsrServerClient');
      expect(serverContent).toContain('cookies()');
    });

    it('does not log or leak tokens to console or output', () => {
      serverContent = fs.readFileSync(serverPath, 'utf-8');
      const createClientBody = serverContent.split('export function createClient')[1]?.split('export function createClientFromRequest')[0];
      expect(createClientBody).not.toMatch(/console\.(log|info|debug)\s*\(/);
    });

    it('still exports supabaseServer for service-role operations', () => {
      serverContent = fs.readFileSync(serverPath, 'utf-8');
      expect(serverContent).toContain('export const supabaseServer');
    });
  });

  describe('Contract: Route Integration', () => {
    const handlersContent = fs.readFileSync(path.join(ROOT, 'lib', 'payments', 'handlers.ts'), 'utf-8');
    const serviceClientContent = fs.readFileSync(path.join(ROOT, 'lib', 'payments', 'service-client.ts'), 'utf-8');

    it('app/api/payments/create-order delegates to handleCreateOrder which passes req to createClient(req)', () => {
      const routeContent = fs.readFileSync(path.join(ROOT, 'app', 'api', 'payments', 'create-order', 'route.ts'), 'utf-8');
      expect(routeContent).toContain('handleCreateOrder(req)');
      expect(handlersContent).toMatch(/createClient\s*\(\s*req\s*\)/);
    });

    it('app/api/payments/verify delegates to handleVerifyPayment which passes req to createClient(req)', () => {
      const routeContent = fs.readFileSync(path.join(ROOT, 'app', 'api', 'payments', 'verify', 'route.ts'), 'utf-8');
      expect(routeContent).toContain('handleVerifyPayment(req)');
      expect(handlersContent).toMatch(/createClient\s*\(\s*req\s*\)/);
    });

    it('app/api/readings/record passes request to createClient', () => {
      const content = fs.readFileSync(path.join(ROOT, 'app', 'api', 'readings', 'record', 'route.ts'), 'utf-8');
      expect(content).toMatch(/createClient\s*\(\s*request\s*\)/);
    });

    it('app/api/payments/webhook delegates to handlePaymentWebhook and uses fail-closed service-role client (no cookie auth)', () => {
      const routeContent = fs.readFileSync(path.join(ROOT, 'app', 'api', 'payments', 'webhook', 'route.ts'), 'utf-8');
      expect(routeContent).toContain('handlePaymentWebhook(req)');
      expect(routeContent).not.toMatch(/createClient\s*\(/);
      const webhookFn = handlersContent.slice(handlersContent.indexOf('export async function handlePaymentWebhook'));
      expect(webhookFn).toContain('getPaymentServiceClient');
      expect(webhookFn).not.toMatch(/getAuthUser|createClient\s*\(/);
      expect(serviceClientContent).toContain('SUPABASE_SERVICE_ROLE_KEY');
    });

    it('no database migrations were added for Phase 3B', () => {
      const migrationsDir = path.join(ROOT, 'supabase', 'migrations');
      if (fs.existsSync(migrationsDir)) {
        const files = fs.readdirSync(migrationsDir);
        const phase3bFiles = files.filter(f => f.toLowerCase().includes('phase3b') || f.toLowerCase().includes('phase_3b'));
        expect(phase3bFiles).toHaveLength(0);
      }
    });
  });

  // ══════════════════════════════════════════════════════════════════════
  // Section B: The 7 Focused Requirements
  // ══════════════════════════════════════════════════════════════════════

  // ─── 1. Existing cookie authentication still works ─────────────────────
  describe('1. Existing cookie authentication still works', () => {
    it('calling createClient() without arguments falls through to cookies() SSR client', async () => {
      const serverModule = await import('@/lib/supabase/server');
      // Calling createClient() without arguments should attempt cookie store lookup
      // In node/vitest environment without RequestAsyncStorage, it throws the known Next.js cookies error,
      // confirming it reaches the cookie-based branch and does NOT try to parse a missing request.
      expect(() => serverModule.createClient()).toThrow(/cookies/i);
    });

    it('calling createClient(req) without Authorization header falls through to cookies() SSR client', async () => {
      const serverModule = await import('@/lib/supabase/server');
      const req = new NextRequest('http://localhost:3000/api/payments/create-order');
      expect(() => serverModule.createClient(req)).toThrow(/cookies/i);
    });

    it('calling createClient(req) with non-Bearer Authorization header falls through to cookies() SSR client', async () => {
      const serverModule = await import('@/lib/supabase/server');
      const req = new NextRequest('http://localhost:3000/api/payments/create-order', {
        headers: { 'Authorization': 'Basic dXNlcjpwYXNz' }
      });
      expect(() => serverModule.createClient(req)).toThrow(/cookies/i);
    });
  });

  // ─── 2. Valid Bearer authentication works ──────────────────────────────
  describe('2. Valid Bearer authentication works', () => {
    it('calling createClient(req) with Authorization: Bearer <token> creates a Bearer client without calling cookies()', async () => {
      const serverModule = await import('@/lib/supabase/server');
      const req = new NextRequest('http://localhost:3000/api/payments/create-order', {
        headers: {
          'Authorization': 'Bearer valid.jwt.token'
        }
      });
      // Should NOT throw cookies error because it branches into createSupabaseClient with token
      const client = serverModule.createClient(req);
      expect(client).toBeDefined();
      expect(client.auth).toBeDefined();
      expect(typeof client.auth.getUser).toBe('function');
    });

    it('calling createClientFromRequest(req) with Bearer token creates Bearer client', async () => {
      const serverModule = await import('@/lib/supabase/server');
      const req = new NextRequest('http://localhost:3000/api/payments/create-order', {
        headers: {
          'Authorization': 'Bearer mobile.jwt.token'
        }
      });
      const client = serverModule.createClientFromRequest(req);
      expect(client).toBeDefined();
      expect(client.auth).toBeDefined();
    });

    it('case-insensitive bearer prefix is supported ("bearer <token>")', async () => {
      const serverModule = await import('@/lib/supabase/server');
      const req = new NextRequest('http://localhost:3000/api/payments/create-order', {
        headers: {
          'Authorization': 'bearer valid.jwt.token'
        }
      });
      const client = serverModule.createClient(req);
      expect(client).toBeDefined();
    });
  });

  // ─── 3. Missing authentication is rejected ─────────────────────────────
  describe('3. Missing authentication is rejected', () => {
    it('POST /api/payments/create-order returns 401 when caller has no session', async () => {
      const req = new NextRequest('http://localhost:3000/api/payments/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fee_id: '11111111-1111-4111-8111-111111111111' }),
      });
      const res = await handleCreateOrder(req, {
        getAuthUser: async () => null,
      });
      expect(res.status).toBe(401);
    });

    it('POST /api/payments/verify returns 401 when caller has no session', async () => {
      const req = new NextRequest('http://localhost:3000/api/payments/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: 'ord_123' }),
      });
      const res = await handleVerifyPayment(req, {
        getAuthUser: async () => null,
      });
      expect(res.status).toBe(401);
    });

    it('POST /api/readings/record returns 401 when caller has no session', () => {
      const routeContent = fs.readFileSync(path.join(ROOT, 'app', 'api', 'readings', 'record', 'route.ts'), 'utf-8');
      expect(routeContent).toContain('if (authError || !user)');
      expect(routeContent).toContain("status: 401");
    });
  });

  // ─── 4. Invalid Bearer token is rejected ───────────────────────────────
  describe('4. Invalid Bearer token is rejected', () => {
    it('empty Bearer token ("Bearer ") falls back to cookie check, rejecting empty tokens', async () => {
      const serverModule = await import('@/lib/supabase/server');
      const req = new NextRequest('http://localhost:3000/api/payments/create-order', {
        headers: { 'Authorization': 'Bearer ' }
      });
      // Should not treat empty string as a valid token, falls back to cookies (which throws outside context)
      expect(() => serverModule.createClient(req)).toThrow(/cookies/i);
    });

    it('handlers and readings/record enforce auth.getUser() check for token validation before processing', () => {
      const handlersContent = fs.readFileSync(path.join(ROOT, 'lib', 'payments', 'handlers.ts'), 'utf-8');
      expect(handlersContent).toContain('supabaseAuth.auth.getUser()');
      expect(handlersContent).toContain('{ status: 401 }');

      const readingsContent = fs.readFileSync(path.join(ROOT, 'app', 'api', 'readings', 'record', 'route.ts'), 'utf-8');
      expect(readingsContent).toContain('await supabase.auth.getUser()');
      expect(readingsContent).toContain('401');
    });
  });

  // ─── 5. Payment authorization cannot be bypassed with client-supplied IDs
  describe('5. Payment authorization cannot be bypassed with client-supplied IDs', () => {
    const handlersContent = fs.readFileSync(path.join(ROOT, 'lib', 'payments', 'handlers.ts'), 'utf-8');

    it('create-order: queries profile by authenticated authUserId, NOT body student_id/user_id', () => {
      expect(handlersContent).toContain(".eq('user_id', authUserId)");
      expect(handlersContent).toContain('const { fee_id, amount, purpose } = body || {}');
    });

    it('create-order: rejects unauthorized student or spoofed student_id/user_id in body with 403', async () => {
      const mockDb = {
        rpc: vi.fn(),
        from: vi.fn((table: string) => {
          if (table === 'student_fees') {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: '11111111-1111-4111-8111-111111111111',
                      student_id: 'owner-victim-student',
                      allocation_id: 'alloc-1',
                      hostel_id: 'hostel-1',
                      month_year: '2026-12',
                      amount_due: 5000,
                      status: 'pending',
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
                  maybeSingle: async () => ({
                    data: { id: 'attacker-prof', user_id: 'attacker-user', full_name: 'Attacker', email: 'a@test.com' },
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
                    data: { id: 'attacker-student', profile_id: 'attacker-prof' },
                    error: null,
                  }),
                }),
              }),
            };
          }
          return {};
        }),
      };

      const req = new NextRequest('http://localhost:3000/api/payments/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fee_id: '11111111-1111-4111-8111-111111111111',
          student_id: 'owner-victim-student',
          user_id: 'victim-user-id',
          purpose: 'hostel_fee',
        }),
      });
      const res = await handleCreateOrder(req, {
        getAuthUser: async () => ({ id: 'attacker-user' }),
        getAdapter: () => ({
          providerId: 'mock',
          mode: 'sandbox',
          isEnabled: () => true,
          createOrder: async () => ({ accepted: true, outcome: 'created', providerOrderId: 'ext_1' }),
          verifyPayment: async (i) => ({ verified: false, status: 'pending', providerOrderId: i.orderId, signatureValid: false }),
          parseAndVerifyWebhook: parseStandardWebhookEvent,
        }),
        getServiceClient: () => mockDb as unknown as SupabaseClient,
      });
      expect(res.status).toBe(403);
      expect(mockDb.rpc).not.toHaveBeenCalled();
    });

    it('verify: queries profile by authenticated authUserId and blocks spoofed verification caller with 403', async () => {
      expect(handlersContent).toContain('resolveCallerMatchesStudent');
      expect(handlersContent).toContain('Forbidden: You are not authorized to verify this payment');

      const mockDb = {
        rpc: vi.fn(),
        from: vi.fn((table: string) => {
          if (table === 'payments') {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: 'pay-row-1',
                      student_fees_id: '11111111-1111-4111-8111-111111111111',
                      fee_id: '11111111-1111-4111-8111-111111111111',
                      student_id: 'victim-student',
                      amount: 5000,
                      payment_mode: 'gateway',
                      status: 'pending',
                      payment_status: 'pending',
                      gateway_order_id: 'ord_victim',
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
                  maybeSingle: async () => ({
                    data: { id: 'attacker-prof', user_id: 'attacker-user' },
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
                    data: { id: 'attacker-student', profile_id: 'attacker-prof' },
                    error: null,
                  }),
                }),
              }),
            };
          }
          return {};
        }),
      };

      const res = await handleVerifyPayment(
        new NextRequest('http://localhost:3000/api/payments/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ order_id: 'ord_victim', student_id: 'victim-student' }),
        }),
        {
          getAuthUser: async () => ({ id: 'attacker-user' }),
          getAdapter: () => ({
            providerId: 'mock',
            mode: 'sandbox',
            isEnabled: () => true,
            createOrder: async () => ({ accepted: true, outcome: 'created', providerOrderId: 'ext_1' }),
            verifyPayment: async (i) => ({ verified: false, status: 'pending', providerOrderId: i.orderId, signatureValid: false }),
            parseAndVerifyWebhook: parseStandardWebhookEvent,
          }),
          getServiceClient: () => mockDb as unknown as SupabaseClient,
        }
      );
      expect(res.status).toBe(403);
      expect(mockDb.rpc).not.toHaveBeenCalled();
    });
  });

  // ─── 6. Electricity reading authorization cannot be bypassed ──────────
  describe('6. Electricity reading authorization cannot be bypassed', () => {
    it('readings/record: verifies meter hostel.owner_id matches authenticated user.id', () => {
      const content = fs.readFileSync(path.join(ROOT, 'app', 'api', 'readings', 'record', 'route.ts'), 'utf-8');
      expect(content).toContain("hostel.owner_id !== user.id");
      expect(content).toContain("You do not have permission to record readings for this meter");
      expect(content).toContain("status: 403");
    });

    it('readings/record: passes authenticated user.id to recordMeterReadingWithLock, never a body parameter', () => {
      const content = fs.readFileSync(path.join(ROOT, 'app', 'api', 'readings', 'record', 'route.ts'), 'utf-8');
      // Checks that recordMeterReadingWithLock receives user.id
      expect(content).toContain("recordMeterReadingWithLock(");
      expect(content).toContain("user.id,");
    });

    it('readings/record: only accepts meter_id, reading_value, reason, notes, idempotency_key in schema', () => {
      const content = fs.readFileSync(path.join(ROOT, 'app', 'api', 'readings', 'record', 'route.ts'), 'utf-8');
      // Zod schema only defines meter_id, reading_value, reason, notes, idempotency_key
      expect(content).toContain("RecordReadingSchema = z.object({");
      expect(content).not.toContain("owner_id: z.");
      expect(content).not.toContain("user_id: z.");
    });
  });

  // ─── 7. Client-supplied identity and handler fail-closed security ─
  describe('7. Client-supplied identity cannot override authenticated identity', () => {
    const handlersContent = fs.readFileSync(path.join(ROOT, 'lib', 'payments', 'handlers.ts'), 'utf-8');

    it('create-order derives payment amount strictly from server-side student_fees and create_gateway_payment_order uses fee.student_id', () => {
      expect(handlersContent).toContain('const authoritativeRentTotal = Number(fee.amount_due ?? fee.amount ?? 0)');
      expect(handlersContent).toMatch(/serviceClient\.rpc\(\s*'create_gateway_payment_order'/);
      expect(handlersContent).not.toContain('body.student_id');
      expect(handlersContent).not.toContain('body.user_id');
    });

    it('verify derives payment and expected amount from DB record, never trusting body amounts or direct mutations', () => {
      expect(handlersContent).toContain('const { order_id, payment_id, signature } = body || {}');
      expect(handlersContent).toContain('const expectedAmount = Number(payment.amount ?? payment.amount_paid ?? 0)');
      expect(handlersContent).not.toContain('.update(');
    });

    it('none of the payment or reading handlers trust client-provided user_id or student_id in body', () => {
      const readings = fs.readFileSync(path.join(ROOT, 'app', 'api', 'readings', 'record', 'route.ts'), 'utf-8');
      expect(handlersContent).not.toMatch(/body\s*\.\s*(user_id|student_id)/);
      expect(readings).not.toMatch(/const\s+\{[^}]*user_id[^}]*\}\s*=\s*(await\s+)?(req|request)\.json\(\)/);
    });
  });

  // ─── 8. Phase 1.5 Fail-Closed Gateway Security & Settlement Guarantees ─
  describe('8. Phase 1.5 Gateway Handler & Adapter Contract Alignment', () => {
    function buildGatewayMockDb(overrides: { payment?: Record<string, unknown> | null } = {}) {
      const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
      return {
        _rpcCalls: rpcCalls,
        rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
          rpcCalls.push({ fn, args });
          return {
            data: {
              success: true,
              already_processed: false,
              overpayment_detected: false,
              payment_id: 'pay-row-1',
              fee_id: '11111111-1111-4111-8111-111111111111',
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
                  maybeSingle: async () => ({ data: { id: 'prof-1', user_id: 'user-1', full_name: 'Student One' }, error: null }),
                }),
              }),
            };
          }
          if (table === 'students') {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: { id: 'stu-1', profile_id: 'prof-1', profiles: { full_name: 'Student One' } }, error: null }),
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
            return { insert: async () => ({ data: null, error: null }) };
          }
          if (table === 'payments') {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: overrides.payment ?? {
                      id: 'pay-row-1',
                      student_fees_id: '11111111-1111-4111-8111-111111111111',
                      fee_id: '11111111-1111-4111-8111-111111111111',
                      student_id: 'stu-1',
                      hostel_id: 'hostel-1',
                      amount: 5000,
                      amount_paid: 5000,
                      payment_mode: 'gateway',
                      payment_status: 'pending',
                      status: 'pending',
                      gateway_order_id: 'ord_phase3b_1',
                    },
                    error: null,
                  }),
                }),
              }),
            };
          }
          return {};
        }),
      };
    }

    it('disabled adapter fails closed with 503 on create-order, verify, and webhook without DB mutations', async () => {
      const db = buildGatewayMockDb();
      const disabled = new DisabledPaymentGatewayAdapter();

      const createRes = await handleCreateOrder(
        new NextRequest('http://localhost:3000/api/payments/create-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fee_id: '11111111-1111-4111-8111-111111111111' }),
        }),
        {
          getAuthUser: async () => ({ id: 'user-1' }),
          getAdapter: () => disabled,
          getServiceClient: () => db as unknown as SupabaseClient,
        }
      );
      expect(createRes.status).toBe(503);

      const verifyRes = await handleVerifyPayment(
        new NextRequest('http://localhost:3000/api/payments/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ order_id: 'ord_phase3b_1' }),
        }),
        {
          getAuthUser: async () => ({ id: 'user-1' }),
          getAdapter: () => disabled,
          getServiceClient: () => db as unknown as SupabaseClient,
        }
      );
      expect(verifyRes.status).toBe(503);

      const webhookRes = await handlePaymentWebhook(
        new NextRequest('http://localhost:3000/api/payments/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: 'ord_phase3b_1', status: 'SUCCESS' }),
        }),
        {
          getAdapter: () => disabled,
          getServiceClient: () => db as unknown as SupabaseClient,
        }
      );
      expect(webhookRes.status).toBe(503);
      expect(db._rpcCalls).toHaveLength(0);
    });

    it('unconfigured gateway, upstream HTTP 500 errors, and timeouts never produce captured settlement', async () => {
      const db = buildGatewayMockDb();
      const unconfigured = new ConfigurableWebhookHttpAdapter({
        providerId: 'generic',
        mode: 'sandbox',
        createOrderUrl: 'https://gateway.example.invalid/orders',
      });

      const unconfiguredRes = await handleVerifyPayment(
        new NextRequest('http://localhost:3000/api/payments/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ order_id: 'ord_phase3b_1', payment_id: 'p1', signature: 's1' }),
        }),
        {
          getAuthUser: async () => ({ id: 'user-1' }),
          getAdapter: () => unconfigured,
          getServiceClient: () => db as unknown as SupabaseClient,
        }
      );
      expect(unconfiguredRes.status).toBe(503);

      const configured = new ConfigurableWebhookHttpAdapter({
        providerId: 'generic',
        mode: 'sandbox',
        createOrderUrl: 'https://gateway.example.invalid/orders',
        verifyStatusUrl: 'https://gateway.example.invalid/verify',
        apiKey: 'merchant_key',
      });

      try {
        vi.stubGlobal(
          'fetch',
          vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Upstream 500' }), { status: 500 }))
        );
        const upstreamErrRes = await handleVerifyPayment(
          new NextRequest('http://localhost:3000/api/payments/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ order_id: 'ord_phase3b_1', payment_id: 'p1', signature: 's1' }),
          }),
          {
            getAuthUser: async () => ({ id: 'user-1' }),
            getAdapter: () => configured,
            getServiceClient: () => db as unknown as SupabaseClient,
          }
        );
        expect(upstreamErrRes.status).toBe(202);

        const timeoutErr = new Error('Request timed out');
        timeoutErr.name = 'TimeoutError';
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeoutErr));
        const timeoutRes = await handleVerifyPayment(
          new NextRequest('http://localhost:3000/api/payments/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ order_id: 'ord_phase3b_1', payment_id: 'p1', signature: 's1' }),
          }),
          {
            getAuthUser: async () => ({ id: 'user-1' }),
            getAdapter: () => configured,
            getServiceClient: () => db as unknown as SupabaseClient,
          }
        );
        expect(timeoutRes.status).toBe(202);
      } finally {
        vi.unstubAllGlobals();
      }

      expect(db._rpcCalls).toHaveLength(0);
    });

    it('client verification data cannot settle unverified payments; signed webhook settles once and ignores duplicates', async () => {
      const secret = 'phase3b_webhook_secret';
      const prevSecret = process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET;
      process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET = secret;

      try {
        const db = buildGatewayMockDb();
        const enabledAdapter: PaymentGatewayAdapter = {
          providerId: 'mock',
          mode: 'sandbox',
          isEnabled: () => true,
          createOrder: async (i) => ({ accepted: true, outcome: 'created', providerOrderId: `ext_${i.trackingOrderId}` }),
          verifyPayment: async (i) => ({
            verified: false,
            status: 'failed',
            providerOrderId: i.orderId,
            signatureValid: false,
            reason: 'Invalid payment signature',
          }),
          parseAndVerifyWebhook: parseStandardWebhookEvent,
        };

        // Untrusted client proof cannot call confirm_gateway_payment OR fail_gateway_payment
        const badClientVerify = await handleVerifyPayment(
          new NextRequest('http://localhost:3000/api/payments/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ order_id: 'ord_phase3b_1', payment_id: 'client_forged', signature: 'bad' }),
          }),
          {
            getAuthUser: async () => ({ id: 'user-1' }),
            getAdapter: () => enabledAdapter,
            getServiceClient: () => db as unknown as SupabaseClient,
          }
        );
        expect(badClientVerify.status).toBe(400);
        expect(db._rpcCalls).toHaveLength(0);

        // Authoritative signed webhook settles once
        const payload = JSON.stringify({
          event_id: 'evt_p3b_1',
          status: 'SUCCESS',
          orderId: 'ord_phase3b_1',
          paymentId: 'pg_p3b_1',
          amount: 5000,
          currency: 'INR',
        });
        const sig = createHmac('sha256', secret).update(payload).digest('hex');

        const webhookOk = await handlePaymentWebhook(
          new NextRequest('http://localhost:3000/api/payments/webhook', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-payment-signature': sig },
            body: payload,
          }),
          {
            getAdapter: () => enabledAdapter,
            getServiceClient: () => db as unknown as SupabaseClient,
            isProduction: () => false,
          }
        );
        expect(webhookOk.status).toBe(200);
        expect(db._rpcCalls.filter((c) => c.fn === 'confirm_gateway_payment')).toHaveLength(1);

        // Duplicate webhook against completed record performs zero repeat settlement
        const settledDb = buildGatewayMockDb({
          payment: {
            id: 'pay-row-1',
            student_fees_id: '11111111-1111-4111-8111-111111111111',
            fee_id: '11111111-1111-4111-8111-111111111111',
            student_id: 'stu-1',
            hostel_id: 'hostel-1',
            amount: 5000,
            amount_paid: 5000,
            payment_mode: 'gateway',
            payment_status: 'completed',
            status: 'completed',
            gateway_order_id: 'ord_phase3b_1',
          },
        });

        const dupWebhook = await handlePaymentWebhook(
          new NextRequest('http://localhost:3000/api/payments/webhook', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-payment-signature': sig },
            body: payload,
          }),
          {
            getAdapter: () => enabledAdapter,
            getServiceClient: () => settledDb as unknown as SupabaseClient,
            isProduction: () => false,
          }
        );
        expect(dupWebhook.status).toBe(200);
        const dupJson = await dupWebhook.json();
        expect(dupJson.already_processed).toBe(true);
        expect(settledDb._rpcCalls).toHaveLength(0);
      } finally {
        if (prevSecret === undefined) delete process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET;
        else process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET = prevSecret;
      }
    });
  });

});
