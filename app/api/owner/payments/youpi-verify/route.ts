import { NextRequest } from 'next/server';
import { handleOwnerYoupiVerifyPost } from '@/lib/payments/youpi-ui-handlers';

export async function POST(req: NextRequest) {
  return handleOwnerYoupiVerifyPost(req);
}
