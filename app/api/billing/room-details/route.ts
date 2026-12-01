import { NextRequest, NextResponse } from 'next/server';
import { createClient, supabaseServer } from '@/lib/supabase/server';
import { z } from 'zod';

const RoomDetailsQuerySchema = z.object({
  room_id: z.string().uuid('Invalid room ID format'),
  billing_month: z.string().regex(/^\d{4}-\d{2}$/, 'Month must be in YYYY-MM format'),
  allocation_id: z.string().uuid('Invalid allocation ID format').optional().nullable()
});

interface BillingSegment {
  id: string;
  start_date: string;
  end_date: string | null;
  billing_month: string;
  created_at?: string;
  closed_at?: string | null;
  start_reading_id: string | null;
  end_reading_id: string | null;
  meter_id: string | null;
  start_reading_value: number | null;
  start_reading_timestamp: string | null;
  start_reading_reason: string | null;
  end_reading_value: number | null;
  end_reading_timestamp: string | null;
  end_reading_reason: string | null;
  consumption_units: number | null;
  rate_per_unit: number;
  total_cost_paise: number | null;
  occupant_count: number;
  segment_type: 'occupied' | 'empty';
  is_current_month?: boolean;
}

interface SegmentOccupant {
  student_id: string;
  student_name: string;
  student_email: string | null;
  allocation_id?: string;
  charge_amount_paise?: number | null;
  fee_id?: string | null;
  fee_status?: string | null;
  fee_due_date?: string | null;
}

interface StudentCharge {
  student_id: string;
  student_name: string;
  allocation_id: string | null;
  billing_month: string | null;
  charge_amount_paise: number;
  segment_id: string;
}

interface AllocationHistorySummary {
  allocation_id: string;
  student_id: string;
  student_name: string;
  student_email: string | null;
  room_id: string;
  booking_type?: string | null;
  start_date: string | null;
  end_date: string | null;
  active: boolean;
  status: string;
}

interface RawProfileRow {
  full_name?: string | null;
  email?: string | null;
}

interface RawStudentRef {
  id?: string;
  profiles?: RawProfileRow | RawProfileRow[] | null;
}

interface RawRoomAllocationRow {
  id: string;
  student_id: string;
  student_name?: string | null;
  student_email?: string | null;
  booking_type?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  active?: boolean | null;
  status?: string | null;
  students?: RawStudentRef | RawStudentRef[] | null;
}

interface RawMeterReadingSummary {
  id: string;
  reading_value: string | number;
  reading_timestamp: string;
  reason: string;
}

interface RawSegmentOccupantRow {
  student_id: string;
  student_name: string;
  student_email: string | null;
  allocation_id?: string;
}

interface RawSegmentRow {
  id: string;
  start_date: string;
  end_date: string | null;
  rate_per_unit: string | number;
  consumption_units: string | number | null;
  total_cost_paise: number | null;
  occupant_count: number;
  segment_type: 'occupied' | 'empty';
  start_reading_id: string | null;
  end_reading_id: string | null;
  meter_id: string | null;
  billing_month: string;
  created_at?: string;
  closed_at?: string | null;
  start_reading?: RawMeterReadingSummary | RawMeterReadingSummary[] | null;
  end_reading?: RawMeterReadingSummary | RawMeterReadingSummary[] | null;
  segment_occupants?: RawSegmentOccupantRow[] | null;
}

interface RawChargeRow {
  id: string;
  student_id: string;
  charge_amount_paise: number;
  segment_id: string;
  billing_month?: string | null;
}

interface OptionalAllocationQuery {
  order?: (col: string, opts: { ascending: boolean }) => Promise<{ data: RawRoomAllocationRow[] | null }>;
  maybeSingle?: () => Promise<{ data: RawRoomAllocationRow | null }>;
}

function extractRawProfile(students: RawStudentRef | RawStudentRef[] | null | undefined): RawProfileRow | null {
  const s = Array.isArray(students) ? students[0] : students;
  if (!s?.profiles) return null;
  return Array.isArray(s.profiles) ? (s.profiles[0] ?? null) : s.profiles;
}

interface RoomBillingDetails {
  room_id: string;
  room_number: string;
  hostel_id: string;
  hostel_name: string;
  billing_month: string;
  requested_allocation_id?: string | null;
  selected_allocation?: AllocationHistorySummary | null;
  allocations_history?: AllocationHistorySummary[];
  meter_id: string | null;
  meter_number: string | null;
  meter_status: string | null;
  status: string;
  status_label: string;
  status_explanation: string;
  initial_reading?: {
    id: string;
    value: number;
    timestamp: string;
    reason: string;
  } | null;
  latest_reading?: {
    id: string;
    value: number;
    timestamp: string;
    reason: string;
  } | null;
  all_readings?: {
    id: string;
    meter_id?: string | null;
    value: number;
    timestamp: string;
    reason: string;
    notes?: string | null;
  }[];
  current_occupants: {
    student_id: string;
    student_name: string;
    student_email: string | null;
    allocation_id?: string;
    booking_type?: string;
    start_date: string;
  }[];
  tariff_rate_rupees: number | null;
  segments: (BillingSegment & { occupants: SegmentOccupant[] })[];
  student_charges: StudentCharge[];
  total_consumption: number;
  total_cost_paise: number;
  closed_segments_count: number;
  open_segments_count: number;
  is_cycle_in_progress: boolean;
}

export async function GET(req: NextRequest) {
  try {
    const supabase = createClient(req);
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const searchParams = req.nextUrl.searchParams;
    const roomId = searchParams.get('room_id');
    const billingMonth = searchParams.get('billing_month');
    const allocationId = searchParams.get('allocation_id') || undefined;

    if (!roomId || !billingMonth) {
      return NextResponse.json(
        { error: 'Missing required parameters: room_id and billing_month' },
        { status: 400 }
      );
    }

    const validated = RoomDetailsQuerySchema.parse({
      room_id: roomId,
      billing_month: billingMonth,
      allocation_id: allocationId
    });

    // Verify room and hostel ownership
    const { data: room, error: roomError } = await supabaseServer
      .from('rooms')
      .select('id, room_number, hostel_id, floor, capacity, occupancy')
      .eq('id', validated.room_id)
      .single();

    if (roomError || !room) {
      return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    }

    const { data: hostel, error: hostelError } = await supabaseServer
      .from('hostels')
      .select('id, name, owner_id')
      .eq('id', room.hostel_id)
      .single();

    if (hostelError || !hostel || hostel.owner_id !== user.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Fetch active meter for this room
    const { data: meter } = await supabaseServer
      .from('electricity_meters')
      .select('id, meter_number, status')
      .eq('room_id', validated.room_id)
      .eq('status', 'active')
      .maybeSingle();

    // Fetch all readings for this meter / room (including notes and meter_id)
    const { data: readingsData } = await supabaseServer
      .from('meter_readings')
      .select('id, meter_id, reading_value, reading_timestamp, reason, notes')
      .eq('room_id', validated.room_id)
      .order('reading_timestamp', { ascending: false });

    const meterReadings = readingsData || [];

    // Fetch authoritative currently active room occupants (exclude checked-out / inactive rows)
    const { data: roomAllocationsData } = await supabaseServer
      .from('room_allocations')
      .select(`
        id,
        student_id,
        student_name,
        student_email,
        start_date,
        end_date,
        active,
        booking_type,
        students (
          id,
          profiles (
            full_name,
            email
          )
        )
      `)
      .eq('room_id', validated.room_id)
      .eq('active', true);

    const currentOccupants = ((roomAllocationsData || []) as RawRoomAllocationRow[])
      .filter((alloc) => alloc.active === true)
      .map((alloc) => {
        const profile = extractRawProfile(alloc.students);
        return {
          student_id: alloc.student_id,
          student_name: alloc.student_name || profile?.full_name || 'Resident Student',
          student_email: alloc.student_email || profile?.email || null,
          allocation_id: alloc.id,
          booking_type: alloc.booking_type ?? undefined,
          start_date: alloc.start_date || ''
        };
      });

    // Fetch complete non-ghost allocation history (active + checked-out stays) for this room when supported
    let allocationsHistory: AllocationHistorySummary[] = [];
    let allocationHistoryLookupSupported = false;
    try {
      const histQ = supabaseServer
        .from('room_allocations')
        .select(
          'id, student_id, student_name, student_email, start_date, end_date, active, status, booking_type, created_at, students(id, profiles(full_name, email))'
        )
        .eq('room_id', validated.room_id) as unknown as OptionalAllocationQuery | null;
      if (histQ && typeof histQ.order === 'function') {
        allocationHistoryLookupSupported = true;
        const { data: histRows } = await histQ.order('start_date', { ascending: false });
        allocationsHistory = (histRows || [])
          .filter((a) => a.active === true || Boolean(a.end_date))
          .map((a) => {
            const prof = extractRawProfile(a.students);
            return {
              allocation_id: a.id,
              student_id: a.student_id,
              student_name: a.student_name || prof?.full_name || 'Resident Student',
              student_email: a.student_email || prof?.email || null,
              room_id: validated.room_id,
              booking_type: a.booking_type || null,
              start_date: a.start_date || null,
              end_date: a.end_date || null,
              active: Boolean(a.active),
              status: a.status || (a.active ? 'active' : 'checked_out')
            };
          });
      }
    } catch (err) {
      console.warn('[Room Details API] Allocation history lookup fallback:', err);
    }

    // Fetch billing segments with occupants and both readings using explicit foreign keys
    // Query all segments for this room ordered by start_date DESC to display full historical timeline
    const { data: segments, error: segmentsError } = await supabaseServer
      .from('billing_segments')
      .select(`
        id,
        start_date,
        end_date,
        rate_per_unit,
        consumption_units,
        total_cost_paise,
        occupant_count,
        segment_type,
        start_reading_id,
        end_reading_id,
        meter_id,
        billing_month,
        created_at,
        closed_at,
        start_reading:meter_readings!billing_segments_start_reading_id_fkey(
          id,
          reading_value,
          reading_timestamp,
          reason
        ),
        end_reading:meter_readings!billing_segments_end_reading_id_fkey(
          id,
          reading_value,
          reading_timestamp,
          reason
        ),
        segment_occupants (
          student_id,
          student_name,
          student_email,
          allocation_id
        )
      `)
      .eq('room_id', validated.room_id)
      .order('start_date', { ascending: false });

    if (segmentsError) {
      console.error('Error fetching segments:', segmentsError);
      return NextResponse.json({ error: 'Failed to fetch billing segments' }, { status: 500 });
    }

    // Fetch all student electricity charges for this room
    const { data: charges, error: chargesError } = await supabaseServer
      .from('student_electricity_charges')
      .select(`
        id,
        student_id,
        charge_amount_paise,
        segment_id,
        billing_month
      `)
      .eq('room_id', validated.room_id);

    if (chargesError) {
      console.error('Error fetching charges:', chargesError);
    }

    // Fetch student fees for this hostel using verified schema columns (allocation_id, month_year)
    const { data: studentFees } = await supabaseServer
      .from('student_fees')
      .select('id, allocation_id, student_id, month_year, status, due_date')
      .eq('hostel_id', room.hostel_id);

    const feeMap = new Map<string, { id: string; status: string; due_date: string }>();
    if (studentFees) {
      for (const fee of studentFees) {
        if (fee.allocation_id) {
          feeMap.set(`${fee.allocation_id}:${fee.month_year}`, {
            id: fee.id,
            status: fee.status,
            due_date: fee.due_date
          });
        } else {
          feeMap.set(`student:${fee.student_id}:${fee.month_year}`, {
            id: fee.id,
            status: fee.status,
            due_date: fee.due_date
          });
        }
      }
    }

    // Map charges by segment_id + student_id
    const chargeMap = new Map<string, number>();
    if (charges) {
      for (const c of charges) {
        chargeMap.set(`${c.segment_id}:${c.student_id}`, c.charge_amount_paise);
      }
    }

    // Transform segments to comprehensive structure
    const segmentsWithReadings = ((segments || []) as RawSegmentRow[]).map((segment) => {
      const startR = Array.isArray(segment.start_reading) ? segment.start_reading[0] : segment.start_reading;
      const endR = Array.isArray(segment.end_reading) ? segment.end_reading[0] : segment.end_reading;

      const occupantsWithCharges = (segment.segment_occupants || []).map((occ) => {
        const chargePaise = chargeMap.get(`${segment.id}:${occ.student_id}`);
        const feeInfo =
          (occ.allocation_id ? feeMap.get(`${occ.allocation_id}:${segment.billing_month}`) : undefined) ??
          feeMap.get(`student:${occ.student_id}:${segment.billing_month}`);

        return {
          student_id: occ.student_id,
          student_name: occ.student_name,
          student_email: occ.student_email,
          allocation_id: occ.allocation_id,
          charge_amount_paise: chargePaise !== undefined ? chargePaise : null,
          fee_id: feeInfo?.id || null,
          fee_status: feeInfo?.status || (chargePaise !== undefined ? 'billed' : 'pending'),
          fee_due_date: feeInfo?.due_date || null
        };
      });

      return {
        id: segment.id,
        start_date: segment.start_date,
        end_date: segment.end_date,
        billing_month: segment.billing_month,
        created_at: segment.created_at,
        closed_at: segment.closed_at,
        start_reading_id: segment.start_reading_id,
        end_reading_id: segment.end_reading_id,
        meter_id: segment.meter_id,
        start_reading_value: startR?.reading_value != null ? parseFloat(String(startR.reading_value)) : null,
        start_reading_timestamp: startR?.reading_timestamp || null,
        start_reading_reason: startR?.reason || null,
        end_reading_value: endR?.reading_value != null ? parseFloat(String(endR.reading_value)) : null,
        end_reading_timestamp: endR?.reading_timestamp || null,
        end_reading_reason: endR?.reason || null,
        consumption_units: segment.consumption_units != null ? parseFloat(String(segment.consumption_units)) : null,
        rate_per_unit: parseFloat(String(segment.rate_per_unit)),
        total_cost_paise: segment.total_cost_paise,
        occupant_count: segment.occupant_count,
        segment_type: segment.segment_type,
        occupants: occupantsWithCharges,
        is_current_month: segment.billing_month === validated.billing_month
      };
    });

    // Enrich allocationsHistory with current occupants and historical segment occupants
    const allocHistoryById = new Map<string, AllocationHistorySummary>();
    for (const a of allocationsHistory) {
      allocHistoryById.set(a.allocation_id, a);
    }
    for (const occ of currentOccupants) {
      if (occ.allocation_id && !allocHistoryById.has(occ.allocation_id)) {
        allocHistoryById.set(occ.allocation_id, {
          allocation_id: occ.allocation_id,
          student_id: occ.student_id,
          student_name: occ.student_name,
          student_email: occ.student_email,
          room_id: validated.room_id,
          booking_type: occ.booking_type || null,
          start_date: occ.start_date || null,
          end_date: null,
          active: true,
          status: 'active'
        });
      }
    }

    const occAllocBySegAndStudent = new Map<string, string>();
    const segBillingMonthById = new Map<string, string>();
    segmentsWithReadings.forEach(segment => {
      segBillingMonthById.set(segment.id, segment.billing_month);
      segment.occupants.forEach((occupant) => {
        if (occupant.allocation_id) {
          occAllocBySegAndStudent.set(`${segment.id}:${occupant.student_id}`, occupant.allocation_id);
          if (!allocHistoryById.has(occupant.allocation_id)) {
            allocHistoryById.set(occupant.allocation_id, {
              allocation_id: occupant.allocation_id,
              student_id: occupant.student_id,
              student_name: occupant.student_name,
              student_email: occupant.student_email,
              room_id: validated.room_id,
              booking_type: null,
              start_date: segment.start_date ? String(segment.start_date).split('T')[0] : null,
              end_date: segment.end_date ? String(segment.end_date).split('T')[0] : null,
              active: currentOccupants.some(co => co.allocation_id === occupant.allocation_id),
              status: currentOccupants.some(co => co.allocation_id === occupant.allocation_id) ? 'active' : 'checked_out'
            });
          }
        }
      });
    });

    const mergedAllocationsHistory = Array.from(allocHistoryById.values());
    let selectedAllocation: AllocationHistorySummary | null = null;
    if (validated.allocation_id) {
      selectedAllocation = allocHistoryById.get(validated.allocation_id) || null;
      if (!selectedAllocation) {
        try {
          const singleQ = supabaseServer
            .from('room_allocations')
            .select('id, student_id, student_name, student_email, start_date, end_date, active, status, booking_type, students(id, profiles(full_name, email))')
            .eq('id', validated.allocation_id)
            .eq('room_id', validated.room_id) as unknown as OptionalAllocationQuery | null;
          if (singleQ && typeof singleQ.maybeSingle === 'function') {
            const { data: singleAlloc } = await singleQ.maybeSingle();
            if (singleAlloc && (singleAlloc.active === true || Boolean(singleAlloc.end_date))) {
              const prof = extractRawProfile(singleAlloc.students);
              selectedAllocation = {
                allocation_id: singleAlloc.id,
                student_id: singleAlloc.student_id,
                student_name: singleAlloc.student_name || prof?.full_name || 'Resident Student',
                student_email: singleAlloc.student_email || prof?.email || null,
                room_id: validated.room_id,
                booking_type: singleAlloc.booking_type || null,
                start_date: singleAlloc.start_date || null,
                end_date: singleAlloc.end_date || null,
                active: Boolean(singleAlloc.active),
                status: singleAlloc.status || (singleAlloc.active ? 'active' : 'checked_out')
              };
            }
          }
        } catch (err) {
          console.warn('[Room Details API] Selected allocation lookup fallback:', err);
        }
      }

      if (!selectedAllocation && allocationHistoryLookupSupported) {
        return NextResponse.json(
          { error: 'Allocation not found for this room' },
          { status: 404 }
        );
      }
    }

    // Resolve student charges list with explicit allocation_id and billing_month attribution
    let studentCharges: StudentCharge[] = [];
    if (charges && charges.length > 0) {
      const studentNameMap = new Map<string, string>();
      segmentsWithReadings.forEach(segment => {
        segment.occupants.forEach((occupant) => {
          if (occupant.student_name && !studentNameMap.has(occupant.student_id)) {
            studentNameMap.set(occupant.student_id, occupant.student_name);
          }
        });
      });
      currentOccupants.forEach(occ => {
        if (!studentNameMap.has(occ.student_id)) {
          studentNameMap.set(occ.student_id, occ.student_name);
        }
      });
      
      studentCharges = (charges as RawChargeRow[]).map((charge) => ({
        student_id: charge.student_id,
        student_name: studentNameMap.get(charge.student_id) || 'Unknown',
        allocation_id: occAllocBySegAndStudent.get(`${charge.segment_id}:${charge.student_id}`) ?? null,
        billing_month: charge.billing_month || segBillingMonthById.get(charge.segment_id) || null,
        charge_amount_paise: charge.charge_amount_paise,
        segment_id: charge.segment_id
      }));
    }

    // Distinguish closed vs open segments
    const closedSegments = segmentsWithReadings.filter(s => s.end_date !== null);
    const openSegments = segmentsWithReadings.filter(s => s.end_date === null);
    const hasOpenSegment = openSegments.length > 0;

    // Calculate totals strictly from closed segments belonging to the requested billing month
    const monthClosedSegments = closedSegments.filter(s => s.billing_month === validated.billing_month);
    const totalConsumption = monthClosedSegments.reduce(
      (sum, seg) => sum + (seg.consumption_units || 0),
      0
    );

    const totalCostPaise = monthClosedSegments.reduce(
      (sum, seg) => sum + (seg.total_cost_paise || 0),
      0
    );

    // Initial reading and latest reading
    let initialReadingObj = null;
    if (meter && meterReadings.length > 0) {
      const initR = meterReadings.slice().reverse().find(r => r.reason === 'initial') || meterReadings[meterReadings.length - 1];
      if (initR) {
        initialReadingObj = {
          id: initR.id,
          value: parseFloat(initR.reading_value || 0),
          timestamp: initR.reading_timestamp,
          reason: initR.reason
        };
      }
    }

    let latestReadingObj = null;
    if (meter && meterReadings.length > 0) {
      const latR = meterReadings[0];
      latestReadingObj = {
        id: latR.id,
        value: parseFloat(latR.reading_value || 0),
        timestamp: latR.reading_timestamp,
        reason: latR.reason
      };
    }

    // Fetch active tariff
    const { data: tariffData } = await supabaseServer
      .from('electricity_rate_history')
      .select('rate_per_unit, effective_from')
      .eq('hostel_id', room.hostel_id)
      .order('effective_from', { ascending: false })
      .limit(1)
      .maybeSingle();

    const tariffRateRupees =
      tariffData?.rate_per_unit != null
        ? Number(tariffData.rate_per_unit)
        : (segmentsWithReadings[0]?.rate_per_unit ?? null);

    const monthClosedSegmentsCount = monthClosedSegments.length;

    // Determine status & explanation accurately for selected billing_month
    let status = 'billed';
    let statusLabel = 'Billed';
    let statusExplanation = 'Billing cycle finalized with all segments closed.';

    if (!meter) {
      status = 'unmetered';
      statusLabel = 'Unmetered';
      statusExplanation = 'No active electricity sub-meter is configured for this room.';
    } else if (meterReadings.length === 0) {
      status = 'awaiting_initial_reading';
      statusLabel = 'Initial Reading Required';
      statusExplanation = 'This meter requires an initial baseline reading to begin tracking electricity consumption.';
    } else if (hasOpenSegment && monthClosedSegmentsCount === 0) {
      // Room has an open segment in progress and no closed segments yet for this month
      status = 'awaiting_month_end_reading';
      statusLabel = 'Awaiting Month-End Reading';
      const openStart = openSegments[0]?.start_reading_value ?? latestReadingObj?.value ?? 0;
      statusExplanation = `An active billing cycle is in progress starting at ${openStart} kWh. A month-end reading is required to close this cycle, compute consumption, and divide electricity charges among occupants.`;
    } else if (hasOpenSegment && monthClosedSegmentsCount > 0) {
      status = 'recorded_unbilled';
      statusLabel = 'Cycle in Progress';
      statusExplanation = `${monthClosedSegmentsCount} segment(s) closed with ${totalConsumption.toFixed(2)} kWh. The current cycle is active awaiting the next closing reading.`;
    } else if (monthClosedSegmentsCount === 0) {
      const latestReadingTime = meterReadings.length > 0 ? new Date(meterReadings[0].reading_timestamp).getTime() : 0;
      const hasPendingAllocation = currentOccupants.some(a => Boolean(a.start_date) && new Date(a.start_date).getTime() > latestReadingTime);

      if (hasPendingAllocation) {
        status = 'awaiting_allocation_reading';
        statusLabel = 'Allocation Reading Required';
        statusExplanation = 'A student joined the room after the last recorded reading. A New Allocation reading is required to close the previous interval and begin a new segment.';
      } else {
        status = 'awaiting_month_end_reading';
        statusLabel = 'Awaiting Month-End Reading';
        statusExplanation = `The baseline or benchmark reading has been recorded, but no closing segment has been finalized for ${validated.billing_month} yet. Once recorded, consumption and student fee charges will be calculated.`;
      }
    } else if (monthClosedSegmentsCount > 0 && totalConsumption === 0) {
      status = 'zero_consumption';
      statusLabel = 'Zero Measured Consumption';
      statusExplanation = 'All closed segments in this period recorded 0.00 kWh delta (meter reading unchanged between start and close).';
    }

    const response: RoomBillingDetails = {
      room_id: validated.room_id,
      room_number: room.room_number,
      hostel_id: room.hostel_id,
      hostel_name: hostel.name,
      billing_month: validated.billing_month,
      requested_allocation_id: validated.allocation_id ?? null,
      selected_allocation: selectedAllocation,
      allocations_history: mergedAllocationsHistory,
      meter_id: meter?.id || segmentsWithReadings[0]?.meter_id || null,
      meter_number: meter?.meter_number || null,
      meter_status: meter?.status || null,
      status,
      status_label: statusLabel,
      status_explanation: statusExplanation,
      initial_reading: initialReadingObj,
      latest_reading: latestReadingObj,
      all_readings: meterReadings.map(r => ({
        id: r.id,
        meter_id: r.meter_id ?? null,
        value: parseFloat(r.reading_value || 0),
        timestamp: r.reading_timestamp,
        reason: r.reason,
        notes: r.notes ?? null
      })),
      current_occupants: currentOccupants,
      tariff_rate_rupees: tariffRateRupees,
      segments: segmentsWithReadings,
      student_charges: studentCharges,
      total_consumption: Number(totalConsumption.toFixed(2)),
      total_cost_paise: totalCostPaise,
      closed_segments_count: monthClosedSegmentsCount,
      open_segments_count: openSegments.length,
      is_cycle_in_progress: hasOpenSegment
    };

    return NextResponse.json(response);
  } catch (error: unknown) {
    console.error('Error in room details API:', error);
    
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid query parameters', details: error.errors },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
