import { NextRequest } from 'next/server';
import { handleOwnerYoupiStatementImportPost } from '@/lib/payments/youpi-ui-handlers';

export async function POST(req: NextRequest) {
  return handleOwnerYoupiStatementImportPost(req);
}
