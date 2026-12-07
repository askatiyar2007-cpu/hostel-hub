import { NextRequest } from 'next/server';
import {
  handleOwnerYoupiObserversGet,
  handleOwnerYoupiObserversPost,
} from '@/lib/payments/youpi-ui-handlers';

export async function GET(req: NextRequest) {
  return handleOwnerYoupiObserversGet(req);
}

export async function POST(req: NextRequest) {
  return handleOwnerYoupiObserversPost(req);
}
