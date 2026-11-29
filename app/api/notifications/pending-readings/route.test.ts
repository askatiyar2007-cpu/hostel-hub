import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockAuthGetUser = vi.fn();
const mockFrom = vi.fn();
const mockRpc = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => ({
    auth: {
      getUser: (...args: unknown[]) => mockAuthGetUser(...args),
    },
  })),
  supabaseServer: {
    from: (...args: unknown[]) => mockFrom(...args),
    rpc: (...args: unknown[]) => mockRpc(...args),
  },
}));

const { GET } = await import('./route');

interface PendingEventFixture {
  id: string;
  room_id: string;
  student_id: string;
  allocation_id: string | null;
  reading_deadline: string;
  change_type: 'student_join' | 'student_leave';
  change_timestamp: string;
}

describe('GET /api/notifications/pending-readings', () => {
  const mockUserId = '123e4567-e89b-12d3-a456-426614174000';
  const mockHostelId = '123e4567-e89b-12d3-a456-426614174001';
  const mockRoomId = '123e4567-e89b-12d3-a456-426614174002';
  const mockMeterId = '123e4567-e89b-12d3-a456-426614174003';
  const mockRoomId2 = '123e4567-e89b-12d3-a456-426614174005';
  const mockMeterId2 = '123e4567-e89b-12d3-a456-426614174006';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const createMockRequest = (hostelId?: string) => {
    const url = hostelId
      ? `http://localhost:3000/api/notifications/pending-readings?hostel_id=${hostelId}`
      : 'http://localhost:3000/api/notifications/pending-readings';

    return new NextRequest(url);
  };

  function setupPendingReadingsFrom(options?: {
    role?: string;
    hostelOwnerId?: string;
    occupancyEvents?: PendingEventFixture[] | null;
    occupancyError?: { message: string } | null;
    rooms?: Array<{ id: string; room_number: string }>;
    meters?: Array<{ id: string; room_id: string; meter_number: string; status: string }>;
    allocations?: Array<{ id: string; student_name: string | null }>;
    students?: Array<{ id: string; student_name?: string | null; profiles?: { full_name?: string | null } | Array<{ full_name?: string | null }> }>;
    onOccupancySelect?: (selectArg: string) => void;
    onOccupancyEq?: (col: string, val: unknown) => void;
    onHostelEq?: (col: string, val: unknown) => void;
  }) {
    const opts = options || {};
    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: { id: mockUserId, role: opts.role ?? 'owner', user_id: mockUserId },
                error: null,
              }),
            }),
          }),
        };
      }

      if (table === 'hostels') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockImplementation((col: string, val: unknown) => {
              opts.onHostelEq?.(col, val);
              return {
                single: vi.fn().mockResolvedValue({
                  data: {
                    id: mockHostelId,
                    owner_id: opts.hostelOwnerId ?? mockUserId,
                    name: 'Test Hostel',
                  },
                  error: null,
                }),
              };
            }),
          }),
        };
      }

      if (table === 'occupancy_change_events') {
        return {
          select: vi.fn().mockImplementation((selectArg: string) => {
            opts.onOccupancySelect?.(selectArg);
            return {
              eq: vi.fn().mockImplementation((col1: string, val1: unknown) => {
                opts.onOccupancyEq?.(col1, val1);
                return {
                  eq: vi.fn().mockImplementation((col2: string, val2: unknown) => {
                    opts.onOccupancyEq?.(col2, val2);
                    return {
                      order: vi.fn().mockResolvedValue({
                        data: opts.occupancyEvents ?? [],
                        error: opts.occupancyError ?? null,
                      }),
                    };
                  }),
                };
              }),
            };
          }),
        };
      }

      if (table === 'rooms') {
        return {
          select: vi.fn().mockReturnValue({
            in: vi.fn().mockResolvedValue({
              data: opts.rooms ?? [{ id: mockRoomId, room_number: '101' }],
              error: null,
            }),
          }),
        };
      }

      if (table === 'electricity_meters') {
        return {
          select: vi.fn().mockReturnValue({
            in: vi.fn().mockReturnValue({
              eq: vi.fn().mockImplementation((col: string, val: unknown) => {
                const allMeters = opts.meters ?? [
                  { id: mockMeterId, room_id: mockRoomId, meter_number: 'MTR001', status: 'active' },
                ];
                const filtered = col === 'status' ? allMeters.filter((m) => m.status === val) : allMeters;
                return Promise.resolve({ data: filtered, error: null });
              }),
            }),
          }),
        };
      }

      if (table === 'room_allocations') {
        return {
          select: vi.fn().mockReturnValue({
            in: vi.fn().mockResolvedValue({
              data: opts.allocations ?? [],
              error: null,
            }),
          }),
        };
      }

      if (table === 'students') {
        return {
          select: vi.fn().mockReturnValue({
            in: vi.fn().mockResolvedValue({
              data: opts.students ?? [],
              error: null,
            }),
          }),
        };
      }

      return { select: vi.fn(), eq: vi.fn() };
    });
  }

  describe('Authentication', () => {
    it('should return 401 if user is not authenticated', async () => {
      mockAuthGetUser.mockResolvedValue({
        data: { user: null },
        error: new Error('Not authenticated'),
      });

      const req = createMockRequest(mockHostelId);
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(401);
      expect(data.error).toBe('Unauthorized');
    });

    it('should return 403 if user profile is not found', async () => {
      mockAuthGetUser.mockResolvedValue({
        data: { user: { id: mockUserId } },
        error: null,
      });

      mockFrom.mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({
              data: null,
              error: null,
            }),
          }),
        }),
      });

      const req = createMockRequest(mockHostelId);
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(403);
      expect(data.error).toBe('User profile not found');
    });

    it('should return 403 if user is not an owner', async () => {
      mockAuthGetUser.mockResolvedValue({
        data: { user: { id: mockUserId } },
        error: null,
      });

      setupPendingReadingsFrom({ role: 'student' });

      const req = createMockRequest(mockHostelId);
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(403);
      expect(data.error).toBe('Forbidden: Only hostel owners can view pending readings');
    });
  });

  describe('Validation', () => {
    beforeEach(() => {
      mockAuthGetUser.mockResolvedValue({
        data: { user: { id: mockUserId } },
        error: null,
      });
    });

    it('should return 400 if hostel_id is missing', async () => {
      setupPendingReadingsFrom();

      const req = createMockRequest();
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toBe('Missing required query parameter: hostel_id');
    });

    it('should return 400 if hostel_id is not a valid UUID', async () => {
      setupPendingReadingsFrom();

      const req = createMockRequest('invalid-uuid');
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toBe('Invalid query parameters');
    });
  });

  describe('Authorization', () => {
    beforeEach(() => {
      mockAuthGetUser.mockResolvedValue({
        data: { user: { id: mockUserId } },
        error: null,
      });
    });

    it('should return 404 if hostel does not exist', async () => {
      mockFrom.mockImplementation((table: string) => {
        if (table === 'profiles') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({
                  data: { id: mockUserId, role: 'owner', user_id: mockUserId },
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'hostels') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: null,
                  error: { message: 'Not found' },
                }),
              }),
            }),
          };
        }
        return { select: vi.fn(), eq: vi.fn() };
      });

      const req = createMockRequest(mockHostelId);
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(404);
      expect(data.error).toBe('Hostel not found');
    });

    it('should return 403 if user does not own the hostel', async () => {
      const otherUserId = '123e4567-e89b-12d3-a456-426614174099';
      setupPendingReadingsFrom({ hostelOwnerId: otherUserId });

      const req = createMockRequest(mockHostelId);
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(403);
      expect(data.error).toBe('Forbidden: You do not own this hostel');
    });
  });

  describe('Success Cases', () => {
    beforeEach(() => {
      mockAuthGetUser.mockResolvedValue({
        data: { user: { id: mockUserId } },
        error: null,
      });
    });

    it('should return empty list with HTTP 200 and no invalid FK embeds when no pending readings exist', async () => {
      let selectClause = '';
      const eqFilters: Array<[string, unknown]> = [];
      const hostelFilters: Array<[string, unknown]> = [];

      setupPendingReadingsFrom({
        occupancyEvents: [],
        onOccupancySelect: (arg) => {
          selectClause = arg;
        },
        onOccupancyEq: (col, val) => {
          eqFilters.push([col, val]);
        },
        onHostelEq: (col, val) => {
          hostelFilters.push([col, val]);
        },
      });

      mockRpc.mockResolvedValue({
        data: [],
        error: null,
      });

      const req = createMockRequest(mockHostelId);
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toContain('no-store');
      expect(data.hostel_id).toBe(mockHostelId);
      expect(data.pending_count).toBe(0);
      expect(data.readings).toEqual([]);

      // Must query only flat columns on occupancy_change_events (no invalid profiles!inner or electricity_meters!inner embeds)
      expect(selectClause).not.toContain('!inner');
      expect(selectClause).not.toContain('profiles');
      expect(selectClause).not.toContain('electricity_meters');
      expect(selectClause).not.toContain('rooms');
      expect(hostelFilters).toContainEqual(['id', mockHostelId]);
      expect(eqFilters).toContainEqual(['hostel_id', mockHostelId]);
      expect(eqFilters).toContainEqual(['status', 'pending_reading']);
      expect(mockRpc).toHaveBeenCalledWith('get_month_end_pending_readings', {
        p_hostel_id: mockHostelId,
      });
    });

    it('should return occupancy change pending readings with high priority and resolve names safely', async () => {
      const mockOccupancyData: PendingEventFixture[] = [
        {
          id: 'evt-1',
          room_id: mockRoomId,
          student_id: 'stu-1',
          allocation_id: 'alloc-1',
          reading_deadline: '2024-01-15T10:00:00Z',
          change_type: 'student_join',
          change_timestamp: '2024-01-14T10:00:00Z',
        },
      ];

      setupPendingReadingsFrom({
        occupancyEvents: mockOccupancyData,
        rooms: [{ id: mockRoomId, room_number: '101' }],
        meters: [{ id: mockMeterId, room_id: mockRoomId, meter_number: 'MTR001', status: 'active' }],
        allocations: [{ id: 'alloc-1', student_name: null }],
        students: [{ id: 'stu-1', student_name: 'Fallback Name', profiles: { full_name: 'John Doe' } }],
      });

      mockRpc.mockResolvedValue({
        data: [],
        error: null,
      });

      const req = createMockRequest(mockHostelId);
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.hostel_id).toBe(mockHostelId);
      expect(data.pending_count).toBe(1);
      expect(data.readings).toHaveLength(1);
      expect(data.readings[0]).toMatchObject({
        room_id: mockRoomId,
        room_number: '101',
        meter_id: mockMeterId,
        meter_number: 'MTR001',
        reason: 'occupancy_change',
        priority: 'high',
        event_details: {
          change_type: 'student_join',
          student_name: 'John Doe',
        },
      });
    });

    it('should return month-end pending readings with medium priority', async () => {
      const mockMonthEndData = [
        {
          room_id: mockRoomId,
          room_number: '102',
          meter_id: mockMeterId,
          meter_number: 'MTR002',
          deadline: '2024-01-31T23:59:59Z',
        },
      ];

      setupPendingReadingsFrom({ occupancyEvents: [] });

      mockRpc.mockResolvedValue({
        data: mockMonthEndData,
        error: null,
      });

      const req = createMockRequest(mockHostelId);
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.hostel_id).toBe(mockHostelId);
      expect(data.pending_count).toBe(1);
      expect(data.readings).toHaveLength(1);
      expect(data.readings[0]).toMatchObject({
        room_id: mockRoomId,
        room_number: '102',
        meter_id: mockMeterId,
        meter_number: 'MTR002',
        reason: 'month_end',
        priority: 'medium',
      });
    });

    it('should combine and sort readings by priority (high before medium)', async () => {
      const mockOccupancyData: PendingEventFixture[] = [
        {
          id: 'evt-1',
          room_id: mockRoomId,
          student_id: 'stu-1',
          allocation_id: 'alloc-1',
          reading_deadline: '2024-01-20T10:00:00Z',
          change_type: 'student_leave',
          change_timestamp: '2024-01-19T10:00:00Z',
        },
      ];

      const mockMonthEndData = [
        {
          room_id: mockRoomId2,
          room_number: '102',
          meter_id: mockMeterId2,
          meter_number: 'MTR002',
          deadline: '2024-01-15T23:59:59Z',
        },
      ];

      setupPendingReadingsFrom({
        occupancyEvents: mockOccupancyData,
        rooms: [{ id: mockRoomId, room_number: '101' }],
        meters: [{ id: mockMeterId, room_id: mockRoomId, meter_number: 'MTR001', status: 'active' }],
        allocations: [{ id: 'alloc-1', student_name: 'Jane Smith' }],
      });

      mockRpc.mockResolvedValue({
        data: mockMonthEndData,
        error: null,
      });

      const req = createMockRequest(mockHostelId);
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.pending_count).toBe(2);
      expect(data.readings).toHaveLength(2);
      expect(data.readings[0].priority).toBe('high');
      expect(data.readings[0].reason).toBe('occupancy_change');
      expect(data.readings[0].event_details?.student_name).toBe('Jane Smith');
      expect(data.readings[1].priority).toBe('medium');
      expect(data.readings[1].reason).toBe('month_end');
    });

    it('should sort by deadline within same priority level', async () => {
      const mockOccupancyData: PendingEventFixture[] = [
        {
          id: 'evt-1',
          room_id: mockRoomId,
          student_id: 'stu-1',
          allocation_id: 'alloc-1',
          reading_deadline: '2024-01-20T10:00:00Z',
          change_type: 'student_join',
          change_timestamp: '2024-01-19T10:00:00Z',
        },
        {
          id: 'evt-2',
          room_id: mockRoomId2,
          student_id: 'stu-2',
          allocation_id: 'alloc-2',
          reading_deadline: '2024-01-15T10:00:00Z',
          change_type: 'student_leave',
          change_timestamp: '2024-01-14T10:00:00Z',
        },
      ];

      setupPendingReadingsFrom({
        occupancyEvents: mockOccupancyData,
        rooms: [
          { id: mockRoomId, room_number: '101' },
          { id: mockRoomId2, room_number: '102' },
        ],
        meters: [
          { id: mockMeterId, room_id: mockRoomId, meter_number: 'MTR001', status: 'active' },
          { id: mockMeterId2, room_id: mockRoomId2, meter_number: 'MTR002', status: 'active' },
        ],
        allocations: [
          { id: 'alloc-1', student_name: 'John Doe' },
          { id: 'alloc-2', student_name: 'Jane Smith' },
        ],
      });

      mockRpc.mockResolvedValue({
        data: [],
        error: null,
      });

      const req = createMockRequest(mockHostelId);
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.pending_count).toBe(2);
      expect(data.readings[0].deadline).toBe('2024-01-15T10:00:00Z');
      expect(data.readings[1].deadline).toBe('2024-01-20T10:00:00Z');
    });

    it('should handle month-end RPC function not existing gracefully', async () => {
      setupPendingReadingsFrom({ occupancyEvents: [] });

      mockRpc.mockResolvedValue({
        data: null,
        error: { message: 'Function not found' },
      });

      const req = createMockRequest(mockHostelId);
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.pending_count).toBe(0);
    });
  });

  describe('Error Handling', () => {
    beforeEach(() => {
      mockAuthGetUser.mockResolvedValue({
        data: { user: { id: mockUserId } },
        error: null,
      });
    });

    it('should return 500 if occupancy change query fails', async () => {
      setupPendingReadingsFrom({
        occupancyEvents: null,
        occupancyError: { message: 'Database error' },
      });

      const req = createMockRequest(mockHostelId);
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(500);
      expect(data.error).toBe('Failed to fetch occupancy change events');
    });
  });
});
