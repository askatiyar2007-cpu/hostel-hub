import { NextRequest, NextResponse } from 'next/server';
import { createClient, supabaseServer } from '@/lib/supabase/server';
import { z } from 'zod';

// Query parameter validation schema (Design Section 6.4.1)
const StudentChargesQuerySchema = z.object({
  student_id: z.string().uuid('Invalid student ID format'),
  billing_month: z.string().regex(/^\d{4}-\d{2}$/, 'Billing month must be in YYYY-MM format'),
  allocation_id: z.string().uuid('Invalid allocation ID format').optional().nullable()
});

interface StudentChargeDetail {
  segment_id: string;
  allocation_id: string;
  billing_month: string;
  room_number: string;
  start_date: string;
  end_date: string;
  previous_reading: number | null;
  current_reading: number | null;
  room_consumption_units: number;
  student_consumption_units: number;
  consumption_units: number;
  rate_per_unit: number;
  occupant_count: number;
  charge_amount_paise: number;
  charge_amount_rupees: number;
}

export interface StudentAllocationSummary {
  allocation_id: string;
  room_id: string;
  room_number: string;
  hostel_id: string;
  start_date: string;
  end_date: string | null;
  active: boolean;
  status: string;
}

export interface ActiveCycleDetail {
  status: string;
  room_number: string;
  meter_number?: string | null;
  start_date?: string;
  start_reading_value?: number | null;
  rate_per_unit?: number | null;
  occupant_count?: number;
  occupants?: { student_id: string; allocation_id?: string; student_name: string }[];
  message?: string;
}

interface StudentChargesResponse {
  student_id: string;
  allocation_id?: string | null;
  allocation_active?: boolean | null;
  allocation_start?: string | null;
  allocation_end?: string | null;
  allocations?: StudentAllocationSummary[];
  multiple_allocations_in_month?: boolean;
  attribution_warning?: string | null;
  student_name: string;
  billing_month: string;
  charges: StudentChargeDetail[];
  total_room_consumption_units: number;
  total_student_consumption_units: number;
  total_paise: number;
  total_rupees: number;
  fee_id?: string | null;
  fee_status?: string | null;
  fee_due_date?: string | null;
  cycle_status?: string;
  active_cycle?: ActiveCycleDetail | null;
}

interface RawHostelOwnerRow {
  owner_id?: string | null;
}

interface RawOwnerCheckRow {
  id?: string;
  hostel_id?: string | null;
  hostels?: RawHostelOwnerRow | RawHostelOwnerRow[] | null;
}

interface RawStudentProfileRow {
  profiles?: { full_name?: string | null } | { full_name?: string | null }[] | null;
}

interface RawRoomSummaryRow {
  id?: string;
  room_number?: string | null;
  hostel_id?: string | null;
}

interface RawStudentAllocationRow {
  id: string;
  room_id: string;
  hostel_id: string;
  start_date: string;
  end_date: string | null;
  active: boolean | null;
  status?: string | null;
  created_at?: string | null;
  rooms?: RawRoomSummaryRow | RawRoomSummaryRow[] | null;
}

interface OptionalAllocationOrderQuery {
  order?: (col: string, opts: { ascending: boolean }) => Promise<{ data: RawStudentAllocationRow[] | null }>;
}

interface RawSegmentOccupantRef {
  student_id: string;
  allocation_id?: string | null;
  student_name?: string | null;
}

interface RawChargeSegmentRow {
  id: string;
  start_date: string;
  end_date: string | null;
  consumption_units: string | number;
  rate_per_unit: string | number;
  occupant_count: number;
  room_id: string;
  hostel_id?: string;
  billing_month?: string | null;
  start_reading_id?: string | null;
  end_reading_id?: string | null;
  rooms: { room_number: string } | { room_number: string }[] | null;
  segment_occupants?: RawSegmentOccupantRef[] | null;
}

interface RawStudentChargeRow {
  segment_id: string;
  charge_amount_paise: number;
  billing_month?: string | null;
  billing_segments: RawChargeSegmentRow | RawChargeSegmentRow[] | null;
}

interface RawStudentFeeRecord {
  id: string;
  status: string | null;
  amount_due?: number | null;
  amount?: number | null;
  due_date?: string | null;
  allocation_id?: string | null;
  month_year?: string | null;
}

interface RawFeePaymentRow {
  id: string;
  amount?: number | string | null;
  status: string | null;
}

interface RawOpenSegmentRow {
  id: string;
  start_date: string;
  rate_per_unit?: string | number | null;
  occupant_count?: number | null;
  start_reading_id?: string | null;
  billing_month?: string | null;
  start_reading?: { reading_value?: string | number | null } | { reading_value?: string | number | null }[] | null;
  segment_occupants?: RawSegmentOccupantRef[] | null;
}

interface RawActiveRoomAllocRow {
  id: string;
  student_id: string;
  student_name?: string | null;
  start_date?: string | null;
}

function extractOwnerId(hostels: RawHostelOwnerRow | RawHostelOwnerRow[] | null | undefined): string | null {
  const h = Array.isArray(hostels) ? hostels[0] : hostels;
  return h?.owner_id ?? null;
}

function extractStudentFullName(profileRow: RawStudentProfileRow | null | undefined): string {
  const p = Array.isArray(profileRow?.profiles) ? profileRow?.profiles[0] : profileRow?.profiles;
  return p?.full_name || 'Unknown';
}

function filterActiveCycleOccupantsForCaller(
  occupants: { student_id: string; allocation_id?: string; student_name: string }[],
  isOwnerCaller: boolean,
  targetAllocationId: string | null | undefined,
  studentId: string
) {
  if (isOwnerCaller) return occupants;
  return occupants.filter((o) =>
    targetAllocationId ? o.allocation_id === targetAllocationId : o.student_id === studentId
  );
}

/**
 * GET /api/billing/student-charges?student_id={studentId}&billing_month={YYYY-MM}
 * 
 * Retrieves electricity charges for a student, broken down by billing segments.
 * 
 * Requirements:
 * - REQ-17.1: Display the Student's current month electricity charges
 * - REQ-17.3: Display: Consumption, Electricity_Rate, total_cost, and Segment_Charge per segment
 * 
 * Design: Section 6.4.1
 * 
 * @param req - Request with query params student_id (required) and billing_month (optional, defaults to current month)
 * @returns Student charges breakdown with segment details and monthly total
 */
export async function GET(req: NextRequest) {
  try {
    // 1. Authenticate the user (supports cookies and mobile Bearer JWT)
    const supabase = createClient(req);
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      console.log('[Student Charges API] Authentication failed:', authError?.message);
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // 2. Verify user role (student or owner) using service role to bypass RLS
    const { data: profile, error: profileError } = await supabaseServer
      .from('profiles')
      .select('id, role, user_id')
      .eq('user_id', user.id)
      .maybeSingle();

    if (profileError) {
      console.log('[Student Charges API] Profile lookup failed:', profileError.message);
      return NextResponse.json(
        { error: 'Failed to verify user profile' },
        { status: 403 }
      );
    }

    if (!profile) {
      console.log('[Student Charges API] No profile found for user');
      return NextResponse.json(
        { error: 'User profile not found' },
        { status: 403 }
      );
    }

    if (profile.role !== 'student' && profile.role !== 'owner' && profile.role !== 'hostel_owner') {
      console.log('[Student Charges API] Authorization failed - invalid role:', profile.role);
      return NextResponse.json(
        { error: 'Forbidden: Only students and owners can view charges' },
        { status: 403 }
      );
    }

    // 3. Parse and validate query parameters
    const searchParams = req.nextUrl.searchParams;
    const studentId = searchParams.get('student_id');
    const billingMonth = searchParams.get('billing_month');
    const allocationId = searchParams.get('allocation_id');

    if (!studentId) {
      return NextResponse.json(
        { error: 'Missing required query parameter: student_id' },
        { status: 400 }
      );
    }

    // Default to current month if not provided (REQ-17.1)
    const currentMonth = new Date().toISOString().substring(0, 7); // YYYY-MM format
    const validated = StudentChargesQuerySchema.parse({
      student_id: studentId,
      billing_month: billingMonth || currentMonth,
      allocation_id: allocationId || undefined
    });

    // 4. Authorization check: Students can only view their own charges (REQ-19.3)
    if (profile.role === 'student') {
      // Resolve the authenticated user's students.id
      // students.profile_id references profiles.id, not auth.users.id
      const { data: studentRecord, error: studentError } = await supabaseServer
        .from('students')
        .select('id')
        .eq('profile_id', profile.id)
        .maybeSingle();

      if (studentError) {
        return NextResponse.json(
          { error: 'Failed to verify student record' },
          { status: 403 }
        );
      }

      if (!studentRecord) {
        return NextResponse.json(
          { error: 'Student record not found' },
          { status: 403 }
        );
      }

      // Authorize: students.id must match the requested student_id
      if (validated.student_id !== studentRecord.id) {
        return NextResponse.json(
          { error: 'Forbidden: You can only view your own charges' },
          { status: 403 }
        );
      }
    }

    // 5. If owner, verify they own the hostel via room_allocations AND student_electricity_charges (REQ-19.1)
    const isOwnerCaller = profile.role === 'owner' || profile.role === 'hostel_owner';
    const allocOwnerByAllocId = new Map<string, string>();
    const hostelOwnerByHostelId = new Map<string, string>();

    if (isOwnerCaller) {
      const { data: ownerAllocs, error: allocOwnerError } = await supabaseServer
        .from('room_allocations')
        .select('id, hostel_id, hostels!inner(owner_id)')
        .eq('student_id', validated.student_id);

      const { data: ownershipCheck, error: ownershipError } = await supabaseServer
        .from('student_electricity_charges')
        .select('hostel_id, hostels!inner(owner_id)')
        .eq('student_id', validated.student_id)
        .eq('billing_month', validated.billing_month)
        .limit(5);

      if (allocOwnerError || ownershipError) {
        console.error('[Student Charges API] Ownership check failed:', allocOwnerError || ownershipError);
        return NextResponse.json(
          { error: 'Failed to verify hostel ownership' },
          { status: 500 }
        );
      }

      const typedOwnerAllocs = (ownerAllocs || []) as RawOwnerCheckRow[];
      const typedOwnershipCheck = (ownershipCheck || []) as RawOwnerCheckRow[];

      if (validated.allocation_id && ownerAllocs) {
        const requestedAlloc = typedOwnerAllocs.find((a) => a.id === validated.allocation_id);
        if (requestedAlloc) {
          const reqHostelOwner = extractOwnerId(requestedAlloc.hostels);
          if (!reqHostelOwner || reqHostelOwner !== user.id) {
            return NextResponse.json(
              { error: 'Forbidden: You can only view charges for allocations in your hostels' },
              { status: 403 }
            );
          }
        }
      }

      const allOwnerIds = new Set<string>();
      for (const a of typedOwnerAllocs) {
        const ownerId = extractOwnerId(a.hostels);
        if (ownerId) {
          allOwnerIds.add(ownerId);
          if (a.id) allocOwnerByAllocId.set(a.id, ownerId);
          if (a.hostel_id) hostelOwnerByHostelId.set(a.hostel_id, ownerId);
        }
      }
      for (const c of typedOwnershipCheck) {
        const ownerId = extractOwnerId(c.hostels);
        if (ownerId) {
          allOwnerIds.add(ownerId);
          if (c.hostel_id) hostelOwnerByHostelId.set(c.hostel_id, ownerId);
        }
      }

      if (!allOwnerIds.has(user.id)) {
        console.log('[Student Charges API] Authorization failed - owner viewing charges for non-owned student/hostel');
        return NextResponse.json(
          { error: 'Forbidden: You can only view charges for students in your hostels' },
          { status: 403 }
        );
      }
    }

    // 6. Get student name for response
    // validated.student_id is students.id, so we need to join through students table
    const { data: studentProfile, error: studentError } = await supabaseServer
      .from('students')
      .select('profiles!inner(full_name)')
      .eq('id', validated.student_id)
      .single();

    if (studentError) {
      console.error('[Student Charges API] Failed to fetch student profile:', studentError);
      return NextResponse.json(
        { error: 'Student not found' },
        { status: 404 }
      );
    }

    // Extract full_name from the nested profiles object
    const studentName = extractStudentFullName(studentProfile as RawStudentProfileRow | null);

    // 6.1 Fetch student's non-ghost allocations and resolve exact target allocation (REQ-17)
    const [bYear, bMonthNum] = (validated.billing_month || currentMonth).split('-').map(Number);
    const startOfMonthStr = `${validated.billing_month || currentMonth}-01`;
    const lastDayOfMonthVal = new Date(bYear, bMonthNum, 0).getDate();
    const endOfMonthStr = `${validated.billing_month || currentMonth}-${String(lastDayOfMonthVal).padStart(2, '0')}`;

    let studentAllocationsRaw: RawStudentAllocationRow[] = [];
    let fullAllocListSupported = false;
    try {
      const allocListQ = supabaseServer
        .from('room_allocations')
        .select(`
          id,
          room_id,
          hostel_id,
          start_date,
          end_date,
          active,
          status,
          created_at,
          rooms (
            id,
            room_number,
            hostel_id
          )
        `)
        .eq('student_id', validated.student_id) as unknown as OptionalAllocationOrderQuery | null;
      if (allocListQ && typeof allocListQ.order === 'function') {
        fullAllocListSupported = true;
        const { data: allAllocs } = await allocListQ.order('start_date', { ascending: false });
        studentAllocationsRaw = (allAllocs || []).filter((a) => a.active === true || Boolean(a.end_date));
      }
    } catch (err) {
      console.warn('[Student Charges API] Full allocations lookup fallback:', err);
    }

    const overlappingMonthAllocs = studentAllocationsRaw.filter((a) => {
      const start = a.start_date || '';
      const end = a.end_date || '9999-12-31';
      return (!start || start <= endOfMonthStr) && end >= startOfMonthStr;
    });

    let targetAllocation: RawStudentAllocationRow | null = null;
    if (validated.allocation_id) {
      const matchedFromList = studentAllocationsRaw.find((a) => a.id === validated.allocation_id);
      if (matchedFromList) {
        targetAllocation = matchedFromList;
      } else {
        const { data: alloc } = await supabaseServer
          .from('room_allocations')
          .select(`
            id,
            room_id,
            hostel_id,
            start_date,
            end_date,
            active,
            status,
            rooms (
              id,
              room_number,
              hostel_id
            )
          `)
          .eq('id', validated.allocation_id)
          .eq('student_id', validated.student_id)
          .maybeSingle();

        if (!alloc) {
          return NextResponse.json(
            { error: 'Allocation not found for student' },
            { status: 404 }
          );
        }
        targetAllocation = alloc as RawStudentAllocationRow;
      }
    } else if (fullAllocListSupported) {
      // Strictly resolve by requested billing_month overlap FIRST (never override an older month with a newer active stay)
      targetAllocation =
        overlappingMonthAllocs.find((a) => a.active === true) ||
        overlappingMonthAllocs[0] ||
        null;
    } else {
      // Fallback for mocked Supabase test chains: query month-overlapping allocations before active-only
      const { data: monthAllocs } = await supabaseServer
        .from('room_allocations')
        .select(`
          id,
          room_id,
          hostel_id,
          start_date,
          end_date,
          active,
          rooms (
            id,
            room_number,
            hostel_id
          )
        `)
        .eq('student_id', validated.student_id)
        .lte('start_date', endOfMonthStr)
        .or(`end_date.is.null,end_date.gte.${startOfMonthStr}`)
        .order('start_date', { ascending: false });

      const validMonthAllocs = ((monthAllocs || []) as RawStudentAllocationRow[]).filter(
        (a) => a.active === true || Boolean(a.end_date)
      );
      targetAllocation =
        validMonthAllocs.find((a) => a.active === true) ||
        validMonthAllocs[0] ||
        null;

      if (!targetAllocation) {
        const { data: activeAlloc } = await supabaseServer
          .from('room_allocations')
          .select(`
            id,
            room_id,
            hostel_id,
            start_date,
            end_date,
            active,
            rooms (
              id,
              room_number,
              hostel_id
            )
          `)
          .eq('student_id', validated.student_id)
          .eq('active', true)
          .order('start_date', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (activeAlloc) {
          const typedActive = activeAlloc as RawStudentAllocationRow;
          const activeStart = typedActive.start_date || '';
          const activeEnd = typedActive.end_date || '9999-12-31';
          if ((!activeStart || activeStart <= endOfMonthStr) && activeEnd >= startOfMonthStr) {
            targetAllocation = typedActive;
          }
        }
      }
    }

    // 6.2 Independently verify resolved targetAllocation's hostel ownership for owner callers (supplied OR inferred)
    if (isOwnerCaller && targetAllocation) {
      const knownAllocOwner = allocOwnerByAllocId.get(targetAllocation.id);
      if (knownAllocOwner && knownAllocOwner !== user.id) {
        return NextResponse.json(
          { error: 'Forbidden: You can only view charges for allocations in your hostels' },
          { status: 403 }
        );
      }

      let targetHostelOwner = targetAllocation.hostel_id
        ? hostelOwnerByHostelId.get(targetAllocation.hostel_id)
        : undefined;

      if (!targetHostelOwner && targetAllocation.hostel_id) {
        const { data: targetHostel, error: targetHostelError } = await supabaseServer
          .from('hostels')
          .select('id, owner_id')
          .eq('id', targetAllocation.hostel_id)
          .maybeSingle();

        if (targetHostelError) {
          console.error('[Student Charges API] Target hostel ownership check failed:', targetHostelError);
          return NextResponse.json(
            { error: 'Failed to verify hostel ownership' },
            { status: 500 }
          );
        }

        const fetchedOwnerId = (targetHostel as { owner_id?: string | null } | null)?.owner_id ?? null;
        if (fetchedOwnerId) {
          hostelOwnerByHostelId.set(targetAllocation.hostel_id, fetchedOwnerId);
          targetHostelOwner = fetchedOwnerId;
        }
      }

      if (!targetHostelOwner || targetHostelOwner !== user.id) {
        console.log('[Student Charges API] Authorization failed - resolved allocation belongs to another owner or lacks ownership');
        return NextResponse.json(
          { error: 'Forbidden: You can only view charges for allocations in your hostels' },
          { status: 403 }
        );
      }
    }

    // Scope returned allocation metadata and disambiguation counts to owner-owned hostels (prevent cross-hostel leak)
    const ownerVisibleAllocations = isOwnerCaller
      ? studentAllocationsRaw.filter((a) => {
          const allocOwner = allocOwnerByAllocId.get(a.id);
          if (allocOwner) return allocOwner === user.id;
          return a.hostel_id ? hostelOwnerByHostelId.get(a.hostel_id) === user.id : false;
        })
      : studentAllocationsRaw;

    const ownerVisibleOverlapping = ownerVisibleAllocations.filter((a) => {
      const start = a.start_date || '';
      const end = a.end_date || '9999-12-31';
      return (!start || start <= endOfMonthStr) && end >= startOfMonthStr;
    });
    const scopedMultipleAllocationsInMonth = !validated.allocation_id && ownerVisibleOverlapping.length > 1;

    const allocationsSummary: StudentAllocationSummary[] = ownerVisibleAllocations.map((a) => {
      const roomObj = Array.isArray(a.rooms) ? a.rooms[0] : a.rooms;
      return {
        allocation_id: a.id,
        room_id: a.room_id,
        room_number: roomObj?.room_number || 'Unknown',
        hostel_id: a.hostel_id,
        start_date: a.start_date,
        end_date: a.end_date || null,
        active: Boolean(a.active),
        status: a.status || (a.active ? 'active' : 'checked_out')
      };
    });

    // 7. Query student charges with segment details (Design Section 6.4.1)
    const { data: chargesData, error: chargesError } = await supabaseServer
      .from('student_electricity_charges')
      .select(`
        segment_id,
        charge_amount_paise,
        billing_month,
        billing_segments!inner(
          id,
          start_date,
          end_date,
          consumption_units,
          rate_per_unit,
          occupant_count,
          room_id,
          hostel_id,
          billing_month,
          start_reading_id,
          end_reading_id,
          rooms!inner(room_number),
          segment_occupants(
            student_id,
            allocation_id
          )
        )
      `)
      .eq('student_id', validated.student_id)
      .eq('billing_month', validated.billing_month)
      .order('billing_segments(start_date)', { ascending: true });

    if (chargesError) {
      console.error('[Student Charges API] Failed to fetch charges:', chargesError);
      return NextResponse.json(
        { error: 'Failed to fetch charges', details: chargesError.message },
        { status: 500 }
      );
    }

    // Filter charges strictly to target allocation to prevent cross-allocation leakage
    let attributionWarning: string | null = null;
    const filteredChargesData = ((chargesData || []) as RawStudentChargeRow[]).filter((chargeRaw) => {
      if (!targetAllocation) return false;
      const rawSegment = chargeRaw.billing_segments;
      const segment = Array.isArray(rawSegment) ? rawSegment[0] : rawSegment;
      if (!segment) return false;

      const occupants = segment.segment_occupants || [];
      if (occupants.some((o) => o.allocation_id === targetAllocation.id)) {
        return true;
      }

      // If segment_occupants carries allocation_id entries, reject unless targetAllocation.id matched above
      const hasAnyAllocationLinks = occupants.some((o) => Boolean(o.allocation_id));
      if (hasAnyAllocationLinks) {
        return false;
      }

      // Legacy path only when allocation_id is absent on segment_occupants AND room+date overlap is unambiguous
      if (segment.hostel_id && targetAllocation.hostel_id && segment.hostel_id !== targetAllocation.hostel_id) {
        return false;
      }
      const segRoomId = segment.room_id;
      if (segRoomId !== targetAllocation.room_id) {
        return false;
      }

      const allocStart = targetAllocation.start_date || '';
      const allocEnd = targetAllocation.end_date || '9999-12-31';
      const segStart = (segment.start_date || '').split('T')[0];
      const segEnd = (segment.end_date || new Date().toISOString()).split('T')[0];
      const overlapsTarget = allocStart <= segEnd && allocEnd >= segStart;
      if (!overlapsTarget) {
        return false;
      }

      // Fail safely on ambiguous same-day stays without segment_occupants.allocation_id
      const ambiguousOtherStay = studentAllocationsRaw.some((other) => {
        if (other.id === targetAllocation.id || other.room_id !== targetAllocation.room_id) return false;
        const otherStart = other.start_date || '';
        const otherEnd = other.end_date || '9999-12-31';
        return otherStart <= segEnd && otherEnd >= segStart;
      });
      if (ambiguousOtherStay) {
        attributionWarning =
          'Segment occupant attribution missing for overlapping same-room stays; omitted unattributed charge instead of guessing.';
        return false;
      }

      return true;
    });

    // 8. Fetch meter readings for previous and current reading values
    const readingIds = new Set<string>();
    for (const item of filteredChargesData) {
      const seg = item.billing_segments;
      const segment = Array.isArray(seg) ? seg[0] : seg;
      if (segment?.start_reading_id) readingIds.add(segment.start_reading_id);
      if (segment?.end_reading_id) readingIds.add(segment.end_reading_id);
    }

    const readingsMap = new Map<string, number>();
    if (readingIds.size > 0) {
      const { data: readings } = await supabaseServer
        .from('meter_readings')
        .select('id, reading_value')
        .in('id', Array.from(readingIds));

      if (readings) {
        for (const r of readings) {
          readingsMap.set(r.id, Number(r.reading_value));
        }
      }
    }

    // 9. Fetch monthly fee record if billed using verified schema columns (allocation_id, month_year, amount_due)
    let feeRecord: RawStudentFeeRecord | null = null;
    if (targetAllocation) {
      const { data: fee } = await supabaseServer
        .from('student_fees')
        .select('id, status, amount_due, amount, due_date, allocation_id, month_year')
        .eq('allocation_id', targetAllocation.id)
        .eq('month_year', validated.billing_month)
        .maybeSingle();
      feeRecord = (fee as RawStudentFeeRecord | null) ?? null;
    }

    // 10. Transform database response to API response format
    const charges: StudentChargeDetail[] = [];
    
    for (const charge of filteredChargesData) {
      const rawSegment = charge.billing_segments;
      const segment = Array.isArray(rawSegment) ? rawSegment[0] : rawSegment;
      if (!segment) continue;
      
      const rawRoom = segment.rooms;
      const room = Array.isArray(rawRoom) ? rawRoom[0] : rawRoom;
      if (!room) continue;

      const previousReading = segment.start_reading_id ? (readingsMap.get(segment.start_reading_id) ?? null) : null;
      const currentReading = segment.end_reading_id ? (readingsMap.get(segment.end_reading_id) ?? null) : null;
      const roomConsumption = parseFloat(segment.consumption_units as string) || 0;
      const occupantCount = segment.occupant_count || 1;
      const studentConsumption = occupantCount > 0 ? Number((roomConsumption / occupantCount).toFixed(2)) : roomConsumption;
      
      charges.push({
        segment_id: charge.segment_id,
        allocation_id: targetAllocation?.id || '',
        billing_month: segment.billing_month || charge.billing_month || validated.billing_month,
        room_number: room.room_number,
        start_date: segment.start_date,
        end_date: segment.end_date || '',
        previous_reading: previousReading,
        current_reading: currentReading,
        room_consumption_units: roomConsumption,
        student_consumption_units: studentConsumption,
        consumption_units: roomConsumption,
        rate_per_unit: parseFloat(segment.rate_per_unit as string),
        occupant_count: segment.occupant_count,
        charge_amount_paise: charge.charge_amount_paise,
        charge_amount_rupees: charge.charge_amount_paise / 100 // Convert paise to rupees
      });
    }

    // 11. Calculate monthly totals (REQ-17.1, REQ-17.3)
    const totalRoomConsumption = Number(charges.reduce((sum, c) => sum + (c.room_consumption_units || 0), 0).toFixed(2));
    const totalStudentConsumption = Number(charges.reduce((sum, c) => sum + (c.student_consumption_units || 0), 0).toFixed(2));
    const totalPaise = charges.reduce((sum, charge) => sum + charge.charge_amount_paise, 0);
    const totalRupees = totalPaise / 100;

    // Determine verified fee coverage including electricity when feeRecord exists
    let resolvedFeeStatus: string | null = feeRecord?.status || null;
    if (feeRecord && charges.length > 0) {
      try {
        const payTable = supabaseServer.from('payments');
        if (payTable && typeof payTable.select === 'function') {
          const { data: feePayments } = await payTable
            .select('id, amount, status')
            .eq('fee_id', feeRecord.id);

          const typedFeePayments = (feePayments || []) as RawFeePaymentRow[];
          const completedPaid = typedFeePayments
            .filter((p) => p.status === 'completed')
            .reduce((sum, p) => sum + Number(p.amount || 0), 0);
          const pendingPaid = typedFeePayments
            .filter((p) => p.status === 'pending_verification')
            .reduce((sum, p) => sum + Number(p.amount || 0), 0);

          const rentAmount = Number(feeRecord.amount_due ?? feeRecord.amount ?? 0);
          const totalDueRupees = rentAmount + totalRupees;

          if (completedPaid >= totalDueRupees - 0.01 && totalDueRupees > 0) {
            resolvedFeeStatus = 'paid';
          } else if (completedPaid + pendingPaid >= totalDueRupees - 0.01 && totalDueRupees > 0) {
            resolvedFeeStatus = 'pending_verification';
          } else if (feeRecord.status === 'pending_verification' || pendingPaid > 0) {
            resolvedFeeStatus = 'pending_verification';
          } else {
            resolvedFeeStatus = 'payment_due';
          }
        }
      } catch (err) {
        console.warn('[Student Charges API] Fee payment coverage fallback:', err);
      }
    }

    // 12. Check room allocation, meter, and active open billing cycle strictly scoped to target allocation
    const allocationData = targetAllocation;

    let activeCycleInfo: ActiveCycleDetail | null = null;
    let cycleStatus: string = charges.length > 0 ? (resolvedFeeStatus || 'payment_due') : (allocationData ? 'awaiting_reading' : 'no_allocation');

    if (allocationData) {
      const room = Array.isArray(allocationData.rooms) ? allocationData.rooms[0] : allocationData.rooms;
      const roomId = allocationData.room_id;

      // Checked-out allocations must NEVER inherit the room's ongoing active cycle
      if (!allocationData.active) {
        cycleStatus = charges.length > 0 ? (resolvedFeeStatus || 'payment_due') : 'checked_out';
        activeCycleInfo = null;
      } else {
        const { data: meterData } = await supabaseServer
          .from('electricity_meters')
          .select('id, meter_number, status')
          .eq('room_id', roomId)
          .eq('status', 'active')
          .maybeSingle();

        if (!meterData) {
          if (charges.length === 0) {
            cycleStatus = 'unmetered';
            activeCycleInfo = {
              status: 'unmetered',
              room_number: room?.room_number || 'Unknown',
              message: 'Room has no active sub-meter configured.'
            };
          }
        } else {
          // Check for open segment for this room
          const { data: openSegmentData } = await supabaseServer
            .from('billing_segments')
            .select(`
              id,
              start_date,
              rate_per_unit,
              occupant_count,
              start_reading_id,
              billing_month,
              start_reading:meter_readings!billing_segments_start_reading_id_fkey (
                reading_value
              ),
              segment_occupants (
                student_id,
                allocation_id,
                student_name
              )
            `)
            .eq('room_id', roomId)
            .is('end_date', null)
            .order('start_date', { ascending: false })
            .limit(1)
            .maybeSingle();

          const { data: latestRateData } = await supabaseServer
            .from('electricity_rate_history')
            .select('rate_per_unit')
            .eq('hostel_id', allocationData.hostel_id)
            .order('effective_from', { ascending: false })
            .limit(1)
            .maybeSingle();

          const configuredRate = latestRateData?.rate_per_unit != null ? Number(latestRateData.rate_per_unit) : null;

          if (openSegmentData) {
            const typedOpenSeg = openSegmentData as RawOpenSegmentRow;
            const openSegStartDay = String(typedOpenSeg.start_date || '').split('T')[0];
            const openSegMonth = typedOpenSeg.billing_month || openSegStartDay.substring(0, 7);
            const openOccs = typedOpenSeg.segment_occupants || [];
            const openHasAllocLinks = openOccs.some((o) => Boolean(o.allocation_id));
            const isTargetInOpenSeg = openHasAllocLinks
              ? openOccs.some((o) => o.allocation_id === allocationData.id)
              : (!allocationData.start_date || !openSegStartDay || allocationData.start_date <= openSegStartDay);

            if (!openSegMonth || openSegMonth <= validated.billing_month) {
              if (!isTargetInOpenSeg) {
                // Open segment belongs to previous occupants; never expose their reading/occupants to this allocation
                if (charges.length === 0) {
                  cycleStatus = 'awaiting_allocation_reading';
                  activeCycleInfo = {
                    status: 'awaiting_allocation_reading',
                    room_number: room?.room_number || 'Unknown',
                    meter_number: meterData.meter_number,
                    rate_per_unit: configuredRate,
                    message: 'Awaiting occupancy-change reading before billing starts for your current stay.'
                  };
                }
              } else {
                if (charges.length === 0) {
                  cycleStatus = 'awaiting_month_end_reading';
                }
                const startReadingRaw = Array.isArray(typedOpenSeg.start_reading)
                  ? typedOpenSeg.start_reading[0]
                  : typedOpenSeg.start_reading;
                const startReadingVal = startReadingRaw?.reading_value;
                const activeCycleOccupants = openOccs.map((o) => ({
                  student_id: o.student_id,
                  allocation_id: o.allocation_id ?? undefined,
                  student_name: o.student_name || 'Resident'
                }));
                const visibleOccupants = filterActiveCycleOccupantsForCaller(
                  activeCycleOccupants,
                  isOwnerCaller,
                  allocationData.id,
                  validated.student_id
                );
                activeCycleInfo = {
                  status: 'awaiting_month_end_reading',
                  room_number: room?.room_number || 'Unknown',
                  meter_number: meterData.meter_number,
                  start_date: typedOpenSeg.start_date,
                  start_reading_value: startReadingVal !== undefined && startReadingVal !== null ? Number(startReadingVal) : null,
                  rate_per_unit: typedOpenSeg.rate_per_unit != null ? Number(typedOpenSeg.rate_per_unit) : configuredRate,
                  occupant_count: typedOpenSeg.occupant_count ?? openOccs.length,
                  occupants: visibleOccupants
                };
              }
            }
          } else if (charges.length === 0) {
            // Check if meter has any readings
            const { data: latestReading } = await supabaseServer
              .from('meter_readings')
              .select('id, reading_value, reading_timestamp, reason')
              .eq('meter_id', meterData.id)
              .order('reading_timestamp', { ascending: false })
              .limit(1)
              .maybeSingle();

            if (!latestReading) {
              cycleStatus = 'awaiting_initial_reading';
              activeCycleInfo = {
                status: 'awaiting_initial_reading',
                room_number: room?.room_number || 'Unknown',
                meter_number: meterData.meter_number,
                message: 'Room sub-meter requires an initial baseline reading.'
              };
            } else {
              const latestReadingDay = String(latestReading.reading_timestamp || '').split('T')[0];
              if (allocationData.start_date && latestReadingDay && latestReadingDay < allocationData.start_date) {
                cycleStatus = 'awaiting_allocation_reading';
                activeCycleInfo = {
                  status: 'awaiting_allocation_reading',
                  room_number: room?.room_number || 'Unknown',
                  meter_number: meterData.meter_number,
                  rate_per_unit: configuredRate,
                  message: 'Awaiting allocation baseline reading before electricity tracking starts.'
                };
              } else {
                const { data: activeRoomAllocs } = await supabaseServer
                  .from('room_allocations')
                  .select('id, student_id, student_name, start_date')
                  .eq('room_id', roomId)
                  .eq('active', true);

                const fallbackOccupants = ((activeRoomAllocs || []) as RawActiveRoomAllocRow[]).map((a) => ({
                  student_id: a.student_id,
                  allocation_id: a.id ?? undefined,
                  student_name: a.student_name || 'Resident'
                }));
                const visibleFallbackOccupants = filterActiveCycleOccupantsForCaller(
                  fallbackOccupants,
                  isOwnerCaller,
                  allocationData.id,
                  validated.student_id
                );

                cycleStatus = 'awaiting_month_end_reading';
                activeCycleInfo = {
                  status: 'awaiting_month_end_reading',
                  room_number: room?.room_number || 'Unknown',
                  meter_number: meterData.meter_number,
                  start_date: latestReading.reading_timestamp,
                  start_reading_value: Number(latestReading.reading_value),
                  rate_per_unit: configuredRate,
                  occupant_count: fallbackOccupants.length,
                  occupants: visibleFallbackOccupants
                };
              }
            }
          }
        }
      }
    } else if (charges.length === 0) {
      cycleStatus = 'no_allocation';
      activeCycleInfo = {
        status: 'no_allocation',
        room_number: 'Unassigned',
        message: 'No active or matching room allocation found for this period.'
      };
    }

    const response: StudentChargesResponse = {
      student_id: validated.student_id,
      allocation_id: targetAllocation?.id || null,
      allocation_active: targetAllocation ? Boolean(targetAllocation.active) : null,
      allocation_start: targetAllocation?.start_date || null,
      allocation_end: targetAllocation?.end_date || null,
      allocations: allocationsSummary,
      multiple_allocations_in_month: scopedMultipleAllocationsInMonth,
      attribution_warning: attributionWarning,
      student_name: studentName,
      billing_month: validated.billing_month || currentMonth,
      charges,
      total_room_consumption_units: totalRoomConsumption,
      total_student_consumption_units: totalStudentConsumption,
      total_paise: totalPaise,
      total_rupees: totalRupees,
      fee_id: feeRecord?.id || null,
      fee_status: resolvedFeeStatus,
      fee_due_date: feeRecord?.due_date || null,
      cycle_status: cycleStatus,
      active_cycle: activeCycleInfo
    };

    console.log('[Student Charges API] Success:', {
      student_id: validated.student_id,
      billing_month: validated.billing_month,
      charges_count: charges.length,
      total_rupees: totalRupees
    });

    return NextResponse.json(response, { status: 200 });

  } catch (error: unknown) {
    // Handle Zod validation errors
    if (error instanceof z.ZodError) {
      console.log('[Student Charges API] Validation error:', error.errors);
      return NextResponse.json(
        { 
          error: 'Invalid query parameters',
          details: error.errors.map(e => ({
            field: e.path.join('.'),
            message: e.message
          }))
        },
        { status: 400 }
      );
    }

    // Handle all other errors
    const errorMessage = error instanceof Error ? error.message : 'Internal server error';
    console.error('[Student Charges API] Unexpected error:', error);
    return NextResponse.json(
      { error: errorMessage },
      { status: 500 }
    );
  }
}
