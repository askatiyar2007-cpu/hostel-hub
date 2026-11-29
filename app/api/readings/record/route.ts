/**
 * POST /api/readings/record
 * 
 * Records a meter reading with automatic allocation detection, validation, and segment operations.
 * 
 * Requirements: REQ-3.1, REQ-13.1, REQ-13.3, REQ-5 (Automatic Allocation Detection)
 * Design: Section 6.3.1
 */

import { recordMeterReadingWithLock } from '@/lib/electricity';
import { createClient, supabaseServer } from '@/lib/supabase/server';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

// Request validation schema
const RecordReadingSchema = z.object({
  meter_id: z.string().uuid('Invalid meter ID format'),
  reading_value: z.number().nonnegative('Reading value must be non-negative'),
  reason: z.enum(['initial', 'occupancy_change', 'month_end', 'manual_check'], {
    errorMap: () => ({ message: 'Invalid reading reason' })
  }),
  notes: z.string().optional(),
  idempotency_key: z.string().optional()
});

// Response types
interface RecordReadingResponse {
  success: boolean;
  reading_id: string;
  segments_affected: string[];
  previous_reading: {
    value: number;
    timestamp: string;
  } | null;
  consumption: number;
  warnings: string[];
  detected_reason?: string;
  occupancy_changed?: boolean;
}

interface ErrorResponse {
  error: string;
  details?: string;
}

export async function POST(request: NextRequest) {
  try {
    // Parse request body
    const body = await request.json();

    // Validate request schema
    const validationResult = RecordReadingSchema.safeParse(body);

    if (!validationResult.success) {
      return NextResponse.json<ErrorResponse>(
        {
          error: 'Validation failed',
          details: validationResult.error.errors.map(e => e.message).join(', ')
        },
        { status: 400 }
      );
    }

    const { meter_id, reading_value, reason, notes } = validationResult.data;

    // Initialize Supabase client
    const supabase = createClient(request);

    // Get current user
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json<ErrorResponse>(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }

    // Validate meter ownership (REQ-3.1)
    // Fetch meter with hostel relationship to verify ownership
    const { data: meter, error: meterError } = await supabase
      .from('electricity_meters')
      .select(`
        id,
        hostel_id,
        room_id,
        meter_number,
        status,
        hostels!inner (
          id,
          owner_id
        )
      `)
      .eq('id', meter_id)
      .single();

    if (meterError || !meter) {
      return NextResponse.json<ErrorResponse>(
        { error: 'Meter not found' },
        { status: 404 }
      );
    }

    // Verify user owns the hostel (REQ-3.1)
    const hostel = meter.hostels as any;
    if (hostel.owner_id !== user.id) {
      return NextResponse.json<ErrorResponse>(
        { error: 'You do not have permission to record readings for this meter' },
        { status: 403 }
      );
    }

    // Verify meter is active
    if (meter.status !== 'active') {
      return NextResponse.json<ErrorResponse>(
        { error: 'Cannot record reading for inactive meter' },
        { status: 400 }
      );
    }

    // Get previous reading for validation and response (REQ-13.3)
    const { data: previousReading } = await supabase
      .from('meter_readings')
      .select('reading_value, reading_timestamp')
      .eq('meter_id', meter_id)
      .order('reading_timestamp', { ascending: false })
      .limit(1)
      .maybeSingle();

    // -------------------------------------------------------------------------
    // AUTOMATIC ALLOCATION CHANGE DETECTION
    // Determine the authoritative reason based on database state
    // -------------------------------------------------------------------------
    let effectiveReason = reason;
    let occupancyChanged = false;
    const warnings: string[] = [];

    if (!previousReading) {
      // First reading on this meter must establish baseline benchmark
      effectiveReason = 'initial';
    } else {
      // Meter has prior readings. Check authoritative room allocations vs. open segment occupants
      let openSegment: { id?: string; segment_occupants?: Array<{ id?: string; allocation_id?: string | null; student_id?: string }> } | null = null;
      let activeAllocations: Array<{ id: string; student_id?: string; student_name?: string; active?: boolean }> | null = null;
      let pendingEvents: Array<{ id: string }> | null = null;

      try {
        if (typeof supabaseServer?.from === 'function') {
          const segQuery = supabaseServer.from('billing_segments');
          if (segQuery && typeof segQuery.select === 'function') {
            const { data } = await segQuery
              .select(`
                id,
                segment_occupants (
                  id,
                  allocation_id,
                  student_id
                )
              `)
              .eq('room_id', meter.room_id)
              .is('end_date', null)
              .order('start_date', { ascending: false })
              .limit(1)
              .maybeSingle();
            openSegment = data;
          }

          const allocQuery = supabaseServer.from('room_allocations');
          if (allocQuery && typeof allocQuery.select === 'function') {
            const { data } = await allocQuery
              .select('id, student_id, student_name, active')
              .eq('room_id', meter.room_id)
              .eq('active', true);
            activeAllocations = data;
          }

          const eventQuery = supabaseServer.from('occupancy_change_events');
          if (eventQuery && typeof eventQuery.select === 'function') {
            const { data } = await eventQuery
              .select('id')
              .eq('room_id', meter.room_id)
              .eq('status', 'pending_reading');
            pendingEvents = data;
          }
        }
      } catch (checkErr) {
        console.warn('[readings/record] Allocation detection notice:', checkErr);
      }

      const openOccupantAllocIds = new Set(
        ((openSegment?.segment_occupants as any[]) || []).map((o: any) => o.allocation_id).filter(Boolean)
      );
      const currentAllocations = activeAllocations || [];
      const currentAllocIds = new Set(currentAllocations.map((a: any) => a.id));

      const hasJoining = currentAllocations.some((a: any) => !openOccupantAllocIds.has(a.id));
      const hasLeaving = ((openSegment?.segment_occupants as any[]) || []).some((o: any) => !currentAllocIds.has(o.allocation_id));
      const hasPendingEvents = Boolean(pendingEvents && pendingEvents.length > 0);
      const hasNoOpenSegmentWithStudents = !openSegment && currentAllocations.length > 0;

      if (hasJoining || hasLeaving || hasPendingEvents || hasNoOpenSegmentWithStudents) {
        // An allocation change genuinely exists!
        occupancyChanged = true;
        effectiveReason = 'occupancy_change';
        if (reason === 'initial') {
          warnings.push('Room allocation change automatically detected; processed as a new allocation segment instead of initial baseline to protect prior billing.');
        }
      } else if (reason === 'initial') {
        // Prior readings already exist and no allocation change occurred.
        // Selecting initial would orphan the open segment. Convert to month_end.
        effectiveReason = 'month_end';
        warnings.push('Meter already has benchmark readings; recorded as month-end reading to close the current billing cycle.');
      }
    }

    // Record the reading with locking and segment operations
    const result = await recordMeterReadingWithLock(
      meter_id,
      reading_value,
      effectiveReason,
      user.id,
      notes,
      supabase
    );

    // Calculate consumption (avoid IEEE-754 decimal noise)
    const consumption = previousReading
      ? Number((Number(reading_value) - Number(previousReading.reading_value)).toFixed(2))
      : reading_value;

    // Compile warnings
    if (consumption > 1000) {
      warnings.push(`High consumption detected: ${consumption.toFixed(2)} units since last reading`);
    }

    // Return successful response
    return NextResponse.json<RecordReadingResponse>(
      {
        success: true,
        reading_id: result.readingId,
        segments_affected: result.segmentsAffected,
        previous_reading: previousReading ? {
          value: previousReading.reading_value,
          timestamp: previousReading.reading_timestamp
        } : null,
        consumption,
        warnings,
        detected_reason: effectiveReason,
        occupancy_changed: occupancyChanged
      },
      { status: 201 }
    );

  } catch (error: any) {
    console.error('Error recording meter reading:', error);

    // Handle specific error types
    if (
      error.code === 'PGRST202' ||
      error.code === '42883' ||
      error.code === 'ATOMIC_RPC_UNAVAILABLE' ||
      error.statusCode === 503
    ) {
      return NextResponse.json<ErrorResponse>(
        {
          error: 'Meter recording temporarily unavailable',
          details: error.message || 'Atomic meter reading service is currently unavailable until database migrations are applied.'
        },
        { status: 503 }
      );
    }

    if (
      error.code === '42501' ||
      error.message?.includes('violates row-level security policy') ||
      error.message?.includes('Unauthorized')
    ) {
      return NextResponse.json<ErrorResponse>(
        {
          error: 'Permission denied',
          details: 'You do not have permission to record readings for this meter.'
        },
        { status: 403 }
      );
    }

    if (error.message?.includes('less than previous reading')) {
      return NextResponse.json<ErrorResponse>(
        {
          error: 'Invalid reading value',
          details: error.message
        },
        { status: 400 }
      );
    }

    if (error.message?.includes('Duplicate reading') || error.message?.includes('uq_reading_deduplication') || error.code === '23505') {
      return NextResponse.json<ErrorResponse>(
        {
          error: 'Duplicate reading',
          details: 'A reading with the same value has already been recorded recently.'
        },
        { status: 409 }
      );
    }

    if (error.message?.includes('before segment start_date') || error.message?.includes('before previous reading timestamp')) {
      return NextResponse.json<ErrorResponse>(
        {
          error: 'Invalid reading timestamp',
          details: 'Reading timestamp cannot be earlier than the previous reading.'
        },
        { status: 400 }
      );
    }

    if (error.message?.includes('No electricity rate found')) {
      return NextResponse.json<ErrorResponse>(
        {
          error: 'Configuration error',
          details: 'No electricity rate configured for this hostel. Please set a rate before recording readings.'
        },
        { status: 400 }
      );
    }

    // Generic error response
    return NextResponse.json<ErrorResponse>(
      {
        error: 'Failed to record meter reading',
        details: error.message || 'An unexpected error occurred'
      },
      { status: 500 }
    );
  }
}
