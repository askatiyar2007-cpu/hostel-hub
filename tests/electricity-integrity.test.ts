import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';

let mockAuthUser: { id: string; email: string } | null = {
  id: 'owner-user-1',
  email: 'owner@staykosh.test',
};

const mockRpc = vi.fn();
const mockFromServer = vi.fn();
const mockFromAuth = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => ({
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: mockAuthUser },
        error: mockAuthUser ? null : new Error('Unauthenticated'),
      })),
    },
    from: (...args: unknown[]) => mockFromAuth(...args),
    rpc: (...args: unknown[]) => mockRpc(...args),
  })),
  supabaseServer: {
    rpc: (...args: unknown[]) => mockRpc(...args),
    from: (...args: unknown[]) => mockFromServer(...args),
  },
}));

describe('StayKosh Electricity P0 Data Integrity & Lifecycle Suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRpc.mockResolvedValue({
      data: null,
      error: { code: 'PGRST202', message: 'Could not find the function' },
    });
    mockAuthUser = { id: 'owner-user-1', email: 'owner@staykosh.test' };
  });

  describe('1. Billing Overview — Allocation Isolation, Ghost Exclusion, Entire Room & Month-Year Fees', () => {
    it('isolates charges per allocation for returning students, excludes legacy ghosts, and preserves entire_room occupancy', async () => {
      const { GET } = await import('@/app/api/billing/overview/route');

      const hostelId = '11111111-1111-1111-1111-111111111111';
      const studentId = 'student-returning-1';
      const allocOld = 'alloc-old-nov16';
      const allocNew = 'alloc-new-nov20';
      const allocGhost = 'alloc-legacy-ghost';
      const allocEntire = 'alloc-entire-room';

      const queriedFeeCols: string[] = [];

      mockFromServer.mockImplementation((table: string) => {
        if (table === 'profiles') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: () =>
                  Promise.resolve({ data: { id: 'prof-1', role: 'owner', user_id: 'owner-user-1' }, error: null }),
              }),
            }),
          };
        }
        if (table === 'hostels') {
          return {
            select: () => ({
              eq: () => ({
                single: () => Promise.resolve({ data: { id: hostelId, owner_id: 'owner-user-1' }, error: null }),
              }),
            }),
          };
        }
        if (table === 'rooms') {
          return {
            select: () => ({
              eq: () => ({
                order: () =>
                  Promise.resolve({
                    data: [
                      { id: 'room-101', room_number: '101', floor: 1, capacity: 2, occupancy: 1 },
                      { id: 'room-102', room_number: '102', floor: 1, capacity: 2, occupancy: 2 },
                    ],
                    error: null,
                  }),
              }),
            }),
          };
        }
        if (table === 'electricity_meters') {
          return {
            select: () => ({
              eq: () => ({
                eq: () =>
                  Promise.resolve({
                    data: [{ id: 'meter-101', room_id: 'room-101', meter_number: 'M-101', status: 'active' }],
                    error: null,
                  }),
              }),
            }),
          };
        }
        if (table === 'meter_readings') {
          return {
            select: () => ({
              eq: () => ({
                order: () =>
                  Promise.resolve({
                    data: [
                      { id: 'r-2', meter_id: 'meter-101', room_id: 'room-101', reading_value: 200, reading_timestamp: '2026-11-16T10:00:00Z', reason: 'occupancy_change' },
                      { id: 'r-1', meter_id: 'meter-101', room_id: 'room-101', reading_value: 100, reading_timestamp: '2026-11-01T10:00:00Z', reason: 'initial' },
                    ],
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
                eq: () =>
                  Promise.resolve({
                    data: [
                      {
                        id: 'seg-closed-old',
                        room_id: 'room-101',
                        meter_id: 'meter-101',
                        start_date: '2026-11-01T10:00:00Z',
                        end_date: '2026-11-16T10:00:00Z',
                        consumption_units: 100,
                        total_cost_paise: 100000,
                        segment_type: 'occupied',
                        occupant_count: 1,
                        rate_per_unit: 10,
                      },
                      {
                        id: 'seg-open-new',
                        room_id: 'room-101',
                        meter_id: 'meter-101',
                        start_date: '2026-11-20T10:00:00Z',
                        end_date: null,
                        consumption_units: null,
                        total_cost_paise: null,
                        segment_type: 'occupied',
                        occupant_count: 1,
                        rate_per_unit: 10,
                      },
                    ],
                    error: null,
                  }),
              }),
            }),
          };
        }
        if (table === 'student_electricity_charges') {
          return {
            select: () => ({
              eq: () => ({
                eq: () =>
                  Promise.resolve({
                    data: [
                      {
                        id: 'chg-old-1',
                        segment_id: 'seg-closed-old',
                        student_id: studentId,
                        room_id: 'room-101',
                        charge_amount_paise: 100000,
                        billing_month: '2026-11',
                      },
                    ],
                    error: null,
                  }),
              }),
            }),
          };
        }
        if (table === 'segment_occupants') {
          return {
            select: () => ({
              in: () =>
                Promise.resolve({
                  data: [
                    { segment_id: 'seg-closed-old', student_id: studentId, allocation_id: allocOld },
                    { segment_id: 'seg-open-new', student_id: studentId, allocation_id: allocNew },
                  ],
                  error: null,
                }),
            }),
          };
        }
        if (table === 'student_fees') {
          return {
            select: (cols: string) => {
              queriedFeeCols.push(cols);
              return {
                eq: () => ({
                  eq: () =>
                    Promise.resolve({
                      data: [
                        {
                          id: 'fee-old',
                          allocation_id: allocOld,
                          student_id: studentId,
                          room_id: 'room-101',
                          amount_due: 5000,
                          amount: 5000,
                          status: 'paid',
                          due_date: '2026-11-05',
                          month_year: '2026-11',
                        },
                      ],
                      error: null,
                    }),
                }),
              };
            },
          };
        }
        if (table === 'payments') {
          return {
            select: () => ({
              in: () =>
                Promise.resolve({
                  data: [{ id: 'pay-old', fee_id: 'fee-old', amount: 6000, status: 'completed' }],
                  error: null,
                }),
            }),
          };
        }
        if (table === 'room_allocations') {
          return {
            select: () => ({
              eq: () => ({
                lte: () => ({
                  or: () =>
                    Promise.resolve({
                      data: [
                        {
                          id: allocOld,
                          room_id: 'room-101',
                          student_id: studentId,
                          student_name: 'Returning Student',
                          student_email: 'ret@example.com',
                          start_date: '2026-11-01',
                          end_date: '2026-11-16',
                          active: false,
                          status: 'checked_out',
                          booking_type: 'shared_bed',
                          students: null,
                        },
                        {
                          id: allocNew,
                          room_id: 'room-101',
                          student_id: studentId,
                          student_name: 'Returning Student',
                          student_email: 'ret@example.com',
                          start_date: '2026-11-20',
                          end_date: null,
                          active: true,
                          status: 'active',
                          booking_type: 'shared_bed',
                          students: null,
                        },
                        {
                          id: allocGhost,
                          room_id: 'room-101',
                          student_id: 'student-ghost',
                          student_name: 'Legacy Ghost',
                          student_email: 'ghost@example.com',
                          start_date: '2025-01-01',
                          end_date: null,
                          active: false,
                          status: 'inactive',
                          booking_type: 'shared_bed',
                          students: null,
                        },
                        {
                          id: allocEntire,
                          room_id: 'room-102',
                          student_id: 'student-entire',
                          student_name: 'Entire Room Resident',
                          student_email: 'entire@example.com',
                          start_date: '2026-11-01',
                          end_date: null,
                          active: true,
                          status: 'active',
                          booking_type: 'entire_room',
                          students: null,
                        },
                      ],
                      error: null,
                    }),
                }),
              }),
            }),
          };
        }
        return { select: () => Promise.resolve({ data: [], error: null }) };
      });

      const req = new NextRequest(
        `http://localhost:3000/api/billing/overview?hostel_id=${hostelId}&billing_month=2026-11`
      );
      const res = await GET(req);
      expect(res.status).toBe(200);
      const body = await res.json();

      // Must query month_year and never legacy billing_period
      expect(queriedFeeCols[0]).toContain('month_year');
      expect(queriedFeeCols[0]).not.toContain('billing_period');

      interface OverviewStudentEntry {
        allocation_id: string;
        charge_amount_paise: number;
        allocation_active: boolean;
        status: string;
      }
      interface OverviewRoomEntry {
        room_id: string;
        current_occupants: unknown[];
        occupancy: number;
      }
      const students = body.students as OverviewStudentEntry[];
      const rooms = body.rooms as OverviewRoomEntry[];

      // Legacy ghost excluded
      expect(students.find((s) => s.allocation_id === allocGhost)).toBeUndefined();

      // Prior closed allocation keeps its own 1000 rupees charge and is marked inactive/checked out
      const oldEntry = students.find((s) => s.allocation_id === allocOld);
      expect(oldEntry).toBeDefined();
      expect(oldEntry?.charge_amount_paise).toBe(100000);
      expect(oldEntry?.allocation_active).toBe(false);
      expect(oldEntry?.status).toBe('paid');

      // New readmission allocation gets fresh 0 charge and active status
      const newEntry = students.find((s) => s.allocation_id === allocNew);
      expect(newEntry).toBeDefined();
      expect(newEntry?.charge_amount_paise).toBe(0);
      expect(newEntry?.allocation_active).toBe(true);

      // Summary counts ONLY active allocations (allocNew + allocEntire = 2)
      expect(body.summary.total_students).toBe(2);

      // Room 101 current_occupants lists only active allocation, excluding checked-out & ghost
      const r101 = rooms.find((r) => r.room_id === 'room-101');
      expect(r101?.current_occupants).toHaveLength(1);
      expect(r101?.occupancy).toBe(1);

      // Room 102 preserves entire_room effective occupancy = room.capacity (2)
      const r102 = rooms.find((r) => r.room_id === 'room-102');
      expect(r102?.occupancy).toBe(2);
    });
  });

  describe('2. Student Charges API — Allocation Isolation, Real Tariff & Month-Year Fee Lookup', () => {
    it('prevents cross-allocation charge leakage and removes hardcoded 10/1 fallback', async () => {
      const { GET } = await import('@/app/api/billing/student-charges/route');

      const studentId = '22222222-2222-2222-2222-222222222222';
      const allocOld = '33333333-3333-3333-3333-333333333333';
      const allocNew = '44444444-4444-4444-4444-444444444444';

      mockFromServer.mockImplementation((table: string) => {
        if (table === 'profiles') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: () =>
                  Promise.resolve({ data: { id: 'prof-owner', role: 'owner', user_id: 'owner-user-1' }, error: null }),
              }),
            }),
          };
        }
        if (table === 'students') {
          return {
            select: () => ({
              eq: () => ({
                single: () =>
                  Promise.resolve({ data: { id: studentId, profiles: { full_name: 'Returning Student' } }, error: null }),
              }),
            }),
          };
        }
        if (table === 'room_allocations') {
          return {
            select: (cols: string) => ({
              eq: (_col: string, val: string) => {
                // Ownership check
                if (cols.includes('hostels!inner')) {
                  return Promise.resolve({
                    data: [{ id: allocNew, hostel_id: 'h-1', hostels: { owner_id: 'owner-user-1' } }],
                    error: null,
                  });
                }
                // Active occupants count when no open segment
                if (cols.includes('student_name')) {
                  return {
                    eq: () =>
                      Promise.resolve({
                        data: [
                          { id: allocNew, student_id: studentId, student_name: 'Returning Student' },
                          { id: 'alloc-roommate', student_id: 'stu-2', student_name: 'Roommate Two' },
                        ],
                        error: null,
                      }),
                  };
                }
                return {
                  eq: () => ({
                    maybeSingle: () =>
                      Promise.resolve({
                        data:
                          val === allocNew
                            ? {
                                id: allocNew,
                                room_id: 'room-101',
                                hostel_id: 'h-1',
                                start_date: '2026-11-20',
                                end_date: null,
                                active: true,
                                rooms: { id: 'room-101', room_number: '105', hostel_id: 'h-1' },
                              }
                            : null,
                        error: null,
                      }),
                  }),
                };
              },
            }),
          };
        }
        if (table === 'student_electricity_charges') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  limit: () => Promise.resolve({ data: [], error: null }),
                  order: () =>
                    Promise.resolve({
                      data: [
                        {
                          segment_id: 'seg-old-1',
                          charge_amount_paise: 120000,
                          billing_segments: {
                            id: 'seg-old-1',
                            start_date: '2026-11-01T00:00:00Z',
                            end_date: '2026-11-16T00:00:00Z',
                            consumption_units: 120,
                            rate_per_unit: 10,
                            occupant_count: 1,
                            room_id: 'room-101',
                            hostel_id: 'h-1',
                            rooms: { room_number: '101' },
                            segment_occupants: [{ student_id: studentId, allocation_id: allocOld }],
                          },
                        },
                      ],
                      error: null,
                    }),
                }),
              }),
            }),
          };
        }
        if (table === 'student_fees') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: () => Promise.resolve({ data: null, error: null }),
                }),
              }),
            }),
          };
        }
        if (table === 'electricity_meters') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: () =>
                    Promise.resolve({ data: { id: 'm-105', meter_number: 'MTR-105', status: 'active' }, error: null }),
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
                      maybeSingle: () => Promise.resolve({ data: null, error: null }),
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'electricity_rate_history') {
          return {
            select: () => ({
              eq: () => ({
                order: () => ({
                  limit: () => ({
                    maybeSingle: () => Promise.resolve({ data: { rate_per_unit: 8.75 }, error: null }),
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
                order: () => ({
                  limit: () => ({
                    maybeSingle: () =>
                      Promise.resolve({
                        data: { id: 'rd-init', reading_value: 450, reading_timestamp: '2026-11-20T09:00:00Z', reason: 'initial' },
                        error: null,
                      }),
                  }),
                }),
              }),
            }),
          };
        }
        return { select: () => Promise.resolve({ data: [], error: null }) };
      });

      const req = new NextRequest(
        `http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-11&allocation_id=${allocNew}`
      );
      const res = await GET(req);
      expect(res.status).toBe(200);
      const body = await res.json();

      // Old allocation's 120000 paise charge MUST NOT appear under allocNew
      expect(body.charges).toEqual([]);
      expect(body.total_paise).toBe(0);
      expect(body.allocation_id).toBe(allocNew);

      // Uses real room number 105, real rate 8.75, and real occupant count 2 (not 10 or 1!)
      expect(body.active_cycle?.room_number).toBe('105');
      expect(body.active_cycle?.rate_per_unit).toBe(8.75);
      expect(body.active_cycle?.occupant_count).toBe(2);
    });

    it('isolates checked-out stays, roommate checkout, historical month resolution, invalid/missing allocation_id, and same-day return boundaries', async () => {
      const { GET } = await import('@/app/api/billing/student-charges/route');

      const studentId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1';
      const allocOld = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1';
      const allocNew = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2';

      const mockAllocRows = [
        {
          id: allocNew,
          room_id: 'room-101',
          hostel_id: 'h-1',
          start_date: '2026-11-16',
          end_date: null,
          active: true,
          status: 'active',
          created_at: '2026-11-16T15:00:00Z',
          rooms: { id: 'room-101', room_number: '101', hostel_id: 'h-1' },
        },
        {
          id: allocOld,
          room_id: 'room-101',
          hostel_id: 'h-1',
          start_date: '2026-10-01',
          end_date: '2026-11-16',
          active: false,
          status: 'checked_out',
          created_at: '2026-10-01T10:00:00Z',
          rooms: { id: 'room-101', room_number: '101', hostel_id: 'h-1' },
        },
      ];

      const mockChargesOct = [
        {
          segment_id: 'seg-oct-1',
          billing_month: '2026-10',
          charge_amount_paise: 50000,
          billing_segments: {
            id: 'seg-oct-1',
            start_date: '2026-10-01T10:00:00Z',
            end_date: '2026-10-31T10:00:00Z',
            consumption_units: 100,
            rate_per_unit: 10,
            occupant_count: 2,
            room_id: 'room-101',
            hostel_id: 'h-1',
            billing_month: '2026-10',
            start_reading_id: 'r1',
            end_reading_id: 'r2',
            rooms: { room_number: '101' },
            segment_occupants: [
              { student_id: studentId, allocation_id: allocOld },
              { student_id: 'roommate-b', allocation_id: 'alloc-b' },
            ],
          },
        },
      ];

      const mockOpenSegRoom101 = {
        id: 'seg-open-roommate-only',
        start_date: '2026-11-16T12:00:00Z',
        rate_per_unit: 9.5,
        occupant_count: 1,
        start_reading_id: 'r2',
        billing_month: '2026-11',
        start_reading: { reading_value: 2500 },
        segment_occupants: [{ student_id: 'roommate-b', allocation_id: 'alloc-b', student_name: 'Roommate B' }],
      };

      const makeQueryMock = (chargesForMonth: Array<Record<string, unknown>>) => {
        mockFromServer.mockImplementation((table: string) => {
          if (table === 'profiles') {
            return { select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: { id: 'prof-owner', role: 'owner', user_id: 'owner-user-1' }, error: null }) }) }) };
          }
          if (table === 'students') {
            return { select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { id: studentId, profiles: { full_name: 'Alex Returning' } }, error: null }) }) }) };
          }
          if (table === 'room_allocations') {
            return {
              select: (cols: string) => ({
                eq: (col: string, val: string) => {
                  if (cols.includes('hostels!inner')) {
                    return Promise.resolve({ data: [{ id: allocNew, hostel_id: 'h-1', hostels: { owner_id: 'owner-user-1' } }], error: null });
                  }
                  if (col === 'id') {
                    const found = mockAllocRows.find(a => a.id === val) || null;
                    return { eq: () => ({ maybeSingle: () => Promise.resolve({ data: found, error: null }) }) };
                  }
                  return {
                    order: () => Promise.resolve({ data: mockAllocRows, error: null }),
                  };
                },
              }),
            };
          }
          if (table === 'student_electricity_charges') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    limit: () => Promise.resolve({ data: [], error: null }),
                    order: () => Promise.resolve({ data: chargesForMonth, error: null }),
                  }),
                }),
              }),
            };
          }
          if (table === 'meter_readings') {
            return {
              select: () => ({
                in: () => Promise.resolve({ data: [{ id: 'r1', reading_value: 100 }, { id: 'r2', reading_value: 200 }], error: null }),
                eq: () => ({ order: () => ({ limit: () => ({ maybeSingle: () => Promise.resolve({ data: null, error: null }) }) }) }),
              }),
            };
          }
          if (table === 'student_fees') {
            return { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: null, error: null }) }) }) }) };
          }
          if (table === 'electricity_meters') {
            return { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: { id: 'm-101', meter_number: '101', status: 'active' }, error: null }) }) }) }) };
          }
          if (table === 'billing_segments') {
            return {
              select: () => ({
                eq: () => ({
                  is: () => ({
                    order: () => ({ limit: () => ({ maybeSingle: () => Promise.resolve({ data: mockOpenSegRoom101, error: null }) }) }),
                  }),
                }),
              }),
            };
          }
          if (table === 'electricity_rate_history') {
            return { select: () => ({ eq: () => ({ order: () => ({ limit: () => ({ maybeSingle: () => Promise.resolve({ data: { rate_per_unit: 9.5 }, error: null }) }) }) }) }) };
          }
          return { select: () => Promise.resolve({ data: [], error: null }) };
        });
      };

      // 1) Historical month WITHOUT allocation_id resolves checked-out Allocation 1 (overlapping 2026-10) NOT Allocation 2 (2026-11)
      //    and returns allocation_id & billing_month on charge items, with active_cycle excluded (checked-out)
      makeQueryMock(mockChargesOct);
      const resOct = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-10`)
      );
      expect(resOct.status).toBe(200);
      const bodyOct = await resOct.json();
      expect(bodyOct.allocation_id).toBe(allocOld);
      expect(bodyOct.allocation_active).toBe(false);
      expect(bodyOct.charges).toHaveLength(1);
      expect(bodyOct.charges[0].allocation_id).toBe(allocOld);
      expect(bodyOct.charges[0].billing_month).toBe('2026-10');
      expect(bodyOct.active_cycle).toBeNull();
      expect(bodyOct.allocations).toHaveLength(2);

      // 2) Checked-out Allocation 1 queried for November (0 charges) does NOT inherit Room 101's open cycle
      makeQueryMock([]);
      const resCheckedOutNov = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-11&allocation_id=${allocOld}`)
      );
      expect(resCheckedOutNov.status).toBe(200);
      const bodyCheckedOutNov = await resCheckedOutNov.json();
      expect(bodyCheckedOutNov.cycle_status).toBe('checked_out');
      expect(bodyCheckedOutNov.active_cycle).toBeNull();

      // 3) Returning Allocation 2 (same-day start 2026-11-16, active=true) before new reading does NOT inherit prior open cycle's reading/occupants
      const resAllocNew = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-11&allocation_id=${allocNew}`)
      );
      expect(resAllocNew.status).toBe(200);
      const bodyNew = await resAllocNew.json();
      expect(bodyNew.allocation_id).toBe(allocNew);
      expect(bodyNew.charges).toEqual([]);
      expect(bodyNew.total_paise).toBe(0);
      expect(bodyNew.cycle_status).toBe('awaiting_allocation_reading');
      expect(bodyNew.active_cycle?.start_reading_value).toBeUndefined();

      // 4) Invalid UUID allocation_id -> 400; Unknown allocation_id -> 404
      const res400 = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-11&allocation_id=not-a-uuid`)
      );
      expect(res400.status).toBe(400);

      const res404 = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-11&allocation_id=99999999-9999-9999-9999-999999999999`)
      );
      expect(res404.status).toBe(404);
    });

    it('enforces owner-of-allocation authorization across cross-hostel transfers with and without allocation_id while preserving returning-student & same-day history', async () => {
      const { GET } = await import('@/app/api/billing/student-charges/route');

      const ownerA = 'owner-user-a';
      const ownerB = 'owner-user-b';
      const ownerC = 'owner-user-c';
      const studentId = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee1';
      const allocBHist = 'ffffffff-ffff-ffff-ffff-fffffffffff1';
      const allocA1 = 'ffffffff-ffff-ffff-ffff-fffffffffff2';
      const allocA2SameDay = 'ffffffff-ffff-ffff-ffff-fffffffffff3';
      const allocBCurrent = 'ffffffff-ffff-ffff-ffff-fffffffffff4';

      const hostelOwners: Record<string, string> = {
        'h-a': ownerA,
        'h-b': ownerB,
      };

      interface TestAllocRow {
        id: string;
        room_id: string;
        hostel_id: string;
        start_date: string;
        end_date: string | null;
        active: boolean;
        status: string;
        created_at: string;
        rooms: { id: string; room_number: string; hostel_id: string };
      }

      const allStudentAllocs: TestAllocRow[] = [
        {
          id: allocBCurrent,
          room_id: 'room-b-202',
          hostel_id: 'h-b',
          start_date: '2026-11-01',
          end_date: null,
          active: true,
          status: 'active',
          created_at: '2026-11-01T10:00:00Z',
          rooms: { id: 'room-b-202', room_number: '202', hostel_id: 'h-b' },
        },
        {
          id: allocA2SameDay,
          room_id: 'room-a-101',
          hostel_id: 'h-a',
          start_date: '2026-10-15',
          end_date: '2026-10-31',
          active: false,
          status: 'checked_out',
          created_at: '2026-10-15T16:00:00Z',
          rooms: { id: 'room-a-101', room_number: '101', hostel_id: 'h-a' },
        },
        {
          id: allocA1,
          room_id: 'room-a-101',
          hostel_id: 'h-a',
          start_date: '2026-09-01',
          end_date: '2026-10-15',
          active: false,
          status: 'checked_out',
          created_at: '2026-09-01T09:00:00Z',
          rooms: { id: 'room-a-101', room_number: '101', hostel_id: 'h-a' },
        },
        {
          id: allocBHist,
          room_id: 'room-b-201',
          hostel_id: 'h-b',
          start_date: '2026-08-01',
          end_date: '2026-08-31',
          active: false,
          status: 'checked_out',
          created_at: '2026-08-01T09:00:00Z',
          rooms: { id: 'room-b-201', room_number: '201', hostel_id: 'h-b' },
        },
      ];

      const allChargesByMonth: Record<string, Array<Record<string, unknown>>> = {
        '2026-08': [
          {
            segment_id: 'seg-b-aug',
            billing_month: '2026-08',
            charge_amount_paise: 30000,
            billing_segments: {
              id: 'seg-b-aug',
              start_date: '2026-08-01T09:00:00Z',
              end_date: '2026-08-31T09:00:00Z',
              consumption_units: 30,
              rate_per_unit: 10,
              occupant_count: 1,
              room_id: 'room-b-201',
              hostel_id: 'h-b',
              billing_month: '2026-08',
              start_reading_id: 'rb0',
              end_reading_id: 'rb1',
              rooms: { room_number: '201' },
              segment_occupants: [{ student_id: studentId, allocation_id: allocBHist }],
            },
          },
        ],
        '2026-09': [
          {
            segment_id: 'seg-a-sep',
            billing_month: '2026-09',
            charge_amount_paise: 45000,
            billing_segments: {
              id: 'seg-a-sep',
              start_date: '2026-09-01T09:00:00Z',
              end_date: '2026-09-30T09:00:00Z',
              consumption_units: 45,
              rate_per_unit: 10,
              occupant_count: 1,
              room_id: 'room-a-101',
              hostel_id: 'h-a',
              billing_month: '2026-09',
              start_reading_id: 'ra0',
              end_reading_id: 'ra1',
              rooms: { room_number: '101' },
              segment_occupants: [{ student_id: studentId, allocation_id: allocA1 }],
            },
          },
        ],
        '2026-10': [
          {
            segment_id: 'seg-a-oct-1',
            billing_month: '2026-10',
            charge_amount_paise: 20000,
            billing_segments: {
              id: 'seg-a-oct-1',
              start_date: '2026-10-01T09:00:00Z',
              end_date: '2026-10-15T11:00:00Z',
              consumption_units: 20,
              rate_per_unit: 10,
              occupant_count: 1,
              room_id: 'room-a-101',
              hostel_id: 'h-a',
              billing_month: '2026-10',
              start_reading_id: 'ra1',
              end_reading_id: 'ra2',
              rooms: { room_number: '101' },
              segment_occupants: [{ student_id: studentId, allocation_id: allocA1 }],
            },
          },
          {
            segment_id: 'seg-a-oct-2',
            billing_month: '2026-10',
            charge_amount_paise: 25000,
            billing_segments: {
              id: 'seg-a-oct-2',
              start_date: '2026-10-15T16:00:00Z',
              end_date: '2026-10-31T10:00:00Z',
              consumption_units: 25,
              rate_per_unit: 10,
              occupant_count: 1,
              room_id: 'room-a-101',
              hostel_id: 'h-a',
              billing_month: '2026-10',
              start_reading_id: 'ra2',
              end_reading_id: 'ra3',
              rooms: { room_number: '101' },
              segment_occupants: [{ student_id: studentId, allocation_id: allocA2SameDay }],
            },
          },
        ],
        '2026-11': [
          {
            segment_id: 'seg-b-nov',
            billing_month: '2026-11',
            charge_amount_paise: 77000,
            billing_segments: {
              id: 'seg-b-nov',
              start_date: '2026-11-01T10:00:00Z',
              end_date: '2026-11-25T10:00:00Z',
              consumption_units: 70,
              rate_per_unit: 11,
              occupant_count: 1,
              room_id: 'room-b-202',
              hostel_id: 'h-b',
              billing_month: '2026-11',
              start_reading_id: 'rb2',
              end_reading_id: 'rb3',
              rooms: { room_number: '202' },
              segment_occupants: [{ student_id: studentId, allocation_id: allocBCurrent }],
            },
          },
        ],
      };

      const meterQueriesHit: string[] = [];
      const segmentQueriesHit: string[] = [];

      const setupCrossHostelMock = (options?: {
        role?: 'owner' | 'student';
        ownerAllocsOverride?: Array<Record<string, unknown>>;
        missingHostelOwnerInHostelsTable?: boolean;
      }) => {
        const callerRole = options?.role ?? 'owner';
        meterQueriesHit.length = 0;
        segmentQueriesHit.length = 0;

        mockFromServer.mockImplementation((table: string) => {
          if (table === 'profiles') {
            return {
              select: () => ({
                eq: (_col: string, uid: string) => ({
                  maybeSingle: () =>
                    Promise.resolve({
                      data: { id: `prof-${uid}`, role: callerRole, user_id: uid },
                      error: null,
                    }),
                }),
              }),
            };
          }
          if (table === 'students') {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: () => Promise.resolve({ data: { id: studentId }, error: null }),
                  single: () =>
                    Promise.resolve({ data: { id: studentId, profiles: { full_name: 'Transfer Student' } }, error: null }),
                }),
              }),
            };
          }
          if (table === 'hostels') {
            return {
              select: () => ({
                eq: (_col: string, hId: string) => ({
                  maybeSingle: () =>
                    Promise.resolve({
                      data: options?.missingHostelOwnerInHostelsTable
                        ? null
                        : { id: hId, owner_id: hostelOwners[hId] ?? null },
                      error: null,
                    }),
                }),
              }),
            };
          }
          if (table === 'room_allocations') {
            return {
              select: (cols: string) => ({
                eq: (col: string, val: string) => {
                  if (cols.includes('hostels!inner')) {
                    const data =
                      options?.ownerAllocsOverride ??
                      allStudentAllocs.map((a) => ({
                        id: a.id,
                        hostel_id: a.hostel_id,
                        hostels: { owner_id: hostelOwners[a.hostel_id] },
                      }));
                    return Promise.resolve({ data, error: null });
                  }
                  if (col === 'id') {
                    const found = allStudentAllocs.find((a) => a.id === val) || null;
                    return { eq: () => ({ maybeSingle: () => Promise.resolve({ data: found, error: null }) }) };
                  }
                  if (cols.includes('student_name')) {
                    return {
                      eq: () =>
                        Promise.resolve({
                          data: allStudentAllocs
                            .filter((a) => a.room_id === val && a.active)
                            .map((a) => ({ id: a.id, student_id: studentId, student_name: 'Transfer Student' })),
                          error: null,
                        }),
                    };
                  }
                  return {
                    order: () => Promise.resolve({ data: allStudentAllocs, error: null }),
                  };
                },
              }),
            };
          }
          if (table === 'student_electricity_charges') {
            return {
              select: (cols: string) => ({
                eq: () => ({
                  eq: (_c: string, monthVal: string) => ({
                    limit: () => Promise.resolve({ data: [], error: null }),
                    order: () =>
                      Promise.resolve({
                        data: cols.includes('billing_segments') ? allChargesByMonth[monthVal] || [] : [],
                        error: null,
                      }),
                  }),
                }),
              }),
            };
          }
          if (table === 'meter_readings') {
            return {
              select: () => ({
                in: () =>
                  Promise.resolve({
                    data: [
                      { id: 'ra0', reading_value: 100 },
                      { id: 'ra1', reading_value: 145 },
                      { id: 'ra2', reading_value: 165 },
                      { id: 'ra3', reading_value: 190 },
                      { id: 'rb0', reading_value: 10 },
                      { id: 'rb1', reading_value: 40 },
                      { id: 'rb2', reading_value: 500 },
                      { id: 'rb3', reading_value: 570 },
                    ],
                    error: null,
                  }),
              }),
            };
          }
          if (table === 'student_fees') {
            return { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: null, error: null }) }) }) }) };
          }
          if (table === 'electricity_meters') {
            return {
              select: () => ({
                eq: (_c: string, roomIdVal: string) => {
                  meterQueriesHit.push(roomIdVal);
                  return {
                    eq: () => ({
                      maybeSingle: () =>
                        Promise.resolve({
                          data:
                            roomIdVal === 'room-b-202'
                              ? { id: 'm-b202', meter_number: 'MTR-B202', status: 'active' }
                              : { id: 'm-a101', meter_number: 'MTR-A101', status: 'active' },
                          error: null,
                        }),
                    }),
                  };
                },
              }),
            };
          }
          if (table === 'billing_segments') {
            return {
              select: () => ({
                eq: (_c: string, roomIdVal: string) => {
                  segmentQueriesHit.push(roomIdVal);
                  return {
                    is: () => ({
                      order: () => ({
                        limit: () => ({
                          maybeSingle: () =>
                            Promise.resolve({
                              data:
                                roomIdVal === 'room-b-202'
                                  ? {
                                      id: 'seg-open-b',
                                      start_date: '2026-11-26T10:00:00Z',
                                      rate_per_unit: 11,
                                      occupant_count: 1,
                                      start_reading_id: 'rb3',
                                      billing_month: '2026-11',
                                      start_reading: { reading_value: 570 },
                                      segment_occupants: [{ student_id: studentId, allocation_id: allocBCurrent, student_name: 'Transfer Student' }],
                                    }
                                  : null,
                              error: null,
                            }),
                        }),
                      }),
                    }),
                  };
                },
              }),
            };
          }
          if (table === 'electricity_rate_history') {
            return { select: () => ({ eq: () => ({ order: () => ({ limit: () => ({ maybeSingle: () => Promise.resolve({ data: { rate_per_unit: 10 }, error: null }) }) }) }) }) };
          }
          return { select: () => Promise.resolve({ data: [], error: null }) };
        });
      };

      // 1) Owner A requests their own historical allocation WITHOUT allocation_id (2026-09 -> allocA1)
      mockAuthUser = { id: ownerA, email: 'owner-a@staykosh.test' };
      setupCrossHostelMock();
      const resOwnerAHist = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-09`)
      );
      expect(resOwnerAHist.status).toBe(200);
      const bodyOwnerAHist = await resOwnerAHist.json();
      expect(bodyOwnerAHist.allocation_id).toBe(allocA1);
      expect(bodyOwnerAHist.charges).toHaveLength(1);
      expect(bodyOwnerAHist.charges[0].segment_id).toBe('seg-a-sep');
      expect(bodyOwnerAHist.total_paise).toBe(45000);
      expect(bodyOwnerAHist.allocations.map((a: { allocation_id: string }) => a.allocation_id).sort()).toEqual([allocA1, allocA2SameDay].sort());
      expect(bodyOwnerAHist.allocations.some((a: { hostel_id: string }) => a.hostel_id === 'h-b')).toBe(false);

      // 2) Owner B requests their own current allocation WITHOUT allocation_id (2026-11 -> allocBCurrent) and sees ONLY Hostel B
      mockAuthUser = { id: ownerB, email: 'owner-b@staykosh.test' };
      setupCrossHostelMock();
      const resOwnerBCurr = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-11`)
      );
      expect(resOwnerBCurr.status).toBe(200);
      const bodyOwnerBCurr = await resOwnerBCurr.json();
      expect(bodyOwnerBCurr.allocation_id).toBe(allocBCurrent);
      expect(bodyOwnerBCurr.charges).toHaveLength(1);
      expect(bodyOwnerBCurr.charges[0].segment_id).toBe('seg-b-nov');
      expect(bodyOwnerBCurr.active_cycle?.meter_number).toBe('MTR-B202');
      expect(bodyOwnerBCurr.allocations.map((a: { allocation_id: string }) => a.allocation_id).sort()).toEqual([allocBHist, allocBCurrent].sort());
      expect(bodyOwnerBCurr.allocations.some((a: { hostel_id: string }) => a.hostel_id === 'h-a')).toBe(false);

      // 3) Owner A attempting to resolve Owner B's historical allocation (2026-08) OR Owner B's current month (2026-11) WITHOUT allocation_id -> 403 & no meter/open-segment queries
      mockAuthUser = { id: ownerA, email: 'owner-a@staykosh.test' };
      setupCrossHostelMock();
      const resAOnBHist = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-08`)
      );
      expect(resAOnBHist.status).toBe(403);
      expect(meterQueriesHit).toEqual([]);
      expect(segmentQueriesHit).toEqual([]);

      setupCrossHostelMock();
      const resAOnBCurr = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-11`)
      );
      expect(resAOnBCurr.status).toBe(403);
      expect(meterQueriesHit).toEqual([]);
      expect(segmentQueriesHit).toEqual([]);

      // Also verify Owner A fails closed (403) when ownerAllocs only listed Owner A's allocation and hostels lookup resolves another owner or missing owner
      setupCrossHostelMock({
        ownerAllocsOverride: [{ id: allocA1, hostel_id: 'h-a', hostels: { owner_id: ownerA } }],
      });
      const resAOnBFallbackHostel = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-08`)
      );
      expect(resAOnBFallbackHostel.status).toBe(403);

      setupCrossHostelMock({
        ownerAllocsOverride: [{ id: allocA1, hostel_id: 'h-a', hostels: { owner_id: ownerA } }],
        missingHostelOwnerInHostelsTable: true,
      });
      const resMissingHostelOwner = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-08`)
      );
      expect(resMissingHostelOwner.status).toBe(403);

      // 4 & 5) Explicit allocation_id belonging to another owner -> 403 in both directions
      mockAuthUser = { id: ownerA, email: 'owner-a@staykosh.test' };
      setupCrossHostelMock();
      const resExplicitOtherB = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-08&allocation_id=${allocBHist}`)
      );
      expect(resExplicitOtherB.status).toBe(403);
      expect(meterQueriesHit).toEqual([]);

      mockAuthUser = { id: ownerB, email: 'owner-b@staykosh.test' };
      setupCrossHostelMock();
      const resExplicitOtherA = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-09&allocation_id=${allocA1}`)
      );
      expect(resExplicitOtherA.status).toBe(403);
      expect(meterQueriesHit).toEqual([]);

      // 6) Missing allocation resolution:
      // 6a) Unrelated Owner C with no allocations -> 403 fail-closed (even when ownerAllocs is empty)
      mockAuthUser = { id: ownerC, email: 'owner-c@staykosh.test' };
      setupCrossHostelMock({ ownerAllocsOverride: [] });
      const resUnrelatedOwnerEmpty = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-11`)
      );
      expect(resUnrelatedOwnerEmpty.status).toBe(403);

      // 6b) Owner A queries month with no overlapping allocation (2025-12) -> 200 no_allocation without leaking Hostel B stays
      mockAuthUser = { id: ownerA, email: 'owner-a@staykosh.test' };
      setupCrossHostelMock();
      const resMissingMonth = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2025-12`)
      );
      expect(resMissingMonth.status).toBe(200);
      const bodyMissingMonth = await resMissingMonth.json();
      expect(bodyMissingMonth.allocation_id).toBeNull();
      expect(bodyMissingMonth.cycle_status).toBe('no_allocation');
      expect(bodyMissingMonth.charges).toEqual([]);
      expect(bodyMissingMonth.allocations.some((a: { hostel_id: string }) => a.hostel_id === 'h-b')).toBe(false);

      // 7 & 8) Returning-student & same-day checkout/re-checkin isolation in Owner A's Hostel A (2026-10-15 switch: allocA1 vs allocA2SameDay)
      mockAuthUser = { id: ownerA, email: 'owner-a@staykosh.test' };
      setupCrossHostelMock();
      const resSameDay1 = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-10&allocation_id=${allocA1}`)
      );
      expect(resSameDay1.status).toBe(200);
      const bodySameDay1 = await resSameDay1.json();
      expect(bodySameDay1.charges).toHaveLength(1);
      expect(bodySameDay1.charges[0].segment_id).toBe('seg-a-oct-1');
      expect(bodySameDay1.total_paise).toBe(20000);

      const resSameDay2 = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-10&allocation_id=${allocA2SameDay}`)
      );
      expect(resSameDay2.status).toBe(200);
      const bodySameDay2 = await resSameDay2.json();
      expect(bodySameDay2.charges).toHaveLength(1);
      expect(bodySameDay2.charges[0].segment_id).toBe('seg-a-oct-2');
      expect(bodySameDay2.total_paise).toBe(25000);

      // Student self-access continues seeing full cross-hostel personal timeline across Hostel A & Hostel B
      mockAuthUser = { id: 'student-user-1', email: 'student@staykosh.test' };
      setupCrossHostelMock({ role: 'student' });
      const resStudentSelf = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-10&allocation_id=${allocA2SameDay}`)
      );
      expect(resStudentSelf.status).toBe(200);
      const bodyStudentSelf = await resStudentSelf.json();
      expect(bodyStudentSelf.allocations).toHaveLength(4);
      expect(bodyStudentSelf.charges[0].segment_id).toBe('seg-a-oct-2');

      // Student caller on active open segment receives allocation-scoped active_cycle without other roommates' names/allocation_ids
      mockAuthUser = { id: 'student-user-1', email: 'student@staykosh.test' };
      setupCrossHostelMock({ role: 'student' });
      const resStudentNov = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${studentId}&billing_month=2026-11&allocation_id=${allocBCurrent}`)
      );
      expect(resStudentNov.status).toBe(200);
      const bodyStudentNov = await resStudentNov.json();
      expect(bodyStudentNov.active_cycle?.start_reading_value).toBe(570);
      expect(bodyStudentNov.active_cycle?.occupants).toEqual([
        { student_id: studentId, allocation_id: allocBCurrent, student_name: 'Transfer Student' },
      ]);
    });

    it('room-details API honors allocation_id, fails closed on unknown/invalid allocation_id, and returns attribution fields and reading notes', async () => {
      const { GET } = await import('@/app/api/billing/room-details/route');

      const roomId = 'cccccccc-cccc-cccc-cccc-ccccccccccc1';
      const allocOld = 'dddddddd-dddd-dddd-dddd-ddddddddddd1';
      const allocNew = 'dddddddd-dddd-dddd-dddd-ddddddddddd2';

      mockFromServer.mockImplementation((table: string) => {
        if (table === 'rooms') {
          return { select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { id: roomId, room_number: '101', hostel_id: 'h-1', floor: 1, capacity: 2, occupancy: 1 }, error: null }) }) }) };
        }
        if (table === 'hostels') {
          return { select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { id: 'h-1', name: 'blue sky', owner_id: 'owner-user-1' }, error: null }) }) }) };
        }
        if (table === 'electricity_meters') {
          return { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: { id: 'm-101', meter_number: '101', status: 'active' }, error: null }) }) }) }) };
        }
        if (table === 'meter_readings') {
          return {
            select: () => ({
              eq: () => ({
                order: () =>
                  Promise.resolve({
                    data: [
                      { id: 'rd-unlinked', meter_id: 'm-101', reading_value: 2347.89, reading_timestamp: '2026-10-15T18:34:57Z', reason: 'month_end', notes: 'Standalone reading' },
                    ],
                    error: null,
                  }),
              }),
            }),
          };
        }
        if (table === 'room_allocations') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => Promise.resolve({ data: [{ id: allocNew, student_id: 'stu-1', student_name: 'Alex Returning', student_email: 'alex@test.com', active: true, start_date: '2026-11-16' }], error: null }),
                order: () =>
                  Promise.resolve({
                    data: [
                      { id: allocNew, student_id: 'stu-1', student_name: 'Alex Returning', student_email: 'alex@test.com', start_date: '2026-11-16', end_date: null, active: true, status: 'active' },
                      { id: allocOld, student_id: 'stu-1', student_name: 'Alex Returning', student_email: 'alex@test.com', start_date: '2026-09-01', end_date: '2026-10-31', active: false, status: 'checked_out' },
                    ],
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
                order: () =>
                  Promise.resolve({
                    data: [
                      {
                        id: 'seg-sept-1',
                        start_date: '2026-09-03T18:14:12Z',
                        end_date: '2026-09-03T18:17:55Z',
                        rate_per_unit: 10.4,
                        consumption_units: 22.08,
                        total_cost_paise: 22962,
                        occupant_count: 1,
                        segment_type: 'occupied',
                        billing_month: '2026-09',
                        start_reading: { id: 'rd-0', reading_value: 978.67, reading_timestamp: '2026-09-03T18:14:12Z', reason: 'manual_check' },
                        end_reading: { id: 'rd-1', reading_value: 1000.75, reading_timestamp: '2026-09-03T18:17:55Z', reason: 'occupancy_change' },
                        segment_occupants: [{ student_id: 'stu-1', student_name: 'Alex Returning', student_email: 'alex@test.com', allocation_id: allocOld }],
                      },
                    ],
                    error: null,
                  }),
              }),
            }),
          };
        }
        if (table === 'student_electricity_charges') {
          return {
            select: () => ({
              eq: () => Promise.resolve({ data: [{ id: 'chg-1', student_id: 'stu-1', charge_amount_paise: 22962, segment_id: 'seg-sept-1', billing_month: '2026-09' }], error: null }),
            }),
          };
        }
        if (table === 'student_fees') return { select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) };
        if (table === 'electricity_rate_history') return { select: () => ({ eq: () => ({ order: () => ({ limit: () => ({ maybeSingle: () => Promise.resolve({ data: { rate_per_unit: 9.5 }, error: null }) }) }) }) }) };
        return { select: () => Promise.resolve({ data: [], error: null }) };
      });

      const resValid = await GET(
        new NextRequest(`http://localhost:3000/api/billing/room-details?room_id=${roomId}&billing_month=2026-11&allocation_id=${allocOld}`)
      );
      expect(resValid.status).toBe(200);
      const bodyValid = await resValid.json();
      expect(bodyValid.requested_allocation_id).toBe(allocOld);
      expect(bodyValid.selected_allocation?.active).toBe(false);
      expect(bodyValid.total_consumption).toBe(0);
      expect(bodyValid.total_cost_paise).toBe(0);
      expect(bodyValid.student_charges[0].allocation_id).toBe(allocOld);
      expect(bodyValid.student_charges[0].billing_month).toBe('2026-09');
      expect(bodyValid.all_readings[0].notes).toBe('Standalone reading');

      const res400 = await GET(
        new NextRequest(`http://localhost:3000/api/billing/room-details?room_id=${roomId}&billing_month=2026-11&allocation_id=bad`)
      );
      expect(res400.status).toBe(400);

      const res404 = await GET(
        new NextRequest(`http://localhost:3000/api/billing/room-details?room_id=${roomId}&billing_month=2026-11&allocation_id=99999999-9999-9999-9999-999999999999`)
      );
      expect(res404.status).toBe(404);
    });

    it('isolates Gotiyaa (0d1c814c) from roommate Abhimanyu ("Gotiya" 3959b91c) in student-charges API while keeping Nov 17 2927.96 kWh baseline intact', async () => {
      const { GET } = await import('@/app/api/billing/student-charges/route');

      const stuGotiya = '23f85321-cfe5-4f52-a508-8afb0f2f28b7';
      const stuAbhi = '7deb3c74-2516-411b-928b-c25db7d89c8a';
      const allocGotiya = '0d1c814c-7fc2-40a7-b3f0-18a44d9b0b33';
      const allocPrevRoom102 = '1fa0c2e3-3da2-4d94-ae94-395c5b943dc2';
      const allocAbhi = '3959b91c-dfa8-4dd8-ad29-70c029308bbe';

      mockAuthUser = { id: 'stu-user-gotiya', email: 'gotiyaa2510@gmail.com' };
      mockFromServer.mockImplementation((table: string) => {
        if (table === 'profiles') {
          return { select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: { id: 'prof-gotiya', role: 'student', user_id: 'stu-user-gotiya' }, error: null }) }) }) };
        }
        if (table === 'students') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: () => Promise.resolve({ data: { id: stuGotiya }, error: null }),
                single: () => Promise.resolve({ data: { id: stuGotiya, profiles: { full_name: 'gotiya' } }, error: null }),
              }),
            }),
          };
        }
        if (table === 'room_allocations') {
          return {
            select: () => ({
              eq: () => ({
                order: () =>
                  Promise.resolve({
                    data: [
                      { id: allocGotiya, room_id: 'room-101', hostel_id: 'h-bluesky', start_date: '2026-11-16', end_date: null, active: true, status: 'active', rooms: { id: 'room-101', room_number: '101', hostel_id: 'h-bluesky' } },
                      { id: allocPrevRoom102, room_id: 'room-102', hostel_id: 'h-other', start_date: '2026-10-12', end_date: '2026-11-16', active: false, status: 'checked_out', rooms: { id: 'room-102', room_number: '102', hostel_id: 'h-other' } },
                    ],
                    error: null,
                  }),
              }),
            }),
          };
        }
        if (table === 'student_electricity_charges') {
          return { select: () => ({ eq: () => ({ eq: () => ({ order: () => Promise.resolve({ data: [], error: null }) }) }) }) };
        }
        if (table === 'student_fees') {
          return { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: null, error: null }) }) }) }) };
        }
        if (table === 'electricity_meters') {
          return { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: { id: 'm-101', meter_number: '101', status: 'active' }, error: null }) }) }) }) };
        }
        if (table === 'billing_segments') {
          return {
            select: () => ({
              eq: () => ({
                is: () => ({
                  order: () => ({
                    limit: () => ({
                      maybeSingle: () =>
                        Promise.resolve({
                          data: {
                            id: '65f90926-7853-4818-96a3-242885091ed6',
                            start_date: '2026-11-16T18:51:14.731Z',
                            rate_per_unit: 9.5,
                            occupant_count: 2,
                            start_reading_id: '02163649-8865-4cff-8347-b3b4900ac148',
                            billing_month: '2026-11',
                            start_reading: { reading_value: 2927.96 },
                            segment_occupants: [
                              { student_id: stuAbhi, allocation_id: allocAbhi, student_name: 'Abhimanyu Singh' },
                              { student_id: stuGotiya, allocation_id: allocGotiya, student_name: 'gotiya' },
                            ],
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
        if (table === 'electricity_rate_history') {
          return { select: () => ({ eq: () => ({ order: () => ({ limit: () => ({ maybeSingle: () => Promise.resolve({ data: { rate_per_unit: 9.5 }, error: null }) }) }) }) }) };
        }
        return { select: () => Promise.resolve({ data: [], error: null }) };
      });

      const res = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${stuGotiya}&billing_month=2026-12&allocation_id=${allocGotiya}`)
      );
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(body.allocation_id).toBe(allocGotiya);
      expect(body.charges).toEqual([]);
      expect(body.total_paise).toBe(0);
      expect(body.active_cycle?.start_reading_value).toBe(2927.96);
      expect(body.active_cycle?.occupant_count).toBe(2);
      expect(body.active_cycle?.occupants).toEqual([
        { student_id: stuGotiya, allocation_id: allocGotiya, student_name: 'gotiya' },
      ]);
      expect(JSON.stringify(body)).not.toContain('Abhimanyu');
      expect(JSON.stringify(body)).not.toContain(allocAbhi);
    });

    it('strictly filters student active_cycle.occupants by target allocation_id (excluding same-student prior/null allocations) in both open-segment and fallback paths while preserving owner view and occupant_count', async () => {
      const { GET } = await import('@/app/api/billing/student-charges/route');

      const stuGotiya = '23f85321-cfe5-4f52-a508-8afb0f2f28b7';
      const stuAbhi = '7deb3c74-2516-411b-928b-c25db7d89c8a';
      const allocTarget = '0d1c814c-7fc2-40a7-b3f0-18a44d9b0b33';
      const allocSameStudentPrior = '1fa0c2e3-3da2-4d94-ae94-395c5b943dc2';
      const allocAbhi = '3959b91c-dfa8-4dd8-ad29-70c029308bbe';

      const setupStrictOccupantMock = (opts: {
        role: 'student' | 'owner';
        openSegment: Record<string, unknown> | null;
        latestReading?: Record<string, unknown> | null;
        activeRoomAllocs?: Array<Record<string, unknown>>;
        overrideAllocId?: string;
      }) => {
        const effectiveAllocId = opts.overrideAllocId !== undefined ? opts.overrideAllocId : allocTarget;
        mockAuthUser =
          opts.role === 'owner'
            ? { id: 'owner-user-1', email: 'shubhasingh3430@gmail.com' }
            : { id: 'stu-user-gotiya', email: 'gotiyaa2510@gmail.com' };

        const studentAllocRows = [
          {
            id: effectiveAllocId,
            room_id: 'room-101',
            hostel_id: 'h-bluesky',
            start_date: '2026-11-16',
            end_date: null,
            active: true,
            status: 'active',
            rooms: { id: 'room-101', room_number: '101', hostel_id: 'h-bluesky' },
          },
          {
            id: allocSameStudentPrior,
            room_id: 'room-101',
            hostel_id: 'h-bluesky',
            start_date: '2026-10-12',
            end_date: '2026-11-15',
            active: false,
            status: 'checked_out',
            rooms: { id: 'room-101', room_number: '101', hostel_id: 'h-bluesky' },
          },
        ];

        mockFromServer.mockImplementation((table: string) => {
          if (table === 'profiles') {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: () =>
                    Promise.resolve({
                      data:
                        opts.role === 'owner'
                          ? { id: 'prof-owner', role: 'owner', user_id: 'owner-user-1' }
                          : { id: 'prof-gotiya', role: 'student', user_id: 'stu-user-gotiya' },
                      error: null,
                    }),
                }),
              }),
            };
          }
          if (table === 'students') {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: () => Promise.resolve({ data: { id: stuGotiya }, error: null }),
                  single: () => Promise.resolve({ data: { id: stuGotiya, profiles: { full_name: 'gotiya' } }, error: null }),
                }),
              }),
            };
          }
          if (table === 'hostels') {
            return { select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: { id: 'h-bluesky', owner_id: 'owner-user-1' }, error: null }) }) }) };
          }
          if (table === 'room_allocations') {
            return {
              select: (cols: string) => ({
                eq: (col: string) => {
                  if (cols.includes('hostels!inner')) {
                    return Promise.resolve({
                      data: [{ id: effectiveAllocId, hostel_id: 'h-bluesky', hostels: { owner_id: 'owner-user-1' } }],
                      error: null,
                    });
                  }
                  if (col === 'room_id') {
                    return {
                      eq: () => Promise.resolve({ data: opts.activeRoomAllocs ?? [], error: null }),
                    };
                  }
                  return {
                    order: () => Promise.resolve({ data: studentAllocRows, error: null }),
                  };
                },
              }),
            };
          }
          if (table === 'student_electricity_charges') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    limit: () => Promise.resolve({ data: [], error: null }),
                    order: () => Promise.resolve({ data: [], error: null }),
                  }),
                }),
              }),
            };
          }
          if (table === 'student_fees') {
            return { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: null, error: null }) }) }) }) };
          }
          if (table === 'electricity_meters') {
            return { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: { id: 'm-101', meter_number: '101', status: 'active' }, error: null }) }) }) }) };
          }
          if (table === 'billing_segments') {
            return {
              select: () => ({
                eq: () => ({
                  is: () => ({
                    order: () => ({
                      limit: () => ({
                        maybeSingle: () => Promise.resolve({ data: opts.openSegment, error: null }),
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
                  order: () => ({
                    limit: () => ({
                      maybeSingle: () => Promise.resolve({ data: opts.latestReading ?? null, error: null }),
                    }),
                  }),
                }),
              }),
            };
          }
          if (table === 'electricity_rate_history') {
            return { select: () => ({ eq: () => ({ order: () => ({ limit: () => ({ maybeSingle: () => Promise.resolve({ data: { rate_per_unit: 9.5 }, error: null }) }) }) }) }) };
          }
          return { select: () => Promise.resolve({ data: [], error: null }) };
        });
      };

      const openSegWithSameStudentAndNull = {
        id: '65f90926-7853-4818-96a3-242885091ed6',
        start_date: '2026-11-16T18:51:14.731Z',
        rate_per_unit: 9.5,
        occupant_count: 2,
        start_reading_id: '02163649-8865-4cff-8347-b3b4900ac148',
        billing_month: '2026-11',
        start_reading: { reading_value: 2927.96 },
        segment_occupants: [
          { student_id: stuGotiya, allocation_id: allocSameStudentPrior, student_name: 'gotiya (prior allocation)' },
          { student_id: stuGotiya, allocation_id: null, student_name: 'gotiya (unlinked row)' },
          { student_id: stuAbhi, allocation_id: allocAbhi, student_name: 'Abhimanyu Singh' },
          { student_id: stuGotiya, allocation_id: allocTarget, student_name: 'gotiya' },
        ],
      };

      // 1 & 2. Primary open-segment path (student caller): excludes same student_id under prior allocation AND null allocation_id, while keeping occupant_count = 2
      setupStrictOccupantMock({ role: 'student', openSegment: openSegWithSameStudentAndNull });
      const resOpenStudent = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${stuGotiya}&billing_month=2026-12&allocation_id=${allocTarget}`)
      );
      expect(resOpenStudent.status).toBe(200);
      const bodyOpenStudent = await resOpenStudent.json();
      expect(bodyOpenStudent.allocation_id).toBe(allocTarget);
      expect(bodyOpenStudent.active_cycle?.occupant_count).toBe(2);
      expect(bodyOpenStudent.active_cycle?.occupants).toEqual([
        { student_id: stuGotiya, allocation_id: allocTarget, student_name: 'gotiya' },
      ]);
      expect(JSON.stringify(bodyOpenStudent.active_cycle?.occupants)).not.toContain('prior allocation');
      expect(JSON.stringify(bodyOpenStudent.active_cycle?.occupants)).not.toContain('unlinked row');
      expect(JSON.stringify(bodyOpenStudent.active_cycle?.occupants)).not.toContain('Abhimanyu');

      // Primary open-segment path (owner caller): preserves full occupant list
      setupStrictOccupantMock({ role: 'owner', openSegment: openSegWithSameStudentAndNull });
      const resOpenOwner = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${stuGotiya}&billing_month=2026-12&allocation_id=${allocTarget}`)
      );
      expect(resOpenOwner.status).toBe(200);
      const bodyOpenOwner = await resOpenOwner.json();
      expect(bodyOpenOwner.active_cycle?.occupant_count).toBe(2);
      expect(bodyOpenOwner.active_cycle?.occupants).toHaveLength(4);

      // 3 & 4. Fallback active-cycle path (openSegmentData === null, valid latestReading): strict allocation_id filter on visibleFallbackOccupants + occupant_count preserved
      const fallbackActiveRoomAllocs = [
        { id: allocSameStudentPrior, student_id: stuGotiya, student_name: 'gotiya (prior allocation)', start_date: '2026-10-12' },
        { id: null, student_id: stuGotiya, student_name: 'gotiya (null allocation)', start_date: '2026-11-16' },
        { id: allocAbhi, student_id: stuAbhi, student_name: 'Abhimanyu Singh', start_date: '2026-08-11' },
        { id: allocTarget, student_id: stuGotiya, student_name: 'gotiya', start_date: '2026-11-16' },
      ];
      const nov17Reading = {
        id: '02163649-8865-4cff-8347-b3b4900ac148',
        reading_value: 2927.96,
        reading_timestamp: '2026-11-16T18:51:14.731Z',
        reason: 'occupancy_change',
      };

      setupStrictOccupantMock({
        role: 'student',
        openSegment: null,
        latestReading: nov17Reading,
        activeRoomAllocs: fallbackActiveRoomAllocs,
      });
      const resFallbackStudent = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${stuGotiya}&billing_month=2026-12&allocation_id=${allocTarget}`)
      );
      expect(resFallbackStudent.status).toBe(200);
      const bodyFallbackStudent = await resFallbackStudent.json();
      expect(bodyFallbackStudent.cycle_status).toBe('awaiting_month_end_reading');
      expect(bodyFallbackStudent.active_cycle?.start_reading_value).toBe(2927.96);
      expect(bodyFallbackStudent.active_cycle?.occupant_count).toBe(4);
      expect(bodyFallbackStudent.active_cycle?.occupants).toEqual([
        { student_id: stuGotiya, allocation_id: allocTarget, student_name: 'gotiya' },
      ]);
      expect(JSON.stringify(bodyFallbackStudent.active_cycle?.occupants)).not.toContain('prior allocation');
      expect(JSON.stringify(bodyFallbackStudent.active_cycle?.occupants)).not.toContain('null allocation');
      expect(JSON.stringify(bodyFallbackStudent.active_cycle?.occupants)).not.toContain('Abhimanyu');

      // Fallback active-cycle path (owner caller): preserves all room active occupants
      setupStrictOccupantMock({
        role: 'owner',
        openSegment: null,
        latestReading: nov17Reading,
        activeRoomAllocs: fallbackActiveRoomAllocs,
      });
      const resFallbackOwner = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${stuGotiya}&billing_month=2026-12&allocation_id=${allocTarget}`)
      );
      expect(resFallbackOwner.status).toBe(200);
      const bodyFallbackOwner = await resFallbackOwner.json();
      expect(bodyFallbackOwner.active_cycle?.occupant_count).toBe(4);
      expect(bodyFallbackOwner.active_cycle?.occupants).toHaveLength(4);

      // Legacy path when no allocation ID is available on allocationData: retains student_id fallback cleanly
      setupStrictOccupantMock({
        role: 'student',
        overrideAllocId: '',
        openSegment: {
          ...openSegWithSameStudentAndNull,
          occupant_count: 2,
          segment_occupants: [
            { student_id: stuGotiya, allocation_id: null, student_name: 'gotiya (legacy)' },
            { student_id: stuAbhi, allocation_id: null, student_name: 'Abhimanyu Singh' },
          ],
        },
      });
      const resLegacyNoAllocId = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${stuGotiya}&billing_month=2026-12`)
      );
      expect(resLegacyNoAllocId.status).toBe(200);
      const bodyLegacyNoAllocId = await resLegacyNoAllocId.json();
      expect(bodyLegacyNoAllocId.active_cycle?.occupant_count).toBe(2);
      expect(bodyLegacyNoAllocId.active_cycle?.occupants).toEqual([
        { student_id: stuGotiya, allocation_id: undefined, student_name: 'gotiya (legacy)' },
      ]);
    });
  });

  describe('3. Pending Readings API, Meters List API, and Readings History API', () => {
    it('pending-readings returns HTTP 200 without invalid PostgREST !inner joins', async () => {
      const { GET } = await import('@/app/api/notifications/pending-readings/route');

      const hostelId = '55555555-5555-5555-5555-555555555555';
      const capturedSelects: string[] = [];

      mockFromServer.mockImplementation((table: string) => {
        if (table === 'profiles') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: () =>
                  Promise.resolve({ data: { id: 'p-1', role: 'owner', user_id: 'owner-user-1' }, error: null }),
              }),
            }),
          };
        }
        if (table === 'hostels') {
          return {
            select: () => ({
              eq: () => ({
                single: () => Promise.resolve({ data: { id: hostelId, owner_id: 'owner-user-1', name: 'Test' }, error: null }),
              }),
            }),
          };
        }
        if (table === 'occupancy_change_events') {
          return {
            select: (cols: string) => {
              capturedSelects.push(cols);
              return {
                eq: () => ({
                  eq: () => ({
                    order: () =>
                      Promise.resolve({
                        data: [
                          {
                            id: 'ev-1',
                            room_id: 'room-1',
                            student_id: 'stu-1',
                            allocation_id: 'alloc-1',
                            reading_deadline: '2026-11-29T10:00:00Z',
                            change_type: 'student_leave',
                            change_timestamp: '2026-11-28T10:00:00Z',
                          },
                        ],
                        error: null,
                      }),
                  }),
                }),
              };
            },
          };
        }
        if (table === 'rooms') {
          return {
            select: () => ({
              in: () => Promise.resolve({ data: [{ id: 'room-1', room_number: '101' }], error: null }),
            }),
          };
        }
        if (table === 'electricity_meters') {
          return {
            select: () => ({
              in: () => ({
                eq: () => Promise.resolve({ data: [{ id: 'm-1', room_id: 'room-1', meter_number: 'M-101', status: 'active' }], error: null }),
              }),
            }),
          };
        }
        if (table === 'room_allocations') {
          return {
            select: () => ({
              in: () => Promise.resolve({ data: [{ id: 'alloc-1', student_name: 'Alice' }], error: null }),
            }),
          };
        }
        if (table === 'students') {
          return {
            select: () => ({
              in: () => Promise.resolve({ data: [], error: null }),
            }),
          };
        }
        return { select: () => Promise.resolve({ data: [], error: null }) };
      });

      mockRpc.mockResolvedValue({ data: [], error: null });

      const req = new NextRequest(`http://localhost:3000/api/notifications/pending-readings?hostel_id=${hostelId}`);
      const res = await GET(req);
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(capturedSelects[0]).not.toContain('electricity_meters!inner');
      expect(capturedSelects[0]).not.toContain('profiles!inner');
      expect(body.pending_count).toBe(1);
      expect(body.readings[0].event_details.student_name).toBe('Alice');
    });

    it('GET /api/meters never auto-completes events and detects allocation drift cleanly', async () => {
      const { GET } = await import('@/app/api/meters/route');

      const hostelId = '66666666-6666-6666-6666-666666666666';
      const updateSpy = vi.fn();

      mockRpc.mockResolvedValue({
        data: [
          {
            id: 'm-101',
            room_id: 'room-101',
            room_number: '101',
            meter_number: 'MTR-101',
            status: 'active',
            last_reading: { value: 500, timestamp: '2026-11-28T10:00:00Z' },
            open_segment_id: 'seg-1',
            pending_reading: true,
          },
        ],
        error: null,
      });

      mockFromServer.mockImplementation((table: string) => {
        if (table === 'profiles') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: () =>
                  Promise.resolve({ data: { id: 'p-1', role: 'owner', user_id: 'owner-user-1' }, error: null }),
              }),
            }),
          };
        }
        if (table === 'hostels') {
          return {
            select: () => ({
              eq: () => ({
                single: () => Promise.resolve({ data: { id: hostelId, owner_id: 'owner-user-1' }, error: null }),
              }),
            }),
          };
        }
        if (table === 'occupancy_change_events') {
          return {
            select: () => ({
              eq: () => ({
                eq: () =>
                  Promise.resolve({
                    data: [{ id: 'ev-midnight', change_timestamp: '2026-11-28T00:00:00Z', created_at: '2026-11-28T11:00:00Z', status: 'pending_reading' }],
                    error: null,
                  }),
              }),
            }),
            update: updateSpy,
          };
        }
        if (table === 'room_allocations') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => Promise.resolve({ data: [], error: null }),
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
                      maybeSingle: () =>
                        Promise.resolve({
                          data: { id: 'seg-1', segment_occupants: [{ allocation_id: 'alloc-left-earlier' }] },
                          error: null,
                        }),
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        return { select: () => Promise.resolve({ data: [], error: null }) };
      });

      const req = new NextRequest(`http://localhost:3000/api/meters?hostel_id=${hostelId}`);
      const res = await GET(req);
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(updateSpy).not.toHaveBeenCalled();
      expect(body.meters[0].pending_reading).toBe(true);
    });

    it('readings/history resolves student ID via profile and rounds consumption to 2 decimals', async () => {
      mockAuthUser = { id: 'student-auth-uid', email: 'student@staykosh.test' };
      const { GET } = await import('@/app/api/readings/history/route');

      const meterId = '77777777-7777-7777-7777-777777777777';
      mockRpc.mockResolvedValue({
        data: null,
        error: { message: 'function get_reading_history does not exist' },
      });

      mockFromAuth.mockImplementation((table: string) => {
        if (table === 'electricity_meters') {
          return {
            select: () => ({
              eq: () => ({
                single: () => Promise.resolve({ data: { id: meterId, room_id: 'r-1', hostel_id: 'h-1' }, error: null }),
              }),
            }),
          };
        }
        if (table === 'profiles') {
          return {
            select: (cols: string) => {
              if (cols.includes('role')) {
                return {
                  eq: () => ({
                    single: () => Promise.resolve({ data: { id: 'prof-s1', role: 'student', user_id: 'student-auth-uid' }, error: null }),
                  }),
                };
              }
              return {
                in: () => Promise.resolve({ data: [{ user_id: 'owner-1', full_name: 'Owner One' }], error: null }),
              };
            },
          };
        }
        if (table === 'students') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: () => Promise.resolve({ data: { id: 'stu-record-id' }, error: null }),
              }),
            }),
          };
        }
        if (table === 'room_allocations') {
          return {
            select: () => ({
              in: () => ({
                eq: () => ({
                  eq: () => ({
                    limit: () => ({
                      maybeSingle: () => Promise.resolve({ data: { id: 'alloc-active' }, error: null }),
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
                order: () =>
                  Promise.resolve({
                    data: [
                      { id: 'rd-2', reading_value: 1450.2, reading_timestamp: '2026-11-28T10:00:00Z', reason: 'month_end', notes: null, recorded_by: 'owner-1' },
                      { id: 'rd-1', reading_value: 1250.1, reading_timestamp: '2026-11-01T10:00:00Z', reason: 'initial', notes: null, recorded_by: 'owner-1' },
                    ],
                    error: null,
                  }),
              }),
            }),
          };
        }
        return { select: () => Promise.resolve({ data: [], error: null }) };
      });

      const req = new NextRequest(`http://localhost:3000/api/readings/history?meter_id=${meterId}`);
      const res = await GET(req);
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(body.readings[0].consumption_since_previous).toBe(200.1);
    });
  });

  describe('4. Fail-Closed Atomic RPC, Error Preservation & Caller Safety', () => {
    it('executes record_meter_reading_atomic RPC directly when available', async () => {
      const { recordMeterReading } = await import('@/lib/electricity/reading-validation');

      mockRpc.mockResolvedValueOnce({
        data: { reading_id: 'rpc-reading-1', segments_affected: ['seg-closed', 'seg-new'] },
        error: null,
      });

      const res = await recordMeterReading('m-1', 1500, 'month_end', 'owner-user-1');
      expect(mockRpc).toHaveBeenCalledWith('record_meter_reading_atomic', {
        p_meter_id: 'm-1',
        p_reading_value: 1500,
        p_reason: 'month_end',
        p_recorded_by: 'owner-user-1',
        p_notes: null,
      });
      expect(res).toEqual({
        readingId: 'rpc-reading-1',
        segmentsAffected: ['seg-closed', 'seg-new'],
      });
    });

    it('fails closed when RPC is missing or unavailable without falling back to direct table inserts', async () => {
      const { recordMeterReading } = await import('@/lib/electricity/reading-validation');

      // Default beforeEach mock returns PGRST202
      await expect(
        recordMeterReading('m-1', 1500, 'month_end', 'owner-user-1')
      ).rejects.toMatchObject({
        code: 'PGRST202',
        statusCode: 503,
      });

      // Missing .rpc method on explicit authClient must NEVER silently fall back to supabaseServer
      const noRpcAuthClient = { from: mockFromAuth };
      await expect(
        recordMeterReading('m-1', 1500, 'month_end', 'owner-user-1', undefined, noRpcAuthClient)
      ).rejects.toMatchObject({
        code: 'ATOMIC_RPC_UNAVAILABLE',
        statusCode: 503,
      });

      // Permission denied message mentioning function name must preserve 42501 rather than 503
      mockRpc.mockResolvedValueOnce({
        data: null,
        error: { code: '42501', message: 'permission denied for function record_meter_reading_atomic' },
      });
      await expect(
        recordMeterReading('m-1', 1500, 'month_end', 'owner-user-1')
      ).rejects.toMatchObject({
        code: '42501',
      });

      expect(mockFromServer).not.toHaveBeenCalled();
      expect(mockFromAuth).not.toHaveBeenCalled();
    });

    it('throws explicitly on malformed/empty RPC response and propagates 42501 through POST /api/readings/record as 403 and PGRST202 as 503', async () => {
      const { recordMeterReading } = await import('@/lib/electricity/reading-validation');
      const { POST } = await import('@/app/api/readings/record/route');

      mockRpc.mockResolvedValueOnce({ data: null, error: null });
      await expect(
        recordMeterReading('m-1', 1500, 'manual_check', 'owner-user-1')
      ).rejects.toMatchObject({ code: 'INVALID_RPC_RESPONSE', statusCode: 500 });

      const meterId = '123e4567-e89b-12d3-a456-426614174000';
      mockFromAuth.mockImplementation((table: string) => {
        if (table === 'electricity_meters') {
          return {
            select: () => ({
              eq: () => ({
                single: () =>
                  Promise.resolve({
                    data: {
                      id: meterId,
                      hostel_id: 'h-1',
                      room_id: 'r-1',
                      meter_number: '001',
                      status: 'active',
                      hostels: { id: 'h-1', owner_id: 'owner-user-1' },
                    },
                    error: null,
                  }),
              }),
            }),
          };
        }
        if (table === 'meter_readings') {
          const maybeSingleNull = () => Promise.resolve({ data: null, error: null });
          const orderChain = () => ({
            limit: () => ({
              maybeSingle: maybeSingleNull,
            }),
          });
          return {
            select: () => ({
              eq: () => ({
                order: orderChain,
                eq: () => ({
                  gte: () => ({
                    order: orderChain,
                  }),
                }),
              }),
            }),
          };
        }
        return {};
      });

      // 1) Missing RPC returns controlled HTTP 503
      mockRpc.mockResolvedValueOnce({
        data: null,
        error: { code: 'PGRST202', message: 'Could not find the function' },
      });
      const res503 = await POST(
        new NextRequest('http://localhost/api/readings/record', {
          method: 'POST',
          body: JSON.stringify({ meter_id: meterId, reading_value: 500, reason: 'initial' }),
        })
      );
      expect(res503.status).toBe(503);

      // 2) Atomic 42501 error preserves code and maps cleanly to HTTP 403
      mockRpc.mockResolvedValueOnce({
        data: null,
        error: { code: '42501', message: 'Unauthorized: Invalid recorded_by identity' },
      });
      const res403 = await POST(
        new NextRequest('http://localhost/api/readings/record', {
          method: 'POST',
          body: JSON.stringify({ meter_id: meterId, reading_value: 500, reason: 'initial' }),
        })
      );
      expect(res403.status).toBe(403);

      // 3) Atomic concurrent duplicate error preserves HTTP 409 Conflict
      mockRpc.mockResolvedValueOnce({
        data: null,
        error: { code: 'P0001', message: 'Duplicate reading detected within 60 seconds. Previous reading recorded at 2026-11-29T00:00:00Z' },
      });
      const res409 = await POST(
        new NextRequest('http://localhost/api/readings/record', {
          method: 'POST',
          body: JSON.stringify({ meter_id: meterId, reading_value: 500, reason: 'initial' }),
        })
      );
      expect(res409.status).toBe(409);
    });

    it('handleOccupancyChange and recordMonthEndReading fail safely when atomic RPC is unavailable without corrupting events', async () => {
      const { handleOccupancyChange } = await import('@/lib/electricity/occupancy-change');
      const { recordMonthEndReading } = await import('@/lib/electricity/month-end');

      const eventUpdateSpy = vi.fn();
      mockFromServer.mockImplementation((table: string) => {
        if (table === 'room_allocations') {
          return {
            select: () => ({
              eq: () => ({
                single: () =>
                  Promise.resolve({
                    data: { room_id: 'r-1', hostel_id: 'h-1', student_id: 's-1' },
                    error: null,
                  }),
              }),
            }),
          };
        }
        if (table === 'electricity_meters') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: () => Promise.resolve({ data: { id: 'm-1' }, error: null }),
                }),
              }),
            }),
          };
        }
        if (table === 'occupancy_change_events') {
          return { update: eventUpdateSpy };
        }
        return {};
      });

      await expect(
        handleOccupancyChange('alloc-1', 'student_leave', 1200, 'owner-user-1')
      ).rejects.toMatchObject({ statusCode: 503 });
      expect(eventUpdateSpy).not.toHaveBeenCalled();

      await expect(
        recordMonthEndReading('m-1', 1200, 'owner-user-1')
      ).rejects.toMatchObject({ statusCode: 503 });
    });
  });

  describe('5. Migration 20261129000000 SQL Invariant & Security Regression Verification (Static)', () => {
    it('enforces P0 trigger search_path, SECURITY DEFINER revokes/roles, lock/clock_timestamp duplicate protection, 1-2ms segment boundary, ghost backfill guard, and atomic transaction invariants', () => {
      const sqlPath = path.resolve(
        process.cwd(),
        'supabase/migrations/20261129000000_electricity_lifecycle_and_atomic_recording.sql'
      );
      const sql = fs.readFileSync(sqlPath, 'utf8');

      // Must NOT alter student_electricity_charges to add allocation_id or weaken RLS
      expect(sql).not.toMatch(/ALTER\s+TABLE\s+(public\.)?student_electricity_charges\s+ADD\s+COLUMN/i);
      expect(sql).not.toMatch(/DISABLE\s+ROW\s+LEVEL\s+SECURITY/i);

      // 1. Trigger search_path blocker fixed for validate_meter_reading_value() without removing trigger
      expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.validate_meter_reading_value\(\)[\s\S]*?SET search_path = ''[\s\S]*?FROM public\.meter_readings/i);
      expect(sql).not.toMatch(/DROP TRIGGER.*trg_validate_meter_reading_value/i);

      // 2. Anonymous RPC denial & explicit REVOKE on functions (no auth.uid() IS NULL bypass)
      expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.validate_meter_reading_value\(\) FROM PUBLIC, anon/i);
      expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.detect_occupancy_change\(\) FROM PUBLIC, anon/i);
      expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.get_meters_list\(UUID, TEXT\) FROM PUBLIC, anon/i);
      expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.get_meters_list\(UUID, TEXT\) TO authenticated, service_role/i);
      expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.record_meter_reading_atomic\(UUID, NUMERIC, public\.reading_reason, UUID, TEXT, TIMESTAMPTZ\) FROM PUBLIC, anon/i);
      expect(sql).not.toMatch(/auth\.uid\(\)\s+IS\s+NULL\s+OR\s+EXISTS/i);
      expect(sql).not.toMatch(/IF\s+auth\.uid\(\)\s+IS\s+NOT\s+NULL\s+AND/i);

      // 3 & 4. Authenticated owner isolation & explicit service_role / session_user verification
      // Must NEVER check current_user inside SECURITY DEFINER (current_user = function owner!)
      expect(sql).not.toMatch(/\bcurrent_user\b/i);
      expect(sql).toMatch(/COALESCE\(\s*auth\.role\(\),\s*''\s*\)\s*=\s*'service_role'/i);
      expect(sql).toMatch(/session_user\s+IN\s*\('postgres',\s*'supabase_admin'\)/i);
      expect(sql).toMatch(/current_setting\('role',\s*true\)/i);
      expect(sql).toMatch(/v_caller_uid\s+IS\s+NOT\s+NULL[\s\S]*?h\.owner_id\s*=\s*v_caller_uid/i);
      expect(sql).toMatch(/IF\s+p_recorded_by\s+IS\s+NULL\s+OR\s+p_recorded_by\s*!=\s*v_meter\.owner_id/i);

      // 5. Concurrent duplicate submissions: locks before clock_timestamp() and ABS <= 60s difference
      expect(sql).toMatch(/FOR UPDATE OF em[\s\S]*?FOR UPDATE[\s\S]*?clock_timestamp\(\)/i);
      expect(sql).toMatch(/ABS\(\s*EXTRACT\(\s*EPOCH\s+FROM\s*\(\s*v_reading_ts\s*-\s*v_prev_reading\.reading_timestamp\s*\)\s*\)\s*\)\s*<=\s*60/i);

      // 6. 1-2ms segment boundary protection & valid interval bounds
      expect(sql).toMatch(/IF\s+p_reading_timestamp\s+IS\s+NULL\s+AND\s+v_reading_ts\s*<=\s*v_open_seg\.start_date[\s\S]*?v_open_seg\.start_date\s*\+\s*INTERVAL\s*'1 millisecond'/i);
      expect(sql).toMatch(/WHEN\s+v_close_end_ts\s+IS\s+NOT\s+NULL\s+THEN\s+GREATEST\(v_reading_ts,\s*v_close_end_ts\)\s*\+\s*INTERVAL\s*'1 millisecond'/i);

      // 7. Ghost allocation end_date backfill hazard guard + real-time active transitions
      expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.detect_occupancy_change\(\)/i);
      expect(sql).toMatch(/OLD\.active = TRUE AND NEW\.active = FALSE/i);
      expect(sql).toMatch(/\(OLD\.active IS DISTINCT FROM FALSE\)[\s\S]*?\(OLD\.active = TRUE OR OLD\.status = 'active'\)/i);
      expect(sql).toMatch(/GREATEST\(\s*NOW\(\)/i);

      // 8, 9, 10. Atomic RPC SQLSTATE preservation & single transaction rollback
      expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.record_meter_reading_atomic/i);
      expect(sql).toMatch(/USING ERRCODE = 'insufficient_privilege'/i);
      expect(sql).toMatch(/so\.allocation_id = ra\.id/i);

      // 11. Residual P0 hardening: get_month_end_pending_readings() service_role-only isolation + search_path = ''
      expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.get_month_end_pending_readings\(\s*p_hostel_id UUID\s*\)[\s\S]*?SECURITY DEFINER[\s\S]*?SET search_path = ''/i);
      expect(sql).toMatch(/FROM public\.electricity_meters em[\s\S]*?JOIN public\.rooms r[\s\S]*?FROM public\.meter_readings mr[\s\S]*?FROM public\.occupancy_change_events oce/i);
      expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.get_month_end_pending_readings\(UUID\) FROM PUBLIC, anon, authenticated;/i);
      expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.get_month_end_pending_readings\(UUID\) TO service_role;/i);

      // 12. Residual P0 hardening: billing_segments direct client write closure + RLS UPDATE defense-in-depth
      expect(sql).toMatch(/REVOKE ALL PRIVILEGES ON TABLE public\.billing_segments FROM PUBLIC, anon, authenticated;/i);
      expect(sql).toMatch(/REVOKE INSERT, UPDATE, DELETE ON TABLE public\.billing_segments FROM PUBLIC, anon, authenticated;/i);
      expect(sql).toMatch(/GRANT SELECT ON TABLE public\.billing_segments TO authenticated;/i);
      expect(sql).toMatch(/GRANT ALL PRIVILEGES ON TABLE public\.billing_segments TO service_role;/i);
      expect(sql).toMatch(/REVOKE INSERT \(%I\), UPDATE \(%I\), REFERENCES \(%I\) ON TABLE public\.billing_segments FROM PUBLIC, anon, authenticated/i);
      expect(sql).toMatch(/REVOKE SELECT \(%I\) ON TABLE public\.billing_segments FROM PUBLIC, anon/i);
      expect(sql).toMatch(/CREATE POLICY "prevent_closed_segment_updates"[\s\S]*?FOR UPDATE[\s\S]*?TO authenticated[\s\S]*?USING \(FALSE\)[\s\S]*?WITH CHECK \(FALSE\);/i);
      expect(sql).toMatch(/CREATE POLICY "deny_direct_segment_updates"[\s\S]*?AS RESTRICTIVE[\s\S]*?FOR UPDATE[\s\S]*?TO PUBLIC[\s\S]*?USING \(FALSE\)[\s\S]*?WITH CHECK \(FALSE\);/i);
      expect(sql).toMatch(/BEGIN[\s\S]*COMMIT;/i);
    });
  });
});
