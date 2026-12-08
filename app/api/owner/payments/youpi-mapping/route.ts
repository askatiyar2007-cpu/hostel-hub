import { NextRequest, NextResponse } from 'next/server';
import {
  handleOwnerYoupiMappingGet,
  handleOwnerYoupiMappingUpsert,
} from '@/lib/payments/youpi-handlers';
import { isPlatformAdminProvisionAuthorized } from '@/lib/payments/youpi-admin-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ADMIN_ONLY_FIELDS = [
  'externalMerchantId',
  'externalReceivingAccountId',
  'apiKey',
  'webhookSecret',
  'credentialEnvironment',
] as const;

async function handleOwnerHttpMappingMutation(req: NextRequest): Promise<NextResponse> {
  if (!isPlatformAdminProvisionAuthorized(req)) {
    let rawBody: Record<string, unknown> | null = null;
    try {
      rawBody = (await req.clone().json()) as Record<string, unknown>;
    } catch {
      rawBody = null;
    }

    if (rawBody && typeof rawBody === 'object') {
      const hasRestrictedField = ADMIN_ONLY_FIELDS.some(
        (key) => rawBody?.[key] !== undefined && rawBody[key] !== null && rawBody[key] !== ''
      );
      if (hasRestrictedField) {
        return NextResponse.json(
          {
            error:
              'Forbidden: External merchant IDs, receiving-account IDs, API keys, and webhook secrets can only be managed by platform administrators.',
            code: 'ADMIN_PROVISIONING_REQUIRED',
          },
          { status: 403 }
        );
      }
    }
  }

  return handleOwnerYoupiMappingUpsert(req);
}

export async function GET(req: NextRequest) {
  return handleOwnerYoupiMappingGet(req);
}

export async function POST(req: NextRequest) {
  return handleOwnerHttpMappingMutation(req);
}

export async function PUT(req: NextRequest) {
  return handleOwnerHttpMappingMutation(req);
}
