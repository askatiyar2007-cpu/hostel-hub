import { NextRequest } from 'next/server';
import { handleYoupiRetryOrder } from '@/lib/payments/youpi-handlers';

export async function POST(
  req: NextRequest,
  context: { params: { orderId: string } }
) {
  return handleYoupiRetryOrder(req, context.params.orderId);
}
