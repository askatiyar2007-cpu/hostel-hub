import { NextRequest } from 'next/server';
import {
  handleOwnerYoupiMappingGet,
  handleOwnerYoupiMappingUpsert,
} from '@/lib/payments/youpi-handlers';

export async function GET(req: NextRequest) {
  return handleOwnerYoupiMappingGet(req);
}

export async function POST(req: NextRequest) {
  return handleOwnerYoupiMappingUpsert(req);
}

export async function PUT(req: NextRequest) {
  return handleOwnerYoupiMappingUpsert(req);
}
