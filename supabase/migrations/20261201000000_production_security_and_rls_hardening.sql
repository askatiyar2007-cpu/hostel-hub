-- ============================================================================
-- Migration: 20261201000000_production_security_and_rls_hardening.sql
-- Purpose: Live Production Security, Default Privileges, RLS, Storage & RPC Hardening
--
-- Remediates live PostgreSQL 17.11 production vulnerabilities:
--   1. Locks PostgreSQL default privileges (ALTER DEFAULT PRIVILEGES) so future
--      tables, sequences, and functions in schema public do NOT inherit open
--      anon / authenticated / PUBLIC grants.
--   2. Closes over-broad table and sequence privileges across all 30 public
--      tables (revokes TRUNCATE, TRIGGER, REFERENCES, MAINTAIN; restricts anon
--      strictly to read-only catalog SELECT on hostels, rooms, beds).
--   3. Eliminates dangerous permissive RLS policies:
--      - public.phone_verifications: denies all direct client access
--      - public.students: removes USING (true) / WITH CHECK (true)
--      - public.hostels / rooms / beds: keeps approved & pending catalog visible
--        for public browsing while blocking suspended hostels & all anon writes
--      - public.profiles / room_allocations / room_requests / student_fees:
--        migrates policies from {public} to {authenticated} + (SELECT auth.uid())
--      - public.parent_links / parents: adds least-privilege SELECT policies
--      - public.maintenance_requests / rent_payments / room_assignments:
--        explicit restrictive deny-all client policies
--   4. Introduces zero-recursion, zero-spoofing SECURITY DEFINER helpers and
--      hardens assign_student_to_room, complete_invitation_signup,
--      create_manual_assignment_with_invite, bulk_create_meters,
--      bulk_create_rooms, sync_room_occupancy, get_room_actual_occupancy,
--      has_role, is_parent_of, approve_room_request, create_student_fees,
--      vacate_room_allocation, checkout_student, and mark_payment_paid with
--      SET search_path = '' and strict authorization / ACLs.
--   5. Fixes storage.objects room-request photo policy bug (h.name -> objects.name)
--      and provisions private 'payments' bucket and owner-scoped 'payment-methods'
--      bucket with strict RLS policies.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. LOCK DOWN FUTURE DEFAULT PRIVILEGES
-- ============================================================================
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    BEGIN
        ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA storage
            REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
        ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA storage
            REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;
        ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA storage
            REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;
    EXCEPTION WHEN insufficient_privilege THEN
        RAISE NOTICE 'Skipping storage default privilege change for postgres: %', SQLERRM;
    END;

    BEGIN
        EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated';
        EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated';
        EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated';
    EXCEPTION WHEN insufficient_privilege OR undefined_object THEN
        RAISE NOTICE 'Skipping supabase_admin default privilege change (requires supabase_admin role): %', SQLERRM;
    END;
END
$$;

-- ============================================================================
-- 2. CLOSE EXCESSIVE TABLE, COLUMN & SEQUENCE PRIVILEGES
-- ============================================================================
DO $$
DECLARE
    v_tbl RECORD;
    v_seq RECORD;
    v_col RECORD;
BEGIN
    -- Revoke all existing privileges from PUBLIC, anon, authenticated on all public tables
    FOR v_tbl IN
        SELECT schemaname, tablename
        FROM pg_catalog.pg_tables
        WHERE schemaname = 'public'
    LOOP
        EXECUTE format(
            'REVOKE ALL PRIVILEGES ON TABLE %I.%I FROM PUBLIC, anon, authenticated;',
            v_tbl.schemaname,
            v_tbl.tablename
        );
    END LOOP;

    -- Revoke all sequence privileges from PUBLIC, anon, authenticated
    FOR v_seq IN
        SELECT sequence_schema, sequence_name
        FROM information_schema.sequences
        WHERE sequence_schema = 'public'
    LOOP
        EXECUTE format(
            'REVOKE ALL PRIVILEGES ON SEQUENCE %I.%I FROM PUBLIC, anon, authenticated;',
            v_seq.sequence_schema,
            v_seq.sequence_name
        );
    END LOOP;

    -- Revoke column-level privileges on sensitive financial and verification tables
    FOR v_col IN
        SELECT table_name, column_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name IN ('payments', 'student_fees', 'phone_verifications', 'email_verifications', 'signup_provisioning_grants')
    LOOP
        EXECUTE format(
            'REVOKE ALL (%I) ON TABLE public.%I FROM PUBLIC, anon, authenticated;',
            v_col.column_name,
            v_col.table_name
        );
    END LOOP;
END
$$;

-- Public catalog read-only grants for anonymous visitors
GRANT SELECT ON TABLE public.hostels TO anon;
GRANT SELECT ON TABLE public.rooms TO anon;
GRANT SELECT ON TABLE public.beds TO anon;

-- Least-privilege client grants for authenticated users (bounded strictly by RLS)
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.hostels TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.rooms TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.beds TO authenticated;

GRANT SELECT, INSERT, UPDATE ON TABLE public.profiles TO authenticated;
GRANT SELECT, UPDATE ON TABLE public.students TO authenticated;
GRANT SELECT ON TABLE public.user_roles TO authenticated;

GRANT SELECT, INSERT ON TABLE public.room_allocations TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.room_requests TO authenticated;
GRANT SELECT ON TABLE public.student_invitations TO authenticated;

GRANT SELECT ON TABLE public.student_fees TO authenticated;
GRANT SELECT ON TABLE public.payments TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.payment_methods TO authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.notifications TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.complaints TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.notices TO authenticated;

GRANT SELECT ON TABLE public.parent_links TO authenticated;
GRANT SELECT ON TABLE public.parents TO authenticated;

-- Electricity module authenticated grants (preserving 20261130000000 billing_segments read-only rule)
GRANT SELECT, INSERT, UPDATE ON TABLE public.electricity_meters TO authenticated;
GRANT SELECT, INSERT ON TABLE public.electricity_rate_history TO authenticated;
GRANT SELECT, INSERT ON TABLE public.meter_readings TO authenticated;
GRANT SELECT ON TABLE public.billing_segments TO authenticated;
GRANT SELECT, INSERT ON TABLE public.segment_occupants TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.occupancy_change_events TO authenticated;
GRANT SELECT, INSERT ON TABLE public.student_electricity_charges TO authenticated;

-- Re-assert service_role full access across all public tables (explicit after loop)
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO service_role;

-- ============================================================================
-- 3. SECURITY DEFINER ROLE/RELATIONSHIP HELPERS (ZERO SPOOFING, ZERO RECURSION)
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
              OR COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') = 'service_role'
              OR (
                  session_user IN ('postgres', 'supabase_admin')
                  AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') NOT IN ('anon', 'authenticated')
              )
          )
    );
$$;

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
              OR COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') = 'service_role'
              OR (
                  session_user IN ('postgres', 'supabase_admin')
                  AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') NOT IN ('anon', 'authenticated')
              )
          )
    );
$$;

-- Non-recursive helper: checks whether authenticated caller owns a hostel linked
-- to p_student_id via room_allocations or room_requests.
CREATE OR REPLACE FUNCTION public.is_hostel_owner_of_student(p_student_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT (
        p_student_id IS NOT NULL
        AND (SELECT auth.uid()) IS NOT NULL
        AND (
            EXISTS (
                SELECT 1
                FROM public.room_allocations ra
                JOIN public.hostels h ON h.id = ra.hostel_id
                WHERE ra.student_id = p_student_id
                  AND h.owner_id = (SELECT auth.uid())
            )
            OR EXISTS (
                SELECT 1
                FROM public.room_requests rr
                JOIN public.hostels h ON h.id = rr.hostel_id
                WHERE rr.student_id = p_student_id
                  AND h.owner_id = (SELECT auth.uid())
            )
        )
    );
$$;

-- Non-recursive helper: checks whether authenticated caller owns a hostel linked
-- to p_profile_id via students (allocations/requests) or complaints.
CREATE OR REPLACE FUNCTION public.is_hostel_owner_of_profile(p_profile_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT (
        p_profile_id IS NOT NULL
        AND (SELECT auth.uid()) IS NOT NULL
        AND (
            EXISTS (
                SELECT 1
                FROM public.students s
                JOIN public.room_allocations ra ON ra.student_id = s.id
                JOIN public.hostels h ON h.id = ra.hostel_id
                WHERE s.profile_id = p_profile_id
                  AND h.owner_id = (SELECT auth.uid())
            )
            OR EXISTS (
                SELECT 1
                FROM public.students s
                JOIN public.room_requests rr ON rr.student_id = s.id
                JOIN public.hostels h ON h.id = rr.hostel_id
                WHERE s.profile_id = p_profile_id
                  AND h.owner_id = (SELECT auth.uid())
            )
            OR EXISTS (
                SELECT 1
                FROM public.profiles p
                JOIN public.complaints c ON c.student_id = p.user_id
                JOIN public.hostels h ON h.id = c.hostel_id
                WHERE p.id = p_profile_id
                  AND h.owner_id = (SELECT auth.uid())
            )
        )
    );
$$;

-- Non-recursive storage helper: checks whether authenticated owner manages a hostel
-- whose payment ledger/student references receipt storage object path.
CREATE OR REPLACE FUNCTION public.is_hostel_owner_of_receipt(p_object_name text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT (
        p_object_name IS NOT NULL
        AND (SELECT auth.uid()) IS NOT NULL
        AND pg_catalog.split_part(p_object_name, '/', 1) = 'receipts'
        AND pg_catalog.split_part(p_object_name, '/', 2) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        AND EXISTS (
            SELECT 1
            FROM public.room_allocations ra
            JOIN public.hostels h ON h.id = ra.hostel_id
            WHERE ra.student_id = pg_catalog.split_part(p_object_name, '/', 2)::uuid
              AND h.owner_id = (SELECT auth.uid())
        )
    );
$$;

REVOKE ALL ON FUNCTION public.is_hostel_owner_of_student(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_hostel_owner_of_student(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.is_hostel_owner_of_profile(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_hostel_owner_of_profile(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.is_hostel_owner_of_receipt(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_hostel_owner_of_receipt(text) TO authenticated, service_role;

-- ============================================================================
-- 4. REMEDIATE RLS POLICIES (ELIMINATE TRUE-POLICIES, {public} ROLES, DUPLICATES)
-- ============================================================================

-- 4.1 public.phone_verifications (CRITICAL: remove open ALL USING (true))
DROP POLICY IF EXISTS "Allow public management of phone verifications" ON public.phone_verifications;
DROP POLICY IF EXISTS "phone_verifications_deny_direct_client_access" ON public.phone_verifications;
CREATE POLICY "phone_verifications_deny_direct_client_access"
    ON public.phone_verifications
    AS RESTRICTIVE
    FOR ALL
    TO PUBLIC
    USING (false)
    WITH CHECK (false);

-- 4.2 public.email_verifications (deduplicate policies)
DROP POLICY IF EXISTS "No direct access to email_verifications" ON public.email_verifications;
DROP POLICY IF EXISTS "email_verifications_deny_direct_client_access" ON public.email_verifications;
CREATE POLICY "email_verifications_deny_direct_client_access"
    ON public.email_verifications
    AS RESTRICTIVE
    FOR ALL
    TO PUBLIC
    USING (false)
    WITH CHECK (false);

-- 4.3 Unused legacy tables with RLS enabled (explicit deny-all client policies)
DROP POLICY IF EXISTS "maintenance_requests_deny_direct_client_access" ON public.maintenance_requests;
CREATE POLICY "maintenance_requests_deny_direct_client_access"
    ON public.maintenance_requests
    AS RESTRICTIVE
    FOR ALL
    TO PUBLIC
    USING (false)
    WITH CHECK (false);

DROP POLICY IF EXISTS "rent_payments_deny_direct_client_access" ON public.rent_payments;
CREATE POLICY "rent_payments_deny_direct_client_access"
    ON public.rent_payments
    AS RESTRICTIVE
    FOR ALL
    TO PUBLIC
    USING (false)
    WITH CHECK (false);

DROP POLICY IF EXISTS "room_assignments_deny_direct_client_access" ON public.room_assignments;
CREATE POLICY "room_assignments_deny_direct_client_access"
    ON public.room_assignments
    AS RESTRICTIVE
    FOR ALL
    TO PUBLIC
    USING (false)
    WITH CHECK (false);

-- 4.4 public.parent_links & public.parents
DROP POLICY IF EXISTS "Parents can view own links" ON public.parent_links;
CREATE POLICY "Parents can view own links"
    ON public.parent_links
    FOR SELECT
    TO authenticated
    USING (
        parent_id = (SELECT auth.uid())
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

DROP POLICY IF EXISTS "Parents can view own parent record" ON public.parents;
CREATE POLICY "Parents can view own parent record"
    ON public.parents
    FOR SELECT
    TO authenticated
    USING (
        profile_id IN (
            SELECT p.id
            FROM public.profiles p
            WHERE p.user_id = (SELECT auth.uid())
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

-- 4.5 public.hostels (preserve approved + pending visibility; block suspended; split DML cleanly)
DROP POLICY IF EXISTS "Allow public read approved hostels" ON public.hostels;
DROP POLICY IF EXISTS "Approved hostels public" ON public.hostels;
DROP POLICY IF EXISTS "Hostels public read" ON public.hostels;
DROP POLICY IF EXISTS "Public view hostels" ON public.hostels;
DROP POLICY IF EXISTS "Owners manage own hostels" ON public.hostels;

CREATE POLICY "Anon read visible hostels"
    ON public.hostels
    FOR SELECT
    TO anon
    USING (status IN ('approved'::public.hostel_status, 'pending'::public.hostel_status));

CREATE POLICY "Authenticated read visible or own hostels"
    ON public.hostels
    FOR SELECT
    TO authenticated
    USING (
        status IN ('approved'::public.hostel_status, 'pending'::public.hostel_status)
        OR (SELECT auth.uid()) = owner_id
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

CREATE POLICY "Owners insert own hostels"
    ON public.hostels
    FOR INSERT
    TO authenticated
    WITH CHECK (
        (SELECT auth.uid()) = owner_id
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

CREATE POLICY "Owners update own hostels"
    ON public.hostels
    FOR UPDATE
    TO authenticated
    USING (
        (SELECT auth.uid()) = owner_id
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    )
    WITH CHECK (
        (SELECT auth.uid()) = owner_id
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

CREATE POLICY "Owners delete own hostels"
    ON public.hostels
    FOR DELETE
    TO authenticated
    USING (
        (SELECT auth.uid()) = owner_id
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

-- 4.6 public.rooms
DROP POLICY IF EXISTS "Rooms public read" ON public.rooms;
DROP POLICY IF EXISTS "Owners manage rooms" ON public.rooms;

CREATE POLICY "Anon read visible rooms"
    ON public.rooms
    FOR SELECT
    TO anon
    USING (
        EXISTS (
            SELECT 1
            FROM public.hostels h
            WHERE h.id = rooms.hostel_id
              AND h.status IN ('approved'::public.hostel_status, 'pending'::public.hostel_status)
        )
    );

CREATE POLICY "Authenticated read visible or own rooms"
    ON public.rooms
    FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.hostels h
            WHERE h.id = rooms.hostel_id
              AND (
                  h.status IN ('approved'::public.hostel_status, 'pending'::public.hostel_status)
                  OR h.owner_id = (SELECT auth.uid())
              )
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

CREATE POLICY "Owners insert own rooms"
    ON public.rooms
    FOR INSERT
    TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.hostels h
            WHERE h.id = rooms.hostel_id
              AND h.owner_id = (SELECT auth.uid())
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

CREATE POLICY "Owners update own rooms"
    ON public.rooms
    FOR UPDATE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.hostels h
            WHERE h.id = rooms.hostel_id
              AND h.owner_id = (SELECT auth.uid())
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    )
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.hostels h
            WHERE h.id = rooms.hostel_id
              AND h.owner_id = (SELECT auth.uid())
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

CREATE POLICY "Owners delete own rooms"
    ON public.rooms
    FOR DELETE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.hostels h
            WHERE h.id = rooms.hostel_id
              AND h.owner_id = (SELECT auth.uid())
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

-- 4.7 public.beds
DROP POLICY IF EXISTS "Beds public read" ON public.beds;
DROP POLICY IF EXISTS "Owners manage beds" ON public.beds;

CREATE POLICY "Anon read visible beds"
    ON public.beds
    FOR SELECT
    TO anon
    USING (
        EXISTS (
            SELECT 1
            FROM public.rooms r
            JOIN public.hostels h ON h.id = r.hostel_id
            WHERE r.id = beds.room_id
              AND h.status IN ('approved'::public.hostel_status, 'pending'::public.hostel_status)
        )
    );

CREATE POLICY "Authenticated read visible or own beds"
    ON public.beds
    FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.rooms r
            JOIN public.hostels h ON h.id = r.hostel_id
            WHERE r.id = beds.room_id
              AND (
                  h.status IN ('approved'::public.hostel_status, 'pending'::public.hostel_status)
                  OR h.owner_id = (SELECT auth.uid())
              )
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

CREATE POLICY "Owners insert own beds"
    ON public.beds
    FOR INSERT
    TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.rooms r
            JOIN public.hostels h ON h.id = r.hostel_id
            WHERE r.id = beds.room_id
              AND h.owner_id = (SELECT auth.uid())
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

CREATE POLICY "Owners update own beds"
    ON public.beds
    FOR UPDATE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.rooms r
            JOIN public.hostels h ON h.id = r.hostel_id
            WHERE r.id = beds.room_id
              AND h.owner_id = (SELECT auth.uid())
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    )
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.rooms r
            JOIN public.hostels h ON h.id = r.hostel_id
            WHERE r.id = beds.room_id
              AND h.owner_id = (SELECT auth.uid())
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

CREATE POLICY "Owners delete own beds"
    ON public.beds
    FOR DELETE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.rooms r
            JOIN public.hostels h ON h.id = r.hostel_id
            WHERE r.id = beds.room_id
              AND h.owner_id = (SELECT auth.uid())
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

-- 4.8 public.students (CRITICAL: drop USING (true) & WITH CHECK (true))
DROP POLICY IF EXISTS "Authenticated users can view their student records" ON public.students;
DROP POLICY IF EXISTS "Authenticated users can insert student records" ON public.students;
DROP POLICY IF EXISTS "Authenticated users can update their student records" ON public.students;

CREATE POLICY "Authorized users view scoped student records"
    ON public.students
    FOR SELECT
    TO authenticated
    USING (
        profile_id IN (
            SELECT p.id
            FROM public.profiles p
            WHERE p.user_id = (SELECT auth.uid())
        )
        OR public.is_hostel_owner_of_student(id)
        OR EXISTS (
            SELECT 1
            FROM public.profiles p
            WHERE p.id = students.profile_id
              AND public.is_parent_of((SELECT auth.uid()), p.user_id)
        )
        OR public.is_parent_of((SELECT auth.uid()), id)
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

CREATE POLICY "Authorized users update scoped student records"
    ON public.students
    FOR UPDATE
    TO authenticated
    USING (
        profile_id IN (
            SELECT p.id
            FROM public.profiles p
            WHERE p.user_id = (SELECT auth.uid())
        )
        OR public.is_hostel_owner_of_student(id)
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    )
    WITH CHECK (
        profile_id IN (
            SELECT p.id
            FROM public.profiles p
            WHERE p.user_id = (SELECT auth.uid())
        )
        OR public.is_hostel_owner_of_student(id)
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

-- 4.9 public.profiles (consolidate 7 redundant/{public} policies to {authenticated})
DROP POLICY IF EXISTS "Allow individual insert" ON public.profiles;
DROP POLICY IF EXISTS "Allow individual update" ON public.profiles;
DROP POLICY IF EXISTS "Own Profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can insert own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can select own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users view own profile" ON public.profiles;

CREATE POLICY "Authenticated read own or linked profiles"
    ON public.profiles
    FOR SELECT
    TO authenticated
    USING (
        (SELECT auth.uid()) = user_id
        OR public.is_hostel_owner_of_profile(id)
        OR public.is_parent_of((SELECT auth.uid()), user_id)
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

CREATE POLICY "Users insert own profile"
    ON public.profiles
    FOR INSERT
    TO authenticated
    WITH CHECK ((SELECT auth.uid()) = user_id);

CREATE POLICY "Users update own profile"
    ON public.profiles
    FOR UPDATE
    TO authenticated
    USING ((SELECT auth.uid()) = user_id)
    WITH CHECK ((SELECT auth.uid()) = user_id);

-- 4.10 public.room_allocations (migrate from {public} to {authenticated})
DROP POLICY IF EXISTS "Owners can insert room allocations" ON public.room_allocations;
DROP POLICY IF EXISTS "View allocations" ON public.room_allocations;

CREATE POLICY "Authorized users view allocations"
    ON public.room_allocations
    FOR SELECT
    TO authenticated
    USING (
        (SELECT auth.uid()) = (
            SELECT p.user_id
            FROM public.profiles p
            JOIN public.students s ON s.profile_id = p.id
            WHERE s.id = room_allocations.student_id
        )
        OR public.is_parent_of((SELECT auth.uid()), student_id)
        OR EXISTS (
            SELECT 1
            FROM public.hostels h
            WHERE h.id = room_allocations.hostel_id
              AND h.owner_id = (SELECT auth.uid())
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

CREATE POLICY "Owners can insert room allocations"
    ON public.room_allocations
    FOR INSERT
    TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.hostels h
            WHERE h.id = room_allocations.hostel_id
              AND h.owner_id = (SELECT auth.uid())
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

-- 4.11 public.room_requests (migrate from {public} to {authenticated} + initplan fix)
DROP POLICY IF EXISTS "Owners can delete rejected hostel requests" ON public.room_requests;
DROP POLICY IF EXISTS "Owners can read hostel requests" ON public.room_requests;
DROP POLICY IF EXISTS "Owners can update hostel requests" ON public.room_requests;
DROP POLICY IF EXISTS "Students can insert own requests" ON public.room_requests;
DROP POLICY IF EXISTS "Students can read own requests" ON public.room_requests;

CREATE POLICY "Authorized users read room requests"
    ON public.room_requests
    FOR SELECT
    TO authenticated
    USING (
        hostel_id IN (
            SELECT h.id
            FROM public.hostels h
            WHERE h.owner_id = (SELECT auth.uid())
        )
        OR student_id IN (
            SELECT s.id
            FROM public.students s
            JOIN public.profiles p ON p.id = s.profile_id
            WHERE p.user_id = (SELECT auth.uid())
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

CREATE POLICY "Students can insert own requests"
    ON public.room_requests
    FOR INSERT
    TO authenticated
    WITH CHECK (
        student_id IN (
            SELECT s.id
            FROM public.students s
            JOIN public.profiles p ON p.id = s.profile_id
            WHERE p.user_id = (SELECT auth.uid())
        )
    );

CREATE POLICY "Owners can update hostel requests"
    ON public.room_requests
    FOR UPDATE
    TO authenticated
    USING (
        hostel_id IN (
            SELECT h.id
            FROM public.hostels h
            WHERE h.owner_id = (SELECT auth.uid())
        )
    )
    WITH CHECK (
        hostel_id IN (
            SELECT h.id
            FROM public.hostels h
            WHERE h.owner_id = (SELECT auth.uid())
        )
    );

CREATE POLICY "Owners can delete rejected hostel requests"
    ON public.room_requests
    FOR DELETE
    TO authenticated
    USING (
        status = 'rejected'
        AND hostel_id IN (
            SELECT h.id
            FROM public.hostels h
            WHERE h.owner_id = (SELECT auth.uid())
        )
    );

-- 4.12 public.student_fees (migrate off {public} onto {authenticated})
DROP POLICY IF EXISTS "Owners can view hostel fees" ON public.student_fees;
DROP POLICY IF EXISTS "Parents can view student fees" ON public.student_fees;
DROP POLICY IF EXISTS "Students can view own fees" ON public.student_fees;
DROP POLICY IF EXISTS "Super admins can read all student fees" ON public.student_fees;

CREATE POLICY "Authorized users read student fees"
    ON public.student_fees
    FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.hostels h
            WHERE h.id = student_fees.hostel_id
              AND h.owner_id = (SELECT auth.uid())
        )
        OR (SELECT auth.uid()) = (
            SELECT p.user_id
            FROM public.profiles p
            JOIN public.students s ON s.profile_id = p.id
            WHERE s.id = student_fees.student_id
        )
        OR public.is_parent_of((SELECT auth.uid()), student_id)
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

-- 4.13 public.student_invitations, complaints, payments initplan optimization
DROP POLICY IF EXISTS "Owners can view invitations" ON public.student_invitations;
CREATE POLICY "Owners can view invitations"
    ON public.student_invitations
    FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.students s
            JOIN public.room_allocations ra ON ra.student_id = s.id
            JOIN public.hostels h ON h.id = ra.hostel_id
            WHERE s.id = student_invitations.student_id
              AND h.owner_id = (SELECT auth.uid())
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

DROP POLICY IF EXISTS "Students can insert own complaints" ON public.complaints;
CREATE POLICY "Students can insert own complaints"
    ON public.complaints
    FOR INSERT
    TO authenticated
    WITH CHECK ((SELECT auth.uid()) = student_id);

DROP POLICY IF EXISTS "Owners can update complaints for their hostels" ON public.complaints;
CREATE POLICY "Owners can update complaints for their hostels"
    ON public.complaints
    FOR UPDATE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.hostels h
            WHERE h.id = complaints.hostel_id
              AND h.owner_id = (SELECT auth.uid())
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.hostels h
            WHERE h.id = complaints.hostel_id
              AND h.owner_id = (SELECT auth.uid())
        )
    );

DROP POLICY IF EXISTS "Owners can read payments for their hostels" ON public.payments;
DROP POLICY IF EXISTS "Students can read own payments" ON public.payments;
CREATE POLICY "Authorized users read payments"
    ON public.payments
    FOR SELECT
    TO authenticated
    USING (
        student_id IN (
            SELECT s.id
            FROM public.students s
            WHERE s.profile_id = (SELECT auth.uid())
               OR s.profile_id IN (
                   SELECT p.id
                   FROM public.profiles p
                   WHERE p.user_id = (SELECT auth.uid())
               )
        )
        OR hostel_id IN (
            SELECT h.id
            FROM public.hostels h
            WHERE h.owner_id = (SELECT auth.uid())
        )
        OR EXISTS (
            SELECT 1
            FROM public.student_fees sf
            JOIN public.hostels h ON h.id = sf.hostel_id
            WHERE (sf.id = payments.student_fees_id OR sf.id = payments.fee_id)
              AND h.owner_id = (SELECT auth.uid())
        )
        OR EXISTS (
            SELECT 1
            FROM public.room_allocations ra
            JOIN public.hostels h ON h.id = ra.hostel_id
            WHERE ra.id = payments.allocation_id
              AND h.owner_id = (SELECT auth.uid())
        )
        OR public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

-- ============================================================================
-- 5. HARDEN CRITICAL SECURITY DEFINER FUNCTIONS & ACLs
-- ============================================================================

-- Now that no RLS policy references has_role / is_parent_of under {public}/{anon},
-- revoke PUBLIC/anon execution cleanly.
REVOKE ALL ON FUNCTION public.has_role(uuid, public.app_role) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.is_parent_of(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_parent_of(uuid, uuid) TO authenticated, service_role;

-- 5.1 public.get_room_actual_occupancy (keep anon SELECT for public browse ONLY on non-suspended hostels)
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
    v_is_service_role BOOLEAN := (COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') = 'service_role');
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

    -- Deny visibility into suspended hostels for unprivileged callers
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

-- 5.2 public.sync_room_occupancy (internal / service_role only)
CREATE OR REPLACE FUNCTION public.sync_room_occupancy(p_room_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_capacity INT;
    v_new_occupancy INT;
BEGIN
    SELECT r.capacity
    INTO v_capacity
    FROM public.rooms r
    WHERE r.id = p_room_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    v_new_occupancy := public.get_room_actual_occupancy(p_room_id);

    UPDATE public.rooms
    SET
        occupied_count = v_new_occupancy,
        occupancy = v_new_occupancy,
        available = (v_new_occupancy < v_capacity),
        status = CASE
            WHEN v_new_occupancy >= v_capacity THEN 'occupied'
            ELSE 'available'
        END
    WHERE id = p_room_id;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_room_occupancy(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_room_occupancy(uuid) TO service_role;

-- 5.3 public.assign_student_to_room (CRITICAL: fix NULL auth.uid() bypass & hardcoded rent 5000)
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
    v_is_service_role BOOLEAN := (COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') = 'service_role');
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

    -- Use authoritative fee generator & occupancy synchronizer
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

-- 5.4 public.complete_invitation_signup (CRITICAL: service_role only + strict invitation/student/email checks)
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
    v_is_service_role BOOLEAN := (COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') = 'service_role');
    v_profile_id UUID;
    v_student RECORD;
    v_inv RECORD;
    v_auth_email TEXT;
BEGIN
    IF NOT (
        v_is_service_role
        OR (
            session_user IN ('postgres', 'supabase_admin')
            AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') NOT IN ('anon', 'authenticated')
        )
    ) THEN
        RAISE EXCEPTION 'Forbidden: Only server service_role can execute complete_invitation_signup';
    END IF;

    IF p_student_id IS NULL OR p_profile_user_id IS NULL OR p_invitation_id IS NULL THEN
        RAISE EXCEPTION 'student_id, profile_user_id, and invitation_id are required';
    END IF;

    -- Lock and verify invitation strictly matches student, is unused, and has not expired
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

    -- Verify auth.users target account exists and email matches invitation if recorded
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

    -- Lock student record and prevent hijacking an already claimed different account
    SELECT id, profile_id, student_name, student_email
    INTO v_student
    FROM public.students
    WHERE id = p_student_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Student record not found';
    END IF;

    -- Fetch or create profile for p_profile_user_id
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

-- 5.5 public.create_manual_assignment_with_invite (CRITICAL: enforce caller/service_role auth & room lock ordering)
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
    v_is_service_role BOOLEAN := (COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') = 'service_role');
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

    -- Lock room first and validate hostel linkage atomically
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

-- 5.6 public.bulk_create_meters (SET search_path = '', revoke anon/PUBLIC)
CREATE OR REPLACE FUNCTION public.bulk_create_meters(p_hostel_id uuid, p_meters jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_auth_id UUID := (SELECT auth.uid());
    v_is_service_role BOOLEAN := (COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') = 'service_role');
    v_hostel RECORD;
    v_meter_data JSONB;
    v_room_id UUID;
    v_room RECORD;
    v_meter_number TEXT;
    v_notes TEXT;
    v_new_meter_id UUID;
    v_created_meters JSONB := '[]'::jsonb;
    v_index INTEGER := 0;
    v_user_id UUID;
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

    v_user_id := COALESCE(v_caller_auth_id, v_hostel.owner_id);

    IF p_meters IS NULL OR (pg_catalog.jsonb_typeof(p_meters) != 'array' AND pg_catalog.jsonb_typeof(p_meters) != 'string') THEN
        RAISE EXCEPTION 'Invalid meters payload';
    END IF;

    IF pg_catalog.jsonb_typeof(p_meters) = 'string' THEN
        p_meters := (p_meters #>> '{}')::jsonb;
    END IF;

    IF pg_catalog.jsonb_typeof(p_meters) != 'array' OR pg_catalog.jsonb_array_length(p_meters) = 0 THEN
        RAISE EXCEPTION 'At least one meter is required';
    END IF;

    IF pg_catalog.jsonb_array_length(p_meters) > 100 THEN
        RAISE EXCEPTION 'Maximum 100 meters per batch';
    END IF;

    FOR v_meter_data IN SELECT * FROM pg_catalog.jsonb_array_elements(p_meters) AS data
    LOOP
        v_room_id := NULLIF(pg_catalog.btrim(COALESCE(v_meter_data->>'room_id', '')), '')::UUID;
        v_meter_number := pg_catalog.btrim(COALESCE(v_meter_data->>'meter_number', ''));

        IF v_room_id IS NULL THEN
            RAISE EXCEPTION 'Room ID is required';
        END IF;

        IF v_meter_number = '' THEN
            RAISE EXCEPTION 'Meter number is required';
        END IF;

        SELECT * INTO v_room FROM public.rooms r WHERE r.id = v_room_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Room % not found', v_room_id;
        END IF;

        IF v_room.hostel_id != p_hostel_id THEN
            RAISE EXCEPTION 'Room % does not belong to specified hostel', v_room.room_number;
        END IF;

        IF EXISTS (SELECT 1 FROM public.electricity_meters em WHERE em.room_id = v_room_id AND em.status = 'active') THEN
            RAISE EXCEPTION 'Room % already has an active meter', v_room.room_number;
        END IF;

        IF EXISTS (
            SELECT 1 FROM public.electricity_meters em
            WHERE em.hostel_id = p_hostel_id AND pg_catalog.lower(pg_catalog.btrim(em.meter_number)) = pg_catalog.lower(v_meter_number)
        ) THEN
            RAISE EXCEPTION 'Meter number % already exists in this hostel', v_meter_number;
        END IF;

        IF (SELECT COUNT(*) FROM pg_catalog.jsonb_array_elements(p_meters) AS elem WHERE (elem->>'room_id')::UUID = v_room_id) > 1 THEN
            RAISE EXCEPTION 'Duplicate room % in batch', v_room.room_number;
        END IF;

        IF (SELECT COUNT(*) FROM pg_catalog.jsonb_array_elements(p_meters) AS elem WHERE pg_catalog.lower(pg_catalog.btrim(COALESCE(elem->>'meter_number', ''))) = pg_catalog.lower(v_meter_number)) > 1 THEN
            RAISE EXCEPTION 'Duplicate meter number % in batch', v_meter_number;
        END IF;
    END LOOP;

    FOR v_meter_data IN SELECT * FROM pg_catalog.jsonb_array_elements(p_meters) AS data
    LOOP
        v_room_id := (v_meter_data->>'room_id')::UUID;
        v_meter_number := pg_catalog.btrim(v_meter_data->>'meter_number');
        v_notes := NULLIF(pg_catalog.btrim(COALESCE(v_meter_data->>'notes', '')), '');

        SELECT r.room_number INTO v_room FROM public.rooms r WHERE r.id = v_room_id;

        INSERT INTO public.electricity_meters (hostel_id, room_id, meter_number, status, created_by, notes)
        VALUES (p_hostel_id, v_room_id, v_meter_number, 'active', v_user_id, v_notes)
        RETURNING id INTO v_new_meter_id;

        v_created_meters := v_created_meters || pg_catalog.jsonb_build_object(
            'meter_id', v_new_meter_id,
            'meter_number', v_meter_number,
            'room_id', v_room_id,
            'room_number', v_room.room_number
        );

        v_index := v_index + 1;
    END LOOP;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'message', pg_catalog.format('Created %s meters successfully', v_index),
        'meters_created', v_index,
        'meters', v_created_meters
    );
EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS
        v_state = RETURNED_SQLSTATE,
        v_msg = MESSAGE_TEXT,
        v_detail = PG_EXCEPTION_DETAIL,
        v_hint = PG_EXCEPTION_HINT,
        v_context = PG_EXCEPTION_CONTEXT;
    RAISE WARNING 'bulk_create_meters failed. state=%, msg=%, detail=%, context=%', v_state, v_msg, v_detail, v_context;
    RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'message', v_msg,
        'detail', v_detail,
        'hint', v_hint,
        'code', v_state
    );
END;
$$;

REVOKE ALL ON FUNCTION public.bulk_create_meters(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_create_meters(uuid, jsonb) TO authenticated, service_role;

-- 5.7 public.bulk_create_rooms (SET search_path = '', revoke anon/PUBLIC)
CREATE OR REPLACE FUNCTION public.bulk_create_rooms(p_hostel_id uuid, p_rooms jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_auth_id UUID := (SELECT auth.uid());
    v_is_service_role BOOLEAN := (COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') = 'service_role');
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

-- 5.8 Lock search_path on already schema-qualified SECURITY DEFINER functions
ALTER FUNCTION public.approve_room_request(uuid) SET search_path = '';
ALTER FUNCTION public.create_student_fees(uuid) SET search_path = '';
ALTER FUNCTION public.vacate_room_allocation(uuid) SET search_path = '';
ALTER FUNCTION public.checkout_student(uuid) SET search_path = '';
ALTER FUNCTION public.checkout_student(uuid, uuid, numeric) SET search_path = '';
ALTER FUNCTION public.mark_payment_paid(uuid) SET search_path = '';

REVOKE ALL ON FUNCTION public.approve_room_request(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_room_request(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.create_student_fees(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_student_fees(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.vacate_room_allocation(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vacate_room_allocation(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.checkout_student(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.checkout_student(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.checkout_student(uuid, uuid, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.checkout_student(uuid, uuid, numeric) TO service_role;

REVOKE ALL ON FUNCTION public.mark_payment_paid(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_payment_paid(uuid) TO service_role;

-- ============================================================================
-- 6. STORAGE BUCKETS & OBJECT POLICIES HARDENING
-- ============================================================================

-- 6.1 Provision private 'payments' bucket for student receipt proofs (max 5MB)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'payments',
    'payments',
    false,
    5242880,
    ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf']::text[]
)
ON CONFLICT (id) DO UPDATE SET
    public = false,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

-- 6.2 Provision 'payment-methods' bucket for hostel owner payment QR images (max 5MB)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'payment-methods',
    'payment-methods',
    true,
    5242880,
    ARRAY['image/jpeg', 'image/png', 'image/webp']::text[]
)
ON CONFLICT (id) DO UPDATE SET
    public = true,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

-- 6.3 Fix room-request photo owner policy bug (h.name -> objects.name)
DROP POLICY IF EXISTS "Owners can read hostel room-request photos" ON storage.objects;
CREATE POLICY "Owners can read hostel room-request photos"
    ON storage.objects
    FOR SELECT
    TO authenticated
    USING (
        bucket_id = 'student-room-requests'
        AND EXISTS (
            SELECT 1
            FROM public.room_requests rr
            JOIN public.hostels h ON h.id = rr.hostel_id
            WHERE h.owner_id = (SELECT auth.uid())
              AND (rr.photo_path = objects.name OR rr.photo_path = ('student-room-requests/' || objects.name))
        )
    );

-- 6.4 Strict policies for private 'payments' bucket
DROP POLICY IF EXISTS "Students can upload own payment receipts" ON storage.objects;
CREATE POLICY "Students can upload own payment receipts"
    ON storage.objects
    FOR INSERT
    TO authenticated
    WITH CHECK (
        bucket_id = 'payments'
        AND pg_catalog.split_part(objects.name, '/', 1) = 'receipts'
        AND (SELECT auth.uid())::text IN (
            SELECT p.user_id::text
            FROM public.students s
            JOIN public.profiles p ON p.id = s.profile_id
            WHERE s.id::text = pg_catalog.split_part(objects.name, '/', 2)
        )
    );

DROP POLICY IF EXISTS "Students can read own payment receipts" ON storage.objects;
CREATE POLICY "Students can read own payment receipts"
    ON storage.objects
    FOR SELECT
    TO authenticated
    USING (
        bucket_id = 'payments'
        AND pg_catalog.split_part(objects.name, '/', 1) = 'receipts'
        AND (SELECT auth.uid())::text IN (
            SELECT p.user_id::text
            FROM public.students s
            JOIN public.profiles p ON p.id = s.profile_id
            WHERE s.id::text = pg_catalog.split_part(objects.name, '/', 2)
        )
    );

DROP POLICY IF EXISTS "Owners can read hostel payment receipts" ON storage.objects;
CREATE POLICY "Owners can read hostel payment receipts"
    ON storage.objects
    FOR SELECT
    TO authenticated
    USING (
        bucket_id = 'payments'
        AND public.is_hostel_owner_of_receipt(objects.name)
    );

DROP POLICY IF EXISTS "Super admins full access to payment receipts" ON storage.objects;
CREATE POLICY "Super admins full access to payment receipts"
    ON storage.objects
    FOR ALL
    TO authenticated
    USING (
        bucket_id = 'payments'
        AND public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    )
    WITH CHECK (
        bucket_id = 'payments'
        AND public.has_role((SELECT auth.uid()), 'super_admin'::public.app_role)
    );

-- 6.5 Strict owner-scoped policies for 'payment-methods' bucket
DROP POLICY IF EXISTS "Owners can upload own payment QR codes" ON storage.objects;
CREATE POLICY "Owners can upload own payment QR codes"
    ON storage.objects
    FOR INSERT
    TO authenticated
    WITH CHECK (
        bucket_id = 'payment-methods'
        AND pg_catalog.split_part(objects.name, '/', 1) = 'qrcodes'
        AND pg_catalog.split_part(objects.name, '/', 2) LIKE ((SELECT auth.uid())::text || '_qr_%')
    );

DROP POLICY IF EXISTS "Owners can update own payment QR codes" ON storage.objects;
CREATE POLICY "Owners can update own payment QR codes"
    ON storage.objects
    FOR UPDATE
    TO authenticated
    USING (
        bucket_id = 'payment-methods'
        AND pg_catalog.split_part(objects.name, '/', 1) = 'qrcodes'
        AND pg_catalog.split_part(objects.name, '/', 2) LIKE ((SELECT auth.uid())::text || '_qr_%')
    )
    WITH CHECK (
        bucket_id = 'payment-methods'
        AND pg_catalog.split_part(objects.name, '/', 1) = 'qrcodes'
        AND pg_catalog.split_part(objects.name, '/', 2) LIKE ((SELECT auth.uid())::text || '_qr_%')
    );

DROP POLICY IF EXISTS "Owners can delete own payment QR codes" ON storage.objects;
CREATE POLICY "Owners can delete own payment QR codes"
    ON storage.objects
    FOR DELETE
    TO authenticated
    USING (
        bucket_id = 'payment-methods'
        AND pg_catalog.split_part(objects.name, '/', 1) = 'qrcodes'
        AND pg_catalog.split_part(objects.name, '/', 2) LIKE ((SELECT auth.uid())::text || '_qr_%')
    );

DROP POLICY IF EXISTS "Authenticated read payment QR codes" ON storage.objects;
CREATE POLICY "Authenticated read payment QR codes"
    ON storage.objects
    FOR SELECT
    TO authenticated
    USING (bucket_id = 'payment-methods');

-- Reload PostgREST schema cache cleanly
NOTIFY pgrst, 'reload schema';

COMMIT;
