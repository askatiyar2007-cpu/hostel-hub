-- ============================================================================
-- Migration: 20261202000000_payment_gateway_phase1_foundation.sql
-- Purpose: StayKosh Payment Gateway Phase 1 Foundation (Local Only)
--
-- Targets the ACTUAL live production schema (`payments` 22 cols, `student_fees` 15 cols):
--   - Does NOT reference non-existent columns (`auto_verified`, `paid_at`,
--     `proof_url`, `student_fees.updated_at`, `billing_period`, `deposit_status`).
--   - Does NOT silently modify or delete any pre-existing historical rows
--     (18 `payments` rows / 324 `student_fees` rows on live database).
--   - Keeps legacy unapplied `20261030000000` and applied `20261101000000` files intact
--     in version history and supersedes their live database behavior cleanly.
--
-- What this migration guarantees:
--   1. Read-only precondition checks verifying live data integrity before DDL.
--   2. Safe schema constraints on `public.payments` and `public.student_fees`:
--      - `payments.payment_status` default fixed from `'completed'` to `'pending'`.
--      - `payments_status_check` updated to permit `'pending_verification'`.
--      - `payments_payment_status_check`, `payments_payment_mode_check`,
--        `payments_positive_amount_check`, `payments_fee_id_consistency_check`.
--      - Unique partial indexes on non-null `gateway_order_id` and `gateway_payment_id`.
--      - Prospective single-active-pending-per-fee unique partial index from
--        `'2026-12-01T00:00:00Z'` onward (preserving 2 pre-cutoff duplicate
--        legacy `mock_order_*` groups untouched).
--   3. Webhook / provider event idempotency table `public.payment_gateway_events`.
--   4. Closure of direct client DML on `public.student_fees` and `public.payments`
--      (`authenticated` gets `SELECT` only; all writes go through audited RPCs).
--   5. `SET search_path = ''` and full `public.` / `pg_catalog.` qualification across
--      all manual & gateway payment RPCs, strict `student_fees -> payments` row-lock
--      ordering, authoritative rent-only amount enforcement (`student_fees`),
--      strict isolation of manual vs gateway payment records, and service_role-only
--      gateway settlement RPCs (`create_gateway_payment_order`,
--      `attach_gateway_order_reference`, `mark_gateway_order_ambiguous`,
--      `confirm_gateway_payment`, `fail_gateway_payment`).
--   6. Preserved atomic server-side notifications inside manual settlement,
--      student submission, and verification RPCs via `_resolve_student_auth_user_id`,
--      plus optional `p_reference_number` support on `mark_fee_paid_manual`.
--   7. Owner-authorized payment reminder RPC (`send_fee_payment_reminder`) without
--      weakening `public.notifications` RLS.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. READ-ONLY PRECONDITION VALIDATION (ZERO SILENT HISTORICAL MUTATIONS)
-- ============================================================================
DO $$
DECLARE
    v_dup_gateway_orders INTEGER;
    v_dup_gateway_payments INTEGER;
    v_mismatched_fees INTEGER;
    v_invalid_amounts INTEGER;
    v_invalid_pay_status INTEGER;
    v_invalid_payment_status INTEGER;
    v_invalid_payment_mode INTEGER;
    v_invalid_fee_status INTEGER;
    v_post_cutoff_dup_pending INTEGER;
    v_pre_cutoff_dup_pending INTEGER;
BEGIN
    -- A. Non-null gateway_order_id must already be unique
    SELECT COUNT(*) INTO v_dup_gateway_orders
    FROM (
        SELECT gateway_order_id
        FROM public.payments
        WHERE gateway_order_id IS NOT NULL
        GROUP BY gateway_order_id
        HAVING COUNT(*) > 1
    ) d;
    IF v_dup_gateway_orders > 0 THEN
        RAISE EXCEPTION 'Precondition A failed: Found % duplicate gateway_order_id group(s) in public.payments', v_dup_gateway_orders;
    END IF;

    -- B. Non-null gateway_payment_id must already be unique
    SELECT COUNT(*) INTO v_dup_gateway_payments
    FROM (
        SELECT gateway_payment_id
        FROM public.payments
        WHERE gateway_payment_id IS NOT NULL
        GROUP BY gateway_payment_id
        HAVING COUNT(*) > 1
    ) d;
    IF v_dup_gateway_payments > 0 THEN
        RAISE EXCEPTION 'Precondition B failed: Found % duplicate gateway_payment_id group(s) in public.payments', v_dup_gateway_payments;
    END IF;

    -- C. Dual fee references must never disagree
    SELECT COUNT(*) INTO v_mismatched_fees
    FROM public.payments
    WHERE fee_id IS NOT NULL
      AND student_fees_id IS NOT NULL
      AND fee_id <> student_fees_id;
    IF v_mismatched_fees > 0 THEN
        RAISE EXCEPTION 'Precondition C failed: Found % payment row(s) with mismatched fee_id and student_fees_id', v_mismatched_fees;
    END IF;

    -- D. Stored payment amounts (when present) must be strictly positive
    SELECT COUNT(*) INTO v_invalid_amounts
    FROM public.payments
    WHERE (amount IS NOT NULL AND amount <= 0)
       OR (amount_paid IS NOT NULL AND amount_paid <= 0);
    IF v_invalid_amounts > 0 THEN
        RAISE EXCEPTION 'Precondition D failed: Found % payment row(s) with non-positive amount/amount_paid', v_invalid_amounts;
    END IF;

    -- E. Status / mode enum checks must accept every pre-existing row
    SELECT COUNT(*) INTO v_invalid_pay_status
    FROM public.payments
    WHERE status IS NULL
       OR status NOT IN ('pending', 'pending_verification', 'manual_pending', 'completed', 'verified', 'failed', 'rejected', 'superseded');
    IF v_invalid_pay_status > 0 THEN
        RAISE EXCEPTION 'Precondition E1 failed: Found % payment row(s) with unsupported status', v_invalid_pay_status;
    END IF;

    SELECT COUNT(*) INTO v_invalid_payment_status
    FROM public.payments
    WHERE payment_status IS NOT NULL
      AND payment_status NOT IN ('pending', 'pending_verification', 'manual_pending', 'completed', 'verified', 'partial', 'overpaid', 'failed', 'rejected', 'superseded');
    IF v_invalid_payment_status > 0 THEN
        RAISE EXCEPTION 'Precondition E2 failed: Found % payment row(s) with unsupported payment_status', v_invalid_payment_status;
    END IF;

    SELECT COUNT(*) INTO v_invalid_payment_mode
    FROM public.payments
    WHERE payment_mode IS NOT NULL
      AND payment_mode NOT IN ('manual', 'gateway');
    IF v_invalid_payment_mode > 0 THEN
        RAISE EXCEPTION 'Precondition E3 failed: Found % payment row(s) with unsupported payment_mode', v_invalid_payment_mode;
    END IF;

    SELECT COUNT(*) INTO v_invalid_fee_status
    FROM public.student_fees
    WHERE status IS NULL
       OR status NOT IN ('pending', 'partially_paid', 'pending_verification', 'paid', 'overdue', 'cancelled');
    IF v_invalid_fee_status > 0 THEN
        RAISE EXCEPTION 'Precondition F failed: Found % student_fees row(s) with unsupported status', v_invalid_fee_status;
    END IF;

    -- G. Post-cutoff prospective pending uniqueness check (pre-cutoff historical duplicates are preserved)
    SELECT COUNT(*) INTO v_post_cutoff_dup_pending
    FROM (
        SELECT COALESCE(student_fees_id, fee_id) AS linked_fee_id
        FROM public.payments
        WHERE COALESCE(student_fees_id, fee_id) IS NOT NULL
          AND created_at >= '2026-12-01T00:00:00Z'::timestamptz
          AND (
              status IN ('pending', 'pending_verification', 'manual_pending')
              OR payment_status IN ('pending', 'pending_verification', 'manual_pending')
          )
        GROUP BY COALESCE(student_fees_id, fee_id)
        HAVING COUNT(*) > 1
    ) d;
    IF v_post_cutoff_dup_pending > 0 THEN
        RAISE EXCEPTION 'Precondition G failed: Found % post-cutoff fee(s) with duplicate active pending payments', v_post_cutoff_dup_pending;
    END IF;

    SELECT COUNT(*) INTO v_pre_cutoff_dup_pending
    FROM (
        SELECT COALESCE(student_fees_id, fee_id) AS linked_fee_id
        FROM public.payments
        WHERE COALESCE(student_fees_id, fee_id) IS NOT NULL
          AND created_at < '2026-12-01T00:00:00Z'::timestamptz
          AND (
              status IN ('pending', 'pending_verification', 'manual_pending')
              OR payment_status IN ('pending', 'pending_verification', 'manual_pending')
          )
        GROUP BY COALESCE(student_fees_id, fee_id)
        HAVING COUNT(*) > 1
    ) d;
    IF v_pre_cutoff_dup_pending > 0 THEN
        RAISE NOTICE 'Preserving % historical pre-2026-12-01 fee group(s) with legacy duplicate pending mock orders (no automatic mutation applied).', v_pre_cutoff_dup_pending;
    END IF;
END
$$;

-- ============================================================================
-- 2. CONSTRAINTS, DEFAULTS & PARTIAL UNIQUE INDEXES ON `public.payments`
-- ============================================================================

-- Fix dangerous legacy default where `payment_status` defaulted to `'completed'`
ALTER TABLE public.payments
    ALTER COLUMN payment_status SET DEFAULT 'pending';

ALTER TABLE public.payments
    DROP CONSTRAINT IF EXISTS payments_status_check;

ALTER TABLE public.payments
    ADD CONSTRAINT payments_status_check
    CHECK (status IN (
        'pending',
        'pending_verification',
        'manual_pending',
        'completed',
        'verified',
        'failed',
        'rejected',
        'superseded'
    ));

ALTER TABLE public.payments
    DROP CONSTRAINT IF EXISTS payments_payment_status_check;

ALTER TABLE public.payments
    ADD CONSTRAINT payments_payment_status_check
    CHECK (
        payment_status IS NULL
        OR payment_status IN (
            'pending',
            'pending_verification',
            'manual_pending',
            'completed',
            'verified',
            'partial',
            'overpaid',
            'failed',
            'rejected',
            'superseded'
        )
    );

ALTER TABLE public.payments
    DROP CONSTRAINT IF EXISTS payments_payment_mode_check;

ALTER TABLE public.payments
    ADD CONSTRAINT payments_payment_mode_check
    CHECK (payment_mode IS NULL OR payment_mode IN ('manual', 'gateway'));

ALTER TABLE public.payments
    DROP CONSTRAINT IF EXISTS payments_fee_id_consistency_check;

ALTER TABLE public.payments
    ADD CONSTRAINT payments_fee_id_consistency_check
    CHECK (fee_id IS NULL OR student_fees_id IS NULL OR fee_id = student_fees_id);

ALTER TABLE public.payments
    DROP CONSTRAINT IF EXISTS payments_positive_amount_check;

ALTER TABLE public.payments
    ADD CONSTRAINT payments_positive_amount_check
    CHECK (
        (amount IS NULL OR amount > 0)
        AND (amount_paid IS NULL OR amount_paid > 0)
    );

-- Replace non-unique gateway_order_id index with partial unique indexes
DROP INDEX IF EXISTS public.payments_gateway_order_id_idx;

CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_gateway_order_id
    ON public.payments (gateway_order_id)
    WHERE gateway_order_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_gateway_payment_id
    ON public.payments (gateway_payment_id)
    WHERE gateway_payment_id IS NOT NULL;

-- Prospective single active pending payment (gateway OR manual) per fee
-- Scoped >= 2026-12-01 UTC so legacy pre-cutoff mock duplicates stay intact without auto-mutation.
CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_prospective_single_active_per_fee
    ON public.payments (COALESCE(student_fees_id, fee_id))
    WHERE COALESCE(student_fees_id, fee_id) IS NOT NULL
      AND created_at >= '2026-12-01T00:00:00Z'::timestamptz
      AND (
          status IN ('pending', 'pending_verification', 'manual_pending')
          OR payment_status IN ('pending', 'pending_verification', 'manual_pending')
      );

-- ============================================================================
-- 3. WEBHOOK / GATEWAY EVENT IDEMPOTENCY TABLE
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.payment_gateway_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider TEXT NOT NULL,
    provider_event_id TEXT NOT NULL,
    gateway_order_id TEXT,
    gateway_payment_id TEXT,
    payment_id UUID REFERENCES public.payments(id) ON DELETE SET NULL,
    event_type TEXT NOT NULL,
    payload_hash TEXT,
    processing_status TEXT NOT NULL DEFAULT 'processed',
    processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_gateway_events_provider_event
    ON public.payment_gateway_events (provider, provider_event_id);

CREATE INDEX IF NOT EXISTS idx_payment_gateway_events_order_id
    ON public.payment_gateway_events (gateway_order_id)
    WHERE gateway_order_id IS NOT NULL;

ALTER TABLE public.payment_gateway_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE public.payment_gateway_events FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.payment_gateway_events TO service_role;

-- ============================================================================
-- 4. STUDENT_FEES & PAYMENTS TABLE PRIVILEGE / RLS HARDENING
-- ============================================================================
ALTER TABLE public.student_fees
    DROP CONSTRAINT IF EXISTS student_fees_status_check;

ALTER TABLE public.student_fees
    ADD CONSTRAINT student_fees_status_check
    CHECK (status IN (
        'pending',
        'partially_paid',
        'pending_verification',
        'paid',
        'overdue',
        'cancelled'
    ));

ALTER TABLE public.student_fees ENABLE ROW LEVEL SECURITY;

-- Close historical owner FOR ALL direct-write policy on student_fees;
-- keep student & super_admin SELECT policies untouched.
DROP POLICY IF EXISTS "Owners can read/write fees for their hostels" ON public.student_fees;
DROP POLICY IF EXISTS "Owners can read fees for their hostels" ON public.student_fees;
DROP POLICY IF EXISTS "Authorized users read student fees" ON public.student_fees;
DROP POLICY IF EXISTS "Students, parents, and admins can read authorized fees" ON public.student_fees;

CREATE POLICY "Owners can read fees for their hostels"
    ON public.student_fees
    FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.hostels h
            WHERE h.id = hostel_id
              AND h.owner_id = (SELECT auth.uid())
        )
    );

CREATE POLICY "Students, parents, and admins can read authorized fees"
    ON public.student_fees
    FOR SELECT
    TO authenticated
    USING (
        (SELECT auth.uid()) = (
            SELECT p.user_id
            FROM public.profiles p
            JOIN public.students s ON s.profile_id = p.id
            WHERE s.id = student_fees.student_id
        )
        OR public.is_parent_of((SELECT auth.uid()), student_id)
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

REVOKE ALL PRIVILEGES ON TABLE public.student_fees FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.student_fees TO authenticated;
GRANT ALL PRIVILEGES ON TABLE public.student_fees TO service_role;

-- Re-assert strict read-only authenticated access on public.payments
REVOKE ALL PRIVILEGES ON TABLE public.payments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.payments TO authenticated;
GRANT ALL PRIVILEGES ON TABLE public.payments TO service_role;

-- ============================================================================
-- 5. DROP LEGACY / SIGNATURE-MISMATCHED PAYMENT RPCS SAFELY (NO CASCADE)
-- ============================================================================
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT p.oid::regprocedure AS sig
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN (
              '_resolve_student_auth_user_id',
              'mark_fee_paid_manual',
              'send_fee_payment_reminder',
              'create_gateway_payment_order',
              'attach_gateway_order_reference',
              'mark_gateway_order_ambiguous',
              'confirm_gateway_payment',
              'fail_gateway_payment'
          )
    LOOP
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', r.sig);
        EXECUTE pg_catalog.format('DROP FUNCTION IF EXISTS %s', r.sig);
    END LOOP;
END
$$;

-- ============================================================================
-- 6. PERMANENT DEPRECATION GUARD: public.mark_payment_paid
-- ============================================================================
CREATE OR REPLACE FUNCTION public.mark_payment_paid(p_fee_id UUID)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    RAISE EXCEPTION 'mark_payment_paid is permanently deprecated and disabled. Use mark_fee_paid_manual or verify_student_payment instead.';
END;
$$;

REVOKE ALL ON FUNCTION public.mark_payment_paid(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_payment_paid(UUID) TO service_role;

-- Internal helper: resolve a student/profile reference to a verified auth.users(id)
CREATE OR REPLACE FUNCTION public._resolve_student_auth_user_id(p_student_id UUID)
RETURNS UUID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_user_id UUID;
BEGIN
    IF p_student_id IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT u.id
    INTO v_user_id
    FROM public.students s
    LEFT JOIN public.profiles p
        ON p.id = s.profile_id OR p.user_id = s.profile_id
    LEFT JOIN auth.users u
        ON u.id = COALESCE(p.user_id, s.profile_id)
    WHERE s.id = p_student_id
       OR s.profile_id = p_student_id
       OR p.id = p_student_id
       OR p.user_id = p_student_id
    LIMIT 1;

    IF v_user_id IS NULL THEN
        SELECT p.user_id
        INTO v_user_id
        FROM public.profiles p
        JOIN auth.users u ON u.id = p.user_id
        WHERE p.id = p_student_id OR p.user_id = p_student_id
        LIMIT 1;
    END IF;

    IF v_user_id IS NULL THEN
        SELECT id
        INTO v_user_id
        FROM auth.users
        WHERE id = p_student_id
        LIMIT 1;
    END IF;

    RETURN v_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public._resolve_student_auth_user_id(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._resolve_student_auth_user_id(UUID) TO service_role;

-- ============================================================================
-- 7. HARDENED MANUAL FEE SETTLEMENT: public.mark_fee_paid_manual
--    - Authoritative rent ledger (`student_fees`) only
--    - Ignores caller-supplied `p_verified_by` and derives profile via `auth.uid()`
--    - Preserves `allocation_id` and sets valid `profiles(id)` in `verified_by`
--    - NEVER overwrites or supersedes `payment_mode = 'gateway'` / `gateway_order_id` rows
--    - Uses only live columns (no `paid_at`, `auto_verified`, or `student_fees.updated_at`)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.mark_fee_paid_manual(
    p_student_fees_id UUID,
    p_amount NUMERIC DEFAULT NULL,
    p_payment_method TEXT DEFAULT 'manual',
    p_date DATE DEFAULT NULL,
    p_notes TEXT DEFAULT NULL,
    p_verified_by UUID DEFAULT NULL,
    p_reference_number TEXT DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_auth_id UUID := auth.uid();
    v_jwt_role TEXT := pg_catalog.current_setting('request.jwt.claim.role', true);
    v_verifier_profile_id UUID;
    v_student_user_id UUID;
    v_fee RECORD;
    v_invoice_total NUMERIC;
    v_already_paid NUMERIC := 0;
    v_remaining NUMERIC := 0;
    v_effective_amount NUMERIC;
    v_normalized_method TEXT;
    v_trimmed_ref TEXT;
    v_effective_notes TEXT;
    v_paid_timestamp TIMESTAMPTZ;
    v_paid_date DATE;
    v_existing_row RECORD;
    v_manual_pending_id UUID;
    v_active_gateway_id UUID;
    v_new_total_paid NUMERIC;
    v_new_payment_status TEXT;
    v_new_fee_status TEXT;
    v_period_label TEXT;
BEGIN
    IF p_student_fees_id IS NULL THEN
        RAISE EXCEPTION 'Fee ID is required';
    END IF;

    v_normalized_method := lower(trim(COALESCE(p_payment_method, 'manual')));
    IF v_normalized_method NOT IN ('manual', 'cash', 'upi', 'bank', 'card') THEN
        RAISE EXCEPTION 'Invalid manual payment method: %. Allowed: manual, cash, upi, bank, card', v_normalized_method;
    END IF;

    v_trimmed_ref := NULLIF(trim(COALESCE(p_reference_number, '')), '');
    IF v_trimmed_ref IS NOT NULL AND pg_catalog.char_length(v_trimmed_ref) > 120 THEN
        RAISE EXCEPTION 'Transaction reference number is too long (maximum 120 characters)';
    END IF;

    -- Lock fee row FIRST (canonical lock order: student_fees -> payments)
    SELECT
        sf.id,
        sf.student_id,
        sf.allocation_id,
        sf.hostel_id,
        sf.month_year,
        sf.amount,
        sf.amount_due,
        sf.status,
        h.owner_id AS hostel_owner_id
    INTO v_fee
    FROM public.student_fees sf
    JOIN public.hostels h ON h.id = sf.hostel_id
    WHERE sf.id = p_student_fees_id
    FOR UPDATE OF sf;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Fee record not found';
    END IF;

    -- Caller authorization
    IF v_caller_auth_id IS NULL THEN
        IF v_jwt_role = 'service_role' THEN
            v_verifier_profile_id := NULL;
        ELSE
            RAISE EXCEPTION 'Authentication required to record manual fee payment';
        END IF;
    ELSE
        IF NOT (
            v_fee.hostel_owner_id = v_caller_auth_id
            OR EXISTS (
                SELECT 1
                FROM public.profiles p
                WHERE p.user_id = v_caller_auth_id
                  AND p.role = 'super_admin'
            )
            OR public.has_role(v_caller_auth_id, 'super_admin'::public.app_role)
        ) THEN
            RAISE EXCEPTION 'Forbidden: You are not authorized to settle fees for this hostel';
        END IF;

        -- Derive verified_by strictly from auth.uid() -> profiles.id (ignore p_verified_by)
        SELECT id
        INTO v_verifier_profile_id
        FROM public.profiles
        WHERE user_id = v_caller_auth_id
        LIMIT 1;
    END IF;

    IF v_fee.status = 'cancelled' THEN
        RAISE EXCEPTION 'Cannot settle a cancelled fee';
    END IF;

    v_invoice_total := COALESCE(NULLIF(v_fee.amount_due, 0), NULLIF(v_fee.amount, 0), 0);
    IF v_invoice_total <= 0 THEN
        RAISE EXCEPTION 'Invalid fee amount: invoice total must be positive';
    END IF;

    -- Lock all payment ledger rows for this fee SECOND
    FOR v_existing_row IN
        SELECT
            id,
            fee_id,
            student_fees_id,
            amount,
            amount_paid,
            status,
            payment_status,
            payment_mode,
            gateway_order_id,
            created_at
        FROM public.payments
        WHERE student_fees_id = p_student_fees_id
           OR fee_id = p_student_fees_id
        ORDER BY created_at ASC, id ASC
        FOR UPDATE
    LOOP
        IF v_existing_row.fee_id IS NOT NULL
           AND v_existing_row.student_fees_id IS NOT NULL
           AND v_existing_row.fee_id <> v_existing_row.student_fees_id THEN
            RAISE EXCEPTION 'Data integrity error: Payment record % has mismatched fee_id and student_fees_id', v_existing_row.id;
        END IF;

        IF v_existing_row.status IN ('completed', 'verified')
           AND (
               v_existing_row.payment_status IS NULL
               OR v_existing_row.payment_status IN ('completed', 'verified', 'partial', 'overpaid')
           ) THEN
            v_already_paid := v_already_paid + COALESCE(NULLIF(v_existing_row.amount_paid, 0), NULLIF(v_existing_row.amount, 0), 0);
        END IF;

        -- Track any pending manual proof vs active gateway order separately
        IF (
            v_existing_row.status IN ('pending', 'pending_verification', 'manual_pending')
            OR v_existing_row.payment_status IN ('pending', 'pending_verification', 'manual_pending')
        ) THEN
            IF v_existing_row.payment_mode = 'gateway'
               OR (v_existing_row.gateway_order_id IS NOT NULL AND v_existing_row.created_at >= '2026-12-01T00:00:00Z'::timestamptz) THEN
                v_active_gateway_id := COALESCE(v_active_gateway_id, v_existing_row.id);
            ELSIF v_existing_row.status = 'pending_verification' OR v_existing_row.payment_status = 'pending_verification' THEN
                v_manual_pending_id := COALESCE(v_manual_pending_id, v_existing_row.id);
            END IF;
        END IF;
    END LOOP;

    v_remaining := GREATEST(v_invoice_total - v_already_paid, 0);

    IF v_fee.status = 'paid' OR v_remaining <= 0 THEN
        RAISE EXCEPTION 'Fee is already fully paid';
    END IF;

    -- Do not silently steal or overwrite an in-flight gateway session
    IF v_active_gateway_id IS NOT NULL THEN
        RAISE EXCEPTION 'An active online gateway payment order is pending for this fee. Wait for reconciliation or cancel it before manual settlement.';
    END IF;

    v_effective_amount := COALESCE(p_amount, v_remaining);
    IF v_effective_amount <= 0 THEN
        RAISE EXCEPTION 'Payment amount must be greater than zero';
    END IF;

    IF v_effective_amount > v_remaining THEN
        RAISE EXCEPTION 'Payment amount (%) exceeds remaining balance (%)', v_effective_amount, v_remaining;
    END IF;

    v_paid_date := COALESCE(p_date, CURRENT_DATE);
    v_paid_timestamp := CASE
        WHEN p_date IS NOT NULL THEN pg_catalog.timezone('UTC', p_date::timestamp)
        ELSE pg_catalog.now()
    END;

    v_effective_notes := NULLIF(trim(COALESCE(p_notes, '')), '');
    IF v_effective_notes IS NULL THEN
        v_effective_notes := 'Manual fee payment recorded by owner';
    END IF;
    IF v_caller_auth_id IS NULL THEN
        v_effective_notes := v_effective_notes || ' [Processed via service_role]';
    END IF;

    v_new_total_paid := v_already_paid + v_effective_amount;
    IF v_new_total_paid >= v_invoice_total THEN
        v_new_fee_status := 'paid';
        v_new_payment_status := 'completed';
    ELSE
        v_new_fee_status := 'partially_paid';
        v_new_payment_status := 'partial';
    END IF;

    -- Claim ONLY a pending manual proof if present (never gateway orders)
    IF v_manual_pending_id IS NOT NULL THEN
        UPDATE public.payments
        SET student_fees_id = p_student_fees_id,
            fee_id = p_student_fees_id,
            allocation_id = COALESCE(allocation_id, v_fee.allocation_id),
            amount = v_effective_amount,
            amount_paid = v_effective_amount,
            payment_method = v_normalized_method,
            payment_mode = 'manual',
            payment_type = CASE
                WHEN lower(trim(COALESCE(v_fee.month_year, ''))) = 'deposit' THEN 'deposit'
                ELSE 'rent'
            END,
            reference_number = COALESCE(v_trimmed_ref, reference_number),
            status = 'completed',
            payment_status = v_new_payment_status,
            paid_date = v_paid_timestamp,
            verified_by = v_verifier_profile_id,
            verified_at = pg_catalog.now(),
            notes = CASE
                WHEN NULLIF(trim(COALESCE(notes, '')), '') IS NOT NULL
                    THEN trim(notes) || ' | ' || v_effective_notes
                ELSE v_effective_notes
            END
        WHERE id = v_manual_pending_id
          AND (payment_mode IS NULL OR payment_mode = 'manual')
          AND gateway_order_id IS NULL;
    ELSE
        INSERT INTO public.payments (
            student_fees_id,
            fee_id,
            student_id,
            allocation_id,
            hostel_id,
            amount,
            amount_paid,
            payment_method,
            payment_mode,
            payment_type,
            reference_number,
            status,
            payment_status,
            paid_date,
            verified_by,
            verified_at,
            notes,
            created_at
        ) VALUES (
            p_student_fees_id,
            p_student_fees_id,
            v_fee.student_id,
            v_fee.allocation_id,
            v_fee.hostel_id,
            v_effective_amount,
            v_effective_amount,
            v_normalized_method,
            'manual',
            CASE
                WHEN lower(trim(COALESCE(v_fee.month_year, ''))) = 'deposit' THEN 'deposit'
                ELSE 'rent'
            END,
            v_trimmed_ref,
            'completed',
            v_new_payment_status,
            v_paid_timestamp,
            v_verifier_profile_id,
            pg_catalog.now(),
            v_effective_notes,
            pg_catalog.now()
        );
    END IF;

    UPDATE public.student_fees
    SET status = v_new_fee_status,
        paid_date = CASE
            WHEN v_new_fee_status = 'paid' THEN COALESCE(paid_date, v_paid_date)
            ELSE paid_date
        END,
        payment_method = v_normalized_method
    WHERE id = p_student_fees_id;

    -- Server-side student notification within the settlement transaction
    IF v_fee.student_id IS NOT NULL THEN
        v_student_user_id := public._resolve_student_auth_user_id(v_fee.student_id);

        IF v_student_user_id IS NOT NULL THEN
            v_period_label := COALESCE(NULLIF(trim(COALESCE(v_fee.month_year, '')), ''), 'current period');
            INSERT INTO public.notifications (user_id, title, message, type)
            VALUES (
                v_student_user_id,
                CASE
                    WHEN v_new_fee_status = 'paid' THEN 'Fee Payment Confirmed'
                    ELSE 'Partial Fee Payment Recorded'
                END,
                CASE
                    WHEN v_new_fee_status = 'paid'
                        THEN 'Your payment of ₹' || v_effective_amount || ' for ' || v_period_label || ' has been confirmed by the hostel owner.'
                    ELSE 'A partial payment of ₹' || v_effective_amount || ' for ' || v_period_label || ' has been recorded. Remaining balance: ₹' || GREATEST(v_invoice_total - v_new_total_paid, 0) || '.'
                END,
                'payment'
            );
        END IF;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_fee_paid_manual(UUID, NUMERIC, TEXT, DATE, TEXT, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_fee_paid_manual(UUID, NUMERIC, TEXT, DATE, TEXT, UUID, TEXT) TO authenticated, service_role;

-- ============================================================================
-- 8. HARDENED STUDENT MANUAL SUBMISSION: public.record_student_payment
--    - `SET search_path = ''`, live columns only, blocks cancelled fees and
--      concurrent active gateway orders OR concurrent pending manual proofs
-- ============================================================================
CREATE OR REPLACE FUNCTION public.record_student_payment(
    p_student_fees_id UUID,
    p_amount NUMERIC,
    p_payment_method TEXT,
    p_reference_number TEXT,
    p_proof_url TEXT DEFAULT NULL,
    p_notes TEXT DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_id UUID := auth.uid();
    v_jwt_role TEXT := pg_catalog.current_setting('request.jwt.claim.role', true);
    v_fee RECORD;
    v_normalized_method TEXT;
    v_trimmed_ref TEXT;
    v_trimmed_proof TEXT;
    v_effective_notes TEXT;
    v_already_paid NUMERIC := 0;
    v_remaining_balance NUMERIC := 0;
    v_submitted_amount NUMERIC := 0;
    v_student_full_name TEXT;
    v_hostel_owner_id UUID;
    v_existing RECORD;
    v_is_student_owner BOOLEAN := FALSE;
BEGIN
    IF p_student_fees_id IS NULL THEN
        RAISE EXCEPTION 'Fee ID is required';
    END IF;

    v_normalized_method := lower(trim(COALESCE(p_payment_method, '')));
    IF v_normalized_method NOT IN ('upi', 'bank', 'cash', 'card') THEN
        RAISE EXCEPTION 'Invalid payment method: must be upi, bank, cash, or card';
    END IF;

    IF p_amount IS NOT NULL AND p_amount <= 0 THEN
        RAISE EXCEPTION 'Payment amount must be greater than zero';
    END IF;

    v_trimmed_ref := NULLIF(trim(COALESCE(p_reference_number, '')), '');
    IF v_normalized_method IN ('upi', 'bank', 'card') AND v_trimmed_ref IS NULL THEN
        RAISE EXCEPTION 'Transaction reference number / UTR is required for % payments', v_normalized_method;
    END IF;

    IF v_trimmed_ref IS NOT NULL AND pg_catalog.char_length(v_trimmed_ref) > 120 THEN
        RAISE EXCEPTION 'Transaction reference number is too long (maximum 120 characters)';
    END IF;

    v_trimmed_proof := NULLIF(trim(COALESCE(p_proof_url, '')), '');
    IF v_trimmed_proof IS NOT NULL THEN
        IF v_trimmed_proof ~* '^(javascript|data|vbscript|file):' THEN
            RAISE EXCEPTION 'Disallowed URI scheme in proof URL';
        END IF;
        IF v_trimmed_proof !~* '^https?://[^\s/$.?#].[^\s]*$'
           AND v_trimmed_proof !~* '^/?(storage/v1/object/|payments/receipts/|receipts/)' THEN
            RAISE EXCEPTION 'Invalid proof URL format';
        END IF;
    END IF;

    -- Lock student_fees FIRST
    SELECT
        sf.id,
        sf.student_id,
        sf.allocation_id,
        sf.hostel_id,
        sf.month_year,
        sf.status,
        COALESCE(NULLIF(sf.amount_due, 0), NULLIF(sf.amount, 0), 0) AS invoice_total
    INTO v_fee
    FROM public.student_fees sf
    WHERE sf.id = p_student_fees_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Fee record not found';
    END IF;

    -- Authorize caller as matching student (or service_role)
    IF v_caller_id IS NULL THEN
        IF v_jwt_role <> 'service_role' THEN
            RAISE EXCEPTION 'Authentication required to submit payment';
        END IF;
    ELSE
        SELECT EXISTS (
            SELECT 1
            FROM public.students s
            LEFT JOIN public.profiles p ON p.id = s.profile_id
            WHERE (
                s.id = v_fee.student_id
                OR s.profile_id = v_fee.student_id
                OR p.id = v_fee.student_id
                OR p.user_id = v_fee.student_id
            )
              AND (s.profile_id = v_caller_id OR p.user_id = v_caller_id)
        )
        INTO v_is_student_owner;

        IF NOT v_is_student_owner THEN
            RAISE EXCEPTION 'Forbidden: You are not authorized to submit payments for this fee';
        END IF;
    END IF;

    IF v_fee.status = 'cancelled' THEN
        RAISE EXCEPTION 'Cannot submit payment for a cancelled fee';
    END IF;

    IF v_fee.status = 'paid' THEN
        RAISE EXCEPTION 'Fee is already fully paid';
    END IF;

    -- Lock existing payment rows SECOND
    FOR v_existing IN
        SELECT
            id,
            fee_id,
            student_fees_id,
            amount,
            amount_paid,
            status,
            payment_status,
            payment_mode,
            gateway_order_id,
            created_at
        FROM public.payments
        WHERE student_fees_id = p_student_fees_id
           OR fee_id = p_student_fees_id
        ORDER BY created_at ASC, id ASC
        FOR UPDATE
    LOOP
        IF v_existing.fee_id IS NOT NULL
           AND v_existing.student_fees_id IS NOT NULL
           AND v_existing.fee_id <> v_existing.student_fees_id THEN
            RAISE EXCEPTION 'Data integrity error: Payment record for fee % has mismatched fee_id and student_fees_id', p_student_fees_id;
        END IF;

        IF v_existing.status = 'pending_verification' OR v_existing.payment_status = 'pending_verification' THEN
            RAISE EXCEPTION 'A payment proof submission is already pending verification for this fee';
        END IF;

        IF (v_existing.status IN ('pending', 'manual_pending') OR v_existing.payment_status IN ('pending', 'manual_pending'))
           AND (
               v_existing.payment_mode = 'gateway'
               OR (v_existing.gateway_order_id IS NOT NULL AND v_existing.created_at >= '2026-12-01T00:00:00Z'::timestamptz)
           ) THEN
            RAISE EXCEPTION 'An online payment session is already pending for this fee';
        END IF;

        IF v_existing.status IN ('completed', 'verified')
           AND (
               v_existing.payment_status IS NULL
               OR v_existing.payment_status IN ('completed', 'verified', 'partial', 'overpaid')
           ) THEN
            v_already_paid := v_already_paid + COALESCE(NULLIF(v_existing.amount_paid, 0), NULLIF(v_existing.amount, 0), 0);
        END IF;
    END LOOP;

    v_remaining_balance := GREATEST(v_fee.invoice_total - v_already_paid, 0);
    IF v_remaining_balance <= 0 THEN
        RAISE EXCEPTION 'Fee is already fully paid';
    END IF;

    IF COALESCE(p_amount, v_remaining_balance) > v_remaining_balance THEN
        RAISE EXCEPTION 'Payment amount (%) exceeds remaining balance (%)', COALESCE(p_amount, v_remaining_balance), v_remaining_balance;
    END IF;

    v_submitted_amount := COALESCE(p_amount, v_remaining_balance);

    v_effective_notes := NULLIF(trim(COALESCE(p_notes, '')), '');
    IF v_trimmed_proof IS NOT NULL THEN
        IF v_effective_notes IS NOT NULL THEN
            v_effective_notes := v_effective_notes || ' [Receipt: ' || v_trimmed_proof || ']';
        ELSE
            v_effective_notes := '[Receipt: ' || v_trimmed_proof || ']';
        END IF;
    END IF;

    INSERT INTO public.payments (
        student_fees_id,
        fee_id,
        student_id,
        allocation_id,
        hostel_id,
        amount,
        amount_paid,
        payment_method,
        payment_mode,
        payment_type,
        reference_number,
        status,
        payment_status,
        verified_by,
        verified_at,
        notes,
        paid_date,
        created_at
    ) VALUES (
        p_student_fees_id,
        p_student_fees_id,
        v_fee.student_id,
        v_fee.allocation_id,
        v_fee.hostel_id,
        v_submitted_amount,
        v_submitted_amount,
        v_normalized_method,
        'manual',
        CASE
            WHEN lower(trim(COALESCE(v_fee.month_year, ''))) = 'deposit' THEN 'deposit'
            ELSE 'rent'
        END,
        v_trimmed_ref,
        'pending_verification',
        'pending_verification',
        NULL,
        NULL,
        v_effective_notes,
        NULL,
        pg_catalog.now()
    );

    UPDATE public.student_fees
    SET status = CASE WHEN status = 'pending' THEN 'pending_verification' ELSE status END,
        payment_method = v_normalized_method
    WHERE id = p_student_fees_id;

    -- Server-side notification to hostel owner within the same transaction
    SELECT p.full_name
    INTO v_student_full_name
    FROM public.students s
    LEFT JOIN public.profiles p ON p.id = s.profile_id OR p.user_id = s.profile_id
    WHERE s.id = v_fee.student_id
       OR s.profile_id = v_fee.student_id
       OR p.id = v_fee.student_id
       OR p.user_id = v_fee.student_id
    LIMIT 1;

    IF NULLIF(trim(COALESCE(v_student_full_name, '')), '') IS NULL AND v_fee.allocation_id IS NOT NULL THEN
        SELECT ra.student_name
        INTO v_student_full_name
        FROM public.room_allocations ra
        WHERE ra.id = v_fee.allocation_id
        LIMIT 1;
    END IF;

    SELECT h.owner_id
    INTO v_hostel_owner_id
    FROM public.hostels h
    WHERE h.id = v_fee.hostel_id;

    IF v_hostel_owner_id IS NOT NULL THEN
        INSERT INTO public.notifications (user_id, title, message, type)
        VALUES (
            v_hostel_owner_id,
            'Payment Proof Submitted',
            COALESCE(NULLIF(trim(COALESCE(v_student_full_name, '')), ''), 'A student')
                || ' has submitted payment proof of ₹'
                || v_submitted_amount
                || ' for '
                || COALESCE(NULLIF(trim(COALESCE(v_fee.month_year, '')), ''), 'fee invoice'),
            'payment'
        );
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_student_payment(
    p_student_fees_id UUID,
    p_reference_number TEXT,
    p_proof_url TEXT
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.record_student_payment(
        p_student_fees_id => p_student_fees_id,
        p_amount => NULL,
        p_payment_method => 'upi',
        p_reference_number => p_reference_number,
        p_proof_url => p_proof_url,
        p_notes => NULL
    );
END;
$$;

REVOKE ALL ON FUNCTION public.record_student_payment(UUID, NUMERIC, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_student_payment(UUID, NUMERIC, TEXT, TEXT, TEXT, TEXT) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.record_student_payment(UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_student_payment(UUID, TEXT, TEXT) TO authenticated, service_role;

-- ============================================================================
-- 9. HARDENED OWNER MANUAL VERIFICATION: public.verify_student_payment
--    - `SET search_path = ''`, locks `student_fees` -> `payments`
--    - Strictly rejects `payment_mode = 'gateway'` / `gateway_order_id IS NOT NULL`
--    - Rejects cancelled fees
-- ============================================================================
CREATE OR REPLACE FUNCTION public.verify_student_payment(
    p_payment_id UUID,
    p_action TEXT,
    p_verified_amount NUMERIC DEFAULT NULL,
    p_notes TEXT DEFAULT NULL
)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_auth_id UUID := auth.uid();
    v_jwt_role TEXT := pg_catalog.current_setting('request.jwt.claim.role', true);
    v_verifier_profile_id UUID;
    v_payment_meta RECORD;
    v_payment RECORD;
    v_fee RECORD;
    v_action TEXT;
    v_target_fee_id UUID;
    v_submitted_amount NUMERIC;
    v_approved_amount NUMERIC;
    v_already_paid NUMERIC := 0;
    v_invoice_total NUMERIC := 0;
    v_remaining_before NUMERIC := 0;
    v_new_total_paid NUMERIC := 0;
    v_new_payment_status TEXT;
    v_new_fee_status TEXT;
    v_row RECORD;
    v_has_other_pending_manual BOOLEAN := FALSE;
    v_student_user_id UUID;
    v_period_label TEXT;
BEGIN
    IF p_payment_id IS NULL THEN
        RAISE EXCEPTION 'Payment ID is required';
    END IF;

    v_action := lower(trim(COALESCE(p_action, '')));
    IF v_action NOT IN ('verify', 'approve', 'reject') THEN
        RAISE EXCEPTION 'Invalid verification action: %. Must be approve/verify or reject', v_action;
    END IF;

    -- Discover linked fee ID first without taking out-of-order lock
    SELECT
        p.id,
        COALESCE(p.student_fees_id, p.fee_id) AS linked_fee_id,
        p.student_fees_id,
        p.fee_id,
        p.payment_mode,
        p.gateway_order_id
    INTO v_payment_meta
    FROM public.payments p
    WHERE p.id = p_payment_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payment record not found';
    END IF;

    IF v_payment_meta.fee_id IS NOT NULL
       AND v_payment_meta.student_fees_id IS NOT NULL
       AND v_payment_meta.fee_id <> v_payment_meta.student_fees_id THEN
        RAISE EXCEPTION 'Data integrity error: Payment record % has mismatched fee_id (%) and student_fees_id (%)',
            p_payment_id, v_payment_meta.fee_id, v_payment_meta.student_fees_id;
    END IF;

    IF v_payment_meta.payment_mode = 'gateway' OR v_payment_meta.gateway_order_id IS NOT NULL THEN
        RAISE EXCEPTION 'Gateway payment orders cannot be manually verified or rejected here';
    END IF;

    v_target_fee_id := v_payment_meta.linked_fee_id;
    IF v_target_fee_id IS NULL THEN
        RAISE EXCEPTION 'Payment record has no linked fee record';
    END IF;

    -- Lock student_fees FIRST
    SELECT
        sf.id,
        sf.student_id,
        sf.allocation_id,
        sf.hostel_id,
        sf.month_year,
        sf.status,
        COALESCE(NULLIF(sf.amount_due, 0), NULLIF(sf.amount, 0), 0) AS invoice_total,
        h.owner_id AS hostel_owner_id
    INTO v_fee
    FROM public.student_fees sf
    JOIN public.hostels h ON h.id = sf.hostel_id
    WHERE sf.id = v_target_fee_id
    FOR UPDATE OF sf;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Associated student fee record not found';
    END IF;

    -- Caller authorization
    IF v_caller_auth_id IS NULL THEN
        IF v_jwt_role = 'service_role' THEN
            v_verifier_profile_id := NULL;
        ELSE
            RAISE EXCEPTION 'Authentication required to verify payments';
        END IF;
    ELSE
        IF v_fee.hostel_owner_id IS NULL OR v_fee.hostel_owner_id IS DISTINCT FROM v_caller_auth_id THEN
            IF NOT (
                EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.user_id = v_caller_auth_id AND pr.role = 'super_admin')
                OR public.has_role(v_caller_auth_id, 'super_admin'::public.app_role)
            ) THEN
                RAISE EXCEPTION 'Unauthorized: Caller does not own this hostel';
            END IF;
        END IF;

        SELECT id
        INTO v_verifier_profile_id
        FROM public.profiles
        WHERE user_id = v_caller_auth_id
        LIMIT 1;
    END IF;

    -- Lock all payment rows for this fee SECOND
    FOR v_row IN
        SELECT *
        FROM public.payments
        WHERE student_fees_id = v_target_fee_id OR fee_id = v_target_fee_id
        ORDER BY created_at ASC, id ASC
        FOR UPDATE
    LOOP
        IF v_row.id = p_payment_id THEN
            v_payment := v_row;
        ELSIF v_row.status IN ('completed', 'verified')
              AND (
                  v_row.payment_status IS NULL
                  OR v_row.payment_status IN ('completed', 'verified', 'partial', 'overpaid')
              ) THEN
            v_already_paid := v_already_paid + COALESCE(NULLIF(v_row.amount_paid, 0), NULLIF(v_row.amount, 0), 0);
        ELSIF v_row.status = 'pending_verification' OR v_row.payment_status = 'pending_verification' THEN
            v_has_other_pending_manual := TRUE;
        END IF;
    END LOOP;

    IF v_payment.id IS NULL THEN
        RAISE EXCEPTION 'Payment record not found under fee lock';
    END IF;

    IF v_payment.payment_mode = 'gateway' OR v_payment.gateway_order_id IS NOT NULL THEN
        RAISE EXCEPTION 'Gateway payment orders cannot be manually verified or rejected here';
    END IF;

    IF v_payment.status = 'rejected' OR v_payment.payment_status = 'rejected' THEN
        IF v_action = 'reject' THEN
            RAISE EXCEPTION 'Payment is already rejected';
        END IF;
        RAISE EXCEPTION 'Invalid payment transition: a payment already rejected cannot subsequently be verified or approved';
    END IF;

    IF v_payment.status IN ('verified', 'completed') OR v_payment.payment_status IN ('verified', 'completed', 'partial', 'overpaid') THEN
        IF v_action = 'reject' THEN
            RAISE EXCEPTION 'Invalid payment transition: a verified payment cannot subsequently be rejected';
        END IF;
        IF p_verified_amount IS NOT NULL
           AND p_verified_amount <> COALESCE(NULLIF(v_payment.amount_paid, 0), NULLIF(v_payment.amount, 0), 0) THEN
            RAISE EXCEPTION 'Cannot modify the approved amount (%) of an already verified payment (%)',
                p_verified_amount, COALESCE(NULLIF(v_payment.amount_paid, 0), NULLIF(v_payment.amount, 0), 0);
        END IF;
        RAISE EXCEPTION 'Payment is already verified';
    END IF;

    IF v_fee.status = 'cancelled' THEN
        RAISE EXCEPTION 'Cannot verify or reject a payment linked to a cancelled fee';
    END IF;

    IF v_action = 'reject' THEN
        UPDATE public.payments
        SET status = 'rejected',
            payment_status = 'rejected',
            verified_by = v_verifier_profile_id,
            verified_at = pg_catalog.now(),
            paid_date = NULL,
            notes = CASE
                WHEN NULLIF(trim(COALESCE(p_notes, '')), '') IS NOT NULL
                    THEN COALESCE(NULLIF(trim(COALESCE(notes, '')), '') || ' | Rejection Reason: ', 'Rejection Reason: ') || trim(p_notes)
                ELSE notes
            END
        WHERE id = p_payment_id;

        IF v_already_paid >= v_fee.invoice_total AND v_fee.invoice_total > 0 THEN
            v_new_fee_status := 'paid';
        ELSIF v_has_other_pending_manual THEN
            v_new_fee_status := 'pending_verification';
        ELSIF v_already_paid > 0 THEN
            v_new_fee_status := 'partially_paid';
        ELSE
            v_new_fee_status := 'pending';
        END IF;

        UPDATE public.student_fees
        SET status = v_new_fee_status
        WHERE id = v_target_fee_id
          AND status <> 'cancelled';

        -- Server-side student notification on rejection
        v_student_user_id := public._resolve_student_auth_user_id(v_fee.student_id);

        IF v_student_user_id IS NOT NULL THEN
            v_period_label := COALESCE(NULLIF(trim(COALESCE(v_fee.month_year, '')), ''), 'fee invoice');
            INSERT INTO public.notifications (user_id, title, message, type)
            VALUES (
                v_student_user_id,
                'Payment Rejected',
                'Your payment proof verification for '
                    || v_period_label
                    || ' has been rejected.'
                    || CASE
                        WHEN NULLIF(trim(COALESCE(p_notes, '')), '') IS NOT NULL
                            THEN ' Reason: ' || trim(p_notes)
                        ELSE ' Please submit updated proof.'
                    END,
                'payment'
            );
        END IF;

        RETURN pg_catalog.json_build_object(
            'success', true,
            'action', 'rejected',
            'payment_id', p_payment_id,
            'fee_id', v_target_fee_id,
            'fee_status', v_new_fee_status
        );
    END IF;

    -- Approve / verify manual submission
    v_invoice_total := v_fee.invoice_total;
    v_remaining_before := GREATEST(v_invoice_total - v_already_paid, 0);
    IF v_remaining_before <= 0 OR v_fee.status = 'paid' THEN
        RAISE EXCEPTION 'Fee is already fully paid';
    END IF;

    v_submitted_amount := COALESCE(NULLIF(v_payment.amount_paid, 0), NULLIF(v_payment.amount, 0), 0);
    v_approved_amount := COALESCE(p_verified_amount, v_submitted_amount);

    IF v_approved_amount IS NULL OR v_approved_amount <= 0 THEN
        RAISE EXCEPTION 'Approved payment amount must be greater than zero';
    END IF;

    IF v_submitted_amount > 0 AND v_approved_amount > v_submitted_amount THEN
        RAISE EXCEPTION 'Approved amount (%) cannot exceed the submitted payment amount (%)', v_approved_amount, v_submitted_amount;
    END IF;

    IF v_approved_amount > v_remaining_before THEN
        RAISE EXCEPTION 'Partial approval amount (%) cannot exceed the remaining invoice balance (%)', v_approved_amount, v_remaining_before;
    END IF;

    v_new_total_paid := v_already_paid + v_approved_amount;
    IF v_new_total_paid > v_invoice_total THEN
        v_new_payment_status := 'overpaid';
    ELSIF v_new_total_paid >= v_invoice_total THEN
        v_new_payment_status := 'verified';
    ELSE
        v_new_payment_status := 'partial';
    END IF;

    v_new_fee_status := CASE WHEN v_new_total_paid >= v_invoice_total THEN 'paid' ELSE 'partially_paid' END;

    UPDATE public.payments
    SET status = 'verified',
        payment_status = v_new_payment_status,
        amount = v_approved_amount,
        amount_paid = v_approved_amount,
        verified_by = v_verifier_profile_id,
        verified_at = pg_catalog.now(),
        paid_date = COALESCE(paid_date, pg_catalog.now()),
        notes = CASE
            WHEN NULLIF(trim(COALESCE(p_notes, '')), '') IS NOT NULL
                THEN COALESCE(NULLIF(trim(COALESCE(notes, '')), '') || ' | Verification: ', 'Verification: ') || trim(p_notes)
            ELSE notes
        END
    WHERE id = p_payment_id;

    UPDATE public.student_fees
    SET status = v_new_fee_status,
        paid_date = CASE WHEN v_new_fee_status = 'paid' THEN COALESCE(paid_date, CURRENT_DATE) ELSE paid_date END,
        payment_method = COALESCE(v_payment.payment_method, payment_method)
    WHERE id = v_target_fee_id;

    -- Server-side student notification on approval/partial verification
    v_student_user_id := public._resolve_student_auth_user_id(v_fee.student_id);

    IF v_student_user_id IS NOT NULL THEN
        v_period_label := COALESCE(NULLIF(trim(COALESCE(v_fee.month_year, '')), ''), 'fee invoice');
        INSERT INTO public.notifications (user_id, title, message, type)
        VALUES (
            v_student_user_id,
            CASE
                WHEN v_new_fee_status = 'paid' THEN 'Payment Verified'
                ELSE 'Partial Payment Recorded'
            END,
            CASE
                WHEN v_new_fee_status = 'paid'
                    THEN 'Your payment of ₹' || v_approved_amount || ' for ' || v_period_label || ' has been verified as PAID ✓.'
                ELSE 'Your partial payment of ₹' || v_approved_amount || ' for ' || v_period_label || ' has been verified. Remaining balance: ₹' || GREATEST(v_invoice_total - v_new_total_paid, 0) || '.'
            END,
            'payment'
        );
    END IF;

    RETURN pg_catalog.json_build_object(
        'success', true,
        'action', 'verified',
        'payment_id', p_payment_id,
        'fee_id', v_target_fee_id,
        'approved_amount', v_approved_amount,
        'fee_status', v_new_fee_status
    );
END;
$$;

REVOKE ALL ON FUNCTION public.verify_student_payment(UUID, TEXT, NUMERIC, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verify_student_payment(UUID, TEXT, NUMERIC, TEXT) TO authenticated, service_role;

-- ============================================================================
-- 9B. OWNER-AUTHORIZED PAYMENT REMINDER RPC: public.send_fee_payment_reminder
--     - `SECURITY DEFINER`, `SET search_path = ''`, explicit `public.` qualification
--     - Authenticated hostel owner / super_admin only (`anon` and `PUBLIC` revoked)
--     - Resolves fee -> hostel ownership & student auth.users identity safely
--     - Inserts server-side notification without weakening notifications RLS
-- ============================================================================
CREATE OR REPLACE FUNCTION public.send_fee_payment_reminder(
    p_student_fees_id UUID
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_auth_id UUID := auth.uid();
    v_fee RECORD;
    v_already_paid NUMERIC := 0;
    v_remaining_due NUMERIC := 0;
    v_student_user_id UUID;
    v_period_label TEXT;
    v_due_text TEXT;
    v_message TEXT;
    v_notification_id UUID;
BEGIN
    IF v_caller_auth_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required to send payment reminder';
    END IF;

    IF p_student_fees_id IS NULL THEN
        RAISE EXCEPTION 'Fee ID is required';
    END IF;

    SELECT
        sf.id,
        sf.student_id,
        sf.allocation_id,
        sf.hostel_id,
        sf.month_year,
        sf.due_date,
        sf.status,
        COALESCE(NULLIF(sf.amount_due, 0), NULLIF(sf.amount, 0), 0) AS invoice_total,
        h.owner_id AS hostel_owner_id,
        ra.hostel_id AS allocation_hostel_id,
        ra.student_id AS allocation_student_id
    INTO v_fee
    FROM public.student_fees sf
    JOIN public.hostels h ON h.id = sf.hostel_id
    LEFT JOIN public.room_allocations ra ON ra.id = sf.allocation_id
    WHERE sf.id = p_student_fees_id
    FOR UPDATE OF sf;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Fee record not found';
    END IF;

    IF v_fee.allocation_id IS NOT NULL AND v_fee.allocation_hostel_id IS DISTINCT FROM v_fee.hostel_id THEN
        RAISE EXCEPTION 'Data integrity error: Fee allocation belongs to another hostel';
    END IF;

    IF v_fee.hostel_owner_id IS NULL OR v_fee.hostel_owner_id IS DISTINCT FROM v_caller_auth_id THEN
        IF NOT (
            EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.user_id = v_caller_auth_id AND pr.role = 'super_admin')
            OR public.has_role(v_caller_auth_id, 'super_admin'::public.app_role)
        ) THEN
            RAISE EXCEPTION 'Forbidden: You are not authorized to send payment reminders for this hostel';
        END IF;
    END IF;

    IF v_fee.status = 'cancelled' THEN
        RAISE EXCEPTION 'Cannot send payment reminder for a cancelled fee';
    END IF;

    IF v_fee.status = 'paid' THEN
        RAISE EXCEPTION 'Cannot send payment reminder for an already paid fee';
    END IF;

    IF v_fee.status = 'pending_verification' THEN
        RAISE EXCEPTION 'A payment proof is already pending verification for this fee';
    END IF;

    IF v_fee.invoice_total <= 0 THEN
        RAISE EXCEPTION 'Invalid fee amount: invoice total must be positive';
    END IF;

    SELECT COALESCE(SUM(COALESCE(NULLIF(p.amount_paid, 0), NULLIF(p.amount, 0), 0)), 0)
    INTO v_already_paid
    FROM public.payments p
    WHERE (p.student_fees_id = p_student_fees_id OR p.fee_id = p_student_fees_id)
      AND p.status IN ('completed', 'verified')
      AND (p.payment_status IS NULL OR p.payment_status IN ('completed', 'verified', 'partial', 'overpaid'));

    v_remaining_due := GREATEST(v_fee.invoice_total - v_already_paid, 0);
    IF v_remaining_due <= 0 THEN
        RAISE EXCEPTION 'Fee balance is already settled';
    END IF;

    v_student_user_id := public._resolve_student_auth_user_id(
        COALESCE(v_fee.student_id, v_fee.allocation_student_id)
    );

    IF v_student_user_id IS NULL THEN
        RAISE EXCEPTION 'Student account not found for payment reminder';
    END IF;

    v_period_label := COALESCE(NULLIF(trim(COALESCE(v_fee.month_year, '')), ''), 'current period');
    v_due_text := CASE
        WHEN v_fee.due_date IS NOT NULL THEN pg_catalog.to_char(v_fee.due_date, 'DD Mon YYYY')
        ELSE 'as scheduled'
    END;
    v_message := 'Hi, this is a reminder to pay your '
        || CASE
            WHEN lower(trim(COALESCE(v_fee.month_year, ''))) = 'deposit' THEN 'deposit'
            ELSE 'rent'
        END
        || ' balance of ₹'
        || v_remaining_due
        || ' for '
        || v_period_label
        || ' (due '
        || v_due_text
        || ').';

    IF EXISTS (
        SELECT 1
        FROM public.notifications n
        WHERE n.user_id = v_student_user_id
          AND n.title = 'Payment Reminder'
          AND n.type = 'payment'
          AND n.message = v_message
          AND n.created_at >= pg_catalog.date_trunc('day', pg_catalog.now())
    ) THEN
        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'already_sent_today', true,
            'fee_id', v_fee.id,
            'remaining_due', v_remaining_due
        );
    END IF;

    INSERT INTO public.notifications (user_id, title, message, type)
    VALUES (
        v_student_user_id,
        'Payment Reminder',
        v_message,
        'payment'
    )
    RETURNING id INTO v_notification_id;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'already_sent_today', false,
        'notification_id', v_notification_id,
        'fee_id', v_fee.id,
        'remaining_due', v_remaining_due
    );
END;
$$;

REVOKE ALL ON FUNCTION public.send_fee_payment_reminder(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.send_fee_payment_reminder(UUID) TO authenticated;

-- ============================================================================
-- 10. HARDENED SEARCH PATH FOR DEPOSIT RPC: public.mark_deposit_paid
--     (Preserves exact signature/behavior from 20261101000000 with SET search_path = '')
-- ============================================================================
ALTER FUNCTION public.mark_deposit_paid(UUID, NUMERIC, DATE, TEXT, TEXT, TEXT)
    SET search_path = '';

-- ============================================================================
-- 11. COORDINATED PAYMENT GATEWAY RPC: create_gateway_payment_order
--     - `service_role` ONLY, `SET search_path = ''`, rent-only (`student_fees`)
--     - Enforces remaining rent balance (`COALESCE(amount_due, amount) - paid`)
--     - Blocks concurrent active gateway orders AND pending manual proofs
--     - Leaves `paid_date = NULL` until `confirm_gateway_payment`
-- ============================================================================
CREATE OR REPLACE FUNCTION public.create_gateway_payment_order(
    p_fee_id UUID,
    p_gateway_order_id TEXT,
    p_amount NUMERIC,
    p_notes TEXT DEFAULT NULL,
    p_payment_method TEXT DEFAULT 'gateway'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT := pg_catalog.current_setting('request.jwt.claim.role', true);
    v_fee RECORD;
    v_fee_total NUMERIC;
    v_already_paid NUMERIC := 0;
    v_remaining_due NUMERIC := 0;
    v_normalized_method TEXT;
    v_trimmed_order_id TEXT;
    v_row RECORD;
    v_active_gateway_order_id TEXT;
    v_active_gateway_payment_id UUID;
    v_pending_manual_id UUID;
    v_new_payment_id UUID;
    v_payment_type TEXT;
BEGIN
    IF v_jwt_role IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute create_gateway_payment_order';
    END IF;

    IF p_fee_id IS NULL THEN
        RAISE EXCEPTION 'Fee ID is required';
    END IF;

    v_trimmed_order_id := NULLIF(trim(COALESCE(p_gateway_order_id, '')), '');
    IF v_trimmed_order_id IS NULL THEN
        RAISE EXCEPTION 'Gateway order reference is required';
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Invalid payment amount: must be greater than zero';
    END IF;

    v_normalized_method := lower(trim(COALESCE(p_payment_method, 'gateway')));
    IF v_normalized_method = '' THEN
        v_normalized_method := 'gateway';
    END IF;

    -- 1. Lock student_fees FIRST
    SELECT
        sf.id,
        sf.student_id,
        sf.allocation_id,
        sf.hostel_id,
        sf.month_year,
        sf.status,
        COALESCE(NULLIF(sf.amount_due, 0), NULLIF(sf.amount, 0), 0) AS fee_total
    INTO v_fee
    FROM public.student_fees sf
    WHERE sf.id = p_fee_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Fee record not found';
    END IF;

    IF v_fee.status = 'cancelled' THEN
        RAISE EXCEPTION 'Cannot initiate online payment for a cancelled fee';
    END IF;

    IF v_fee.status = 'paid' THEN
        RAISE EXCEPTION 'Fee is already fully paid';
    END IF;

    v_fee_total := v_fee.fee_total;
    IF v_fee_total <= 0 THEN
        RAISE EXCEPTION 'Fee record has invalid zero amount';
    END IF;

    -- 2. Lock all payment rows for this fee SECOND
    FOR v_row IN
        SELECT
            id,
            fee_id,
            student_fees_id,
            amount,
            amount_paid,
            status,
            payment_status,
            payment_mode,
            gateway_order_id,
            reference_number,
            created_at
        FROM public.payments
        WHERE student_fees_id = p_fee_id
           OR fee_id = p_fee_id
        ORDER BY created_at ASC, id ASC
        FOR UPDATE
    LOOP
        IF v_row.fee_id IS NOT NULL
           AND v_row.student_fees_id IS NOT NULL
           AND v_row.fee_id <> v_row.student_fees_id THEN
            RAISE EXCEPTION 'Data integrity error: Payment % has mismatched fee_id and student_fees_id', v_row.id;
        END IF;

        IF v_row.status IN ('completed', 'verified')
           AND (
               v_row.payment_status IS NULL
               OR v_row.payment_status IN ('completed', 'verified', 'partial', 'overpaid')
           ) THEN
            v_already_paid := v_already_paid + COALESCE(NULLIF(v_row.amount_paid, 0), NULLIF(v_row.amount, 0), 0);
        END IF;

        IF v_row.status IN ('pending', 'pending_verification', 'manual_pending')
           OR v_row.payment_status IN ('pending', 'pending_verification', 'manual_pending') THEN
            IF v_row.payment_mode = 'gateway'
               OR (v_row.gateway_order_id IS NOT NULL AND v_row.created_at >= '2026-12-01T00:00:00Z'::timestamptz) THEN
                v_active_gateway_payment_id := COALESCE(v_active_gateway_payment_id, v_row.id);
                v_active_gateway_order_id := COALESCE(v_active_gateway_order_id, v_row.gateway_order_id, v_row.reference_number);
            ELSE
                v_pending_manual_id := COALESCE(v_pending_manual_id, v_row.id);
            END IF;
        END IF;
    END LOOP;

    v_remaining_due := GREATEST(v_fee_total - v_already_paid, 0);
    IF v_remaining_due <= 0 THEN
        RAISE EXCEPTION 'Fee is already fully settled';
    END IF;

    IF pg_catalog.abs(p_amount - v_remaining_due) > 0.01 THEN
        RAISE EXCEPTION 'Payment amount mismatch: expected remaining balance %, received %', v_remaining_due, p_amount;
    END IF;

    IF v_pending_manual_id IS NOT NULL THEN
        RETURN pg_catalog.jsonb_build_object(
            'success', false,
            'error', 'A manual payment proof submission is already pending verification for this fee',
            'conflict_type', 'manual_pending_verification',
            'active_payment_id', v_pending_manual_id
        );
    END IF;

    IF v_active_gateway_payment_id IS NOT NULL THEN
        RETURN pg_catalog.jsonb_build_object(
            'success', false,
            'error', 'An active payment session is already in progress for this fee',
            'conflict_type', 'gateway_order_pending',
            'active_payment_id', v_active_gateway_payment_id,
            'active_order_id', v_active_gateway_order_id
        );
    END IF;

    v_payment_type := CASE
        WHEN lower(trim(COALESCE(v_fee.month_year, ''))) = 'deposit' THEN 'deposit'
        ELSE 'rent'
    END;

    INSERT INTO public.payments (
        student_fees_id,
        fee_id,
        student_id,
        allocation_id,
        hostel_id,
        amount,
        amount_paid,
        payment_method,
        payment_type,
        payment_mode,
        gateway_order_id,
        reference_number,
        status,
        payment_status,
        paid_date,
        notes,
        created_at
    ) VALUES (
        p_fee_id,
        p_fee_id,
        v_fee.student_id,
        v_fee.allocation_id,
        v_fee.hostel_id,
        p_amount,
        p_amount,
        v_normalized_method,
        v_payment_type,
        'gateway',
        v_trimmed_order_id,
        v_trimmed_order_id,
        'pending',
        'pending',
        NULL,
        COALESCE(NULLIF(trim(COALESCE(p_notes, '')), ''), 'Gateway order initialized'),
        pg_catalog.now()
    )
    RETURNING id INTO v_new_payment_id;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'payment_id', v_new_payment_id,
        'fee_id', p_fee_id,
        'gateway_order_id', v_trimmed_order_id,
        'amount', p_amount,
        'remaining_due', v_remaining_due,
        'allocation_id', v_fee.allocation_id,
        'student_id', v_fee.student_id,
        'hostel_id', v_fee.hostel_id,
        'month_year', v_fee.month_year
    );
END;
$$;

REVOKE ALL ON FUNCTION public.create_gateway_payment_order(UUID, TEXT, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_gateway_payment_order(UUID, TEXT, NUMERIC, TEXT, TEXT) TO service_role;

-- ============================================================================
-- 12. GATEWAY ORDER REFERENCE ATTACHMENT / AMBIGUOUS AUDIT RPCS
--     Replaces direct `.from('payments').update(...)` in /api/payments/create-order
-- ============================================================================
CREATE OR REPLACE FUNCTION public.attach_gateway_order_reference(
    p_payment_id UUID,
    p_gateway_order_id TEXT,
    p_notes TEXT DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT := pg_catalog.current_setting('request.jwt.claim.role', true);
    v_trimmed_order_id TEXT;
    v_payment RECORD;
BEGIN
    IF v_jwt_role IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute attach_gateway_order_reference';
    END IF;

    v_trimmed_order_id := NULLIF(trim(COALESCE(p_gateway_order_id, '')), '');
    IF p_payment_id IS NULL OR v_trimmed_order_id IS NULL THEN
        RAISE EXCEPTION 'Payment ID and external gateway order ID are required';
    END IF;

    SELECT id, student_fees_id, fee_id, payment_mode, status, payment_status, gateway_order_id
    INTO v_payment
    FROM public.payments
    WHERE id = p_payment_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Gateway payment reservation not found';
    END IF;

    IF v_payment.payment_mode IS DISTINCT FROM 'gateway' THEN
        RAISE EXCEPTION 'Cannot attach gateway order ID to non-gateway payment record';
    END IF;

    IF v_payment.status NOT IN ('pending', 'manual_pending') THEN
        RAISE EXCEPTION 'Cannot update gateway order ID on payment in status %', v_payment.status;
    END IF;

    UPDATE public.payments
    SET gateway_order_id = v_trimmed_order_id,
        notes = COALESCE(NULLIF(trim(COALESCE(p_notes, '')), ''), notes)
    WHERE id = p_payment_id;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'payment_id', p_payment_id,
        'gateway_order_id', v_trimmed_order_id
    );
END;
$$;

REVOKE ALL ON FUNCTION public.attach_gateway_order_reference(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_gateway_order_reference(UUID, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.mark_gateway_order_ambiguous(
    p_payment_id UUID,
    p_note TEXT
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT := pg_catalog.current_setting('request.jwt.claim.role', true);
    v_payment RECORD;
    v_trimmed_note TEXT;
BEGIN
    IF v_jwt_role IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute mark_gateway_order_ambiguous';
    END IF;

    v_trimmed_note := NULLIF(trim(COALESCE(p_note, '')), '');
    IF p_payment_id IS NULL OR v_trimmed_note IS NULL THEN
        RAISE EXCEPTION 'Payment ID and audit note are required';
    END IF;

    SELECT id, payment_mode, status, notes
    INTO v_payment
    FROM public.payments
    WHERE id = p_payment_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Gateway payment reservation not found';
    END IF;

    IF v_payment.payment_mode IS DISTINCT FROM 'gateway' THEN
        RAISE EXCEPTION 'Cannot annotate ambiguous gateway state on non-gateway payment record';
    END IF;

    UPDATE public.payments
    SET notes = CASE
        WHEN NULLIF(trim(COALESCE(notes, '')), '') IS NOT NULL
            THEN trim(notes) || ' | ' || v_trimmed_note
        ELSE v_trimmed_note
    END
    WHERE id = p_payment_id;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'payment_id', p_payment_id
    );
END;
$$;

REVOKE ALL ON FUNCTION public.mark_gateway_order_ambiguous(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_gateway_order_ambiguous(UUID, TEXT) TO service_role;

-- ============================================================================
-- 13. COORDINATED PAYMENT GATEWAY RPC: confirm_gateway_payment
--     - `service_role` ONLY, `SET search_path = ''`
--     - Lookup by `gateway_order_id`, `reference_number`, or `id::TEXT`
--     - Locks `student_fees` FIRST -> `payments` SECOND
--     - Idempotent via payment state AND optional `payment_gateway_events` row
--     - Preserves captured `p_amount` and flags late/partial overpayments (`overpaid`)
--     - Sets `paid_date = COALESCE(paid_date, now())` (no `paid_at`/`auto_verified`/`updated_at`)
--     - Derives `student_fees.payment_method` from row (`COALESCE(..., 'gateway')`)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.confirm_gateway_payment(
    p_order_id TEXT,
    p_gateway_payment_id TEXT,
    p_amount NUMERIC,
    p_gateway_signature TEXT DEFAULT NULL,
    p_notes TEXT DEFAULT NULL,
    p_provider_event_id TEXT DEFAULT NULL,
    p_provider TEXT DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT := pg_catalog.current_setting('request.jwt.claim.role', true);
    v_trimmed_order_id TEXT;
    v_trimmed_pay_id TEXT;
    v_trimmed_event_id TEXT;
    v_trimmed_provider TEXT;
    v_lookup RECORD;
    v_fee RECORD;
    v_payment RECORD;
    v_row RECORD;
    v_target_fee_id UUID;
    v_expected_amount NUMERIC;
    v_other_collected NUMERIC := 0;
    v_fee_total NUMERIC;
    v_total_after NUMERIC;
    v_remaining_due_prior NUMERIC;
    v_excess_amount NUMERIC := 0;
    v_overpayment_detected BOOLEAN := FALSE;
    v_new_payment_status TEXT;
    v_new_fee_status TEXT;
    v_final_notes TEXT;
BEGIN
    IF v_jwt_role IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute confirm_gateway_payment';
    END IF;

    v_trimmed_order_id := NULLIF(trim(COALESCE(p_order_id, '')), '');
    v_trimmed_pay_id := NULLIF(trim(COALESCE(p_gateway_payment_id, '')), '');
    v_trimmed_event_id := NULLIF(trim(COALESCE(p_provider_event_id, '')), '');
    v_trimmed_provider := NULLIF(lower(trim(COALESCE(p_provider, ''))), '');

    IF v_trimmed_order_id IS NULL THEN
        RAISE EXCEPTION 'Order ID is required';
    END IF;

    IF v_trimmed_pay_id IS NULL THEN
        RAISE EXCEPTION 'Gateway payment ID is required';
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Invalid captured amount: non-null positive amount is required';
    END IF;

    -- Optional external webhook event-level idempotency check
    IF v_trimmed_event_id IS NOT NULL AND v_trimmed_provider IS NOT NULL THEN
        IF EXISTS (
            SELECT 1
            FROM public.payment_gateway_events e
            WHERE e.provider = v_trimmed_provider
              AND e.provider_event_id = v_trimmed_event_id
        ) THEN
            RETURN pg_catalog.jsonb_build_object(
                'success', true,
                'already_processed', true,
                'idempotent_event', true,
                'provider', v_trimmed_provider,
                'provider_event_id', v_trimmed_event_id
            );
        END IF;
    END IF;

    -- Locate payment record cleanly first (no out-of-order lock)
    SELECT
        id,
        student_fees_id,
        fee_id,
        payment_mode,
        gateway_order_id
    INTO v_lookup
    FROM public.payments
    WHERE gateway_order_id = v_trimmed_order_id
       OR reference_number = v_trimmed_order_id
       OR id::TEXT = v_trimmed_order_id
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payment order not found for reference %', v_trimmed_order_id;
    END IF;

    IF v_lookup.fee_id IS NOT NULL
       AND v_lookup.student_fees_id IS NOT NULL
       AND v_lookup.fee_id <> v_lookup.student_fees_id THEN
        RAISE EXCEPTION 'Inconsistent payment record: student_fees_id (%) differs from fee_id (%)', v_lookup.student_fees_id, v_lookup.fee_id;
    END IF;

    IF v_lookup.payment_mode = 'manual' AND v_lookup.gateway_order_id IS NULL THEN
        RAISE EXCEPTION 'Manual payment records cannot be confirmed via gateway callback';
    END IF;

    v_target_fee_id := COALESCE(v_lookup.student_fees_id, v_lookup.fee_id);
    IF v_target_fee_id IS NULL THEN
        RAISE EXCEPTION 'Payment has no associated student fee record';
    END IF;

    -- 1. Lock student_fees FIRST
    SELECT
        sf.id,
        sf.student_id,
        sf.allocation_id,
        sf.hostel_id,
        sf.month_year,
        sf.status,
        COALESCE(NULLIF(sf.amount_due, 0), NULLIF(sf.amount, 0), 0) AS fee_total
    INTO v_fee
    FROM public.student_fees sf
    WHERE sf.id = v_target_fee_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Associated student fee record not found';
    END IF;

    -- 2. Lock all payments for this fee SECOND
    FOR v_row IN
        SELECT *
        FROM public.payments
        WHERE student_fees_id = v_target_fee_id
           OR fee_id = v_target_fee_id
        ORDER BY created_at ASC, id ASC
        FOR UPDATE
    LOOP
        IF v_row.id = v_lookup.id THEN
            v_payment := v_row;
        ELSIF v_row.status IN ('completed', 'verified')
              AND (
                  v_row.payment_status IS NULL
                  OR v_row.payment_status IN ('completed', 'verified', 'partial', 'overpaid')
              ) THEN
            v_other_collected := v_other_collected + COALESCE(NULLIF(v_row.amount_paid, 0), NULLIF(v_row.amount, 0), 0);
        END IF;
    END LOOP;

    IF v_payment.id IS NULL THEN
        RAISE EXCEPTION 'Payment order not found under fee lock';
    END IF;

    IF v_payment.status IN ('completed', 'verified')
       AND v_payment.payment_status IN ('completed', 'verified', 'overpaid') THEN
        IF v_trimmed_event_id IS NOT NULL AND v_trimmed_provider IS NOT NULL THEN
            INSERT INTO public.payment_gateway_events (
                provider, provider_event_id, gateway_order_id, gateway_payment_id,
                payment_id, event_type, processing_status
            ) VALUES (
                v_trimmed_provider, v_trimmed_event_id, v_trimmed_order_id, v_trimmed_pay_id,
                v_payment.id, 'payment.confirmed.idempotent', 'already_processed'
            ) ON CONFLICT (provider, provider_event_id) DO NOTHING;
        END IF;

        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'already_processed', true,
            'payment_id', v_payment.id,
            'fee_id', v_target_fee_id,
            'hostel_id', v_fee.hostel_id,
            'student_id', v_fee.student_id,
            'month_year', v_fee.month_year,
            'payment_status', v_payment.payment_status
        );
    END IF;

    IF v_fee.status = 'cancelled' THEN
        RAISE EXCEPTION 'Cannot confirm gateway payment for a cancelled fee';
    END IF;

    IF v_payment.status IN ('failed', 'rejected', 'superseded') THEN
        RAISE EXCEPTION 'Cannot confirm gateway payment in terminal status %', v_payment.status;
    END IF;

    v_expected_amount := COALESCE(NULLIF(v_payment.amount, 0), NULLIF(v_payment.amount_paid, 0), 0);
    IF pg_catalog.abs(p_amount - v_expected_amount) > 0.01 THEN
        RAISE EXCEPTION 'Captured amount mismatch: stored order is %, captured is %', v_expected_amount, p_amount;
    END IF;

    v_fee_total := v_fee.fee_total;
    v_remaining_due_prior := GREATEST(v_fee_total - v_other_collected, 0);
    v_total_after := v_other_collected + p_amount;

    v_final_notes := NULLIF(trim(COALESCE(p_notes, v_payment.notes, '')), '');

    IF v_total_after > v_fee_total THEN
        v_overpayment_detected := TRUE;
        v_excess_amount := v_total_after - v_fee_total;
        v_new_payment_status := 'overpaid';
        v_new_fee_status := 'paid';

        IF v_other_collected >= v_fee_total THEN
            v_final_notes := COALESCE(v_final_notes || ' | ', '')
                || pg_catalog.format(
                    '[LATE CAPTURE OVERPAYMENT: fee was already fully settled. Entire captured amount ₹%s flagged for refund/reconciliation]',
                    p_amount
                );
        ELSE
            v_final_notes := COALESCE(v_final_notes || ' | ', '')
                || pg_catalog.format(
                    '[PARTIAL-SETTLEMENT OVERPAYMENT: fee total ₹%s, previously collected ₹%s, captured ₹%s. Remaining due was ₹%s; excess ₹%s flagged for refund/reconciliation]',
                    v_fee_total, v_other_collected, p_amount, v_remaining_due_prior, v_excess_amount
                );
        END IF;
    ELSIF v_total_after < v_fee_total THEN
        v_new_payment_status := 'partial';
        v_new_fee_status := 'partially_paid';
    ELSE
        v_new_payment_status := 'completed';
        v_new_fee_status := 'paid';
    END IF;

    UPDATE public.payments
    SET status = 'completed',
        payment_status = v_new_payment_status,
        payment_mode = 'gateway',
        amount = p_amount,
        amount_paid = p_amount,
        gateway_payment_id = v_trimmed_pay_id,
        gateway_signature = COALESCE(NULLIF(trim(COALESCE(p_gateway_signature, '')), ''), gateway_signature),
        paid_date = COALESCE(paid_date, pg_catalog.now()),
        notes = v_final_notes
    WHERE id = v_payment.id;

    UPDATE public.student_fees
    SET status = v_new_fee_status,
        paid_date = CASE WHEN v_new_fee_status = 'paid' THEN COALESCE(paid_date, CURRENT_DATE) ELSE paid_date END,
        payment_method = COALESCE(NULLIF(trim(COALESCE(v_payment.payment_method, '')), ''), 'gateway')
    WHERE id = v_target_fee_id;

    IF v_trimmed_event_id IS NOT NULL AND v_trimmed_provider IS NOT NULL THEN
        INSERT INTO public.payment_gateway_events (
            provider, provider_event_id, gateway_order_id, gateway_payment_id,
            payment_id, event_type, processing_status
        ) VALUES (
            v_trimmed_provider, v_trimmed_event_id, v_trimmed_order_id, v_trimmed_pay_id,
            v_payment.id, 'payment.confirmed', 'processed'
        ) ON CONFLICT (provider, provider_event_id) DO NOTHING;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'already_processed', false,
        'overpayment_detected', v_overpayment_detected,
        'excess_amount', v_excess_amount,
        'captured_amount', p_amount,
        'prior_collected', v_other_collected,
        'remaining_due_prior', v_remaining_due_prior,
        'payment_id', v_payment.id,
        'fee_id', v_target_fee_id,
        'hostel_id', v_fee.hostel_id,
        'student_id', v_fee.student_id,
        'allocation_id', v_fee.allocation_id,
        'month_year', v_fee.month_year,
        'payment_status', v_new_payment_status,
        'fee_status', v_new_fee_status
    );
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_gateway_payment(TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_gateway_payment(TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT, TEXT) TO service_role;

-- ============================================================================
-- 14. COORDINATED PAYMENT GATEWAY RPC: fail_gateway_payment
--     - `service_role` ONLY, `SET search_path = ''`
--     - Locks `student_fees` FIRST -> `payments` SECOND
--     - Refuses to overwrite completed/verified/overpaid payments or manual proofs
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fail_gateway_payment(
    p_order_id TEXT,
    p_notes TEXT DEFAULT NULL,
    p_provider_event_id TEXT DEFAULT NULL,
    p_provider TEXT DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT := pg_catalog.current_setting('request.jwt.claim.role', true);
    v_trimmed_order_id TEXT;
    v_trimmed_event_id TEXT;
    v_trimmed_provider TEXT;
    v_lookup RECORD;
    v_target_fee_id UUID;
    v_payment RECORD;
BEGIN
    IF v_jwt_role IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute fail_gateway_payment';
    END IF;

    v_trimmed_order_id := NULLIF(trim(COALESCE(p_order_id, '')), '');
    v_trimmed_event_id := NULLIF(trim(COALESCE(p_provider_event_id, '')), '');
    v_trimmed_provider := NULLIF(lower(trim(COALESCE(p_provider, ''))), '');

    IF v_trimmed_order_id IS NULL THEN
        RAISE EXCEPTION 'Order ID is required';
    END IF;

    IF v_trimmed_event_id IS NOT NULL AND v_trimmed_provider IS NOT NULL THEN
        IF EXISTS (
            SELECT 1
            FROM public.payment_gateway_events e
            WHERE e.provider = v_trimmed_provider
              AND e.provider_event_id = v_trimmed_event_id
        ) THEN
            RETURN pg_catalog.jsonb_build_object(
                'success', true,
                'already_processed', true,
                'idempotent_event', true
            );
        END IF;
    END IF;

    SELECT id, student_fees_id, fee_id, payment_mode, gateway_order_id
    INTO v_lookup
    FROM public.payments
    WHERE gateway_order_id = v_trimmed_order_id
       OR reference_number = v_trimmed_order_id
       OR id::TEXT = v_trimmed_order_id
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payment order not found for reference %', v_trimmed_order_id;
    END IF;

    IF v_lookup.payment_mode = 'manual' AND v_lookup.gateway_order_id IS NULL THEN
        RAISE EXCEPTION 'Cannot mark manual payment record as gateway-failed';
    END IF;

    v_target_fee_id := COALESCE(v_lookup.student_fees_id, v_lookup.fee_id);
    IF v_target_fee_id IS NOT NULL THEN
        PERFORM 1 FROM public.student_fees WHERE id = v_target_fee_id FOR UPDATE;
    END IF;

    SELECT *
    INTO v_payment
    FROM public.payments
    WHERE id = v_lookup.id
    FOR UPDATE;

    IF v_payment.payment_status IN ('completed', 'verified', 'overpaid')
       OR v_payment.status IN ('completed', 'verified') THEN
        RAISE EXCEPTION 'Cannot fail an already completed payment';
    END IF;

    IF v_payment.status = 'failed' AND v_payment.payment_status = 'failed' THEN
        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'already_failed', true,
            'payment_id', v_payment.id
        );
    END IF;

    UPDATE public.payments
    SET status = 'failed',
        payment_status = 'failed',
        paid_date = NULL,
        notes = CASE
            WHEN NULLIF(trim(COALESCE(p_notes, '')), '') IS NOT NULL
                THEN COALESCE(NULLIF(trim(COALESCE(notes, '')), '') || ' | ', '') || trim(p_notes)
            ELSE notes
        END
    WHERE id = v_payment.id;

    IF v_trimmed_event_id IS NOT NULL AND v_trimmed_provider IS NOT NULL THEN
        INSERT INTO public.payment_gateway_events (
            provider, provider_event_id, gateway_order_id, gateway_payment_id,
            payment_id, event_type, processing_status
        ) VALUES (
            v_trimmed_provider, v_trimmed_event_id, v_trimmed_order_id, v_payment.gateway_payment_id,
            v_payment.id, 'payment.failed', 'processed'
        ) ON CONFLICT (provider, provider_event_id) DO NOTHING;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'already_failed', false,
        'payment_id', v_payment.id,
        'fee_id', v_target_fee_id
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fail_gateway_payment(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_gateway_payment(TEXT, TEXT, TEXT, TEXT) TO service_role;

COMMIT;
