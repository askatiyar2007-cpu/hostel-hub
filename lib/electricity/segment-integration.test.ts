/**
 * Integration tests for billing segment lifecycle with reading operations (Mocked DB / RPC)
 * Tests the complete workflow from recording readings to segment creation/closure
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { recordMeterReading } from './reading-validation';
import { closeOpenSegment, createBillingSegment } from './segment-lifecycle';

// Mock Supabase
vi.mock('@/lib/supabase/server', () => ({
  supabaseServer: {
    from: vi.fn(),
    rpc: vi.fn()
  }
}));

import { supabaseServer } from '@/lib/supabase/server';

describe('Segment Lifecycle Integration Tests (Mocked DB / RPC)', () => {
  const supabaseHost = supabaseServer as unknown as {
    rpc: (...args: unknown[]) => unknown;
    from: (...args: unknown[]) => unknown;
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('complete workflow: occupancy_change delegates atomically via record_meter_reading_atomic RPC', async () => {
    const mockRpc = vi.fn().mockResolvedValue({
      data: {
        reading_id: 'reading-end',
        segments_affected: ['segment-old', 'segment-new']
      },
      error: null
    });
    supabaseHost.rpc = mockRpc;

    const result = await recordMeterReading(
      'meter-1',
      1150,
      'occupancy_change',
      'owner-id',
      'Student A left'
    );

    expect(mockRpc).toHaveBeenCalledWith('record_meter_reading_atomic', {
      p_meter_id: 'meter-1',
      p_reading_value: 1150,
      p_reason: 'occupancy_change',
      p_recorded_by: 'owner-id',
      p_notes: 'Student A left'
    });
    expect(result.readingId).toBe('reading-end');
    expect(result.segmentsAffected).toEqual(['segment-old', 'segment-new']);
    expect(supabaseServer.from).not.toHaveBeenCalled();
  });

  it('segment-lifecycle helpers close open segment with charges and create occupied/month_end segments', async () => {
    const mockOpenSegment = {
      id: 'segment-jan',
      start_reading_id: 'reading-jan-start',
      rate_per_unit: 8.0,
      occupant_count: 2,
      segment_type: 'occupied',
      start_date: '2026-01-01T00:00:00.000Z'
    };

    const mockStartReading = {
      reading_value: 500
    };

    const mockRate = {
      rate_per_unit: 8.5
    };

    const mockOccupants = [
      { id: 'alloc-1', student_id: 'student-a', student_name: 'Alice', student_email: 'alice@test.com' },
      { id: 'alloc-2', student_id: 'student-b', student_name: 'Bob', student_email: 'bob@test.com' }
    ];

    let segmentFromCalls = 0;
    const insertedCharges: Array<{ charge_amount_paise: number }> = [];
    const mockFrom = vi.fn().mockImplementation((table: string) => {
      if (table === 'billing_segments') {
        segmentFromCalls++;
        if (segmentFromCalls === 1) {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                is: vi.fn().mockReturnValue({
                  order: vi.fn().mockReturnValue({
                    limit: vi.fn().mockResolvedValue({ data: [mockOpenSegment], error: null })
                  })
                })
              })
            })
          };
        }
        if (segmentFromCalls === 2) {
          return {
            update: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({ error: null })
            })
          };
        }
        if (segmentFromCalls === 3) {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { hostel_id: 'hostel-1', room_id: 'room-1', billing_month: '2026-01' },
                  error: null
                })
              })
            })
          };
        }
        return {
          insert: vi.fn().mockReturnValue({
            select: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({ data: { id: 'segment-feb' }, error: null })
            })
          })
        };
      }

      if (table === 'meter_readings') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({ data: mockStartReading, error: null })
            })
          })
        };
      }

      if (table === 'student_electricity_charges') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue({ data: [], error: null })
            })
          }),
          insert: vi.fn().mockImplementation(async (rows: Array<{ charge_amount_paise: number }>) => {
            insertedCharges.push(...rows);
            return { error: null };
          })
        };
      }

      if (table === 'segment_occupants') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              order: vi.fn().mockResolvedValue({ data: mockOccupants, error: null })
            })
          }),
          insert: vi.fn().mockResolvedValue({ error: null })
        };
      }

      if (table === 'electricity_rate_history') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              lte: vi.fn().mockReturnValue({
                order: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: mockRate, error: null })
                  })
                })
              })
            })
          })
        };
      }

      if (table === 'room_allocations') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                lte: vi.fn().mockReturnValue({
                  or: vi.fn().mockReturnValue({
                    order: vi.fn().mockResolvedValue({ data: mockOccupants, error: null })
                  })
                })
              })
            })
          })
        };
      }

      return null;
    });

    supabaseHost.from = mockFrom;

    const closedId = await closeOpenSegment(
      'room-1',
      'reading-month-end',
      700,
      new Date('2026-01-31T23:59:59.000Z')
    );
    const createdId = await createBillingSegment(
      'hostel-1',
      'room-1',
      'meter-1',
      'reading-month-end',
      new Date('2026-02-01T00:00:00.000Z'),
      false
    );

    expect(closedId).toBe('segment-jan');
    expect(createdId).toBe('segment-feb');
    expect(insertedCharges).toHaveLength(2);
    expect(insertedCharges[0].charge_amount_paise + insertedCharges[1].charge_amount_paise).toBe(160000);
  });

  it('empty room: createBillingSegment creates empty segment without occupants', async () => {
    const insertSegmentMock = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        single: vi.fn().mockResolvedValue({ data: { id: 'segment-empty' }, error: null })
      })
    });
    const occupantInsertMock = vi.fn();

    supabaseHost.from = vi.fn().mockImplementation((table: string) => {
      if (table === 'electricity_rate_history') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              lte: vi.fn().mockReturnValue({
                order: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: { rate_per_unit: 8.5 }, error: null })
                  })
                })
              })
            })
          })
        };
      }
      if (table === 'room_allocations') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                lte: vi.fn().mockReturnValue({
                  or: vi.fn().mockReturnValue({
                    order: vi.fn().mockResolvedValue({ data: [], error: null })
                  })
                })
              })
            })
          })
        };
      }
      if (table === 'billing_segments') {
        return { insert: insertSegmentMock };
      }
      if (table === 'segment_occupants') {
        return { insert: occupantInsertMock };
      }
      return null;
    });

    const segId = await createBillingSegment(
      'hostel-1',
      'room-1',
      'meter-1',
      'reading-empty',
      new Date('2026-02-01T00:00:00.000Z'),
      true
    );

    expect(segId).toBe('segment-empty');
    expect(occupantInsertMock).not.toHaveBeenCalled();
  });

  it('manual_check reading: returns empty segmentsAffected and fails closed when RPC missing', async () => {
    const mockRpc = vi
      .fn()
      .mockResolvedValueOnce({
        data: { reading_id: 'reading-manual', segments_affected: [] },
        error: null
      })
      .mockResolvedValueOnce({
        data: null,
        error: { code: '42883', message: 'function public.record_meter_reading_atomic does not exist' }
      });
    supabaseHost.rpc = mockRpc;

    const result = await recordMeterReading(
      'meter-1',
      1050,
      'manual_check',
      'owner-id',
      'Just checking meter'
    );

    expect(result.readingId).toBe('reading-manual');
    expect(result.segmentsAffected).toHaveLength(0);

    await expect(
      recordMeterReading('meter-1', 1051, 'manual_check', 'owner-id', 'Should fail closed')
    ).rejects.toMatchObject({
      code: '42883',
      statusCode: 503
    });
    expect(supabaseServer.from).not.toHaveBeenCalled();
  });
});
