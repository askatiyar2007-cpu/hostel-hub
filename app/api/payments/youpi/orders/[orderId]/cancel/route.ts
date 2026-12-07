import { NextRequest } from 'next/server';
import { handleYoupiCancelOrder } from '@/lib/payments/youpi-handlers';

export async function POST(
  req: NextRequest,
  context: { params: { orderId: string } }
) {
  return handleYoupiCancelOrder(req, context.params.orderId);
}
