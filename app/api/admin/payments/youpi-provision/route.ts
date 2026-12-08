import { NextRequest } from 'next/server';
import { handleAdminYoupiProvisionPost } from '@/lib/payments/youpi-admin-handlers';

export async function POST(req: NextRequest) {
  return handleAdminYoupiProvisionPost(req);
}
