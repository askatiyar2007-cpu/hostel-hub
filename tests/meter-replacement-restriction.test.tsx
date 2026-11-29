import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const HOSTEL_ID = '11111111-1111-1111-1111-111111111111';
const ROOM_ID = '22222222-2222-2222-2222-222222222222';
const METER_ID = '33333333-3333-3333-3333-333333333333';
const OWNER_ID = '44444444-4444-4444-4444-444444444444';

let mockAuthUser: { id: string; email: string } | null = {
  id: OWNER_ID,
  email: 'owner@staykosh.test',
};

const mockAuthFrom = vi.fn();
const mockServerFrom = vi.fn();
const mockServerRpc = vi.fn();
const mockReplacePhysicalMeter = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => ({
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: mockAuthUser },
        error: mockAuthUser ? null : new Error('Unauthorized'),
      })),
    },
    from: (...args: unknown[]) => mockAuthFrom(...args),
    rpc: (...args: unknown[]) => mockServerRpc(...args),
  })),
  supabaseServer: {
    from: (...args: unknown[]) => mockServerFrom(...args),
    rpc: (...args: unknown[]) => mockServerRpc(...args),
  },
}));

vi.mock('@/lib/electricity/meter-replacement', () => ({
  replacePhysicalMeter: (...args: unknown[]) => mockReplacePhysicalMeter(...args),
}));

vi.mock('@/lib/auth/context', () => ({
  useAuth: () => ({
    user: mockAuthUser,
    profile: { id: 'prof-1', user_id: OWNER_ID, role: 'owner', full_name: 'Owner User' },
    loading: false,
  }),
}));

vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('@/lib/utils/get-auth-headers', () => ({
  getAuthHeaders: vi.fn(async (extra?: Record<string, string>) => ({
    Authorization: 'Bearer test-token',
    ...extra,
  })),
}));

describe('Physical Meter Replacement Temporary Restriction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthUser = { id: OWNER_ID, email: 'owner@staykosh.test' };
  });

  it('POST /api/meters/replace returns 401 when unauthenticated and 503 with zero DB calls when authenticated', async () => {
    const { POST } = await import('@/app/api/meters/replace/route');

    mockAuthUser = null;
    const unauthRes = await POST(
      new NextRequest('http://localhost:3000/api/meters/replace', {
        method: 'POST',
        body: JSON.stringify({}),
      })
    );
    expect(unauthRes.status).toBe(401);

    mockAuthUser = { id: OWNER_ID, email: 'owner@staykosh.test' };
    const res = await POST(
      new NextRequest('http://localhost:3000/api/meters/replace', {
        method: 'POST',
        body: JSON.stringify({
          old_meter_id: METER_ID,
          new_meter_number: 'MTR-101-B',
          initial_reading: 0,
        }),
      })
    );

    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({
      error: 'Physical meter replacement is temporarily unavailable for maintenance.',
    });
    expect(mockAuthFrom).not.toHaveBeenCalled();
    expect(mockServerFrom).not.toHaveBeenCalled();
    expect(mockServerRpc).not.toHaveBeenCalled();
    expect(mockReplacePhysicalMeter).not.toHaveBeenCalled();
  });

  it('POST /api/meters/[meterId]/replace returns 401 when unauthenticated and 503 with zero DB calls when authenticated', async () => {
    const { POST } = await import('@/app/api/meters/[meterId]/replace/route');

    mockAuthUser = null;
    const unauthRes = await POST(
      new NextRequest(`http://localhost:3000/api/meters/${METER_ID}/replace`, {
        method: 'POST',
        body: JSON.stringify({}),
      })
    );
    expect(unauthRes.status).toBe(401);

    mockAuthUser = { id: OWNER_ID, email: 'owner@staykosh.test' };
    const res = await POST(
      new NextRequest(`http://localhost:3000/api/meters/${METER_ID}/replace`, {
        method: 'POST',
        body: JSON.stringify({
          new_meter_number: 'MTR-101-B',
          initial_reading: 10,
        }),
      })
    );

    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({
      error: 'Physical meter replacement is temporarily unavailable for maintenance.',
    });
    expect(mockAuthFrom).not.toHaveBeenCalled();
    expect(mockServerFrom).not.toHaveBeenCalled();
    expect(mockServerRpc).not.toHaveBeenCalled();
    expect(mockReplacePhysicalMeter).not.toHaveBeenCalled();
  });

  it('GET /api/meters and POST /api/readings/record remain operational while replacement is restricted', async () => {
    const { GET: listMeters } = await import('@/app/api/meters/route');
    const { POST: recordReading } = await import('@/app/api/readings/record/route');

    mockServerFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: 'prof-1', role: 'owner', user_id: OWNER_ID },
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
                data: { id: HOSTEL_ID, owner_id: OWNER_ID, name: 'Test Hostel' },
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
      if (table === 'room_allocations') {
        return {
          select: () => ({
            eq: () => ({
              eq: async () => ({
                data: [{ id: 'alloc-1', student_id: 'stu-1', active: true }],
                error: null,
              }),
            }),
          }),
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
                      data: { id: 'seg-1', segment_occupants: [{ allocation_id: 'alloc-1' }] },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'meter_readings') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                gte: () => ({
                  order: () => ({
                    limit: () => ({
                      maybeSingle: async () => ({ data: null, error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      return {};
    });

    mockAuthFrom.mockImplementation((table: string) => {
      if (table === 'electricity_meters') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: {
                  id: METER_ID,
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
        const query = {
          eq: () => query,
          gte: () => query,
          order: () => query,
          limit: () => query,
          maybeSingle: async () => ({ data: null, error: null }),
        };
        return {
          select: () => query,
        };
      }
      return {};
    });

    mockServerRpc.mockImplementation(async (fnName: string) => {
      if (fnName === 'get_meters_list') {
        return {
          data: [
            {
              id: METER_ID,
              room_id: ROOM_ID,
              room_number: '101',
              meter_number: 'MTR-101',
              status: 'active',
              last_reading: { value: 250, timestamp: '2026-11-28T10:00:00Z' },
              open_segment_id: 'seg-1',
              pending_reading: false,
            },
          ],
          error: null,
        };
      }
      if (fnName === 'record_meter_reading_atomic') {
        return {
          data: { reading_id: 'reading-new-1', segments_affected: ['seg-1'] },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const listRes = await listMeters(
      new NextRequest(`http://localhost:3000/api/meters?hostel_id=${HOSTEL_ID}`)
    );
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.total_count).toBe(1);
    expect(listJson.meters[0].meter_number).toBe('MTR-101');

    const recordRes = await recordReading(
      new NextRequest('http://localhost:3000/api/readings/record', {
        method: 'POST',
        body: JSON.stringify({
          meter_id: METER_ID,
          reading_value: 250,
          reason: 'initial',
        }),
      })
    );
    expect(recordRes.status).toBe(201);
    const recordJson = await recordRes.json();
    expect(recordJson.reading_id).toBe('reading-new-1');
    expect(mockReplacePhysicalMeter).not.toHaveBeenCalled();
  });

  it('Owner Meters UI disables Replace Physical Meter, shows Temporarily unavailable message, and preserves normal controls', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/api/hostels/owner')) {
        return {
          ok: true,
          json: async () => ({ hostels: [{ id: HOSTEL_ID, name: 'Test Hostel' }] }),
        } as unknown as Response;
      }
      if (url.includes('/api/meters?')) {
        return {
          ok: true,
          json: async () => ({
            meters: [
              {
                id: METER_ID,
                room_id: ROOM_ID,
                room_number: '101',
                meter_number: 'MTR-101',
                status: 'active',
                last_reading: { value: 250, timestamp: '2026-11-28T10:00:00Z' },
                open_segment_id: 'seg-1',
                pending_reading: false,
              },
            ],
          }),
        } as unknown as Response;
      }
      return {
        ok: true,
        json: async () => ({ rooms: [] }),
      } as unknown as Response;
    });

    vi.stubGlobal('fetch', fetchMock);

    const { default: MeterManagementPage } = await import('@/app/owner/electricity/meters/page');
    render(<MeterManagementPage />);

    await waitFor(() => {
      expect(screen.getByText('MTR-101')).toBeInTheDocument();
    });

    const replaceBtn = screen.getByRole('button', { name: /Replace Physical Meter/i });
    expect(replaceBtn).toBeDisabled();
    expect(replaceBtn).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText(/Temporarily unavailable for maintenance\./i)).toBeInTheDocument();

    fireEvent.click(replaceBtn);
    expect(screen.queryByRole('button', { name: /Confirm Replacement/i })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([calledUrl]) => String(calledUrl).includes('/replace'))).toBe(false);

    // Normal meter reading, history, add, and bulk create actions remain intact and enabled
    expect(screen.getByRole('button', { name: 'History' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Record Reading' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: /Add Meter/i })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: /Bulk Create Meters/i })).not.toBeDisabled();
  });
});
