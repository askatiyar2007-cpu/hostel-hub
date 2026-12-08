import { NextRequest } from 'next/server';
import { handleOwnerYoupiVerifyPost } from '@/lib/payments/youpi-ui-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  return handleOwnerYoupiVerifyPost(req);
}
