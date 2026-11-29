import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

interface SimulatedReadingRow {
  id: string;
  meter_id: string;
  reading_value: number;
  reading_timestamp: string;
  reason: string;
}

const VALID_METER_ID = '550e8400-e29b-41d4-a716-446655440000';
const OWNER_ID = 'owner-uuid-1';
const HOSTEL_ID = 'hostel-uuid-1';
const ROOM_ID = 'room-uuid-1';

const recordedRows: SimulatedReadingRow[] = [];
const rpcPayloads: Array<Record<string, unknown>> = [];
let nowMs = Date.parse('2026-11-29T04:00:00.000Z');
let rpcSeq = 0;

function resetState() {
  recordedRows.length = 0;
  rpcPayloads.length = 0;
  nowMs = Date.parse('2026-11-29T04:00:00.000Z');
  rpcSeq = 0;
}

function buildQueryFrom(table: string) {
  if (table === 'electricity_meters') {
    return {
      select: () => ({
        eq: () => ({
          single: async () => ({
            data: {
              id: VALID_METER_ID,
              hostel_id: HOSTEL_ID,
              room_id: ROOM_ID,
              meter_number: 'MTR-101',
              status: 'active',
              hostels: { id: HOSTEL_ID, owner_id: OWNER_ID },
            },
            error: null,
          }),
        }),
      }),
    };
  }

  if (table === 'meter_readings') {
    return {
      select: (columns: string) => {
        let filterValue: number | null = null;
        let filterSinceIso: string | null = null;

        const builder = {
          eq: (col: string, val: unknown) => {
            if (col === 'reading_value' && typeof val === 'number') {
              filterValue = val;
            }
            return builder;
          },
          gte: (col: string, val: string) => {
            if (col === 'reading_timestamp') {
              filterSinceIso = val;
            }
            return builder;
          },
          order: () => builder,
          limit: () => builder,
          maybeSingle: async () => {
            let matches = [...recordedRows];
            if (filterValue !== null) {
              matches = matches.filter((r) => r.reading_value === filterValue);
            }
            if (filterSinceIso !== null) {
              const sinceMs = Date.parse(filterSinceIso);
              matches = matches.filter((r) => Date.parse(r.reading_timestamp) >= sinceMs);
            }
            matches.sort((a, b) => Date.parse(b.reading_timestamp) - Date.parse(a.reading_timestamp));
            const top = matches[0] ?? null;
            if (!top) {
              return { data: null, error: null };
            }
            if (columns.includes('reading_value')) {
              return {
                data: { reading_value: top.reading_value, reading_timestamp: top.reading_timestamp },
                error: null,
              };
            }
            return {
              data: { id: top.id, reading_timestamp: top.reading_timestamp },
              error: null,
            };
          },
        };
        return builder;
      },
    };
  }

  if (table === 'billing_segments') {
    return {
      select: () => ({
        eq: () => ({
          is: () => ({
            order: () => ({
              limit: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: 'open-seg-1',
                    segment_occupants: [{ allocation_id: 'alloc-1', student_id: 'stu-1' }],
                  },
                  error: null,
                }),
              }),
            }),
          }),
        }),
      }),
    };
  }

  if (table === 'room_allocations') {
    return {
      select: () => ({
        eq: () => ({
          eq: async () => ({
            data: [{ id: 'alloc-1', student_id: 'stu-1', student_name: 'Resident 1', active: true }],
            error: null,
          }),
        }),
      }),
    };
  }

  if (table === 'occupancy_change_events') {
    return {
      select: () => ({
        eq: () => ({
          eq: async () => ({ data: [], error: null }),
        }),
      }),
    };
  }

  return {};
}

// Serialize simulated RPC lock to mirror PostgreSQL FOR UPDATE row locking inside record_meter_reading_atomic
let rpcLockChain: Promise<void> = Promise.resolve();

async function simulatedRpc(fnName: string, params: Record<string, unknown>) {
  rpcPayloads.push(params);
  if (fnName !== 'record_meter_reading_atomic') {
    return { data: null, error: { code: 'PGRST202', message: 'Unknown RPC' } };
  }

  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prev = rpcLockChain;
  rpcLockChain = next;
  await prev;

  try {
    const val = Number(params.p_reading_value);
    const tsIso = new Date(nowMs).toISOString();
    const prevLatest = [...recordedRows].sort(
      (a, b) => Date.parse(b.reading_timestamp) - Date.parse(a.reading_timestamp)
    )[0];

    if (prevLatest) {
      if (val < prevLatest.reading_value) {
        return {
          data: null,
          error: {
            code: '23514',
            message: `Reading value ${val} is less than previous reading ${prevLatest.reading_value}`,
          },
        };
      }
      const diffSec = Math.abs(Date.parse(tsIso) - Date.parse(prevLatest.reading_timestamp)) / 1000;
      if (val === prevLatest.reading_value && diffSec <= 60) {
        return {
          data: null,
          error: {
            code: 'P0001',
            message: `Duplicate reading detected within 60 seconds. Previous reading recorded at ${prevLatest.reading_timestamp}`,
          },
        };
      }
    }

    rpcSeq += 1;
    const id = `reading-${rpcSeq}`;
    recordedRows.push({
      id,
      meter_id: String(params.p_meter_id),
      reading_value: val,
      reading_timestamp: tsIso,
      reason: String(params.p_reason),
    });

    return {
      data: { reading_id: id, segments_affected: ['open-seg-1', 'seg-next'] },
      error: null,
    };
  } finally {
    release();
  }
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => ({
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: { id: OWNER_ID } },
        error: null,
      })),
    },
    from: (table: string) => buildQueryFrom(table),
    rpc: (fnName: string, params: Record<string, unknown>) => simulatedRpc(fnName, params),
  })),
  supabaseServer: {
    from: (table: string) => buildQueryFrom(table),
    rpc: (fnName: string, params: Record<string, unknown>) => simulatedRpc(fnName, params),
  },
}));

const { POST } = await import('@/app/api/readings/record/route');
const { recordReadingIdempotent } = await import('@/lib/electricity/concurrency');

describe('Section B Audit — Idempotency Key Behavior Across Route, Concurrency & Atomic RPC', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    resetState();
    vi.setSystemTime(nowMs);
    // Seed an earlier baseline reading from yesterday so month_end stays month_end
    recordedRows.push({
      id: 'reading-baseline-0',
      meter_id: VALID_METER_ID,
      reading_value: 1000,
      reading_timestamp: '2026-11-28T04:00:00.000Z',
      reason: 'initial',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const makeReq = (body: Record<string, unknown>) =>
    new NextRequest('http://localhost:3000/api/readings/record', {
      method: 'POST',
      body: JSON.stringify(body),
    });

  it('same key submitted twice within 60s drops idempotency_key and rejects retry with 409 instead of replaying 201', async () => {
    const res1 = await POST(
      makeReq({
        meter_id: VALID_METER_ID,
        reading_value: 1500,
        reason: 'month_end',
        idempotency_key: 'idem-same-twice',
      })
    );
    expect(res1.status).toBe(201);
    const body1 = await res1.json();
    expect(body1.reading_id).toBe('reading-1');
    // Confirm idempotency_key is never forwarded to record_meter_reading_atomic
    expect(rpcPayloads[0]).not.toHaveProperty('p_idempotency_key');

    const res2 = await POST(
      makeReq({
        meter_id: VALID_METER_ID,
        reading_value: 1500,
        reason: 'month_end',
        idempotency_key: 'idem-same-twice',
      })
    );
    expect(res2.status).toBe(409);
    expect(recordedRows).toHaveLength(2);
  });

  it('same key submitted concurrently does not replay original reading_id and hits atomic DB 60s lock conflict', async () => {
    const [resA, resB] = await Promise.all([
      POST(
        makeReq({
          meter_id: VALID_METER_ID,
          reading_value: 1520,
          reason: 'month_end',
          idempotency_key: 'idem-concurrent-key',
        })
      ),
      POST(
        makeReq({
          meter_id: VALID_METER_ID,
          reading_value: 1520,
          reason: 'month_end',
          idempotency_key: 'idem-concurrent-key',
        })
      ),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([201, 409]);
    // Both calls omit p_idempotency_key, so neither could persist or replay the key in Postgres
    expect(rpcPayloads).toHaveLength(2);
    expect(rpcPayloads.every((p) => !('p_idempotency_key' in p))).toBe(true);
    expect(recordedRows).toHaveLength(2);
  });

  it('same key reused with different payload succeeds blindly (no payload-mismatch conflict check)', async () => {
    const res1 = await POST(
      makeReq({
        meter_id: VALID_METER_ID,
        reading_value: 1550,
        reason: 'month_end',
        idempotency_key: 'idem-reused-diff-payload',
      })
    );
    expect(res1.status).toBe(201);

    const res2 = await POST(
      makeReq({
        meter_id: VALID_METER_ID,
        reading_value: 1600,
        reason: 'month_end',
        idempotency_key: 'idem-reused-diff-payload',
      })
    );
    // Proves current implementation lacks (idempotency_key -> request_hash) verification
    expect(res2.status).toBe(201);
    const body1 = await res1.json();
    const body2 = await res2.json();
    expect(body2.reading_id).not.toBe(body1.reading_id);
  });

  it('different keys with identical payloads are blocked by 60s check initially, then duplicate after 60s', async () => {
    const res1 = await POST(
      makeReq({
        meter_id: VALID_METER_ID,
        reading_value: 1700,
        reason: 'month_end',
        idempotency_key: 'idem-key-alpha',
      })
    );
    expect(res1.status).toBe(201);

    const res2Within60s = await POST(
      makeReq({
        meter_id: VALID_METER_ID,
        reading_value: 1700,
        reason: 'month_end',
        idempotency_key: 'idem-key-beta',
      })
    );
    expect(res2Within60s.status).toBe(409);

    nowMs += 61_000;
    vi.setSystemTime(nowMs);

    const res3After60s = await POST(
      makeReq({
        meter_id: VALID_METER_ID,
        reading_value: 1700,
        reason: 'month_end',
        idempotency_key: 'idem-key-beta',
      })
    );
    expect(res3After60s.status).toBe(201);
    expect(recordedRows).toHaveLength(3);
  });

  it('retry after network timeout cannot recover original reading via route, and MemoryIdempotencyCache heuristic omits key + segmentsAffected on cold instance', async () => {
    // Simulate: RPC committed reading-1 (1800 kWh), then client timed out before getting HTTP response
    await simulatedRpc('record_meter_reading_atomic', {
      p_meter_id: VALID_METER_ID,
      p_reading_value: 1800,
      p_reason: 'month_end',
      p_recorded_by: OWNER_ID,
      p_notes: null,
    });
    expect(recordedRows.some((r) => r.id === 'reading-1')).toBe(true);

    // Retry over HTTP route within 60s: fails with 409 instead of returning reading-1
    const quickRetry = await POST(
      makeReq({
        meter_id: VALID_METER_ID,
        reading_value: 1800,
        reason: 'month_end',
        idempotency_key: 'idem-timeout-key',
      })
    );
    expect(quickRetry.status).toBe(409);

    // Separate check of legacy unused helper recordReadingIdempotent on cold cache:
    // finds recent value match within 1h ignoring key, losing segmentsAffected
    const coldFallback = await recordReadingIdempotent(
      VALID_METER_ID,
      1800,
      'month_end',
      OWNER_ID,
      'idem-completely-different-key'
    );
    expect(coldFallback.isNew).toBe(false);
    expect(coldFallback.readingId).toBe('reading-1');
    expect(coldFallback.segmentsAffected).toEqual([]);
  });

  it('retry with same key after 60 seconds creates a duplicate reading instead of returning idempotent result', async () => {
    const first = await POST(
      makeReq({
        meter_id: VALID_METER_ID,
        reading_value: 1900,
        reason: 'month_end',
        idempotency_key: 'idem-after-60s',
      })
    );
    expect(first.status).toBe(201);
    const firstJson = await first.json();

    nowMs += 61_000;
    vi.setSystemTime(nowMs);

    const retryAfter60s = await POST(
      makeReq({
        meter_id: VALID_METER_ID,
        reading_value: 1900,
        reason: 'month_end',
        idempotency_key: 'idem-after-60s',
      })
    );
    expect(retryAfter60s.status).toBe(201);
    const retryJson = await retryAfter60s.json();
    expect(retryJson.reading_id).not.toBe(firstJson.reading_id);
    expect(recordedRows.filter((r) => r.reading_value === 1900)).toHaveLength(2);
  });
});
