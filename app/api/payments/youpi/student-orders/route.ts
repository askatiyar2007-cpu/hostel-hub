import { NextRequest } from 'next/server';
import { handleYoupiStudentOrdersGet } from '@/lib/payments/youpi-ui-handlers';

export async function GET(req: NextRequest) {
  return handleYoupiStudentOrdersGet(req);
}
