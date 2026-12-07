import { NextRequest } from 'next/server';
import { handleYoupiWebhook } from '@/lib/payments/youpi-handlers';

export async function POST(req: NextRequest) {
  return handleYoupiWebhook(req);
}
