import { NextRequest } from 'next/server';
import { handleOwnerYoupiTransactionsGet } from '@/lib/payments/youpi-ui-handlers';

export async function GET(req: NextRequest) {
  return handleOwnerYoupiTransactionsGet(req);
}
