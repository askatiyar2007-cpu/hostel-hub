import type { SupabaseClient } from '@supabase/supabase-js';

export interface ResolvedStudentAllocationResult {
  studentRecord: any | null;
  candidateStudentIds: string[];
  allocation: any | null;
}

/**
 * Resolves the authoritative student record and active room allocation
 * consistently across non-electricity student portal pages (Dashboard, Bills, Settings).
 * Never mutates database records or fabricates fallback rooms.
 */
export async function resolveAuthoritativeStudentAllocation({
  supabase,
  profileId,
  userId,
  email,
}: {
  supabase: SupabaseClient<any>;
  profileId?: string | null;
  userId?: string | null;
  email?: string | null;
}): Promise<ResolvedStudentAllocationResult> {
  if (!profileId && !userId && !email) {
    return { studentRecord: null, candidateStudentIds: [], allocation: null };
  }

  let primaryStudent: any | null = null;
  const studentRows: any[] = [];
  const seenStudentRowIds = new Set<string>();

  const pushStudentRow = (row: any) => {
    if (row?.id && !seenStudentRowIds.has(row.id)) {
      seenStudentRowIds.add(row.id);
      studentRows.push(row);
    }
  };

  if (profileId) {
    const { data, error } = await supabase
      .from('students')
      .select('id, profile_id, status, created_at')
      .eq('profile_id', profileId)
      .limit(5);

    if (error) {
      console.error('[resolveStudentAllocation] Error querying students by profile_id:', error);
    } else if (data && data.length > 0) {
      data.forEach(pushStudentRow);
      primaryStudent = data[0];
    }
  }

  const normalizedEmail = email?.trim();
  if (normalizedEmail) {
    const { data: emailStudents, error: emailErr } = await supabase
      .from('students')
      .select('id, profile_id, status, created_at')
      .ilike('student_email', normalizedEmail)
      .limit(5);

    if (!emailErr && emailStudents && emailStudents.length > 0) {
      emailStudents.forEach(pushStudentRow);
      if (!primaryStudent) {
        primaryStudent = emailStudents[0];
      }
    }
  }

  const candidateIds: string[] = [];
  const addCandidateId = (id?: string | null) => {
    if (id && !candidateIds.includes(id)) {
      candidateIds.push(id);
    }
  };

  studentRows.forEach((s) => addCandidateId(s.id));
  addCandidateId(profileId);
  addCandidateId(userId);

  let allocation: any | null = null;

  if (candidateIds.length > 0) {
    const { data: allocList, error: allocErr } = await supabase
      .from('room_allocations')
      .select('*, rooms(*, hostels(*))')
      .in('student_id', candidateIds)
      .eq('active', true)
      .order('created_at', { ascending: false })
      .limit(1);

    if (allocErr) {
      throw allocErr;
    }

    if (allocList && allocList.length > 0) {
      allocation = allocList[0];
    }
  }

  if (!allocation && normalizedEmail) {
    const { data: emailAllocs, error: emailAllocErr } = await supabase
      .from('room_allocations')
      .select('*, rooms(*, hostels(*))')
      .ilike('student_email', normalizedEmail)
      .eq('active', true)
      .order('created_at', { ascending: false })
      .limit(1);

    if (emailAllocErr) {
      throw emailAllocErr;
    }

    if (emailAllocs && emailAllocs.length > 0) {
      allocation = emailAllocs[0];
    }
  }

  if (!allocation) {
    return {
      studentRecord: primaryStudent,
      candidateStudentIds: candidateIds,
      allocation: null,
    };
  }

  // Ensure nested hostels and rooms are populated consistently
  if (allocation.rooms && !allocation.hostels) {
    const roomObj = Array.isArray(allocation.rooms) ? allocation.rooms[0] : allocation.rooms;
    if (roomObj?.hostels) {
      allocation.hostels = Array.isArray(roomObj.hostels) ? roomObj.hostels[0] : roomObj.hostels;
    }
  }

  if (allocation.room_id && (!allocation.rooms || !allocation.hostels)) {
    const { data: roomData, error: roomError } = await supabase
      .from('rooms')
      .select('*, hostels(*)')
      .eq('id', allocation.room_id)
      .maybeSingle();

    if (!roomError && roomData) {
      allocation = {
        ...allocation,
        rooms: roomData,
        hostels: Array.isArray(roomData.hostels) ? roomData.hostels[0] : roomData.hostels,
      };
    }
  }

  // If allocation links to a specific student record, prefer that as authoritative studentRecord
  addCandidateId(allocation.student_id);
  const matchedStudent =
    studentRows.find((s) => s.id === allocation.student_id) ||
    primaryStudent ||
    (allocation.student_id ? { id: allocation.student_id, profile_id: profileId ?? null } : null);

  return {
    studentRecord: matchedStudent,
    candidateStudentIds: candidateIds,
    allocation,
  };
}

/**
 * Parses an ISO date or YYYY-MM-DD string into a local midnight Date to prevent
 * UTC offset shifts around due-date day boundaries.
 */
export function parseLocalDateOnly(dateInput?: string | null): Date | null {
  if (!dateInput) return null;
  const isoDateMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateInput).trim());
  if (isoDateMatch) {
    const year = Number(isoDateMatch[1]);
    const month = Number(isoDateMatch[2]) - 1;
    const day = Number(isoDateMatch[3]);
    const parsed = new Date(year, month, day);
    parsed.setHours(0, 0, 0, 0);
    return parsed;
  }
  const fallback = new Date(dateInput);
  if (Number.isNaN(fallback.getTime())) return null;
  fallback.setHours(0, 0, 0, 0);
  return fallback;
}

export type FeeDisplayCategory =
  | 'paid'
  | 'partially_paid'
  | 'pending_verification'
  | 'overdue'
  | 'pending'
  | 'upcoming'
  | 'cancelled';

export interface FeeDisplayMeta {
  category: FeeDisplayCategory;
  label: string;
  badgeClass: string;
}

/**
 * Computes consistent, accurate fee status labels and badge styles across Student
 * Dashboard and Student Bills without conflating Overdue and Upcoming with Pending.
 */
export function getFeeDisplayMeta(fee: any, referenceDate: Date = new Date()): FeeDisplayMeta {
  const rawStatus = String(fee?.payment_status || fee?.status || 'pending').toLowerCase();

  if (rawStatus === 'cancelled') {
    return {
      category: 'cancelled',
      label: 'Cancelled',
      badgeClass: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300 border border-slate-200 dark:border-slate-700',
    };
  }

  if (rawStatus === 'paid') {
    return {
      category: 'paid',
      label: 'Paid',
      badgeClass: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-200/70 dark:border-emerald-800',
    };
  }

  if (rawStatus === 'pending_verification') {
    return {
      category: 'pending_verification',
      label: 'Pending Verification',
      badgeClass: 'bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300 border border-blue-200/70 dark:border-blue-800',
    };
  }

  if (rawStatus === 'partially_paid') {
    return {
      category: 'partially_paid',
      label: 'Partially Paid',
      badgeClass: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200/70 dark:border-amber-800',
    };
  }

  const today = new Date(referenceDate);
  today.setHours(0, 0, 0, 0);
  const due = parseLocalDateOnly(fee?.due_date);

  if (rawStatus === 'overdue' || (due && due.getTime() < today.getTime())) {
    return {
      category: 'overdue',
      label: 'Overdue',
      badgeClass: 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300 border border-rose-200/70 dark:border-rose-800',
    };
  }

  if (due) {
    const isCurrentMonthOrSooner =
      due.getFullYear() < today.getFullYear() ||
      (due.getFullYear() === today.getFullYear() && due.getMonth() <= today.getMonth());
    const diffDays = Math.ceil((due.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));

    if (!isCurrentMonthOrSooner && diffDays > 30) {
      return {
        category: 'upcoming',
        label: 'Upcoming',
        badgeClass: 'bg-slate-100 text-slate-700 dark:bg-slate-800/80 dark:text-slate-300 border border-slate-200 dark:border-slate-700',
      };
    }
  }

  return {
    category: 'pending',
    label: 'Pending',
    badgeClass: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200/70 dark:border-amber-800',
  };
}
