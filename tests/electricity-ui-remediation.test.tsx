import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const win = typeof window !== 'undefined' ? (window as unknown as Record<string, unknown>) : null;

if (win && !win.IntersectionObserver) {
  win.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (win && !win.ResizeObserver) {
  win.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

interface MockAuthState {
  user: { id: string; email: string } | null;
  profile: { id: string; user_id: string; role: string; full_name: string } | null;
  loading: boolean;
}

interface MockSupabaseChain {
  select: () => MockSupabaseChain;
  eq: () => MockSupabaseChain;
  ilike: () => MockSupabaseChain;
  in: () => MockSupabaseChain;
  order: () => MockSupabaseChain;
  limit: () => MockSupabaseChain;
  maybeSingle: () => Promise<{ data: unknown; error: null }>;
  then: (fn: (res: { data: unknown[]; error: null }) => unknown) => Promise<unknown>;
}

const makeChain = (data: unknown[], singleData?: unknown): MockSupabaseChain => {
  const q: MockSupabaseChain = {
    select: () => q,
    eq: () => q,
    ilike: () => q,
    in: () => q,
    order: () => q,
    limit: () => q,
    maybeSingle: async () => ({ data: singleData !== undefined ? singleData : (data[0] ?? null), error: null }),
    then: (fn) => Promise.resolve({ data, error: null }).then(fn),
  };
  return q;
};

let mockSearchParams = new URLSearchParams();
let mockAuthState: MockAuthState = {
  user: { id: 'owner-user-1', email: 'owner@staykosh.test' },
  profile: { id: 'prof-owner-1', user_id: 'owner-user-1', role: 'owner', full_name: 'Owner' },
  loading: false,
};

let mockSupabaseClientHandler: (table: string) => unknown = () => makeChain([]);

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/owner/electricity/billing',
  useSearchParams: () => mockSearchParams,
}));

vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/auth/context', () => ({
  useAuth: () => mockAuthState,
}));

vi.mock('@/lib/supabase/client', () => ({
  supabase: {
    from: (table: string) => mockSupabaseClientHandler(table),
  },
}));

describe('StayKosh Electricity UI & Responsive Remediation Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchParams = new URLSearchParams();
    mockAuthState = {
      user: { id: 'owner-user-1', email: 'owner@staykosh.test' },
      profile: { id: 'prof-owner-1', user_id: 'owner-user-1', role: 'owner', full_name: 'Owner' },
      loading: false,
    };
  });

  it('Owner Billing Overview passes allocation_id in Details links, labels Checked Out rows, and wraps TabsList responsively', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/api/hostels/owner')) {
        return { ok: true, json: async () => ({ hostels: [{ id: 'h-1', name: 'Test Hostel' }] }) } as unknown as Response;
      }
      if (url.includes('/api/billing/overview')) {
        return {
          ok: true,
          json: async () => ({
            hostel_id: 'h-1',
            billing_month: '2026-11',
            summary: {
              total_consumption_all: 100,
              total_consumption_occupied: 100,
              total_consumption_empty: 0,
              total_revenue_paise: 100000,
              total_revenue_rupees: 1000,
              total_students: 1,
              total_metered_rooms: 1,
              rooms_awaiting_reading: 0,
              rooms_with_calculable_consumption: 1,
            },
            rooms: [],
            students: [
              {
                student_id: 'stu-1',
                student_name: 'Alex Returning',
                student_email: 'alex@test.com',
                room_id: 'room-101',
                room_number: '101',
                allocation_id: 'alloc-old-1',
                allocation_start: '2026-11-01',
                allocation_end: '2026-11-16',
                allocation_active: false,
                meter_id: 'm-1',
                meter_number: 'MTR-101',
                consumption_units: 100,
                consumption_calculable: true,
                charge_amount_paise: 100000,
                charge_amount_rupees: 1000,
                status: 'paid',
                status_label: 'Paid',
                segments_count: 1,
              },
              {
                student_id: 'stu-1',
                student_name: 'Alex Returning',
                student_email: 'alex@test.com',
                room_id: 'room-101',
                room_number: '101',
                allocation_id: 'alloc-new-2',
                allocation_start: '2026-11-20',
                allocation_end: null,
                allocation_active: true,
                meter_id: 'm-1',
                meter_number: 'MTR-101',
                consumption_units: 0,
                consumption_calculable: false,
                charge_amount_paise: 0,
                charge_amount_rupees: 0,
                status: 'awaiting_month_end_reading',
                status_label: 'Cycle in Progress',
                segments_count: 1,
              },
            ],
          }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({}) } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    const { default: OwnerBillingOverviewPage } = await import('@/app/owner/electricity/billing/page');
    render(<OwnerBillingOverviewPage />);

    await waitFor(() => {
      expect(screen.getAllByText('Alex Returning')).toHaveLength(2);
    });

    // Checked Out badge displayed cleanly for past allocation
    expect(screen.getByText('Checked Out')).toBeInTheDocument();

    // Allocation IDs passed on Details links
    const detailLinks = screen.getAllByRole('link', { name: 'Details' });
    expect(detailLinks[0].getAttribute('href')).toContain('allocation_id=alloc-old-1');
    expect(detailLinks[1].getAttribute('href')).toContain('allocation_id=alloc-new-2');

    // Responsive TabsList supports wrapping on mobile without clipping
    const tablist = screen.getByRole('tablist');
    expect(tablist.className).toContain('flex-wrap');
    expect(tablist.className).toContain('w-full');
    expect(tablist.className).toContain('h-auto');
  }, 15000);

  it('Room Billing Details filters closed segments by billing_month and never renders false "Cycle finalized"', async () => {
    mockSearchParams = new URLSearchParams('room_id=room-101&month=2026-10');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          room_id: 'room-101',
          room_number: '101',
          hostel_name: 'Sky Hostel',
          billing_month: '2026-10',
          meter_id: 'm-101',
          meter_number: 'MTR-101',
          status: 'awaiting_month_end_reading',
          status_label: 'Awaiting Month-End Reading',
          status_explanation: 'No closing segment has been finalized for 2026-10 yet.',
          initial_reading: { id: 'r1', value: 120, timestamp: '2026-09-01T10:00:00Z', reason: 'initial' },
          latest_reading: { id: 'r2', value: 220, timestamp: '2026-09-30T10:00:00Z', reason: 'month_end' },
          current_occupants: [],
          tariff_rate_rupees: null,
          segments: [
            {
              id: 'seg-sept-closed',
              start_date: '2026-09-01T10:00:00Z',
              end_date: '2026-09-30T10:00:00Z',
              billing_month: '2026-09',
              start_reading_id: 'r1',
              end_reading_id: 'r2',
              meter_id: 'm-101',
              start_reading_value: 120,
              start_reading_timestamp: '2026-09-01T10:00:00Z',
              start_reading_reason: 'initial',
              end_reading_value: 220,
              end_reading_timestamp: '2026-09-30T10:00:00Z',
              end_reading_reason: 'month_end',
              consumption_units: 100,
              rate_per_unit: 9,
              total_cost_paise: 90000,
              occupant_count: 1,
              segment_type: 'occupied',
              occupants: [],
            },
          ],
          student_charges: [],
          total_consumption: 0,
          total_cost_paise: 0,
          closed_segments_count: 0,
          open_segments_count: 0,
          is_cycle_in_progress: false,
        }),
      })) as unknown as typeof fetch
    );

    const { default: RoomBillingDetailsPage } = await import('@/app/owner/electricity/billing/room-details/page');
    render(<RoomBillingDetailsPage />);

    await waitFor(() => {
      expect(screen.getByText('Room 101 Breakdown')).toBeInTheDocument();
    });

    // Must NOT falsely say "Cycle finalized" when October has 0 closed segments!
    expect(screen.queryByText('Cycle finalized')).not.toBeInTheDocument();
    expect(screen.getByText('No closing reading for period')).toBeInTheDocument();

    // Tariff missing renders Not Configured rather than invented Rs 10
    expect(screen.getByText('Not Configured')).toBeInTheDocument();

    // Closed segments count for 2026-10 is 0 while acknowledging prior history preserved
    expect(screen.getByText('0 Finalized Segments')).toBeInTheDocument();
    expect(screen.getByText(/1 prior-month historical segment/i)).toBeInTheDocument();
  });

  it('Student Electricity Page removes hardcoded 101 / M-104 fallbacks when unallocated', async () => {
    mockAuthState = {
      user: { id: 'stu-user-1', email: 'student@staykosh.test' },
      profile: { id: 'prof-stu-1', user_id: 'stu-user-1', role: 'student', full_name: 'Student Test' },
      loading: false,
    };

    mockSupabaseClientHandler = (table: string) => {
      if (table === 'students') {
        return makeChain([{ id: 'stu-record-1', profile_id: 'prof-stu-1', status: 'active' }]);
      }
      if (table === 'room_allocations') {
        return makeChain([]);
      }
      return makeChain([]);
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          student_id: 'stu-record-1',
          student_name: 'Student Test',
          billing_month: '2026-11',
          charges: [],
          total_room_consumption_units: 0,
          total_student_consumption_units: 0,
          total_paise: 0,
          total_rupees: 0,
          cycle_status: 'no_allocation',
          active_cycle: { status: 'no_allocation', room_number: 'Unassigned', message: 'No allocation' },
        }),
      })) as unknown as typeof fetch
    );

    const { default: StudentElectricityPage } = await import('@/app/student/electricity/page');
    render(<StudentElectricityPage />);

    await waitFor(() => {
      expect(screen.getByText('Not Assigned')).toBeInTheDocument();
    });

    expect(screen.queryByText(/Room 101/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/M-104/i)).not.toBeInTheDocument();
    expect(screen.getByText('No Active Allocation')).toBeInTheDocument();
  });

  it('Reading History renders inside horizontal-scroll-safe table without NOTES column clipping', async () => {
    mockSearchParams = new URLSearchParams('meter_id=m-101');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/api/readings/history')) {
          return {
            ok: true,
            json: async () => ({
              readings: [
                {
                  id: 'r-1',
                  reading_value: 250,
                  reading_timestamp: '2026-11-28T10:00:00Z',
                  reason: 'initial',
                  notes: 'Initial reading after meter installation',
                  recorded_by_name: 'Owner',
                },
              ],
            }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ hostels: [] }) } as unknown as Response;
      }) as unknown as typeof fetch
    );

    const { default: ReadingHistoryPage } = await import('@/app/owner/electricity/readings/history/page');
    const { container } = render(<ReadingHistoryPage />);

    await waitFor(() => {
      expect(screen.getByText('Notes')).toBeInTheDocument();
    });

    // Root uses w-full min-w-0 and table has min-w-[680px] inside overflow-x-auto wrapper
    const rootDiv = container.firstElementChild as HTMLElement;
    expect(rootDiv.className).toContain('min-w-0');
    expect(rootDiv.className).toContain('w-full');

    const notesHeader = screen.getByText('Notes');
    expect(notesHeader.className).toContain('min-w-[160px]');
    expect(notesHeader.className).toContain('whitespace-nowrap');
  });

  it('Room Billing Details renders rolling 12-month history grouped by month, hides >12-month UI only, shows unlinked readings, and isolates selected-month KPIs', async () => {
    mockSearchParams = new URLSearchParams('room_id=room-101&month=2026-12');

    const mockedSegments = [
      {
        id: 'seg-nov-open',
        start_date: '2026-11-16T18:51:14Z',
        end_date: null,
        billing_month: '2026-11',
        start_reading_id: 'r-nov',
        end_reading_id: null,
        meter_id: 'm-101',
        start_reading_value: 2927.96,
        start_reading_timestamp: '2026-11-16T18:51:14Z',
        start_reading_reason: 'occupancy_change',
        end_reading_value: null,
        end_reading_timestamp: null,
        end_reading_reason: null,
        consumption_units: null,
        rate_per_unit: 9.5,
        total_cost_paise: null,
        occupant_count: 2,
        segment_type: 'occupied',
        occupants: [
          { student_id: 'stu-a', allocation_id: 'alloc-a', student_name: 'Student A', student_email: 'a@test.com' },
        ],
      },
      {
        id: 'seg-oct-closed',
        start_date: '2026-10-16T09:54:57Z',
        end_date: '2026-11-16T18:51:14Z',
        billing_month: '2026-10',
        start_reading_id: 'r-oct-2',
        end_reading_id: 'r-nov',
        meter_id: 'm-101',
        start_reading_value: 2500.67,
        start_reading_timestamp: '2026-10-16T09:54:57Z',
        start_reading_reason: 'month_end',
        end_reading_value: 2927.96,
        end_reading_timestamp: '2026-11-16T18:51:14Z',
        end_reading_reason: 'occupancy_change',
        consumption_units: 427.29,
        rate_per_unit: 9.5,
        total_cost_paise: 405926,
        occupant_count: 1,
        segment_type: 'occupied',
        occupants: [
          { student_id: 'stu-a', allocation_id: 'alloc-a', student_name: 'Student A', student_email: 'a@test.com', charge_amount_paise: 405926, fee_status: 'paid' },
        ],
      },
      {
        id: 'seg-sept-closed',
        start_date: '2026-09-05T13:50:39Z',
        end_date: '2026-10-15T20:34:44Z',
        billing_month: '2026-09',
        start_reading_id: 'r-sept',
        end_reading_id: 'r-oct-1',
        meter_id: 'm-101',
        start_reading_value: 1250.89,
        start_reading_timestamp: '2026-09-05T13:50:39Z',
        start_reading_reason: 'month_end',
        end_reading_value: 2400.11,
        end_reading_timestamp: '2026-10-15T20:34:44Z',
        end_reading_reason: 'month_end',
        consumption_units: 1149.22,
        rate_per_unit: 10.4,
        total_cost_paise: 1195189,
        occupant_count: 2,
        segment_type: 'occupied',
        occupants: [
          { student_id: 'stu-a', allocation_id: 'alloc-a', student_name: 'Student A', student_email: 'a@test.com', charge_amount_paise: 597595, fee_status: 'paid' },
          { student_id: 'stu-b', allocation_id: 'alloc-b-checkedout', student_name: 'Checked Out Roommate B', student_email: 'b@test.com', charge_amount_paise: 597594, fee_status: 'billed' },
        ],
      },
      {
        id: 'seg-archived-gt12m',
        start_date: '2025-10-01T10:00:00Z',
        end_date: '2025-10-31T10:00:00Z',
        billing_month: '2025-10',
        start_reading_id: 'r-2025-0',
        end_reading_id: 'r-2025-1',
        meter_id: 'm-101',
        start_reading_value: 100,
        start_reading_timestamp: '2025-10-01T10:00:00Z',
        start_reading_reason: 'initial',
        end_reading_value: 200,
        end_reading_timestamp: '2025-10-31T10:00:00Z',
        end_reading_reason: 'month_end',
        consumption_units: 100,
        rate_per_unit: 8,
        total_cost_paise: 80000,
        occupant_count: 1,
        segment_type: 'occupied',
        occupants: [
          { student_id: 'stu-z', allocation_id: 'alloc-z', student_name: 'Ancient Tenant 2025', student_email: 'z@test.com', charge_amount_paise: 80000 },
        ],
      },
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          room_id: 'room-101',
          room_number: '101',
          hostel_name: 'blue sky',
          billing_month: '2026-12',
          meter_id: 'm-101',
          meter_number: '101',
          status: 'awaiting_month_end_reading',
          status_label: 'Awaiting Month-End Reading',
          tariff_rate_rupees: 9.5,
          current_occupants: [{ student_id: 'stu-a', allocation_id: 'alloc-a', student_name: 'Student A', student_email: 'a@test.com', start_date: '2026-08-11' }],
          segments: mockedSegments,
          all_readings: [
            { id: 'r-nov', meter_id: 'm-101', value: 2927.96, timestamp: '2026-11-16T18:51:14Z', reason: 'occupancy_change', notes: null },
            { id: 'r-oct-unlinked', meter_id: 'm-101', value: 2347.89, timestamp: '2026-10-15T18:34:57Z', reason: 'month_end', notes: 'Standalone reading' },
            { id: 'r-sept-init-unlinked', meter_id: 'm-101', value: 398.69, timestamp: '2026-09-02T19:08:33Z', reason: 'initial', notes: 'Initial meter reading' },
            { id: 'r-2025-1', meter_id: 'm-101', value: 200, timestamp: '2025-10-31T10:00:00Z', reason: 'month_end', notes: 'Old 2025' },
          ],
          student_charges: [],
          total_consumption: 0,
          total_cost_paise: 0,
          closed_segments_count: 0,
          open_segments_count: 1,
          is_cycle_in_progress: true,
        }),
      })) as unknown as typeof fetch
    );

    const { default: RoomBillingDetailsPage } = await import('@/app/owner/electricity/billing/room-details/page');
    render(<RoomBillingDetailsPage />);

    await waitFor(() => {
      expect(screen.getByText('Rolling 12-Month Room History (Prior Months)')).toBeInTheDocument();
    });

    // Selected-month isolation preserved for December 2026 (0 finalized segments in Dec)
    expect(screen.getByText('0 Finalized Segments')).toBeInTheDocument();

    // Rolling 12-month history shows October 2026 & September 2026 grouped with checked-out occupant preserved
    expect(screen.getAllByText('427.29 kWh').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('₹4059.26').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('1149.22 kWh').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Checked Out Roommate B')).toBeInTheDocument();

    // Records older than 12 months (2025-10) hidden from normal UI only, with database preservation banner & untouched response array
    expect(screen.queryByText('Ancient Tenant 2025')).not.toBeInTheDocument();
    expect(screen.getByText(/1 older historical segment\(s\) outside the rolling 12-month window remain permanently preserved/i)).toBeInTheDocument();
    expect(mockedSegments).toHaveLength(4);

    // Unlinked meter readings visible in Section F alongside linked boundary readings
    expect(screen.getByText('2347.89 kWh')).toBeInTheDocument();
    expect(screen.getByText('398.69 kWh')).toBeInTheDocument();
    expect(screen.getByText('Standalone reading')).toBeInTheDocument();
    expect(screen.getAllByText('Unlinked Reading').length).toBe(2);
    expect(screen.getByText('Segment Boundary')).toBeInTheDocument();
  });

  it('Room Billing Details isolates returning student Breakdown cleanly when allocation_id=alloc-2 vs alloc-1', async () => {
    mockSearchParams = new URLSearchParams('room_id=room-101&month=2026-11&allocation_id=alloc-2');

    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => ({
        room_id: 'room-101',
        room_number: '101',
        hostel_name: 'blue sky',
        billing_month: '2026-11',
        requested_allocation_id: url.includes('allocation_id=alloc-1') ? 'alloc-1' : 'alloc-2',
        selected_allocation: url.includes('allocation_id=alloc-1')
          ? { allocation_id: 'alloc-1', student_id: 'stu-ret', student_name: 'Alex Returning', student_email: 'alex@test.com', room_id: 'room-101', start_date: '2026-10-01', end_date: '2026-10-31', active: false, status: 'checked_out' }
          : { allocation_id: 'alloc-2', student_id: 'stu-ret', student_name: 'Alex Returning', student_email: 'alex@test.com', room_id: 'room-101', start_date: '2026-11-20', end_date: null, active: true, status: 'active' },
        allocations_history: [],
        meter_id: 'm-101',
        meter_number: '101',
        status: 'awaiting_month_end_reading',
        status_label: 'Awaiting Month-End Reading',
        tariff_rate_rupees: 9.5,
        current_occupants: [{ student_id: 'stu-ret', allocation_id: 'alloc-2', student_name: 'Alex Returning', student_email: 'alex@test.com', start_date: '2026-11-20' }],
        segments: [
          {
            id: 'seg-oct-alloc1',
            start_date: '2026-10-01T10:00:00Z',
            end_date: '2026-10-31T10:00:00Z',
            billing_month: '2026-10',
            start_reading_id: 'r1',
            end_reading_id: 'r2',
            meter_id: 'm-101',
            start_reading_value: 100,
            start_reading_timestamp: '2026-10-01T10:00:00Z',
            start_reading_reason: 'initial',
            end_reading_value: 220,
            end_reading_timestamp: '2026-10-31T10:00:00Z',
            end_reading_reason: 'month_end',
            consumption_units: 120,
            rate_per_unit: 10,
            total_cost_paise: 120000,
            occupant_count: 1,
            segment_type: 'occupied',
            occupants: [{ student_id: 'stu-ret', allocation_id: 'alloc-1', student_name: 'Alex Returning', student_email: 'alex@test.com', charge_amount_paise: 120000, fee_status: 'paid' }],
          },
        ],
        student_charges: [],
        total_consumption: 0,
        total_cost_paise: 0,
        closed_segments_count: 0,
        open_segments_count: 0,
        is_cycle_in_progress: false,
      }),
    }));
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const { default: RoomBillingDetailsPage } = await import('@/app/owner/electricity/billing/room-details/page');
    const { unmount } = render(<RoomBillingDetailsPage />);

    await waitFor(() => {
      expect(screen.getByText(/Student Allocation Breakdown — Alex Returning/i)).toBeInTheDocument();
    });

    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('allocation_id=alloc-2'));
    expect(screen.getByText('No finalized charges for this allocation yet.')).toBeInTheDocument();
    unmount();

    // Now address prior Allocation 1 directly
    mockSearchParams = new URLSearchParams('room_id=room-101&month=2026-11&allocation_id=alloc-1');
    render(<RoomBillingDetailsPage />);
    await waitFor(() => {
      expect(screen.getByText('Checked out — ongoing room cycle excluded')).toBeInTheDocument();
    });
    expect(screen.getAllByText('₹1200.00').length).toBeGreaterThanOrEqual(2);
  });

  it('Student Electricity Page offers 12 months, isolates Allocation 2 from Allocation 1 with Stay switcher, and preserves allocation_id on Retry', async () => {
    mockAuthState = {
      user: { id: 'stu-user-ret', email: 'alex@staykosh.test' },
      profile: { id: 'prof-stu-ret', user_id: 'stu-user-ret', role: 'student', full_name: 'Alex Returning' },
      loading: false,
    };

    mockSupabaseClientHandler = (table: string) => {
      const allocRows = [
        { id: 'alloc-new-2', student_id: 'stu-rec-ret', room_id: 'room-101', start_date: '2026-11-20', end_date: null, active: true, rooms: { room_number: '101' } },
        { id: 'alloc-old-1', student_id: 'stu-rec-ret', room_id: 'room-101', start_date: '2026-09-01', end_date: '2026-10-31', active: false, rooms: { room_number: '101' } },
      ];
      return makeChain(
        table === 'students' ? [{ id: 'stu-rec-ret', profile_id: 'prof-stu-ret' }] : allocRows,
        table === 'students' ? { id: 'stu-rec-ret', profile_id: 'prof-stu-ret' } : allocRows[0]
      );
    };

    let failOnce = false;
    const calledUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calledUrls.push(url);
        if (failOnce) {
          failOnce = false;
          return { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
        }
        const isOld = url.includes('allocation_id=alloc-old-1');
        return {
          ok: true,
          json: async () => ({
            student_id: 'stu-rec-ret',
            allocation_id: isOld ? 'alloc-old-1' : 'alloc-new-2',
            allocation_active: !isOld,
            student_name: 'Alex Returning',
            billing_month: '2026-10',
            charges: isOld
              ? [
                  {
                    segment_id: 'seg-old-oct',
                    allocation_id: 'alloc-old-1',
                    billing_month: '2026-10',
                    room_number: '101',
                    start_date: '2026-10-01T10:00:00Z',
                    end_date: '2026-10-31T10:00:00Z',
                    previous_reading: 100,
                    current_reading: 180,
                    room_consumption_units: 80,
                    student_consumption_units: 80,
                    consumption_units: 80,
                    rate_per_unit: 10,
                    occupant_count: 1,
                    charge_amount_paise: 80000,
                    charge_amount_rupees: 800,
                  },
                ]
              : [],
            total_room_consumption_units: isOld ? 80 : 0,
            total_student_consumption_units: isOld ? 80 : 0,
            total_paise: isOld ? 80000 : 0,
            total_rupees: isOld ? 800 : 0,
            cycle_status: isOld ? 'payment_due' : 'awaiting_allocation_reading',
            active_cycle: null,
          }),
        } as unknown as Response;
      })
    );

    const { default: StudentElectricityPage } = await import('@/app/student/electricity/page');
    render(<StudentElectricityPage />);

    await waitFor(() => {
      expect(calledUrls.some(u => u.includes('allocation_id=alloc-new-2'))).toBe(true);
    });

    // 12-month window in Period selector
    const monthSelect = screen.getByLabelText('Period:') as HTMLSelectElement;
    expect(monthSelect.options).toHaveLength(12);

    // Allocation 2 starts fresh without Allocation 1 charges
    expect(screen.queryByText('₹800.00')).not.toBeInTheDocument();

    // Switch Stay selector to historical Allocation 1
    failOnce = true;
    const staySelect = screen.getByLabelText('Stay:') as HTMLSelectElement;
    fireEvent.change(staySelect, { target: { value: 'alloc-old-1' } });

    await waitFor(() => {
      expect(screen.getByText('Failed to Load Records')).toBeInTheDocument();
    });

    // Retry must retain allocation_id=alloc-old-1 and load Allocation 1's preserved charges
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.getAllByText('₹800.00').length).toBeGreaterThanOrEqual(1);
    });
    expect(calledUrls.filter(u => u.includes('allocation_id=alloc-old-1')).length).toBeGreaterThanOrEqual(2);
  });

  it('Student Dashboard passes explicit allocation_id to student-charges API and skips request when unallocated', async () => {
    const fetchCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        fetchCalls.push(url);
        return { ok: true, json: async () => ({ total_rupees: 0, total_student_consumption_units: 0, charges: [] }) } as unknown as Response;
      })
    );
    mockSupabaseClientHandler = () => makeChain([]);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { ActiveResidentDashboard } = await import('@/app/student/dashboard/page');

    render(
      <QueryClientProvider client={qc}>
        <ActiveResidentDashboard
          allocation={{ id: 'alloc-dash-99', hostel_id: 'h-1', room_id: 'r-1', active: true, start_date: '2026-11-01' }}
          hostel={{ id: 'h-1', name: 'blue sky' }}
          room={{ id: 'r-1', room_number: '101', rent: 5000 }}
          studentRecord={{ id: 'stu-dash-1' }}
        />
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(fetchCalls.some(u => u.includes('/api/billing/student-charges'))).toBe(true);
    });
    expect(fetchCalls[0]).toContain('allocation_id=alloc-dash-99');

    fetchCalls.length = 0;
    const qcUnalloc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qcUnalloc}>
        <ActiveResidentDashboard
          allocation={{ id: '', hostel_id: 'h-1', room_id: 'r-1', active: false, start_date: '2026-10-01' }}
          hostel={{ id: 'h-1', name: 'blue sky' }}
          room={{ id: 'r-1', room_number: '101', rent: 5000 }}
          studentRecord={{ id: 'stu-dash-1' }}
        />
      </QueryClientProvider>
    );
    await new Promise(r => setTimeout(r, 50));
    expect(fetchCalls.some(u => u.includes('/api/billing/student-charges'))).toBe(false);
  });

  it('separates Gotiyaa allocation 0d1c814c breakdown from Room 101 8 Sept/Oct segments, 12 readings, and other occupants while preserving full owner Room 101 history', async () => {
    const allocGotiya = '0d1c814c-7fc2-40a7-b3f0-18a44d9b0b33';
    const allocAbhi = '3959b91c-dfa8-4dd8-ad29-70c029308bbe';
    const allocSeptMate = '4e2a6caf-493e-4df2-8dd6-523283e14e05';

    const makeRoom101Reading = (idx: number, value: number, timestamp: string, reason: string, notes: string | null = null) => ({
      id: `r-101-${idx}`,
      meter_id: 'm-101',
      value,
      timestamp,
      reason,
      notes,
    });

    const room101Readings12 = [
      makeRoom101Reading(12, 2927.96, '2026-11-16T18:51:14.731Z', 'occupancy_change', null),
      makeRoom101Reading(11, 2500.67, '2026-10-16T09:54:57.436Z', 'month_end', null),
      makeRoom101Reading(10, 2400.11, '2026-10-15T20:34:44.101Z', 'month_end', null),
      makeRoom101Reading(9, 2347.89, '2026-10-15T18:34:57.387Z', 'month_end', 'Unlinked October check'),
      makeRoom101Reading(8, 1250.89, '2026-09-05T13:50:39.922Z', 'month_end', null),
      makeRoom101Reading(7, 1129.67, '2026-09-05T13:41:09.337Z', 'occupancy_change', null),
      makeRoom101Reading(6, 1098.89, '2026-09-04T19:12:01.039Z', 'occupancy_change', null),
      makeRoom101Reading(5, 1058.0, '2026-09-03T18:20:15.802Z', 'month_end', null),
      makeRoom101Reading(4, 1000.75, '2026-09-03T18:17:55.080Z', 'occupancy_change', null),
      makeRoom101Reading(3, 978.67, '2026-09-03T18:14:12.342Z', 'manual_check', null),
      makeRoom101Reading(2, 848.2, '2026-09-02T19:09:44.734Z', 'manual_check', 'second reading'),
      makeRoom101Reading(1, 398.69, '2026-09-02T19:08:33.754Z', 'initial', 'first reading'),
    ];

    const room101Segments9 = [
      {
        id: '65f90926-7853-4818-96a3-242885091ed6',
        start_date: '2026-11-16T18:51:14.731Z',
        end_date: null,
        billing_month: '2026-11',
        start_reading_id: 'r-101-12',
        end_reading_id: null,
        meter_id: 'm-101',
        start_reading_value: 2927.96,
        start_reading_timestamp: '2026-11-16T18:51:14.731Z',
        start_reading_reason: 'occupancy_change',
        end_reading_value: null,
        end_reading_timestamp: null,
        end_reading_reason: null,
        consumption_units: null,
        rate_per_unit: 9.5,
        total_cost_paise: null,
        occupant_count: 2,
        segment_type: 'occupied',
        occupants: [
          { student_id: 'stu-abhi', allocation_id: allocAbhi, student_name: 'Abhimanyu Singh', student_email: 'abhimanyu.singh3430@gmail.com' },
          { student_id: 'stu-gotiya', allocation_id: allocGotiya, student_name: 'gotiya', student_email: 'gotiyaa2510@gmail.com' },
        ],
      },
      {
        id: '53ccdb71-3705-42c7-95fd-99942fa814b2',
        start_date: '2026-10-16T09:54:57.436Z',
        end_date: '2026-11-16T18:51:14.731Z',
        billing_month: '2026-10',
        start_reading_id: 'r-101-11',
        end_reading_id: 'r-101-12',
        meter_id: 'm-101',
        start_reading_value: 2500.67,
        start_reading_timestamp: '2026-10-16T09:54:57.436Z',
        start_reading_reason: 'month_end',
        end_reading_value: 2927.96,
        end_reading_timestamp: '2026-11-16T18:51:14.731Z',
        end_reading_reason: 'occupancy_change',
        consumption_units: 427.29,
        rate_per_unit: 9.5,
        total_cost_paise: 405926,
        occupant_count: 1,
        segment_type: 'occupied',
        occupants: [
          { student_id: 'stu-abhi', allocation_id: allocAbhi, student_name: 'Gotiya', student_email: 'abhimanyu.singh3430@gmail.com', charge_amount_paise: 405926, fee_status: 'paid' },
        ],
      },
      {
        id: '24bb4de6-f112-4ea6-9d7b-b1d644db4249',
        start_date: '2026-10-15T20:34:44.101Z',
        end_date: '2026-10-16T09:54:57.436Z',
        billing_month: '2026-10',
        start_reading_id: 'r-101-10',
        end_reading_id: 'r-101-11',
        meter_id: 'm-101',
        start_reading_value: 2400.11,
        start_reading_timestamp: '2026-10-15T20:34:44.101Z',
        start_reading_reason: 'month_end',
        end_reading_value: 2500.67,
        end_reading_timestamp: '2026-10-16T09:54:57.436Z',
        end_reading_reason: 'month_end',
        consumption_units: 100.56,
        rate_per_unit: 9.5,
        total_cost_paise: 95532,
        occupant_count: 1,
        segment_type: 'occupied',
        occupants: [
          { student_id: 'stu-abhi', allocation_id: allocAbhi, student_name: 'Gotiya', student_email: 'abhimanyu.singh3430@gmail.com', charge_amount_paise: 95532, fee_status: 'paid' },
        ],
      },
      {
        id: '6b0fdf8f-090a-4c8a-a722-5136db496bee',
        start_date: '2026-09-05T13:50:39.922Z',
        end_date: '2026-10-15T20:34:44.101Z',
        billing_month: '2026-09',
        start_reading_id: 'r-101-8',
        end_reading_id: 'r-101-10',
        meter_id: 'm-101',
        start_reading_value: 1250.89,
        start_reading_timestamp: '2026-09-05T13:50:39.922Z',
        start_reading_reason: 'month_end',
        end_reading_value: 2400.11,
        end_reading_timestamp: '2026-10-15T20:34:44.101Z',
        end_reading_reason: 'month_end',
        consumption_units: 1149.22,
        rate_per_unit: 10.4,
        total_cost_paise: 1195189,
        occupant_count: 2,
        segment_type: 'occupied',
        occupants: [
          { student_id: 'stu-abhi', allocation_id: allocAbhi, student_name: 'Gotiya', student_email: 'abhimanyu.singh3430@gmail.com', charge_amount_paise: 597595, fee_status: 'paid' },
          { student_id: 'stu-shubham', allocation_id: 'f1e47ea3-00b2-444e-b108-1910111adb0a', student_name: 'shubham singh', student_email: 'shubham.katiyar0378@gmail.com', charge_amount_paise: 597594, fee_status: 'billed' },
        ],
      },
      {
        id: '5186cf87-90e5-4144-93a9-51f90e6347c3',
        start_date: '2026-09-05T13:41:09.337Z',
        end_date: '2026-09-05T13:50:39.922Z',
        billing_month: '2026-09',
        start_reading_id: 'r-101-7',
        end_reading_id: 'r-101-8',
        meter_id: 'm-101',
        start_reading_value: 1129.67,
        start_reading_timestamp: '2026-09-05T13:41:09.337Z',
        start_reading_reason: 'occupancy_change',
        end_reading_value: 1250.89,
        end_reading_timestamp: '2026-09-05T13:50:39.922Z',
        end_reading_reason: 'month_end',
        consumption_units: 121.22,
        rate_per_unit: 10.4,
        total_cost_paise: 126069,
        occupant_count: 2,
        segment_type: 'occupied',
        occupants: [
          { student_id: 'stu-abhi', allocation_id: allocAbhi, student_name: 'Gotiya', student_email: 'abhimanyu.singh3430@gmail.com', charge_amount_paise: 63035, fee_status: 'paid' },
          { student_id: 'stu-shubham', allocation_id: 'f1e47ea3-00b2-444e-b108-1910111adb0a', student_name: 'shubham singh', student_email: 'shubham.katiyar0378@gmail.com', charge_amount_paise: 63034, fee_status: 'billed' },
        ],
      },
      {
        id: '8473e9d4-99b0-489e-bdfa-e78858731389',
        start_date: '2026-09-04T19:12:01.039Z',
        end_date: '2026-09-05T13:41:09.337Z',
        billing_month: '2026-09',
        start_reading_id: 'r-101-6',
        end_reading_id: 'r-101-7',
        meter_id: 'm-101',
        start_reading_value: 1098.89,
        start_reading_timestamp: '2026-09-04T19:12:01.039Z',
        start_reading_reason: 'occupancy_change',
        end_reading_value: 1129.67,
        end_reading_timestamp: '2026-09-05T13:41:09.337Z',
        end_reading_reason: 'occupancy_change',
        consumption_units: 30.78,
        rate_per_unit: 10.4,
        total_cost_paise: 32011,
        occupant_count: 1,
        segment_type: 'occupied',
        occupants: [
          { student_id: 'stu-abhi', allocation_id: allocAbhi, student_name: 'Gotiya', student_email: 'abhimanyu.singh3430@gmail.com', charge_amount_paise: 32011, fee_status: 'paid' },
        ],
      },
      {
        id: 'be4cab05-5f87-47f7-89c4-c5a5ba8895a3',
        start_date: '2026-09-03T18:20:15.802Z',
        end_date: '2026-09-04T19:12:01.039Z',
        billing_month: '2026-09',
        start_reading_id: 'r-101-5',
        end_reading_id: 'r-101-6',
        meter_id: 'm-101',
        start_reading_value: 1058.0,
        start_reading_timestamp: '2026-09-03T18:20:15.802Z',
        start_reading_reason: 'month_end',
        end_reading_value: 1098.89,
        end_reading_timestamp: '2026-09-04T19:12:01.039Z',
        end_reading_reason: 'occupancy_change',
        consumption_units: 40.89,
        rate_per_unit: 10.4,
        total_cost_paise: 42526,
        occupant_count: 2,
        segment_type: 'occupied',
        occupants: [
          { student_id: 'stu-abhi', allocation_id: allocAbhi, student_name: 'Gotiya', student_email: 'abhimanyu.singh3430@gmail.com', charge_amount_paise: 21263, fee_status: 'paid' },
          { student_id: 'stu-shubham', allocation_id: allocSeptMate, student_name: 'Abhimanyu Singh katiyar', student_email: 'shubham.katiyar0378@gmail.com', charge_amount_paise: 21263, fee_status: 'billed' },
        ],
      },
      {
        id: '236903c1-54ed-44cf-bc41-8424b5dc2188',
        start_date: '2026-09-03T18:17:55.080Z',
        end_date: '2026-09-03T18:20:15.802Z',
        billing_month: '2026-09',
        start_reading_id: 'r-101-4',
        end_reading_id: 'r-101-5',
        meter_id: 'm-101',
        start_reading_value: 1000.75,
        start_reading_timestamp: '2026-09-03T18:17:55.080Z',
        start_reading_reason: 'occupancy_change',
        end_reading_value: 1058.0,
        end_reading_timestamp: '2026-09-03T18:20:15.802Z',
        end_reading_reason: 'month_end',
        consumption_units: 57.25,
        rate_per_unit: 10.4,
        total_cost_paise: 59540,
        occupant_count: 2,
        segment_type: 'occupied',
        occupants: [
          { student_id: 'stu-abhi', allocation_id: allocAbhi, student_name: 'Gotiya', student_email: 'abhimanyu.singh3430@gmail.com', charge_amount_paise: 29770, fee_status: 'paid' },
          { student_id: 'stu-shubham', allocation_id: allocSeptMate, student_name: 'Abhimanyu Singh katiyar', student_email: 'shubham.katiyar0378@gmail.com', charge_amount_paise: 29770, fee_status: 'billed' },
        ],
      },
      {
        id: '7d9ba67c-60e4-414e-9092-93a000fd0a11',
        start_date: '2026-09-03T18:14:12.342Z',
        end_date: '2026-09-03T18:17:55.080Z',
        billing_month: '2026-09',
        start_reading_id: 'r-101-3',
        end_reading_id: 'r-101-4',
        meter_id: 'm-101',
        start_reading_value: 978.67,
        start_reading_timestamp: '2026-09-03T18:14:12.342Z',
        start_reading_reason: 'manual_check',
        end_reading_value: 1000.75,
        end_reading_timestamp: '2026-09-03T18:17:55.080Z',
        end_reading_reason: 'occupancy_change',
        consumption_units: 22.08,
        rate_per_unit: 10.4,
        total_cost_paise: 22962,
        occupant_count: 1,
        segment_type: 'occupied',
        occupants: [
          { student_id: 'stu-abhi', allocation_id: allocAbhi, student_name: 'Gotiya', student_email: 'abhimanyu.singh3430@gmail.com', charge_amount_paise: 22962, fee_status: 'paid' },
        ],
      },
    ];

    const allocMap = new Map([
      [allocGotiya, { allocation_id: allocGotiya, student_id: 'stu-gotiya', student_name: 'gotiya', student_email: 'gotiyaa2510@gmail.com', room_id: 'room-101', start_date: '2026-11-16', end_date: null, active: true, status: 'active' }],
      [allocSeptMate, { allocation_id: allocSeptMate, student_id: 'stu-shubham', student_name: 'Abhimanyu Singh katiyar', student_email: 'shubham.katiyar0378@gmail.com', room_id: 'room-101', start_date: '2026-09-03', end_date: '2026-09-04', active: false, status: 'checked_out' }],
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const parsed = new URL(url, 'http://localhost:3000');
        const reqAlloc = parsed.searchParams.get('allocation_id');
        return {
          ok: true,
          json: async () => ({
            room_id: 'room-101',
            room_number: '101',
            hostel_name: 'blue sky',
            billing_month: '2026-12',
            requested_allocation_id: reqAlloc,
            selected_allocation: reqAlloc ? (allocMap.get(reqAlloc) ?? null) : null,
            allocations_history: Array.from(allocMap.values()),
            meter_id: 'm-101',
            meter_number: '101',
            status: 'awaiting_month_end_reading',
            status_label: 'Awaiting Month-End Reading',
            tariff_rate_rupees: 9.5,
            current_occupants: [
              { student_id: 'stu-abhi', allocation_id: allocAbhi, student_name: 'Gotiya', student_email: 'abhimanyu.singh3430@gmail.com', start_date: '2026-08-11' },
              { student_id: 'stu-gotiya', allocation_id: allocGotiya, student_name: 'gotiya', student_email: 'gotiyaa2510@gmail.com', start_date: '2026-11-16' },
            ],
            segments: room101Segments9,
            all_readings: room101Readings12,
            student_charges: [],
            total_consumption: 0,
            total_cost_paise: 0,
            closed_segments_count: 0,
            open_segments_count: 1,
            is_cycle_in_progress: true,
          }),
        } as unknown as Response;
      })
    );

    const { default: RoomBillingDetailsPage } = await import('@/app/owner/electricity/billing/room-details/page');

    // 1. Gotiya's student allocation breakdown shows ONLY allocation 0d1c814c + 2927.96 kWh active baseline + empty finalized message
    mockSearchParams = new URLSearchParams(`room_id=room-101&month=2026-12&allocation_id=${allocGotiya}`);
    const { unmount } = render(<RoomBillingDetailsPage />);

    await waitFor(() => {
      expect(screen.getByText(/Student Allocation Breakdown — gotiya/i)).toBeInTheDocument();
    });

    expect(screen.getByText('No finalized charges for this allocation yet.')).toBeInTheDocument();
    expect(screen.getByText('2927.96 kWh')).toBeInTheDocument();
    expect(screen.getByText(/16 Nov 2026 to Present/i)).toBeInTheDocument();
    expect(screen.getAllByText('₹0.00').length).toBeGreaterThanOrEqual(2);

    // Room-level 8 Sept/Oct segments, 12 meter readings log, and other occupants MUST NOT be shown in student breakdown
    expect(screen.queryByText('Rolling 12-Month Room History (Prior Months)')).not.toBeInTheDocument();
    expect(screen.queryByText(/Room Meter Readings Log/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Abhimanyu Singh katiyar')).not.toBeInTheDocument();
    expect(screen.queryByText('shubham singh')).not.toBeInTheDocument();
    expect(screen.queryByText('abhimanyu.singh3430@gmail.com')).not.toBeInTheDocument();
    expect(screen.queryByText('₹4059.26')).not.toBeInTheDocument();
    expect(screen.queryByText('₹5975.95')).not.toBeInTheDocument();
    expect(screen.queryByText('398.69 kWh')).not.toBeInTheDocument();

    // 2. Owner clicking "View Full Room History" sees all 8 Sept/Oct segments, all 12 readings, and previous occupants
    fireEvent.click(screen.getByRole('button', { name: 'View Full Room History' }));

    await waitFor(() => {
      expect(screen.getByText('Rolling 12-Month Room History (Prior Months)')).toBeInTheDocument();
    });

    expect(screen.getByText('Room Meter Readings Log (12)')).toBeInTheDocument();
    expect(screen.getByText('2 Segments')).toBeInTheDocument();
    expect(screen.getByText('6 Segments')).toBeInTheDocument();
    expect(screen.getAllByText('₹4059.26').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('₹5975.95').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('2927.96 kWh').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('398.69 kWh')).toBeInTheDocument();
    expect(screen.getAllByText('Abhimanyu Singh katiyar').length).toBeGreaterThanOrEqual(1);
    unmount();

    // 3. Direct Owner Room 101 view (without allocation_id) preserves full 8 Sept/Oct segments & 12 meter readings
    mockSearchParams = new URLSearchParams('room_id=room-101&month=2026-12');
    const ownerRoomView = render(<RoomBillingDetailsPage />);
    await waitFor(() => {
      expect(screen.getByText('Room 101 Breakdown')).toBeInTheDocument();
    });
    expect(screen.getByText('Room Meter Readings Log (12)')).toBeInTheDocument();
    expect(screen.getByText('2 Segments')).toBeInTheDocument();
    expect(screen.getByText('6 Segments')).toBeInTheDocument();
    ownerRoomView.unmount();

    // 4. Shared-segment allocation (allocSeptMate) shows ONLY that allocation's own shares (₹297.70 / ₹212.63) without roommate names/charges
    mockSearchParams = new URLSearchParams(`room_id=room-101&month=2026-12&allocation_id=${allocSeptMate}`);
    render(<RoomBillingDetailsPage />);
    await waitFor(() => {
      expect(screen.getByText(/Student Allocation Breakdown — Abhimanyu Singh katiyar/i)).toBeInTheDocument();
    });
    expect(screen.getByText('₹510.33')).toBeInTheDocument();
    expect(screen.getByText('₹297.70')).toBeInTheDocument();
    expect(screen.getByText('₹212.63')).toBeInTheDocument();
    expect(screen.queryByText('abhimanyu.singh3430@gmail.com')).not.toBeInTheDocument();
    expect(screen.queryByText('₹5975.95')).not.toBeInTheDocument();
    expect(screen.queryByText(/Room Meter Readings Log/i)).not.toBeInTheDocument();
  });

  it('Student Electricity Page displays selected allocation identity, stay dates, 2927.96 kWh baseline, and empty allocation message without roommate names', async () => {
    mockAuthState = {
      user: { id: 'stu-user-gotiya', email: 'gotiyaa2510@gmail.com' },
      profile: { id: 'prof-gotiya', user_id: 'stu-user-gotiya', role: 'student', full_name: 'gotiya' },
      loading: false,
    };

    mockSupabaseClientHandler = (table: string) => {
      const allocRows = [
        { id: '0d1c814c-7fc2-40a7-b3f0-18a44d9b0b33', student_id: '23f85321-cfe5-4f52-a508-8afb0f2f28b7', room_id: 'room-101', start_date: '2026-11-16', end_date: null, active: true, rooms: { room_number: '101' } },
        { id: '1fa0c2e3-3da2-4d94-ae94-395c5b943dc2', student_id: '23f85321-cfe5-4f52-a508-8afb0f2f28b7', room_id: 'room-102', start_date: '2026-10-12', end_date: '2026-11-16', active: false, rooms: { room_number: '102' } },
      ];
      return makeChain(
        table === 'students' ? [{ id: '23f85321-cfe5-4f52-a508-8afb0f2f28b7', profile_id: 'prof-gotiya' }] : allocRows,
        table === 'students' ? { id: '23f85321-cfe5-4f52-a508-8afb0f2f28b7', profile_id: 'prof-gotiya' } : allocRows[0]
      );
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          student_id: '23f85321-cfe5-4f52-a508-8afb0f2f28b7',
          allocation_id: '0d1c814c-7fc2-40a7-b3f0-18a44d9b0b33',
          allocation_active: true,
          allocation_start: '2026-11-16',
          allocation_end: null,
          student_name: 'gotiya',
          billing_month: '2026-12',
          charges: [],
          total_room_consumption_units: 0,
          total_student_consumption_units: 0,
          total_paise: 0,
          total_rupees: 0,
          cycle_status: 'awaiting_month_end_reading',
          active_cycle: {
            status: 'awaiting_month_end_reading',
            room_number: '101',
            meter_number: '101',
            start_date: '2026-11-16T18:51:14.731Z',
            start_reading_value: 2927.96,
            rate_per_unit: 9.5,
            occupant_count: 2,
            occupants: [{ student_id: '23f85321-cfe5-4f52-a508-8afb0f2f28b7', allocation_id: '0d1c814c-7fc2-40a7-b3f0-18a44d9b0b33', student_name: 'gotiya' }],
          },
        }),
      })) as unknown as typeof fetch
    );

    const { default: StudentElectricityPage } = await import('@/app/student/electricity/page');
    render(<StudentElectricityPage />);

    await waitFor(() => {
      expect(screen.getByText('No finalized charges for this allocation yet.')).toBeInTheDocument();
    });

    expect(screen.getByText('2927.96 kWh')).toBeInTheDocument();
    expect(screen.getByText(/Allocation: 0d1c814c-7fc2-40a7-b3f0-18a44d9b0b33/i)).toBeInTheDocument();
    expect(screen.getByText(/Stay: 16 Nov 2026/i)).toBeInTheDocument();
    expect(screen.queryByText(/Abhimanyu/i)).not.toBeInTheDocument();
  });
});
