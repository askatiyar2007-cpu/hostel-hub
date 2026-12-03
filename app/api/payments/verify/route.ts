import { NextRequest } from 'next/server';
import { handleVerifyPayment } from '@/lib/payments/handlers';

export async function POST(req: NextRequest) {
  return handleVerifyPayment(req);
}
