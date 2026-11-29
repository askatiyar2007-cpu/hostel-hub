import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';

const MAINTENANCE_MESSAGE =
  'Physical meter replacement is temporarily unavailable for maintenance.';

/**
 * POST /api/meters/:meterId/replace
 *
 * Temporarily disabled until physical meter replacement is backed by a single atomic RPC.
 * Preserves caller authentication and returns HTTP 503 before any database reads/writes.
 */
export async function POST(req: NextRequest) {
  try {
    const supabase = createClient(req);
    const {
      data: { user },
      error: authError
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    return NextResponse.json(
      { error: MAINTENANCE_MESSAGE },
      { status: 503 }
    );
  } catch (error) {
    console.error('[Replace Meter By ID API] Error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
