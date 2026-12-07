-- ============================================================================
-- Migration: 20261206000001_legacy_rpc_postgrest_role_compatibility.sql
-- Purpose:
--   Fix legacy/compatibility SECURITY DEFINER RPCs and role helpers so they
--   recognize BOTH PostgREST v12+ `request.jwt.claims` JSON GUC and Supabase
--   `sb_secret_` API keys (`SET LOCAL ROLE service_role` with empty JWT claims),
--   while continuing to block spoofed `anon`/`authenticated` claims.
--
-- Scope:
--   Preserves ALL existing signatures, defaults, return types, lock orderings
--   (`student_fees` -> `payments`), RLS semantics, and caller compatibility
--   across Next.js web, Expo mobile (`mark_fee_paid_manual`, `verify_student_payment`,
--   `record_student_payment`, `mark_deposit_paid`), and legacy gateway handlers.
--   Zero dependencies on Stage 3.1-only columns so Stage 3.1 rollback remains clean.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. Core RLS Role Helpers (`20261201`)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role public.app_role)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.user_roles ur
        WHERE ur.user_id = _user_id
          AND ur.role = _role
          AND _user_id IS NOT NULL
          AND (
              _user_id = (SELECT auth.uid())
              OR COALESCE(
                  NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
                  CASE
                      WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                          THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
                      ELSE NULL
                  END
              ) = 'service_role'
              OR (
                  COALESCE(
                      NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
                      CASE
                          WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                              THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
                          ELSE NULL
                      END
                  ) IS NULL
                  AND (
                      NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '') = 'service_role'
                      OR (
                          session_user IN ('postgres', 'supabase_admin')
                          AND COALESCE(NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), ''), '') NOT IN ('anon', 'authenticated', 'authenticator')
                      )
                  )
              )
          )
    );
$$;

REVOKE ALL ON FUNCTION public.has_role(uuid, public.app_role) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.is_parent_of(_parent_id uuid, _student_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.parent_links pl
        WHERE pl.parent_id = _parent_id
          AND pl.student_id = _student_id
          AND _parent_id IS NOT NULL
          AND _student_id IS NOT NULL
          AND (
              _parent_id = (SELECT auth.uid())
              OR COALESCE(
                  NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
                  CASE
                      WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                          THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
                      ELSE NULL
                  END
              ) = 'service_role'
              OR (
                  COALESCE(
                      NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
                      CASE
                          WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                              THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
                          ELSE NULL
                      END
                  ) IS NULL
                  AND (
                      NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '') = 'service_role'
                      OR (
                          session_user IN ('postgres', 'supabase_admin')
                          AND COALESCE(NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), ''), '') NOT IN ('anon', 'authenticated', 'authenticator')
                      )
                  )
              )
          )
    );
$$;

REVOKE ALL ON FUNCTION public.is_parent_of(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_parent_of(uuid, uuid) TO authenticated, service_role;

-- ============================================================================
-- 2. Hostel / Room / Invitation Helpers (`20261201`)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_room_actual_occupancy(p_room_id uuid)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_capacity INT;
    v_hostel_status public.hostel_status;
    v_hostel_owner UUID;
    v_has_entire_room BOOLEAN;
    v_active_allocs_count INT;
    v_caller_id UUID := (SELECT auth.uid());
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
    v_is_service_role BOOLEAN := (
        v_jwt_role = 'service_role'
        OR (v_jwt_role IS NULL AND v_active_role = 'service_role')
    );
BEGIN
    IF p_room_id IS NULL THEN
        RETURN 0;
    END IF;

    SELECT r.capacity, h.status, h.owner_id
    INTO v_capacity, v_hostel_status, v_hostel_owner
    FROM public.rooms r
    JOIN public.hostels h ON h.id = r.hostel_id
    WHERE r.id = p_room_id;

    IF NOT FOUND THEN
        RETURN 0;
    END IF;

    IF v_hostel_status NOT IN ('approved'::public.hostel_status, 'pending'::public.hostel_status)
       AND NOT v_is_service_role
       AND (v_caller_id IS NULL OR (v_caller_id IS DISTINCT FROM v_hostel_owner AND NOT public.has_role(v_caller_id, 'super_admin'::public.app_role))) THEN
        RETURN 0;
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM public.room_allocations ra
        WHERE ra.room_id = p_room_id
          AND ra.active = true
          AND ra.booking_type = 'entire_room'::public.booking_type
    )
    INTO v_has_entire_room;

    IF v_has_entire_room THEN
        RETURN v_capacity;
    END IF;

    SELECT COUNT(*)
    INTO v_active_allocs_count
    FROM public.room_allocations ra
    WHERE ra.room_id = p_room_id
      AND ra.active = true;

    RETURN COALESCE(v_active_allocs_count, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.get_room_actual_occupancy(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_room_actual_occupancy(uuid) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.assign_student_to_room(
    p_student_id uuid,
    p_room_id uuid,
    p_hostel_id uuid,
    p_start_date date,
    p_student_name text DEFAULT NULL::text,
    p_student_email text DEFAULT NULL::text,
    p_student_phone text DEFAULT NULL::text
)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_auth_id UUID := (SELECT auth.uid());
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
    v_is_service_role BOOLEAN := (
        v_jwt_role = 'service_role'
        OR (v_jwt_role IS NULL AND v_active_role = 'service_role')
    );
    v_room RECORD;
    v_hostel_owner UUID;
    v_active_count INTEGER;
    v_existing_allocation UUID;
    v_new_alloc_id UUID;
    v_fees_count INTEGER;
BEGIN
    IF v_caller_auth_id IS NULL AND NOT v_is_service_role THEN
        RETURN json_build_object('success', false, 'error', 'Authentication required');
    END IF;

    SELECT h.owner_id
    INTO v_hostel_owner
    FROM public.hostels h
    WHERE h.id = p_hostel_id;

    IF v_hostel_owner IS NULL THEN
        RETURN json_build_object('success', false, 'error', 'Hostel not found');
    END IF;

    IF NOT v_is_service_role
       AND NOT public.has_role(v_caller_auth_id, 'super_admin'::public.app_role)
       AND (v_hostel_owner IS DISTINCT FROM v_caller_auth_id) THEN
        RETURN json_build_object('success', false, 'error', 'You are not authorized to assign students in this hostel');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM public.students s WHERE s.id = p_student_id) THEN
        RETURN json_build_object('success', false, 'error', 'Student not found');
    END IF;

    SELECT r.id, r.hostel_id, r.capacity, r.rent
    INTO v_room
    FROM public.rooms r
    WHERE r.id = p_room_id
    FOR UPDATE;

    IF v_room.id IS NULL THEN
        RETURN json_build_object('success', false, 'error', 'Room not found');
    END IF;

    IF v_room.hostel_id IS DISTINCT FROM p_hostel_id THEN
        RETURN json_build_object('success', false, 'error', 'Room does not belong to the selected hostel');
    END IF;

    v_active_count := public.get_room_actual_occupancy(p_room_id);

    IF v_active_count >= v_room.capacity THEN
        RETURN json_build_object(
            'success', false,
            'error', 'Room is full',
            'capacity', v_room.capacity,
            'occupied', v_active_count,
            'available_beds', 0
        );
    END IF;

    SELECT ra.id
    INTO v_existing_allocation
    FROM public.room_allocations ra
    WHERE ra.student_id = p_student_id
      AND (ra.active = true OR ra.status = 'active')
    LIMIT 1
    FOR UPDATE;

    IF v_existing_allocation IS NOT NULL THEN
        RETURN json_build_object(
            'success', false,
            'error', 'Student already has an active room allocation',
            'allocation_id', v_existing_allocation::text
        );
    END IF;

    INSERT INTO public.room_allocations (
        student_id, room_id, hostel_id, start_date, active, status,
        booking_type, created_at, student_name, student_email, student_phone
    )
    VALUES (
        p_student_id, p_room_id, p_hostel_id, COALESCE(p_start_date, CURRENT_DATE), true, 'active',
        'shared_bed'::public.booking_type, pg_catalog.now(), p_student_name, p_student_email, p_student_phone
    )
    RETURNING id INTO v_new_alloc_id;

    PERFORM public.create_student_fees(v_new_alloc_id);
    PERFORM public.sync_room_occupancy(p_room_id);

    SELECT COUNT(*)
    INTO v_fees_count
    FROM public.student_fees sf
    WHERE sf.allocation_id = v_new_alloc_id;

    v_active_count := public.get_room_actual_occupancy(p_room_id);

    RETURN json_build_object(
        'success', true,
        'allocation_id', v_new_alloc_id::text,
        'message', 'Student assigned successfully',
        'fees_count', v_fees_count,
        'occupied_beds', v_active_count,
        'capacity', v_room.capacity,
        'available_beds', GREATEST(v_room.capacity - v_active_count, 0)
    );
EXCEPTION WHEN OTHERS THEN
    RETURN json_build_object('success', false, 'error', SQLERRM);
END;
$$;

REVOKE ALL ON FUNCTION public.assign_student_to_room(uuid, uuid, uuid, date, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assign_student_to_room(uuid, uuid, uuid, date, text, text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.complete_invitation_signup(
    p_student_id uuid,
    p_profile_user_id uuid,
    p_phone_number text,
    p_invitation_id uuid
)
RETURNS void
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
    v_is_service_role BOOLEAN := (
        v_jwt_role = 'service_role'
        OR (
            v_jwt_role IS NULL
            AND (
                v_active_role = 'service_role'
                OR (
                    session_user IN ('postgres', 'supabase_admin')
                    AND COALESCE(v_active_role, '') NOT IN ('anon', 'authenticated', 'authenticator')
                )
            )
        )
    );
    v_profile_id UUID;
    v_student RECORD;
    v_inv RECORD;
    v_auth_email TEXT;
BEGIN
    IF NOT v_is_service_role THEN
        RAISE EXCEPTION 'Forbidden: Only server service_role can execute complete_invitation_signup';
    END IF;

    IF p_student_id IS NULL OR p_profile_user_id IS NULL OR p_invitation_id IS NULL THEN
        RAISE EXCEPTION 'student_id, profile_user_id, and invitation_id are required';
    END IF;

    SELECT id, student_id, email, expires_at, used_at
    INTO v_inv
    FROM public.student_invitations
    WHERE id = p_invitation_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invitation not found';
    END IF;

    IF v_inv.student_id IS DISTINCT FROM p_student_id THEN
        RAISE EXCEPTION 'Forbidden: Invitation does not belong to target student';
    END IF;

    IF v_inv.used_at IS NOT NULL THEN
        RAISE EXCEPTION 'Invitation has already been used';
    END IF;

    IF v_inv.expires_at IS NULL OR v_inv.expires_at <= pg_catalog.now() THEN
        RAISE EXCEPTION 'Invitation has expired';
    END IF;

    SELECT pg_catalog.lower(pg_catalog.btrim(email))
    INTO v_auth_email
    FROM auth.users
    WHERE id = p_profile_user_id;

    IF v_auth_email IS NULL THEN
        RAISE EXCEPTION 'Target auth user not found';
    END IF;

    IF v_inv.email IS NOT NULL AND pg_catalog.btrim(v_inv.email) <> ''
       AND v_auth_email IS DISTINCT FROM pg_catalog.lower(pg_catalog.btrim(v_inv.email)) THEN
        RAISE EXCEPTION 'Forbidden: Auth email does not match invitation email';
    END IF;

    SELECT id, profile_id, student_name, student_email
    INTO v_student
    FROM public.students
    WHERE id = p_student_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Student record not found';
    END IF;

    SELECT id INTO v_profile_id
    FROM public.profiles
    WHERE user_id = p_profile_user_id;

    IF v_student.profile_id IS NOT NULL AND (v_profile_id IS NULL OR v_student.profile_id IS DISTINCT FROM v_profile_id) THEN
        RAISE EXCEPTION 'Student record is already linked to another account';
    END IF;

    IF v_profile_id IS NULL THEN
        INSERT INTO public.profiles (user_id, full_name, email, role)
        VALUES (
            p_profile_user_id,
            v_student.student_name,
            COALESCE(NULLIF(pg_catalog.lower(pg_catalog.btrim(v_student.student_email)), ''), v_auth_email),
            'student'
        )
        RETURNING id INTO v_profile_id;
    END IF;

    IF p_phone_number IS NOT NULL AND pg_catalog.btrim(p_phone_number) <> '' THEN
        UPDATE public.profiles
        SET phone_number = COALESCE(NULLIF(pg_catalog.btrim(phone_number), ''), pg_catalog.btrim(p_phone_number))
        WHERE id = v_profile_id;
    END IF;

    UPDATE public.profiles
    SET password_set = TRUE
    WHERE id = v_profile_id;

    INSERT INTO public.user_roles (user_id, role)
    VALUES (p_profile_user_id, 'student'::public.app_role)
    ON CONFLICT (user_id, role) DO NOTHING;

    UPDATE public.students
    SET profile_id = v_profile_id,
        status = 'active'
    WHERE id = p_student_id;

    UPDATE public.student_invitations
    SET used_at = pg_catalog.now()
    WHERE id = p_invitation_id
      AND used_at IS NULL;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invitation has already been used';
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_invitation_signup(uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_invitation_signup(uuid, uuid, text, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.create_manual_assignment_with_invite(
    p_hostel_id uuid,
    p_room_id uuid,
    p_student_name text,
    p_student_email text,
    p_student_phone text,
    p_parent_name text,
    p_parent_phone text,
    p_parent_email text,
    p_address text,
    p_emergency_name text,
    p_emergency_phone text,
    p_start_date date,
    p_token_hash text,
    p_expires_at timestamp with time zone,
    p_owner_id uuid,
    p_booking_type public.booking_type DEFAULT 'shared_bed'::public.booking_type
)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_auth_id UUID := (SELECT auth.uid());
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
    v_is_service_role BOOLEAN := (
        v_jwt_role = 'service_role'
        OR (v_jwt_role IS NULL AND v_active_role = 'service_role')
    );
    v_student_id UUID;
    v_existing_student_id UUID;
    v_existing_profile_id UUID;
    v_allocation_id UUID;
    v_request_id UUID;
    v_invitation_id UUID;
    v_room_capacity INT;
    v_actual_occupancy INT;
    v_has_active_alloc BOOLEAN;
    v_normalized_type TEXT;
    v_final_booking_type public.booking_type;
    v_clean_email TEXT := pg_catalog.lower(pg_catalog.btrim(p_student_email));
BEGIN
    IF v_caller_auth_id IS NULL AND NOT v_is_service_role THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF NOT v_is_service_role THEN
        IF p_owner_id IS NULL OR (p_owner_id IS DISTINCT FROM v_caller_auth_id AND NOT public.has_role(v_caller_auth_id, 'super_admin'::public.app_role)) THEN
            RAISE EXCEPTION 'Forbidden: owner mismatch';
        END IF;
    END IF;

    IF p_owner_id IS NULL OR NOT EXISTS (
        SELECT 1
        FROM public.hostels h
        WHERE h.id = p_hostel_id
          AND h.owner_id = p_owner_id
    ) THEN
        RAISE EXCEPTION 'You do not own this hostel';
    END IF;

    SELECT r.capacity
    INTO v_room_capacity
    FROM public.rooms r
    WHERE r.id = p_room_id
      AND r.hostel_id = p_hostel_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Room does not belong to this hostel';
    END IF;

    v_actual_occupancy := public.get_room_actual_occupancy(p_room_id);

    v_normalized_type := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_booking_type::TEXT, 'shared_bed')));

    IF v_normalized_type IN ('shared_bed', 'shared', 'shared bed', 'sharebed') THEN
        IF (v_room_capacity - v_actual_occupancy) < 1 THEN
            RAISE EXCEPTION 'Room is full';
        END IF;
        v_final_booking_type := 'shared_bed'::public.booking_type;
    ELSIF v_normalized_type IN ('entire_room', 'entire', 'entire room', 'entireroom', 'full room') THEN
        IF v_actual_occupancy > 0 THEN
            RAISE EXCEPTION 'Entire room is not available (already occupied)';
        END IF;
        v_final_booking_type := 'entire_room'::public.booking_type;
    ELSE
        RAISE EXCEPTION 'Invalid booking type: %', p_booking_type;
    END IF;

    SELECT p.id
    INTO v_existing_profile_id
    FROM public.profiles p
    WHERE pg_catalog.lower(p.email) = v_clean_email;

    IF v_existing_profile_id IS NOT NULL THEN
        SELECT s.id
        INTO v_existing_student_id
        FROM public.students s
        WHERE s.profile_id = v_existing_profile_id;
    ELSE
        SELECT s.id
        INTO v_existing_student_id
        FROM public.students s
        WHERE pg_catalog.lower(s.student_email) = v_clean_email
          AND s.profile_id IS NULL;
    END IF;

    IF v_existing_student_id IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1
            FROM public.room_allocations ra
            WHERE ra.student_id = v_existing_student_id
              AND ra.active = true
        )
        INTO v_has_active_alloc;

        IF v_has_active_alloc THEN
            RAISE EXCEPTION 'Student with this email already has an active room allocation';
        END IF;

        v_student_id := v_existing_student_id;
    ELSE
        INSERT INTO public.students (
            id, profile_id, status, student_name, student_email, admission_date
        )
        VALUES (
            pg_catalog.gen_random_uuid(), NULL, 'pending', p_student_name, v_clean_email, p_start_date
        )
        RETURNING id INTO v_student_id;
    END IF;

    INSERT INTO public.room_requests (
        student_id, hostel_id, room_id, parent_name, parent_phone, parent_email,
        address, emergency_contact, status, booking_type, student_name, student_email, student_phone, created_at
    )
    VALUES (
        v_student_id, p_hostel_id, p_room_id, p_parent_name, p_parent_phone, p_parent_email,
        p_address, COALESCE(p_emergency_name, '') || ' - ' || COALESCE(p_emergency_phone, ''),
        'approved', v_final_booking_type, p_student_name, v_clean_email, p_student_phone, pg_catalog.now()
    )
    RETURNING id INTO v_request_id;

    INSERT INTO public.room_allocations (
        student_id, room_id, hostel_id, start_date, active, status, booking_type,
        created_at, student_name, student_email, student_phone
    )
    VALUES (
        v_student_id, p_room_id, p_hostel_id, p_start_date, true, 'active', v_final_booking_type,
        pg_catalog.now(), p_student_name, v_clean_email, p_student_phone
    )
    RETURNING id INTO v_allocation_id;

    PERFORM public.sync_room_occupancy(p_room_id);
    PERFORM public.create_student_fees(v_allocation_id);

    INSERT INTO public.student_invitations (
        student_id, email, token_hash, expires_at
    )
    VALUES (
        v_student_id, v_clean_email, p_token_hash, p_expires_at
    )
    RETURNING id INTO v_invitation_id;

    RETURN json_build_object(
        'success', true,
        'student_id', v_student_id,
        'allocation_id', v_allocation_id,
        'request_id', v_request_id,
        'invitation_id', v_invitation_id,
        'booking_type', v_final_booking_type::TEXT
    );
END;
$$;

REVOKE ALL ON FUNCTION public.create_manual_assignment_with_invite(uuid, uuid, text, text, text, text, text, text, text, text, text, date, text, timestamp with time zone, uuid, public.booking_type) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_manual_assignment_with_invite(uuid, uuid, text, text, text, text, text, text, text, text, text, date, text, timestamp with time zone, uuid, public.booking_type) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.bulk_create_rooms(p_hostel_id uuid, p_rooms jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_auth_id UUID := (SELECT auth.uid());
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
    v_is_service_role BOOLEAN := (
        v_jwt_role = 'service_role'
        OR (v_jwt_role IS NULL AND v_active_role = 'service_role')
    );
    v_hostel RECORD;
    v_room_data JSONB;
    v_new_room_id UUID;
    v_capacity INTEGER;
    v_bed_number INTEGER;
    v_floor INTEGER;
    v_room_type TEXT;
    v_room_number TEXT;
    v_rent NUMERIC;
    v_security_deposit NUMERIC;
    v_facilities_array TEXT[];
    v_created_rooms JSONB := '[]'::jsonb;
    v_allow_duplicate BOOLEAN;
    v_index INTEGER := 0;
    v_state TEXT;
    v_msg TEXT;
    v_detail TEXT;
    v_hint TEXT;
    v_context TEXT;
BEGIN
    IF v_caller_auth_id IS NULL AND NOT v_is_service_role THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF v_is_service_role THEN
        SELECT * INTO v_hostel FROM public.hostels h WHERE h.id = p_hostel_id;
    ELSE
        SELECT * INTO v_hostel FROM public.hostels h
        WHERE h.id = p_hostel_id
          AND (h.owner_id = v_caller_auth_id OR public.has_role(v_caller_auth_id, 'super_admin'::public.app_role));
    END IF;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Hostel not found or unauthorized';
    END IF;

    IF p_rooms IS NULL OR (pg_catalog.jsonb_typeof(p_rooms) != 'array' AND pg_catalog.jsonb_typeof(p_rooms) != 'string') THEN
        RAISE EXCEPTION 'Invalid rooms payload';
    END IF;

    IF pg_catalog.jsonb_typeof(p_rooms) = 'string' THEN
        p_rooms := (p_rooms #>> '{}')::jsonb;
    END IF;

    IF pg_catalog.jsonb_typeof(p_rooms) != 'array' OR pg_catalog.jsonb_array_length(p_rooms) = 0 THEN
        RAISE EXCEPTION 'At least one room is required';
    END IF;

    IF pg_catalog.jsonb_array_length(p_rooms) > 50 THEN
        RAISE EXCEPTION 'Maximum 50 rooms per batch';
    END IF;

    FOR v_room_data IN SELECT * FROM pg_catalog.jsonb_array_elements(p_rooms) AS data
    LOOP
        v_room_number := pg_catalog.btrim(COALESCE(v_room_data->>'room_number', ''));

        IF v_room_number = '' THEN
            RAISE EXCEPTION 'Room number is required';
        END IF;

        v_allow_duplicate := COALESCE(
            (v_room_data->>'allow_duplicate')::boolean,
            (v_room_data->>'approved')::boolean,
            false
        );

        IF NOT v_allow_duplicate THEN
            IF EXISTS (SELECT 1 FROM public.rooms r WHERE r.hostel_id = p_hostel_id AND r.room_number = v_room_number) THEN
                RAISE EXCEPTION 'Room number % already exists in this hostel', v_room_number;
            END IF;

            IF (SELECT COUNT(*) FROM pg_catalog.jsonb_array_elements(p_rooms) AS elem WHERE pg_catalog.btrim(COALESCE(elem->>'room_number', '')) = v_room_number) > 1 THEN
                RAISE EXCEPTION 'Duplicate room number % in batch', v_room_number;
            END IF;
        END IF;
    END LOOP;

    FOR v_room_data IN SELECT * FROM pg_catalog.jsonb_array_elements(p_rooms) AS data
    LOOP
        v_room_number := pg_catalog.btrim(v_room_data->>'room_number');
        v_floor := COALESCE((v_room_data->>'floor')::INTEGER, 0);
        v_room_type := COALESCE(v_room_data->>'room_type', 'double');
        v_rent := COALESCE((v_room_data->>'rent')::NUMERIC, 0);
        v_security_deposit := COALESCE((v_room_data->>'security_deposit')::NUMERIC, 0);

        IF v_room_data->'facilities' IS NOT NULL AND pg_catalog.jsonb_typeof(v_room_data->'facilities') = 'array' THEN
            SELECT pg_catalog.array_agg(pg_catalog.btrim(elem)) INTO v_facilities_array
            FROM pg_catalog.jsonb_array_elements_text(v_room_data->'facilities') AS elem;
            v_facilities_array := COALESCE(v_facilities_array, ARRAY[]::TEXT[]);
        ELSE
            v_facilities_array := ARRAY[]::TEXT[];
        END IF;

        v_capacity := CASE v_room_type
            WHEN 'single' THEN 1
            WHEN 'double' THEN 2
            WHEN 'triple' THEN 3
            WHEN 'quad' THEN 4
            ELSE 2
        END;

        INSERT INTO public.rooms (
            hostel_id, room_number, floor, room_type, capacity, rent, security_deposit,
            facilities, status, available, occupancy, occupied_count, occupied_beds
        )
        VALUES (
            p_hostel_id, v_room_number, v_floor, v_room_type::public.room_type, v_capacity, v_rent, v_security_deposit,
            v_facilities_array, 'available', true, 0, 0, 0
        )
        RETURNING id INTO v_new_room_id;

        FOR v_bed_number IN 1..v_capacity LOOP
            INSERT INTO public.beds (room_id, bed_number, status)
            VALUES (v_new_room_id, v_bed_number, 'available');
        END LOOP;

        v_created_rooms := v_created_rooms || pg_catalog.jsonb_build_object(
            'room_id', v_new_room_id,
            'room_number', v_room_number,
            'capacity', v_capacity
        );

        v_index := v_index + 1;
    END LOOP;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'message', pg_catalog.format('Created %s rooms successfully', v_index),
        'rooms_created', v_index,
        'rooms', v_created_rooms
    );
EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS
        v_state = RETURNED_SQLSTATE,
        v_msg = MESSAGE_TEXT,
        v_detail = PG_EXCEPTION_DETAIL,
        v_hint = PG_EXCEPTION_HINT,
        v_context = PG_EXCEPTION_CONTEXT;
    RAISE WARNING 'bulk_create_rooms failed. state=%, msg=%, detail=%, context=%', v_state, v_msg, v_detail, v_context;
    RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'message', v_msg,
        'detail', v_detail,
        'hint', v_hint,
        'code', v_state
    );
END;
$$;

REVOKE ALL ON FUNCTION public.bulk_create_rooms(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_create_rooms(uuid, jsonb) TO authenticated, service_role;

-- ============================================================================
-- 3. Manual Fee / Student Proof / Security Deposit Settlement RPCs (`20261202`/`20261203`/`20261101`)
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
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
    v_is_service_role BOOLEAN := (
        v_jwt_role = 'service_role'
        OR (v_jwt_role IS NULL AND v_active_role = 'service_role')
    );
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

    v_normalized_method := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payment_method, 'manual')));
    IF v_normalized_method NOT IN ('manual', 'cash', 'upi', 'bank', 'card') THEN
        RAISE EXCEPTION 'Invalid manual payment method: %. Allowed: manual, cash, upi, bank, card', v_normalized_method;
    END IF;

    v_trimmed_ref := NULLIF(pg_catalog.btrim(COALESCE(p_reference_number, '')), '');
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
        IF v_is_service_role THEN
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

        IF (
            v_existing_row.status IN ('pending', 'pending_verification', 'manual_pending', 'refund_pending')
            OR v_existing_row.payment_status IN ('pending', 'pending_verification', 'manual_pending', 'refund_pending')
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

    v_effective_notes := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');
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
                WHEN pg_catalog.lower(pg_catalog.btrim(COALESCE(v_fee.month_year, ''))) = 'deposit' THEN 'deposit'
                ELSE 'rent'
            END,
            reference_number = COALESCE(v_trimmed_ref, reference_number),
            status = 'completed',
            payment_status = v_new_payment_status,
            paid_date = v_paid_timestamp,
            verified_by = v_verifier_profile_id,
            verified_at = pg_catalog.now(),
            notes = CASE
                WHEN NULLIF(pg_catalog.btrim(COALESCE(notes, '')), '') IS NOT NULL
                    THEN pg_catalog.btrim(notes) || ' | ' || v_effective_notes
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
                WHEN pg_catalog.lower(pg_catalog.btrim(COALESCE(v_fee.month_year, ''))) = 'deposit' THEN 'deposit'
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

    IF v_fee.student_id IS NOT NULL THEN
        v_student_user_id := public._resolve_student_auth_user_id(v_fee.student_id);

        IF v_student_user_id IS NOT NULL THEN
            v_period_label := COALESCE(NULLIF(pg_catalog.btrim(COALESCE(v_fee.month_year, '')), ''), 'current period');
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
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
    v_is_service_role BOOLEAN := (
        v_jwt_role = 'service_role'
        OR (v_jwt_role IS NULL AND v_active_role = 'service_role')
    );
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

    v_normalized_method := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payment_method, '')));
    IF v_normalized_method NOT IN ('upi', 'bank', 'cash', 'card') THEN
        RAISE EXCEPTION 'Invalid payment method: must be upi, bank, cash, or card';
    END IF;

    IF p_amount IS NOT NULL AND p_amount <= 0 THEN
        RAISE EXCEPTION 'Payment amount must be greater than zero';
    END IF;

    v_trimmed_ref := NULLIF(pg_catalog.btrim(COALESCE(p_reference_number, '')), '');
    IF v_normalized_method IN ('upi', 'bank', 'card') AND v_trimmed_ref IS NULL THEN
        RAISE EXCEPTION 'Transaction reference number / UTR is required for % payments', v_normalized_method;
    END IF;

    IF v_trimmed_ref IS NOT NULL AND pg_catalog.char_length(v_trimmed_ref) > 120 THEN
        RAISE EXCEPTION 'Transaction reference number is too long (maximum 120 characters)';
    END IF;

    v_trimmed_proof := NULLIF(pg_catalog.btrim(COALESCE(p_proof_url, '')), '');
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
        IF NOT v_is_service_role THEN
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

        IF (v_existing.status IN ('pending', 'manual_pending', 'refund_pending') OR v_existing.payment_status IN ('pending', 'manual_pending', 'refund_pending'))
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

    v_effective_notes := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');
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
            WHEN pg_catalog.lower(pg_catalog.btrim(COALESCE(v_fee.month_year, ''))) = 'deposit' THEN 'deposit'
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

    SELECT p.full_name
    INTO v_student_full_name
    FROM public.students s
    LEFT JOIN public.profiles p ON p.id = s.profile_id OR p.user_id = s.profile_id
    WHERE s.id = v_fee.student_id
       OR s.profile_id = v_fee.student_id
       OR p.id = v_fee.student_id
       OR p.user_id = v_fee.student_id
    LIMIT 1;

    IF NULLIF(pg_catalog.btrim(COALESCE(v_student_full_name, '')), '') IS NULL AND v_fee.allocation_id IS NOT NULL THEN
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
            COALESCE(NULLIF(pg_catalog.btrim(COALESCE(v_student_full_name, '')), ''), 'A student')
                || ' has submitted payment proof of ₹'
                || v_submitted_amount
                || ' for '
                || COALESCE(NULLIF(pg_catalog.btrim(COALESCE(v_fee.month_year, '')), ''), 'fee invoice'),
            'payment'
        );
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.record_student_payment(UUID, NUMERIC, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_student_payment(UUID, NUMERIC, TEXT, TEXT, TEXT, TEXT) TO authenticated, service_role;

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
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
    v_is_service_role BOOLEAN := (
        v_jwt_role = 'service_role'
        OR (v_jwt_role IS NULL AND v_active_role = 'service_role')
    );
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

    v_action := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_action, '')));
    IF v_action NOT IN ('verify', 'approve', 'reject') THEN
        RAISE EXCEPTION 'Invalid verification action: %. Must be approve/verify or reject', v_action;
    END IF;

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
        IF v_is_service_role THEN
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
                WHEN NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '') IS NOT NULL
                    THEN COALESCE(NULLIF(pg_catalog.btrim(COALESCE(notes, '')), '') || ' | Rejection Reason: ', 'Rejection Reason: ') || pg_catalog.btrim(p_notes)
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

        v_student_user_id := public._resolve_student_auth_user_id(v_fee.student_id);

        IF v_student_user_id IS NOT NULL THEN
            v_period_label := COALESCE(NULLIF(pg_catalog.btrim(COALESCE(v_fee.month_year, '')), ''), 'fee invoice');
            INSERT INTO public.notifications (user_id, title, message, type)
            VALUES (
                v_student_user_id,
                'Payment Rejected',
                'Your payment proof verification for '
                    || v_period_label
                    || ' has been rejected.'
                    || CASE
                        WHEN NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '') IS NOT NULL
                            THEN ' Reason: ' || pg_catalog.btrim(p_notes)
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
            WHEN NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '') IS NOT NULL
                THEN COALESCE(NULLIF(pg_catalog.btrim(COALESCE(notes, '')), '') || ' | Verification: ', 'Verification: ') || pg_catalog.btrim(p_notes)
            ELSE notes
        END
    WHERE id = p_payment_id;

    UPDATE public.student_fees
    SET status = v_new_fee_status,
        paid_date = CASE WHEN v_new_fee_status = 'paid' THEN COALESCE(paid_date, CURRENT_DATE) ELSE paid_date END,
        payment_method = COALESCE(v_payment.payment_method, payment_method)
    WHERE id = v_target_fee_id;

    v_student_user_id := public._resolve_student_auth_user_id(v_fee.student_id);

    IF v_student_user_id IS NOT NULL THEN
        v_period_label := COALESCE(NULLIF(pg_catalog.btrim(COALESCE(v_fee.month_year, '')), ''), 'fee invoice');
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

CREATE OR REPLACE FUNCTION public.mark_deposit_paid(
    p_allocation_id uuid,
    p_amount numeric DEFAULT NULL,
    p_date date DEFAULT CURRENT_DATE,
    p_payment_method text DEFAULT 'manual',
    p_notes text DEFAULT 'Security Deposit Paid',
    p_reference_number text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_auth_id uuid := auth.uid();
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
    v_is_service_role boolean := (
        v_jwt_role = 'service_role'
        OR (v_jwt_role IS NULL AND v_active_role = 'service_role')
    );
    v_student_id uuid;
    v_hostel_id uuid;
    v_room_id uuid;
    v_hostel_owner_id uuid;
    v_verifier_profile_id uuid;
    v_fee_id uuid := NULL;
    v_room_security_deposit numeric;
    v_room_rent numeric;
    v_deposit_obligation numeric;
    v_deposit_amount numeric;
    v_remaining_deposit numeric;
    v_exact_retry_payment_id uuid := NULL;
    v_prior_deposit_paid numeric := 0;
    v_total_deposit_paid numeric := 0;
    v_normalized_method text;
    v_effective_notes text;
BEGIN
    IF v_caller_auth_id IS NULL AND NOT v_is_service_role THEN
        RAISE EXCEPTION 'Authentication required to mark security deposit as paid';
    END IF;

    IF p_allocation_id IS NULL THEN
        RAISE EXCEPTION 'Allocation ID is required';
    END IF;

    v_normalized_method := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payment_method, 'manual')));
    IF v_normalized_method NOT IN ('manual', 'cash', 'upi', 'bank', 'card') THEN
        RAISE EXCEPTION 'Invalid payment method for deposit: must be manual, cash, upi, bank, or card';
    END IF;

    IF p_notes IS NULL OR pg_catalog.btrim(p_notes) = '' THEN
        v_effective_notes := 'Security Deposit Paid';
    ELSIF pg_catalog.btrim(p_notes) ILIKE '%deposit%' OR pg_catalog.btrim(p_notes) ILIKE '%security%' THEN
        v_effective_notes := pg_catalog.btrim(p_notes);
    ELSE
        v_effective_notes := pg_catalog.btrim(p_notes) || ' (Security Deposit)';
    END IF;

    SELECT id INTO v_fee_id
    FROM public.student_fees
    WHERE allocation_id = p_allocation_id
      AND (
          month_year = 'deposit'
          OR month_year ILIKE '%deposit%'
      )
    ORDER BY created_at ASC, id ASC
    LIMIT 1;

    IF v_fee_id IS NOT NULL THEN
        PERFORM 1 FROM public.student_fees WHERE id = v_fee_id FOR UPDATE;
    END IF;

    SELECT ra.student_id, ra.hostel_id, ra.room_id, h.owner_id
    INTO v_student_id, v_hostel_id, v_room_id, v_hostel_owner_id
    FROM public.room_allocations ra
    JOIN public.hostels h ON h.id = ra.hostel_id
    WHERE ra.id = p_allocation_id
    FOR UPDATE OF ra;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Allocation not found';
    END IF;

    IF NOT v_is_service_role
       AND NOT public.has_role(v_caller_auth_id, 'super_admin'::public.app_role)
       AND (v_hostel_owner_id IS NULL OR v_hostel_owner_id IS DISTINCT FROM v_caller_auth_id) THEN
        RAISE EXCEPTION 'Unauthorized: Caller does not own this hostel';
    END IF;

    SELECT r.security_deposit, r.rent
    INTO v_room_security_deposit, v_room_rent
    FROM public.rooms r
    WHERE r.id = v_room_id;

    v_deposit_obligation := COALESCE(NULLIF(v_room_security_deposit, 0), NULLIF(v_room_rent * 2, 0), 5000);

    SELECT id INTO v_verifier_profile_id
    FROM public.profiles
    WHERE user_id = v_caller_auth_id;

    IF v_verifier_profile_id IS NULL THEN
        SELECT id INTO v_verifier_profile_id
        FROM public.profiles
        WHERE id = v_caller_auth_id;
    END IF;

    SELECT COALESCE(SUM(COALESCE(NULLIF(amount_paid, 0), NULLIF(amount, 0), 0)), 0)
    INTO v_prior_deposit_paid
    FROM public.payments
    WHERE allocation_id = p_allocation_id
      AND (
          (v_fee_id IS NOT NULL AND (student_fees_id = v_fee_id OR fee_id = v_fee_id))
          OR
          (
              student_fees_id IS NULL
              AND fee_id IS NULL
              AND (notes ILIKE '%deposit%' OR notes ILIKE '%security%')
          )
      )
      AND status IN ('completed', 'verified')
      AND (payment_status IS NULL OR payment_status NOT IN ('pending', 'pending_verification', 'manual_pending', 'failed', 'rejected', 'superseded'))
      AND (payment_status IS NULL OR payment_status IN ('completed', 'verified', 'partial', 'overpaid'));

    v_remaining_deposit := v_deposit_obligation - v_prior_deposit_paid;

    IF p_reference_number IS NOT NULL AND pg_catalog.btrim(p_reference_number) <> '' THEN
        SELECT id INTO v_exact_retry_payment_id
        FROM public.payments
        WHERE allocation_id = p_allocation_id
          AND reference_number = pg_catalog.btrim(p_reference_number)
          AND payment_method = v_normalized_method
          AND (
              p_amount IS NULL
              OR COALESCE(NULLIF(amount_paid, 0), NULLIF(amount, 0), 0) = p_amount
          )
          AND (
              (v_fee_id IS NOT NULL AND (student_fees_id = v_fee_id OR fee_id = v_fee_id))
              OR
              (
                  student_fees_id IS NULL
                  AND fee_id IS NULL
                  AND (notes ILIKE '%deposit%' OR notes ILIKE '%security%')
              )
          )
          AND status IN ('completed', 'verified')
          AND (payment_status IS NULL OR payment_status NOT IN ('pending', 'pending_verification', 'manual_pending', 'failed', 'rejected', 'superseded'))
          AND (payment_status IS NULL OR payment_status IN ('completed', 'verified', 'partial', 'overpaid'))
        ORDER BY created_at DESC, id DESC
        LIMIT 1
        FOR UPDATE;
    END IF;

    IF v_exact_retry_payment_id IS NOT NULL THEN
        IF v_prior_deposit_paid >= v_deposit_obligation THEN
            IF v_fee_id IS NOT NULL THEN
                UPDATE public.student_fees
                SET status = 'paid',
                    paid_date = COALESCE(paid_date, p_date, CURRENT_DATE)
                WHERE id = v_fee_id;
            END IF;
        ELSE
            IF v_fee_id IS NOT NULL THEN
                UPDATE public.student_fees
                SET status = 'partially_paid'
                WHERE id = v_fee_id;
            END IF;
        END IF;
        RETURN;
    END IF;

    IF v_remaining_deposit <= 0 THEN
        RAISE EXCEPTION 'Security deposit is already fully paid (obligation: %, collected: %)', v_deposit_obligation, v_prior_deposit_paid;
    END IF;

    v_deposit_amount := COALESCE(p_amount, v_remaining_deposit);

    IF v_deposit_amount <= 0 THEN
        RAISE EXCEPTION 'Deposit amount must be greater than zero';
    END IF;

    IF v_deposit_amount > v_remaining_deposit THEN
        RAISE EXCEPTION 'Deposit installment (%) exceeds remaining deposit obligation (%)', v_deposit_amount, v_remaining_deposit;
    END IF;

    INSERT INTO public.payments (
        allocation_id,
        student_fees_id,
        fee_id,
        student_id,
        hostel_id,
        amount_paid,
        amount,
        payment_method,
        reference_number,
        status,
        payment_status,
        verified_at,
        verified_by,
        notes,
        paid_date,
        created_at
    )
    VALUES (
        p_allocation_id,
        v_fee_id,
        v_fee_id,
        v_student_id,
        v_hostel_id,
        v_deposit_amount,
        v_deposit_amount,
        v_normalized_method,
        NULLIF(pg_catalog.btrim(p_reference_number), ''),
        'completed',
        'completed',
        pg_catalog.now(),
        v_verifier_profile_id,
        v_effective_notes,
        COALESCE(p_date, CURRENT_DATE),
        pg_catalog.now()
    );

    SELECT COALESCE(SUM(COALESCE(NULLIF(amount_paid, 0), NULLIF(amount, 0), 0)), 0)
    INTO v_total_deposit_paid
    FROM public.payments
    WHERE allocation_id = p_allocation_id
      AND (
          (v_fee_id IS NOT NULL AND (student_fees_id = v_fee_id OR fee_id = v_fee_id))
          OR
          (
              student_fees_id IS NULL
              AND fee_id IS NULL
              AND (notes ILIKE '%deposit%' OR notes ILIKE '%security%')
          )
      )
      AND status IN ('completed', 'verified')
      AND (payment_status IS NULL OR payment_status NOT IN ('pending', 'pending_verification', 'manual_pending', 'failed', 'rejected', 'superseded'))
      AND (payment_status IS NULL OR payment_status IN ('completed', 'verified', 'partial', 'overpaid'));

    IF v_fee_id IS NOT NULL THEN
        IF v_total_deposit_paid >= v_deposit_obligation THEN
            UPDATE public.student_fees
            SET status = 'paid',
                paid_date = COALESCE(p_date, CURRENT_DATE)
            WHERE id = v_fee_id;
        ELSE
            UPDATE public.student_fees
            SET status = 'partially_paid'
            WHERE id = v_fee_id;
        END IF;
    END IF;

    INSERT INTO public.notifications (user_id, title, message, type)
    SELECT p.user_id, 'Security Deposit Paid', 'Your security deposit payment has been recorded ✓', 'payment'
    FROM public.students s
    JOIN public.profiles p ON p.id = s.profile_id
    WHERE s.id = v_student_id;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_deposit_paid(uuid, numeric, date, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_deposit_paid(uuid, numeric, date, text, text, text) TO authenticated, service_role;

-- ============================================================================
-- 4. Legacy Gateway RPCs (`20261202`/`20261203` - service_role ONLY)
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
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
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
    IF v_jwt_role IS DISTINCT FROM 'service_role'
       AND NOT (v_jwt_role IS NULL AND v_active_role IS NOT DISTINCT FROM 'service_role')
    THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute create_gateway_payment_order';
    END IF;

    IF p_fee_id IS NULL THEN
        RAISE EXCEPTION 'Fee ID is required';
    END IF;

    v_trimmed_order_id := NULLIF(pg_catalog.btrim(COALESCE(p_gateway_order_id, '')), '');
    IF v_trimmed_order_id IS NULL THEN
        RAISE EXCEPTION 'Gateway order reference is required';
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Invalid payment amount: must be greater than zero';
    END IF;

    v_normalized_method := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payment_method, 'gateway')));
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

        IF v_row.status IN ('pending', 'pending_verification', 'manual_pending', 'refund_pending')
           OR v_row.payment_status IN ('pending', 'pending_verification', 'manual_pending', 'refund_pending') THEN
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
        WHEN pg_catalog.lower(pg_catalog.btrim(COALESCE(v_fee.month_year, ''))) = 'deposit' THEN 'deposit'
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
        COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), ''), 'Gateway order initialized'),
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
    v_payment RECORD;
BEGIN
    IF v_jwt_role IS DISTINCT FROM 'service_role'
       AND NOT (v_jwt_role IS NULL AND v_active_role IS NOT DISTINCT FROM 'service_role')
    THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute attach_gateway_order_reference';
    END IF;

    v_trimmed_order_id := NULLIF(pg_catalog.btrim(COALESCE(p_gateway_order_id, '')), '');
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
        notes = COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), ''), notes)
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
    v_jwt_role TEXT := COALESCE(
        NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
        CASE
            WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
                THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
            ELSE NULL
        END
    );
    v_active_role TEXT := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('role', true), '')), '');
    v_payment RECORD;
    v_trimmed_note TEXT;
BEGIN
    IF v_jwt_role IS DISTINCT FROM 'service_role'
       AND NOT (v_jwt_role IS NULL AND v_active_role IS NOT DISTINCT FROM 'service_role')
    THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute mark_gateway_order_ambiguous';
    END IF;

    v_trimmed_note := NULLIF(pg_catalog.btrim(COALESCE(p_note, '')), '');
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
        WHEN NULLIF(pg_catalog.btrim(COALESCE(notes, '')), '') IS NOT NULL
            THEN pg_catalog.btrim(notes) || ' | ' || v_trimmed_note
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
    IF v_jwt_role IS DISTINCT FROM 'service_role'
       AND NOT (v_jwt_role IS NULL AND v_active_role IS NOT DISTINCT FROM 'service_role')
    THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute confirm_gateway_payment';
    END IF;

    v_trimmed_order_id := NULLIF(pg_catalog.btrim(COALESCE(p_order_id, '')), '');
    v_trimmed_pay_id := NULLIF(pg_catalog.btrim(COALESCE(p_gateway_payment_id, '')), '');
    v_trimmed_event_id := NULLIF(pg_catalog.btrim(COALESCE(p_provider_event_id, '')), '');
    v_trimmed_provider := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_provider, ''))), '');

    IF v_trimmed_order_id IS NULL THEN
        RAISE EXCEPTION 'Order ID is required';
    END IF;

    IF v_trimmed_pay_id IS NULL THEN
        RAISE EXCEPTION 'Gateway payment ID is required';
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Invalid captured amount: non-null positive amount is required';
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
                'idempotent_event', true,
                'provider', v_trimmed_provider,
                'provider_event_id', v_trimmed_event_id
            );
        END IF;
    END IF;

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

    IF v_payment.status IN ('refund_pending', 'refunded')
       OR v_payment.payment_status IN ('refund_pending', 'refunded') THEN
        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'already_processed', true,
            'post_refund_blocked', true,
            'payment_id', v_payment.id,
            'fee_id', v_target_fee_id,
            'fee_status', v_fee.status
        );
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

    v_final_notes := NULLIF(pg_catalog.btrim(COALESCE(p_notes, v_payment.notes, '')), '');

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
        gateway_signature = COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_gateway_signature, '')), ''), gateway_signature),
        paid_date = COALESCE(paid_date, pg_catalog.now()),
        notes = v_final_notes
    WHERE id = v_payment.id;

    UPDATE public.student_fees
    SET status = v_new_fee_status,
        paid_date = CASE WHEN v_new_fee_status = 'paid' THEN COALESCE(paid_date, CURRENT_DATE) ELSE paid_date END,
        payment_method = COALESCE(NULLIF(pg_catalog.btrim(COALESCE(v_payment.payment_method, '')), ''), 'gateway')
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
    v_trimmed_event_id TEXT;
    v_trimmed_provider TEXT;
    v_lookup RECORD;
    v_target_fee_id UUID;
    v_payment RECORD;
BEGIN
    IF v_jwt_role IS DISTINCT FROM 'service_role'
       AND NOT (v_jwt_role IS NULL AND v_active_role IS NOT DISTINCT FROM 'service_role')
    THEN
        RAISE EXCEPTION 'Forbidden: Only service_role can execute fail_gateway_payment';
    END IF;

    v_trimmed_order_id := NULLIF(pg_catalog.btrim(COALESCE(p_order_id, '')), '');
    v_trimmed_event_id := NULLIF(pg_catalog.btrim(COALESCE(p_provider_event_id, '')), '');
    v_trimmed_provider := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_provider, ''))), '');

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

    IF v_payment.payment_status IN ('completed', 'verified', 'overpaid', 'refund_pending', 'refunded')
       OR v_payment.status IN ('completed', 'verified', 'refund_pending', 'refunded') THEN
        RAISE EXCEPTION 'Cannot fail an already completed or refund-settled payment';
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
            WHEN NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '') IS NOT NULL
                THEN COALESCE(NULLIF(pg_catalog.btrim(COALESCE(notes, '')), '') || ' | ', '') || pg_catalog.btrim(p_notes)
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

NOTIFY pgrst, 'reload schema';

COMMIT;
