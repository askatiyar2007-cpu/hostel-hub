-- ============================================================================
-- Migration: 20261214000000_payment_observers_and_matching.sql
-- StayKosh Real Gmail + Android SMS Payment Observers & Matching Ledger
--
-- Scope & Invariants (Strict Additive Safety):
--   1. Zero destructive DDL; preserves all existing rows in `student_fees`,
--      `payments`, `payment_gateway_merchants`, `payment_gateway_hostel_accounts`,
--      `payment_gateway_events`, and `payment_gateway_audit_logs`.
--   2. Electricity ledger (`student_electricity_charges`) is untouched.
--   3. Encrypted Gmail OAuth refresh tokens & Android device secrets require
--      `enc:v1:...` AES-256-GCM encrypted format at rest.
--   4. All tables enable RLS and grant privileges exclusively to `service_role`
--      so tokens, secrets, and raw observation metadata never reach browser/anon clients.
--   5. Observations remain PROVISIONAL ONLY and never mark `student_fees` paid.
--   6. Do NOT apply this file automatically in production without explicit authorization.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. OWNER OBSERVER CONNECTIONS & EXPLICIT CONSENT STATE
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.payment_observer_connections (
    id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    hostel_id UUID NOT NULL REFERENCES public.hostels(id) ON DELETE RESTRICT,
    owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    observer_type TEXT NOT NULL CHECK (observer_type IN ('GMAIL', 'ANDROID_SMS')),
    receiving_vpa TEXT,
    status TEXT NOT NULL DEFAULT 'DISCONNECTED'
        CHECK (status IN ('CONNECTED', 'PERMISSION_REQUIRED', 'DISCONNECTED', 'TOKEN_EXPIRED', 'REVOKED', 'ERROR')),
    consent_granted BOOLEAN NOT NULL DEFAULT false,
    consent_version TEXT,
    consent_text TEXT,
    consent_granted_at TIMESTAMPTZ,
    consent_revoked_at TIMESTAMPTZ,
    connected_email TEXT,
    oauth_scopes TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
    encrypted_refresh_token TEXT,
    token_expires_at TIMESTAMPTZ,
    last_synced_at TIMESTAMPTZ,
    last_observation_at TIMESTAMPTZ,
    last_error TEXT,
    detected_count INTEGER NOT NULL DEFAULT 0 CHECK (detected_count >= 0),
    matched_count INTEGER NOT NULL DEFAULT 0 CHECK (matched_count >= 0),
    unmatched_count INTEGER NOT NULL DEFAULT 0 CHECK (unmatched_count >= 0),
    duplicate_count INTEGER NOT NULL DEFAULT 0 CHECK (duplicate_count >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_payment_observer_conn_hostel_type UNIQUE (hostel_id, observer_type),
    CONSTRAINT chk_observer_refresh_token_enc CHECK (
        encrypted_refresh_token IS NULL
        OR encrypted_refresh_token ~ '^enc:v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$'
    )
);

CREATE INDEX IF NOT EXISTS idx_payment_observer_conn_owner_hostel
    ON public.payment_observer_connections (owner_id, hostel_id, observer_type);

ALTER TABLE public.payment_observer_connections ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.payment_observer_connections FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.payment_observer_connections TO service_role;

-- ============================================================================
-- 2. GMAIL OAUTH CSRF NONCES (SINGLE-USE)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.payment_observer_oauth_states (
    id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    state_hash TEXT NOT NULL UNIQUE,
    hostel_id UUID NOT NULL REFERENCES public.hostels(id) ON DELETE CASCADE,
    owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    return_url TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_payment_observer_oauth_states_expires
    ON public.payment_observer_oauth_states (expires_at)
    WHERE consumed_at IS NULL;

ALTER TABLE public.payment_observer_oauth_states ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.payment_observer_oauth_states FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.payment_observer_oauth_states TO service_role;

-- ============================================================================
-- 3. REGISTERED ANDROID OBSERVER DEVICES (OWNED & BOUND PER HOSTEL)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.payment_observer_devices (
    id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    hostel_id UUID NOT NULL REFERENCES public.hostels(id) ON DELETE RESTRICT,
    owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    device_key TEXT NOT NULL,
    device_name TEXT NOT NULL,
    device_model TEXT,
    app_version TEXT,
    capture_mode TEXT NOT NULL DEFAULT 'SIDELOAD_SMS'
        CHECK (capture_mode IN ('SIDELOAD_SMS', 'NOTIFICATION_LISTENER')),
    app_flavor TEXT NOT NULL DEFAULT 'sideload-sms'
        CHECK (app_flavor IN ('sideload-sms', 'play-safe')),
    permission_status TEXT NOT NULL DEFAULT 'PERMISSION_REQUIRED'
        CHECK (permission_status IN ('CONNECTED', 'PERMISSION_REQUIRED', 'DISCONNECTED', 'REVOKED', 'ERROR')),
    device_secret_encrypted TEXT,
    consent_granted BOOLEAN NOT NULL DEFAULT false,
    consent_granted_at TIMESTAMPTZ,
    is_active BOOLEAN NOT NULL DEFAULT true,
    revoked_at TIMESTAMPTZ,
    revoked_reason TEXT,
    last_heartbeat_at TIMESTAMPTZ,
    last_scan_at TIMESTAMPTZ,
    last_observation_at TIMESTAMPTZ,
    last_error TEXT,
    detected_count INTEGER NOT NULL DEFAULT 0 CHECK (detected_count >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_payment_observer_device_key UNIQUE (hostel_id, device_key),
    CONSTRAINT chk_observer_device_secret_enc CHECK (
        device_secret_encrypted IS NULL
        OR device_secret_encrypted ~ '^enc:v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$'
    )
);

CREATE INDEX IF NOT EXISTS idx_payment_observer_devices_owner_hostel
    ON public.payment_observer_devices (owner_id, hostel_id, is_active);

ALTER TABLE public.payment_observer_devices ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.payment_observer_devices FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.payment_observer_devices TO service_role;

-- ============================================================================
-- 4. DEDUPLICATED TRANSACTION OBSERVATIONS (MINIMAL METADATA, PROVISIONAL ONLY)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.payment_transaction_observations (
    id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    hostel_id UUID NOT NULL REFERENCES public.hostels(id) ON DELETE RESTRICT,
    owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    device_id UUID REFERENCES public.payment_observer_devices(id) ON DELETE SET NULL,
    source TEXT NOT NULL
        CHECK (source IN ('ANDROID_SMS', 'ANDROID_NOTIFICATION', 'GMAIL', 'BANK_STATEMENT', 'YOUPI_PG')),
    external_event_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
    currency TEXT NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    direction TEXT NOT NULL DEFAULT 'CREDIT' CHECK (direction IN ('CREDIT', 'DEBIT')),
    utr_normalized TEXT,
    upi_tr_ref TEXT,
    sender_or_bank TEXT,
    receiving_vpa TEXT,
    observed_at TIMESTAMPTZ NOT NULL,
    matched_payment_id UUID REFERENCES public.payments(id) ON DELETE SET NULL,
    matched_fee_id UUID REFERENCES public.student_fees(id) ON DELETE SET NULL,
    payment_reference TEXT,
    gateway_order_id TEXT,
    verification_status TEXT NOT NULL DEFAULT 'NOTIFICATION_DETECTED'
        CHECK (verification_status IN (
            'NOTIFICATION_DETECTED',
            'POSSIBLE_PAYMENT_MATCH',
            'AWAITING_AUTHORITATIVE_VERIFICATION',
            'BANK_STATEMENT_MATCHED',
            'PAYMENT_RECONCILED',
            'REJECTED_DUPLICATE_MISMATCH'
        )),
    match_reason TEXT,
    is_duplicate BOOLEAN NOT NULL DEFAULT false,
    provisional_only BOOLEAN NOT NULL DEFAULT true,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_payment_obs_hostel_source_ext UNIQUE (hostel_id, source, external_event_id),
    CONSTRAINT uq_payment_obs_hostel_fingerprint UNIQUE (hostel_id, fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_payment_obs_hostel_observed
    ON public.payment_transaction_observations (hostel_id, observed_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_obs_utr
    ON public.payment_transaction_observations (hostel_id, utr_normalized)
    WHERE utr_normalized IS NOT NULL;

ALTER TABLE public.payment_transaction_observations ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.payment_transaction_observations FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.payment_transaction_observations TO service_role;

-- ============================================================================
-- 5. OBSERVER CONSENT & LIFECYCLE AUDIT LOGS
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.payment_observer_consent_logs (
    id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    hostel_id UUID NOT NULL REFERENCES public.hostels(id) ON DELETE RESTRICT,
    owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    observer_type TEXT NOT NULL CHECK (observer_type IN ('GMAIL', 'ANDROID_SMS')),
    action TEXT NOT NULL,
    consent_version TEXT,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_payment_observer_consent_logs_hostel
    ON public.payment_observer_consent_logs (hostel_id, created_at DESC);

ALTER TABLE public.payment_observer_consent_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.payment_observer_consent_logs FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.payment_observer_consent_logs TO service_role;

-- ============================================================================
-- 6. SERVER-SIDE OWNERSHIP INTEGRITY TRIGGERS (PREVENT CROSS-HOSTEL LEAKS)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.trg_validate_observer_hostel_ownership()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_hostel_owner UUID;
BEGIN
    SELECT h.owner_id
    INTO v_hostel_owner
    FROM public.hostels h
    WHERE h.id = NEW.hostel_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Hostel % does not exist', NEW.hostel_id;
    END IF;

    IF v_hostel_owner IS DISTINCT FROM NEW.owner_id THEN
        RAISE EXCEPTION 'Forbidden: owner % does not own hostel %', NEW.owner_id, NEW.hostel_id;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_obs_conn_ownership ON public.payment_observer_connections;
CREATE TRIGGER trg_validate_obs_conn_ownership
    BEFORE INSERT OR UPDATE OF hostel_id, owner_id
    ON public.payment_observer_connections
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_validate_observer_hostel_ownership();

DROP TRIGGER IF EXISTS trg_validate_obs_dev_ownership ON public.payment_observer_devices;
CREATE TRIGGER trg_validate_obs_dev_ownership
    BEFORE INSERT OR UPDATE OF hostel_id, owner_id
    ON public.payment_observer_devices
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_validate_observer_hostel_ownership();

DROP TRIGGER IF EXISTS trg_validate_obs_tx_ownership ON public.payment_transaction_observations;
CREATE TRIGGER trg_validate_obs_tx_ownership
    BEFORE INSERT OR UPDATE OF hostel_id, owner_id
    ON public.payment_transaction_observations
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_validate_observer_hostel_ownership();

NOTIFY pgrst, 'reload schema';

COMMIT;
