import { NextRequest } from 'next/server';
import { handleCreateOrder } from '@/lib/payments/handlers';
import { isYoupiProviderSelected } from '@/lib/payments/youpi-config';
import { handleYoupiCreateOrder } from '@/lib/payments/youpi-handlers';

export async function POST(req: NextRequest) {
  if (isYoupiProviderSelected()) {
    return handleYoupiCreateOrder(req);
  }
  return handleCreateOrder(req);
}
