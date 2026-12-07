import { NextRequest } from 'next/server';
import { handlePaymentWebhook } from '@/lib/payments/handlers';
import { isYoupiProviderSelected } from '@/lib/payments/youpi-config';
import { handleYoupiWebhook } from '@/lib/payments/youpi-handlers';

export async function POST(req: NextRequest) {
  if (isYoupiProviderSelected()) {
    return handleYoupiWebhook(req);
  }
  return handlePaymentWebhook(req);
}
