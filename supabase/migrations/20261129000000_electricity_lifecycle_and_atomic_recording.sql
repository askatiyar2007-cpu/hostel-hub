-- ============================================================================
-- Migration: Electricity Lifecycle, Trigger Timestamp Fix & Atomic Recording
-- Version: 20261129000000
-- Status: UNAPPLIED LOCAL DRAFT (requires explicit authorization to apply)
-- Description:
--   1. Redefines validate_meter_reading_value() with SET search_path = '' and
--      qualified public.meter_readings so BEFORE INSERT triggers succeed when
--      invoked inside search_path-pinned SECURITY DEFINER functions.
--   2. Fixes detect_occupancy_change() to require genuinely active prior
--      allocations, observe active transitions safely, and record real-time
--      TIMESTAMPTZ values instead of DATE midnights (00:00Z).
--   3. Fixes get_meters_list() pending_reading calculation, revokes PUBLIC/anon
--      execute access, and replaces auth.uid() IS NULL with explicit role
--      verification.
--   4. Adds record_meter_reading_atomic() with lock-before-clock_timestamp()
--      duplicate protection, 1-2ms segment boundary monotonicity, single-TX
--      commit/rollback, and owner/service_role isolation.
--   5. Hardens get_month_end_pending_readings() with SET search_path = '',
--      qualified relations, service_role/admin checks, and revokes PUBLIC/anon/
--      authenticated execution.
--   6. Closes direct client writes and open-segment UPDATE exposure on
--      public.billing_segments via table/column privilege revokes plus
--      permissive and restrictive UPDATE deny policies.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. HARDEN validate_meter_reading_value() TRIGGER FUNCTION search_path
-- ============================================================================
CREATE OR REPLACE FUNCTION public.validate_meter_reading_value()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  previous_reading NUMERIC(10,2);
  previous_timestamp TIMESTAMPTZ;
BEGIN
  -- Get most recent previous reading for this meter
  SELECT reading_value, reading_timestamp
  INTO previous_reading, previous_timestamp
  FROM public.meter_readings
  WHERE meter_id = NEW.meter_id
    AND id != NEW.id
  ORDER BY reading_timestamp DESC, created_at DESC
  LIMIT 1;

  -- If this is not the first reading
  IF previous_reading IS NOT NULL THEN
    -- Validate value is not less than previous (REQ-3.3, REQ-4.3)
    IF NEW.reading_value < previous_reading THEN
      RAISE EXCEPTION 'Reading value % is less than previous reading % (recorded at %)',
        NEW.reading_value, previous_reading, previous_timestamp
        USING ERRCODE = 'check_violation';
    END IF;

    -- Validate timestamp is not before previous
    IF NEW.reading_timestamp < previous_timestamp THEN
      RAISE EXCEPTION 'Reading timestamp % is before previous reading timestamp %',
        NEW.reading_timestamp, previous_timestamp
        USING ERRCODE = 'check_violation';
    END IF;

    -- Warn if consumption exceeds 1000 units (REQ-4.8)
    IF NEW.reading_value - previous_reading > 1000 THEN
      RAISE WARNING 'High consumption detected: % units since previous reading',
        NEW.reading_value - previous_reading;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.validate_meter_reading_value() FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public.validate_meter_reading_value() IS
  'Validates meter readings are not less than previous and warns on high consumption with pinned search_path';

-- ============================================================================
-- 2. REPLACE detect_occupancy_change() TRIGGER FUNCTION
-- ============================================================================
CREATE OR REPLACE FUNCTION public.detect_occupancy_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_change_type public.occupancy_change_type;
  v_change_ts TIMESTAMPTZ;
  v_latest_reading_ts TIMESTAMPTZ;
  v_meter_exists BOOLEAN;
BEGIN
  IF TG_OP = 'INSERT'
     AND (NEW.active IS DISTINCT FROM FALSE)
     AND (NEW.active = TRUE OR NEW.status = 'active') THEN
    v_change_type := 'student_join';
  ELSIF TG_OP = 'UPDATE' AND (
    (OLD.active = TRUE AND NEW.active = FALSE)
    OR (
      (OLD.active IS DISTINCT FROM FALSE)
      AND (OLD.active = TRUE OR OLD.status = 'active')
      AND (
        (OLD.status = 'active' AND NEW.status != 'active')
        OR (NEW.end_date IS NOT NULL AND OLD.end_date IS NULL)
      )
    )
  ) THEN
    v_change_type := 'student_leave';
  ELSIF TG_OP = 'UPDATE' AND (
    (OLD.active = FALSE AND NEW.active = TRUE)
    OR (
      (NEW.active IS DISTINCT FROM FALSE)
      AND (OLD.status != 'active' AND NEW.status = 'active')
    )
  ) THEN
    v_change_type := 'student_join';
  ELSE
    RETURN NEW;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.electricity_meters em
    WHERE em.room_id = NEW.room_id
      AND em.status = 'active'
  ) INTO v_meter_exists;

  IF NOT v_meter_exists THEN
    RETURN NEW;
  END IF;

  SELECT MAX(mr.reading_timestamp)
  INTO v_latest_reading_ts
  FROM public.meter_readings mr
  WHERE mr.room_id = NEW.room_id;

  -- Always record real-time change timestamp (>= latest reading + 1ms)
  -- instead of casting DATE columns to midnight UTC.
  v_change_ts := GREATEST(
    NOW(),
    COALESCE(v_latest_reading_ts + INTERVAL '1 millisecond', NOW())
  );

  IF NOT EXISTS (
    SELECT 1
    FROM public.occupancy_change_events oce
    WHERE oce.allocation_id = NEW.id
      AND oce.change_type = v_change_type
      AND oce.status = 'pending_reading'
  ) THEN
    INSERT INTO public.occupancy_change_events (
      hostel_id,
      room_id,
      allocation_id,
      student_id,
      change_type,
      change_timestamp,
      status,
      reading_deadline
    ) VALUES (
      COALESCE(NEW.hostel_id, (SELECT r.hostel_id FROM public.rooms r WHERE r.id = NEW.room_id)),
      NEW.room_id,
      NEW.id,
      NEW.student_id,
      v_change_type,
      v_change_ts,
      'pending_reading',
      v_change_ts + INTERVAL '24 hours'
    );
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.detect_occupancy_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_detect_occupancy_change ON public.room_allocations;
CREATE TRIGGER trg_detect_occupancy_change
  AFTER INSERT OR UPDATE ON public.room_allocations
  FOR EACH ROW
  EXECUTE FUNCTION public.detect_occupancy_change();

COMMENT ON FUNCTION public.detect_occupancy_change() IS
  'Detects genuine active room allocation transitions on metered rooms with real-time timestamps';

-- ============================================================================
-- 3. UPDATE get_meters_list() PENDING READING ACCURACY & GRANTS
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_meters_list(
  p_hostel_id UUID,
  p_status TEXT DEFAULT NULL
)
RETURNS TABLE (
  id UUID,
  room_id UUID,
  room_number TEXT,
  meter_number TEXT,
  status TEXT,
  last_reading JSONB,
  open_segment_id UUID,
  pending_reading BOOLEAN
)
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
BEGIN
  IF NOT (v_is_service_role OR v_is_admin_sql) THEN
    IF v_caller_uid IS NULL OR NOT EXISTS (
      SELECT 1
      FROM public.hostels h
      WHERE h.id = p_hostel_id
        AND h.owner_id = v_caller_uid
    ) THEN
      RAISE EXCEPTION 'Unauthorized: You do not own this hostel'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  RETURN QUERY
  SELECT
    em.id,
    em.room_id,
    r.room_number,
    em.meter_number,
    em.status,
    (
      SELECT jsonb_build_object(
        'value', mr.reading_value,
        'timestamp', mr.reading_timestamp
      )
      FROM public.meter_readings mr
      WHERE mr.meter_id = em.id
      ORDER BY mr.reading_timestamp DESC, mr.created_at DESC
      LIMIT 1
    ) AS last_reading,
    (
      SELECT bs.id
      FROM public.billing_segments bs
      WHERE bs.meter_id = em.id
        AND bs.end_date IS NULL
      ORDER BY bs.start_date DESC
      LIMIT 1
    ) AS open_segment_id,
    (
      -- Only flag occupancy-change pending on active meters after an initial reading exists
      em.status = 'active'
      AND EXISTS (
        SELECT 1
        FROM public.meter_readings mr0
        WHERE mr0.meter_id = em.id
      )
      AND (
        EXISTS (
          SELECT 1
          FROM public.occupancy_change_events oce
          WHERE oce.room_id = em.room_id
            AND oce.status = 'pending_reading'
        )
        OR EXISTS (
          -- Active allocation exists that is not in the current open segment
          SELECT 1
          FROM public.room_allocations ra
          WHERE ra.room_id = em.room_id
            AND ra.active = TRUE
            AND NOT EXISTS (
              SELECT 1
              FROM public.billing_segments bs_open
              JOIN public.segment_occupants so ON so.segment_id = bs_open.id
              WHERE bs_open.room_id = em.room_id
                AND bs_open.meter_id = em.id
                AND bs_open.end_date IS NULL
                AND so.allocation_id = ra.id
            )
        )
        OR EXISTS (
          -- Open segment occupant is no longer an active allocation
          SELECT 1
          FROM public.billing_segments bs_open
          JOIN public.segment_occupants so ON so.segment_id = bs_open.id
          WHERE bs_open.room_id = em.room_id
            AND bs_open.meter_id = em.id
            AND bs_open.end_date IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM public.room_allocations ra
              WHERE ra.id = so.allocation_id
                AND ra.room_id = em.room_id
                AND ra.active = TRUE
            )
        )
      )
    ) AS pending_reading
  FROM public.electricity_meters em
  JOIN public.rooms r ON em.room_id = r.id
  WHERE em.hostel_id = p_hostel_id
    AND (p_status IS NULL OR em.status = p_status)
    AND (
      v_is_service_role
      OR v_is_admin_sql
      OR (
        v_caller_uid IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM public.hostels h
          WHERE h.id = em.hostel_id
            AND h.owner_id = v_caller_uid
        )
      )
    )
  ORDER BY r.room_number;
END;
$$;

REVOKE ALL ON FUNCTION public.get_meters_list(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_meters_list(UUID, TEXT) TO authenticated, service_role;

COMMENT ON FUNCTION public.get_meters_list(UUID, TEXT) IS
  'Lists electricity meters with authoritative pending_reading status, owner RLS enforcement, and service_role isolation';

-- ============================================================================
-- 4. ATOMIC METER READING & SEGMENT TRANSITION RPC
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

  IF v_open_seg.id IS NOT NULL THEN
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
    IF v_open_seg.id IS NOT NULL THEN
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

REVOKE ALL ON FUNCTION public.record_meter_reading_atomic(UUID, NUMERIC, public.reading_reason, UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_meter_reading_atomic(UUID, NUMERIC, public.reading_reason, UUID, TEXT, TIMESTAMPTZ) TO authenticated, service_role;

COMMENT ON FUNCTION public.record_meter_reading_atomic(UUID, NUMERIC, public.reading_reason, UUID, TEXT, TIMESTAMPTZ) IS
  'Atomically validates and inserts a meter reading under locks using clock_timestamp(), enforces monotonic segment bounds, computes deterministic paise charges, and completes pending occupancy events';

-- ============================================================================
-- 5. HARDEN get_month_end_pending_readings() SERVICE-ROLE ISOLATION
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_month_end_pending_readings(
  p_hostel_id UUID
)
RETURNS TABLE (
  room_id UUID,
  room_number TEXT,
  meter_id UUID,
  meter_number TEXT,
  deadline TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_uid UUID := auth.uid();
  v_jwt_role TEXT := COALESCE(
    NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
    CASE
      WHEN pg_catalog.left(pg_catalog.ltrim(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), 1) = '{'
      THEN NULLIF(pg_catalog.current_setting('request.jwt.claims', true)::jsonb ->> 'role', '')
      ELSE NULL
    END
  );
  v_active_role TEXT := NULLIF(COALESCE(NULLIF(pg_catalog.current_setting('role', true), ''), 'none'), 'none');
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
  v_current_month_start TIMESTAMPTZ;
  v_current_month_end TIMESTAMPTZ;
BEGIN
  IF NOT (v_is_service_role OR v_is_admin_sql) THEN
    RAISE EXCEPTION 'Unauthorized: service_role required'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_current_month_start := pg_catalog.date_trunc('month', pg_catalog.now());
  v_current_month_end := pg_catalog.date_trunc('month', pg_catalog.now()) + INTERVAL '1 month';

  RETURN QUERY
  SELECT
    em.room_id,
    r.room_number,
    em.id AS meter_id,
    em.meter_number,
    v_current_month_end AS deadline
  FROM public.electricity_meters em
  INNER JOIN public.rooms r ON em.room_id = r.id
  WHERE em.hostel_id = p_hostel_id
    AND em.status = 'active'
    AND NOT EXISTS (
      SELECT 1
      FROM public.meter_readings mr
      WHERE mr.meter_id = em.id
        AND mr.reason = 'month_end'::public.reading_reason
        AND mr.reading_timestamp >= v_current_month_start
        AND mr.reading_timestamp < v_current_month_end
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.occupancy_change_events oce
      WHERE oce.room_id = em.room_id
        AND oce.status = 'pending_reading'
    )
  ORDER BY r.room_number;
END;
$$;

REVOKE ALL ON FUNCTION public.get_month_end_pending_readings(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_month_end_pending_readings(UUID) TO service_role;

COMMENT ON FUNCTION public.get_month_end_pending_readings(UUID) IS
  'Lists active meters awaiting month-end readings; restricted to service_role and privileged DB admins with pinned search_path';

-- ============================================================================
-- 6. CLOSE DIRECT CLIENT WRITES & OPEN-SEGMENT UPDATES ON public.billing_segments
-- ============================================================================
REVOKE ALL PRIVILEGES ON TABLE public.billing_segments FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.billing_segments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.billing_segments TO authenticated;

DO $$
DECLARE
  v_col RECORD;
  v_pol RECORD;
BEGIN
  FOR v_col IN (
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'billing_segments'
  ) LOOP
    EXECUTE pg_catalog.format(
      'REVOKE INSERT (%I), UPDATE (%I), REFERENCES (%I) ON TABLE public.billing_segments FROM PUBLIC, anon, authenticated',
      v_col.column_name, v_col.column_name, v_col.column_name
    );
    EXECUTE pg_catalog.format(
      'REVOKE SELECT (%I) ON TABLE public.billing_segments FROM PUBLIC, anon',
      v_col.column_name
    );
  END LOOP;

  -- Drop all pre-existing UPDATE policies so no permissive UPDATE policy survives
  FOR v_pol IN (
    SELECT policyname
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'billing_segments'
      AND cmd = 'UPDATE'
  ) LOOP
    EXECUTE pg_catalog.format('DROP POLICY IF EXISTS %I ON public.billing_segments', v_pol.policyname);
  END LOOP;
END $$;

GRANT ALL PRIVILEGES ON TABLE public.billing_segments TO service_role;

CREATE POLICY "prevent_closed_segment_updates"
  ON public.billing_segments
  FOR UPDATE
  TO authenticated
  USING (FALSE)
  WITH CHECK (FALSE);

CREATE POLICY "deny_direct_segment_updates"
  ON public.billing_segments
  AS RESTRICTIVE
  FOR UPDATE
  TO PUBLIC
  USING (FALSE)
  WITH CHECK (FALSE);

NOTIFY pgrst, 'reload schema';

COMMIT;
