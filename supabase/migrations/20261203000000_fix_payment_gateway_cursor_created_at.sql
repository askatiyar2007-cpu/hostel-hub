-- Fix explicit cursor SELECT lists in payment RPCs to include created_at
BEGIN;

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


REVOKE ALL ON FUNCTION public.record_student_payment(UUID, NUMERIC, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_student_payment(UUID, NUMERIC, TEXT, TEXT, TEXT, TEXT) TO authenticated, service_role;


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


NOTIFY pgrst, 'reload schema';

COMMIT;
