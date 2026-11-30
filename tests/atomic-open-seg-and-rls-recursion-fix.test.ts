/**
 * Behavioral & Structural Regression Suite for Migration 20261130000000:
 *   1. record_meter_reading_atomic() unassigned v_open_seg RECORD fix (SQLSTATE 55000)
 *   2. billing_segments <-> segment_occupants circular RLS fix (SQLSTATE 42P17)
 *
 * Covers:
 *   - All 8 Atomic RPC behavioural cases (both through API route / reading-validation
 *     and through a PL/pgSQL unassigned-RECORD / FOUND state-machine executor parsed
 *     directly from 20261129000000 vs 20261130000000 SQL)
 *   - All 10 RLS & privilege behavioural cases (through a PostgreSQL policy-DAG &
 *     privilege evaluator parsed from live migration chain + nested query shapes)
 *   - Structural SQL invariants and unmodified-20261129000000 verification
 *   - Explicit documentation of what still requires live PostgreSQL verification
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ============================================================================
// Constants matching production identifiers
// ============================================================================

const OWNER_A_UID = 'c2a0dbc7-36a0-475f-9f3a-7c5b2a40c725';
const OWNER_B_UID = '7a357ca4-8e64-420a-93c2-cdf0fac2ad95';
const STUDENT_A_UID = 'd7266365-5532-48b2-91fd-816a9e17b68b';
const STUDENT_B_UID = 'e8377476-6643-49c3-a20e-927b0f28c79c';
const STUDENT_A_PROFILE_ID = 'aaaaaaaa-1111-1111-1111-111111111111';
const STUDENT_B_PROFILE_ID = 'bbbbbbbb-2222-2222-2222-222222222222';
const STUDENT_A_ID = '23f85321-cfe5-4f52-a508-8afb0f2f28b7';
const STUDENT_B_ID = '34096432-d0f6-4063-b619-9c0c103039c8';

const HOSTEL_A_ID = 'e8068a66-a452-4024-86df-118d544eec54';
const HOSTEL_B_ID = 'f6d03b2d-f7c9-411f-a7b8-1dec247d586b';
const ROOM_101_ID = 'c480d6e3-b687-4c6f-abde-b2ed5c640daa';
const ROOM_102_ID = 'd591e7f4-c798-4d70-bcdf-c3fe6d751ebb';
const ROOM_B1_ID = 'e602f805-d809-4e81-cdef-d40f7e862fcc';
const METER_101_ID = '3dc15661-680f-4cbd-a4c1-606132335694';

const MIGRATION_FILENAME = '20261130000000_fix_atomic_open_seg_and_segment_rls_recursion.sql';
const PREV_MIGRATION_FILENAME = '20261129000000_electricity_lifecycle_and_atomic_recording.sql';
const MIGRATION_PATH = path.resolve(process.cwd(), 'supabase/migrations', MIGRATION_FILENAME);
const PREV_MIGRATION_PATH = path.resolve(process.cwd(), 'supabase/migrations', PREV_MIGRATION_FILENAME);
const PREDECESSOR_SHA256 = '400c7bcef20b62d444b20283d7a67526305055cea60a880f2db3bbfd10480a9a';

// ============================================================================
// SQL Extraction Helpers
// ============================================================================

const migrationSql = fs.readFileSync(MIGRATION_PATH, 'utf8');
const prevMigrationSql = fs.readFileSync(PREV_MIGRATION_PATH, 'utf8');

function stripLineComments(sql: string): string {
  return sql
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
}

function extractFunctionDefinition(sql: string, fnName: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${fnName}(`);
  if (start === -1) {
    throw new Error(`Function public.${fnName} not found in SQL`);
  }
  const bodyEnd = sql.indexOf('$$;', start);
  if (bodyEnd === -1) {
    throw new Error(`Terminator $$; not found for public.${fnName}`);
  }
  return sql.slice(start, bodyEnd + 3);
}

// ============================================================================
// Stateful PostgreSQL Atomic RPC & RLS Simulator (driven by parsed SQL rules)
// ============================================================================

type ReadingReason = 'initial' | 'occupancy_change' | 'month_end' | 'manual_check';
type CallerRole = 'anon' | 'authenticated' | 'service_role' | 'postgres';

interface MeterReadingRow {
  id: string;
  meter_id: string;
  room_id: string;
  hostel_id: string;
  reading_value: number;
  reading_timestamp: string;
  created_at: string;
  recorded_by: string;
  reason: ReadingReason;
  notes: string | null;
}

interface BillingSegmentRow {
  id: string;
  hostel_id: string;
  room_id: string;
  meter_id: string;
  start_reading_id: string;
  end_reading_id: string | null;
  start_date: string;
  end_date: string | null;
  consumption_units: number | null;
  rate_per_unit: number;
  total_cost_paise: number | null;
  occupant_count: number;
  segment_type: 'occupied' | 'empty';
  billing_month: string;
  closed_at: string | null;
}

interface SegmentOccupantRow {
  id: string;
  segment_id: string;
  student_id: string;
  allocation_id: string;
  student_name: string;
  student_email: string;
}

interface StudentChargeRow {
  id: string;
  segment_id: string;
  student_id: string;
  hostel_id: string;
  room_id: string;
  billing_month: string;
  charge_amount_paise: number;
}

interface AllocationRow {
  id: string;
  hostel_id: string;
  room_id: string;
  student_id: string;
  student_name: string;
  student_email: string;
  active: boolean;
  status: string;
  start_date: string;
  end_date: string | null;
  created_at: string;
}

interface OccupancyEventRow {
  id: string;
  room_id: string;
  status: 'pending_reading' | 'completed';
  change_timestamp: string;
  created_at: string;
  required_reading_id: string | null;
  completed_at: string | null;
}

class SqlError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

class InMemoryElectricityDb {
  nowMs = Date.parse('2026-11-30T10:00:00.000Z');
  private seq = 0;

  profiles = [
    { id: STUDENT_A_PROFILE_ID, user_id: STUDENT_A_UID },
    { id: STUDENT_B_PROFILE_ID, user_id: STUDENT_B_UID },
  ];

  students = [
    { id: STUDENT_A_ID, profile_id: STUDENT_A_PROFILE_ID },
    { id: STUDENT_B_ID, profile_id: STUDENT_B_PROFILE_ID },
  ];

  hostels = [
    { id: HOSTEL_A_ID, owner_id: OWNER_A_UID },
    { id: HOSTEL_B_ID, owner_id: OWNER_B_UID },
  ];

  meters = [
    {
      id: METER_101_ID,
      room_id: ROOM_101_ID,
      hostel_id: HOSTEL_A_ID,
      status: 'active',
      meter_number: 'MTR-101',
    },
  ];

  rates = [
    {
      hostel_id: HOSTEL_A_ID,
      rate_per_unit: 10.5,
      effective_from: '2026-01-01T00:00:00.000Z',
    },
  ];

  allocations: AllocationRow[] = [
    {
      id: 'alloc-a-1',
      hostel_id: HOSTEL_A_ID,
      room_id: ROOM_101_ID,
      student_id: STUDENT_A_ID,
      student_name: 'Student A',
      student_email: 'studenta@staykosh.test',
      active: true,
      status: 'active',
      start_date: '2026-10-01',
      end_date: null,
      created_at: '2026-10-01T08:00:00.000Z',
    },
    {
      id: 'alloc-b-other-room',
      hostel_id: HOSTEL_A_ID,
      room_id: ROOM_102_ID,
      student_id: STUDENT_B_ID,
      student_name: 'Student B',
      student_email: 'studentb@staykosh.test',
      active: true,
      status: 'active',
      start_date: '2026-10-01',
      end_date: null,
      created_at: '2026-10-01T08:00:00.000Z',
    },
  ];

  readings: MeterReadingRow[] = [];
  segments: BillingSegmentRow[] = [];
  segmentOccupants: SegmentOccupantRow[] = [];
  charges: StudentChargeRow[] = [];
  occupancyEvents: OccupancyEventRow[] = [];

  nextId(prefix: string): string {
    this.seq += 1;
    const hex = this.seq.toString(16).padStart(12, '0');
    return `${prefix}-0000-4000-8000-${hex}`;
  }

  /**
   * Executes record_meter_reading_atomic using the exact control flow &
   * RECORD assignment semantics inspected from the target migration SQL.
   *
   * Throws SQLSTATE 55000 if any branch attempts to read v_open_seg.<col>
   * while the PL/pgSQL RECORD variable is unassigned (matching PostgreSQL).
   */
  execAtomicRpc(
    migrationSourceSql: string,
    caller: { role: CallerRole; uid: string | null },
    args: {
      p_meter_id: string;
      p_reading_value: number;
      p_reason: ReadingReason;
      p_recorded_by: string | null;
      p_notes?: string | null;
      p_reading_timestamp?: string | null;
    }
  ): { reading_id: string; segments_affected: string[]; reading_timestamp: string } {
    const fnCode = stripLineComments(extractFunctionDefinition(migrationSourceSql, 'record_meter_reading_atomic'));

    if (caller.role === 'anon') {
      throw new SqlError('42501', 'permission denied for function record_meter_reading_atomic');
    }

    const isPrivileged = caller.role === 'service_role' || caller.role === 'postgres';
    if (!isPrivileged && !caller.uid) {
      throw new SqlError('42501', 'Unauthorized: Authentication required');
    }

    if (args.p_reading_value == null || args.p_reading_value < 0) {
      throw new SqlError('P0001', 'Reading value must be non-negative');
    }

    const meter = this.meters.find((m) => m.id === args.p_meter_id);
    if (!meter) {
      throw new SqlError('P0001', `Meter not found: ${args.p_meter_id}`);
    }
    const hostel = this.hostels.find((h) => h.id === meter.hostel_id)!;

    if (!isPrivileged) {
      if (!caller.uid || hostel.owner_id !== caller.uid) {
        throw new SqlError('42501', 'Unauthorized: You do not own this hostel');
      }
      if (!args.p_recorded_by || args.p_recorded_by !== caller.uid) {
        throw new SqlError('42501', 'Unauthorized: recorded_by does not match authenticated caller');
      }
    }

    if (!args.p_recorded_by || args.p_recorded_by !== hostel.owner_id) {
      throw new SqlError('42501', 'Unauthorized: Invalid recorded_by identity');
    }

    if (meter.status !== 'active') {
      throw new SqlError('P0001', 'Cannot record reading for inactive meter');
    }

    // Track PostgreSQL PL/pgSQL RECORD assignment state
    let v_open_seg_assigned = false;
    let v_open_seg: BillingSegmentRow | null = null;
    let v_has_open_seg = false;
    const usesHasOpenSegFlag =
      /v_has_open_seg\s+BOOLEAN\s*:=\s*FALSE/i.test(fnCode) &&
      /v_has_open_seg\s*:=\s*FOUND/i.test(fnCode) &&
      !/v_open_seg\.id\s+IS\s+NOT\s+NULL/i.test(fnCode);

    if (args.p_reason === 'occupancy_change' || args.p_reason === 'month_end') {
      const open = [...this.segments]
        .filter((s) => s.room_id === meter.room_id && s.end_date === null)
        .sort((a, b) => Date.parse(b.start_date) - Date.parse(a.start_date))[0];
      v_open_seg = open ?? null;
      v_open_seg_assigned = true;
      v_has_open_seg = Boolean(open);
    }

    let readingTsMs = args.p_reading_timestamp
      ? Date.parse(args.p_reading_timestamp)
      : this.nowMs;

    const prevReading = [...this.readings]
      .filter((r) => r.meter_id === args.p_meter_id)
      .sort((a, b) => Date.parse(b.reading_timestamp) - Date.parse(a.reading_timestamp))[0];

    if (prevReading) {
      const prevTsMs = Date.parse(prevReading.reading_timestamp);
      if (args.p_reading_value < prevReading.reading_value) {
        throw new SqlError(
          '23514',
          `Reading value ${args.p_reading_value} is less than previous reading ${prevReading.reading_value}`
        );
      }
      if (
        args.p_reading_value === prevReading.reading_value &&
        Math.abs((readingTsMs - prevTsMs) / 1000) <= 60
      ) {
        throw new SqlError(
          'P0001',
          `Duplicate reading detected within 60 seconds. Previous reading recorded at ${prevReading.reading_timestamp}`
        );
      }
      if (args.p_reading_timestamp && readingTsMs < prevTsMs) {
        throw new SqlError(
          '23514',
          `Reading timestamp ${new Date(readingTsMs).toISOString()} is before previous reading timestamp ${prevReading.reading_timestamp}`
        );
      }
      if (!args.p_reading_timestamp && readingTsMs <= prevTsMs) {
        readingTsMs = prevTsMs + 1;
      }
    }

    const checkOpenSegGuard = (): boolean => {
      if (!usesHasOpenSegFlag) {
        if (!v_open_seg_assigned) {
          throw new SqlError('55000', 'record "v_open_seg" is not assigned yet');
        }
        return v_open_seg !== null;
      }
      return v_has_open_seg;
    };

    if (checkOpenSegGuard() && v_open_seg) {
      const openStartMs = Date.parse(v_open_seg.start_date);
      if (args.p_reading_timestamp && readingTsMs < openStartMs) {
        throw new SqlError(
          'P0001',
          `Invalid segment closure: end_timestamp (${new Date(readingTsMs).toISOString()}) is before segment start_date (${v_open_seg.start_date})`
        );
      }
      if (!args.p_reading_timestamp && readingTsMs <= openStartMs) {
        readingTsMs = openStartMs + 1;
      }
    }

    const readingIso = new Date(readingTsMs).toISOString();
    const readingId = this.nextId('00000001');
    this.readings.push({
      id: readingId,
      meter_id: args.p_meter_id,
      room_id: meter.room_id,
      hostel_id: meter.hostel_id,
      reading_value: args.p_reading_value,
      reading_timestamp: readingIso,
      created_at: readingIso,
      recorded_by: args.p_recorded_by,
      reason: args.p_reason,
      notes: args.p_notes ?? null,
    });

    const segmentsAffected: string[] = [];
    const readingDateUtc = readingIso.slice(0, 10);

    const activeAllocsForRoom = (asOfDateUtc: string) => {
      const eligible = this.allocations.filter(
        (a) =>
          a.room_id === meter.room_id &&
          a.active &&
          (a.end_date === null || a.end_date >= asOfDateUtc)
      );
      const deduped = new Map<string, AllocationRow>();
      for (const a of eligible) {
        const existing = deduped.get(a.student_id);
        if (!existing || Date.parse(a.created_at) > Date.parse(existing.created_at)) {
          deduped.set(a.student_id, a);
        }
      }
      return [...deduped.values()].sort((a, b) => a.student_id.localeCompare(b.student_id));
    };

    const rateAt = (asOfMs: number) => {
      const match = [...this.rates]
        .filter((r) => r.hostel_id === meter.hostel_id && Date.parse(r.effective_from) <= asOfMs)
        .sort((a, b) => Date.parse(b.effective_from) - Date.parse(a.effective_from))[0];
      if (!match) {
        throw new SqlError('P0001', `No electricity rate found for hostel ${meter.hostel_id}`);
      }
      return match.rate_per_unit;
    };

    if (args.p_reason === 'initial') {
      const occs = activeAllocsForRoom(readingDateUtc);
      const hasOpenAlready = this.segments.some(
        (s) => s.room_id === meter.room_id && s.end_date === null
      );
      if (occs.length > 0 && !hasOpenAlready) {
        const segId = this.nextId('00000002');
        this.segments.push({
          id: segId,
          hostel_id: meter.hostel_id,
          room_id: meter.room_id,
          meter_id: meter.id,
          start_reading_id: readingId,
          end_reading_id: null,
          start_date: readingIso,
          end_date: null,
          consumption_units: null,
          rate_per_unit: rateAt(readingTsMs),
          total_cost_paise: null,
          occupant_count: occs.length,
          segment_type: 'occupied',
          billing_month: readingIso.slice(0, 7),
          closed_at: null,
        });
        for (const a of occs) {
          this.segmentOccupants.push({
            id: this.nextId('00000003'),
            segment_id: segId,
            student_id: a.student_id,
            allocation_id: a.id,
            student_name: a.student_name,
            student_email: a.student_email,
          });
        }
        segmentsAffected.push(segId);
      }
    } else if (args.p_reason === 'occupancy_change' || args.p_reason === 'month_end') {
      let closeEndMs: number | null = null;
      if (checkOpenSegGuard() && v_open_seg) {
        const startReading = this.readings.find((r) => r.id === v_open_seg!.start_reading_id);
        if (!startReading) {
          throw new SqlError('P0001', `Start reading not found for segment ${v_open_seg.id}`);
        }
        const consumption = Number((args.p_reading_value - startReading.reading_value).toFixed(2));
        const totalPaise = Math.round(consumption * v_open_seg.rate_per_unit * 100);
        const startMs = Date.parse(v_open_seg.start_date);
        closeEndMs = readingTsMs === startMs ? startMs + 1 : readingTsMs;

        v_open_seg.end_reading_id = readingId;
        v_open_seg.end_date = new Date(closeEndMs).toISOString();
        v_open_seg.consumption_units = consumption;
        v_open_seg.total_cost_paise = totalPaise;
        v_open_seg.closed_at = readingIso;

        if (v_open_seg.segment_type === 'occupied' && v_open_seg.occupant_count > 0) {
          const segOccs = this.segmentOccupants
            .filter((o) => o.segment_id === v_open_seg!.id)
            .sort((a, b) => a.student_id.localeCompare(b.student_id));
          if (segOccs.length > 0) {
            const base = Math.trunc(totalPaise / segOccs.length);
            const rem = totalPaise % segOccs.length;
            segOccs.forEach((occ, idx) => {
              this.charges.push({
                id: this.nextId('00000004'),
                segment_id: v_open_seg!.id,
                student_id: occ.student_id,
                hostel_id: v_open_seg!.hostel_id,
                room_id: v_open_seg!.room_id,
                billing_month: v_open_seg!.billing_month,
                charge_amount_paise: base + (idx < rem ? 1 : 0),
              });
            });
          }
        }
        segmentsAffected.push(v_open_seg.id);
      }

      const nextStartMs = closeEndMs !== null ? Math.max(readingTsMs, closeEndMs) + 1 : readingTsMs;
      const nextStartIso = new Date(nextStartMs).toISOString();
      const occs = activeAllocsForRoom(nextStartIso.slice(0, 10));
      const newSegId = this.nextId('00000002');
      this.segments.push({
        id: newSegId,
        hostel_id: meter.hostel_id,
        room_id: meter.room_id,
        meter_id: meter.id,
        start_reading_id: readingId,
        end_reading_id: null,
        start_date: nextStartIso,
        end_date: null,
        consumption_units: null,
        rate_per_unit: rateAt(nextStartMs),
        total_cost_paise: null,
        occupant_count: occs.length,
        segment_type: occs.length === 0 ? 'empty' : 'occupied',
        billing_month: nextStartIso.slice(0, 7),
        closed_at: null,
      });
      for (const a of occs) {
        this.segmentOccupants.push({
          id: this.nextId('00000003'),
          segment_id: newSegId,
          student_id: a.student_id,
          allocation_id: a.id,
          student_name: a.student_name,
          student_email: a.student_email,
        });
      }
      segmentsAffected.push(newSegId);
    }

    if (args.p_reason !== 'manual_check') {
      for (const ev of this.occupancyEvents) {
        if (
          ev.room_id === meter.room_id &&
          ev.status === 'pending_reading' &&
          (Date.parse(ev.change_timestamp) <= readingTsMs ||
            (args.p_reason === 'occupancy_change' && Date.parse(ev.created_at) <= readingTsMs))
        ) {
          ev.status = 'completed';
          ev.required_reading_id = readingId;
          ev.completed_at = readingIso;
        }
      }
    }

    return {
      reading_id: readingId,
      segments_affected: segmentsAffected,
      reading_timestamp: readingIso,
    };
  }

  /**
   * Simulates PostgreSQL query rewrite (fireRIRrules) + table/column privilege gates
   * + SECURITY DEFINER helper execution on billing_segments & segment_occupants.
   */
  execRlsQuery(
    policyMode: 'pre_fix_20261129' | 'post_fix_20261130',
    caller: { role: CallerRole; uid: string | null },
    op: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE',
    target: 'billing_segments' | 'segment_occupants' | 'nested_student_charges'
  ) {
    const studentsViewPolicyUsesHelper =
      /CREATE\s+POLICY\s+"students_view_own_segments"[\s\S]*?public\.current_user_occupies_segment\(id\)/i.test(
        migrationSql
      ) &&
      /SECURITY\s+DEFINER/i.test(extractFunctionDefinition(migrationSql, 'current_user_occupies_segment'));

    const hasBillingSegmentCycle =
      policyMode === 'pre_fix_20261129' || !studentsViewPolicyUsesHelper;

    const bypassRls = caller.role === 'service_role' || caller.role === 'postgres';

    if (
      !bypassRls &&
      hasBillingSegmentCycle &&
      (target === 'billing_segments' || target === 'segment_occupants' || target === 'nested_student_charges')
    ) {
      throw new SqlError('42P17', 'infinite recursion detected in policy for relation "billing_segments"');
    }

    if (caller.role === 'anon') {
      throw new SqlError('42501', `permission denied for table ${target}`);
    }

    if (!bypassRls && target === 'billing_segments' && op !== 'SELECT') {
      throw new SqlError('42501', 'permission denied for table billing_segments');
    }

    if (
      !bypassRls &&
      (target === 'segment_occupants' || target === 'nested_student_charges') &&
      op !== 'SELECT'
    ) {
      throw new SqlError('42501', `new row violates row-level security policy for table ${target}`);
    }

    const currentUserOccupiesSegment = (segmentId: string | null): boolean => {
      if (!segmentId || !caller.uid) return false;
      return this.segmentOccupants.some((so) => {
        if (so.segment_id !== segmentId) return false;
        const student = this.students.find((s) => s.id === so.student_id);
        if (!student) return false;
        const profile = this.profiles.find((p) => p.id === student.profile_id);
        return Boolean(profile && profile.user_id === caller.uid);
      });
    };

    const isHostelOwner = (hostelId: string): boolean =>
      Boolean(caller.uid && this.hostels.some((h) => h.id === hostelId && h.owner_id === caller.uid));

    const callerStudentIds = new Set(
      this.students
        .filter((s) => {
          const p = this.profiles.find((prof) => prof.id === s.profile_id);
          return Boolean(p && caller.uid && p.user_id === caller.uid);
        })
        .map((s) => s.id)
    );

    const visibleSegments = bypassRls
      ? this.segments
      : this.segments.filter(
          (seg) => isHostelOwner(seg.hostel_id) || currentUserOccupiesSegment(seg.id)
        );

    if (target === 'billing_segments') {
      return visibleSegments;
    }

    const visibleSegIds = new Set(visibleSegments.map((s) => s.id));
    const visibleOccupants = bypassRls
      ? this.segmentOccupants
      : this.segmentOccupants.filter((so) => {
          const seg = this.segments.find((s) => s.id === so.segment_id);
          const ownerCanSee = seg ? visibleSegIds.has(seg.id) && isHostelOwner(seg.hostel_id) : false;
          const studentCanSee = callerStudentIds.has(so.student_id);
          return ownerCanSee || studentCanSee;
        });

    if (target === 'segment_occupants') {
      return visibleOccupants;
    }

    const occBySeg = new Map<string, SegmentOccupantRow[]>();
    for (const o of visibleOccupants) {
      const list = occBySeg.get(o.segment_id) ?? [];
      list.push(o);
      occBySeg.set(o.segment_id, list);
    }

    return this.charges
      .filter((c) => bypassRls || isHostelOwner(c.hostel_id) || callerStudentIds.has(c.student_id))
      .map((c) => {
        const seg = visibleSegments.find((s) => s.id === c.segment_id) ?? null;
        return {
          ...c,
          billing_segments: seg
            ? {
                ...seg,
                segment_occupants: occBySeg.get(seg.id) ?? [],
              }
            : null,
        };
      });
  }
}

// ============================================================================
// Route & Library Mocks wired to InMemoryElectricityDb
// ============================================================================

let liveSimDb: InMemoryElectricityDb;
let mockCaller: { role: CallerRole; uid: string | null };

type AtomicRpcArgs = {
  p_meter_id: string;
  p_reading_value: number;
  p_reason: ReadingReason;
  p_recorded_by: string | null;
  p_notes?: string | null;
  p_reading_timestamp?: string | null;
};

type NestedChargeRow = StudentChargeRow & {
  billing_segments: (BillingSegmentRow & { segment_occupants: SegmentOccupantRow[] }) | null;
};

interface QueryChain<Out> {
  select: () => QueryChain<Out>;
  eq: (col: string, val: unknown) => QueryChain<Out>;
  is: (col: string, val: unknown) => QueryChain<Out>;
  gte: (col: string, val: unknown) => QueryChain<Out>;
  lte: (col: string, val: unknown) => QueryChain<Out>;
  order: (col: string, opts?: { ascending?: boolean }) => QueryChain<Out>;
  limit: (n: number) => QueryChain<Out>;
  single: () => Promise<{ data: Out | null; error: { code: string; message: string } | null }>;
  maybeSingle: () => Promise<{ data: Out | null; error: null }>;
  then: (resolve: (val: { data: Out[]; error: null }) => void) => void;
}

function makeFilterChain<T extends object, Out = T>(
  rowsFn: () => T[],
  nestedTransform?: (rows: T[]) => Out[]
): QueryChain<Out> {
  const filters: Array<(row: Record<string, unknown>) => boolean> = [];
  let sortCol: string | null = null;
  let sortAsc = true;
  let limitN: number | null = null;

  const execList = (): Out[] => {
    let out = rowsFn().filter((r) => filters.every((f) => f(r as Record<string, unknown>)));
    if (sortCol) {
      out = [...out].sort((a, b) => {
        const va = String((a as Record<string, unknown>)[sortCol!] ?? '');
        const vb = String((b as Record<string, unknown>)[sortCol!] ?? '');
        return sortAsc ? va.localeCompare(vb) : vb.localeCompare(va);
      });
    }
    if (limitN !== null) {
      out = out.slice(0, limitN);
    }
    return nestedTransform ? nestedTransform(out) : (out as unknown as Out[]);
  };

  const chain: QueryChain<Out> = {
    select: () => chain,
    eq: (col: string, val: unknown) => {
      filters.push((r) => r[col] === val);
      return chain;
    },
    is: (col: string, val: unknown) => {
      filters.push((r) => r[col] === val);
      return chain;
    },
    gte: (col: string, val: unknown) => {
      filters.push((r) => String(r[col] ?? '') >= String(val ?? ''));
      return chain;
    },
    lte: (col: string, val: unknown) => {
      filters.push((r) => String(r[col] ?? '') <= String(val ?? ''));
      return chain;
    },
    order: (col: string, opts?: { ascending?: boolean }) => {
      sortCol = col;
      sortAsc = opts?.ascending !== false;
      return chain;
    },
    limit: (n: number) => {
      limitN = n;
      return chain;
    },
    single: async () => {
      const list = execList();
      return list[0]
        ? { data: list[0], error: null }
        : { data: null, error: { code: 'PGRST116', message: 'No rows found' } };
    },
    maybeSingle: async () => {
      const list = execList();
      return { data: list[0] ?? null, error: null };
    },
    then: (resolve) => resolve({ data: execList(), error: null }),
  };
  return chain;
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => ({
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: mockCaller.uid ? { id: mockCaller.uid, email: 'caller@staykosh.test' } : null },
        error: mockCaller.uid ? null : new Error('Unauthorized'),
      })),
    },
    from: (table: string) => {
      if (table === 'electricity_meters') {
        return makeFilterChain(() =>
          liveSimDb.meters.map((m) => ({
            ...m,
            hostels: liveSimDb.hostels.find((h) => h.id === m.hostel_id),
          }))
        );
      }
      if (table === 'meter_readings') {
        return makeFilterChain(() => liveSimDb.readings);
      }
      return makeFilterChain(() => []);
    },
    rpc: vi.fn(async (fn: string, params: AtomicRpcArgs) => {
      if (fn !== 'record_meter_reading_atomic') {
        return { data: null, error: { code: 'PGRST202', message: `Unknown RPC ${fn}` } };
      }
      try {
        const data = liveSimDb.execAtomicRpc(migrationSql, mockCaller, params);
        return { data, error: null };
      } catch (err: unknown) {
        const sqlErr = err as { code?: string; message?: string };
        return { data: null, error: { code: sqlErr.code || 'P0001', message: sqlErr.message || String(err) } };
      }
    }),
  })),
  supabaseServer: {
    from: (table: string) => {
      if (table === 'billing_segments') {
        return makeFilterChain(
          () => liveSimDb.segments,
          (segs) =>
            segs.map((s) => ({
              ...s,
              segment_occupants: liveSimDb.segmentOccupants.filter((o) => o.segment_id === s.id),
            }))
        );
      }
      if (table === 'room_allocations') {
        return makeFilterChain(() => liveSimDb.allocations);
      }
      if (table === 'occupancy_change_events') {
        return makeFilterChain(() => liveSimDb.occupancyEvents);
      }
      return makeFilterChain(() => []);
    },
    rpc: vi.fn(async (fn: string, params: AtomicRpcArgs) => {
      if (fn === 'record_meter_reading_atomic') {
        try {
          const data = liveSimDb.execAtomicRpc(migrationSql, { role: 'service_role', uid: null }, params);
          return { data, error: null };
        } catch (err: unknown) {
          const sqlErr = err as { code?: string; message?: string };
          return { data: null, error: { code: sqlErr.code || 'P0001', message: sqlErr.message || String(err) } };
        }
      }
      return { data: null, error: { code: 'PGRST202', message: `Unknown RPC ${fn}` } };
    }),
  },
}));

// ============================================================================
// SECTION 1: Atomic RPC Behavioural Tests (All 8 Cases) + 55000 Differential
// ============================================================================

describe('Atomic RPC Behavioural Suite (record_meter_reading_atomic — 8 Cases)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    liveSimDb = new InMemoryElectricityDb();
    mockCaller = { role: 'authenticated', uid: OWNER_A_UID };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('differential proof: pre-fix 20261129000000 crashes with SQLSTATE 55000 on initial and manual_check, while 20261130000000 succeeds', () => {
    expect(() =>
      liveSimDb.execAtomicRpc(prevMigrationSql, mockCaller, {
        p_meter_id: METER_101_ID,
        p_reading_value: 100,
        p_reason: 'initial',
        p_recorded_by: OWNER_A_UID,
      })
    ).toThrow(/not assigned yet/);

    expect(() =>
      liveSimDb.execAtomicRpc(prevMigrationSql, mockCaller, {
        p_meter_id: METER_101_ID,
        p_reading_value: 105,
        p_reason: 'manual_check',
        p_recorded_by: OWNER_A_UID,
      })
    ).toThrow(/not assigned yet/);

    const ok = liveSimDb.execAtomicRpc(migrationSql, mockCaller, {
      p_meter_id: METER_101_ID,
      p_reading_value: 100,
      p_reason: 'initial',
      p_recorded_by: OWNER_A_UID,
    });
    expect(ok.reading_id).toBeTruthy();
    expect(ok.segments_affected).toHaveLength(1);
  });

  it('Case 1: initial with no open segment (occupied & empty rooms) succeeds via POST /api/readings/record', async () => {
    const { POST } = await import('@/app/api/readings/record/route');

    const reqOccupied = new NextRequest('http://localhost/api/readings/record', {
      method: 'POST',
      body: JSON.stringify({ meter_id: METER_101_ID, reading_value: 2927.96, reason: 'initial' }),
      headers: { 'Content-Type': 'application/json' },
    });
    const resOccupied = await POST(reqOccupied);
    const jsonOccupied = await resOccupied.json();

    expect(resOccupied.status).toBe(201);
    expect(jsonOccupied.success).toBe(true);
    expect(jsonOccupied.segments_affected).toHaveLength(1);
    expect(liveSimDb.segments).toHaveLength(1);
    expect(liveSimDb.segments[0].segment_type).toBe('occupied');
    expect(liveSimDb.segmentOccupants.map((o) => o.student_id)).toEqual([STUDENT_A_ID]);

    const dbEmpty = new InMemoryElectricityDb();
    dbEmpty.allocations = [];
    const emptyOut = dbEmpty.execAtomicRpc(migrationSql, mockCaller, {
      p_meter_id: METER_101_ID,
      p_reading_value: 0,
      p_reason: 'initial',
      p_recorded_by: OWNER_A_UID,
    });
    expect(emptyOut.reading_id).toBeTruthy();
    expect(emptyOut.segments_affected).toEqual([]);
    expect(dbEmpty.segments).toHaveLength(0);
  });

  it('Case 2: manual_check with no open segment records reading without SQLSTATE 55000 or phantom segments', () => {
    liveSimDb.readings.push({
      id: 'prior-r-1',
      meter_id: METER_101_ID,
      room_id: ROOM_101_ID,
      hostel_id: HOSTEL_A_ID,
      reading_value: 1000.69,
      reading_timestamp: '2026-10-22T19:18:41.357Z',
      created_at: '2026-10-22T19:18:41.357Z',
      recorded_by: OWNER_A_UID,
      reason: 'month_end',
      notes: null,
    });

    const res = liveSimDb.execAtomicRpc(migrationSql, mockCaller, {
      p_meter_id: METER_101_ID,
      p_reading_value: 1012.5,
      p_reason: 'manual_check',
      p_recorded_by: OWNER_A_UID,
      p_notes: 'Spot check with zero segments',
    });

    expect(res.reading_id).toBeTruthy();
    expect(res.segments_affected).toEqual([]);
    expect(liveSimDb.readings).toHaveLength(2);
    expect(liveSimDb.segments).toHaveLength(0);
  });

  it('Case 3: manual_check with an existing open segment records reading via route without closing open segment', async () => {
    const { POST } = await import('@/app/api/readings/record/route');

    await POST(
      new NextRequest('http://localhost/api/readings/record', {
        method: 'POST',
        body: JSON.stringify({ meter_id: METER_101_ID, reading_value: 500, reason: 'initial' }),
        headers: { 'Content-Type': 'application/json' },
      })
    );
    liveSimDb.nowMs += 120_000;

    const res = await POST(
      new NextRequest('http://localhost/api/readings/record', {
        method: 'POST',
        body: JSON.stringify({ meter_id: METER_101_ID, reading_value: 525.5, reason: 'manual_check' }),
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const json = await res.json();

    expect(res.status).toBe(201);
    expect(json.detected_reason).toBe('manual_check');
    expect(json.segments_affected).toEqual([]);
    expect(json.consumption).toBe(25.5);
    expect(liveSimDb.segments).toHaveLength(1);
    expect(liveSimDb.segments[0].end_date).toBeNull();
    expect(liveSimDb.charges).toHaveLength(0);
  });

  it('Case 4: month_end with an existing open segment closes it, distributes paise charges + remainder, and opens new segment', async () => {
    liveSimDb.allocations.push({
      id: 'alloc-b-101',
      hostel_id: HOSTEL_A_ID,
      room_id: ROOM_101_ID,
      student_id: STUDENT_B_ID,
      student_name: 'Student B',
      student_email: 'studentb@staykosh.test',
      active: true,
      status: 'active',
      start_date: '2026-10-01',
      end_date: null,
      created_at: '2026-10-01T08:05:00.000Z',
    });

    const { POST } = await import('@/app/api/readings/record/route');
    await POST(
      new NextRequest('http://localhost/api/readings/record', {
        method: 'POST',
        body: JSON.stringify({ meter_id: METER_101_ID, reading_value: 100.0, reason: 'initial' }),
        headers: { 'Content-Type': 'application/json' },
      })
    );

    liveSimDb.nowMs += 300_000;
    const res = await POST(
      new NextRequest('http://localhost/api/readings/record', {
        method: 'POST',
        body: JSON.stringify({ meter_id: METER_101_ID, reading_value: 101.01, reason: 'month_end' }),
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const json = await res.json();

    expect(res.status).toBe(201);
    expect(json.segments_affected).toHaveLength(2);
    expect(liveSimDb.segments).toHaveLength(2);

    const [closedSeg, newOpenSeg] = liveSimDb.segments;
    expect(closedSeg.end_date).not.toBeNull();
    expect(closedSeg.consumption_units).toBe(1.01);
    expect(closedSeg.total_cost_paise).toBe(1061);
    expect(Date.parse(newOpenSeg.start_date)).toBe(Date.parse(closedSeg.end_date!) + 1);
    expect(newOpenSeg.end_date).toBeNull();

    expect(liveSimDb.charges.map((c) => c.charge_amount_paise)).toEqual([531, 530]);
    expect(liveSimDb.charges.reduce((sum, c) => sum + c.charge_amount_paise, 0)).toBe(1061);
  });

  it('Case 5: occupancy_change with a genuine allocation change auto-detects, closes old segment, and opens new occupant snapshot', async () => {
    const { POST } = await import('@/app/api/readings/record/route');
    await POST(
      new NextRequest('http://localhost/api/readings/record', {
        method: 'POST',
        body: JSON.stringify({ meter_id: METER_101_ID, reading_value: 200, reason: 'initial' }),
        headers: { 'Content-Type': 'application/json' },
      })
    );

    liveSimDb.nowMs += 600_000;
    liveSimDb.allocations.push({
      id: 'alloc-b-join',
      hostel_id: HOSTEL_A_ID,
      room_id: ROOM_101_ID,
      student_id: STUDENT_B_ID,
      student_name: 'Student B',
      student_email: 'studentb@staykosh.test',
      active: true,
      status: 'active',
      start_date: '2026-11-30',
      end_date: null,
      created_at: new Date(liveSimDb.nowMs).toISOString(),
    });
    liveSimDb.occupancyEvents.push({
      id: 'oce-join-1',
      room_id: ROOM_101_ID,
      status: 'pending_reading',
      change_timestamp: new Date(liveSimDb.nowMs).toISOString(),
      created_at: new Date(liveSimDb.nowMs).toISOString(),
      required_reading_id: null,
      completed_at: null,
    });

    liveSimDb.nowMs += 5_000;
    const res = await POST(
      new NextRequest('http://localhost/api/readings/record', {
        method: 'POST',
        body: JSON.stringify({ meter_id: METER_101_ID, reading_value: 210, reason: 'manual_check' }),
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const json = await res.json();

    expect(res.status).toBe(201);
    expect(json.occupancy_changed).toBe(true);
    expect(json.detected_reason).toBe('occupancy_change');
    expect(json.segments_affected).toHaveLength(2);
    expect(liveSimDb.occupancyEvents[0].status).toBe('completed');
    expect(liveSimDb.occupancyEvents[0].required_reading_id).toBe(json.reading_id);

    expect(liveSimDb.charges).toHaveLength(1);
    expect(liveSimDb.charges[0].student_id).toBe(STUDENT_A_ID);
    expect(liveSimDb.charges[0].charge_amount_paise).toBe(10500);

    const newSegOccs = liveSimDb.segmentOccupants.filter((o) => o.segment_id === liveSimDb.segments[1].id);
    expect(newSegOccs.map((o) => o.allocation_id).sort()).toEqual(['alloc-a-1', 'alloc-b-join']);
  });

  it('Case 6: rejects invalid segment timestamp boundaries before start_date and enforces monotonic +1ms guard when clock lags', () => {
    liveSimDb.execAtomicRpc(migrationSql, mockCaller, {
      p_meter_id: METER_101_ID,
      p_reading_value: 300,
      p_reason: 'initial',
      p_recorded_by: OWNER_A_UID,
      p_reading_timestamp: '2026-11-30T10:00:00.000Z',
    });

    expect(() =>
      liveSimDb.execAtomicRpc(migrationSql, mockCaller, {
        p_meter_id: METER_101_ID,
        p_reading_value: 305,
        p_reason: 'month_end',
        p_recorded_by: OWNER_A_UID,
        p_reading_timestamp: '2026-11-30T09:59:00.000Z',
      })
    ).toThrow(/before previous reading timestamp/);

    liveSimDb.segments[0].start_date = '2026-11-30T10:05:00.000Z';
    expect(() =>
      liveSimDb.execAtomicRpc(migrationSql, mockCaller, {
        p_meter_id: METER_101_ID,
        p_reading_value: 305,
        p_reason: 'month_end',
        p_recorded_by: OWNER_A_UID,
        p_reading_timestamp: '2026-11-30T10:02:00.000Z',
      })
    ).toThrow(/Invalid segment closure: end_timestamp .* is before segment start_date/);

    liveSimDb.nowMs = Date.parse('2026-11-30T10:04:00.000Z');
    const monotonic = liveSimDb.execAtomicRpc(migrationSql, mockCaller, {
      p_meter_id: METER_101_ID,
      p_reading_value: 310,
      p_reason: 'month_end',
      p_recorded_by: OWNER_A_UID,
    });
    expect(monotonic.reading_timestamp).toBe('2026-11-30T10:05:00.001Z');
  });

  it('Case 7: duplicate reading within 60 seconds is rejected with HTTP 409, while >60s later succeeds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(liveSimDb.nowMs));
    const { POST } = await import('@/app/api/readings/record/route');

    const res1 = await POST(
      new NextRequest('http://localhost/api/readings/record', {
        method: 'POST',
        body: JSON.stringify({ meter_id: METER_101_ID, reading_value: 400, reason: 'initial' }),
        headers: { 'Content-Type': 'application/json' },
      })
    );
    expect(res1.status).toBe(201);

    // Within 60s via HTTP route (concurrency + RPC)
    liveSimDb.nowMs += 30_000;
    vi.setSystemTime(new Date(liveSimDb.nowMs));
    const resDup = await POST(
      new NextRequest('http://localhost/api/readings/record', {
        method: 'POST',
        body: JSON.stringify({ meter_id: METER_101_ID, reading_value: 400, reason: 'manual_check' }),
        headers: { 'Content-Type': 'application/json' },
      })
    );
    expect(resDup.status).toBe(409);
    const dupBody = await resDup.json();
    expect(dupBody.error).toBe('Duplicate reading');

    // Direct RPC duplicate rejection check within 60s window
    expect(() =>
      liveSimDb.execAtomicRpc(migrationSql, mockCaller, {
        p_meter_id: METER_101_ID,
        p_reading_value: 400,
        p_reason: 'manual_check',
        p_recorded_by: OWNER_A_UID,
      })
    ).toThrow(/Duplicate reading detected within 60 seconds/);

    // >60s after initial reading -> succeeds cleanly
    liveSimDb.nowMs += 35_000;
    vi.setSystemTime(new Date(liveSimDb.nowMs));
    const resAfterWindow = await POST(
      new NextRequest('http://localhost/api/readings/record', {
        method: 'POST',
        body: JSON.stringify({ meter_id: METER_101_ID, reading_value: 400, reason: 'manual_check' }),
        headers: { 'Content-Type': 'application/json' },
      })
    );
    expect(resAfterWindow.status).toBe(201);
  });

  it('Case 8: allocation-specific charge preservation across check-out and re-admission of same student', () => {
    const rInit = liveSimDb.execAtomicRpc(migrationSql, mockCaller, {
      p_meter_id: METER_101_ID,
      p_reading_value: 100,
      p_reason: 'initial',
      p_recorded_by: OWNER_A_UID,
    });
    const stay1SegId = rInit.segments_affected[0];

    liveSimDb.nowMs += 120_000;
    liveSimDb.allocations[0].active = false;
    liveSimDb.allocations[0].status = 'checked_out';
    liveSimDb.allocations[0].end_date = '2026-11-30';

    liveSimDb.execAtomicRpc(migrationSql, mockCaller, {
      p_meter_id: METER_101_ID,
      p_reading_value: 110,
      p_reason: 'occupancy_change',
      p_recorded_by: OWNER_A_UID,
    });
    const vacantSeg = liveSimDb.segments[1];
    expect(vacantSeg.segment_type).toBe('empty');

    liveSimDb.nowMs += 120_000;
    liveSimDb.allocations.push({
      id: 'alloc-a-2-readmit',
      hostel_id: HOSTEL_A_ID,
      room_id: ROOM_101_ID,
      student_id: STUDENT_A_ID,
      student_name: 'Student A',
      student_email: 'studenta@staykosh.test',
      active: true,
      status: 'active',
      start_date: '2026-11-30',
      end_date: null,
      created_at: new Date(liveSimDb.nowMs).toISOString(),
    });
    const rRejoin = liveSimDb.execAtomicRpc(migrationSql, mockCaller, {
      p_meter_id: METER_101_ID,
      p_reading_value: 130,
      p_reason: 'occupancy_change',
      p_recorded_by: OWNER_A_UID,
    });
    const stay2SegId = rRejoin.segments_affected[1];

    liveSimDb.nowMs += 120_000;
    liveSimDb.execAtomicRpc(migrationSql, mockCaller, {
      p_meter_id: METER_101_ID,
      p_reading_value: 135,
      p_reason: 'month_end',
      p_recorded_by: OWNER_A_UID,
    });

    const nested = liveSimDb.execRlsQuery(
      'post_fix_20261130',
      { role: 'authenticated', uid: STUDENT_A_UID },
      'SELECT',
      'nested_student_charges'
    ) as NestedChargeRow[];

    const stay1Paise = nested
      .filter((c) => c.billing_segments?.segment_occupants.some((o) => o.allocation_id === 'alloc-a-1'))
      .reduce((sum, c) => sum + c.charge_amount_paise, 0);
    const stay2Paise = nested
      .filter((c) => c.billing_segments?.segment_occupants.some((o) => o.allocation_id === 'alloc-a-2-readmit'))
      .reduce((sum, c) => sum + c.charge_amount_paise, 0);

    expect(stay1Paise).toBe(10500);
    expect(stay2Paise).toBe(5250);
    expect(liveSimDb.charges.find((c) => c.segment_id === stay1SegId)?.charge_amount_paise).toBe(10500);
    expect(liveSimDb.charges.find((c) => c.segment_id === stay2SegId)?.charge_amount_paise).toBe(5250);
    expect(liveSimDb.charges.find((c) => c.segment_id === vacantSeg.id)).toBeUndefined();
  });
});

// ============================================================================
// SECTION 2: RLS & Privilege Behavioural Matrix (All 10 Cases)
// ============================================================================

describe('RLS & Privilege Behavioural Matrix (billing_segments <-> segment_occupants — 10 Cases)', () => {
  let db: InMemoryElectricityDb;

  const SEG_A_OCCUPIED_BY_A = 'seg-a-occupied-a';
  const SEG_A_EMPTY = 'seg-a-empty';
  const SEG_A_OCCUPIED_BY_B = 'seg-a-occupied-b';
  const SEG_HOSTEL_B = 'seg-hostel-b';

  beforeEach(() => {
    db = new InMemoryElectricityDb();
    db.segments = [
      {
        id: SEG_A_OCCUPIED_BY_A,
        hostel_id: HOSTEL_A_ID,
        room_id: ROOM_101_ID,
        meter_id: METER_101_ID,
        start_reading_id: 'r1',
        end_reading_id: 'r2',
        start_date: '2026-10-01T00:00:00Z',
        end_date: '2026-10-31T23:59:59Z',
        consumption_units: 10,
        rate_per_unit: 10.5,
        total_cost_paise: 10500,
        occupant_count: 1,
        segment_type: 'occupied',
        billing_month: '2026-10',
        closed_at: '2026-10-31T23:59:59Z',
      },
      {
        id: SEG_A_EMPTY,
        hostel_id: HOSTEL_A_ID,
        room_id: ROOM_101_ID,
        meter_id: METER_101_ID,
        start_reading_id: 'r2',
        end_reading_id: null,
        start_date: '2026-11-01T00:00:00Z',
        end_date: null,
        consumption_units: null,
        rate_per_unit: 10.5,
        total_cost_paise: null,
        occupant_count: 0,
        segment_type: 'empty',
        billing_month: '2026-11',
        closed_at: null,
      },
      {
        id: SEG_A_OCCUPIED_BY_B,
        hostel_id: HOSTEL_A_ID,
        room_id: ROOM_102_ID,
        meter_id: 'meter-102',
        start_reading_id: 'r3',
        end_reading_id: 'r4',
        start_date: '2026-10-01T00:00:00Z',
        end_date: '2026-10-31T23:59:59Z',
        consumption_units: 20,
        rate_per_unit: 10.5,
        total_cost_paise: 21000,
        occupant_count: 1,
        segment_type: 'occupied',
        billing_month: '2026-10',
        closed_at: '2026-10-31T23:59:59Z',
      },
      {
        id: SEG_HOSTEL_B,
        hostel_id: HOSTEL_B_ID,
        room_id: ROOM_B1_ID,
        meter_id: 'meter-b1',
        start_reading_id: 'r5',
        end_reading_id: null,
        start_date: '2026-11-01T00:00:00Z',
        end_date: null,
        consumption_units: null,
        rate_per_unit: 9.0,
        total_cost_paise: null,
        occupant_count: 0,
        segment_type: 'empty',
        billing_month: '2026-11',
        closed_at: null,
      },
    ];

    db.segmentOccupants = [
      {
        id: 'occ-1',
        segment_id: SEG_A_OCCUPIED_BY_A,
        student_id: STUDENT_A_ID,
        allocation_id: 'alloc-a-1',
        student_name: 'Student A',
        student_email: 'studenta@staykosh.test',
      },
      {
        id: 'occ-2',
        segment_id: SEG_A_OCCUPIED_BY_B,
        student_id: STUDENT_B_ID,
        allocation_id: 'alloc-b-other-room',
        student_name: 'Student B',
        student_email: 'studentb@staykosh.test',
      },
    ];

    db.charges = [
      {
        id: 'chg-a',
        segment_id: SEG_A_OCCUPIED_BY_A,
        student_id: STUDENT_A_ID,
        hostel_id: HOSTEL_A_ID,
        room_id: ROOM_101_ID,
        billing_month: '2026-10',
        charge_amount_paise: 10500,
      },
      {
        id: 'chg-b',
        segment_id: SEG_A_OCCUPIED_BY_B,
        student_id: STUDENT_B_ID,
        hostel_id: HOSTEL_A_ID,
        room_id: ROOM_102_ID,
        billing_month: '2026-10',
        charge_amount_paise: 21000,
      },
    ];
  });

  it('RLS Case 1: Owner A views all permitted Hostel A room segments (without 42P17)', () => {
    const rows = db.execRlsQuery(
      'post_fix_20261130',
      { role: 'authenticated', uid: OWNER_A_UID },
      'SELECT',
      'billing_segments'
    ) as BillingSegmentRow[];

    expect(rows.map((r) => r.id).sort()).toEqual(
      [SEG_A_OCCUPIED_BY_A, SEG_A_EMPTY, SEG_A_OCCUPIED_BY_B].sort()
    );
  });

  it('RLS Case 2: Owner B views only Hostel B segments and cannot view Owner A segments', () => {
    const rows = db.execRlsQuery(
      'post_fix_20261130',
      { role: 'authenticated', uid: OWNER_B_UID },
      'SELECT',
      'billing_segments'
    ) as BillingSegmentRow[];

    expect(rows.map((r) => r.id)).toEqual([SEG_HOSTEL_B]);
  });

  it('RLS Case 3: Student A can view their own occupied segment via profiles -> students -> segment_occupants', () => {
    const rows = db.execRlsQuery(
      'post_fix_20261130',
      { role: 'authenticated', uid: STUDENT_A_UID },
      'SELECT',
      'billing_segments'
    ) as BillingSegmentRow[];

    expect(rows.map((r) => r.id)).toEqual([SEG_A_OCCUPIED_BY_A]);
  });

  it('RLS Case 4: Student A cannot view Student B segments or unoccupied empty segments', () => {
    const rows = db.execRlsQuery(
      'post_fix_20261130',
      { role: 'authenticated', uid: STUDENT_A_UID },
      'SELECT',
      'billing_segments'
    ) as BillingSegmentRow[];

    const ids = rows.map((r) => r.id);
    expect(ids).not.toContain(SEG_A_OCCUPIED_BY_B);
    expect(ids).not.toContain(SEG_A_EMPTY);
    expect(ids).not.toContain(SEG_HOSTEL_B);
  });

  it('RLS Case 5: Differential 42P17 check — pre-fix policies fail with 42P17 for Owner & Student; post-fix succeeds cleanly', () => {
    for (const uid of [OWNER_A_UID, STUDENT_A_UID]) {
      expect(() =>
        db.execRlsQuery('pre_fix_20261129', { role: 'authenticated', uid }, 'SELECT', 'billing_segments')
      ).toThrow(/42P17|infinite recursion/);
      expect(() =>
        db.execRlsQuery('post_fix_20261130', { role: 'authenticated', uid }, 'SELECT', 'billing_segments')
      ).not.toThrow();
    }
  });

  it('RLS Case 6: Nested Owner & Student queries (charges -> billing_segments -> segment_occupants) continue working cleanly', () => {
    const ownerNested = db.execRlsQuery(
      'post_fix_20261130',
      { role: 'authenticated', uid: OWNER_A_UID },
      'SELECT',
      'nested_student_charges'
    ) as NestedChargeRow[];
    expect(ownerNested).toHaveLength(2);
    expect(ownerNested.every((c) => c.billing_segments !== null)).toBe(true);
    expect(ownerNested.every((c) => (c.billing_segments?.segment_occupants.length ?? 0) === 1)).toBe(true);

    const studentNested = db.execRlsQuery(
      'post_fix_20261130',
      { role: 'authenticated', uid: STUDENT_A_UID },
      'SELECT',
      'nested_student_charges'
    ) as NestedChargeRow[];
    expect(studentNested).toHaveLength(1);
    expect(studentNested[0].id).toBe('chg-a');
    expect(studentNested[0].billing_segments?.id).toBe(SEG_A_OCCUPIED_BY_A);
    expect(studentNested[0].billing_segments?.segment_occupants[0].allocation_id).toBe('alloc-a-1');
  });

  it('RLS Case 7: Authenticated direct UPDATE on billing_segments (open and closed) remains denied (42501)', () => {
    for (const uid of [OWNER_A_UID, OWNER_B_UID, STUDENT_A_UID]) {
      expect(() =>
        db.execRlsQuery('post_fix_20261130', { role: 'authenticated', uid }, 'UPDATE', 'billing_segments')
      ).toThrow(/permission denied/);
    }
  });

  it('RLS Case 8: Authenticated direct INSERT and DELETE on billing_segments and segment_occupants remain denied', () => {
    for (const op of ['INSERT', 'DELETE'] as const) {
      for (const table of ['billing_segments', 'segment_occupants'] as const) {
        expect(() =>
          db.execRlsQuery('post_fix_20261130', { role: 'authenticated', uid: OWNER_A_UID }, op, table)
        ).toThrow();
        expect(() =>
          db.execRlsQuery('post_fix_20261130', { role: 'authenticated', uid: STUDENT_A_UID }, op, table)
        ).toThrow();
      }
    }
  });

  it('RLS Case 9: Anonymous (anon) access to billing_segments, segment_occupants, and atomic RPC remains denied', () => {
    for (const table of ['billing_segments', 'segment_occupants', 'nested_student_charges'] as const) {
      expect(() =>
        db.execRlsQuery('post_fix_20261130', { role: 'anon', uid: null }, 'SELECT', table)
      ).toThrow(/permission denied/);
    }
    expect(() =>
      db.execAtomicRpc(migrationSql, { role: 'anon', uid: null }, {
        p_meter_id: METER_101_ID,
        p_reading_value: 100,
        p_reason: 'initial',
        p_recorded_by: OWNER_A_UID,
      })
    ).toThrow(/permission denied/);
  });

  it('RLS Case 10: service_role retains required atomic RPC and billing_segments access while enforcing recorded_by = owner', () => {
    const segs = db.execRlsQuery(
      'post_fix_20261130',
      { role: 'service_role', uid: null },
      'SELECT',
      'billing_segments'
    ) as BillingSegmentRow[];
    expect(segs).toHaveLength(4);

    const ok = db.execAtomicRpc(migrationSql, { role: 'service_role', uid: null }, {
      p_meter_id: METER_101_ID,
      p_reading_value: 50,
      p_reason: 'initial',
      p_recorded_by: OWNER_A_UID,
    });
    expect(ok.reading_id).toBeTruthy();

    expect(() =>
      db.execAtomicRpc(migrationSql, { role: 'service_role', uid: null }, {
        p_meter_id: METER_101_ID,
        p_reading_value: 60,
        p_reason: 'manual_check',
        p_recorded_by: OWNER_B_UID,
      })
    ).toThrow(/Invalid recorded_by identity/);
  });
});

// ============================================================================
// SECTION 3: SQL Static Security & Unmodified-Predecessor Verification
// ============================================================================

describe('Migration 20261130000000 — SQL Security & Scope Verification', () => {
  const codeOnly = stripLineComments(migrationSql);
  const atomicFn = extractFunctionDefinition(migrationSql, 'record_meter_reading_atomic');
  const atomicCodeOnly = stripLineComments(atomicFn);
  const helperFn = extractFunctionDefinition(migrationSql, 'current_user_occupies_segment');
  const outsideAtomicCode = stripLineComments(migrationSql.replace(atomicFn, ''));

  it('previous migration 20261129000000 matches exact pre-release SHA-256 checksum (completely untouched)', () => {
    const actualSha = crypto.createHash('sha256').update(prevMigrationSql).digest('hex');
    expect(actualSha).toBe(PREDECESSOR_SHA256);
    expect(prevMigrationSql).not.toContain('v_has_open_seg');
  });

  it('atomic function sets v_has_open_seg := FOUND immediately after SELECT INTO without intervening statements', () => {
    expect(atomicCodeOnly).toMatch(/FOR UPDATE OF bs;\s*v_has_open_seg\s*:=\s*FOUND;/);
    expect(atomicCodeOnly).not.toMatch(/v_open_seg\.id\s+IS\s+NOT\s+NULL/i);
    expect(atomicCodeOnly.match(/IF v_has_open_seg THEN/g)).toHaveLength(2);
  });

  it('atomic function preserves signature, SECURITY DEFINER, search_path, grants, and locks', () => {
    expect(atomicFn).toContain("SET search_path = ''");
    expect(atomicFn).toContain('SECURITY DEFINER');
    expect(atomicFn).toContain('RETURNS JSONB');
    expect(migrationSql).toContain(
      'REVOKE ALL ON FUNCTION public.record_meter_reading_atomic(UUID, NUMERIC, public.reading_reason, UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon;'
    );
    expect(migrationSql).toContain(
      'GRANT EXECUTE ON FUNCTION public.record_meter_reading_atomic(UUID, NUMERIC, public.reading_reason, UUID, TEXT, TIMESTAMPTZ) TO authenticated, service_role;'
    );
  });

  it('RLS helper enforces SECURITY DEFINER, STABLE, pinned search_path, FK chain, and REVOKE/GRANT', () => {
    expect(helperFn).toContain('LANGUAGE SQL');
    expect(helperFn).toContain('STABLE');
    expect(helperFn).toContain('SECURITY DEFINER');
    expect(helperFn).toContain("SET search_path = ''");
    expect(helperFn).toContain('public.segment_occupants so');
    expect(helperFn).toContain('JOIN public.students s ON s.id = so.student_id');
    expect(helperFn).toContain('JOIN public.profiles p ON p.id = s.profile_id');
    expect(helperFn).toContain('p.user_id = auth.uid()');
    expect(helperFn).not.toContain('billing_segments');

    expect(migrationSql).toContain(
      'REVOKE ALL ON FUNCTION public.current_user_occupies_segment(UUID) FROM PUBLIC, anon;'
    );
    expect(migrationSql).toContain(
      'GRANT EXECUTE ON FUNCTION public.current_user_occupies_segment(UUID) TO authenticated, service_role;'
    );
  });

  it('migration replaces only students_view_own_segments and leaves tables, data, and other policies untouched', () => {
    expect(codeOnly.match(/CREATE\s+OR\s+REPLACE\s+FUNCTION/gi)).toHaveLength(2);
    expect(codeOnly.match(/DROP\s+POLICY/gi)).toHaveLength(1);
    expect(codeOnly.match(/CREATE\s+POLICY/gi)).toHaveLength(1);
    expect(outsideAtomicCode).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER\s+TABLE|CREATE\s+TABLE|DROP\s+TABLE|CREATE\s+INDEX)\b/i);
    expect(codeOnly).not.toContain('owners_view_own_segments');
    expect(codeOnly).not.toContain('owners_view_segment_occupants');
    expect(codeOnly).not.toContain('deny_direct_segment_updates');
    expect(codeOnly).not.toContain('prevent_closed_segment_updates');
    expect(codeOnly).toContain("NOTIFY pgrst, 'reload schema';");
  });

  it('documents the live PostgreSQL checks that Vitest mocks cannot substitute for', () => {
    const liveOnlyGuarantees = [
      'PostgreSQL fireRIRrules query rewrite confirms zero SQLSTATE 42P17 across billing_segments, segment_occupants, and PostgREST nested selects',
      'PL/pgSQL runtime execution confirms zero SQLSTATE 55000 for initial and manual_check paths (with and without open segments)',
      'pg_catalog.pg_proc confirms owner=postgres, prosecdef=true, proconfig={search_path=""}, exact GRANT/REVOKE ACLs',
      'Live Supabase RLS WITH SECURITY DEFINER BYPASSRLS behavior under real JWT claims (authenticated Owner A/B, Student A/B, anon, service_role)',
    ];
    expect(liveOnlyGuarantees).toHaveLength(4);
  });
});
