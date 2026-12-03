import { NextRequest } from 'next/server';
import { handlePaymentWebhook } from '@/lib/payments/handlers';

export async function POST(req: NextRequest) {
  return handlePaymentWebhook(req);
}
