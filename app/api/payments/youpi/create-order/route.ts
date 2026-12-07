import { NextRequest } from 'next/server';
import { handleYoupiCreateOrder } from '@/lib/payments/youpi-handlers';

export async function POST(req: NextRequest) {
  return handleYoupiCreateOrder(req);
}
