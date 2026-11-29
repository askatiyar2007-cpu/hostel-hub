/**
 * Unit tests for meter reading validation logic
 * Test coverage for design.md Section 8.1.3
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { validateMeterReading, recordMeterReading } from './reading-validation';
import { supabaseServer } from '@/lib/supabase/server';

// Mock the Supabase server client
vi.mock('@/lib/supabase/server', () => ({
  supabaseServer: {
    from: vi.fn(),
    rpc: vi.fn()
  }
}));

describe('validateMeterReading', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('accepts reading equal to previous', async () => {
    // Setup: Previous reading value is 1000
    const mockPreviousReading = {
      reading_value: 1000,
      reading_timestamp: '2024-01-15T10:00:00Z'
    };

    const mockFrom = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          order: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: mockPreviousReading,
                error: null
              })
            })
          })
        })
      })
    });

    (supabaseServer.from as any) = mockFrom;

    // Test: New reading equals previous (zero consumption)
    const result = await validateMeterReading(
      'meter-id-123',
      1000,
      new Date('2024-01-16T10:00:00Z')
    );

    expect(result.isValid).toBe(true);
    expect(result.previousReading).toEqual({
      value: 1000,
      timestamp: new Date('2024-01-15T10:00:00Z')
    });
    expect(result.warnings).toHaveLength(0);
  });

  test('rejects reading less than previous', async () => {
    // Setup: Previous reading value is 1000
    const mockPreviousReading = {
      reading_value: 1000,
      reading_timestamp: '2024-01-15T10:00:00Z'
    };

    const mockFrom = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          order: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: mockPreviousReading,
                error: null
              })
            })
          })
        })
      })
    });

    (supabaseServer.from as any) = mockFrom;

    // Test: New reading is less than previous
    const result = await validateMeterReading(
      'meter-id-123',
      950,
      new Date('2024-01-16T10:00:00Z')
    );

    expect(result.isValid).toBe(false);
    expect(result.previousReading).toEqual({
      value: 1000,
      timestamp: new Date('2024-01-15T10:00:00Z')
    });
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('less than previous reading');
  });

  test('warns for consumption > 1000 units', async () => {
    // Setup: Previous reading value is 1000
    const mockPreviousReading = {
      reading_value: 1000,
      reading_timestamp: '2024-01-15T10:00:00Z'
    };

    const mockFrom = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          order: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: mockPreviousReading,
                error: null
              })
            })
          })
        })
      })
    });

    (supabaseServer.from as any) = mockFrom;

    // Test: New reading exceeds previous by 1500 units
    const result = await validateMeterReading(
      'meter-id-123',
      2500,
      new Date('2024-01-16T10:00:00Z')
    );

    expect(result.isValid).toBe(true);
    expect(result.previousReading).toEqual({
      value: 1000,
      timestamp: new Date('2024-01-15T10:00:00Z')
    });
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('High consumption detected');
    expect(result.warnings[0]).toContain('1500 units');
  });

  test('accepts first reading as baseline', async () => {
    // Setup: No previous reading exists
    const mockFrom = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          order: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: null,
                error: null
              })
            })
          })
        })
      })
    });

    (supabaseServer.from as any) = mockFrom;

    // Test: First reading for meter
    const result = await validateMeterReading(
      'meter-id-123',
      500,
      new Date('2024-01-15T10:00:00Z')
    );

    expect(result.isValid).toBe(true);
    expect(result.previousReading).toBeUndefined();
    expect(result.warnings).toHaveLength(0);
  });

  test('accepts reading greater than previous', async () => {
    // Setup: Previous reading value is 1000
    const mockPreviousReading = {
      reading_value: 1000,
      reading_timestamp: '2024-01-15T10:00:00Z'
    };

    const mockFrom = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          order: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: mockPreviousReading,
                error: null
              })
            })
          })
        })
      })
    });

    (supabaseServer.from as any) = mockFrom;

    // Test: Normal consumption (500 units)
    const result = await validateMeterReading(
      'meter-id-123',
      1500,
      new Date('2024-01-16T10:00:00Z')
    );

    expect(result.isValid).toBe(true);
    expect(result.previousReading).toEqual({
      value: 1000,
      timestamp: new Date('2024-01-15T10:00:00Z')
    });
    expect(result.warnings).toHaveLength(0);
  });

  test('handles database errors gracefully', async () => {
    // Setup: Database error
    const mockFrom = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          order: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: null,
                error: { message: 'Database connection failed' }
              })
            })
          })
        })
      })
    });

    (supabaseServer.from as any) = mockFrom;

    // Test: Should throw error on database failure
    await expect(
      validateMeterReading(
        'meter-id-123',
        1500,
        new Date('2024-01-16T10:00:00Z')
      )
    ).rejects.toThrow('Failed to fetch previous reading');
  });
});

describe('recordMeterReading (atomic RPC fail-closed)', () => {
  const supabaseRpcHost = supabaseServer as unknown as {
    rpc: (...args: unknown[]) => unknown;
    from: (...args: unknown[]) => unknown;
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('successfully records initial reading via record_meter_reading_atomic RPC', async () => {
    const mockRpc = vi.fn().mockResolvedValue({
      data: { reading_id: 'reading-id-abc', segments_affected: [] },
      error: null
    });
    supabaseRpcHost.rpc = mockRpc;

    const result = await recordMeterReading(
      'meter-id-123',
      500,
      'initial',
      'user-id-xyz',
      'Initial meter setup'
    );

    expect(mockRpc).toHaveBeenCalledWith('record_meter_reading_atomic', {
      p_meter_id: 'meter-id-123',
      p_reading_value: 500,
      p_reason: 'initial',
      p_recorded_by: 'user-id-xyz',
      p_notes: 'Initial meter setup'
    });
    expect(result.readingId).toBe('reading-id-abc');
    expect(result.segmentsAffected).toHaveLength(0);
    expect(supabaseServer.from).not.toHaveBeenCalled();
  });

  test('successfully records manual_check reading without closing segments', async () => {
    const mockRpc = vi.fn().mockResolvedValue({
      data: { reading_id: 'reading-id-def', segments_affected: [] },
      error: null
    });
    supabaseRpcHost.rpc = mockRpc;

    const result = await recordMeterReading(
      'meter-id-123',
      750,
      'manual_check',
      'user-id-xyz',
      'Routine check'
    );

    expect(result.readingId).toBe('reading-id-def');
    expect(result.segmentsAffected).toHaveLength(0);
    expect(supabaseServer.from).not.toHaveBeenCalled();
  });

  test('records occupancy_change and month_end readings atomically with affected segments', async () => {
    const mockRpc = vi
      .fn()
      .mockResolvedValueOnce({
        data: { reading_id: 'reading-id-ghi', segments_affected: ['new-segment-id'] },
        error: null
      })
      .mockResolvedValueOnce({
        data: { reading_id: 'reading-id-jkl', segments_affected: ['seg-closed', 'new-segment-id'] },
        error: null
      });
    supabaseRpcHost.rpc = mockRpc;

    const occRes = await recordMeterReading(
      'meter-id-123',
      1000,
      'occupancy_change',
      'user-id-xyz',
      'Student joined'
    );
    expect(occRes.readingId).toBe('reading-id-ghi');
    expect(occRes.segmentsAffected).toEqual(['new-segment-id']);

    const monthRes = await recordMeterReading(
      'meter-id-123',
      1200,
      'month_end',
      'user-id-xyz',
      'End of January'
    );
    expect(monthRes.readingId).toBe('reading-id-jkl');
    expect(monthRes.segmentsAffected).toEqual(['seg-closed', 'new-segment-id']);
  });

  test('preserves RPC errors and SQLSTATE 42501 without falling back to direct table inserts', async () => {
    const mockRpc = vi.fn().mockResolvedValue({
      data: null,
      error: {
        code: '42501',
        message: 'Unauthorized: You do not own this hostel',
        details: 'owner mismatch'
      }
    });
    const authClient = { rpc: mockRpc, from: vi.fn() };

    await expect(
      recordMeterReading('invalid-meter-id', 1000, 'initial', 'user-id-xyz', undefined, authClient)
    ).rejects.toMatchObject({
      code: '42501',
      message: 'Unauthorized: You do not own this hostel',
      details: 'owner mismatch'
    });

    expect(authClient.from).not.toHaveBeenCalled();
    expect(supabaseServer.from).not.toHaveBeenCalled();
  });

  test('fails closed with 503 ATOMIC_RPC_UNAVAILABLE when atomic RPC migration is missing', async () => {
    const mockRpc = vi.fn().mockResolvedValue({
      data: null,
      error: { code: 'PGRST202', message: 'Could not find the function public.record_meter_reading_atomic' }
    });
    supabaseRpcHost.rpc = mockRpc;

    await expect(
      recordMeterReading('meter-id-123', 1000, 'initial', 'user-id-xyz')
    ).rejects.toMatchObject({
      code: 'PGRST202',
      statusCode: 503
    });
    expect(supabaseServer.from).not.toHaveBeenCalled();
  });

  test('throws explicit error on empty or malformed RPC payload and passes null notes when omitted', async () => {
    const mockRpc = vi
      .fn()
      .mockResolvedValueOnce({ data: { reading_id: 'reading-id-mno' }, error: null })
      .mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: '{invalid-json', error: null });
    supabaseRpcHost.rpc = mockRpc;

    const ok = await recordMeterReading('meter-id-123', 1500, 'manual_check', 'user-id-xyz');
    expect(ok.readingId).toBe('reading-id-mno');
    expect(mockRpc).toHaveBeenCalledWith('record_meter_reading_atomic', {
      p_meter_id: 'meter-id-123',
      p_reading_value: 1500,
      p_reason: 'manual_check',
      p_recorded_by: 'user-id-xyz',
      p_notes: null
    });

    await expect(
      recordMeterReading('meter-id-123', 1500, 'manual_check', 'user-id-xyz')
    ).rejects.toMatchObject({ code: 'INVALID_RPC_RESPONSE', statusCode: 500 });

    await expect(
      recordMeterReading('meter-id-123', 1500, 'manual_check', 'user-id-xyz')
    ).rejects.toMatchObject({ code: 'INVALID_RPC_RESPONSE', statusCode: 500 });
  });
});

describe('Edge Cases', () => {
  const supabaseFromHost = supabaseServer as unknown as {
    from: (...args: unknown[]) => unknown;
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('validateMeterReading: handles exactly 1000 unit consumption (no warning)', async () => {
    const mockPreviousReading = {
      reading_value: 1000,
      reading_timestamp: '2024-01-15T10:00:00Z'
    };

    const mockFrom = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          order: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: mockPreviousReading,
                error: null
              })
            })
          })
        })
      })
    });

    supabaseFromHost.from = mockFrom;

    // Test: Exactly 1000 units should NOT trigger warning
    const result = await validateMeterReading(
      'meter-id-123',
      2000,
      new Date('2024-01-16T10:00:00Z')
    );

    expect(result.isValid).toBe(true);
    expect(result.warnings).toHaveLength(0);
  });

  test('validateMeterReading: handles 1001 unit consumption (triggers warning)', async () => {
    const mockPreviousReading = {
      reading_value: 1000,
      reading_timestamp: '2024-01-15T10:00:00Z'
    };

    const mockFrom = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          order: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: mockPreviousReading,
                error: null
              })
            })
          })
        })
      })
    });

    supabaseFromHost.from = mockFrom;

    // Test: 1001 units should trigger warning
    const result = await validateMeterReading(
      'meter-id-123',
      2001,
      new Date('2024-01-16T10:00:00Z')
    );

    expect(result.isValid).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('1001 units');
  });
});
