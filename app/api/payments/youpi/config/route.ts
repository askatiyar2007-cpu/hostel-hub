import { NextRequest } from 'next/server';
import { handleYoupiConfigGet } from '@/lib/payments/youpi-ui-handlers';

export async function GET(req: NextRequest) {
  return handleYoupiConfigGet(req);
}
