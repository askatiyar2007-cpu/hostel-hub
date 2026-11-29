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
    if (profile.role === 'owner' || profile.role === 'hostel_owner') {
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

      if (validated.allocation_id && ownerAllocs) {
        const requestedAlloc = ownerAllocs.find((a: any) => a.id === validated.allocation_id);
        if (requestedAlloc) {
          const reqHostelOwner = Array.isArray((requestedAlloc as any).hostels)
            ? (requestedAlloc as any).hostels[0]?.owner_id
            : (requestedAlloc as any).hostels?.owner_id;
          if (reqHostelOwner !== user.id) {
            return NextResponse.json(
              { error: 'Forbidden: You can only view charges for allocations in your hostels' },
              { status: 403 }
            );
          }
        }
      }

      const allOwnerIds = new Set<string>();
      for (const a of (ownerAllocs || [])) {
        const h = Array.isArray((a as any).hostels) ? (a as any).hostels[0] : (a as any).hostels;
        if (h?.owner_id) allOwnerIds.add(h.owner_id);
      }
      for (const c of (ownershipCheck || [])) {
        const h = Array.isArray((c as any).hostels) ? (c as any).hostels[0] : (c as any).hostels;
        if (h?.owner_id) allOwnerIds.add(h.owner_id);
      }

      if (allOwnerIds.size > 0 && !allOwnerIds.has(user.id)) {
        console.log('[Student Charges API] Authorization failed - owner viewing charges from different hostel');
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
    const studentName = (studentProfile as any)?.profiles?.full_name || 'Unknown';

    // 6.1 Resolve target allocation for the student (Allocation Isolation - REQ-17)
    let targetAllocation: any = null;
    if (validated.allocation_id) {
      const { data: alloc } = await supabaseServer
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
        .eq('id', validated.allocation_id)
        .eq('student_id', validated.student_id)
        .maybeSingle();

      if (!alloc) {
        return NextResponse.json(
          { error: 'Allocation not found for student' },
          { status: 404 }
        );
      }
      targetAllocation = alloc;
    }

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
      targetAllocation = activeAlloc;
    }

    if (!targetAllocation) {
      const [bYear, bMonthNum] = (validated.billing_month || currentMonth).split('-').map(Number);
      const startOfMonthStr = `${validated.billing_month || currentMonth}-01`;
      const lastDayOfMonthVal = new Date(bYear, bMonthNum, 0).getDate();
      const endOfMonthStr = `${validated.billing_month || currentMonth}-${String(lastDayOfMonthVal).padStart(2, '0')}`;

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

      // Exclude legacy ghost allocations (active=false AND end_date IS NULL)
      targetAllocation = (monthAllocs || []).find((a: any) => a.active === true || Boolean(a.end_date)) || null;
    }

    // 7. Query student charges with segment details (Design Section 6.4.1)
    const { data: chargesData, error: chargesError } = await supabaseServer
      .from('student_electricity_charges')
      .select(`
        segment_id,
        charge_amount_paise,
        billing_segments!inner(
          id,
          start_date,
          end_date,
          consumption_units,
          rate_per_unit,
          occupant_count,
          room_id,
          hostel_id,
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

    // Filter charges strictly to target allocation to prevent historical breakdown leakage
    const filteredChargesData = (chargesData || []).filter((chargeRaw: any) => {
      if (!targetAllocation) return false;
      const rawSegment = chargeRaw.billing_segments;
      const segment = Array.isArray(rawSegment) ? rawSegment[0] : rawSegment;
      if (!segment) return false;

      const occupants = segment.segment_occupants || [];
      if (occupants.some((o: any) => o.allocation_id === targetAllocation.id)) {
        return true;
      }

      // If segment_occupants explicitly carries another allocation_id for this student, exclude strictly
      const hasOtherAllocForStudent = occupants.some(
        (o: any) => o.student_id === validated.student_id && Boolean(o.allocation_id) && o.allocation_id !== targetAllocation.id
      );
      if (hasOtherAllocForStudent) {
        return false;
      }

      // Legacy fallback only when allocation_id is absent on segment_occupants
      const segRoomId = segment.room_id;
      if (segRoomId !== targetAllocation.room_id) {
        return false;
      }

      const allocStart = targetAllocation.start_date || '';
      const allocEnd = targetAllocation.end_date || '9999-12-31';
      const segStart = (segment.start_date || '').split('T')[0];
      const segEnd = (segment.end_date || new Date().toISOString()).split('T')[0];

      return allocStart <= segEnd && allocEnd >= segStart;
    });

    // 8. Fetch meter readings for previous and current reading values
    const readingIds = new Set<string>();
    for (const item of filteredChargesData) {
      const seg = (item as any)?.billing_segments;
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
    let feeRecord: any = null;
    if (targetAllocation) {
      const { data: fee } = await supabaseServer
        .from('student_fees')
        .select('id, status, amount_due, amount, due_date, allocation_id, month_year')
        .eq('allocation_id', targetAllocation.id)
        .eq('month_year', validated.billing_month)
        .maybeSingle();
      feeRecord = fee;
    }

    // 10. Transform database response to API response format
    const charges: StudentChargeDetail[] = [];
    
    for (const chargeRaw of filteredChargesData) {
      const charge = chargeRaw as unknown as {
        segment_id: string;
        charge_amount_paise: number;
        billing_segments: {
          start_date: string;
          end_date: string | null;
          consumption_units: string | number;
          rate_per_unit: string | number;
          occupant_count: number;
          room_id: string;
          start_reading_id?: string | null;
          end_reading_id?: string | null;
          rooms: {
            room_number: string;
          } | {
            room_number: string;
          }[] | null;
        } | {
          start_date: string;
          end_date: string | null;
          consumption_units: string | number;
          rate_per_unit: string | number;
          occupant_count: number;
          room_id: string;
          start_reading_id?: string | null;
          end_reading_id?: string | null;
          rooms: {
            room_number: string;
          } | {
            room_number: string;
          }[] | null;
        }[] | null;
      };
      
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

          const completedPaid = (feePayments || [])
            .filter((p: any) => p.status === 'completed')
            .reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0);
          const pendingPaid = (feePayments || [])
            .filter((p: any) => p.status === 'pending_verification')
            .reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0);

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

    // 12. Check room allocation, meter, and active open billing cycle for this student
    const allocationData = targetAllocation;

    let activeCycleInfo: ActiveCycleDetail | null = null;
    let cycleStatus: string = charges.length > 0 ? (resolvedFeeStatus || 'payment_due') : (allocationData ? 'awaiting_reading' : 'no_allocation');

    if (allocationData) {
      const room = allocationData.rooms as any;
      const roomId = allocationData.room_id;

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
          if (charges.length === 0) {
            cycleStatus = 'awaiting_month_end_reading';
          }
          const startReadingRaw = Array.isArray((openSegmentData as any).start_reading) 
            ? (openSegmentData as any).start_reading[0] 
            : (openSegmentData as any).start_reading;
          const startReadingVal = startReadingRaw?.reading_value;
          activeCycleInfo = {
            status: 'awaiting_month_end_reading',
            room_number: room?.room_number || 'Unknown',
            meter_number: meterData.meter_number,
            start_date: openSegmentData.start_date,
            start_reading_value: startReadingVal !== undefined ? Number(startReadingVal) : null,
            rate_per_unit: openSegmentData.rate_per_unit != null ? Number(openSegmentData.rate_per_unit) : configuredRate,
            occupant_count: openSegmentData.occupant_count ?? (openSegmentData.segment_occupants?.length || 0),
            occupants: (openSegmentData.segment_occupants || []).map((o: any) => ({
              student_id: o.student_id,
              allocation_id: o.allocation_id,
              student_name: o.student_name
            }))
          };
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
            const { data: activeRoomAllocs } = await supabaseServer
              .from('room_allocations')
              .select('id, student_id, student_name, start_date')
              .eq('room_id', roomId)
              .eq('active', true);

            const activeOccList = (activeRoomAllocs || []).map((a: any) => ({
              student_id: a.student_id,
              allocation_id: a.id,
              student_name: a.student_name || 'Resident'
            }));

            cycleStatus = 'awaiting_month_end_reading';
            activeCycleInfo = {
              status: 'awaiting_month_end_reading',
              room_number: room?.room_number || 'Unknown',
              meter_number: meterData.meter_number,
              start_date: latestReading.reading_timestamp,
              start_reading_value: Number(latestReading.reading_value),
              rate_per_unit: configuredRate,
              occupant_count: activeOccList.length,
              occupants: activeOccList
            };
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
