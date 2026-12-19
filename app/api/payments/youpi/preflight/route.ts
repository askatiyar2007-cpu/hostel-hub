import { NextRequest } from 'next/server';
import { handleYoupiPreflightGet } from '@/lib/payments/youpi-preflight';

export async function GET(req: NextRequest) {
  return handleYoupiPreflightGet(req);
}
