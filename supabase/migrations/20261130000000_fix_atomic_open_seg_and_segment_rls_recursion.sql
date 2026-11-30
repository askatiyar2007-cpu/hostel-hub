-- =============================================================================
-- Migration: 20261130000000_fix_atomic_open_seg_and_segment_rls_recursion.sql
-- Purpose:   Fix two P0 production blockers found during live rollback testing
--            of the electricity billing system.
--
-- Blocker 1: record_meter_reading_atomic() raises SQLSTATE 55000
--            ("record is not assigned yet") when p_reason is 'initial' or
--            'manual_check', because v_open_seg RECORD is only populated
--            inside the occupancy_change/month_end branch.
--
-- Blocker 2: Circular RLS between billing_segments and segment_occupants
--            raises SQLSTATE 42P17 ("infinite recursion detected in policy").
--            students_view_own_segments on billing_segments queries
--            segment_occupants, whose owners_view_segment_occupants policy
--            queries back into billing_segments.
--
-- Fixes:
--   1. Introduces v_has_open_seg BOOLEAN sentinel; replaces all
--      v_open_seg.id IS NOT NULL checks with v_has_open_seg.
--   2. Creates SECURITY DEFINER helper current_user_occupies_segment()
--      that resolves auth.uid() -> profiles -> students -> segment_occupants
--      WITHOUT re-entering RLS on billing_segments.
--   3. Drops and recreates students_view_own_segments policy to call the
--      helper, breaking the circular dependency.
--
-- Prerequisites:
--   - 20261129000000_electricity_lifecycle_and_atomic_recording.sql applied
--   - 20260826000004_electricity_rls_policies.sql applied
--   - 20260902000000_fix_electricity_student_id.sql applied
--
-- Authorization: Does not change any table structure, grants, or other policies.
-- =============================================================================

BEGIN;

-- ============================================================================
-- SECTION 1: Fix record_meter_reading_atomic() — v_open_seg crash
-- ============================================================================

CREATE OR REPLACE FUNCTION public.record_meter_reading_atomic(
  p_meter_id UUID,
  p_reading_value NUMERIC(10,2),
  p_reason public.reading_reason,
  p_recorded_by UUID,
  p_notes TEXT DEFAULT NULL,
  p_reading_timestamp TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_uid UUID := auth.uid();
  v_jwt_role TEXT := COALESCE(
    NULLIF(current_setting('request.jwt.claim.role', true), ''),
    CASE
      WHEN left(ltrim(COALESCE(current_setting('request.jwt.claims', true), '')), 1) = '{'
      THEN NULLIF(current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
      ELSE NULL
    END
  );
  v_active_role TEXT := NULLIF(COALESCE(NULLIF(current_setting('role', true), ''), 'none'), 'none');
  v_is_service_role BOOLEAN := (
    COALESCE(v_jwt_role, '') = 'service_role'
    OR COALESCE(auth.role(), '') = 'service_role'
    OR COALESCE(v_active_role, '') = 'service_role'
  );
  v_is_admin_sql BOOLEAN := (
    session_user IN ('postgres', 'supabase_admin')
    AND v_caller_uid IS NULL
    AND v_jwt_role IS NULL
    AND COALESCE(v_active_role, '') NOT IN ('anon', 'authenticated', 'authenticator')
  );
  v_meter RECORD;
  v_prev_reading RECORD;
  v_reading_ts TIMESTAMPTZ;
  v_reading_id UUID;
  v_open_seg RECORD;
  v_has_open_seg BOOLEAN := FALSE;  -- FIX: sentinel flag for open segment presence
  v_start_reading_value NUMERIC(10,2);
  v_consumption NUMERIC(10,2);
  v_total_cost_paise INTEGER;
  v_close_end_ts TIMESTAMPTZ;
  v_next_start_ts TIMESTAMPTZ;
  v_rate_per_unit NUMERIC(10,4);
  v_occupant_count INTEGER;
  v_segment_type public.segment_type;
  v_billing_month TEXT;
  v_new_segment_id UUID;
  v_actual_occ INTEGER;
  v_base_charge INTEGER;
  v_rem INTEGER;
  v_occ RECORD;
  v_segments_affected UUID[] := ARRAY[]::UUID[];
BEGIN
  IF NOT (v_is_service_role OR v_is_admin_sql) THEN
    IF v_caller_uid IS NULL THEN
      RAISE EXCEPTION 'Unauthorized: Authentication required'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  IF p_reading_value IS NULL OR p_reading_value < 0 THEN
    RAISE EXCEPTION 'Reading value must be non-negative';
  END IF;

  -- 1. Lock meter and verify hostel ownership + identity
  SELECT
    em.id,
    em.room_id,
    em.hostel_id,
    em.status,
    h.owner_id
  INTO v_meter
  FROM public.electricity_meters em
  JOIN public.hostels h ON h.id = em.hostel_id
  WHERE em.id = p_meter_id
  FOR UPDATE OF em;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Meter not found: %', p_meter_id;
  END IF;

  IF NOT (v_is_service_role OR v_is_admin_sql) THEN
    IF v_caller_uid IS NULL OR v_meter.owner_id != v_caller_uid THEN
      RAISE EXCEPTION 'Unauthorized: You do not own this hostel'
        USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_recorded_by IS NULL OR p_recorded_by != v_caller_uid THEN
      RAISE EXCEPTION 'Unauthorized: recorded_by does not match authenticated caller'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  IF p_recorded_by IS NULL OR p_recorded_by != v_meter.owner_id THEN
    RAISE EXCEPTION 'Unauthorized: Invalid recorded_by identity'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF v_meter.status != 'active' THEN
    RAISE EXCEPTION 'Cannot record reading for inactive meter';
  END IF;

  -- Lock parent room row deterministically before acquiring timestamp/segment locks
  PERFORM 1 FROM public.rooms r WHERE r.id = v_meter.room_id FOR UPDATE;

  IF p_reason IN ('occupancy_change', 'month_end') THEN
    SELECT
      bs.id,
      bs.hostel_id,
      bs.room_id,
      bs.start_reading_id,
      bs.rate_per_unit,
      bs.occupant_count,
      bs.segment_type,
      bs.start_date,
      bs.billing_month
    INTO v_open_seg
    FROM public.billing_segments bs
    WHERE bs.room_id = v_meter.room_id
      AND bs.end_date IS NULL
    ORDER BY bs.start_date DESC
    LIMIT 1
    FOR UPDATE OF bs;

    v_has_open_seg := FOUND;  -- FIX: capture whether an open segment was found
  END IF;

  -- 2. Evaluate wall-clock timestamp AFTER acquiring locks, check duplicates & 1-2ms boundaries
  v_reading_ts := COALESCE(p_reading_timestamp, clock_timestamp());

  SELECT mr.id, mr.reading_value, mr.reading_timestamp
  INTO v_prev_reading
  FROM public.meter_readings mr
  WHERE mr.meter_id = p_meter_id
  ORDER BY mr.reading_timestamp DESC, mr.created_at DESC
  LIMIT 1;

  IF FOUND THEN
    IF p_reading_value < v_prev_reading.reading_value THEN
      RAISE EXCEPTION 'Reading value % is less than previous reading %',
        p_reading_value, v_prev_reading.reading_value
        USING ERRCODE = 'check_violation';
    END IF;

    IF p_reading_value = v_prev_reading.reading_value
       AND ABS(EXTRACT(EPOCH FROM (v_reading_ts - v_prev_reading.reading_timestamp))) <= 60 THEN
      RAISE EXCEPTION 'Duplicate reading detected within 60 seconds. Previous reading recorded at %',
        v_prev_reading.reading_timestamp;
    END IF;

    IF p_reading_timestamp IS NOT NULL AND v_reading_ts < v_prev_reading.reading_timestamp THEN
      RAISE EXCEPTION 'Reading timestamp % is before previous reading timestamp %',
        v_reading_ts, v_prev_reading.reading_timestamp
        USING ERRCODE = 'check_violation';
    END IF;

    IF p_reading_timestamp IS NULL AND v_reading_ts <= v_prev_reading.reading_timestamp THEN
      v_reading_ts := v_prev_reading.reading_timestamp + INTERVAL '1 millisecond';
    END IF;
  END IF;

  -- FIX: use v_has_open_seg instead of v_open_seg.id IS NOT NULL
  IF v_has_open_seg THEN
    IF p_reading_timestamp IS NOT NULL AND v_reading_ts < v_open_seg.start_date THEN
      RAISE EXCEPTION 'Invalid segment closure: end_timestamp (%) is before segment start_date (%)',
        v_reading_ts, v_open_seg.start_date;
    END IF;

    IF p_reading_timestamp IS NULL AND v_reading_ts <= v_open_seg.start_date THEN
      v_reading_ts := v_open_seg.start_date + INTERVAL '1 millisecond';
    END IF;
  END IF;

  -- 3. Insert meter reading (trg_validate_meter_reading_value executes inside this search_path)
  INSERT INTO public.meter_readings (
    meter_id,
    room_id,
    hostel_id,
    reading_value,
    reading_timestamp,
    recorded_by,
    reason,
    notes
  ) VALUES (
    p_meter_id,
    v_meter.room_id,
    v_meter.hostel_id,
    p_reading_value,
    v_reading_ts,
    p_recorded_by,
    p_reason,
    p_notes
  )
  RETURNING id INTO v_reading_id;

  -- 4. Segment creation / closure inside the exact same transaction
  IF p_reason = 'initial' THEN
    SELECT COUNT(DISTINCT ra.student_id)
    INTO v_occupant_count
    FROM public.room_allocations ra
    WHERE ra.room_id = v_meter.room_id
      AND ra.active = TRUE
      AND (ra.end_date IS NULL OR ra.end_date >= (v_reading_ts AT TIME ZONE 'UTC')::DATE);

    IF v_occupant_count > 0 AND NOT EXISTS (
      SELECT 1 FROM public.billing_segments bs WHERE bs.room_id = v_meter.room_id AND bs.end_date IS NULL
    ) THEN
      SELECT erh.rate_per_unit
      INTO v_rate_per_unit
      FROM public.electricity_rate_history erh
      WHERE erh.hostel_id = v_meter.hostel_id
        AND erh.effective_from <= v_reading_ts
      ORDER BY erh.effective_from DESC
      LIMIT 1;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'No electricity rate found for hostel % effective at %',
          v_meter.hostel_id, v_reading_ts;
      END IF;

      v_billing_month := to_char(v_reading_ts AT TIME ZONE 'UTC', 'YYYY-MM');

      INSERT INTO public.billing_segments (
        hostel_id,
        room_id,
        meter_id,
        start_reading_id,
        start_date,
        rate_per_unit,
        occupant_count,
        segment_type,
        billing_month
      ) VALUES (
        v_meter.hostel_id,
        v_meter.room_id,
        p_meter_id,
        v_reading_id,
        v_reading_ts,
        v_rate_per_unit,
        v_occupant_count,
        'occupied',
        v_billing_month
      )
      RETURNING id INTO v_new_segment_id;

      INSERT INTO public.segment_occupants (
        segment_id,
        student_id,
        allocation_id,
        student_name,
        student_email
      )
      SELECT DISTINCT ON (ra.student_id)
        v_new_segment_id,
        ra.student_id,
        ra.id,
        COALESCE(ra.student_name, p.full_name, 'Unknown'),
        COALESCE(ra.student_email, p.email)
      FROM public.room_allocations ra
      LEFT JOIN public.students s ON s.id = ra.student_id
      LEFT JOIN public.profiles p ON p.id = s.profile_id
      WHERE ra.room_id = v_meter.room_id
        AND ra.active = TRUE
        AND (ra.end_date IS NULL OR ra.end_date >= (v_reading_ts AT TIME ZONE 'UTC')::DATE)
      ORDER BY ra.student_id ASC, ra.created_at DESC;

      v_segments_affected := array_append(v_segments_affected, v_new_segment_id);
    END IF;

  ELSIF p_reason IN ('occupancy_change', 'month_end') THEN
    -- 4a. Close locked open segment if present
    -- FIX: use v_has_open_seg instead of v_open_seg.id IS NOT NULL
    IF v_has_open_seg THEN
      SELECT mr.reading_value
      INTO v_start_reading_value
      FROM public.meter_readings mr
      WHERE mr.id = v_open_seg.start_reading_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Start reading not found for segment %', v_open_seg.id;
      END IF;

      v_consumption := p_reading_value - v_start_reading_value;
      v_total_cost_paise := ROUND(v_consumption * v_open_seg.rate_per_unit * 100)::INTEGER;

      IF v_reading_ts < v_open_seg.start_date THEN
        RAISE EXCEPTION 'Invalid segment closure: end_timestamp (%) is before segment start_date (%)',
          v_reading_ts, v_open_seg.start_date;
      ELSIF v_reading_ts = v_open_seg.start_date THEN
        v_close_end_ts := v_open_seg.start_date + INTERVAL '1 millisecond';
      ELSE
        v_close_end_ts := v_reading_ts;
      END IF;

      UPDATE public.billing_segments
      SET
        end_reading_id = v_reading_id,
        end_date = v_close_end_ts,
        consumption_units = v_consumption,
        total_cost_paise = v_total_cost_paise,
        closed_at = NOW()
      WHERE id = v_open_seg.id;

      IF v_open_seg.segment_type = 'occupied' AND v_open_seg.occupant_count > 0 THEN
        SELECT COUNT(*)
        INTO v_actual_occ
        FROM public.segment_occupants so
        WHERE so.segment_id = v_open_seg.id;

        IF v_actual_occ > 0 THEN
          v_base_charge := v_total_cost_paise / v_actual_occ;
          v_rem := v_total_cost_paise % v_actual_occ;

          FOR v_occ IN
            SELECT
              so.student_id,
              ROW_NUMBER() OVER (ORDER BY so.student_id ASC) AS rn
            FROM public.segment_occupants so
            WHERE so.segment_id = v_open_seg.id
            ORDER BY so.student_id ASC
          LOOP
            INSERT INTO public.student_electricity_charges (
              segment_id,
              student_id,
              hostel_id,
              room_id,
              billing_month,
              charge_amount_paise
            ) VALUES (
              v_open_seg.id,
              v_occ.student_id,
              v_open_seg.hostel_id,
              v_open_seg.room_id,
              v_open_seg.billing_month,
              v_base_charge + CASE WHEN v_occ.rn <= v_rem THEN 1 ELSE 0 END
            )
            ON CONFLICT (segment_id, student_id) DO NOTHING;
          END LOOP;
        END IF;
      END IF;

      v_segments_affected := array_append(v_segments_affected, v_open_seg.id);
    END IF;

    -- 4b. Open new segment strictly after closed segment end_date (1-2ms monotonic boundary)
    v_next_start_ts := CASE
      WHEN v_close_end_ts IS NOT NULL THEN GREATEST(v_reading_ts, v_close_end_ts) + INTERVAL '1 millisecond'
      ELSE v_reading_ts
    END;

    SELECT erh.rate_per_unit
    INTO v_rate_per_unit
    FROM public.electricity_rate_history erh
    WHERE erh.hostel_id = v_meter.hostel_id
      AND erh.effective_from <= v_next_start_ts
    ORDER BY erh.effective_from DESC
    LIMIT 1;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'No electricity rate found for hostel % effective at %',
        v_meter.hostel_id, v_next_start_ts;
    END IF;

    SELECT COUNT(DISTINCT ra.student_id)
    INTO v_occupant_count
    FROM public.room_allocations ra
    WHERE ra.room_id = v_meter.room_id
      AND ra.active = TRUE
      AND (ra.end_date IS NULL OR ra.end_date >= (v_next_start_ts AT TIME ZONE 'UTC')::DATE);

    v_segment_type := CASE WHEN v_occupant_count = 0 THEN 'empty'::public.segment_type ELSE 'occupied'::public.segment_type END;
    v_billing_month := to_char(v_next_start_ts AT TIME ZONE 'UTC', 'YYYY-MM');

    INSERT INTO public.billing_segments (
      hostel_id,
      room_id,
      meter_id,
      start_reading_id,
      start_date,
      rate_per_unit,
      occupant_count,
      segment_type,
      billing_month
    ) VALUES (
      v_meter.hostel_id,
      v_meter.room_id,
      p_meter_id,
      v_reading_id,
      v_next_start_ts,
      v_rate_per_unit,
      v_occupant_count,
      v_segment_type,
      v_billing_month
    )
    RETURNING id INTO v_new_segment_id;

    IF v_occupant_count > 0 THEN
      INSERT INTO public.segment_occupants (
        segment_id,
        student_id,
        allocation_id,
        student_name,
        student_email
      )
      SELECT DISTINCT ON (ra.student_id)
        v_new_segment_id,
        ra.student_id,
        ra.id,
        COALESCE(ra.student_name, p.full_name, 'Unknown'),
        COALESCE(ra.student_email, p.email)
      FROM public.room_allocations ra
      LEFT JOIN public.students s ON s.id = ra.student_id
      LEFT JOIN public.profiles p ON p.id = s.profile_id
      WHERE ra.room_id = v_meter.room_id
        AND ra.active = TRUE
        AND (ra.end_date IS NULL OR ra.end_date >= (v_next_start_ts AT TIME ZONE 'UTC')::DATE)
      ORDER BY ra.student_id ASC, ra.created_at DESC;
    END IF;

    v_segments_affected := array_append(v_segments_affected, v_new_segment_id);
  END IF;

  -- 5. Complete qualifying pending occupancy change events
  IF p_reason IN ('occupancy_change', 'month_end', 'initial') THEN
    UPDATE public.occupancy_change_events oce
    SET
      status = 'completed',
      required_reading_id = v_reading_id,
      completed_at = v_reading_ts
    WHERE oce.room_id = v_meter.room_id
      AND oce.status = 'pending_reading'
      AND (
        oce.change_timestamp <= v_reading_ts
        OR (p_reason = 'occupancy_change' AND oce.created_at <= v_reading_ts)
      );
  END IF;

  RETURN jsonb_build_object(
    'reading_id', v_reading_id,
    'segments_affected', to_jsonb(v_segments_affected),
    'reading_timestamp', v_reading_ts
  );
END;
$$;

-- Preserve existing grants exactly
REVOKE ALL ON FUNCTION public.record_meter_reading_atomic(UUID, NUMERIC, public.reading_reason, UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_meter_reading_atomic(UUID, NUMERIC, public.reading_reason, UUID, TEXT, TIMESTAMPTZ) TO authenticated, service_role;

COMMENT ON FUNCTION public.record_meter_reading_atomic(UUID, NUMERIC, public.reading_reason, UUID, TEXT, TIMESTAMPTZ) IS
  'Atomically validates and inserts a meter reading under locks using clock_timestamp(), enforces monotonic segment bounds, computes deterministic paise charges, and completes pending occupancy events. Fixed: v_has_open_seg sentinel prevents SQLSTATE 55000 on initial/manual_check paths.';


-- ============================================================================
-- SECTION 2: Create SECURITY DEFINER helper to break RLS recursion
-- ============================================================================

-- This function resolves auth.uid() -> profiles -> students -> segment_occupants
-- WITHOUT re-entering RLS on billing_segments or segment_occupants.
-- It runs as the function owner (postgres) so RLS is bypassed for the lookup.
CREATE OR REPLACE FUNCTION public.current_user_occupies_segment(p_segment_id UUID)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.segment_occupants so
    JOIN public.students s ON s.id = so.student_id
    JOIN public.profiles p ON p.id = s.profile_id
    WHERE p_segment_id IS NOT NULL
      AND auth.uid() IS NOT NULL
      AND so.segment_id = p_segment_id
      AND p.user_id = auth.uid()
  );
$$;

REVOKE ALL ON FUNCTION public.current_user_occupies_segment(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_user_occupies_segment(UUID) TO authenticated, service_role;

COMMENT ON FUNCTION public.current_user_occupies_segment(UUID) IS
  'SECURITY DEFINER helper: returns TRUE if auth.uid() is an occupant of the given billing segment. Resolves auth.uid() -> profiles -> students -> segment_occupants without re-entering RLS, breaking the circular dependency between billing_segments and segment_occupants policies.';


-- ============================================================================
-- SECTION 3: Replace students_view_own_segments policy to use the helper
-- ============================================================================

-- Drop the recursive policy
DROP POLICY IF EXISTS "students_view_own_segments" ON public.billing_segments;

-- Recreate using the SECURITY DEFINER helper (no subquery into segment_occupants)
CREATE POLICY "students_view_own_segments"
  ON public.billing_segments
  FOR SELECT
  TO authenticated
  USING (public.current_user_occupies_segment(id));


-- ============================================================================
-- SECTION 4: Reload PostgREST schema cache
-- ============================================================================

NOTIFY pgrst, 'reload schema';

COMMIT;
