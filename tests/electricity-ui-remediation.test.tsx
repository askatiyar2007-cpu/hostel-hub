import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

if (typeof window !== 'undefined' && !(window as any).IntersectionObserver) {
  (window as any).IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (typeof window !== 'undefined' && !(window as any).ResizeObserver) {
  (window as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

let mockSearchParams = new URLSearchParams();
let mockAuthState: any = {
  user: { id: 'owner-user-1', email: 'owner@staykosh.test' },
  profile: { id: 'prof-owner-1', user_id: 'owner-user-1', role: 'owner', full_name: 'Owner' },
  loading: false,
};

let mockSupabaseClientHandler: (table: string) => any = () => ({
  select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/owner/electricity/billing',
  useSearchParams: () => mockSearchParams,
}));

vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: any) => (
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
        return { ok: true, json: async () => ({ hostels: [{ id: 'h-1', name: 'Test Hostel' }] }) } as any;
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
        } as any;
      }
      return { ok: true, json: async () => ({}) } as any;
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
  });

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
      })) as any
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
      const createRes = (data: any[]) => {
        const q: any = {
          select: () => q,
          eq: () => q,
          ilike: () => q,
          in: () => q,
          order: () => q,
          limit: () => q,
          maybeSingle: async () => ({ data: data[0] ?? null, error: null }),
          then: (fn: any) => Promise.resolve({ data, error: null }).then(fn),
        };
        return q;
      };
      if (table === 'students') {
        return createRes([{ id: 'stu-record-1', profile_id: 'prof-stu-1', status: 'active' }]);
      }
      if (table === 'room_allocations') {
        return createRes([]);
      }
      return createRes([]);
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
      })) as any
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
          } as any;
        }
        return { ok: true, json: async () => ({ hostels: [] }) } as any;
      }) as any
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
});
