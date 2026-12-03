import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

/**
 * StayKosh Payment Gateway Phase 1 — Static SQL, Schema Compatibility & UI Separation Suite
 *
 * ENVIRONMENT & FIDELITY CLASSIFICATION:
 * - Test Type: [STATIC SQL & SOURCE ANALYSIS + IN-MEMORY SIMULATION]
 * - Why not live DB execution: No local PostgreSQL instance is installed in this workspace,
 *   and production SQL writes are strictly prohibited in Phase 1.
 */
describe('Payment Gateway Phase 1 — SQL Foundation, Schema Compatibility & UI Checks [STATIC & UNIT]', () => {
  const rootDir = path.resolve(__dirname, '..');
  const migrationSql = fs.readFileSync(
    path.join(rootDir, 'supabase', 'migrations', '20261202000000_payment_gateway_phase1_foundation.sql'),
    'utf-8'
  );
  const adapterCode = fs.readFileSync(path.join(rootDir, 'lib', 'payments', 'adapter.ts'), 'utf-8');
  const serviceClientCode = fs.readFileSync(
    path.join(rootDir, 'lib', 'payments', 'service-client.ts'),
    'utf-8'
  );
  const handlersCode = fs.readFileSync(path.join(rootDir, 'lib', 'payments', 'handlers.ts'), 'utf-8');
  const studentBillsCode = fs.readFileSync(
    path.join(rootDir, 'app', 'student', 'bills', 'page.tsx'),
    'utf-8'
  );
  const ownerBillingCode = fs.readFileSync(
    path.join(rootDir, 'app', 'owner', 'billing', 'page.tsx'),
    'utf-8'
  );
  const ownerPaymentsCode = fs.readFileSync(
    path.join(rootDir, 'app', 'owner', 'payments', 'page.tsx'),
    'utf-8'
  );
  const ownerRequestsCode = fs.readFileSync(
    path.join(rootDir, 'app', 'owner', 'requests', 'page.tsx'),
    'utf-8'
  );
  const ownerModalsCode = fs.readFileSync(
    path.join(rootDir, 'app', 'owner', 'requests', 'payment-modals.tsx'),
    'utf-8'
  );
  const ownerNotificationsCode = fs.readFileSync(
    path.join(rootDir, 'components', 'owner', 'owner-notifications.tsx'),
    'utf-8'
  );
  const studentDashboardCode = fs.readFileSync(
    path.join(rootDir, 'app', 'student', 'dashboard', 'page.tsx'),
    'utf-8'
  );
  const billingOverviewCode = fs.readFileSync(
    path.join(rootDir, 'app', 'api', 'billing', 'overview', 'route.ts'),
    'utf-8'
  );

  describe('1. Corrective Migration Preconditions & Historical Data Preservation [Static SQL]', () => {
    it('runs read-only integrity preconditions without mutating or deleting historical rows', () => {
      expect(migrationSql).toContain('Precondition A failed');
      expect(migrationSql).toContain('Precondition B failed');
      expect(migrationSql).toContain('Precondition C failed');
      expect(migrationSql).toContain('Precondition G failed');
      expect(migrationSql).toContain('Preserving % historical pre-2026-12-01 fee group(s)');
      expect(migrationSql).not.toMatch(/DELETE\s+FROM\s+public\.(payments|student_fees)/i);
      // Pre-cutoff historical cleanup must NOT happen silently in migration
      expect(migrationSql).not.toMatch(/UPDATE\s+public\.payments[\s\S]*?mock_order_/i);
    });

    it('fixes payments.payment_status default to pending and adds pending_verification to payments_status_check', () => {
      expect(migrationSql).toContain("ALTER COLUMN payment_status SET DEFAULT 'pending'");
      expect(migrationSql).toContain('ADD CONSTRAINT payments_status_check');
      expect(migrationSql).toContain("'pending_verification'");
      expect(migrationSql).toContain('ADD CONSTRAINT payments_payment_status_check');
      expect(migrationSql).toContain('ADD CONSTRAINT payments_payment_mode_check');
    });

    it('adds partial unique indexes for gateway_order_id, gateway_payment_id, and prospective active pending per fee', () => {
      expect(migrationSql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_gateway_order_id');
      expect(migrationSql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_gateway_payment_id');
      expect(migrationSql).toContain(
        'CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_prospective_single_active_per_fee'
      );
      expect(migrationSql).toContain("created_at >= '2026-12-01T00:00:00Z'::timestamptz");
    });

    it('creates service-role-only payment_gateway_events idempotency table', () => {
      expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.payment_gateway_events');
      expect(migrationSql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_gateway_events_provider_event');
      expect(migrationSql).toContain(
        'REVOKE ALL PRIVILEGES ON TABLE public.payment_gateway_events FROM PUBLIC, anon, authenticated;'
      );
      expect(migrationSql).toContain(
        'GRANT ALL PRIVILEGES ON TABLE public.payment_gateway_events TO service_role;'
      );
    });
  });

  describe('2. Live Production Schema Compatibility [Static SQL & Code]', () => {
    it('contains zero references to non-existent columns in migration and payment handlers', () => {
      const codeLinesOnly = migrationSql
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n');

      for (const forbidden of ['auto_verified', 'paid_at', 'proof_url']) {
        if (forbidden === 'proof_url') {
          // p_proof_url parameter is valid; table column payments.proof_url does not exist
          expect(codeLinesOnly).not.toMatch(/INSERT\s+INTO\s+public\.payments\s*\([^)]*\bproof_url\b/i);
          expect(codeLinesOnly).not.toMatch(/UPDATE\s+public\.payments\s+SET\s+[^;]*\bproof_url\b/i);
        } else {
          expect(codeLinesOnly).not.toContain(forbidden);
        }
        expect(handlersCode).not.toContain(forbidden);
      }
      expect(codeLinesOnly).not.toContain('billing_period');
      expect(codeLinesOnly).not.toContain('deposit_status');
      expect(codeLinesOnly).not.toMatch(/UPDATE\s+public\.student_fees[\s\S]*?updated_at/i);
      expect(handlersCode).not.toContain('billing_period');
      expect(handlersCode).not.toContain('updated_at');
      expect(ownerRequestsCode).not.toContain('fee.billing_period');
      expect(ownerModalsCode).not.toContain('billing_period');
      expect(studentBillsCode).not.toContain('fee.billing_period');
      expect(studentBillsCode).not.toContain('fee.updated_at');
    });

    it('preserves mark_fee_paid_manual allocation_id and derives verified_by from auth.uid() -> profiles.id', () => {
      const fnStart = migrationSql.indexOf('CREATE OR REPLACE FUNCTION public.mark_fee_paid_manual(');
      const fnBody = migrationSql.slice(fnStart, migrationSql.indexOf('CREATE OR REPLACE FUNCTION public.record_student_payment('));
      expect(fnBody).toContain('allocation_id');
      expect(fnBody).toContain('v_fee.allocation_id');
      expect(fnBody).toContain('FROM public.profiles');
      expect(fnBody).toContain('WHERE user_id = v_caller_auth_id');
      expect(fnBody).toContain("v_fee.status = 'cancelled'");
      expect(fnBody).toContain("payment_mode = 'gateway'");
    });
  });

  describe('3. Privilege Closure, Search Path Hardening & Isolation [Static SQL]', () => {
    it('closes direct client DML on BOTH public.student_fees and public.payments', () => {
      expect(migrationSql).toContain('DROP POLICY IF EXISTS "Owners can read/write fees for their hostels"');
      expect(migrationSql).toContain('CREATE POLICY "Owners can read fees for their hostels"');
      expect(migrationSql).toContain(
        'REVOKE ALL PRIVILEGES ON TABLE public.student_fees FROM PUBLIC, anon, authenticated;'
      );
      expect(migrationSql).toContain('GRANT SELECT ON TABLE public.student_fees TO authenticated;');
      expect(migrationSql).toContain(
        'REVOKE ALL PRIVILEGES ON TABLE public.payments FROM PUBLIC, anon, authenticated;'
      );
      expect(migrationSql).toContain('GRANT SELECT ON TABLE public.payments TO authenticated;');
    });

    it('enforces SET search_path = \'\' across every migration function and avoids legacy gateway RPC overwrites', () => {
      const securityDefiners = migrationSql.match(/SECURITY DEFINER/g) || [];
      const emptySearchPaths = migrationSql.match(/SET search_path = ''/g) || [];
      expect(securityDefiners.length).toBeGreaterThanOrEqual(8);
      // 9 CREATE OR REPLACE functions + 1 ALTER FUNCTION mark_deposit_paid = 10 SET search_path = ''
      expect(emptySearchPaths.length).toBeGreaterThanOrEqual(securityDefiners.length);

      expect(migrationSql).toContain('Gateway payment orders cannot be manually verified or rejected here');
      expect(migrationSql).toContain('An active online gateway payment order is pending for this fee');
      expect(migrationSql).toContain('service_role');
    });

    it('locks student_fees FIRST and payments SECOND in settlement RPCs', () => {
      for (const fnName of [
        'mark_fee_paid_manual(',
        'record_student_payment(',
        'verify_student_payment(',
        'create_gateway_payment_order(',
        'confirm_gateway_payment(',
      ]) {
        const start = migrationSql.indexOf(`CREATE OR REPLACE FUNCTION public.${fnName}`);
        const end = migrationSql.indexOf('$$;', start);
        const body = migrationSql.slice(start, end);
        const feeIdx = body.search(/FROM\s+public\.student_fees[^;]*FOR UPDATE/);
        const payIdx = body.search(/FROM\s+public\.payments[^;]*FOR UPDATE/);
        expect(feeIdx).toBeGreaterThan(0);
        expect(payIdx).toBeGreaterThan(feeIdx);
      }
    });
  });

  describe('4. Rent vs Electricity Separation & Manual UI Integrity [Static UI]', () => {
    it('enforces rent-only amounts in student/bills and owner/billing without merging electricity into payable rent', () => {
      expect(studentBillsCode).not.toContain('const totalBillAmount = rentAmount + electricityRupees');
      expect(studentBillsCode).toContain('amount_due: rentAmount');
      expect(studentBillsCode).toContain('amount: rentAmount');
      expect(studentBillsCode).toContain('balance_due: balanceDue');
      expect(studentBillsCode).toContain('Math.max(0, Number((rentAmount - effectiveCollected).toFixed(2)))');

      expect(ownerBillingCode).toContain('amount_due: rentAmount');
      expect(ownerBillingCode).toContain('amount: rentAmount');
      expect(ownerBillingCode).toContain('₹{Number(fee.rent_amount).toLocaleString');
    });

    it('prevents owner-notifications and owner payment/request tables from treating gateway pending orders as manual proofs', () => {
      expect(ownerNotificationsCode).toContain(".in('hostel_id', hostelIds)");
      expect(ownerNotificationsCode).toContain(".eq('payment_status', 'pending_verification')");
      expect(ownerNotificationsCode).toContain(".is('gateway_order_id', null)");
      expect(ownerNotificationsCode).not.toContain(".eq('payment_status', 'pending')");

      expect(ownerPaymentsCode).toContain('isGatewayOrderPending');
      expect(ownerPaymentsCode).toContain('isManualPendingVerification');
      expect(ownerPaymentsCode).toContain('Online Order Pending');
      expect(ownerPaymentsCode).not.toContain('Online (Knit Pay)');

      expect(ownerRequestsCode).toContain('pendingManualPayment');
      expect(ownerRequestsCode).toContain('pendingGatewayPayment');
      expect(ownerRequestsCode).toContain('p.student_fees_id === fee.id || p.fee_id === fee.id');
      expect(ownerModalsCode.length).toBeGreaterThan(0);
    });

    it('keeps service-role client fail-closed and provider logic decoupled from KnitPay / YouPI-PG vendors', () => {
      expect(serviceClientCode).toContain('PaymentServiceConfigError');
      expect(serviceClientCode).not.toContain('anonKey ||');
      expect(adapterCode).not.toContain('knit-pay-upi.p.rapidapi.com');
      expect(adapterCode.toLowerCase()).not.toContain('youpi');
      expect(handlersCode).not.toContain('knit-pay-upi.p.rapidapi.com');
      expect(handlersCode).not.toContain('.update(');
      expect(handlersCode).not.toContain('.insert({\n          student_fees_id');
    });
  });

  describe('5. Phase 1.5 Stabilization & Security Controls [Static Code]', () => {
    it('hardens adapter webhook secret resolution and fail-closed gateway capture checks', () => {
      const secretFnStart = adapterCode.indexOf('function resolveWebhookSecret(');
      const secretFnEnd = adapterCode.indexOf('export function verifyHmacSha256Hex(');
      const secretFnBody = adapterCode.slice(secretFnStart, secretFnEnd);
      expect(secretFnBody).toContain('PAYMENT_GATEWAY_WEBHOOK_SECRET');
      expect(secretFnBody).toContain('PAYMENT_WEBHOOK_SECRET');
      expect(secretFnBody).not.toContain('KNITPAY');
      expect(secretFnBody).not.toContain('API_SECRET');

      expect(adapterCode).not.toContain("'x-knitpay-signature'");
      expect(adapterCode).toContain('AbortSignal.timeout');
      expect(adapterCode).toContain("status: 'unconfigured'");
    });

    it('enforces 503 disabled webhook response, client-verify isolation, and deposit guard in handlers', () => {
      expect(handlersCode).toContain('Online payment gateway is disabled; webhook endpoint is inactive.');
      expect(handlersCode).toContain('status: 503');
      expect(handlersCode).toContain("month_year || '').trim().toLowerCase() === 'deposit'");
      expect(handlersCode).toContain('Gateway reported payment status');
    });

    it('removes client cross-user notification inserts and invalid RPC actions from owner payments', () => {
      expect(ownerPaymentsCode).not.toContain(".from('notifications').insert");
      expect(ownerPaymentsCode).not.toContain("handleAction('partial'");
      expect(ownerPaymentsCode).not.toContain("handleAction('verify'");
      expect(ownerPaymentsCode).not.toContain("'other'");
      expect(ownerPaymentsCode).toContain("['upi', 'bank', 'cash', 'card', 'manual']");
      expect(ownerPaymentsCode).toContain('balance_due');
      expect(ownerPaymentsCode).toContain('p_reference_number: trimmedRef || null');
      expect(ownerPaymentsCode).not.toContain('[Ref:');
      expect(ownerPaymentsCode).toContain("supabase.rpc('send_fee_payment_reminder'");
      expect(ownerPaymentsCode).toContain('p_student_fees_id: feeId');
    });

    it('hardens student bills, student dashboard, and billing overview for partial payments and active gateway locks', () => {
      expect(studentBillsCode).not.toContain('payment_payment_status');
      expect(studentBillsCode).toContain('p_amount: remainingBalance');
      expect(studentBillsCode).toContain('fee.has_pending_gateway_order');

      expect(studentDashboardCode).toContain('has_pending_gateway_order');
      expect(studentDashboardCode).toContain('balance_due');

      expect(billingOverviewCode).toContain("['completed', 'verified', 'partial', 'overpaid']");
      expect(billingOverviewCode).toContain("!p.gateway_order_id");
    });
  });
});
