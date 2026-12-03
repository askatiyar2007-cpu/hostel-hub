import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

interface ObserverWindow {
  IntersectionObserver?: unknown;
  ResizeObserver?: unknown;
}

// Polyfill IntersectionObserver & ResizeObserver for jsdom components (framer-motion, radix)
if (typeof window !== 'undefined') {
  const win = window as unknown as ObserverWindow;
  if (!win.IntersectionObserver) {
    win.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (!win.ResizeObserver) {
    win.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
}

const renderWithQC = (ui: React.ReactElement) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
};

interface MockAuthState {
  user: { id: string; email?: string; user_metadata?: Record<string, unknown> } | null;
  profile: {
    id: string;
    user_id?: string | null;
    full_name?: string;
    email?: string;
    phone_number?: string;
    role: string;
  } | null;
  accountCompletionStep: string;
  password_set: boolean;
  loading: boolean;
  signOut: ReturnType<typeof vi.fn>;
  refreshAuthState: ReturnType<typeof vi.fn>;
  isAuthenticated: boolean;
}

interface ChainFilters {
  __select?: string;
  [key: string]: unknown;
}

interface QueryResult {
  data: unknown;
  error: { message: string } | null;
}

interface MockChain {
  select: (cols?: string) => MockChain;
  eq: (col: string, val: unknown) => MockChain;
  ilike: (col: string, val: unknown) => MockChain;
  in: (col: string, vals: unknown[]) => MockChain;
  is: () => MockChain;
  order: () => MockChain;
  range: () => MockChain;
  limit: () => MockChain;
  update: () => MockChain;
  maybeSingle: () => Promise<QueryResult>;
  single: () => Promise<QueryResult>;
  then: Promise<QueryResult>['then'];
}

// Shared configurable mocks
let mockAuthState: MockAuthState = {
  user: { id: 'user-uuid-1', email: 'student@example.com', user_metadata: {} },
  profile: {
    id: 'profile-uuid-1',
    user_id: 'user-uuid-1',
    full_name: 'shubham singh',
    email: 'student@example.com',
    phone_number: '9999999999',
    role: 'student',
  },
  accountCompletionStep: 'complete',
  password_set: true,
  loading: false,
  signOut: vi.fn(),
  refreshAuthState: vi.fn(),
  isAuthenticated: true,
};

let mockTableHandler: (table: string) => MockChain = () => createChain({ data: [], error: null });
let mockRpcHandler: (
  fn: string,
  args?: Record<string, unknown>
) => Promise<{ data: unknown; error: { message: string } | null }> = async () => ({
  data: null,
  error: null,
});

function createChain(resultOrFn: QueryResult | ((filters: ChainFilters, mode: string) => QueryResult)): MockChain {
  const filters: ChainFilters = {};
  const chain: MockChain = {
    select: vi.fn((cols?: string) => {
      if (cols !== undefined) filters.__select = cols;
      return chain;
    }),
    eq: vi.fn((col: string, val: unknown) => {
      filters[`eq:${col}`] = val;
      return chain;
    }),
    ilike: vi.fn((col: string, val: unknown) => {
      filters[`ilike:${col}`] = val;
      return chain;
    }),
    in: vi.fn((col: string, vals: unknown[]) => {
      filters[`in:${col}`] = vals;
      return chain;
    }),
    is: vi.fn(() => chain),
    order: vi.fn(() => chain),
    range: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    update: vi.fn(() => chain),
    maybeSingle: vi.fn(async () =>
      typeof resultOrFn === 'function' ? resultOrFn(filters, 'maybeSingle') : resultOrFn
    ),
    single: vi.fn(async () =>
      typeof resultOrFn === 'function' ? resultOrFn(filters, 'single') : resultOrFn
    ),
    then: (resolve, reject) => {
      const p = Promise.resolve(
        typeof resultOrFn === 'function' ? resultOrFn(filters, 'many') : resultOrFn
      );
      return p.then(resolve, reject);
    },
  };
  return chain;
}

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/student/dashboard',
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock('@/lib/auth/context', () => ({
  useAuth: () => mockAuthState,
}));

vi.mock('@/lib/theme-context', () => ({
  useTheme: () => ({ theme: 'light', setTheme: vi.fn() }),
}));

vi.mock('@/lib/supabase/client', () => ({
  supabase: {
    from: (table: string) => mockTableHandler(table),
    rpc: vi.fn((fn: string, args?: Record<string, unknown>) => mockRpcHandler(fn, args)),
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-uuid-1' } } }),
      updateUser: vi.fn().mockResolvedValue({ error: null }),
    },
    storage: {
      from: () => ({
        upload: vi.fn().mockResolvedValue({ error: null }),
        getPublicUrl: () => ({ data: { publicUrl: 'https://example.com/receipt.png' } }),
      }),
    },
  },
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('react-hot-toast', () => ({
  default: { success: vi.fn(), error: vi.fn(), loading: vi.fn() },
}));

import toast from 'react-hot-toast';
import { supabase } from '@/lib/supabase/client';
import {
  resolveAuthoritativeStudentAllocation,
  getFeeDisplayMeta,
} from '@/lib/utils/student-allocation';
import {
  extractReceiptUrlFromNotes,
  isPdfReceiptUrl,
  stripReceiptMarkerFromNotes,
} from '@/lib/utils/payment-receipt';
import { StudentShell } from '@/components/student/student-shell';
import OwnerPaymentsDashboard from '@/app/owner/payments/page';
import StudentDocumentsPage from '@/app/student/documents/page';
import StudentSettingsPage from '@/app/student/settings/page';
import StudentBillsPage from '@/app/student/bills/page';
import StudentDashboardPage from '@/app/student/dashboard/page';
import PublicHomePage from '@/app/(public)/page';
import OwnerBillingPage from '@/app/owner/billing/page';
import OwnerComplaintsPage from '@/app/owner/complaints/page';
import OwnerRequestsPage from '@/app/owner/requests/page';
import { MarkFeePaidModal } from '@/app/owner/requests/payment-modals';
import OwnerRoomsPage from '@/app/owner/rooms/page';
import BulkRoomsPage from '@/app/owner/rooms/bulk/page';
import { StatusBadge } from '@/components/owner/status-badge';
import { OwnerHostelCard } from '@/components/owner/owner-hostel-card';

describe('StayKosh P0 & P1 UI/UX Remediation Verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRpcHandler = async () => ({ data: null, error: null });
    mockAuthState = {
      user: { id: 'user-uuid-1', email: 'student@example.com', user_metadata: {} },
      profile: {
        id: 'profile-uuid-1',
        user_id: 'user-uuid-1',
        full_name: 'shubham singh',
        email: 'student@example.com',
        phone_number: '9999999999',
        role: 'student',
      },
      accountCompletionStep: 'complete',
      password_set: true,
      loading: false,
      signOut: vi.fn(),
      refreshAuthState: vi.fn(),
      isAuthenticated: true,
    };
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ charges: [], total_rupees: 0, consumption_units: 0 }),
    } as unknown as Response);
  });

  it('P0.A: OwnerPayments chunks >253 UUIDs (max 40 per batch) and computes accurate totals without silent ₹0', async () => {
    mockAuthState.user = { id: 'owner-user-1', email: 'owner@example.com', user_metadata: {} };
    mockAuthState.profile = {
      id: 'owner-prof-1',
      user_id: 'owner-user-1',
      full_name: 'Owner',
      email: 'owner@example.com',
      role: 'hostel_owner',
    };

    const recordedInSizes: number[] = [];
    const fees260 = Array.from({ length: 260 }, (_, idx) => ({
      id: `fee-${idx + 1}`,
      amount: 5000,
      amount_due: 5000,
      due_date: '2026-11-15',
      status: idx < 10 ? 'paid' : idx < 20 ? 'overdue' : 'pending',
      student_id: `stu-${idx + 1}`,
      hostel_id: 'hostel-1',
      month_year: '2026-11',
      allocation_id: `alloc-${idx + 1}`,
    }));

    mockTableHandler = (table: string) => {
      if (table === 'hostels') {
        return createChain({ data: [{ id: 'hostel-1', name: 'Blue Sky' }], error: null });
      }
      if (table === 'room_allocations') {
        return createChain((filters: ChainFilters) => {
          const inAlloc = Array.isArray(filters['in:id']) ? filters['in:id'] : undefined;
          if (inAlloc) recordedInSizes.push(inAlloc.length);
          return {
            data: [{ id: 'alloc-1', student_id: 'stu-1', student_name: 'Shubham', rooms: { room_number: '103' } }],
            error: null,
          };
        });
      }
      if (table === 'student_fees') {
        return createChain({ data: fees260, error: null });
      }
      if (table === 'payments') {
        return createChain((filters: ChainFilters) => {
          const rawInFee = filters['in:fee_id'] || filters['in:student_fees_id'];
          const inFee = Array.isArray(rawInFee) ? rawInFee : undefined;
          if (inFee) {
            recordedInSizes.push(inFee.length);
            if (inFee.length > 40) {
              return { data: null, error: { message: 'URI Too Long' } };
            }
          }
          return { data: [], error: null };
        });
      }
      return createChain((filters: ChainFilters) => {
        const inStu = Array.isArray(filters['in:id']) ? filters['in:id'] : undefined;
        if (inStu) recordedInSizes.push(inStu.length);
        return { data: [], error: null };
      });
    };

    renderWithQC(<OwnerPaymentsDashboard />);

    await waitFor(() => {
      expect(screen.getAllByText('₹50,000')).toHaveLength(2); // Paid (10*5000) + Overdue (10*5000)
    });
    expect(screen.getByText('₹12,00,000')).toBeInTheDocument(); // 240 * 5000 pending
    expect(recordedInSizes.length).toBeGreaterThan(0);
    expect(Math.max(...recordedInSizes)).toBeLessThanOrEqual(40);
  });

  it('P0.A: OwnerPayments renders explicit Retry error state instead of fake ₹0 when query fails', async () => {
    mockAuthState.user = { id: 'owner-user-1', email: 'owner@example.com', user_metadata: {} };
    mockAuthState.profile = { id: 'owner-prof-1', user_id: 'owner-user-1', role: 'hostel_owner' };

    mockTableHandler = (table: string) => {
      if (table === 'hostels') return createChain({ data: [{ id: 'h1', name: 'Blue Sky' }], error: null });
      if (table === 'room_allocations') return createChain({ data: [{ student_id: 's1' }], error: null });
      if (table === 'student_fees') return createChain({ data: null, error: { message: 'Gateway Timeout' } });
      return createChain({ data: [], error: null });
    };

    renderWithQC(<OwnerPaymentsDashboard />);

    await waitFor(() => {
      expect(screen.getByText('Unable to load payment records')).toBeInTheDocument();
    });
    expect(screen.getByText('Gateway Timeout')).toBeInTheDocument();
    expect(screen.queryByText('₹0')).not.toBeInTheDocument();
  });

  it('P0.C: resolveAuthoritativeStudentAllocation & Settings resolve email-linked allocation consistently (Room 103)', async () => {
    const allocRow = {
      id: 'alloc-103',
      student_id: 'stu-linked-by-email',
      hostel_id: 'hostel-1',
      room_id: 'room-103',
      active: true,
      start_date: '2026-10-15',
      student_email: 'student@example.com',
      rooms: { id: 'room-103', room_number: '103', rent: 5000, security_deposit: 0, capacity: 2 },
      hostels: { id: 'hostel-1', name: 'blue sky', city: 'kota', owner_id: 'owner-user-1' },
    };

    mockTableHandler = (table: string) => {
      if (table === 'students') {
        return createChain((filters: ChainFilters) => {
          if (filters['ilike:student_email']) {
            return { data: [{ id: 'stu-linked-by-email', profile_id: null }], error: null };
          }
          return { data: [], error: null };
        });
      }
      if (table === 'room_allocations') {
        return createChain({ data: [allocRow], error: null });
      }
      return createChain({ data: [], error: null });
    };

    const resolved = await resolveAuthoritativeStudentAllocation({
      supabase: { from: (t: string) => mockTableHandler(t) } as unknown as Parameters<
        typeof resolveAuthoritativeStudentAllocation
      >[0]['supabase'],
      profileId: 'profile-uuid-1',
      userId: 'user-uuid-1',
      email: 'student@example.com',
    });

    expect(resolved.allocation?.rooms?.room_number).toBe('103');

    renderWithQC(<StudentSettingsPage />);
    await waitFor(() => {
      expect(screen.getByText('Room 103')).toBeInTheDocument();
    });
    expect(screen.queryByText('No active room allocation')).not.toBeInTheDocument();
    expect(screen.queryByText('Allocation Certificate')).not.toBeInTheDocument();
    expect(screen.queryByText('Payment Receipts')).not.toBeInTheDocument();
  });

  it('P0.E: StudentDocuments removes fake 2024 mocks and dead Upload/Download buttons', () => {
    render(<StudentDocumentsPage />);
    expect(screen.getByText('No Documents Available Online Yet')).toBeInTheDocument();
    expect(screen.queryByText(/2024-01-15/)).not.toBeInTheDocument();
    expect(screen.queryByText('More Documents Coming Soon')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Upload New/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Download/i })).not.toBeInTheDocument();
  });

  it('P0.D: Owner Bulk Create Rooms renders Stepper below header and loads hostels via user.id fallback', async () => {
    mockAuthState.user = { id: 'owner-user-1', user_metadata: {} };
    mockAuthState.profile = { id: 'owner-prof-1', user_id: null, role: 'hostel_owner' };

    mockTableHandler = (table: string) => {
      if (table === 'hostels') {
        return createChain({
          data: [
            { id: 'h-1', name: 'blue sky' },
            { id: 'h-2', name: 'sonakshi residency' },
          ],
          error: null,
        });
      }
      return createChain({ data: [], error: null });
    };

    const { container } = render(<BulkRoomsPage />);

    await waitFor(() => {
      expect(screen.getByText('blue sky')).toBeInTheDocument();
    });

    const html = container.innerHTML;
    expect(html.indexOf('Bulk Create Rooms')).toBeLessThan(html.indexOf('Generate Rooms'));
  });

  it('P0.F: Landing hero headline and CTAs render immediately without opacity:0 initial stall on narrow screens', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 375 });
    mockAuthState.profile = null;
    mockAuthState.user = null;
    mockAuthState.loading = false;

    render(<PublicHomePage />);
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).toBeVisible();
    expect(screen.getAllByText('Browse Hostels')[0]).toBeVisible();
    expect(screen.getAllByText("I'm a Hostel Owner")[0]).toBeVisible();
  });

  it('P1.A: StudentBills displays owner UPI details inline inside Submit Payment Proof modal', async () => {
    const allocRow = {
      id: 'alloc-103',
      student_id: 'stu-1',
      hostel_id: 'hostel-1',
      room_id: 'room-103',
      active: true,
      rooms: { id: 'room-103', room_number: '103', rent: 5000 },
      hostels: { id: 'hostel-1', name: 'blue sky', owner_id: 'owner-user-1' },
    };

    mockTableHandler = (table: string) => {
      if (table === 'students') return createChain({ data: [{ id: 'stu-1', profile_id: 'profile-uuid-1' }], error: null });
      if (table === 'room_allocations') return createChain({ data: [allocRow], error: null });
      if (table === 'payment_methods') {
        return createChain({
          data: [{ id: 'pm-1', payment_type: 'upi', upi_id: 'bluesky@okicici', is_primary: true, is_active: true }],
          error: null,
        });
      }
      if (table === 'student_fees') {
        return createChain({
          data: [{ id: 'fee-1', allocation_id: 'alloc-103', student_id: 'stu-1', amount_due: 5000, due_date: '2026-11-15', month_year: '2026-11', status: 'pending' }],
          error: null,
        });
      }
      return createChain({ data: [], error: null });
    };

    renderWithQC(<StudentBillsPage />);

    const submitProofBtn = await screen.findByRole('button', { name: /Submit Payment Proof/i });
    fireEvent.click(submitProofBtn);

    await waitFor(() => {
      expect(screen.getAllByText('bluesky@okicici').length).toBeGreaterThanOrEqual(2);
    });
  });

  it('P1.B: StudentDashboard shows Monthly Rent ₹5,000 separately from ₹60,000 Total Outstanding, preserves ₹0 deposit, and differentiates fee statuses', async () => {
    const allocRow = {
      id: 'alloc-103',
      student_id: 'stu-1',
      hostel_id: 'hostel-1',
      room_id: 'room-103',
      active: true,
      start_date: '2026-10-15',
      rooms: { id: 'room-103', room_number: '103', rent: 5000, security_deposit: 0, capacity: 2, floor: 1 },
      hostels: { id: 'hostel-1', name: 'blue sky', city: 'kota', owner_id: 'owner-1' },
    };
    const fees12 = Array.from({ length: 12 }, (_, idx) => ({
      id: `f-${idx}`,
      allocation_id: 'alloc-103',
      student_id: 'stu-1',
      amount_due: 5000,
      due_date: idx === 0 ? '2025-10-15' : idx === 1 ? '2099-05-15' : `2099-06-${String(idx + 1).padStart(2, '0')}`,
      month_year: idx === 0 ? '2025-10' : '2099-05',
      status: 'pending',
    }));

    mockTableHandler = (table: string) => {
      if (table === 'students') return createChain({ data: [{ id: 'stu-1', profile_id: 'profile-uuid-1' }], error: null });
      if (table === 'room_allocations') return createChain({ data: [allocRow], error: null });
      if (table === 'student_fees') return createChain({ data: fees12, error: null });
      return createChain({ data: [], error: null });
    };

    renderWithQC(<StudentDashboardPage />);

    await waitFor(() => {
      expect(screen.getByText(/Total Outstanding: ₹60,000/)).toBeInTheDocument();
    });
    expect(screen.getAllByText('₹5,000').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('₹0')).toBeInTheDocument();
    expect(screen.getByText('No Deposit')).toBeInTheDocument();
    expect(screen.getByText('Overdue')).toBeInTheDocument();
    expect(screen.getAllByText('Upcoming').length).toBeGreaterThanOrEqual(1);

    const futureMeta = getFeeDisplayMeta({ status: 'pending', due_date: '2099-06-15' }, new Date('2026-11-25'));
    expect(futureMeta.label).toBe('Upcoming');
    const overdueMeta = getFeeDisplayMeta({ status: 'pending', due_date: '2026-11-15' }, new Date('2026-11-25'));
    expect(overdueMeta.label).toBe('Overdue');
  });

  it('P0.B: OwnerRequests approved fee cards use non-overlapping stacked layout (no sm:flex-row collision on fee cards)', async () => {
    mockAuthState.user = { id: 'owner-user-1', user_metadata: {} };
    mockAuthState.profile = { id: 'owner-prof-1', user_id: 'owner-user-1', role: 'hostel_owner' };

    mockTableHandler = (table: string) => {
      if (table === 'room_allocations') {
        return createChain({
          data: [
            {
              id: 'alloc-1',
              room_id: 'r1',
              student_id: 's1',
              hostel_id: 'h1',
              start_date: '2026-10-15',
              active: true,
              created_at: '2026-10-15',
              booking_type: 'shared_bed',
              student_name: 'Shubham Singh',
              student_email: 'shubham@example.com',
              student_phone: '9999999999',
              rooms: { id: 'r1', room_number: '101', capacity: 2, occupancy: 1, occupied_count: 1, rent: 5000, room_allocations: [] },
              hostels: { id: 'h1', name: 'blue sky', owner_id: 'owner-user-1' },
            },
          ],
          error: null,
        });
      }
      if (table === 'student_fees') {
        return createChain({
          data: [
            { id: 'fee-dec', amount_due: 5000, due_date: '2026-12-15', status: 'pending', allocation_id: 'alloc-1' },
          ],
          error: null,
        });
      }
      return createChain({ data: [], error: null });
    };

    renderWithQC(<OwnerRequestsPage />);
    const approvedTab = await screen.findByText('Approved Allocations');
    fireEvent.click(approvedTab);

    const decPeriod = await screen.findByText('Dec 2026');
    const amountEl = screen.getByText('₹5,000');
    // Verify stacked layout wrapper rather than horizontal sm:flex-row squeezing period and price together
    const feeCard = amountEl.closest('div[class*="border rounded-xl"]');
    expect(feeCard).toBeTruthy();
    expect(feeCard?.className).not.toContain('sm:flex-row');
    expect(decPeriod).toBeInTheDocument();
  });

  it('P1.E: OwnerRooms keeps Room 101 title unwrapped and sorts rooms numerically by hostel and room number', async () => {
    mockAuthState.user = { id: 'owner-user-1', user_metadata: {} };
    mockAuthState.profile = { id: 'owner-prof-1', user_id: 'owner-user-1', role: 'hostel_owner' };

    mockTableHandler = (table: string) => {
      if (table === 'hostels') {
        return createChain({ data: [{ id: 'h1', name: 'blue sky' }], error: null });
      }
      if (table === 'rooms') {
        return createChain({
          data: [
            { id: 'r4', hostel_id: 'h1', room_number: '104', room_type: 'double', status: 'available', rent: 5000, capacity: 2, hostels: { name: 'blue sky' }, room_allocations: [] },
            { id: 'r1', hostel_id: 'h1', room_number: '101', room_type: 'double', status: 'occupied', rent: 5000, capacity: 2, hostels: { name: 'blue sky' }, room_allocations: [{ id: 'a1', active: true }, { id: 'a2', active: true }] },
            { id: 'r2', hostel_id: 'h1', room_number: '102', room_type: 'single', status: 'available', rent: 6000, capacity: 1, hostels: { name: 'blue sky' }, room_allocations: [] },
          ],
          error: null,
        });
      }
      return createChain({ data: [], error: null });
    };

    const { container } = render(<OwnerRoomsPage />);
    const room101 = await screen.findByText('Room 101');
    expect(room101.className).toContain('whitespace-nowrap');

    const html = container.innerHTML;
    expect(html.indexOf('Room 101')).toBeLessThan(html.indexOf('Room 102'));
    expect(html.indexOf('Room 102')).toBeLessThan(html.indexOf('Room 104'));
  });

  it('P1.C: OwnerBilling places overdue active bills ahead of future cancelled test records', async () => {
    mockAuthState.user = { id: 'owner-user-1', user_metadata: {} };
    mockAuthState.profile = { id: 'owner-prof-1', user_id: 'owner-user-1', role: 'hostel_owner' };

    mockTableHandler = (table: string) => {
      if (table === 'hostels') return createChain({ data: [{ id: 'h1', name: 'blue sky' }], error: null });
      if (table === 'student_fees') {
        return createChain({
          data: [
            { id: 'cancelled-future', month_year: '2027-10', amount_due: 5000, due_date: '2027-10-15', status: 'cancelled', hostel_id: 'h1', student_id: 's1', allocation_id: 'a1' },
            { id: 'overdue-now', month_year: '2025-11', amount_due: 5000, due_date: '2025-11-15', status: 'overdue', hostel_id: 'h1', student_id: 's1', allocation_id: 'a2' },
          ],
          error: null,
        });
      }
      if (table === 'room_allocations') {
        return createChain({
          data: [
            { id: 'a1', student_name: 'Cancelled User', room: { room_number: '101' } },
            { id: 'a2', student_name: 'Overdue User', room: { room_number: '102' } },
          ],
          error: null,
        });
      }
      return createChain({ data: [], error: null });
    };

    const { container } = render(<OwnerBillingPage />);
    await waitFor(() => {
      expect(screen.getByText('Overdue User')).toBeInTheDocument();
    });
    const html = container.innerHTML;
    expect(html.indexOf('Overdue User')).toBeLessThan(html.indexOf('Cancelled User'));
  });

  it('P1.D: OwnerComplaints distinguishes Closed from Resolved and resolves verified student names', async () => {
    mockAuthState.profile = { id: 'owner-prof-1', user_id: 'owner-user-1', role: 'hostel_owner' };

    mockTableHandler = (table: string) => {
      if (table === 'complaints') {
        return createChain({
          data: [
            {
              id: 'comp-1',
              hostel_id: 'h1',
              student_id: 'stu-user-1',
              category: 'electrical',
              title: 'fan issue',
              description: 'noisy ceiling fan',
              priority: 2,
              status: 'closed',
              created_at: new Date().toISOString(),
              hostels: { id: 'h1', name: 'blue sky' },
            },
          ],
          error: null,
        });
      }
      if (table === 'room_allocations') {
        return createChain({
          data: [
            {
              id: 'alloc-1',
              hostel_id: 'h1',
              student_id: 'stu-user-1',
              student_name: 'Shubham Singh',
              student_email: 'shubham@example.com',
              active: true,
              students: null,
            },
          ],
          error: null,
        });
      }
      return createChain({ data: [], error: null });
    };

    render(<OwnerComplaintsPage />);

    await waitFor(() => {
      expect(screen.getByText('Shubham Singh')).toBeInTheDocument();
    });
    expect(screen.getByRole('tab', { name: /Closed \(1\)/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Resolved \(0\)/i })).toBeInTheDocument();
  });

  it('P1.E: StatusBadge distinguishes Available (emerald) vs Occupied (amber) and OwnerHostelCard keeps residents vs occupied beds accurate', () => {
    const { container: badgeDom } = render(
      <div>
        <StatusBadge status="available" />
        <StatusBadge status="occupied" />
      </div>
    );
    const availableEl = screen.getByText('Available');
    const occupiedEl = screen.getByText('Occupied');
    expect(availableEl.className).toContain('emerald');
    expect(occupiedEl.className).toContain('amber');
    expect(badgeDom).toBeTruthy();

    render(
      <OwnerHostelCard
        hostel={{
          id: 'h1',
          name: 'blue sky',
          city: 'kota',
          totalRooms: 4,
          residentsCount: 5,
          occupiedBeds: 6,
          availableBeds: 2,
          totalBeds: 8,
          occupancy: 75,
        }}
      />
    );
    expect(screen.getByText('5')).toBeInTheDocument(); // Residents
    expect(screen.getByText('2 beds')).toBeInTheDocument(); // Available
    expect(screen.getByText(/6\/8 beds/)).toBeInTheDocument(); // Bed occupancy math
  });

  it('Final.A1: extractReceiptUrlFromNotes safely parses receipt URLs from notes and strips marker text', () => {
    expect(
      extractReceiptUrlFromNotes('Paid via GPay [Receipt: https://cdn.example.com/receipts/gpay-1.png?token=abc]')
    ).toBe('https://cdn.example.com/receipts/gpay-1.png?token=abc');
    expect(
      extractReceiptUrlFromNotes('[Receipt: /storage/v1/object/public/payments/r1.pdf?download=1]')
    ).toBe('/storage/v1/object/public/payments/r1.pdf?download=1');
    expect(extractReceiptUrlFromNotes('[Receipt: javascript:alert(1)]')).toBeNull();
    expect(extractReceiptUrlFromNotes('[Receipt: data:text/html,<script>]')).toBeNull();
    expect(extractReceiptUrlFromNotes('Cash handed to warden')).toBeNull();

    expect(
      stripReceiptMarkerFromNotes('Paid via GPay [Receipt: https://cdn.example.com/r1.png]')
    ).toBe('Paid via GPay');
    expect(
      stripReceiptMarkerFromNotes('[Receipt: https://cdn.example.com/r1.png]')
    ).toBeNull();

    expect(isPdfReceiptUrl('/storage/v1/object/public/payments/r1.pdf?token=123')).toBe(true);
    expect(isPdfReceiptUrl('https://cdn.example.com/receipts/r1.png')).toBe(false);
  });

  it('Final.A2: OwnerPayments queries only valid production columns (no proof_url/auto_verified/paid_at) and extracts receipts from notes', async () => {
    mockAuthState.user = { id: 'owner-user-1', email: 'owner@example.com', user_metadata: {} };
    mockAuthState.profile = { id: 'owner-prof-1', user_id: 'owner-user-1', role: 'hostel_owner' };

    const paymentSelectClauses: string[] = [];

    mockTableHandler = (table: string) => {
      if (table === 'hostels') {
        return createChain({ data: [{ id: 'h1', name: 'Blue Sky' }], error: null });
      }
      if (table === 'student_fees') {
        return createChain({
          data: [
            {
              id: 'fee-verify',
              amount: 5000,
              amount_due: 5000,
              due_date: '2026-11-15',
              status: 'pending_verification',
              student_id: 'stu-1',
              hostel_id: 'h1',
              month_year: '2026-11',
              allocation_id: 'alloc-1',
            },
            {
              id: 'fee-gateway',
              amount: 5000,
              amount_due: 5000,
              due_date: '2026-10-15',
              status: 'paid',
              student_id: 'stu-1',
              hostel_id: 'h1',
              month_year: '2026-10',
              allocation_id: 'alloc-1',
            },
          ],
          error: null,
        });
      }
      if (table === 'room_allocations') {
        return createChain({
          data: [
            {
              id: 'alloc-1',
              student_id: 'stu-1',
              student_name: 'Shubham Singh',
              student_email: 'student@example.com',
              rooms: { room_number: '103' },
            },
          ],
          error: null,
        });
      }
      if (table === 'payments') {
        return createChain((filters: ChainFilters) => {
          const selectStr = String(filters.__select || '');
          paymentSelectClauses.push(selectStr);
          if (/\b(proof_url|auto_verified|paid_at)\b/.test(selectStr)) {
            return { data: null, error: { message: 'column does not exist' } };
          }
          return {
            data: [
              {
                id: 'pay-manual-1',
                fee_id: 'fee-verify',
                student_fees_id: 'fee-verify',
                amount_paid: 5000,
                payment_method: 'upi',
                payment_mode: 'manual',
                gateway_payment_id: null,
                reference_number: 'UTR1234567890',
                payment_status: 'pending_verification',
                status: 'pending_verification',
                paid_date: null,
                notes: 'Paid via PhonePe [Receipt: https://example.com/receipts/proof123.png]',
                gateway_order_id: null,
              },
              {
                id: 'pay-gw-1',
                fee_id: 'fee-gateway',
                student_fees_id: 'fee-gateway',
                amount_paid: 5000,
                payment_method: 'knitpay',
                payment_mode: 'gateway',
                gateway_payment_id: 'pay_kp_99',
                reference_number: 'order_kp_99',
                payment_status: 'completed',
                status: 'completed',
                paid_date: '2026-10-15T10:00:00Z',
                notes: 'Online payment captured',
                gateway_order_id: 'order_kp_99',
              },
            ],
            error: null,
          };
        });
      }
      return createChain({ data: [], error: null });
    };

    renderWithQC(<OwnerPaymentsDashboard />);

    const verifyBtn = await screen.findByRole('button', { name: /Verify & Mark Paid/i });
    expect(paymentSelectClauses.length).toBeGreaterThan(0);
    for (const clause of paymentSelectClauses) {
      expect(clause).not.toMatch(/\b(proof_url|auto_verified|paid_at)\b/);
    }
    expect(screen.getByText('Online - Verified')).toBeInTheDocument();
    expect(screen.getByText('Gateway Verified')).toBeInTheDocument();

    fireEvent.click(verifyBtn);
    const receiptImg = await screen.findByAltText('Receipt proof');
    expect(receiptImg).toHaveAttribute('src', 'https://example.com/receipts/proof123.png');
    expect(screen.getByText(/Paid via PhonePe/)).toBeInTheDocument();
    expect(screen.queryByText(/\[Receipt:/)).not.toBeInTheDocument();
  });

  it('Final.B: StudentShell hides STUDENT badge below sm and keeps header controls non-overflowing at 375px', async () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 375 });
    mockTableHandler = () => createChain({ data: [], error: null });

    renderWithQC(
      <StudentShell>
        <div>Student Content</div>
      </StudentShell>
    );

    const header = document.querySelector('header');
    expect(header).toBeTruthy();

    const menuBtn = screen.getByRole('button', { name: /Toggle navigation menu/i });
    const accountBtn = screen.getByRole('button', { name: /Student account menu/i });
    expect(menuBtn.className).toContain('shrink-0');
    expect(accountBtn.className).toContain('shrink-0');
    expect(accountBtn.className).toContain('px-1.5');
    expect(accountBtn.parentElement?.className).toContain('shrink-0');

    // Header badge must carry hidden sm:inline-flex while drawer/sidebar retains desktop badge
    const studentBadges = screen.getAllByText('STUDENT');
    const headerStudentBadge = studentBadges.find((el) => header?.contains(el));
    expect(headerStudentBadge).toBeTruthy();
    expect(headerStudentBadge?.className).toContain('hidden sm:inline-flex');
  });

  it('Final.D: Landing hero scroll indicator guards short landscape viewports like 649x549 without hiding headline or CTAs', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 649 });
    Object.defineProperty(window, 'innerHeight', { writable: true, configurable: true, value: 549 });
    mockAuthState.profile = null;
    mockAuthState.user = null;
    mockAuthState.loading = false;

    render(<PublicHomePage />);
    expect(screen.getByRole('heading', { level: 1 })).toBeVisible();
    expect(screen.getAllByText('Browse Hostels')[0]).toBeVisible();
    expect(screen.getAllByText("I'm a Hostel Owner")[0]).toBeVisible();

    const scrollIndicator = screen.getByTestId('hero-scroll-indicator');
    expect(scrollIndicator.className).toContain('hidden');
    expect(scrollIndicator.className).toContain('min-height:700px');
    expect(scrollIndicator.className).not.toMatch(/\bsm:block\b/);
  });

  it('Phase 1.5C: OwnerPayments single reminder calls send_fee_payment_reminder RPC safely, locks during submission, and handles already_sent_today and errors', async () => {
    mockAuthState.user = { id: 'owner-user-1', email: 'owner@example.com', user_metadata: {} };
    mockAuthState.profile = { id: 'owner-prof-1', user_id: 'owner-user-1', role: 'hostel_owner' };

    const notificationsTableCalls: string[] = [];
    mockTableHandler = (table: string) => {
      if (table === 'notifications') {
        notificationsTableCalls.push('notifications');
      }
      if (table === 'hostels') {
        return createChain({ data: [{ id: 'h1', name: 'Blue Sky' }], error: null });
      }
      if (table === 'student_fees') {
        return createChain({
          data: [
            {
              id: 'fee-rem-1',
              amount: 5000,
              amount_due: 5000,
              due_date: '2026-12-10',
              status: 'pending',
              student_id: 'stu-1',
              hostel_id: 'h1',
              month_year: '2026-12',
              allocation_id: 'alloc-1',
            },
          ],
          error: null,
        });
      }
      if (table === 'room_allocations') {
        return createChain({
          data: [
            {
              id: 'alloc-1',
              student_id: 'stu-1',
              student_name: 'Rohan Sharma',
              student_email: 'rohan@example.com',
              rooms: { room_number: '101' },
            },
          ],
          error: null,
        });
      }
      return createChain({ data: [], error: null });
    };

    let resolveDeferred!: (val: { data: unknown; error: { message: string } | null }) => void;
    mockRpcHandler = () =>
      new Promise((resolve) => {
        resolveDeferred = resolve;
      });

    renderWithQC(<OwnerPaymentsDashboard />);

    const reminderBtn = await screen.findByTitle('Send Notification Reminder');
    expect(reminderBtn).not.toBeDisabled();

    // First click triggers RPC and disables button during pending request
    fireEvent.click(reminderBtn);
    await waitFor(() => {
      expect(supabase.rpc).toHaveBeenCalledTimes(1);
    });
    expect(supabase.rpc).toHaveBeenCalledWith('send_fee_payment_reminder', {
      p_student_fees_id: 'fee-rem-1',
    });
    expect(reminderBtn).toBeDisabled();
    expect(toast.success).not.toHaveBeenCalled();

    // Rapid duplicate click while in-flight is suppressed
    fireEvent.click(reminderBtn);
    expect(supabase.rpc).toHaveBeenCalledTimes(1);
    expect(notificationsTableCalls).toHaveLength(0);

    // Resolve fresh reminder confirmation
    resolveDeferred({
      data: {
        success: true,
        already_sent_today: false,
        notification_id: 'notif-1',
        fee_id: 'fee-rem-1',
        remaining_due: 5000,
      },
      error: null,
    });

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('Payment reminder sent to student!');
      expect(reminderBtn).not.toBeDisabled();
    });
    expect(toast.error).not.toHaveBeenCalled();

    // Idempotent already_sent_today response
    mockRpcHandler = async () => ({
      data: {
        success: true,
        already_sent_today: true,
        fee_id: 'fee-rem-1',
        remaining_due: 5000,
      },
      error: null,
    });
    fireEvent.click(reminderBtn);
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith(
        'Payment reminder was already sent today for this fee.'
      );
      expect(reminderBtn).not.toBeDisabled();
    });

    // Unauthorized owner RPC failure restores button and never reports success
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
    mockRpcHandler = async () => ({
      data: null,
      error: { message: 'Forbidden: You are not authorized to send payment reminders for this hostel' },
    });
    fireEvent.click(reminderBtn);
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        'Forbidden: You are not authorized to send payment reminders for this hostel'
      );
      expect(reminderBtn).not.toBeDisabled();
    });
    expect(toast.success).not.toHaveBeenCalled();

    // Already-paid / invalid RPC failure also shows error and restores button
    vi.mocked(toast.error).mockClear();
    mockRpcHandler = async () => ({
      data: null,
      error: { message: 'Cannot send payment reminder for an already paid fee' },
    });
    fireEvent.click(reminderBtn);
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        'Cannot send payment reminder for an already paid fee'
      );
      expect(reminderBtn).not.toBeDisabled();
    });
    expect(toast.success).not.toHaveBeenCalled();
    expect(notificationsTableCalls).toHaveLength(0);
  });

  it('Phase 1.5C: OwnerPayments bulk reminders skip paid/pending_verification rows, invoke send_fee_payment_reminder cleanly, and guard errors', async () => {
    mockAuthState.user = { id: 'owner-user-1', email: 'owner@example.com', user_metadata: {} };
    mockAuthState.profile = { id: 'owner-prof-1', user_id: 'owner-user-1', role: 'hostel_owner' };

    mockTableHandler = (table: string) => {
      if (table === 'hostels') {
        return createChain({ data: [{ id: 'h1', name: 'Blue Sky' }], error: null });
      }
      if (table === 'student_fees') {
        return createChain({
          data: [
            {
              id: 'fee-unpaid-bulk',
              amount: 5000,
              amount_due: 5000,
              due_date: '2026-12-10',
              status: 'overdue',
              student_id: 'stu-1',
              hostel_id: 'h1',
              month_year: '2026-12',
              allocation_id: 'alloc-1',
            },
            {
              id: 'fee-paid-bulk',
              amount: 5000,
              amount_due: 5000,
              due_date: '2026-11-10',
              status: 'paid',
              student_id: 'stu-2',
              hostel_id: 'h1',
              month_year: '2026-11',
              allocation_id: 'alloc-2',
            },
          ],
          error: null,
        });
      }
      if (table === 'room_allocations') {
        return createChain({
          data: [
            { id: 'alloc-1', student_id: 'stu-1', student_name: 'Amit', rooms: { room_number: '101' } },
            { id: 'alloc-2', student_id: 'stu-2', student_name: 'Neha', rooms: { room_number: '102' } },
          ],
          error: null,
        });
      }
      return createChain({ data: [], error: null });
    };

    mockRpcHandler = async () => ({
      data: { success: true, already_sent_today: false, fee_id: 'fee-unpaid-bulk', remaining_due: 5000 },
      error: null,
    });

    renderWithQC(<OwnerPaymentsDashboard />);

    await screen.findByText('Amit');
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[0]); // Select All

    const bulkBtn = await screen.findByRole('button', { name: /Send Reminders/i });
    fireEvent.click(bulkBtn);

    await waitFor(() => {
      expect(supabase.rpc).toHaveBeenCalledTimes(1);
      expect(supabase.rpc).toHaveBeenCalledWith('send_fee_payment_reminder', {
        p_student_fees_id: 'fee-unpaid-bulk',
      });
      expect(toast.success).toHaveBeenCalledWith('Sent 1 payment reminder!');
    });
  });

  it('Phase 1.5C: MarkPaidModal passes trimmed p_reference_number or null, preserves p_notes without [Ref:] duplication, checks remaining balance, and handles failures', async () => {
    mockAuthState.user = { id: 'owner-user-1', email: 'owner@example.com', user_metadata: {} };
    mockAuthState.profile = { id: 'owner-prof-1', user_id: 'owner-user-1', role: 'hostel_owner' };

    mockTableHandler = (table: string) => {
      if (table === 'hostels') {
        return createChain({ data: [{ id: 'h1', name: 'Blue Sky' }], error: null });
      }
      if (table === 'student_fees') {
        return createChain({
          data: [
            {
              id: 'fee-mark-partial',
              amount: 5000,
              amount_due: 5000,
              due_date: '2026-12-10',
              status: 'partially_paid',
              student_id: 'stu-1',
              hostel_id: 'h1',
              month_year: '2026-12',
              allocation_id: 'alloc-1',
            },
            {
              id: 'fee-mark-cash-ref',
              amount: 4000,
              amount_due: 4000,
              due_date: '2026-12-12',
              status: 'pending',
              student_id: 'stu-2',
              hostel_id: 'h1',
              month_year: '2026-12',
              allocation_id: 'alloc-2',
            },
          ],
          error: null,
        });
      }
      if (table === 'payments') {
        return createChain({
          data: [
            {
              id: 'pay-prev-1',
              fee_id: 'fee-mark-partial',
              student_fees_id: 'fee-mark-partial',
              amount_paid: 2000,
              payment_method: 'upi',
              payment_mode: 'manual',
              payment_status: 'partial',
              status: 'verified',
              reference_number: 'UTR-PART-1',
              gateway_order_id: null,
            },
            {
              id: 'pay-cash-existing',
              fee_id: 'fee-mark-cash-ref',
              student_fees_id: 'fee-mark-cash-ref',
              amount_paid: 4000,
              payment_method: 'cash',
              payment_mode: 'manual',
              payment_status: 'pending',
              status: 'pending',
              reference_number: 'CASH-EXISTING-99',
              gateway_order_id: null,
            },
          ],
          error: null,
        });
      }
      if (table === 'room_allocations') {
        return createChain({
          data: [
            { id: 'alloc-1', student_id: 'stu-1', student_name: 'Karan', rooms: { room_number: '101' } },
            { id: 'alloc-2', student_id: 'stu-2', student_name: 'Meera', rooms: { room_number: '102' } },
          ],
          error: null,
        });
      }
      return createChain({ data: [], error: null });
    };

    // 1. Fail RPC first to verify error handling does not falsely display success
    mockRpcHandler = async () => ({
      data: null,
      error: { message: 'Database write blocked' },
    });

    renderWithQC(<OwnerPaymentsDashboard />);

    const markPaidButtons = await screen.findAllByRole('button', { name: /^Mark Paid$/i });
    fireEvent.click(markPaidButtons[0]); // fee-mark-partial (remaining 3000)

    const refInput = await screen.findByLabelText(/Transaction ID \/ Reference/i);
    const notesInput = screen.getByLabelText(/Verification Notes/i);
    fireEvent.change(refInput, { target: { value: '  UTR-FINAL-900  ' } });
    fireEvent.change(notesInput, { target: { value: '  Settled at front desk  ' } });

    const submitBtn = screen.getByRole('button', { name: /Confirm & Mark Paid/i });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Database write blocked');
    });
    expect(toast.success).not.toHaveBeenCalled();

    // 2. Retry succeeding RPC: trimmed reference, preserved notes without [Ref:], remaining balance (3000)
    mockRpcHandler = async () => ({ data: null, error: null });
    fireEvent.click(screen.getByRole('button', { name: /Confirm & Mark Paid/i }));

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('Fee successfully marked as Paid!');
    });

    const successCall = vi.mocked(supabase.rpc).mock.calls[1];
    expect(successCall[0]).toBe('mark_fee_paid_manual');
    const rpcArgs = successCall[1] as Record<string, unknown>;
    expect(rpcArgs.p_student_fees_id).toBe('fee-mark-partial');
    expect(rpcArgs.p_amount).toBe(3000);
    expect(rpcArgs.p_notes).toBe('Settled at front desk');
    expect(String(rpcArgs.p_notes)).not.toContain('[Ref:');
    expect(rpcArgs.p_reference_number).toBe('UTR-FINAL-900');

    // 3. Second fee with empty/whitespace input sends p_reference_number: null and preserves notes default
    vi.mocked(supabase.rpc).mockClear();
    const markPaidButtonsAfter = await screen.findAllByRole('button', { name: /^Mark Paid$/i });
    fireEvent.click(markPaidButtonsAfter[1]); // fee-mark-cash-ref

    const refInput2 = await screen.findByLabelText(/Transaction ID \/ Reference/i);
    expect((refInput2 as HTMLInputElement).value).toBe('');
    fireEvent.change(refInput2, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: /Confirm & Mark Paid/i }));

    await waitFor(() => {
      expect(supabase.rpc).toHaveBeenCalledWith(
        'mark_fee_paid_manual',
        expect.objectContaining({
          p_student_fees_id: 'fee-mark-cash-ref',
          p_amount: 4000,
          p_notes: 'Payment approved by owner',
          p_reference_number: null,
        })
      );
    });
  });

  it('Final Closure: MarkFeePaidModal includes partially_paid fees via initialFeeId, prefills remaining balance, and blocks overpayment', async () => {
    const onClose = vi.fn();
    const onSuccess = vi.fn();

    render(
      <MarkFeePaidModal
        alloc={{
          id: 'alloc-1',
          student_fees: [
            {
              id: 'fee-pending-jan',
              month_year: '2026-01',
              amount_due: 5000,
              amount: 5000,
              due_date: '2026-01-15',
              status: 'pending',
            },
            {
              id: 'fee-partial-feb',
              month_year: '2026-02',
              amount_due: 5000,
              amount: 5000,
              due_date: '2026-02-15',
              status: 'partially_paid',
            },
          ],
          payments: [
            {
              id: 'pay-feb-part',
              student_fees_id: 'fee-partial-feb',
              fee_id: 'fee-partial-feb',
              amount: 2000,
              amount_paid: 2000,
              status: 'verified',
              payment_status: 'partial',
              payment_mode: 'manual',
              gateway_order_id: null,
            },
          ],
        }}
        initialFeeId="fee-partial-feb"
        ownerUserId="owner-prof-1"
        onClose={onClose}
        onSuccess={onSuccess}
      />
    );

    const amountInput = screen.getByRole('spinbutton') as HTMLInputElement;
    expect(amountInput.value).toBe('3000');

    // Attempt overpayment above remaining ₹3,000 -> blocked locally without RPC
    fireEvent.change(amountInput, { target: { value: '5000' } });
    fireEvent.click(screen.getByRole('button', { name: /Mark Fee Paid/i }));
    expect(toast.error).toHaveBeenCalledWith(
      'Payment amount cannot exceed remaining balance due of ₹3000'
    );
    expect(supabase.rpc).not.toHaveBeenCalled();

    // Exact remaining balance ₹3,000 succeeds cleanly
    fireEvent.change(amountInput, { target: { value: '3000' } });
    fireEvent.click(screen.getByRole('button', { name: /Mark Fee Paid/i }));

    await waitFor(() => {
      expect(supabase.rpc).toHaveBeenCalledWith('mark_fee_paid_manual', {
        p_student_fees_id: 'fee-partial-feb',
        p_amount: 3000,
        p_payment_method: 'upi',
        p_date: expect.any(String),
        p_notes: 'Manual verification by owner',
        p_verified_by: 'owner-prof-1',
        p_reference_number: null,
      });
    });
    expect(onSuccess).toHaveBeenCalled();
  });

  it('Final Closure: OwnerPayments treats legacy pre-2026-12-01 manual mock_order_* rows as manual (not active Online Gateway)', async () => {
    mockAuthState.user = { id: 'owner-user-1', email: 'owner@example.com', user_metadata: {} };
    mockAuthState.profile = { id: 'owner-prof-1', user_id: 'owner-user-1', role: 'hostel_owner' };

    mockTableHandler = (table: string) => {
      if (table === 'hostels') {
        return createChain({ data: [{ id: 'h1', name: 'Blue Sky' }], error: null });
      }
      if (table === 'student_fees') {
        return createChain({
          data: [
            {
              id: 'fee-legacy-mock',
              amount: 5000,
              amount_due: 5000,
              due_date: '2026-08-15',
              status: 'pending',
              student_id: 'stu-1',
              hostel_id: 'h1',
              month_year: '2026-08',
              allocation_id: 'alloc-1',
            },
          ],
          error: null,
        });
      }
      if (table === 'payments') {
        return createChain({
          data: [
            {
              id: 'pay-legacy-1',
              fee_id: 'fee-legacy-mock',
              student_fees_id: 'fee-legacy-mock',
              amount_paid: 5000,
              payment_method: 'manual',
              payment_mode: 'manual',
              payment_status: 'pending',
              status: 'pending',
              gateway_order_id: 'mock_order_u93szjqys',
              created_at: '2026-08-16T15:49:42.927146+00:00',
            },
          ],
          error: null,
        });
      }
      if (table === 'room_allocations') {
        return createChain({
          data: [{ id: 'alloc-1', student_id: 'stu-1', student_name: 'Legacy Resident', rooms: { room_number: '101' } }],
          error: null,
        });
      }
      return createChain({ data: [], error: null });
    };

    renderWithQC(<OwnerPaymentsDashboard />);
    expect(await screen.findByText('Legacy Resident')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Mark Paid$/i })).toBeInTheDocument();
    expect(screen.queryByText('Online - Order Pending')).not.toBeInTheDocument();

    // Switching to Online Gateway filter must exclude legacy manual mock_order_* row
    fireEvent.click(screen.getByRole('button', { name: /Online Gateway/i }));
    expect(screen.queryByText('Legacy Resident')).not.toBeInTheDocument();

    // Switching to Manual Submissions filter includes it cleanly
    fireEvent.click(screen.getByRole('button', { name: /Manual Submissions/i }));
    expect(screen.getByText('Legacy Resident')).toBeInTheDocument();
  });
});
