import { NextRequest } from 'next/server';
import { handleVerifyPayment } from '@/lib/payments/handlers';
import { isYoupiProviderSelected } from '@/lib/payments/youpi-config';
import { handleYoupiVerifyPayment } from '@/lib/payments/youpi-handlers';

export async function POST(req: NextRequest) {
  if (isYoupiProviderSelected()) {
    return handleYoupiVerifyPayment(req);
  }
  return handleVerifyPayment(req);
}
