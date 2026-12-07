-- ============================================================================
-- StayKosh Stage 3.1 Clean Forward Rollback Procedure
-- Reverses ONLY: supabase/migrations/20261206000000_youpi_pg_stage3_1_backend_foundation.sql
--
-- Safety Guarantees:
--   1. Aborts cleanly if any live payment row uses YouPI Stage 3.1 statuses or
--      `gateway_provider = 'youpi'`, preventing accidental financial ledger loss.
--   2. Preserves ALL pre-existing rows in `public.payments`, `public.student_fees`,
--      `public.payment_methods`, `public.hostels`, and `public.payment_gateway_events`.
--   3. Preserves `20261206000001_legacy_rpc_postgrest_role_compatibility.sql` functions
--      (none of which depend on Stage 3.1-only columns or tables).
--   4. Restores exact pre-Stage-3.1 CHECK constraints and `payments` privilege closure.
-- ============================================================================

BEGIN;

-- 1. Safety Check: Refuse destructive drop if live YouPI payments or Stage 3.1 statuses exist
DO $$
DECLARE
    v_blocking_payments BIGINT := 0;
BEGIN
    IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'payments'
          AND column_name = 'gateway_provider'
    ) THEN
        EXECUTE $q$
            SELECT count(*)::bigint
            FROM public.payments
            WHERE gateway_provider = 'youpi'
               OR status IN ('expired', 'cancelled', 'refund_pending', 'refunded')
               OR payment_status IN ('expired', 'cancelled', 'refund_pending', 'refunded')
        $q$
        INTO v_blocking_payments;
    ELSE
        SELECT count(*)::bigint
        INTO v_blocking_payments
        FROM public.payments
        WHERE status IN ('expired', 'cancelled', 'refund_pending', 'refunded')
           OR payment_status IN ('expired', 'cancelled', 'refund_pending', 'refunded');
    END IF;

    IF v_blocking_payments > 0 THEN
        RAISE EXCEPTION 'ROLLBACK ABORTED: % existing YouPI/Stage-3.1 payment row(s) would be orphaned or violate restored CHECK constraints. Archive/reconcile them before rolling back Stage 3.1.', v_blocking_payments;
    END IF;
END $$;

-- 2. Revoke and drop Stage 3.1 YouPI RPCs and trigger function
DROP FUNCTION IF EXISTS public.upsert_youpi_gateway_hostel_mapping(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, BOOLEAN);
DROP FUNCTION IF EXISTS public.settle_youpi_gateway_payment(TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.apply_youpi_gateway_progress_state(TEXT, TEXT, TEXT, BOOLEAN, TEXT, INTEGER, TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT);
DROP FUNCTION IF EXISTS public.attach_youpi_gateway_order_and_attempt(UUID, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT);
DROP FUNCTION IF EXISTS public.init_youpi_gateway_payment_order(UUID, TEXT, TEXT, BIGINT, TEXT, UUID, TEXT);

DROP TRIGGER IF EXISTS trg_validate_gateway_hostel_account ON public.payment_gateway_hostel_accounts;
DROP FUNCTION IF EXISTS public.trg_validate_gateway_hostel_account_ownership();

-- 3. Drop Stage 3.1 additive tables in dependency order (preserves pre-existing tables)
DROP TABLE IF EXISTS public.payment_gateway_audit_logs;
DROP TABLE IF EXISTS public.payment_gateway_attempts;

-- 4. Drop Stage 3.1 indexes and additive columns on payments & payment_gateway_events
DROP INDEX IF EXISTS public.idx_payments_hostel_gateway_status;
DROP INDEX IF EXISTS public.uq_payments_gateway_idempotency_key;
DROP INDEX IF EXISTS public.uq_payment_gateway_events_provider_delivery;

ALTER TABLE public.payments
    DROP CONSTRAINT IF EXISTS payments_client_channel_check,
    DROP CONSTRAINT IF EXISTS payments_amount_paise_check,
    DROP CONSTRAINT IF EXISTS payments_gateway_settlement_state_check,
    DROP CONSTRAINT IF EXISTS payments_gateway_status_check;

ALTER TABLE public.payments
    DROP COLUMN IF EXISTS gateway_last_error,
    DROP COLUMN IF EXISTS gateway_last_event_at,
    DROP COLUMN IF EXISTS gateway_reconciled_at,
    DROP COLUMN IF EXISTS gateway_observed_at,
    DROP COLUMN IF EXISTS gateway_expires_at,
    DROP COLUMN IF EXISTS idempotency_key,
    DROP COLUMN IF EXISTS client_channel,
    DROP COLUMN IF EXISTS amount_paise,
    DROP COLUMN IF EXISTS gateway_is_uncertain,
    DROP COLUMN IF EXISTS gateway_reservation_held,
    DROP COLUMN IF EXISTS gateway_settlement_state,
    DROP COLUMN IF EXISTS gateway_status,
    DROP COLUMN IF EXISTS gateway_utr,
    DROP COLUMN IF EXISTS gateway_upi_tr_ref,
    DROP COLUMN IF EXISTS gateway_attempt_number,
    DROP COLUMN IF EXISTS gateway_attempt_id,
    DROP COLUMN IF EXISTS gateway_hostel_account_id,
    DROP COLUMN IF EXISTS gateway_merchant_mapping_id,
    DROP COLUMN IF EXISTS external_receiving_account_id,
    DROP COLUMN IF EXISTS external_merchant_id,
    DROP COLUMN IF EXISTS gateway_provider;

-- Restore exact pre-Stage-3.1 CHECK constraints on payments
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

ALTER TABLE public.payment_gateway_events
    DROP COLUMN IF EXISTS event_created_at,
    DROP COLUMN IF EXISTS failure_reason,
    DROP COLUMN IF EXISTS settlement_state,
    DROP COLUMN IF EXISTS raw_status,
    DROP COLUMN IF EXISTS currency,
    DROP COLUMN IF EXISTS amount_paise,
    DROP COLUMN IF EXISTS external_attempt_id,
    DROP COLUMN IF EXISTS external_merchant_id,
    DROP COLUMN IF EXISTS event_version,
    DROP COLUMN IF EXISTS delivery_id;

-- 5. Drop remaining Stage 3.1 credential & hostel mapping tables
DROP TABLE IF EXISTS public.payment_gateway_hostel_accounts;
DROP TABLE IF EXISTS public.payment_gateway_merchants;

-- 6. Preserve strict privilege closure on remaining payments columns
DO $$
DECLARE
    v_col TEXT;
BEGIN
    REVOKE ALL PRIVILEGES ON TABLE public.payments FROM PUBLIC, anon, authenticated;
    GRANT SELECT ON TABLE public.payments TO authenticated;
    GRANT ALL PRIVILEGES ON TABLE public.payments TO service_role;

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

NOTIFY pgrst, 'reload schema';

COMMIT;
