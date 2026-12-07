-- ============================================================================
-- Migration: 20261206000000_youpi_pg_stage3_1_backend_foundation.sql
-- Stage 3.1: StayKosh <-> YouPI-PG V2 Backend Integration Foundation
--
-- Scope & Invariants (Strict Additive Safety):
--   1. Zero destructive DDL: preserves all existing rows in `payments`,
--      `student_fees`, `payment_methods`, `hostels`, and `payment_gateway_events`.
--   2. Electricity ledger (`student_electricity_charges`) is untouched.
--   3. Per-owner/per-hostel YouPI merchant & receiving-account mapping tables
--      are strictly `service_role`-only with RLS enabled and CHECK constraints
--      requiring `enc:v1:...` AES-256-GCM encrypted credentials at rest.
--   4. Every financial state transition RPC enforces:
--      - `SECURITY DEFINER` + `SET search_path = ''`
--      - Strict `service_role` guard (`request.jwt.claim.role` / `request.jwt.claims` / `SET ROLE service_role`)
--      - Lock ordering: `public.student_fees` FIRST -> `public.payments` SECOND
--      - Exact integer-paise arithmetic (`BIGINT`)
--      - Webhook delivery/event idempotency (`payment_gateway_events`)
--      - Final settlement strictly limited to authoritative `RECONCILED` state
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. PER-OWNER YOUPI MERCHANT CREDENTIAL STORE (ENCRYPTED AT REST)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.payment_gateway_merchants (
    id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    provider TEXT NOT NULL DEFAULT 'youpi',
    external_merchant_id TEXT NOT NULL,
    api_key_encrypted TEXT NOT NULL,
    webhook_secret_encrypted TEXT NOT NULL,
    webhook_secret_previous_encrypted TEXT,
    credential_key_id TEXT,
    credential_environment TEXT NOT NULL DEFAULT 'LIVE',
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT pg_merchants_provider_check CHECK (provider = 'youpi'),
    CONSTRAINT pg_merchants_ext_id_nonempty CHECK (pg_catalog.btrim(external_merchant_id) <> ''),
    CONSTRAINT pg_merchants_api_key_enc_format CHECK (
        api_key_encrypted ~ '^enc:v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$'
    ),
    CONSTRAINT pg_merchants_whsec_enc_format CHECK (
        webhook_secret_encrypted ~ '^enc:v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$'
    ),
    CONSTRAINT pg_merchants_whsec_prev_enc_format CHECK (
        webhook_secret_previous_encrypted IS NULL
        OR webhook_secret_previous_encrypted ~ '^enc:v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$'
    ),
    CONSTRAINT pg_merchants_env_check CHECK (
        credential_environment IN ('LIVE', 'TEST', 'SANDBOX')
    ),
    CONSTRAINT uq_pg_merchants_provider_ext_id UNIQUE (provider, external_merchant_id),
    CONSTRAINT uq_pg_merchants_id_owner_provider UNIQUE (id, owner_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_pg_merchants_owner_active
    ON public.payment_gateway_merchants (owner_id, provider, is_active);

ALTER TABLE public.payment_gateway_merchants ENABLE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE public.payment_gateway_merchants FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.payment_gateway_merchants TO service_role;

-- ============================================================================
-- 2. MULTI-HOSTEL RECEIVING-ACCOUNT MAPPING TABLE
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.payment_gateway_hostel_accounts (
    id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    hostel_id UUID NOT NULL REFERENCES public.hostels(id) ON DELETE RESTRICT,
    owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    gateway_merchant_id UUID NOT NULL,
    provider TEXT NOT NULL DEFAULT 'youpi',
    external_merchant_id TEXT NOT NULL,
    external_receiving_account_id TEXT NOT NULL,
    payment_method_id UUID REFERENCES public.payment_methods(id) ON DELETE SET NULL,
    payee_vpa TEXT,
    payee_name TEXT,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT pg_hostel_accounts_provider_check CHECK (provider = 'youpi'),
    CONSTRAINT pg_hostel_accounts_ext_merchant_nonempty CHECK (pg_catalog.btrim(external_merchant_id) <> ''),
    CONSTRAINT pg_hostel_accounts_ext_ra_nonempty CHECK (pg_catalog.btrim(external_receiving_account_id) <> ''),
    CONSTRAINT fk_pg_hostel_accounts_merchant_owner FOREIGN KEY (gateway_merchant_id, owner_id, provider)
        REFERENCES public.payment_gateway_merchants (id, owner_id, provider) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_pg_hostel_accounts_single_active
    ON public.payment_gateway_hostel_accounts (hostel_id, provider)
    WHERE is_active = true;

CREATE UNIQUE INDEX IF NOT EXISTS uq_pg_hostel_accounts_provider_ra_hostel
    ON public.payment_gateway_hostel_accounts (provider, external_receiving_account_id, hostel_id);

CREATE INDEX IF NOT EXISTS idx_pg_hostel_accounts_owner_hostel
    ON public.payment_gateway_hostel_accounts (owner_id, hostel_id, is_active);

CREATE OR REPLACE FUNCTION public.trg_validate_gateway_hostel_account_ownership()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_hostel_owner UUID;
    v_merchant_ext_id TEXT;
    v_pm_record RECORD;
BEGIN
    SELECT h.owner_id
    INTO v_hostel_owner
    FROM public.hostels h
    WHERE h.id = NEW.hostel_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Hostel % does not exist', NEW.hostel_id;
    END IF;

    IF v_hostel_owner IS DISTINCT FROM NEW.owner_id THEN
        RAISE EXCEPTION 'Forbidden: owner_id (%) does not own hostel (%)', NEW.owner_id, NEW.hostel_id;
    END IF;

    SELECT m.external_merchant_id
    INTO v_merchant_ext_id
    FROM public.payment_gateway_merchants m
    WHERE m.id = NEW.gateway_merchant_id
      AND m.owner_id = NEW.owner_id
      AND m.provider = NEW.provider;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Gateway merchant mapping % does not belong to owner %', NEW.gateway_merchant_id, NEW.owner_id;
    END IF;

    IF v_merchant_ext_id IS DISTINCT FROM NEW.external_merchant_id THEN
        RAISE EXCEPTION 'external_merchant_id (%) does not match parent merchant (%)', NEW.external_merchant_id, v_merchant_ext_id;
    END IF;

    IF NEW.payment_method_id IS NOT NULL THEN
        SELECT pm.id, pm.hostel_id, pm.owner_id, pm.payment_type
        INTO v_pm_record
        FROM public.payment_methods pm
        WHERE pm.id = NEW.payment_method_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Linked payment_method % does not exist', NEW.payment_method_id;
        END IF;

        IF v_pm_record.hostel_id IS DISTINCT FROM NEW.hostel_id OR v_pm_record.owner_id IS DISTINCT FROM NEW.owner_id THEN
            RAISE EXCEPTION 'Payment method % does not belong to hostel % and owner %', NEW.payment_method_id, NEW.hostel_id, NEW.owner_id;
        END IF;

        IF pg_catalog.lower(COALESCE(v_pm_record.payment_type, '')) <> 'upi' THEN
            RAISE EXCEPTION 'Gateway receiving account can only link to payment_type = ''upi'' (got %)', v_pm_record.payment_type;
        END IF;
    END IF;

    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_validate_gateway_hostel_account_ownership() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_validate_gateway_hostel_account ON public.payment_gateway_hostel_accounts;
CREATE TRIGGER trg_validate_gateway_hostel_account
    BEFORE INSERT OR UPDATE ON public.payment_gateway_hostel_accounts
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_validate_gateway_hostel_account_ownership();

ALTER TABLE public.payment_gateway_hostel_accounts ENABLE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE public.payment_gateway_hostel_accounts FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.payment_gateway_hostel_accounts TO service_role;

-- ============================================================================
-- 3. ADDITIVE `payments` & `payment_gateway_events` ENHANCEMENTS
-- ============================================================================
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
        'superseded',
        'expired',
        'cancelled',
        'refund_pending',
        'refunded'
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
            'superseded',
            'expired',
            'cancelled',
            'refund_pending',
            'refunded'
        )
    );

ALTER TABLE public.payments
    ADD COLUMN IF NOT EXISTS gateway_provider TEXT,
    ADD COLUMN IF NOT EXISTS external_merchant_id TEXT,
    ADD COLUMN IF NOT EXISTS external_receiving_account_id TEXT,
    ADD COLUMN IF NOT EXISTS gateway_merchant_mapping_id UUID REFERENCES public.payment_gateway_merchants(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS gateway_hostel_account_id UUID REFERENCES public.payment_gateway_hostel_accounts(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS gateway_attempt_id TEXT,
    ADD COLUMN IF NOT EXISTS gateway_attempt_number INTEGER,
    ADD COLUMN IF NOT EXISTS gateway_upi_tr_ref TEXT,
    ADD COLUMN IF NOT EXISTS gateway_utr TEXT,
    ADD COLUMN IF NOT EXISTS gateway_status TEXT,
    ADD COLUMN IF NOT EXISTS gateway_settlement_state TEXT,
    ADD COLUMN IF NOT EXISTS gateway_reservation_held BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS gateway_is_uncertain BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS amount_paise BIGINT,
    ADD COLUMN IF NOT EXISTS client_channel TEXT,
    ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
    ADD COLUMN IF NOT EXISTS gateway_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS gateway_observed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS gateway_reconciled_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS gateway_last_event_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS gateway_last_error TEXT;

ALTER TABLE public.payments
    DROP CONSTRAINT IF EXISTS payments_gateway_status_check;

ALTER TABLE public.payments
    ADD CONSTRAINT payments_gateway_status_check
    CHECK (
        gateway_status IS NULL
        OR gateway_status IN (
            'INITIATED',
            'PENDING',
            'PROCESSING',
            'OBSERVED_SUCCESS',
            'PENDING_VERIFICATION',
            'RECONCILED',
            'FAILED',
            'EXPIRED',
            'CANCELLED',
            'MANUAL_REVIEW',
            'REFUND_PENDING',
            'REFUNDED'
        )
    );

ALTER TABLE public.payments
    DROP CONSTRAINT IF EXISTS payments_gateway_settlement_state_check;

ALTER TABLE public.payments
    ADD CONSTRAINT payments_gateway_settlement_state_check
    CHECK (
        gateway_settlement_state IS NULL
        OR gateway_settlement_state IN ('NOT_RECONCILED', 'RECONCILED', 'REFUND_PENDING', 'REFUNDED')
    );

ALTER TABLE public.payments
    DROP CONSTRAINT IF EXISTS payments_amount_paise_check;

ALTER TABLE public.payments
    ADD CONSTRAINT payments_amount_paise_check
    CHECK (amount_paise IS NULL OR amount_paise > 0);

ALTER TABLE public.payments
    DROP CONSTRAINT IF EXISTS payments_client_channel_check;

ALTER TABLE public.payments
    ADD CONSTRAINT payments_client_channel_check
    CHECK (client_channel IS NULL OR client_channel IN ('WEB', 'MOBILE', 'API'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_gateway_idempotency_key
    ON public.payments (gateway_provider, idempotency_key)
    WHERE gateway_provider IS NOT NULL AND idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payments_hostel_gateway_status
    ON public.payments (hostel_id, gateway_status)
    WHERE gateway_provider IS NOT NULL;

-- Preserve SELECT-only client surface (`authenticated`) and `service_role` full access on `payments`
-- Column privileges follow `20261101010000_payments_privilege_closure.sql` pattern
DO $$
DECLARE
    v_col TEXT;
BEGIN
    FOR v_col IN
        SELECT c.column_name
        FROM information_schema.columns c
        WHERE c.table_schema = 'public'
          AND c.table_name = 'payments'
    LOOP
        EXECUTE pg_catalog.format('REVOKE INSERT (%I), UPDATE (%I), REFERENCES (%I) ON public.payments FROM PUBLIC, anon, authenticated', v_col, v_col, v_col);
        EXECUTE pg_catalog.format('REVOKE SELECT (%I) ON public.payments FROM PUBLIC, anon', v_col);
    END LOOP;
END $$;

ALTER TABLE public.payment_gateway_events
    ADD COLUMN IF NOT EXISTS delivery_id TEXT,
    ADD COLUMN IF NOT EXISTS event_version TEXT,
    ADD COLUMN IF NOT EXISTS external_merchant_id TEXT,
    ADD COLUMN IF NOT EXISTS external_attempt_id TEXT,
    ADD COLUMN IF NOT EXISTS amount_paise BIGINT,
    ADD COLUMN IF NOT EXISTS currency TEXT,
    ADD COLUMN IF NOT EXISTS raw_status TEXT,
    ADD COLUMN IF NOT EXISTS settlement_state TEXT,
    ADD COLUMN IF NOT EXISTS failure_reason TEXT,
    ADD COLUMN IF NOT EXISTS event_created_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_gateway_events_provider_delivery
    ON public.payment_gateway_events (provider, delivery_id)
    WHERE delivery_id IS NOT NULL;

-- ============================================================================
-- 4. GATEWAY ATTEMPT HISTORY & IMMUTABLE AUDIT LOGS (SERVICE_ROLE ONLY)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.payment_gateway_attempts (
    id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    payment_id UUID NOT NULL REFERENCES public.payments(id) ON DELETE RESTRICT,
    fee_id UUID NOT NULL REFERENCES public.student_fees(id) ON DELETE RESTRICT,
    hostel_id UUID NOT NULL REFERENCES public.hostels(id) ON DELETE RESTRICT,
    provider TEXT NOT NULL DEFAULT 'youpi',
    external_order_id TEXT NOT NULL,
    external_attempt_id TEXT NOT NULL,
    attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
    upi_tr_ref TEXT,
    payee_vpa TEXT,
    amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
    currency TEXT NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    client_channel TEXT NOT NULL DEFAULT 'WEB' CHECK (client_channel IN ('WEB', 'MOBILE', 'API')),
    status TEXT NOT NULL,
    utr TEXT,
    failure_reason TEXT,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_pg_attempts_provider_ext_attempt UNIQUE (provider, external_attempt_id),
    CONSTRAINT uq_pg_attempts_payment_number UNIQUE (payment_id, attempt_number)
);

CREATE INDEX IF NOT EXISTS idx_pg_attempts_order_id
    ON public.payment_gateway_attempts (provider, external_order_id, created_at DESC);

ALTER TABLE public.payment_gateway_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.payment_gateway_attempts FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.payment_gateway_attempts TO service_role;

CREATE TABLE IF NOT EXISTS public.payment_gateway_audit_logs (
    id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    payment_id UUID REFERENCES public.payments(id) ON DELETE RESTRICT,
    fee_id UUID REFERENCES public.student_fees(id) ON DELETE RESTRICT,
    hostel_id UUID REFERENCES public.hostels(id) ON DELETE RESTRICT,
    provider TEXT NOT NULL DEFAULT 'youpi',
    actor_type TEXT NOT NULL,
    action TEXT NOT NULL,
    previous_status TEXT,
    next_status TEXT,
    external_order_id TEXT,
    external_attempt_id TEXT,
    delivery_id TEXT,
    provider_event_id TEXT,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pg_audit_logs_payment_created
    ON public.payment_gateway_audit_logs (payment_id, created_at DESC);

ALTER TABLE public.payment_gateway_audit_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.payment_gateway_audit_logs FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.payment_gateway_audit_logs TO service_role;

-- ============================================================================
-- 5. ATOMIC YOUPI-PG ORCHESTRATION & SETTLEMENT RPCS (`service_role` ONLY)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.init_youpi_gateway_payment_order(
    p_fee_id UUID,
    p_tracking_order_id TEXT,
    p_idempotency_key TEXT,
    p_amount_paise BIGINT,
    p_client_channel TEXT DEFAULT 'WEB',
    p_hostel_account_id UUID DEFAULT NULL,
    p_notes TEXT DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
    v_trimmed_order_id TEXT;
    v_trimmed_idem TEXT;
    v_channel TEXT;
    v_fee RECORD;
    v_account RECORD;
    v_fee_total_paise BIGINT;
    v_already_paid_paise BIGINT := 0;
    v_remaining_paise BIGINT := 0;
    v_row RECORD;
    v_existing_idem_row public.payments%ROWTYPE;
    v_has_existing_idem BOOLEAN := FALSE;
    v_active_gateway_payment_id UUID;
    v_active_gateway_order_id TEXT;
    v_pending_manual_id UUID;
    v_new_payment_id UUID;
    v_amount_rupees NUMERIC;
BEGIN
    IF v_jwt_role IS DISTINCT FROM 'service_role'
       AND NOT (v_jwt_role IS NULL AND v_active_role IS NOT DISTINCT FROM 'service_role')
    THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute init_youpi_gateway_payment_order';
    END IF;

    v_trimmed_order_id := NULLIF(pg_catalog.btrim(COALESCE(p_tracking_order_id, '')), '');
    v_trimmed_idem := NULLIF(pg_catalog.btrim(COALESCE(p_idempotency_key, '')), '');
    v_channel := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_client_channel, 'WEB')));

    IF p_fee_id IS NULL OR v_trimmed_order_id IS NULL OR v_trimmed_idem IS NULL THEN
        RAISE EXCEPTION 'fee_id, tracking_order_id, and idempotency_key are required';
    END IF;

    IF p_hostel_account_id IS NULL THEN
        RAISE EXCEPTION 'hostel_account_id is required';
    END IF;

    IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN
        RAISE EXCEPTION 'Invalid amount_paise: must be positive integer paise';
    END IF;

    IF v_channel NOT IN ('WEB', 'MOBILE', 'API') THEN
        v_channel := 'WEB';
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
        RAISE EXCEPTION 'Hostel fee record not found';
    END IF;

    IF v_fee.status = 'cancelled' THEN
        RAISE EXCEPTION 'Cannot initiate payment for a cancelled fee';
    END IF;

    IF v_fee.status = 'paid' THEN
        RAISE EXCEPTION 'Hostel fee is already paid';
    END IF;

    IF pg_catalog.lower(pg_catalog.btrim(COALESCE(v_fee.month_year, ''))) = 'deposit' THEN
        RAISE EXCEPTION 'Security deposits are settled separately and excluded from online rent checkout';
    END IF;

    v_fee_total_paise := pg_catalog.round(v_fee.fee_total * 100)::BIGINT;
    IF v_fee_total_paise <= 0 THEN
        RAISE EXCEPTION 'Fee record has invalid non-positive amount';
    END IF;

    -- Validate active hostel -> merchant mapping belongs to this hostel's owner
    SELECT
        a.id,
        a.hostel_id,
        a.owner_id,
        a.gateway_merchant_id,
        a.external_merchant_id,
        a.external_receiving_account_id,
        a.is_active AS account_active,
        m.is_active AS merchant_active
    INTO v_account
    FROM public.payment_gateway_hostel_accounts a
    JOIN public.payment_gateway_merchants m ON m.id = a.gateway_merchant_id
    JOIN public.hostels h ON h.id = a.hostel_id
    WHERE a.id = p_hostel_account_id
      AND a.hostel_id = v_fee.hostel_id
      AND h.owner_id = a.owner_id
      AND m.owner_id = h.owner_id
      AND a.external_merchant_id = m.external_merchant_id
      AND a.provider = 'youpi'
      AND m.provider = 'youpi';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Active YouPI merchant mapping is not configured for this hostel';
    END IF;

    IF NOT COALESCE(v_account.account_active, false) OR NOT COALESCE(v_account.merchant_active, false) THEN
        RAISE EXCEPTION 'Active YouPI merchant mapping is not configured for this hostel';
    END IF;

    -- 2. Lock all payments for this fee SECOND
    FOR v_row IN
        SELECT *
        FROM public.payments p
        WHERE p.student_fees_id = p_fee_id
           OR p.fee_id = p_fee_id
        ORDER BY p.created_at ASC, p.id ASC
        FOR UPDATE
    LOOP
        IF v_row.fee_id IS NOT NULL
           AND v_row.student_fees_id IS NOT NULL
           AND v_row.fee_id <> v_row.student_fees_id THEN
            RAISE EXCEPTION 'Data integrity error: Payment % has mismatched fee_id and student_fees_id', v_row.id;
        END IF;

        IF v_row.gateway_provider = 'youpi' AND v_row.idempotency_key = v_trimmed_idem THEN
            v_existing_idem_row := v_row;
            v_has_existing_idem := TRUE;
        END IF;

        IF v_row.status IN ('completed', 'verified')
           AND (v_row.payment_status IS NULL OR v_row.payment_status IN ('completed', 'verified', 'partial', 'overpaid')) THEN
            v_already_paid_paise := v_already_paid_paise + COALESCE(
                v_row.amount_paise,
                pg_catalog.round(COALESCE(NULLIF(v_row.amount_paid, 0), NULLIF(v_row.amount, 0), 0) * 100)::BIGINT
            );
        END IF;

        IF v_row.status IN ('pending', 'pending_verification', 'manual_pending', 'refund_pending')
           OR v_row.payment_status IN ('pending', 'pending_verification', 'manual_pending', 'refund_pending')
           OR (
               v_row.payment_mode = 'gateway'
               AND (
                   COALESCE(v_row.gateway_reservation_held, false) = true
                   OR COALESCE(v_row.gateway_is_uncertain, false) = true
                   OR v_row.gateway_status IN ('PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'REFUND_PENDING')
               )
           ) THEN
            IF v_row.payment_mode = 'gateway'
               OR (v_row.gateway_order_id IS NOT NULL AND v_row.created_at >= '2026-12-01T00:00:00Z'::timestamptz) THEN
                v_active_gateway_payment_id := COALESCE(v_active_gateway_payment_id, v_row.id);
                v_active_gateway_order_id := COALESCE(v_active_gateway_order_id, v_row.gateway_order_id, v_row.reference_number);
            ELSE
                v_pending_manual_id := COALESCE(v_pending_manual_id, v_row.id);
            END IF;
        END IF;
    END LOOP;

    IF v_has_existing_idem THEN
        IF v_existing_idem_row.amount_paise IS DISTINCT FROM p_amount_paise THEN
            RAISE EXCEPTION 'Idempotency conflict: key % already bound to different amount', v_trimmed_idem;
        END IF;
        IF v_existing_idem_row.gateway_hostel_account_id IS DISTINCT FROM p_hostel_account_id THEN
            RAISE EXCEPTION 'Idempotency conflict: key % already bound to different hostel account', v_trimmed_idem;
        END IF;
        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'idempotent_replay', true,
            'payment_id', v_existing_idem_row.id,
            'fee_id', p_fee_id,
            'gateway_order_id', v_existing_idem_row.gateway_order_id,
            'reference_number', v_existing_idem_row.reference_number,
            'gateway_attempt_id', v_existing_idem_row.gateway_attempt_id,
            'gateway_status', v_existing_idem_row.gateway_status,
            'gateway_settlement_state', v_existing_idem_row.gateway_settlement_state,
            'gateway_reservation_held', COALESCE(v_existing_idem_row.gateway_reservation_held, false),
            'gateway_is_uncertain', COALESCE(v_existing_idem_row.gateway_is_uncertain, false),
            'status', v_existing_idem_row.status,
            'amount_paise', v_existing_idem_row.amount_paise,
            'hostel_id', v_fee.hostel_id,
            'student_id', v_fee.student_id,
            'allocation_id', v_fee.allocation_id,
            'month_year', v_fee.month_year
        );
    END IF;

    v_remaining_paise := GREATEST(v_fee_total_paise - v_already_paid_paise, 0);
    IF v_remaining_paise <= 0 THEN
        RAISE EXCEPTION 'Fee is already fully settled';
    END IF;

    IF p_amount_paise > v_remaining_paise THEN
        RAISE EXCEPTION 'Overpayment rejected: requested % paise exceeds remaining balance % paise', p_amount_paise, v_remaining_paise;
    END IF;

    IF p_amount_paise <> v_remaining_paise THEN
        RAISE EXCEPTION 'Amount mismatch: expected exact remaining rent balance % paise, received % paise', v_remaining_paise, p_amount_paise;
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
            'error', 'An active online payment session is already in progress for this fee',
            'conflict_type', 'gateway_order_pending',
            'active_payment_id', v_active_gateway_payment_id,
            'active_order_id', v_active_gateway_order_id
        );
    END IF;

    v_amount_rupees := pg_catalog.round((p_amount_paise::NUMERIC / 100), 2);

    INSERT INTO public.payments (
        student_fees_id,
        fee_id,
        student_id,
        allocation_id,
        hostel_id,
        amount,
        amount_paid,
        amount_paise,
        payment_method,
        payment_type,
        payment_mode,
        gateway_provider,
        external_merchant_id,
        external_receiving_account_id,
        gateway_merchant_mapping_id,
        gateway_hostel_account_id,
        gateway_order_id,
        reference_number,
        idempotency_key,
        client_channel,
        status,
        payment_status,
        gateway_status,
        gateway_settlement_state,
        gateway_reservation_held,
        gateway_is_uncertain,
        paid_date,
        notes,
        created_at
    ) VALUES (
        p_fee_id,
        p_fee_id,
        v_fee.student_id,
        v_fee.allocation_id,
        v_fee.hostel_id,
        v_amount_rupees,
        v_amount_rupees,
        p_amount_paise,
        'youpi',
        'rent',
        'gateway',
        'youpi',
        v_account.external_merchant_id,
        v_account.external_receiving_account_id,
        v_account.gateway_merchant_id,
        v_account.id,
        v_trimmed_order_id,
        v_trimmed_order_id,
        v_trimmed_idem,
        v_channel,
        'pending',
        'pending',
        'INITIATED',
        'NOT_RECONCILED',
        false,
        false,
        NULL,
        COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), ''), 'YouPI V2 order reservation initialized'),
        pg_catalog.now()
    )
    RETURNING id INTO v_new_payment_id;

    INSERT INTO public.payment_gateway_audit_logs (
        payment_id, fee_id, hostel_id, provider, actor_type, action,
        previous_status, next_status, external_order_id, details
    ) VALUES (
        v_new_payment_id, p_fee_id, v_fee.hostel_id, 'youpi', 'SYSTEM', 'ORDER_RESERVED',
        NULL, 'INITIATED', v_trimmed_order_id,
        pg_catalog.jsonb_build_object(
            'amount_paise', p_amount_paise,
            'client_channel', v_channel,
            'external_merchant_id', v_account.external_merchant_id,
            'external_receiving_account_id', v_account.external_receiving_account_id
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'idempotent_replay', false,
        'payment_id', v_new_payment_id,
        'fee_id', p_fee_id,
        'gateway_order_id', v_trimmed_order_id,
        'reference_number', v_trimmed_order_id,
        'amount_paise', p_amount_paise,
        'remaining_due_paise', v_remaining_paise,
        'allocation_id', v_fee.allocation_id,
        'student_id', v_fee.student_id,
        'hostel_id', v_fee.hostel_id,
        'month_year', v_fee.month_year,
        'external_merchant_id', v_account.external_merchant_id,
        'external_receiving_account_id', v_account.external_receiving_account_id
    );
END;
$$;

REVOKE ALL ON FUNCTION public.init_youpi_gateway_payment_order(UUID, TEXT, TEXT, BIGINT, TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.init_youpi_gateway_payment_order(UUID, TEXT, TEXT, BIGINT, TEXT, UUID, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.attach_youpi_gateway_order_and_attempt(
    p_payment_id UUID,
    p_external_order_id TEXT,
    p_external_attempt_id TEXT,
    p_attempt_number INTEGER DEFAULT 1,
    p_upi_tr_ref TEXT DEFAULT NULL,
    p_payee_vpa TEXT DEFAULT NULL,
    p_client_channel TEXT DEFAULT 'WEB',
    p_gateway_status TEXT DEFAULT 'PENDING',
    p_expires_at TIMESTAMPTZ DEFAULT NULL,
    p_notes TEXT DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
    v_lookup RECORD;
    v_target_fee_id UUID;
    v_payment RECORD;
    v_ext_order_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_external_order_id, '')), '');
    v_ext_attempt_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_external_attempt_id, '')), '');
    v_channel TEXT := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_client_channel, 'WEB')));
    v_gw_status TEXT := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_gateway_status, 'PENDING')));
    v_next_local_status TEXT;
    v_next_local_payment_status TEXT;
    v_next_held BOOLEAN;
    v_next_uncertain BOOLEAN;
    v_resolved_attempt_num INTEGER;
    v_same_attempt_progressed BOOLEAN := FALSE;
BEGIN
    IF v_jwt_role IS DISTINCT FROM 'service_role'
       AND NOT (v_jwt_role IS NULL AND v_active_role IS NOT DISTINCT FROM 'service_role')
    THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute attach_youpi_gateway_order_and_attempt';
    END IF;

    IF p_payment_id IS NULL OR v_ext_order_id IS NULL OR v_ext_attempt_id IS NULL THEN
        RAISE EXCEPTION 'payment_id, external_order_id, and external_attempt_id are required';
    END IF;

    IF v_gw_status NOT IN ('INITIATED', 'PENDING', 'PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'FAILED', 'EXPIRED', 'CANCELLED') THEN
        RAISE EXCEPTION 'Invalid YouPI attach status %', v_gw_status;
    END IF;

    IF v_channel NOT IN ('WEB', 'MOBILE', 'API') THEN
        v_channel := 'WEB';
    END IF;

    SELECT id, COALESCE(student_fees_id, fee_id) AS fee_id, hostel_id
    INTO v_lookup
    FROM public.payments
    WHERE id = p_payment_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payment reservation not found';
    END IF;

    v_target_fee_id := v_lookup.fee_id;
    IF v_target_fee_id IS NULL THEN
        RAISE EXCEPTION 'Payment reservation % has no linked student fee', p_payment_id;
    END IF;

    -- 1. Lock student_fees FIRST
    PERFORM 1 FROM public.student_fees WHERE id = v_target_fee_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Associated student_fees record % not found', v_target_fee_id;
    END IF;

    -- 2. Lock payment row SECOND
    SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payment reservation % not found under lock', p_payment_id;
    END IF;

    IF v_payment.payment_mode IS DISTINCT FROM 'gateway' OR v_payment.gateway_provider IS DISTINCT FROM 'youpi' THEN
        RAISE EXCEPTION 'Cannot attach YouPI gateway order to non-YouPI payment';
    END IF;

    v_same_attempt_progressed := (
        v_payment.gateway_attempt_id IS NOT NULL
        AND v_payment.gateway_attempt_id = v_ext_attempt_id
    );

    -- Never allow attaching a new attempt if payment is settled, refunded, superseded, expired, or holds any uncertain/other active attempt
    IF (
        NOT v_same_attempt_progressed
        AND (
            v_payment.status IN ('completed', 'verified', 'superseded', 'rejected', 'refund_pending', 'refunded')
            OR v_payment.gateway_status IN ('PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'RECONCILED', 'EXPIRED', 'REFUND_PENDING', 'REFUNDED')
            OR COALESCE(v_payment.gateway_reservation_held, false) = true
            OR COALESCE(v_payment.gateway_is_uncertain, false) = true
        )
    ) OR EXISTS (
        SELECT 1
        FROM public.payment_gateway_attempts a
        WHERE a.payment_id = p_payment_id
          AND a.external_attempt_id IS DISTINCT FROM v_ext_attempt_id
          AND (
              a.status IN ('PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'RECONCILED')
              OR a.utr IS NOT NULL
          )
    ) THEN
        RAISE EXCEPTION 'Cannot attach new payment attempt while order is in status %', COALESCE(v_payment.gateway_status, v_payment.status);
    END IF;

    -- Compute non-colliding attempt_number
    SELECT a.attempt_number
    INTO v_resolved_attempt_num
    FROM public.payment_gateway_attempts a
    WHERE a.provider = 'youpi'
      AND a.external_attempt_id = v_ext_attempt_id
    LIMIT 1;

    IF v_resolved_attempt_num IS NULL THEN
        SELECT COALESCE(MAX(a.attempt_number), 0) + 1
        INTO v_resolved_attempt_num
        FROM public.payment_gateway_attempts a
        WHERE a.payment_id = p_payment_id;

        IF p_attempt_number IS NOT NULL AND p_attempt_number >= 1
           AND NOT EXISTS (
               SELECT 1
               FROM public.payment_gateway_attempts a
               WHERE a.payment_id = p_payment_id
                 AND a.attempt_number = p_attempt_number
           ) THEN
            v_resolved_attempt_num := p_attempt_number;
        END IF;
    END IF;

    IF v_gw_status IN ('INITIATED', 'PENDING') THEN
        v_next_local_status := 'pending';
        v_next_local_payment_status := 'pending';
        v_next_held := false;
        v_next_uncertain := false;
    ELSIF v_gw_status IN ('PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION') THEN
        v_next_local_status := 'pending_verification';
        v_next_local_payment_status := 'pending_verification';
        v_next_held := true;
        v_next_uncertain := true;
    ELSIF v_gw_status = 'MANUAL_REVIEW' THEN
        v_next_local_status := 'manual_pending';
        v_next_local_payment_status := 'manual_pending';
        v_next_held := true;
        v_next_uncertain := true;
    ELSIF v_gw_status = 'FAILED' THEN
        v_next_local_status := 'failed';
        v_next_local_payment_status := 'failed';
        v_next_held := false;
        v_next_uncertain := false;
    ELSIF v_gw_status = 'CANCELLED' THEN
        v_next_local_status := 'cancelled';
        v_next_local_payment_status := 'cancelled';
        v_next_held := false;
        v_next_uncertain := false;
    ELSE -- EXPIRED
        v_next_local_status := 'expired';
        v_next_local_payment_status := 'expired';
        v_next_held := false;
        v_next_uncertain := false;
    END IF;

    -- Preserve webhook-progressed state when this exact attempt (or an unattached null-attempt failure) raced ahead of HTTP attach response;
    -- a legitimate retry attaching a new attempt after a prior attempt FAILED/CANCELLED must still advance payments to the new attempt.
    IF v_payment.status IN ('completed', 'verified', 'refund_pending', 'refunded')
       OR v_payment.gateway_status IN ('PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'RECONCILED', 'EXPIRED', 'REFUND_PENDING', 'REFUNDED')
       OR (
           v_gw_status IN ('INITIATED', 'PENDING')
           AND v_payment.gateway_status IN ('FAILED', 'CANCELLED')
           AND (
               v_same_attempt_progressed
               OR EXISTS (
                   SELECT 1
                   FROM public.payment_gateway_attempts a
                   WHERE a.provider = 'youpi'
                     AND a.external_attempt_id = v_ext_attempt_id
                     AND a.status IN ('FAILED', 'CANCELLED', 'EXPIRED', 'PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'RECONCILED')
               )
               OR (
                   v_payment.gateway_attempt_id IS NULL
                   AND COALESCE(p_attempt_number, 1) <= 1
                   AND NOT EXISTS (
                       SELECT 1
                       FROM public.payment_gateway_attempts a
                       WHERE a.payment_id = p_payment_id
                   )
               )
           )
       ) THEN
        UPDATE public.payments
        SET gateway_order_id = CASE
                WHEN gateway_order_id IS NULL OR gateway_order_id = reference_number OR gateway_order_id = id::TEXT
                    THEN v_ext_order_id
                ELSE gateway_order_id
            END,
            gateway_upi_tr_ref = COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_upi_tr_ref, '')), ''), gateway_upi_tr_ref),
            gateway_expires_at = COALESCE(p_expires_at, gateway_expires_at),
            client_channel = COALESCE(client_channel, v_channel),
            notes = COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), ''), notes)
        WHERE id = p_payment_id;
    ELSE
        UPDATE public.payments
        SET gateway_order_id = v_ext_order_id,
            gateway_attempt_id = v_ext_attempt_id,
            gateway_attempt_number = v_resolved_attempt_num,
            gateway_upi_tr_ref = COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_upi_tr_ref, '')), ''), gateway_upi_tr_ref),
            gateway_status = v_gw_status,
            gateway_expires_at = COALESCE(p_expires_at, gateway_expires_at),
            client_channel = v_channel,
            status = v_next_local_status,
            payment_status = v_next_local_payment_status,
            gateway_reservation_held = v_next_held,
            gateway_is_uncertain = v_next_uncertain,
            notes = COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), ''), notes)
        WHERE id = p_payment_id;
    END IF;

    INSERT INTO public.payment_gateway_attempts (
        payment_id, fee_id, hostel_id, provider, external_order_id, external_attempt_id,
        attempt_number, upi_tr_ref, payee_vpa, amount_paise, currency, client_channel,
        status, expires_at
    ) VALUES (
        p_payment_id,
        v_target_fee_id,
        v_payment.hostel_id,
        'youpi',
        v_ext_order_id,
        v_ext_attempt_id,
        v_resolved_attempt_num,
        NULLIF(pg_catalog.btrim(COALESCE(p_upi_tr_ref, '')), ''),
        NULLIF(pg_catalog.btrim(COALESCE(p_payee_vpa, '')), ''),
        COALESCE(v_payment.amount_paise, pg_catalog.round(COALESCE(NULLIF(v_payment.amount, 0), NULLIF(v_payment.amount_paid, 0), 0) * 100)::BIGINT),
        'INR',
        v_channel,
        v_gw_status,
        p_expires_at
    )
    ON CONFLICT (provider, external_attempt_id)
    DO UPDATE SET
        external_order_id = EXCLUDED.external_order_id,
        status = CASE
            WHEN public.payment_gateway_attempts.status IN ('RECONCILED', 'REFUND_PENDING', 'REFUNDED', 'MANUAL_REVIEW', 'OBSERVED_SUCCESS', 'PROCESSING', 'FAILED', 'CANCELLED', 'EXPIRED')
                 AND EXCLUDED.status IN ('INITIATED', 'PENDING')
                THEN public.payment_gateway_attempts.status
            ELSE EXCLUDED.status
        END,
        upi_tr_ref = COALESCE(EXCLUDED.upi_tr_ref, public.payment_gateway_attempts.upi_tr_ref),
        payee_vpa = COALESCE(EXCLUDED.payee_vpa, public.payment_gateway_attempts.payee_vpa),
        expires_at = COALESCE(EXCLUDED.expires_at, public.payment_gateway_attempts.expires_at),
        updated_at = pg_catalog.now();

    INSERT INTO public.payment_gateway_audit_logs (
        payment_id, fee_id, hostel_id, provider, actor_type, action,
        previous_status, next_status, external_order_id, external_attempt_id, details
    ) VALUES (
        p_payment_id, v_target_fee_id, v_payment.hostel_id, 'youpi', 'SYSTEM', 'ATTEMPT_ATTACHED',
        v_payment.gateway_status, COALESCE(v_payment.gateway_status, v_gw_status), v_ext_order_id, v_ext_attempt_id,
        pg_catalog.jsonb_build_object(
            'attempt_number', v_resolved_attempt_num,
            'attach_gateway_status', v_gw_status,
            'client_channel', v_channel
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'payment_id', p_payment_id,
        'gateway_order_id', v_ext_order_id,
        'gateway_attempt_id', v_ext_attempt_id,
        'attempt_number', v_resolved_attempt_num
    );
END;
$$;

REVOKE ALL ON FUNCTION public.attach_youpi_gateway_order_and_attempt(UUID, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_youpi_gateway_order_and_attempt(UUID, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT) TO service_role;

DROP FUNCTION IF EXISTS public.apply_youpi_gateway_progress_state(TEXT, TEXT, TEXT, BOOLEAN, TEXT, INTEGER, TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ);

CREATE OR REPLACE FUNCTION public.apply_youpi_gateway_progress_state(
    p_order_id TEXT,
    p_gateway_status TEXT,
    p_settlement_state TEXT DEFAULT 'NOT_RECONCILED',
    p_reservation_held BOOLEAN DEFAULT NULL,
    p_attempt_id TEXT DEFAULT NULL,
    p_attempt_number INTEGER DEFAULT NULL,
    p_utr TEXT DEFAULT NULL,
    p_external_merchant_id TEXT DEFAULT NULL,
    p_amount_paise BIGINT DEFAULT NULL,
    p_currency TEXT DEFAULT 'INR',
    p_provider_event_id TEXT DEFAULT NULL,
    p_delivery_id TEXT DEFAULT NULL,
    p_event_type TEXT DEFAULT NULL,
    p_event_version TEXT DEFAULT '2.0',
    p_notes TEXT DEFAULT NULL,
    p_actor_type TEXT DEFAULT 'WEBHOOK',
    p_event_created_at TIMESTAMPTZ DEFAULT NULL,
    p_external_order_id TEXT DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
    v_order_key TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_order_id, '')), '');
    v_ext_order_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_external_order_id, '')), '');
    v_gw_status TEXT := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_gateway_status, '')));
    v_settlement_state TEXT := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_settlement_state, 'NOT_RECONCILED')));
    v_event_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_provider_event_id, '')), '');
    v_delivery_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_delivery_id, '')), '');
    v_attempt_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_attempt_id, '')), '');
    v_utr TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_utr, '')), '');
    v_clean_note TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');
    v_lookup RECORD;
    v_target_fee_id UUID;
    v_row RECORD;
    v_payment public.payments%ROWTYPE;
    v_found_payment BOOLEAN := FALSE;
    v_fee RECORD;
    v_other_collected_paise BIGINT := 0;
    v_has_other_pending_manual BOOLEAN := FALSE;
    v_active_pending_verif_conflict_id UUID := NULL;
    v_active_prospective_conflict_id UUID := NULL;
    v_has_index_conflict BOOLEAN := FALSE;
    v_late_order_conflict BOOLEAN := FALSE;
    v_healed_order_id TEXT;
    v_incoming_attempt_exists BOOLEAN := FALSE;
    v_has_other_uncertain_attempt BOOLEAN := FALSE;
    v_is_unattached_new_attempt BOOLEAN := FALSE;
    v_current_is_held_or_uncertain BOOLEAN := FALSE;
    v_resolved_attempt_num INTEGER := NULL;
    v_next_local_status TEXT;
    v_next_local_payment_status TEXT;
    v_next_held BOOLEAN;
    v_next_uncertain BOOLEAN;
    v_delayed_old_attempt BOOLEAN := FALSE;
    v_ignored_regression BOOLEAN := FALSE;
    v_expected_paise BIGINT;
    v_fee_total_paise BIGINT := 0;
    v_recalc_fee_status TEXT := NULL;
BEGIN
    IF v_jwt_role IS DISTINCT FROM 'service_role'
       AND NOT (v_jwt_role IS NULL AND v_active_role IS NOT DISTINCT FROM 'service_role')
    THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute apply_youpi_gateway_progress_state';
    END IF;

    IF v_order_key IS NULL OR v_gw_status = '' THEN
        RAISE EXCEPTION 'order_id and gateway_status are required';
    END IF;

    IF v_gw_status = 'RECONCILED' THEN
        RAISE EXCEPTION 'Authoritative RECONCILED state must use settle_youpi_gateway_payment';
    END IF;

    IF v_gw_status NOT IN ('INITIATED', 'PENDING', 'PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'FAILED', 'EXPIRED', 'CANCELLED', 'REFUND_PENDING', 'REFUNDED') THEN
        RAISE EXCEPTION 'Unsupported YouPI status: %', v_gw_status;
    END IF;

    IF pg_catalog.upper(COALESCE(p_currency, 'INR')) <> 'INR' THEN
        RAISE EXCEPTION 'Unsupported currency: expected INR, got %', p_currency;
    END IF;

    SELECT id, COALESCE(student_fees_id, fee_id) AS fee_id
    INTO v_lookup
    FROM public.payments
    WHERE gateway_order_id = v_order_key
       OR reference_number = v_order_key
       OR id::TEXT = v_order_key
    ORDER BY CASE
        WHEN gateway_order_id = v_order_key THEN 0
        WHEN reference_number = v_order_key THEN 1
        ELSE 2
    END,
    (payment_mode = 'gateway' AND gateway_provider = 'youpi') DESC,
    created_at DESC,
    id DESC
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payment order not found for reference %', v_order_key;
    END IF;

    v_target_fee_id := v_lookup.fee_id;
    IF v_target_fee_id IS NULL THEN
        RAISE EXCEPTION 'Payment order % has no associated student_fees record', v_order_key;
    END IF;

    -- 1. Lock student_fees FIRST
    SELECT
        sf.id,
        sf.student_id,
        sf.allocation_id,
        sf.hostel_id,
        sf.month_year,
        sf.status,
        sf.due_date,
        sf.paid_date,
        COALESCE(NULLIF(sf.amount_due, 0), NULLIF(sf.amount, 0), 0) AS fee_total
    INTO v_fee
    FROM public.student_fees sf
    WHERE sf.id = v_target_fee_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Associated student_fees record not found';
    END IF;

    -- 2. Lock ALL payment rows for this fee SECOND in deterministic order
    FOR v_row IN
        SELECT *
        FROM public.payments p
        WHERE p.student_fees_id = v_target_fee_id
           OR p.fee_id = v_target_fee_id
        ORDER BY p.created_at ASC, p.id ASC
        FOR UPDATE
    LOOP
        IF v_row.id = v_lookup.id THEN
            v_payment := v_row;
            v_found_payment := TRUE;
        ELSE
            IF v_row.status IN ('completed', 'verified')
               AND (v_row.payment_status IS NULL OR v_row.payment_status IN ('completed', 'verified', 'partial', 'overpaid')) THEN
                v_other_collected_paise := v_other_collected_paise + COALESCE(
                    v_row.amount_paise,
                    pg_catalog.round(COALESCE(NULLIF(v_row.amount_paid, 0), NULLIF(v_row.amount, 0), 0) * 100)::BIGINT
                );
            END IF;

            IF v_row.payment_mode = 'manual'
               AND (v_row.status IN ('pending', 'pending_verification', 'manual_pending')
                    OR v_row.payment_status IN ('pending', 'pending_verification', 'manual_pending')) THEN
                v_has_other_pending_manual := TRUE;
            END IF;

            IF v_row.status = 'pending_verification' OR v_row.payment_status = 'pending_verification' THEN
                v_active_pending_verif_conflict_id := COALESCE(v_active_pending_verif_conflict_id, v_row.id);
            END IF;

            IF v_row.created_at >= '2026-12-01T00:00:00Z'::timestamptz
               AND (v_row.status IN ('pending', 'pending_verification', 'manual_pending')
                    OR v_row.payment_status IN ('pending', 'pending_verification', 'manual_pending')) THEN
                v_active_prospective_conflict_id := COALESCE(v_active_prospective_conflict_id, v_row.id);
            END IF;
        END IF;
    END LOOP;

    IF NOT v_found_payment OR v_payment.id IS NULL THEN
        RAISE EXCEPTION 'Payment order not found under fee lock';
    END IF;

    IF v_payment.payment_mode IS DISTINCT FROM 'gateway' OR v_payment.gateway_provider IS DISTINCT FROM 'youpi' THEN
        RAISE EXCEPTION 'Non-YouPI payment cannot be updated via YouPI handler';
    END IF;

    IF v_ext_order_id IS NOT NULL
       AND v_payment.gateway_order_id IS NOT NULL
       AND v_payment.gateway_order_id IS DISTINCT FROM v_payment.reference_number
       AND v_payment.gateway_order_id IS DISTINCT FROM v_payment.id::TEXT
       AND v_ext_order_id IS DISTINCT FROM v_payment.gateway_order_id THEN
        RAISE EXCEPTION 'External order identity mismatch for order %', v_order_key;
    END IF;

    v_healed_order_id := CASE
        WHEN v_ext_order_id IS NOT NULL
             AND (v_payment.gateway_order_id IS NULL OR v_payment.gateway_order_id = v_payment.reference_number OR v_payment.gateway_order_id = v_payment.id::TEXT)
            THEN v_ext_order_id
        ELSE COALESCE(v_payment.gateway_order_id, v_ext_order_id, v_payment.reference_number)
    END;

    -- Check event / delivery idempotency AFTER acquiring lock on student_fees -> payments
    IF (v_delivery_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.payment_gateway_events
            WHERE provider = 'youpi' AND delivery_id = v_delivery_id
       ))
       OR (v_event_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.payment_gateway_events
            WHERE provider = 'youpi' AND provider_event_id = v_event_id
       )) THEN
        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'already_processed', true,
            'payment_id', v_payment.id,
            'fee_id', v_target_fee_id,
            'fee_status', v_fee.status
        );
    END IF;

    IF NULLIF(pg_catalog.btrim(COALESCE(p_external_merchant_id, '')), '') IS NOT NULL
       AND v_payment.external_merchant_id IS NOT NULL
       AND pg_catalog.btrim(p_external_merchant_id) IS DISTINCT FROM v_payment.external_merchant_id THEN
        RAISE EXCEPTION 'Merchant mismatch for order %', v_order_key;
    END IF;

    v_expected_paise := COALESCE(v_payment.amount_paise, pg_catalog.round(COALESCE(NULLIF(v_payment.amount, 0), NULLIF(v_payment.amount_paid, 0), 0) * 100)::BIGINT);
    IF p_amount_paise IS NOT NULL AND p_amount_paise IS DISTINCT FROM v_expected_paise THEN
        RAISE EXCEPTION 'Amount mismatch for order %: expected % paise, received % paise', v_order_key, v_expected_paise, p_amount_paise;
    END IF;

    -- Inspect existing attempts for this payment to classify unattached new retry vs delayed older attempt
    IF v_attempt_id IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1
            FROM public.payment_gateway_attempts a
            WHERE a.provider = 'youpi'
              AND a.external_attempt_id = v_attempt_id
        ) INTO v_incoming_attempt_exists;
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM public.payment_gateway_attempts a
        WHERE a.payment_id = v_payment.id
          AND (v_attempt_id IS NULL OR a.external_attempt_id IS DISTINCT FROM v_attempt_id)
          AND (
              a.status IN ('PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'RECONCILED')
              OR a.utr IS NOT NULL
          )
    ) INTO v_has_other_uncertain_attempt;

    v_is_unattached_new_attempt := (
        v_attempt_id IS NOT NULL
        AND NOT v_incoming_attempt_exists
        AND COALESCE(v_payment.gateway_status, 'INITIATED') IN ('INITIATED', 'PENDING', 'FAILED', 'CANCELLED')
        AND NOT COALESCE(v_payment.gateway_reservation_held, false)
        AND NOT COALESCE(v_payment.gateway_is_uncertain, false)
        AND NOT v_has_other_uncertain_attempt
    );

    IF v_attempt_id IS NOT NULL
       AND v_payment.gateway_attempt_id IS NOT NULL
       AND v_attempt_id IS DISTINCT FROM v_payment.gateway_attempt_id
       AND NOT v_is_unattached_new_attempt THEN
        IF v_gw_status IN ('OBSERVED_SUCCESS', 'PROCESSING', 'PENDING_VERIFICATION', 'MANUAL_REVIEW') THEN
            v_delayed_old_attempt := TRUE;
        END IF;
    END IF;

    -- Never regress an already reconciled, refund_pending, or refunded payment
    IF (
        (v_payment.gateway_status = 'RECONCILED' OR (v_payment.status IN ('completed', 'verified') AND v_payment.gateway_settlement_state = 'RECONCILED'))
        AND v_gw_status NOT IN ('REFUND_PENDING', 'REFUNDED')
    )
    OR (
        (v_payment.gateway_status = 'REFUNDED' OR v_payment.status = 'refunded' OR v_payment.payment_status = 'refunded' OR v_payment.gateway_settlement_state = 'REFUNDED')
        AND v_gw_status <> 'REFUNDED'
    )
    OR (
        (v_payment.gateway_status = 'REFUND_PENDING' OR v_payment.status = 'refund_pending' OR v_payment.payment_status = 'refund_pending' OR v_payment.gateway_settlement_state = 'REFUND_PENDING')
        AND v_gw_status NOT IN ('REFUND_PENDING', 'REFUNDED', 'MANUAL_REVIEW')
    ) THEN
        v_ignored_regression := TRUE;

        INSERT INTO public.payment_gateway_events (
            provider, provider_event_id, delivery_id, event_version, external_merchant_id,
            external_attempt_id, gateway_order_id, gateway_payment_id, payment_id,
            event_type, raw_status, settlement_state, amount_paise, currency,
            processing_status, event_created_at
        ) VALUES (
            'youpi', COALESCE(v_event_id, v_delivery_id, pg_catalog.gen_random_uuid()::TEXT), v_delivery_id, p_event_version,
            COALESCE(p_external_merchant_id, v_payment.external_merchant_id), v_attempt_id,
            v_healed_order_id, v_utr, v_payment.id,
            COALESCE(p_event_type, 'PAYMENT.' || v_gw_status), v_gw_status, v_settlement_state,
            p_amount_paise, 'INR', 'ignored_regression', p_event_created_at
        ) ON CONFLICT DO NOTHING;

        INSERT INTO public.payment_gateway_audit_logs (
            payment_id, fee_id, hostel_id, provider, actor_type, action,
            previous_status, next_status, external_order_id, external_attempt_id,
            delivery_id, provider_event_id, details
        ) VALUES (
            v_payment.id, v_target_fee_id, v_payment.hostel_id, 'youpi', p_actor_type,
            CASE WHEN v_delayed_old_attempt THEN 'DELAYED_OLDER_ATTEMPT_AFTER_RECONCILED' ELSE 'IGNORED_REGRESSIVE_EVENT' END,
            v_payment.gateway_status, v_gw_status, v_healed_order_id, v_attempt_id,
            v_delivery_id, v_event_id,
            pg_catalog.jsonb_build_object(
                'delayed_old_attempt', v_delayed_old_attempt,
                'current_local_status', v_payment.status,
                'fee_status', v_fee.status
            )
        );

        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'already_processed', false,
            'ignored_regression', true,
            'delayed_old_attempt_detected', v_delayed_old_attempt,
            'payment_id', v_payment.id,
            'fee_id', v_target_fee_id,
            'status', v_payment.status,
            'gateway_status', v_payment.gateway_status,
            'reservation_held', COALESCE(v_payment.gateway_reservation_held, false),
            'is_uncertain', COALESCE(v_payment.gateway_is_uncertain, false),
            'fee_status', v_fee.status
        );
    END IF;

    -- Idempotent duplicate REFUNDED delivery
    IF (v_payment.gateway_status = 'REFUNDED' OR v_payment.status = 'refunded') AND v_gw_status = 'REFUNDED' THEN
        IF v_delivery_id IS NOT NULL OR v_event_id IS NOT NULL THEN
            INSERT INTO public.payment_gateway_events (
                provider, provider_event_id, delivery_id, event_version, external_merchant_id,
                external_attempt_id, gateway_order_id, gateway_payment_id, payment_id,
                event_type, raw_status, settlement_state, amount_paise, currency,
                processing_status, event_created_at
            ) VALUES (
                'youpi', COALESCE(v_event_id, v_delivery_id), v_delivery_id, p_event_version,
                COALESCE(p_external_merchant_id, v_payment.external_merchant_id), v_attempt_id,
                v_healed_order_id, v_utr, v_payment.id,
                COALESCE(p_event_type, 'PAYMENT.REFUNDED'), 'REFUNDED', 'REFUNDED',
                p_amount_paise, 'INR', 'already_processed', p_event_created_at
            ) ON CONFLICT DO NOTHING;
        END IF;

        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'already_processed', true,
            'payment_id', v_payment.id,
            'fee_id', v_target_fee_id,
            'status', v_payment.status,
            'gateway_status', v_payment.gateway_status,
            'fee_status', v_fee.status
        );
    END IF;

    -- Do not allow a failed/expired/cancelled event for an OLDER attempt to cancel a newer held/active attempt
    IF v_attempt_id IS NOT NULL
       AND v_payment.gateway_attempt_id IS NOT NULL
       AND v_attempt_id IS DISTINCT FROM v_payment.gateway_attempt_id
       AND NOT v_is_unattached_new_attempt
       AND v_gw_status IN ('FAILED', 'EXPIRED', 'CANCELLED') THEN
        UPDATE public.payment_gateway_attempts
        SET status = v_gw_status,
            failure_reason = COALESCE(v_clean_note, failure_reason),
            updated_at = pg_catalog.now()
        WHERE provider = 'youpi' AND external_attempt_id = v_attempt_id;

        IF NOT FOUND THEN
            SELECT COALESCE(MAX(a.attempt_number), 0) + 1
            INTO v_resolved_attempt_num
            FROM public.payment_gateway_attempts a
            WHERE a.payment_id = v_payment.id;

            IF p_attempt_number IS NOT NULL AND p_attempt_number >= 1
               AND NOT EXISTS (
                   SELECT 1 FROM public.payment_gateway_attempts a
                   WHERE a.payment_id = v_payment.id AND a.attempt_number = p_attempt_number
               ) THEN
                v_resolved_attempt_num := p_attempt_number;
            END IF;

            INSERT INTO public.payment_gateway_attempts (
                payment_id, fee_id, hostel_id, provider, external_order_id, external_attempt_id,
                attempt_number, amount_paise, currency, client_channel, status, failure_reason
            ) VALUES (
                v_payment.id, v_target_fee_id, v_payment.hostel_id, 'youpi',
                v_healed_order_id, v_attempt_id, v_resolved_attempt_num,
                v_expected_paise, 'INR', COALESCE(v_payment.client_channel, 'WEB'),
                v_gw_status, v_clean_note
            );
        END IF;

        INSERT INTO public.payment_gateway_events (
            provider, provider_event_id, delivery_id, event_version, external_merchant_id,
            external_attempt_id, gateway_order_id, payment_id, event_type, raw_status,
            settlement_state, amount_paise, currency, processing_status, event_created_at
        ) VALUES (
            'youpi', COALESCE(v_event_id, v_delivery_id, pg_catalog.gen_random_uuid()::TEXT), v_delivery_id, p_event_version,
            COALESCE(p_external_merchant_id, v_payment.external_merchant_id), v_attempt_id,
            v_healed_order_id, v_payment.id, COALESCE(p_event_type, 'PAYMENT.' || v_gw_status),
            v_gw_status, v_settlement_state, p_amount_paise, 'INR', 'older_attempt_recorded', p_event_created_at
        ) ON CONFLICT DO NOTHING;

        INSERT INTO public.payment_gateway_audit_logs (
            payment_id, fee_id, hostel_id, provider, actor_type, action,
            previous_status, next_status, external_order_id, external_attempt_id,
            delivery_id, provider_event_id, details
        ) VALUES (
            v_payment.id, v_target_fee_id, v_payment.hostel_id, 'youpi', p_actor_type,
            'OLDER_ATTEMPT_TERMINAL_RECORDED',
            v_payment.gateway_status, v_gw_status, v_healed_order_id, v_attempt_id,
            v_delivery_id, v_event_id,
            pg_catalog.jsonb_build_object(
                'active_attempt_id', v_payment.gateway_attempt_id,
                'recorded_old_attempt_id', v_attempt_id
            )
        );

        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'already_processed', false,
            'older_attempt_recorded', true,
            'payment_id', v_payment.id,
            'fee_id', v_target_fee_id,
            'status', v_payment.status,
            'gateway_status', v_payment.gateway_status,
            'reservation_held', COALESCE(v_payment.gateway_reservation_held, false),
            'is_uncertain', COALESCE(v_payment.gateway_is_uncertain, false),
            'fee_status', v_fee.status
        );
    END IF;

    -- Hold uncertainty check: never let EXPIRED, CANCELLED, INITIATED, PENDING, or unsafe/null FAILED wipe active uncertain hold
    v_current_is_held_or_uncertain := (
        v_payment.gateway_status IN ('PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW', 'REFUND_PENDING')
        OR COALESCE(v_payment.gateway_reservation_held, false) = true
        OR COALESCE(v_payment.gateway_is_uncertain, false) = true
    );

    IF v_current_is_held_or_uncertain
       AND (
           v_gw_status IN ('EXPIRED', 'INITIATED', 'PENDING', 'CANCELLED')
           OR (
               v_gw_status = 'FAILED'
               AND (
                   v_payment.gateway_status IN ('OBSERVED_SUCCESS', 'MANUAL_REVIEW', 'REFUND_PENDING')
                   OR COALESCE(p_reservation_held, false) = true
                   OR v_has_other_uncertain_attempt
                   OR v_payment.gateway_utr IS NOT NULL
                   OR v_utr IS NOT NULL
                   OR v_attempt_id IS NULL
                   OR (v_payment.gateway_attempt_id IS NOT NULL AND v_attempt_id IS DISTINCT FROM v_payment.gateway_attempt_id)
               )
           )
       ) THEN
        v_ignored_regression := TRUE;

        INSERT INTO public.payment_gateway_events (
            provider, provider_event_id, delivery_id, event_version, external_merchant_id,
            external_attempt_id, gateway_order_id, payment_id, event_type, raw_status,
            settlement_state, amount_paise, currency, processing_status, event_created_at
        ) VALUES (
            'youpi', COALESCE(v_event_id, v_delivery_id, pg_catalog.gen_random_uuid()::TEXT), v_delivery_id, p_event_version,
            COALESCE(p_external_merchant_id, v_payment.external_merchant_id), v_attempt_id,
            v_healed_order_id, v_payment.id, COALESCE(p_event_type, 'PAYMENT.' || v_gw_status),
            v_gw_status, v_settlement_state, p_amount_paise, 'INR', 'ignored_hold_regression', p_event_created_at
        ) ON CONFLICT DO NOTHING;

        INSERT INTO public.payment_gateway_audit_logs (
            payment_id, fee_id, hostel_id, provider, actor_type, action,
            previous_status, next_status, external_order_id, external_attempt_id,
            delivery_id, provider_event_id, details
        ) VALUES (
            v_payment.id, v_target_fee_id, v_payment.hostel_id, 'youpi', p_actor_type,
            'IGNORED_HOLD_REGRESSION',
            v_payment.gateway_status, v_gw_status, v_healed_order_id, v_attempt_id,
            v_delivery_id, v_event_id,
            pg_catalog.jsonb_build_object(
                'reservation_held', true,
                'has_other_uncertain_attempt', v_has_other_uncertain_attempt,
                'incoming_attempt_id', v_attempt_id,
                'notes', v_clean_note
            )
        );

        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'already_processed', false,
            'ignored_regression', true,
            'payment_id', v_payment.id,
            'fee_id', v_target_fee_id,
            'status', v_payment.status,
            'gateway_status', v_payment.gateway_status,
            'reservation_held', true,
            'is_uncertain', true,
            'fee_status', v_fee.status
        );
    END IF;

    IF v_delayed_old_attempt AND v_gw_status IN ('OBSERVED_SUCCESS', 'PROCESSING', 'PENDING_VERIFICATION') THEN
        -- Delayed observation/activity from an older attempt escalates cleanly to MANUAL_REVIEW without losing active attempt
        v_gw_status := 'MANUAL_REVIEW';
    END IF;

    -- BLK-2: Expiry/cancel received while upstream still holds reservation OR while any prior attempt remains uncertain/settleable
    IF v_gw_status IN ('EXPIRED', 'CANCELLED')
       AND (
           COALESCE(p_reservation_held, false) = true
           OR v_has_other_uncertain_attempt
           OR v_payment.gateway_utr IS NOT NULL
           OR v_utr IS NOT NULL
       ) THEN
        v_gw_status := 'MANUAL_REVIEW';
        v_clean_note := COALESCE(v_clean_note || ' | ', '')
            || '[EXPIRY RECEIVED WITH HELD OR UNCERTAIN ATTEMPT: RESERVATION PRESERVED]';
    END IF;

    IF v_gw_status IN ('INITIATED', 'PENDING') THEN
        v_next_local_status := 'pending';
        v_next_local_payment_status := 'pending';
        v_next_held := COALESCE(p_reservation_held, false);
        v_next_uncertain := COALESCE(p_reservation_held, false);
    ELSIF v_gw_status IN ('PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION') THEN
        v_next_local_status := 'pending_verification';
        v_next_local_payment_status := 'pending_verification';
        v_next_held := true;
        v_next_uncertain := true;
    ELSIF v_gw_status = 'MANUAL_REVIEW' THEN
        v_next_local_status := 'manual_pending';
        v_next_local_payment_status := 'manual_pending';
        v_next_held := true;
        v_next_uncertain := true;
    ELSIF v_gw_status = 'FAILED' THEN
        v_next_local_status := 'failed';
        v_next_local_payment_status := 'failed';
        v_next_held := false;
        v_next_uncertain := false;
    ELSIF v_gw_status = 'CANCELLED' THEN
        v_next_local_status := 'cancelled';
        v_next_local_payment_status := 'cancelled';
        v_next_held := false;
        v_next_uncertain := false;
    ELSIF v_gw_status = 'EXPIRED' THEN
        v_next_local_status := 'expired';
        v_next_local_payment_status := 'expired';
        v_next_held := false;
        v_next_uncertain := false;
    ELSIF v_gw_status = 'REFUND_PENDING' THEN
        v_next_local_status := 'refund_pending';
        v_next_local_payment_status := 'refund_pending';
        v_next_held := true;
        v_next_uncertain := true;
        v_settlement_state := 'REFUND_PENDING';
    ELSE -- REFUNDED
        v_next_local_status := 'refunded';
        v_next_local_payment_status := 'refunded';
        v_next_held := false;
        v_next_uncertain := false;
        v_settlement_state := 'REFUNDED';
    END IF;

    -- BLK-4: Protect uq_payments_prospective_single_active_per_fee & idx_payments_single_pending_per_fee
    v_has_index_conflict := (
        (v_next_local_status = 'pending_verification' AND v_active_pending_verif_conflict_id IS NOT NULL)
        OR (
            v_next_local_status IN ('pending', 'pending_verification', 'manual_pending')
            AND (
                v_active_pending_verif_conflict_id IS NOT NULL
                OR (
                    v_payment.created_at >= '2026-12-01T00:00:00Z'::timestamptz
                    AND v_active_prospective_conflict_id IS NOT NULL
                )
            )
        )
    );

    IF v_has_index_conflict THEN
        IF v_gw_status IN ('PROCESSING', 'OBSERVED_SUCCESS', 'PENDING_VERIFICATION', 'MANUAL_REVIEW') THEN
            v_late_order_conflict := TRUE;
            v_gw_status := 'MANUAL_REVIEW';
            v_next_local_status := 'superseded';
            v_next_local_payment_status := 'superseded';
            v_next_held := true;
            v_next_uncertain := true;
            v_clean_note := COALESCE(v_clean_note || ' | ', '')
                || '[LATE UNCERTAIN EVENT WHILE ANOTHER ORDER ACTIVE: RESERVATION HELD IN MANUAL_REVIEW]';
        ELSE
            INSERT INTO public.payment_gateway_events (
                provider, provider_event_id, delivery_id, event_version, external_merchant_id,
                external_attempt_id, gateway_order_id, payment_id, event_type, raw_status,
                settlement_state, amount_paise, currency, processing_status, event_created_at
            ) VALUES (
                'youpi', COALESCE(v_event_id, v_delivery_id, pg_catalog.gen_random_uuid()::TEXT), v_delivery_id, p_event_version,
                COALESCE(p_external_merchant_id, v_payment.external_merchant_id), v_attempt_id,
                v_healed_order_id, v_payment.id, COALESCE(p_event_type, 'PAYMENT.' || v_gw_status),
                v_gw_status, v_settlement_state, p_amount_paise, 'INR', 'ignored_active_order_conflict', p_event_created_at
            ) ON CONFLICT DO NOTHING;

            INSERT INTO public.payment_gateway_audit_logs (
                payment_id, fee_id, hostel_id, provider, actor_type, action,
                previous_status, next_status, external_order_id, external_attempt_id,
                delivery_id, provider_event_id, details
            ) VALUES (
                v_payment.id, v_target_fee_id, v_payment.hostel_id, 'youpi', p_actor_type,
                'IGNORED_ACTIVE_ORDER_CONFLICT',
                v_payment.gateway_status, v_gw_status, v_healed_order_id, v_attempt_id,
                v_delivery_id, v_event_id,
                pg_catalog.jsonb_build_object(
                    'active_conflict_payment_id', COALESCE(v_active_pending_verif_conflict_id, v_active_prospective_conflict_id)
                )
            );

            RETURN pg_catalog.jsonb_build_object(
                'success', true,
                'already_processed', false,
                'ignored_regression', true,
                'late_order_conflict', true,
                'payment_id', v_payment.id,
                'fee_id', v_target_fee_id,
                'status', v_payment.status,
                'gateway_status', v_payment.gateway_status,
                'reservation_held', COALESCE(v_payment.gateway_reservation_held, false),
                'is_uncertain', COALESCE(v_payment.gateway_is_uncertain, false),
                'fee_status', v_fee.status
            );
        END IF;
    END IF;

    -- BLK-1: Resolve non-colliding attempt_number safely BEFORE inserting/updating payment_gateway_attempts
    IF v_attempt_id IS NOT NULL THEN
        UPDATE public.payment_gateway_attempts
        SET external_order_id = v_healed_order_id,
            status = v_gw_status,
            utr = COALESCE(v_utr, utr),
            failure_reason = CASE
                WHEN v_gw_status IN ('FAILED', 'MANUAL_REVIEW', 'EXPIRED', 'CANCELLED')
                    THEN COALESCE(v_clean_note, failure_reason)
                ELSE failure_reason
            END,
            updated_at = pg_catalog.now()
        WHERE provider = 'youpi'
          AND external_attempt_id = v_attempt_id
        RETURNING attempt_number INTO v_resolved_attempt_num;

        IF NOT FOUND THEN
            SELECT COALESCE(MAX(a.attempt_number), 0) + 1
            INTO v_resolved_attempt_num
            FROM public.payment_gateway_attempts a
            WHERE a.payment_id = v_payment.id;

            IF p_attempt_number IS NOT NULL AND p_attempt_number >= 1
               AND NOT EXISTS (
                   SELECT 1 FROM public.payment_gateway_attempts a
                   WHERE a.payment_id = v_payment.id
                     AND a.attempt_number = p_attempt_number
               ) THEN
                v_resolved_attempt_num := p_attempt_number;
            END IF;

            INSERT INTO public.payment_gateway_attempts (
                payment_id, fee_id, hostel_id, provider, external_order_id, external_attempt_id,
                attempt_number, amount_paise, currency, client_channel, status, utr, failure_reason
            ) VALUES (
                v_payment.id, v_target_fee_id, v_payment.hostel_id, 'youpi',
                v_healed_order_id, v_attempt_id, v_resolved_attempt_num,
                v_expected_paise, 'INR', COALESCE(v_payment.client_channel, 'WEB'),
                v_gw_status, v_utr,
                CASE WHEN v_gw_status IN ('FAILED', 'MANUAL_REVIEW', 'EXPIRED', 'CANCELLED') THEN v_clean_note ELSE NULL END
            );
        END IF;
    END IF;

    UPDATE public.payments
    SET status = v_next_local_status,
        payment_status = v_next_local_payment_status,
        gateway_order_id = COALESCE(v_healed_order_id, gateway_order_id),
        gateway_attempt_id = CASE
            WHEN v_attempt_id IS NOT NULL AND (gateway_attempt_id IS NULL OR v_is_unattached_new_attempt)
                THEN v_attempt_id
            ELSE gateway_attempt_id
        END,
        gateway_attempt_number = CASE
            WHEN v_attempt_id IS NOT NULL AND v_resolved_attempt_num IS NOT NULL AND (gateway_attempt_id IS NULL OR v_is_unattached_new_attempt)
                THEN v_resolved_attempt_num
            ELSE gateway_attempt_number
        END,
        gateway_status = v_gw_status,
        gateway_settlement_state = v_settlement_state,
        gateway_reservation_held = v_next_held,
        gateway_is_uncertain = v_next_uncertain,
        gateway_utr = COALESCE(v_utr, gateway_utr),
        gateway_observed_at = CASE WHEN v_gw_status = 'OBSERVED_SUCCESS' THEN COALESCE(gateway_observed_at, pg_catalog.now()) ELSE gateway_observed_at END,
        gateway_last_event_at = pg_catalog.now(),
        gateway_last_error = CASE WHEN v_gw_status IN ('FAILED', 'MANUAL_REVIEW') THEN COALESCE(v_clean_note, gateway_last_error) ELSE gateway_last_error END,
        notes = CASE
            WHEN v_clean_note IS NOT NULL
                THEN COALESCE(NULLIF(pg_catalog.btrim(COALESCE(notes, '')), '') || ' | ', '') || v_clean_note
            ELSE notes
        END
    WHERE id = v_payment.id;

    -- MED-1: Recalculate student_fees.status accurately when a settled payment transitions to REFUNDED
    v_recalc_fee_status := v_fee.status;
    IF v_gw_status = 'REFUNDED' AND v_fee.status <> 'cancelled' THEN
        v_fee_total_paise := pg_catalog.round(v_fee.fee_total * 100)::BIGINT;
        IF v_other_collected_paise >= v_fee_total_paise AND v_fee_total_paise > 0 THEN
            v_recalc_fee_status := 'paid';
        ELSIF v_has_other_pending_manual THEN
            v_recalc_fee_status := 'pending_verification';
        ELSIF v_other_collected_paise > 0 THEN
            v_recalc_fee_status := 'partially_paid';
        ELSIF v_fee.due_date IS NOT NULL AND v_fee.due_date < CURRENT_DATE THEN
            v_recalc_fee_status := 'overdue';
        ELSE
            v_recalc_fee_status := 'pending';
        END IF;

        UPDATE public.student_fees
        SET status = v_recalc_fee_status,
            paid_date = CASE WHEN v_recalc_fee_status = 'paid' THEN paid_date ELSE NULL END,
            payment_method = CASE WHEN v_recalc_fee_status IN ('pending', 'overdue') THEN NULL ELSE payment_method END
        WHERE id = v_target_fee_id
          AND status <> 'cancelled';
    END IF;

    IF v_delivery_id IS NOT NULL OR v_event_id IS NOT NULL THEN
        INSERT INTO public.payment_gateway_events (
            provider, provider_event_id, delivery_id, event_version, external_merchant_id,
            external_attempt_id, gateway_order_id, gateway_payment_id, payment_id,
            event_type, raw_status, settlement_state, amount_paise, currency,
            processing_status, event_created_at
        ) VALUES (
            'youpi', COALESCE(v_event_id, v_delivery_id), v_delivery_id, p_event_version,
            COALESCE(p_external_merchant_id, v_payment.external_merchant_id), v_attempt_id,
            v_healed_order_id, v_utr, v_payment.id,
            COALESCE(p_event_type, 'PAYMENT.' || v_gw_status), v_gw_status, v_settlement_state,
            p_amount_paise, 'INR', 'processed', p_event_created_at
        ) ON CONFLICT DO NOTHING;
    END IF;

    INSERT INTO public.payment_gateway_audit_logs (
        payment_id, fee_id, hostel_id, provider, actor_type, action,
        previous_status, next_status, external_order_id, external_attempt_id,
        delivery_id, provider_event_id, details
    ) VALUES (
        v_payment.id, v_target_fee_id, v_payment.hostel_id, 'youpi', p_actor_type,
        CASE
            WHEN v_late_order_conflict THEN 'LATE_ORDER_CONFLICT_MANUAL_REVIEW'
            WHEN v_delayed_old_attempt THEN 'DELAYED_OLD_ATTEMPT_ESCALATED_MANUAL_REVIEW'
            ELSE 'PROGRESS_STATE_' || v_gw_status
        END,
        v_payment.gateway_status, v_gw_status, v_healed_order_id, v_attempt_id,
        v_delivery_id, v_event_id,
        pg_catalog.jsonb_build_object(
            'reservation_held', v_next_held,
            'is_uncertain', v_next_uncertain,
            'settlement_state', v_settlement_state,
            'late_order_conflict', v_late_order_conflict,
            'recalculated_fee_status', v_recalc_fee_status,
            'notes', v_clean_note
        )
    );

    -- CRITICAL: `student_fees` is NEVER marked paid by any progress state (`OBSERVED_SUCCESS`, `PROCESSING`, `MANUAL_REVIEW`, etc.)
    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'already_processed', false,
        'delayed_old_attempt_detected', v_delayed_old_attempt,
        'late_order_conflict', v_late_order_conflict,
        'payment_id', v_payment.id,
        'fee_id', v_target_fee_id,
        'fee_status', v_recalc_fee_status,
        'status', v_next_local_status,
        'gateway_status', v_gw_status,
        'reservation_held', v_next_held,
        'is_uncertain', v_next_uncertain
    );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_youpi_gateway_progress_state(TEXT, TEXT, TEXT, BOOLEAN, TEXT, INTEGER, TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_youpi_gateway_progress_state(TEXT, TEXT, TEXT, BOOLEAN, TEXT, INTEGER, TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT) TO service_role;

DROP FUNCTION IF EXISTS public.settle_youpi_gateway_payment(TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.settle_youpi_gateway_payment(
    p_order_id TEXT,
    p_utr TEXT,
    p_amount_paise BIGINT,
    p_currency TEXT DEFAULT 'INR',
    p_external_merchant_id TEXT DEFAULT NULL,
    p_attempt_id TEXT DEFAULT NULL,
    p_attempt_number INTEGER DEFAULT NULL,
    p_provider_event_id TEXT DEFAULT NULL,
    p_delivery_id TEXT DEFAULT NULL,
    p_event_version TEXT DEFAULT '2.0',
    p_settled_at TIMESTAMPTZ DEFAULT NULL,
    p_notes TEXT DEFAULT NULL,
    p_actor_type TEXT DEFAULT 'WEBHOOK',
    p_external_order_id TEXT DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
    v_order_key TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_order_id, '')), '');
    v_ext_order_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_external_order_id, '')), '');
    v_utr TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_utr, '')), '');
    v_event_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_provider_event_id, '')), '');
    v_delivery_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_delivery_id, '')), '');
    v_attempt_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_attempt_id, '')), '');
    v_lookup RECORD;
    v_target_fee_id UUID;
    v_fee RECORD;
    v_row RECORD;
    v_payment public.payments%ROWTYPE;
    v_found_payment BOOLEAN := FALSE;
    v_healed_order_id TEXT;
    v_resolved_attempt_num INTEGER := NULL;
    v_other_collected_paise BIGINT := 0;
    v_fee_total_paise BIGINT;
    v_expected_order_paise BIGINT;
    v_total_after_paise BIGINT;
    v_excess_paise BIGINT := 0;
    v_overpayment_detected BOOLEAN := FALSE;
    v_new_payment_status TEXT;
    v_new_fee_status TEXT;
    v_final_notes TEXT;
    v_captured_rupees NUMERIC;
    v_delayed_attempt_after_settle BOOLEAN := FALSE;
BEGIN
    IF v_jwt_role IS DISTINCT FROM 'service_role'
       AND NOT (v_jwt_role IS NULL AND v_active_role IS NOT DISTINCT FROM 'service_role')
    THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute settle_youpi_gateway_payment';
    END IF;

    IF v_order_key IS NULL OR v_utr IS NULL OR p_amount_paise IS NULL OR p_amount_paise <= 0 THEN
        RAISE EXCEPTION 'order_id, utr, and positive amount_paise are required to settle a YouPI payment';
    END IF;

    IF pg_catalog.upper(COALESCE(p_currency, 'INR')) <> 'INR' THEN
        RAISE EXCEPTION 'Currency mismatch: expected INR, received %', p_currency;
    END IF;

    SELECT id, COALESCE(student_fees_id, fee_id) AS fee_id, payment_mode, gateway_provider
    INTO v_lookup
    FROM public.payments
    WHERE gateway_order_id = v_order_key
       OR reference_number = v_order_key
       OR id::TEXT = v_order_key
    ORDER BY CASE
        WHEN gateway_order_id = v_order_key THEN 0
        WHEN reference_number = v_order_key THEN 1
        ELSE 2
    END,
    (payment_mode = 'gateway' AND gateway_provider = 'youpi') DESC,
    created_at DESC,
    id DESC
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payment order not found for reference %', v_order_key;
    END IF;

    v_target_fee_id := v_lookup.fee_id;
    IF v_target_fee_id IS NULL THEN
        RAISE EXCEPTION 'Payment order % has no associated student_fees record', v_order_key;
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
        RAISE EXCEPTION 'Associated student_fees record not found';
    END IF;

    -- 2. Lock ALL payment rows for this fee SECOND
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
            v_found_payment := TRUE;
        ELSIF v_row.status IN ('completed', 'verified')
              AND (v_row.payment_status IS NULL OR v_row.payment_status IN ('completed', 'verified', 'partial', 'overpaid')) THEN
            v_other_collected_paise := v_other_collected_paise + COALESCE(
                v_row.amount_paise,
                pg_catalog.round(COALESCE(NULLIF(v_row.amount_paid, 0), NULLIF(v_row.amount, 0), 0) * 100)::BIGINT
            );
        END IF;
    END LOOP;

    IF NOT v_found_payment OR v_payment.id IS NULL THEN
        RAISE EXCEPTION 'Payment order not found under fee lock';
    END IF;

    IF v_payment.payment_mode IS DISTINCT FROM 'gateway' OR v_payment.gateway_provider IS DISTINCT FROM 'youpi' THEN
        RAISE EXCEPTION 'Only YouPI gateway payments can be settled by settle_youpi_gateway_payment';
    END IF;

    IF v_ext_order_id IS NOT NULL
       AND v_payment.gateway_order_id IS NOT NULL
       AND v_payment.gateway_order_id IS DISTINCT FROM v_payment.reference_number
       AND v_payment.gateway_order_id IS DISTINCT FROM v_payment.id::TEXT
       AND v_ext_order_id IS DISTINCT FROM v_payment.gateway_order_id THEN
        RAISE EXCEPTION 'External order identity mismatch for payment order %', v_order_key;
    END IF;

    v_healed_order_id := CASE
        WHEN v_ext_order_id IS NOT NULL
             AND (v_payment.gateway_order_id IS NULL OR v_payment.gateway_order_id = v_payment.reference_number OR v_payment.gateway_order_id = v_payment.id::TEXT)
            THEN v_ext_order_id
        ELSE COALESCE(v_payment.gateway_order_id, v_ext_order_id, v_payment.reference_number)
    END;

    -- Idempotency check under transaction lock
    IF (v_delivery_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.payment_gateway_events
            WHERE provider = 'youpi' AND delivery_id = v_delivery_id
       ))
       OR (v_event_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.payment_gateway_events
            WHERE provider = 'youpi' AND provider_event_id = v_event_id
       )) THEN
        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'already_processed', true,
            'idempotent_event', true,
            'post_refund_blocked', v_payment.gateway_status IN ('REFUND_PENDING', 'REFUNDED') OR v_payment.status IN ('refund_pending', 'refunded'),
            'payment_id', v_payment.id,
            'fee_id', v_target_fee_id,
            'hostel_id', v_fee.hostel_id,
            'student_id', v_fee.student_id,
            'month_year', v_fee.month_year,
            'status', v_payment.status,
            'payment_status', v_payment.payment_status,
            'gateway_status', v_payment.gateway_status,
            'fee_status', v_fee.status
        );
    END IF;

    IF NULLIF(pg_catalog.btrim(COALESCE(p_external_merchant_id, '')), '') IS NOT NULL
       AND v_payment.external_merchant_id IS NOT NULL
       AND pg_catalog.btrim(p_external_merchant_id) IS DISTINCT FROM v_payment.external_merchant_id THEN
        RAISE EXCEPTION 'Merchant identity mismatch for payment order %', v_order_key;
    END IF;

    -- BLK-3: NEVER allow replay/sync to re-settle REFUND_PENDING or REFUNDED payments
    IF v_payment.gateway_status IN ('REFUND_PENDING', 'REFUNDED')
       OR v_payment.gateway_settlement_state IN ('REFUND_PENDING', 'REFUNDED')
       OR v_payment.status IN ('refund_pending', 'refunded')
       OR v_payment.payment_status IN ('refund_pending', 'refunded') THEN
        IF v_delivery_id IS NOT NULL OR v_event_id IS NOT NULL THEN
            INSERT INTO public.payment_gateway_events (
                provider, provider_event_id, delivery_id, event_version, external_merchant_id,
                external_attempt_id, gateway_order_id, gateway_payment_id, payment_id,
                event_type, raw_status, settlement_state, amount_paise, currency,
                processing_status, event_created_at
            ) VALUES (
                'youpi', COALESCE(v_event_id, v_delivery_id), v_delivery_id, p_event_version,
                COALESCE(p_external_merchant_id, v_payment.external_merchant_id), v_attempt_id,
                v_healed_order_id, v_utr, v_payment.id,
                'PAYMENT.RECONCILED', 'RECONCILED', 'RECONCILED', p_amount_paise, 'INR',
                'ignored_post_refund', p_settled_at
            ) ON CONFLICT DO NOTHING;
        END IF;

        INSERT INTO public.payment_gateway_audit_logs (
            payment_id, fee_id, hostel_id, provider, actor_type, action,
            previous_status, next_status, external_order_id, external_attempt_id,
            delivery_id, provider_event_id, details
        ) VALUES (
            v_payment.id, v_target_fee_id, v_fee.hostel_id, 'youpi', p_actor_type,
            'IGNORED_POST_REFUND_SETTLEMENT',
            v_payment.gateway_status, 'RECONCILED', v_healed_order_id, v_attempt_id,
            v_delivery_id, v_event_id,
            pg_catalog.jsonb_build_object(
                'utr', v_utr,
                'current_local_status', v_payment.status,
                'current_gateway_status', v_payment.gateway_status,
                'fee_status', v_fee.status
            )
        );

        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'already_processed', true,
            'ignored_regression', true,
            'post_refund_blocked', true,
            'payment_id', v_payment.id,
            'fee_id', v_target_fee_id,
            'hostel_id', v_fee.hostel_id,
            'student_id', v_fee.student_id,
            'month_year', v_fee.month_year,
            'status', v_payment.status,
            'payment_status', v_payment.payment_status,
            'gateway_status', v_payment.gateway_status,
            'fee_status', v_fee.status
        );
    END IF;

    -- BLK-3: Idempotent replay guard covers partial & gateway_status = 'RECONCILED' as well
    IF (
        v_payment.status IN ('completed', 'verified')
        AND v_payment.payment_status IN ('completed', 'verified', 'partial', 'overpaid')
    ) OR v_payment.gateway_status = 'RECONCILED' THEN
        IF v_attempt_id IS NOT NULL AND v_payment.gateway_attempt_id IS NOT NULL
           AND v_attempt_id IS DISTINCT FROM v_payment.gateway_attempt_id THEN
            v_delayed_attempt_after_settle := TRUE;
        END IF;

        IF v_delivery_id IS NOT NULL OR v_event_id IS NOT NULL THEN
            INSERT INTO public.payment_gateway_events (
                provider, provider_event_id, delivery_id, event_version, external_merchant_id,
                external_attempt_id, gateway_order_id, gateway_payment_id, payment_id,
                event_type, raw_status, settlement_state, amount_paise, currency,
                processing_status, event_created_at
            ) VALUES (
                'youpi', COALESCE(v_event_id, v_delivery_id), v_delivery_id, p_event_version,
                COALESCE(p_external_merchant_id, v_payment.external_merchant_id), v_attempt_id,
                v_healed_order_id, v_utr, v_payment.id,
                'PAYMENT.RECONCILED', 'RECONCILED', 'RECONCILED', p_amount_paise, 'INR',
                'already_processed', p_settled_at
            ) ON CONFLICT DO NOTHING;
        END IF;

        INSERT INTO public.payment_gateway_audit_logs (
            payment_id, fee_id, hostel_id, provider, actor_type, action,
            previous_status, next_status, external_order_id, external_attempt_id,
            delivery_id, provider_event_id, details
        ) VALUES (
            v_payment.id, v_target_fee_id, v_fee.hostel_id, 'youpi', p_actor_type,
            CASE WHEN v_delayed_attempt_after_settle THEN 'DUPLICATE_OR_DELAYED_ATTEMPT_IGNORED' ELSE 'IDEMPOTENT_SETTLEMENT_REPLAY' END,
            v_payment.gateway_status, 'RECONCILED', v_healed_order_id, v_attempt_id,
            v_delivery_id, v_event_id,
            pg_catalog.jsonb_build_object('utr', v_utr, 'delayed_attempt_after_settle', v_delayed_attempt_after_settle)
        );

        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'already_processed', true,
            'delayed_old_attempt_detected', v_delayed_attempt_after_settle,
            'payment_id', v_payment.id,
            'fee_id', v_target_fee_id,
            'hostel_id', v_fee.hostel_id,
            'student_id', v_fee.student_id,
            'month_year', v_fee.month_year,
            'status', v_payment.status,
            'payment_status', v_payment.payment_status,
            'gateway_status', v_payment.gateway_status,
            'fee_status', v_fee.status
        );
    END IF;

    IF v_payment.status = 'rejected' THEN
        RAISE EXCEPTION 'Cannot settle gateway payment in terminal rejected status';
    END IF;

    IF v_fee.status = 'cancelled' THEN
        RAISE EXCEPTION 'Cannot settle gateway payment for a cancelled fee';
    END IF;

    v_expected_order_paise := COALESCE(v_payment.amount_paise, pg_catalog.round(COALESCE(NULLIF(v_payment.amount, 0), NULLIF(v_payment.amount_paid, 0), 0) * 100)::BIGINT);
    IF p_amount_paise IS DISTINCT FROM v_expected_order_paise THEN
        RAISE EXCEPTION 'Reconciled amount mismatch: stored order is % paise, reconciled is % paise', v_expected_order_paise, p_amount_paise;
    END IF;

    v_fee_total_paise := pg_catalog.round(v_fee.fee_total * 100)::BIGINT;
    v_total_after_paise := v_other_collected_paise + p_amount_paise;
    v_captured_rupees := pg_catalog.round((p_amount_paise::NUMERIC / 100), 2);
    v_final_notes := NULLIF(pg_catalog.btrim(COALESCE(p_notes, v_payment.notes, '')), '');

    IF v_total_after_paise > v_fee_total_paise THEN
        v_overpayment_detected := TRUE;
        v_excess_paise := v_total_after_paise - v_fee_total_paise;
        v_new_payment_status := 'overpaid';
        v_new_fee_status := 'paid';
        v_final_notes := COALESCE(v_final_notes || ' | ', '')
            || pg_catalog.format(
                '[LATE OR CONCURRENT OVERPAYMENT DETECTED: fee total ₹%s, prior collected ₹%s, reconciled ₹%s; excess ₹%s flagged for manual refund]',
                pg_catalog.round(v_fee_total_paise::NUMERIC / 100, 2),
                pg_catalog.round(v_other_collected_paise::NUMERIC / 100, 2),
                v_captured_rupees,
                pg_catalog.round(v_excess_paise::NUMERIC / 100, 2)
            );
    ELSIF v_total_after_paise < v_fee_total_paise THEN
        v_new_payment_status := 'partial';
        v_new_fee_status := 'partially_paid';
    ELSE
        v_new_payment_status := 'completed';
        v_new_fee_status := 'paid';
    END IF;

    -- BLK-1: Resolve non-colliding attempt_number safely BEFORE inserting into payment_gateway_attempts
    IF v_attempt_id IS NOT NULL THEN
        UPDATE public.payment_gateway_attempts
        SET external_order_id = v_healed_order_id,
            status = 'RECONCILED',
            utr = v_utr,
            updated_at = pg_catalog.now()
        WHERE provider = 'youpi'
          AND external_attempt_id = v_attempt_id
        RETURNING attempt_number INTO v_resolved_attempt_num;

        IF NOT FOUND THEN
            SELECT COALESCE(MAX(a.attempt_number), 0) + 1
            INTO v_resolved_attempt_num
            FROM public.payment_gateway_attempts a
            WHERE a.payment_id = v_payment.id;

            IF p_attempt_number IS NOT NULL AND p_attempt_number >= 1
               AND NOT EXISTS (
                   SELECT 1 FROM public.payment_gateway_attempts a
                   WHERE a.payment_id = v_payment.id
                     AND a.attempt_number = p_attempt_number
               ) THEN
                v_resolved_attempt_num := p_attempt_number;
            END IF;

            INSERT INTO public.payment_gateway_attempts (
                payment_id, fee_id, hostel_id, provider, external_order_id, external_attempt_id,
                attempt_number, amount_paise, currency, client_channel, status, utr
            ) VALUES (
                v_payment.id, v_target_fee_id, v_fee.hostel_id, 'youpi',
                v_healed_order_id, v_attempt_id, v_resolved_attempt_num,
                p_amount_paise, 'INR', COALESCE(v_payment.client_channel, 'WEB'),
                'RECONCILED', v_utr
            );
        END IF;
    END IF;

    UPDATE public.payments
    SET status = 'completed',
        payment_status = v_new_payment_status,
        payment_mode = 'gateway',
        payment_method = COALESCE(NULLIF(pg_catalog.btrim(COALESCE(payment_method, '')), ''), 'youpi'),
        amount = v_captured_rupees,
        amount_paid = v_captured_rupees,
        amount_paise = p_amount_paise,
        gateway_order_id = COALESCE(v_healed_order_id, gateway_order_id),
        gateway_payment_id = v_utr,
        gateway_utr = v_utr,
        gateway_attempt_id = COALESCE(v_attempt_id, gateway_attempt_id),
        gateway_attempt_number = COALESCE(v_resolved_attempt_num, gateway_attempt_number),
        gateway_status = 'RECONCILED',
        gateway_settlement_state = 'RECONCILED',
        gateway_reservation_held = false,
        gateway_is_uncertain = false,
        gateway_reconciled_at = COALESCE(p_settled_at, pg_catalog.now()),
        gateway_last_event_at = pg_catalog.now(),
        paid_date = COALESCE(paid_date, p_settled_at, pg_catalog.now()),
        notes = v_final_notes
    WHERE id = v_payment.id;

    UPDATE public.student_fees
    SET status = v_new_fee_status,
        paid_date = CASE WHEN v_new_fee_status = 'paid' THEN COALESCE(paid_date, CURRENT_DATE) ELSE paid_date END,
        payment_method = COALESCE(NULLIF(pg_catalog.btrim(COALESCE(v_payment.payment_method, '')), ''), 'youpi')
    WHERE id = v_target_fee_id;

    IF v_delivery_id IS NOT NULL OR v_event_id IS NOT NULL THEN
        INSERT INTO public.payment_gateway_events (
            provider, provider_event_id, delivery_id, event_version, external_merchant_id,
            external_attempt_id, gateway_order_id, gateway_payment_id, payment_id,
            event_type, raw_status, settlement_state, amount_paise, currency,
            processing_status, event_created_at
        ) VALUES (
            'youpi', COALESCE(v_event_id, v_delivery_id), v_delivery_id, p_event_version,
            COALESCE(p_external_merchant_id, v_payment.external_merchant_id), v_attempt_id,
            v_healed_order_id, v_utr, v_payment.id,
            'PAYMENT.RECONCILED', 'RECONCILED', 'RECONCILED', p_amount_paise, 'INR',
            'processed', p_settled_at
        ) ON CONFLICT DO NOTHING;
    END IF;

    INSERT INTO public.payment_gateway_audit_logs (
        payment_id, fee_id, hostel_id, provider, actor_type, action,
        previous_status, next_status, external_order_id, external_attempt_id,
        delivery_id, provider_event_id, details
    ) VALUES (
        v_payment.id, v_target_fee_id, v_fee.hostel_id, 'youpi', p_actor_type,
        'AUTHORITATIVE_RECONCILED_SETTLEMENT',
        v_payment.gateway_status, 'RECONCILED', v_healed_order_id, v_attempt_id,
        v_delivery_id, v_event_id,
        pg_catalog.jsonb_build_object(
            'utr', v_utr,
            'amount_paise', p_amount_paise,
            'overpayment_detected', v_overpayment_detected,
            'new_payment_status', v_new_payment_status,
            'new_fee_status', v_new_fee_status
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'already_processed', false,
        'overpayment_detected', v_overpayment_detected,
        'excess_paise', v_excess_paise,
        'amount_paise', p_amount_paise,
        'payment_id', v_payment.id,
        'fee_id', v_target_fee_id,
        'hostel_id', v_fee.hostel_id,
        'student_id', v_fee.student_id,
        'allocation_id', v_fee.allocation_id,
        'month_year', v_fee.month_year,
        'payment_status', v_new_payment_status,
        'fee_status', v_new_fee_status,
        'utr', v_utr
    );
END;
$$;

REVOKE ALL ON FUNCTION public.settle_youpi_gateway_payment(TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_youpi_gateway_payment(TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, TEXT, TEXT) TO service_role;

-- ============================================================================
-- 6. ATOMIC MULTI-HOSTEL MERCHANT & RECEIVING-ACCOUNT MAPPING RPC (HIGH-3)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.upsert_youpi_gateway_hostel_mapping(
    p_owner_id UUID,
    p_hostel_id UUID,
    p_external_merchant_id TEXT,
    p_external_receiving_account_id TEXT,
    p_api_key_encrypted TEXT DEFAULT NULL,
    p_webhook_secret_encrypted TEXT DEFAULT NULL,
    p_credential_key_id TEXT DEFAULT NULL,
    p_credential_environment TEXT DEFAULT NULL,
    p_payment_method_id UUID DEFAULT NULL,
    p_payee_vpa TEXT DEFAULT NULL,
    p_payee_name TEXT DEFAULT NULL,
    p_is_active BOOLEAN DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
    v_clean_merch_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_external_merchant_id, '')), '');
    v_clean_ra_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_external_receiving_account_id, '')), '');
    v_clean_env TEXT := pg_catalog.upper(NULLIF(pg_catalog.btrim(COALESCE(p_credential_environment, '')), ''));
    v_clean_vpa TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_payee_vpa, '')), '');
    v_clean_name TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_payee_name, '')), '');
    v_hostel RECORD;
    v_pm RECORD;
    v_merchant RECORD;
    v_merchant_id UUID;
    v_account_id UUID;
    v_next_account_active BOOLEAN := COALESCE(p_is_active, true);
BEGIN
    IF v_jwt_role IS DISTINCT FROM 'service_role'
       AND NOT (v_jwt_role IS NULL AND v_active_role IS NOT DISTINCT FROM 'service_role')
    THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute upsert_youpi_gateway_hostel_mapping';
    END IF;

    IF p_owner_id IS NULL OR p_hostel_id IS NULL OR v_clean_merch_id IS NULL OR v_clean_ra_id IS NULL THEN
        RAISE EXCEPTION 'owner_id, hostel_id, external_merchant_id, and external_receiving_account_id are required';
    END IF;

    SELECT id, owner_id, name
    INTO v_hostel
    FROM public.hostels
    WHERE id = p_hostel_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Hostel not found';
    END IF;

    IF v_hostel.owner_id IS DISTINCT FROM p_owner_id THEN
        RAISE EXCEPTION 'Forbidden: Only the hostel owner may configure YouPI merchant mapping';
    END IF;

    IF p_payment_method_id IS NOT NULL THEN
        SELECT id, hostel_id, owner_id, payment_type, upi_id
        INTO v_pm
        FROM public.payment_methods
        WHERE id = p_payment_method_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Referenced payment method not found';
        END IF;
        IF v_pm.hostel_id IS DISTINCT FROM p_hostel_id OR v_pm.owner_id IS DISTINCT FROM p_owner_id THEN
            RAISE EXCEPTION 'Payment method does not belong to this hostel and owner';
        END IF;
        IF pg_catalog.lower(COALESCE(v_pm.payment_type, '')) <> 'upi' THEN
            RAISE EXCEPTION 'YouPI gateway receiving account must link to a payment_type=upi method';
        END IF;
        v_clean_vpa := COALESCE(v_clean_vpa, NULLIF(pg_catalog.btrim(COALESCE(v_pm.upi_id, '')), ''));
    END IF;

    SELECT *
    INTO v_merchant
    FROM public.payment_gateway_merchants
    WHERE provider = 'youpi'
      AND external_merchant_id = v_clean_merch_id
    FOR UPDATE;

    IF FOUND THEN
        IF v_merchant.owner_id IS DISTINCT FROM p_owner_id THEN
            RAISE EXCEPTION 'Conflict: externalMerchantId is already registered to a different hostel owner';
        END IF;

        IF v_clean_env IS NOT NULL AND v_clean_env NOT IN ('LIVE', 'TEST', 'SANDBOX') THEN
            RAISE EXCEPTION 'Invalid credential_environment: %', v_clean_env;
        END IF;

        -- Shared merchant row MUST NEVER be deactivated when a single hostel mapping sets is_active = false
        UPDATE public.payment_gateway_merchants
        SET credential_environment = COALESCE(v_clean_env, credential_environment),
            api_key_encrypted = COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_api_key_encrypted, '')), ''), api_key_encrypted),
            credential_key_id = COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_credential_key_id, '')), ''), credential_key_id),
            webhook_secret_previous_encrypted = CASE
                WHEN NULLIF(pg_catalog.btrim(COALESCE(p_webhook_secret_encrypted, '')), '') IS NOT NULL
                    THEN webhook_secret_encrypted
                ELSE webhook_secret_previous_encrypted
            END,
            webhook_secret_encrypted = COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_webhook_secret_encrypted, '')), ''), webhook_secret_encrypted),
            is_active = CASE
                WHEN v_next_account_active THEN true
                ELSE is_active
            END,
            updated_at = pg_catalog.now()
        WHERE id = v_merchant.id
        RETURNING id INTO v_merchant_id;
    ELSE
        IF NULLIF(pg_catalog.btrim(COALESCE(p_api_key_encrypted, '')), '') IS NULL
           OR NULLIF(pg_catalog.btrim(COALESCE(p_webhook_secret_encrypted, '')), '') IS NULL THEN
            RAISE EXCEPTION 'Initial merchant setup requires both encrypted apiKey and webhookSecret';
        END IF;

        IF v_clean_env IS NULL OR v_clean_env NOT IN ('LIVE', 'TEST', 'SANDBOX') THEN
            v_clean_env := 'LIVE';
        END IF;

        INSERT INTO public.payment_gateway_merchants (
            owner_id, provider, external_merchant_id, api_key_encrypted,
            webhook_secret_encrypted, credential_key_id, credential_environment, is_active
        ) VALUES (
            p_owner_id, 'youpi', v_clean_merch_id, p_api_key_encrypted,
            p_webhook_secret_encrypted, p_credential_key_id, v_clean_env, true
        )
        RETURNING id INTO v_merchant_id;
    END IF;

    -- Deactivate other active receiving accounts for THIS hostel only when activating a new one (atomic inside tx)
    IF v_next_account_active THEN
        UPDATE public.payment_gateway_hostel_accounts
        SET is_active = false,
            updated_at = pg_catalog.now()
        WHERE hostel_id = p_hostel_id
          AND provider = 'youpi'
          AND is_active = true
          AND external_receiving_account_id <> v_clean_ra_id;
    END IF;

    INSERT INTO public.payment_gateway_hostel_accounts (
        hostel_id, owner_id, gateway_merchant_id, provider,
        external_merchant_id, external_receiving_account_id,
        payment_method_id, payee_vpa, payee_name, is_active
    ) VALUES (
        p_hostel_id, p_owner_id, v_merchant_id, 'youpi',
        v_clean_merch_id, v_clean_ra_id,
        p_payment_method_id, v_clean_vpa, COALESCE(v_clean_name, v_hostel.name), v_next_account_active
    )
    ON CONFLICT (provider, external_receiving_account_id, hostel_id)
    DO UPDATE SET
        gateway_merchant_id = EXCLUDED.gateway_merchant_id,
        external_merchant_id = EXCLUDED.external_merchant_id,
        payment_method_id = EXCLUDED.payment_method_id,
        payee_vpa = EXCLUDED.payee_vpa,
        payee_name = EXCLUDED.payee_name,
        is_active = EXCLUDED.is_active,
        updated_at = pg_catalog.now()
    RETURNING id INTO v_account_id;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'gateway_merchant_id', v_merchant_id,
        'hostel_account_id', v_account_id,
        'hostel_id', p_hostel_id,
        'is_active', v_next_account_active
    );
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_youpi_gateway_hostel_mapping(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_youpi_gateway_hostel_mapping(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, BOOLEAN) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
