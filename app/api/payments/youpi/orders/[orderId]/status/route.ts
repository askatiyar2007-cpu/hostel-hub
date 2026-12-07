import { NextRequest } from 'next/server';
import { handleYoupiGetOrderStatus } from '@/lib/payments/youpi-handlers';

export async function GET(
  req: NextRequest,
  context: { params: { orderId: string } }
) {
  return handleYoupiGetOrderStatus(req, context.params.orderId);
}
