import { NextRequest } from 'next/server';
import { handleYoupiCustomerSubmitted } from '@/lib/payments/youpi-handlers';

export async function POST(
  req: NextRequest,
  context: { params: { orderId: string } }
) {
  return handleYoupiCustomerSubmitted(req, context.params.orderId);
}
