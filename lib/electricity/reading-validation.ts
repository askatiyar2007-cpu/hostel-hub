/**
 * Meter Reading Validation & Atomic Recording Logic
 * Implementation of REQ-3, REQ-4 from requirements.md
 * Design reference: Section 3.2.1
 */

import { supabaseServer } from '@/lib/supabase/server';
import type { ValidationResult, ReadingReason, RecordReadingResult } from '@/types/electricity';

export interface AtomicRpcError extends Error {
  code?: string;
  statusCode?: number;
  details?: string;
  hint?: string;
  cause?: unknown;
}

function createAtomicRpcError(
  message: string,
  opts?: { code?: string; statusCode?: number; details?: string; hint?: string; cause?: unknown }
): AtomicRpcError {
  const err = new Error(message) as AtomicRpcError;
  if (opts?.code) err.code = opts.code;
  if (opts?.statusCode) err.statusCode = opts.statusCode;
  if (opts?.details) err.details = opts.details;
  if (opts?.hint) err.hint = opts.hint;
  if (opts?.cause !== undefined) err.cause = opts.cause;
  return err;
}

/**
 * Validates a meter reading before insertion
 * 
 * Requirements:
 * - REQ-3.3, REQ-4.3: Validate reading_value >= previous reading
 * - REQ-4.7: Return previous reading for UI confirmation
 * - REQ-4.8: Warn if consumption > 1000 units
 * 
 * @param meterId - UUID of the electricity meter
 * @param newReadingValue - New reading value to validate
 * @param _newTimestamp - Timestamp of the new reading
 * @returns ValidationResult with isValid flag, previous reading, and warnings
 */
export async function validateMeterReading(
  meterId: string,
  newReadingValue: number,
  _newTimestamp: Date,
  authClient?: any
): Promise<ValidationResult> {
  const warnings: string[] = [];
  const db = authClient || supabaseServer;

  // Step 1: Fetch most recent previous reading
  const { data: previousReading, error: fetchError } = await db
    .from('meter_readings')
    .select('reading_value, reading_timestamp')
    .eq('meter_id', meterId)
    .order('reading_timestamp', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (fetchError) {
    throw new Error(`Failed to fetch previous reading: ${fetchError.message}`);
  }

  // Step 2: If no previous reading exists, accept this as first reading
  if (!previousReading) {
    return {
      isValid: true,
      previousReading: undefined,
      warnings: []
    };
  }

  const prevValue = previousReading.reading_value;
  const prevTimestamp = new Date(previousReading.reading_timestamp);

  // Step 3: Validate reading value (REQ-3.3, REQ-4.3)
  if (newReadingValue < prevValue) {
    return {
      isValid: false,
      previousReading: {
        value: prevValue,
        timestamp: prevTimestamp
      },
      warnings: [
        `Reading value ${newReadingValue} is less than previous reading ${prevValue}`
      ]
    };
  }

  // Step 4: High consumption warning (REQ-4.8)
  const consumption = newReadingValue - prevValue;
  if (consumption > 1000) {
    warnings.push(
      `High consumption detected: ${consumption} units. Please confirm this is correct.`
    );
  }

  return {
    isValid: true,
    previousReading: {
      value: prevValue,
      timestamp: prevTimestamp
    },
    warnings
  };
}

/**
 * Records a meter reading strictly via the atomic PostgreSQL RPC.
 *
 * Fails closed whenever record_meter_reading_atomic() is unavailable or
 * returns an invalid response, preventing non-transactional orphaned readings
 * or partially updated billing segments under production RLS.
 *
 * @param meterId - UUID of the electricity meter
 * @param readingValue - Reading value in kWh
 * @param reason - Reason for reading (occupancy_change, month_end, manual_check, initial)
 * @param recordedBy - UUID of user recording the reading
 * @param notes - Optional notes
 * @param authClient - Optional authenticated Supabase client
 * @returns RecordReadingResult with readingId and affected segment IDs
 */
export async function recordMeterReading(
  meterId: string,
  readingValue: number,
  reason: ReadingReason,
  recordedBy: string,
  notes?: string,
  authClient?: any
): Promise<RecordReadingResult> {
  const db = authClient !== undefined ? authClient : supabaseServer;

  if (!db || typeof db.rpc !== 'function') {
    throw createAtomicRpcError(
      'Atomic meter reading service is unavailable: database RPC client is not configured.',
      { code: 'ATOMIC_RPC_UNAVAILABLE', statusCode: 503 }
    );
  }

  const { data: rpcData, error: rpcError } = await db.rpc('record_meter_reading_atomic', {
    p_meter_id: meterId,
    p_reading_value: readingValue,
    p_reason: reason,
    p_recorded_by: recordedBy,
    p_notes: notes || null
  });

  if (rpcError) {
    const msg = rpcError.message || '';
    const isMissingRpc =
      rpcError.code === 'PGRST202' ||
      rpcError.code === '42883' ||
      /Could not find the function|function .*record_meter_reading_atomic.* does not exist/i.test(msg);

    if (isMissingRpc) {
      throw createAtomicRpcError(
        'Electricity meter recording service requires database migration (record_meter_reading_atomic unavailable). Please apply pending migrations before recording readings.',
        {
          code: rpcError.code || 'ATOMIC_RPC_UNAVAILABLE',
          statusCode: 503,
          details: rpcError.details,
          hint: rpcError.hint,
          cause: rpcError
        }
      );
    }

    throw createAtomicRpcError(
      msg || 'Failed to record meter reading atomically',
      {
        code: rpcError.code,
        details: rpcError.details,
        hint: rpcError.hint,
        cause: rpcError
      }
    );
  }

  let payload: unknown = rpcData;
  if (typeof rpcData === 'string') {
    try {
      payload = JSON.parse(rpcData);
    } catch {
      throw createAtomicRpcError(
        'Malformed JSON response returned by record_meter_reading_atomic',
        { code: 'INVALID_RPC_RESPONSE', statusCode: 500 }
      );
    }
  }

  const parsedPayload =
    payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;

  if (!parsedPayload || typeof parsedPayload.reading_id !== 'string' || !parsedPayload.reading_id) {
    throw createAtomicRpcError(
      'Empty or malformed response returned by record_meter_reading_atomic',
      { code: 'INVALID_RPC_RESPONSE', statusCode: 500 }
    );
  }

  return {
    readingId: parsedPayload.reading_id,
    segmentsAffected: Array.isArray(parsedPayload.segments_affected)
      ? (parsedPayload.segments_affected as string[])
      : []
  };
}
