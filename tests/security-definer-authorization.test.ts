import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const OWNER_A_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const OWNER_B_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const STUDENT_A_USER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const STUDENT_A_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const HOSTEL_A_ID = '11111111-1111-1111-1111-111111111111';
const HOSTEL_B_ID = '22222222-2222-2222-2222-222222222222';
const METER_A_ID = '33333333-3333-3333-3333-333333333333';
const SEG_A_OPEN_ID = '44444444-4444-4444-4444-444444444444';
const SEG_B_OPEN_ID = '55555555-5555-5555-5555-555555555555';

const BILLING_SEGMENTS_COLUMNS = [
  'id',
  'hostel_id',
  'room_id',
  'meter_id',
  'start_reading_id',
  'end_reading_id',
  'start_date',
  'end_date',
  'consumption_units',
  'rate_per_unit',
  'total_cost_paise',
  'occupant_count',
  'segment_type',
  'billing_month',
  'created_at',
  'closed_at',
] as const;

type BillingSegmentColumn = (typeof BILLING_SEGMENTS_COLUMNS)[number];

interface SecurityDefinerContext {
  pgGrantRole: 'anon' | 'authenticated' | 'service_role' | 'postgres' | 'supabase_admin';
  sessionUser: 'authenticator' | 'postgres' | 'supabase_admin';
  currentUserInsideSecurityDefiner: 'postgres';
  activeRoleGuc: string | null;
  jwtClaimRole: string | null;
  jwtClaimsJson: string | null;
  authUid: string | null;
}

const HOSTELS = [
  { id: HOSTEL_A_ID, owner_id: OWNER_A_ID, name: 'Hostel A' },
  { id: HOSTEL_B_ID, owner_id: OWNER_B_ID, name: 'Hostel B' },
];

const METERS = [
  { id: METER_A_ID, hostel_id: HOSTEL_A_ID, room_id: 'room-a-1', room_number: '101', meter_number: 'MTR-A1', status: 'active' },
];

const BILLING_SEGMENTS_ROWS = [
  {
    id: SEG_A_OPEN_ID,
    hostel_id: HOSTEL_A_ID,
    room_id: 'room-a-1',
    meter_id: METER_A_ID,
    rate_per_unit: 10.5,
    end_date: null as string | null,
    occupant_student_ids: [STUDENT_A_ID],
  },
  {
    id: SEG_B_OPEN_ID,
    hostel_id: HOSTEL_B_ID,
    room_id: 'room-b-1',
    meter_id: 'meter-b-1',
    rate_per_unit: 9.0,
    end_date: null as string | null,
    occupant_student_ids: [] as string[],
  },
];

function evaluateAuthModel(
  ctx: SecurityDefinerContext,
  grants: { anon: boolean; authenticated: boolean; serviceRole: boolean } = {
    anon: false,
    authenticated: true,
    serviceRole: true,
  }
) {
  const isDbSuperuser = ctx.pgGrantRole === 'postgres' || ctx.pgGrantRole === 'supabase_admin';

  const hasExecuteGrant =
    isDbSuperuser ||
    (ctx.pgGrantRole === 'authenticated' && grants.authenticated) ||
    (ctx.pgGrantRole === 'service_role' && grants.serviceRole) ||
    (ctx.pgGrantRole === 'anon' && grants.anon);

  if (!hasExecuteGrant) {
    return { allowedExecute: false as const, isServiceRole: false, isAdminSql: false };
  }

  let parsedClaimsRole: string | null = null;
  if (ctx.jwtClaimsJson && ctx.jwtClaimsJson.trimStart().startsWith('{')) {
    const parsed = JSON.parse(ctx.jwtClaimsJson) as { role?: unknown };
    parsedClaimsRole = typeof parsed.role === 'string' && parsed.role ? parsed.role : null;
  }

  const jwtRole = ctx.jwtClaimRole || parsedClaimsRole || null;
  const activeRole = ctx.activeRoleGuc && ctx.activeRoleGuc !== 'none' ? ctx.activeRoleGuc : null;
  const fallbackAuthRole = jwtRole ?? ctx.currentUserInsideSecurityDefiner;

  const isServiceRole =
    jwtRole === 'service_role' ||
    fallbackAuthRole === 'service_role' ||
    activeRole === 'service_role';

  const isAdminSql =
    (ctx.sessionUser === 'postgres' || ctx.sessionUser === 'supabase_admin') &&
    ctx.authUid === null &&
    jwtRole === null &&
    !['anon', 'authenticated', 'authenticator'].includes(activeRole ?? '');

  return { allowedExecute: true as const, isServiceRole, isAdminSql };
}

function simulateGetMetersList(ctx: SecurityDefinerContext, hostelId: string) {
  const auth = evaluateAuthModel(ctx);
  if (!auth.allowedExecute) {
    return { status: 403 as const, code: '42501', error: 'permission denied for function get_meters_list', rows: [] };
  }

  if (!auth.isServiceRole && !auth.isAdminSql) {
    const ownsHostel =
      ctx.authUid !== null && HOSTELS.some((h) => h.id === hostelId && h.owner_id === ctx.authUid);
    if (!ownsHostel) {
      return { status: 403 as const, code: '42501', error: 'Unauthorized: You do not own this hostel', rows: [] };
    }
  }

  const rows = METERS.filter((m) => m.hostel_id === hostelId);
  return { status: 200 as const, rows };
}

function simulateRecordMeterReadingAtomic(
  ctx: SecurityDefinerContext,
  meterId: string,
  recordedBy: string | null
) {
  const auth = evaluateAuthModel(ctx);
  if (!auth.allowedExecute) {
    return {
      status: 403 as const,
      code: '42501',
      error: 'permission denied for function record_meter_reading_atomic',
    };
  }

  if (!auth.isServiceRole && !auth.isAdminSql && ctx.authUid === null) {
    return { status: 403 as const, code: '42501', error: 'Unauthorized: Authentication required' };
  }

  const meter = METERS.find((m) => m.id === meterId);
  if (!meter) {
    return { status: 404 as const, error: `Meter not found: ${meterId}` };
  }
  const hostel = HOSTELS.find((h) => h.id === meter.hostel_id)!;

  if (!auth.isServiceRole && !auth.isAdminSql) {
    if (ctx.authUid === null || hostel.owner_id !== ctx.authUid) {
      return { status: 403 as const, code: '42501', error: 'Unauthorized: You do not own this hostel' };
    }
    if (!recordedBy || recordedBy !== ctx.authUid) {
      return {
        status: 403 as const,
        code: '42501',
        error: 'Unauthorized: recorded_by does not match authenticated caller',
      };
    }
  }

  if (!recordedBy || recordedBy !== hostel.owner_id) {
    return { status: 403 as const, code: '42501', error: 'Unauthorized: Invalid recorded_by identity' };
  }

  return { status: 200 as const, readingId: 'reading-ok-1' };
}

function simulateGetMonthEndPendingReadings(ctx: SecurityDefinerContext, hostelId: string) {
  // Migration Section 5: REVOKE ALL ... FROM PUBLIC, anon, authenticated; GRANT EXECUTE ... TO service_role;
  const auth = evaluateAuthModel(ctx, { anon: false, authenticated: false, serviceRole: true });
  if (!auth.allowedExecute) {
    return {
      status: 403 as const,
      code: '42501',
      error: 'permission denied for function get_month_end_pending_readings',
      rows: [],
    };
  }

  if (!auth.isServiceRole && !auth.isAdminSql) {
    return {
      status: 403 as const,
      code: '42501',
      error: 'Unauthorized: service_role required',
      rows: [],
    };
  }

  const rows = METERS.filter((m) => m.hostel_id === hostelId && m.status === 'active').map((m) => ({
    room_id: m.room_id,
    room_number: m.room_number,
    meter_id: m.id,
    meter_number: m.meter_number,
    deadline: '2026-12-01T00:00:00.000Z',
  }));
  return { status: 200 as const, rows };
}

type TableOp = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';

function getBillingSegmentsGrants(role: SecurityDefinerContext['pgGrantRole']) {
  const bypassRls = role === 'postgres' || role === 'service_role' || role === 'supabase_admin';
  if (bypassRls) {
    return {
      bypassRls: true,
      table: { SELECT: true, INSERT: true, UPDATE: true, DELETE: true },
      columns: Object.fromEntries(
        BILLING_SEGMENTS_COLUMNS.map((c) => [c, { SELECT: true, INSERT: true, UPDATE: true, REFERENCES: true }])
      ) as Record<BillingSegmentColumn, { SELECT: boolean; INSERT: boolean; UPDATE: boolean; REFERENCES: boolean }>,
    };
  }
  if (role === 'authenticated') {
    // Migration Section 6: REVOKE ALL + REVOKE INSERT/UPDATE/DELETE + GRANT SELECT TO authenticated + column revokes
    return {
      bypassRls: false,
      table: { SELECT: true, INSERT: false, UPDATE: false, DELETE: false },
      columns: Object.fromEntries(
        BILLING_SEGMENTS_COLUMNS.map((c) => [c, { SELECT: true, INSERT: false, UPDATE: false, REFERENCES: false }])
      ) as Record<BillingSegmentColumn, { SELECT: boolean; INSERT: boolean; UPDATE: boolean; REFERENCES: boolean }>,
    };
  }
  // anon / PUBLIC: zero table or column privileges
  return {
    bypassRls: false,
    table: { SELECT: false, INSERT: false, UPDATE: false, DELETE: false },
    columns: Object.fromEntries(
      BILLING_SEGMENTS_COLUMNS.map((c) => [c, { SELECT: false, INSERT: false, UPDATE: false, REFERENCES: false }])
    ) as Record<BillingSegmentColumn, { SELECT: boolean; INSERT: boolean; UPDATE: boolean; REFERENCES: boolean }>,
  };
}

function simulateBillingSegmentsAccess(
  role: SecurityDefinerContext['pgGrantRole'],
  userId: string | null,
  op: TableOp,
  opts: {
    targetColumn?: BillingSegmentColumn;
    whereSegmentId?: string;
    extraPermissiveUpdatePolicyPresent?: boolean;
  } = {}
) {
  const privs = getBillingSegmentsGrants(role);

  // 1. Table privilege gate
  if (!privs.table[op]) {
    return { status: 403 as const, code: '42501', layer: 'table_privilege', rows: [] };
  }

  // 2. Column privilege gate (PostgreSQL enforces SELECT, INSERT, UPDATE, REFERENCES per column)
  const col = opts.targetColumn ?? 'rate_per_unit';
  if (op === 'SELECT' && !privs.columns[col].SELECT) {
    return { status: 403 as const, code: '42501', layer: 'column_privilege', rows: [] };
  }
  if (op === 'INSERT' && !privs.columns[col].INSERT) {
    return { status: 403 as const, code: '42501', layer: 'column_privilege', rows: [] };
  }
  if (op === 'UPDATE' && !privs.columns[col].UPDATE) {
    return { status: 403 as const, code: '42501', layer: 'column_privilege', rows: [] };
  }

  if (privs.bypassRls) {
    const matched = opts.whereSegmentId
      ? BILLING_SEGMENTS_ROWS.filter((r) => r.id === opts.whereSegmentId)
      : BILLING_SEGMENTS_ROWS;
    return { status: 200 as const, layer: 'bypassrls', rows: matched };
  }

  // 3. RLS evaluation for non-bypassrls callers (authenticated)
  const studentIdForUser = userId === STUDENT_A_USER_ID ? STUDENT_A_ID : null;
  const visibleViaSelectRls = (r: (typeof BILLING_SEGMENTS_ROWS)[number]) => {
    const ownsHostel = userId !== null && HOSTELS.some((h) => h.id === r.hostel_id && h.owner_id === userId);
    const isOccupantStudent = studentIdForUser !== null && r.occupant_student_ids.includes(studentIdForUser);
    return ownsHostel || isOccupantStudent;
  };

  if (op === 'SELECT') {
    const scoped = BILLING_SEGMENTS_ROWS.filter(
      (r) => (!opts.whereSegmentId || r.id === opts.whereSegmentId) && visibleViaSelectRls(r)
    );
    return { status: 200 as const, layer: 'rls_select', rows: scoped };
  }

  if (op === 'UPDATE') {
    const permissivePass = opts.extraPermissiveUpdatePolicyPresent === true;
    const restrictivePass = false; // deny_direct_segment_updates AS RESTRICTIVE FOR UPDATE TO PUBLIC USING(FALSE) WITH CHECK(FALSE)
    if (!(permissivePass && restrictivePass)) {
      return { status: 403 as const, code: '42501', layer: 'rls_restrictive_update', rows: [] };
    }
  }

  return { status: 403 as const, code: '42501', layer: 'rls_denied', rows: [] };
}

let mockRouteUserId: string | null = OWNER_B_ID;
const mockRpc = vi.fn();
const mockAuthRpc = vi.fn();
const mockFromServer = vi.fn();
const mockFromAuth = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => ({
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: mockRouteUserId ? { id: mockRouteUserId } : null },
        error: mockRouteUserId ? null : new Error('Unauthorized'),
      })),
    },
    from: (...args: unknown[]) => mockFromAuth(...args),
    rpc: (...args: unknown[]) => mockAuthRpc(...args),
  })),
  supabaseServer: {
    from: (...args: unknown[]) => mockFromServer(...args),
    rpc: (...args: unknown[]) => mockRpc(...args),
  },
}));

describe('SECURITY DEFINER & Residual Electricity Hardening Verification', () => {
  const migrationPath = path.resolve(
    process.cwd(),
    'supabase/migrations/20261129000000_electricity_lifecycle_and_atomic_recording.sql'
  );
  const sql = fs.readFileSync(migrationPath, 'utf8');
  const origCronSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    mockRouteUserId = OWNER_B_ID;
  });

  afterEach(() => {
    if (origCronSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = origCronSecret;
    }
  });

  it('hardens get_meters_list, record_meter_reading_atomic, get_month_end_pending_readings, and billing_segments (Static SQL)', () => {
    // No current_user inside SECURITY DEFINER
    expect(sql).not.toMatch(/\bcurrent_user\b/i);

    // Caller identity checks across RPCs
    expect(sql).toMatch(/v_caller_uid\s+UUID\s*:=\s*auth\.uid\(\)/i);
    expect(sql).toMatch(/current_setting\('request\.jwt\.claim\.role',\s*true\)/i);
    expect(sql).toMatch(/current_setting\('request\.jwt\.claims',\s*true\)/i);
    expect(sql).toMatch(/v_active_role\s+TEXT\s*:=[\s\S]*?current_setting\('role',\s*true\)/i);
    expect(sql).toMatch(
      /v_is_admin_sql\s+BOOLEAN\s*:=\s*\(\s*session_user\s+IN\s*\('postgres',\s*'supabase_admin'\)\s*AND\s+v_caller_uid\s+IS\s+NULL\s*AND\s+v_jwt_role\s+IS\s+NULL/i
    );

    // Original 4 function ACLs
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.validate_meter_reading_value\(\) FROM PUBLIC, anon, authenticated;/i);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.detect_occupancy_change\(\) FROM PUBLIC, anon, authenticated;/i);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.get_meters_list\(UUID, TEXT\) FROM PUBLIC, anon;/i);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.get_meters_list\(UUID, TEXT\) TO authenticated, service_role;/i);
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.record_meter_reading_atomic\(UUID, NUMERIC, public\.reading_reason, UUID, TEXT, TIMESTAMPTZ\) FROM PUBLIC, anon;/i
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.record_meter_reading_atomic\(UUID, NUMERIC, public\.reading_reason, UUID, TEXT, TIMESTAMPTZ\) TO authenticated, service_role;/i
    );

    // Section 5: get_month_end_pending_readings() pinned search_path = '', qualified relations, service_role only
    const pendingFnMatch = sql.match(
      /CREATE OR REPLACE FUNCTION public\.get_month_end_pending_readings[\s\S]*?\$\$;[\s\S]*?COMMENT ON FUNCTION public\.get_month_end_pending_readings[\s\S]*?;/i
    );
    expect(pendingFnMatch).not.toBeNull();
    const pendingFnSql = pendingFnMatch![0];
    expect(pendingFnSql).toMatch(/SECURITY DEFINER/i);
    expect(pendingFnSql).toMatch(/SET search_path = ''/i);
    expect(pendingFnSql).toMatch(/FROM public\.electricity_meters em/i);
    expect(pendingFnSql).toMatch(/JOIN public\.rooms r/i);
    expect(pendingFnSql).toMatch(/FROM public\.meter_readings mr/i);
    expect(pendingFnSql).toMatch(/FROM public\.occupancy_change_events oce/i);
    expect(pendingFnSql).toMatch(/pg_catalog\.date_trunc/i);
    expect(pendingFnSql).toMatch(/pg_catalog\.now/i);
    expect(pendingFnSql).toMatch(/pg_catalog\.current_setting/i);
    expect(pendingFnSql).toMatch(/IF NOT \(v_is_service_role OR v_is_admin_sql\)/i);
    expect(pendingFnSql).toMatch(/REVOKE ALL ON FUNCTION public\.get_month_end_pending_readings\(UUID\) FROM PUBLIC, anon, authenticated;/i);
    expect(pendingFnSql).toMatch(/GRANT EXECUTE ON FUNCTION public\.get_month_end_pending_readings\(UUID\) TO service_role;/i);

    // Section 6: billing_segments table + column write revokes + UPDATE permissive/restrictive deny policies
    expect(sql).toMatch(/REVOKE ALL PRIVILEGES ON TABLE public\.billing_segments FROM PUBLIC, anon, authenticated;/i);
    expect(sql).toMatch(/REVOKE INSERT, UPDATE, DELETE ON TABLE public\.billing_segments FROM PUBLIC, anon, authenticated;/i);
    expect(sql).toMatch(/GRANT SELECT ON TABLE public\.billing_segments TO authenticated;/i);
    expect(sql).toMatch(/GRANT ALL PRIVILEGES ON TABLE public\.billing_segments TO service_role;/i);
    expect(sql).toMatch(
      /REVOKE INSERT \(%I\), UPDATE \(%I\), REFERENCES \(%I\) ON TABLE public\.billing_segments FROM PUBLIC, anon, authenticated/i
    );
    expect(sql).toMatch(/REVOKE SELECT \(%I\) ON TABLE public\.billing_segments FROM PUBLIC, anon/i);
    expect(sql).toMatch(/tablename = 'billing_segments'[\s\S]*?cmd = 'UPDATE'/i);
    expect(sql).toMatch(
      /CREATE POLICY "prevent_closed_segment_updates"\s+ON public\.billing_segments\s+FOR UPDATE\s+TO authenticated\s+USING \(FALSE\)\s+WITH CHECK \(FALSE\);/i
    );
    expect(sql).toMatch(
      /CREATE POLICY "deny_direct_segment_updates"\s+ON public\.billing_segments\s+AS RESTRICTIVE\s+FOR UPDATE\s+TO PUBLIC\s+USING \(FALSE\)\s+WITH CHECK \(FALSE\);/i
    );

    // Does NOT weaken SELECT policies or disable RLS
    expect(sql).not.toMatch(/DISABLE\s+ROW\s+LEVEL\s+SECURITY/i);
    expect(sql).not.toMatch(/DROP POLICY.*owners_view_own_segments/i);
    expect(sql).not.toMatch(/DROP POLICY.*students_view_own_segments/i);
  });

  it('enforces the full 6-caller authorization matrix for get_meters_list() and record_meter_reading_atomic() (local simulation)', () => {
    const anonCtx: SecurityDefinerContext = {
      pgGrantRole: 'anon',
      sessionUser: 'authenticator',
      currentUserInsideSecurityDefiner: 'postgres',
      activeRoleGuc: 'anon',
      jwtClaimRole: 'anon',
      jwtClaimsJson: '{"role":"anon"}',
      authUid: null,
    };
    const ownerACtx: SecurityDefinerContext = {
      pgGrantRole: 'authenticated',
      sessionUser: 'authenticator',
      currentUserInsideSecurityDefiner: 'postgres',
      activeRoleGuc: 'authenticated',
      jwtClaimRole: 'authenticated',
      jwtClaimsJson: `{"role":"authenticated","sub":"${OWNER_A_ID}"}`,
      authUid: OWNER_A_ID,
    };
    const ownerBCtx: SecurityDefinerContext = {
      pgGrantRole: 'authenticated',
      sessionUser: 'authenticator',
      currentUserInsideSecurityDefiner: 'postgres',
      activeRoleGuc: 'authenticated',
      jwtClaimRole: 'authenticated',
      jwtClaimsJson: `{"role":"authenticated","sub":"${OWNER_B_ID}"}`,
      authUid: OWNER_B_ID,
    };
    const serviceRoleCtx: SecurityDefinerContext = {
      pgGrantRole: 'service_role',
      sessionUser: 'authenticator',
      currentUserInsideSecurityDefiner: 'postgres',
      activeRoleGuc: 'service_role',
      jwtClaimRole: 'service_role',
      jwtClaimsJson: '{"role":"service_role"}',
      authUid: null,
    };
    const postgresAdminCtx: SecurityDefinerContext = {
      pgGrantRole: 'postgres',
      sessionUser: 'postgres',
      currentUserInsideSecurityDefiner: 'postgres',
      activeRoleGuc: 'none',
      jwtClaimRole: null,
      jwtClaimsJson: null,
      authUid: null,
    };
    const adminImpersonatingOwnerBCtx: SecurityDefinerContext = {
      pgGrantRole: 'authenticated',
      sessionUser: 'postgres',
      currentUserInsideSecurityDefiner: 'postgres',
      activeRoleGuc: 'authenticated',
      jwtClaimRole: 'authenticated',
      jwtClaimsJson: null,
      authUid: OWNER_B_ID,
    };

    // 1. anon
    expect(simulateGetMetersList(anonCtx, HOSTEL_A_ID)).toMatchObject({ status: 403, code: '42501', rows: [] });
    expect(simulateRecordMeterReadingAtomic(anonCtx, METER_A_ID, OWNER_A_ID)).toMatchObject({ status: 403, code: '42501' });

    // 2. Owner A -> Hostel A / Meter A
    expect(simulateGetMetersList(ownerACtx, HOSTEL_A_ID)).toMatchObject({ status: 200 });
    expect(simulateRecordMeterReadingAtomic(ownerACtx, METER_A_ID, OWNER_A_ID)).toMatchObject({ status: 200 });

    // 3. Owner A -> Hostel B
    expect(simulateGetMetersList(ownerACtx, HOSTEL_B_ID)).toMatchObject({ status: 403, code: '42501', rows: [] });

    // 4. Owner B -> Meter A (even spoofing p_recorded_by = OWNER_A_ID)
    expect(simulateRecordMeterReadingAtomic(ownerBCtx, METER_A_ID, OWNER_A_ID)).toMatchObject({ status: 403, code: '42501' });
    expect(simulateRecordMeterReadingAtomic(ownerBCtx, METER_A_ID, OWNER_B_ID)).toMatchObject({ status: 403, code: '42501' });

    // 5. service_role
    expect(simulateGetMetersList(serviceRoleCtx, HOSTEL_A_ID)).toMatchObject({ status: 200 });
    expect(simulateRecordMeterReadingAtomic(serviceRoleCtx, METER_A_ID, OWNER_A_ID)).toMatchObject({ status: 200 });
    expect(simulateRecordMeterReadingAtomic(serviceRoleCtx, METER_A_ID, OWNER_B_ID)).toMatchObject({ status: 403, code: '42501' });

    // 6. postgres admin direct vs SET LOCAL ROLE authenticated
    expect(simulateGetMetersList(postgresAdminCtx, HOSTEL_A_ID)).toMatchObject({ status: 200 });
    expect(simulateRecordMeterReadingAtomic(postgresAdminCtx, METER_A_ID, OWNER_A_ID)).toMatchObject({ status: 200 });
    expect(simulateGetMetersList(adminImpersonatingOwnerBCtx, HOSTEL_A_ID)).toMatchObject({ status: 403, code: '42501', rows: [] });
    expect(simulateRecordMeterReadingAtomic(adminImpersonatingOwnerBCtx, METER_A_ID, OWNER_A_ID)).toMatchObject({
      status: 403,
      code: '42501',
    });
  });

  it('enforces service_role-only execution on get_month_end_pending_readings() while preserving owner API and cron callers', async () => {
    const anonCtx: SecurityDefinerContext = {
      pgGrantRole: 'anon',
      sessionUser: 'authenticator',
      currentUserInsideSecurityDefiner: 'postgres',
      activeRoleGuc: 'anon',
      jwtClaimRole: 'anon',
      jwtClaimsJson: '{"role":"anon"}',
      authUid: null,
    };
    const ownerACtx: SecurityDefinerContext = {
      pgGrantRole: 'authenticated',
      sessionUser: 'authenticator',
      currentUserInsideSecurityDefiner: 'postgres',
      activeRoleGuc: 'authenticated',
      jwtClaimRole: 'authenticated',
      jwtClaimsJson: `{"role":"authenticated","sub":"${OWNER_A_ID}"}`,
      authUid: OWNER_A_ID,
    };
    const studentCtx: SecurityDefinerContext = {
      pgGrantRole: 'authenticated',
      sessionUser: 'authenticator',
      currentUserInsideSecurityDefiner: 'postgres',
      activeRoleGuc: 'authenticated',
      jwtClaimRole: 'authenticated',
      jwtClaimsJson: `{"role":"authenticated","sub":"${STUDENT_A_USER_ID}"}`,
      authUid: STUDENT_A_USER_ID,
    };
    const serviceRoleCtx: SecurityDefinerContext = {
      pgGrantRole: 'service_role',
      sessionUser: 'authenticator',
      currentUserInsideSecurityDefiner: 'postgres',
      activeRoleGuc: 'service_role',
      jwtClaimRole: 'service_role',
      jwtClaimsJson: '{"role":"service_role"}',
      authUid: null,
    };
    const adminImpersonatedCtx: SecurityDefinerContext = {
      pgGrantRole: 'authenticated',
      sessionUser: 'postgres',
      currentUserInsideSecurityDefiner: 'postgres',
      activeRoleGuc: 'authenticated',
      jwtClaimRole: null,
      jwtClaimsJson: null,
      authUid: OWNER_A_ID,
    };

    // Direct RPC matrix (simulation)
    expect(simulateGetMonthEndPendingReadings(anonCtx, HOSTEL_A_ID)).toMatchObject({ status: 403, code: '42501' });
    expect(simulateGetMonthEndPendingReadings(ownerACtx, HOSTEL_A_ID)).toMatchObject({ status: 403, code: '42501' });
    expect(simulateGetMonthEndPendingReadings(studentCtx, HOSTEL_A_ID)).toMatchObject({ status: 403, code: '42501' });
    expect(simulateGetMonthEndPendingReadings(adminImpersonatedCtx, HOSTEL_A_ID)).toMatchObject({ status: 403, code: '42501' });
    expect(simulateGetMonthEndPendingReadings(serviceRoleCtx, HOSTEL_A_ID)).toMatchObject({
      status: 200,
      rows: [expect.objectContaining({ meter_id: METER_A_ID, room_number: '101' })],
    });

    // Normal Owner API route still succeeds through supabaseServer.rpc
    const { GET: getPendingReadings } = await import('@/app/api/notifications/pending-readings/route');
    const { GET: runMonthEndCron } = await import('@/app/api/cron/month-end-reminders/route');

    mockRouteUserId = OWNER_A_ID;
    mockFromServer.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: 'prof-a', role: 'owner', user_id: OWNER_A_ID },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'hostels') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({ data: HOSTELS[0], error: null }),
              then: (resolve: (val: unknown) => void) =>
                Promise.resolve({ data: [HOSTELS[0]], error: null }).then(resolve),
            }),
          }),
        };
      }
      if (table === 'occupancy_change_events') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: async () => ({ data: [], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'notifications') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                gte: () => ({
                  limit: async () => ({ data: [], error: null }),
                }),
              }),
            }),
          }),
          insert: async () => ({ error: null }),
        };
      }
      return {};
    });

    mockRpc.mockResolvedValue({
      data: [
        {
          room_id: 'room-a-1',
          room_number: '101',
          meter_id: METER_A_ID,
          meter_number: 'MTR-A1',
          deadline: '2026-12-01T00:00:00Z',
        },
      ],
      error: null,
    });

    const ownerRes = await getPendingReadings(
      new NextRequest(`http://localhost:3000/api/notifications/pending-readings?hostel_id=${HOSTEL_A_ID}`)
    );
    expect(ownerRes.status).toBe(200);
    const ownerBody = await ownerRes.json();
    expect(ownerBody.pending_count).toBe(1);
    expect(mockRpc).toHaveBeenCalledWith('get_month_end_pending_readings', { p_hostel_id: HOSTEL_A_ID });
    expect(mockAuthRpc).not.toHaveBeenCalled();

    // Cron server-side caller remains functional
    process.env.CRON_SECRET = 'test-cron-secret';
    const badCronRes = await runMonthEndCron(
      new NextRequest('http://localhost:3000/api/cron/month-end-reminders', {
        headers: { authorization: 'Bearer wrong-secret' },
      })
    );
    expect(badCronRes.status).toBe(401);

    const cronRes = await runMonthEndCron(
      new NextRequest('http://localhost:3000/api/cron/month-end-reminders', {
        headers: { authorization: 'Bearer test-cron-secret' },
      })
    );
    expect(cronRes.status).toBe(200);
    const cronBody = await cronRes.json();
    expect(cronBody).toMatchObject({ success: true, processed: 1, notifications_created: 1 });
  });

  it('closes billing_segments table/column writes for anon and authenticated while preserving RLS SELECT and service/atomic RPC writes (local simulation)', () => {
    // Table & column privilege matrix verification across all 16 columns
    for (const col of BILLING_SEGMENTS_COLUMNS) {
      expect(simulateBillingSegmentsAccess('anon', null, 'SELECT', { targetColumn: col })).toMatchObject({
        status: 403,
        code: '42501',
      });
      expect(simulateBillingSegmentsAccess('anon', null, 'INSERT', { targetColumn: col })).toMatchObject({
        status: 403,
        code: '42501',
      });
      expect(simulateBillingSegmentsAccess('anon', null, 'UPDATE', { targetColumn: col })).toMatchObject({
        status: 403,
        code: '42501',
      });
      expect(simulateBillingSegmentsAccess('anon', null, 'DELETE', { targetColumn: col })).toMatchObject({
        status: 403,
        code: '42501',
      });

      expect(
        simulateBillingSegmentsAccess('authenticated', OWNER_A_ID, 'INSERT', { targetColumn: col })
      ).toMatchObject({ status: 403, code: '42501' });
      expect(
        simulateBillingSegmentsAccess('authenticated', OWNER_A_ID, 'UPDATE', { targetColumn: col })
      ).toMatchObject({ status: 403, code: '42501' });
      expect(
        simulateBillingSegmentsAccess('authenticated', OWNER_A_ID, 'DELETE', { targetColumn: col })
      ).toMatchObject({ status: 403, code: '42501' });
    }

    // Specific cross-tenant & student open-segment exploit attempts blocked:
    // 1) Owner B unfiltered cross-tenant PATCH
    expect(simulateBillingSegmentsAccess('authenticated', OWNER_B_ID, 'UPDATE', { targetColumn: 'rate_per_unit' })).toMatchObject({
      status: 403,
      code: '42501',
    });
    // 2) Owner B filtered PATCH on Owner A open segment
    expect(
      simulateBillingSegmentsAccess('authenticated', OWNER_B_ID, 'UPDATE', {
        targetColumn: 'rate_per_unit',
        whereSegmentId: SEG_A_OPEN_ID,
      })
    ).toMatchObject({ status: 403, code: '42501' });
    // 3) Student filtered PATCH on their own open segment (including if a stray permissive UPDATE policy existed!)
    expect(
      simulateBillingSegmentsAccess('authenticated', STUDENT_A_USER_ID, 'UPDATE', {
        targetColumn: 'rate_per_unit',
        whereSegmentId: SEG_A_OPEN_ID,
        extraPermissiveUpdatePolicyPresent: true,
      })
    ).toMatchObject({ status: 403, code: '42501' });

    // Owner and student SELECT remain preserved under RLS
    const ownerASelect = simulateBillingSegmentsAccess('authenticated', OWNER_A_ID, 'SELECT');
    expect(ownerASelect.status).toBe(200);
    expect(ownerASelect.rows.map((r) => r.id)).toEqual([SEG_A_OPEN_ID]);
    expect(
      simulateBillingSegmentsAccess('authenticated', OWNER_A_ID, 'SELECT', { whereSegmentId: SEG_B_OPEN_ID }).rows
    ).toEqual([]);

    const studentASelect = simulateBillingSegmentsAccess('authenticated', STUDENT_A_USER_ID, 'SELECT');
    expect(studentASelect.status).toBe(200);
    expect(studentASelect.rows.map((r) => r.id)).toEqual([SEG_A_OPEN_ID]);
    expect(
      simulateBillingSegmentsAccess('authenticated', STUDENT_A_USER_ID, 'SELECT', { whereSegmentId: SEG_B_OPEN_ID }).rows
    ).toEqual([]);

    // service_role and SECURITY DEFINER postgres owner (record_meter_reading_atomic) retain full writes
    for (const op of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const) {
      expect(simulateBillingSegmentsAccess('service_role', null, op)).toMatchObject({ status: 200, layer: 'bypassrls' });
      expect(simulateBillingSegmentsAccess('postgres', null, op)).toMatchObject({ status: 200, layer: 'bypassrls' });
    }
  });

  it('Next.js GET /api/meters and POST /api/readings/record reject cross-tenant owner access with 403', async () => {
    const { GET: getMeters } = await import('@/app/api/meters/route');
    const { POST: recordReading } = await import('@/app/api/readings/record/route');

    mockRouteUserId = OWNER_B_ID;
    mockFromServer.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: 'prof-b', role: 'owner', user_id: OWNER_B_ID },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'hostels') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: { id: HOSTEL_A_ID, owner_id: OWNER_A_ID, name: 'Hostel A' },
                error: null,
              }),
            }),
          }),
        };
      }
      return {};
    });

    mockFromAuth.mockImplementation((table: string) => {
      if (table === 'electricity_meters') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: {
                  id: METER_A_ID,
                  hostel_id: HOSTEL_A_ID,
                  room_id: 'room-a-1',
                  meter_number: 'MTR-A1',
                  status: 'active',
                  hostels: { id: HOSTEL_A_ID, owner_id: OWNER_A_ID },
                },
                error: null,
              }),
            }),
          }),
        };
      }
      return {};
    });

    const listRes = await getMeters(
      new NextRequest(`http://localhost:3000/api/meters?hostel_id=${HOSTEL_A_ID}`)
    );
    expect(listRes.status).toBe(403);
    expect(mockRpc).not.toHaveBeenCalled();

    const recordRes = await recordReading(
      new NextRequest('http://localhost:3000/api/readings/record', {
        method: 'POST',
        body: JSON.stringify({
          meter_id: METER_A_ID,
          reading_value: 250,
          reason: 'initial',
        }),
      })
    );
    expect(recordRes.status).toBe(403);
    expect(mockRpc).not.toHaveBeenCalled();
  });
});
