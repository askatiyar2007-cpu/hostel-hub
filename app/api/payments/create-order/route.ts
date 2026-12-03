import { NextRequest } from 'next/server';
import { handleCreateOrder } from '@/lib/payments/handlers';

export async function POST(req: NextRequest) {
  return handleCreateOrder(req);
}
