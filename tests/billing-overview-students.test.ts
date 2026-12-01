import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockRpc = vi.fn();
const mockFrom = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => ({
    auth: {
      getUser: vi.fn().mockResolvedValue({
        data: { user: { id: 'owner-user-id', email: 'owner@example.com' } },
        error: null,
      }),
    },
  })),
  supabaseServer: {
    rpc: (...args: unknown[]) => mockRpc(...args),
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

describe('Billing Overview API — Allocated Students & Rooms (Issue A)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns HTTP 400 when hostel_id or billing_month is missing', async () => {
    const { GET } = await import('@/app/api/billing/overview/route');

    const reqMissingHostel = new NextRequest('http://localhost:3000/api/billing/overview?billing_month=2026-10');
    const resMissingHostel = await GET(reqMissingHostel);
    expect(resMissingHostel.status).toBe(400);

    const reqMissingMonth = new NextRequest('http://localhost:3000/api/billing/overview?hostel_id=123e4567-e89b-12d3-a456-426614174000');
    const resMissingMonth = await GET(reqMissingMonth);
    expect(resMissingMonth.status).toBe(400);
  });

  it('returns both rooms and allocated students with authoritative states', async () => {
    const { GET } = await import('@/app/api/billing/overview/route');

    const mockProfile = { id: 'owner-profile-id', role: 'hostel_owner', user_id: 'owner-user-id' };
    const mockHostel = { id: '123e4567-e89b-12d3-a456-426614174000', owner_id: 'owner-user-id' };
    const mockRooms = [
      { id: 'room-1', room_number: '101', floor: 1, capacity: 2, occupancy: 2 },
      { id: 'room-2', room_number: '102', floor: 1, capacity: 1, occupancy: 0 },
    ];
    const mockMeters = [
      { id: 'meter-1', room_id: 'room-1', meter_number: 'MTR-101', status: 'active' },
    ];
    const mockReadings = [
      { id: 'read-1', meter_id: 'meter-1', room_id: 'room-1', reading_value: 200, reading_timestamp: '2026-10-31T00:00:00Z', reason: 'month_end' },
      { id: 'read-0', meter_id: 'meter-1', room_id: 'room-1', reading_value: 100, reading_timestamp: '2026-10-01T00:00:00Z', reason: 'initial' },
    ];
    const mockSegments = [
      {
        id: 'seg-1',
        room_id: 'room-1',
        meter_id: 'meter-1',
        start_date: '2026-10-01T00:00:00Z',
        end_date: '2026-10-31T00:00:00Z',
        consumption_units: 100,
        total_cost_paise: 100000,
        segment_type: 'occupied',
        occupant_count: 2,
        rate_per_unit: 10,
      },
    ];
    const mockCharges = [
      {
        id: 'charge-1',
        segment_id: 'seg-1',
        student_id: 'student-1',
        room_id: 'room-1',
        charge_amount_paise: 50000,
        billing_month: '2026-10',
      },
    ];
    const mockFees = [
      {
        id: 'fee-1',
        allocation_id: 'alloc-1',
        student_id: 'student-1',
        room_id: 'room-1',
        amount_due: 500,
        amount: 500,
        status: 'paid',
        due_date: '2026-11-05',
        month_year: '2026-10',
      },
    ];
    const mockSegmentOccupants = [
      { segment_id: 'seg-1', student_id: 'student-1', allocation_id: 'alloc-1' },
      { segment_id: 'seg-1', student_id: 'student-2', allocation_id: 'alloc-2' },
    ];
    const mockPayments = [
      { id: 'pay-1', fee_id: 'fee-1', amount: 1000, status: 'completed' },
    ];
    const mockAllocations = [
      {
        id: 'alloc-1',
        room_id: 'room-1',
        student_id: 'student-1',
        student_name: 'John Doe',
        student_email: 'john@example.com',
        start_date: '2026-10-01',
        end_date: null,
        active: true,
        students: null,
      },
      {
        id: 'alloc-2',
        room_id: 'room-1',
        student_id: 'student-2',
        student_name: 'Jane Smith',
        student_email: 'jane@example.com',
        start_date: '2026-10-01',
        end_date: null,
        active: true,
        students: null,
      },
    ];

    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () => Promise.resolve({ data: mockProfile, error: null }),
            }),
          }),
        };
      }
      if (table === 'hostels') {
        return {
          select: () => ({
            eq: () => ({
              single: () => Promise.resolve({ data: mockHostel, error: null }),
            }),
          }),
        };
      }
      if (table === 'rooms') {
        return {
          select: () => ({
            eq: () => ({
              order: () => Promise.resolve({ data: mockRooms, error: null }),
            }),
          }),
        };
      }
      if (table === 'electricity_meters') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => Promise.resolve({ data: mockMeters, error: null }),
            }),
          }),
        };
      }
      if (table === 'meter_readings') {
        return {
          select: () => ({
            eq: () => ({
              order: () => Promise.resolve({ data: mockReadings, error: null }),
            }),
          }),
        };
      }
      if (table === 'billing_segments') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => Promise.resolve({ data: mockSegments, error: null }),
            }),
          }),
        };
      }
      if (table === 'student_electricity_charges') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => Promise.resolve({ data: mockCharges, error: null }),
            }),
          }),
        };
      }
      if (table === 'student_fees') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => Promise.resolve({ data: mockFees, error: null }),
            }),
          }),
        };
      }
      if (table === 'segment_occupants') {
        return {
          select: () => ({
            in: () => Promise.resolve({ data: mockSegmentOccupants, error: null }),
          }),
        };
      }
      if (table === 'payments') {
        return {
          select: () => ({
            in: () => Promise.resolve({ data: mockPayments, error: null }),
          }),
        };
      }
      if (table === 'room_allocations') {
        return {
          select: () => ({
            eq: () => ({
              lte: () => ({
                or: () => Promise.resolve({ data: mockAllocations, error: null }),
              }),
            }),
          }),
        };
      }
      return {
        select: () => Promise.resolve({ data: [], error: null }),
      };
    });

    const req = new NextRequest(
      'http://localhost:3000/api/billing/overview?hostel_id=123e4567-e89b-12d3-a456-426614174000&billing_month=2026-10'
    );
    const res = await GET(req);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.rooms).toHaveLength(2); // Never drops unmetered or empty rooms
    expect(body.students).toHaveLength(2); // Displays allocated students!

    // Student 1 has paid fee and valid charges
    const student1 = body.students.find((s: { student_id: string }) => s.student_id === 'student-1');
    expect(student1).toBeDefined();
    expect(student1.status).toBe('paid');
    expect(student1.charge_amount_rupees).toBe(500);

    // Student 2 has recorded unbilled segments (seg-1 exists for room-1, but charges not generated)
    const student2 = body.students.find((s: { student_id: string }) => s.student_id === 'student-2');
    expect(student2).toBeDefined();
    expect(student2.status).toBe('recorded_unbilled');

    // Summary totals
    expect(body.summary.total_students).toBe(2);
    expect(body.summary.total_metered_rooms).toBe(1);
  });

  it('carries prior-month open segment on month rollover without leaking historical closed totals or charging new roommates', async () => {
    const { GET } = await import('@/app/api/billing/overview/route');

    const hostelId = '123e4567-e89b-12d3-a456-426614174099';
    const mockProfile = { id: 'owner-profile-id', role: 'hostel_owner', user_id: 'owner-user-id' };
    const mockHostel = { id: hostelId, owner_id: 'owner-user-id' };
    const mockRooms = [{ id: 'room-101', room_number: '101', floor: 1, capacity: 2, occupancy: 2 }];
    const mockMeters = [{ id: 'meter-101', room_id: 'room-101', meter_number: '101', status: 'active' }];
    const mockReadings = [
      { id: 'r-nov', meter_id: 'meter-101', room_id: 'room-101', reading_value: 2927.96, reading_timestamp: '2026-11-16T18:51:14Z', reason: 'occupancy_change' },
    ];
    // December query returns 0 segments closed/started in December, while rollover lookup finds the November open segment
    const mockDecSegments: Array<Record<string, unknown>> = [];
    const mockOpenNovSegment = [
      {
        id: 'seg-nov-open',
        room_id: 'room-101',
        meter_id: 'meter-101',
        start_date: '2026-11-16T18:51:14Z',
        end_date: null,
        consumption_units: null,
        total_cost_paise: null,
        segment_type: 'occupied',
        occupant_count: 1,
        rate_per_unit: 9.5,
        billing_month: '2026-11',
      },
    ];
    const mockAllocations = [
      {
        id: 'alloc-stay-a',
        room_id: 'room-101',
        student_id: 'stu-a',
        student_name: 'Student A',
        student_email: 'a@example.com',
        start_date: '2026-08-11',
        end_date: null,
        active: true,
        students: null,
      },
      {
        id: 'alloc-new-roommate',
        room_id: 'room-101',
        student_id: 'stu-new',
        student_name: 'New Roommate',
        student_email: 'new@example.com',
        start_date: '2026-12-01',
        end_date: null,
        active: true,
        students: null,
      },
    ];
    const mockSegmentOccupants = [
      { segment_id: 'seg-nov-open', student_id: 'stu-a', allocation_id: 'alloc-stay-a' },
    ];

    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return { select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: mockProfile, error: null }) }) }) };
      }
      if (table === 'hostels') {
        return { select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockHostel, error: null }) }) }) };
      }
      if (table === 'rooms') {
        return { select: () => ({ eq: () => ({ order: () => Promise.resolve({ data: mockRooms, error: null }) }) }) };
      }
      if (table === 'electricity_meters') {
        return { select: () => ({ eq: () => ({ eq: () => Promise.resolve({ data: mockMeters, error: null }) }) }) };
      }
      if (table === 'meter_readings') {
        return { select: () => ({ eq: () => ({ order: () => Promise.resolve({ data: mockReadings, error: null }) }) }) };
      }
      if (table === 'billing_segments') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => Promise.resolve({ data: mockDecSegments, error: null }),
              is: () => Promise.resolve({ data: mockOpenNovSegment, error: null }),
            }),
          }),
        };
      }
      if (table === 'student_electricity_charges') {
        return { select: () => ({ eq: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) }) };
      }
      if (table === 'student_fees') {
        return { select: () => ({ eq: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) }) };
      }
      if (table === 'segment_occupants') {
        return { select: () => ({ in: () => Promise.resolve({ data: mockSegmentOccupants, error: null }) }) };
      }
      if (table === 'payments') {
        return { select: () => ({ in: () => Promise.resolve({ data: [], error: null }) }) };
      }
      if (table === 'room_allocations') {
        return { select: () => ({ eq: () => ({ lte: () => ({ or: () => Promise.resolve({ data: mockAllocations, error: null }) }) }) }) };
      }
      return { select: () => Promise.resolve({ data: [], error: null }) };
    });

    const req = new NextRequest(
      `http://localhost:3000/api/billing/overview?hostel_id=${hostelId}&billing_month=2026-12`
    );
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    // Room 101 surfaces active Cycle in Progress from Nov rollover with isolated 0 Dec closed totals
    const room101 = body.rooms.find((r: { room_id: string }) => r.room_id === 'room-101');
    expect(room101.is_cycle_in_progress).toBe(true);
    expect(room101.status_label).toBe('Cycle in Progress');
    expect(room101.total_consumption).toBe(0);
    expect(room101.total_revenue_paise).toBe(0);

    // Student A continues in open cycle; New Roommate awaiting_allocation_reading and does not inherit closed/open cycles
    const stuA = body.students.find((s: { allocation_id: string }) => s.allocation_id === 'alloc-stay-a');
    expect(stuA.status).toBe('awaiting_month_end_reading');
    const newMate = body.students.find((s: { allocation_id: string }) => s.allocation_id === 'alloc-new-roommate');
    expect(newMate.status).toBe('awaiting_allocation_reading');
    expect(newMate.consumption_units).toBe(0);
    expect(newMate.charge_amount_paise).toBe(0);
  });

  it('prevents returning same-day Allocation 2 and newly joined roommate from inheriting closed room segments as recorded_unbilled', async () => {
    const { GET } = await import('@/app/api/billing/overview/route');

    const hostelId = '123e4567-e89b-12d3-a456-426614174088';
    const mockProfile = { id: 'owner-profile-id', role: 'hostel_owner', user_id: 'owner-user-id' };
    const mockHostel = { id: hostelId, owner_id: 'owner-user-id' };
    const mockRooms = [{ id: 'room-101', room_number: '101', floor: 1, capacity: 2, occupancy: 2 }];
    const mockMeters = [{ id: 'meter-101', room_id: 'room-101', meter_number: '101', status: 'active' }];
    const mockReadings = [
      { id: 'r-close', meter_id: 'meter-101', room_id: 'room-101', reading_value: 1500, reading_timestamp: '2026-11-16T10:00:00Z', reason: 'occupancy_change' },
    ];
    const mockSegments = [
      {
        id: 'seg-old-closed',
        room_id: 'room-101',
        meter_id: 'meter-101',
        start_date: '2026-11-01T10:00:00Z',
        end_date: '2026-11-16T10:00:00Z',
        consumption_units: 120,
        total_cost_paise: 120000,
        segment_type: 'occupied',
        occupant_count: 1,
        rate_per_unit: 10,
      },
    ];
    const mockCharges = [
      { id: 'chg-old', segment_id: 'seg-old-closed', student_id: 'stu-ret', room_id: 'room-101', charge_amount_paise: 120000, billing_month: '2026-11' },
    ];
    const mockAllocations = [
      {
        id: 'alloc-old-1',
        room_id: 'room-101',
        student_id: 'stu-ret',
        student_name: 'Returning Student',
        start_date: '2026-11-01',
        end_date: '2026-11-16',
        active: false,
        students: null,
      },
      {
        id: 'alloc-new-2',
        room_id: 'room-101',
        student_id: 'stu-ret',
        student_name: 'Returning Student',
        start_date: '2026-11-16',
        end_date: null,
        active: true,
        students: null,
      },
      {
        id: 'alloc-roommate-new',
        room_id: 'room-101',
        student_id: 'stu-mate-2',
        student_name: 'New Roommate',
        start_date: '2026-11-18',
        end_date: null,
        active: true,
        students: null,
      },
    ];
    const mockSegmentOccupants = [
      { segment_id: 'seg-old-closed', student_id: 'stu-ret', allocation_id: 'alloc-old-1' },
    ];

    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') return { select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: mockProfile, error: null }) }) }) };
      if (table === 'hostels') return { select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockHostel, error: null }) }) }) };
      if (table === 'rooms') return { select: () => ({ eq: () => ({ order: () => Promise.resolve({ data: mockRooms, error: null }) }) }) };
      if (table === 'electricity_meters') return { select: () => ({ eq: () => ({ eq: () => Promise.resolve({ data: mockMeters, error: null }) }) }) };
      if (table === 'meter_readings') return { select: () => ({ eq: () => ({ order: () => Promise.resolve({ data: mockReadings, error: null }) }) }) };
      if (table === 'billing_segments') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => Promise.resolve({ data: mockSegments, error: null }),
              is: () => Promise.resolve({ data: [], error: null }),
            }),
          }),
        };
      }
      if (table === 'student_electricity_charges') return { select: () => ({ eq: () => ({ eq: () => Promise.resolve({ data: mockCharges, error: null }) }) }) };
      if (table === 'student_fees') return { select: () => ({ eq: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) }) };
      if (table === 'segment_occupants') return { select: () => ({ in: () => Promise.resolve({ data: mockSegmentOccupants, error: null }) }) };
      if (table === 'payments') return { select: () => ({ in: () => Promise.resolve({ data: [], error: null }) }) };
      if (table === 'room_allocations') return { select: () => ({ eq: () => ({ lte: () => ({ or: () => Promise.resolve({ data: mockAllocations, error: null }) }) }) }) };
      return { select: () => Promise.resolve({ data: [], error: null }) };
    });

    const req = new NextRequest(`http://localhost:3000/api/billing/overview?hostel_id=${hostelId}&billing_month=2026-11`);
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    const oldRow = body.students.find((s: { allocation_id: string }) => s.allocation_id === 'alloc-old-1');
    const newRow = body.students.find((s: { allocation_id: string }) => s.allocation_id === 'alloc-new-2');
    const mateRow = body.students.find((s: { allocation_id: string }) => s.allocation_id === 'alloc-roommate-new');

    expect(oldRow.consumption_units).toBe(120);
    expect(oldRow.charge_amount_paise).toBe(120000);

    // Neither Allocation 2 (same student same-day re-checkin) nor New Roommate gets seg-old-closed's 120 kWh!
    expect(newRow.consumption_units).toBe(0);
    expect(newRow.charge_amount_paise).toBe(0);
    expect(newRow.status).not.toBe('recorded_unbilled');

    expect(mateRow.consumption_units).toBe(0);
    expect(mateRow.charge_amount_paise).toBe(0);
    expect(mateRow.status).toBe('awaiting_allocation_reading');
  });
});
