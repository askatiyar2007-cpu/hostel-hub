import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getPaymentServiceClient, PaymentServiceConfigError } from './service-client';
import { validateYoupiBaseUrl } from './youpi-adapter';
import { resolveYoupiAdminToken, resolveYoupiBaseUrl } from './youpi-config';
import {
  MerchantMappingError,
  recordYoupiConfigAuditLog,
  upsertOwnerYoupiHostelMapping,
  validateOptionalUpiVpa,
} from './youpi-merchant-store';
import { MerchantCredentialCryptoError } from './credentials-crypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface YoupiAdminProvisionDeps {
  isAdminAuthorized?: (req: NextRequest) => boolean;
  getServiceClient?: () => SupabaseClient;
  getBaseUrl?: () => string | null;
  getAdminToken?: () => string | null;
  fetchImpl?: typeof fetch;
  getAppOrigin?: (req: NextRequest) => string;
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Verifies dedicated platform-admin provisioning authorization server-side.
 * Never reuses YOUPI_PG_ADMIN_TOKEN or grants provisioning access to hostel_owner/student tokens.
 */
export function isPlatformAdminProvisionAuthorized(req: NextRequest): boolean {
  const configuredSecret = process.env.STAYKOSH_PLATFORM_ADMIN_SECRET?.trim() || '';
  if (!configuredSecret || configuredSecret.length < 24) {
    return false;
  }
  const authHeader = req.headers.get('authorization')?.trim() || '';
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  const bearerToken = match ? match[1].trim() : '';
  return Boolean(bearerToken && safeTokenEquals(bearerToken, configuredSecret));
}

function resolveStaykoshAppOrigin(req: NextRequest): string {
  const configured =
    process.env.NEXT_PUBLIC_APP_URL?.trim() ||
    process.env.STAYKOSH_APP_URL?.trim() ||
    '';
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured.replace(/\/+$/, '');
  }
  return new URL(req.url).origin;
}

/**
 * POST /api/admin/payments/youpi-provision
 *
 * Restricted platform-admin endpoint that provisions a merchant & receiving UPI account
 * on YouPI-PG V2 using server-side YOUPI_PG_ADMIN_TOKEN, encrypts credentials with
 * AES-256-GCM, and atomically binds the hostel mapping in StayKosh without ever returning
 * admin tokens, merchant API keys, or webhook secrets to any client.
 */
export async function handleAdminYoupiProvisionPost(
  req: NextRequest,
  deps: YoupiAdminProvisionDeps = {}
): Promise<NextResponse> {
  try {
    const authorized = (deps.isAdminAuthorized ?? isPlatformAdminProvisionAuthorized)(req);
    if (!authorized) {
      return NextResponse.json(
        {
          error: 'Forbidden: Platform admin authorization required to provision YouPI-PG merchants.',
          code: 'PLATFORM_ADMIN_REQUIRED',
        },
        { status: 403 }
      );
    }

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    const hostelId = typeof body.hostelId === 'string' ? body.hostelId.trim() : '';
    const requestedOwnerId = typeof body.ownerUserId === 'string' ? body.ownerUserId.trim() : '';
    const payeeVpa = validateOptionalUpiVpa(typeof body.payeeVpa === 'string' ? body.payeeVpa : null);
    const payeeName = typeof body.payeeName === 'string' ? body.payeeName.trim() : '';
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : 'Primary Rent UPI';
    const rawEnv = typeof body.environment === 'string' ? body.environment.trim().toUpperCase() : 'LIVE';
    const environment: 'LIVE' | 'TEST' | 'SANDBOX' =
      rawEnv === 'TEST' || rawEnv === 'SANDBOX' ? rawEnv : 'LIVE';

    if (!UUID_RE.test(hostelId)) {
      return NextResponse.json({ error: 'Valid hostelId UUID is required' }, { status: 400 });
    }
    if (!payeeVpa) {
      return NextResponse.json(
        { error: 'Valid receiving UPI VPA (payeeVpa) is required' },
        { status: 400 }
      );
    }

    const rawBaseUrl = (deps.getBaseUrl ?? resolveYoupiBaseUrl)();
    const allowHttp = process.env.YOUPI_ALLOW_INSECURE_HTTP?.trim().toLowerCase() === 'true';
    const baseUrl = rawBaseUrl ? validateYoupiBaseUrl(rawBaseUrl, allowHttp) : null;
    if (!baseUrl) {
      return NextResponse.json(
        { error: 'YouPI-PG base URL is not configured or insecure', code: 'YOUPI_BASE_URL_MISSING' },
        { status: 503 }
      );
    }

    const adminToken = (deps.getAdminToken ?? resolveYoupiAdminToken)();
    if (!adminToken) {
      return NextResponse.json(
        { error: 'Server-side YOUPI_PG_ADMIN_TOKEN is not configured', code: 'YOUPI_ADMIN_TOKEN_MISSING' },
        { status: 503 }
      );
    }

    const serviceClient = (deps.getServiceClient ?? getPaymentServiceClient)();
    const { data: hostel, error: hostelErr } = await serviceClient
      .from('hostels')
      .select('id, owner_id, name')
      .eq('id', hostelId)
      .maybeSingle();

    if (hostelErr) {
      return NextResponse.json({ error: 'Failed to inspect target hostel' }, { status: 500 });
    }
    if (!hostel) {
      return NextResponse.json({ error: 'Hostel not found' }, { status: 404 });
    }
    if (requestedOwnerId && hostel.owner_id !== requestedOwnerId) {
      return NextResponse.json(
        { error: 'Forbidden: Target hostel does not belong to specified ownerUserId', code: 'FORBIDDEN_HOSTEL_ACCESS' },
        { status: 403 }
      );
    }

    const fetchFn = deps.fetchImpl ?? fetch;
    const effectivePayeeName = payeeName || String(hostel.name || 'StayKosh Hostel');

    // Check if owner already has an active YouPI merchant so sibling hostels share merchant cleanly
    const { data: existingMerch } = await serviceClient
      .from('payment_gateway_merchants')
      .select('id, external_merchant_id, api_key_encrypted, webhook_secret_encrypted, is_active')
      .eq('owner_id', hostel.owner_id)
      .eq('provider', 'youpi')
      .eq('is_active', true)
      .limit(1)
      .maybeSingle();

    let externalMerchantId: string;
    let externalReceivingAccountId: string;
    let issuedApiKey: string | undefined;
    let issuedWebhookSecret: string | undefined;
    let reusedMerchant = false;

    if (
      existingMerch &&
      typeof existingMerch.external_merchant_id === 'string' &&
      existingMerch.api_key_encrypted &&
      existingMerch.webhook_secret_encrypted
    ) {
      reusedMerchant = true;
      externalMerchantId = existingMerch.external_merchant_id;

      const raRes = await fetchFn(
        `${baseUrl}/api/v2/admin/merchants/${encodeURIComponent(externalMerchantId)}/receiving-accounts`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({
            label,
            vpa: payeeVpa,
            payeeName: effectivePayeeName,
            isActive: true,
            isPrimary: false,
            concurrencyMode: 'MULTI_ORDER',
            paymentMode: 'DIRECT_UPI',
            providerEnvironment: environment === 'LIVE' ? 'LIVE' : 'SANDBOX',
          }),
        }
      );

      const raJson = (await raRes.json().catch(() => ({}))) as {
        receivingAccount?: { id?: string };
        error?: string;
      };
      if (!raRes.ok || !raJson.receivingAccount?.id) {
        return NextResponse.json(
          { error: raJson.error || `YouPI admin receiving-account provisioning failed (${raRes.status})` },
          { status: raRes.status >= 400 && raRes.status < 500 ? raRes.status : 502 }
        );
      }
      externalReceivingAccountId = raJson.receivingAccount.id;
    } else {
      const appOrigin = (deps.getAppOrigin ?? resolveStaykoshAppOrigin)(req);
      const webhookUrl = `${appOrigin}/api/payments/youpi/webhook`;

      const merchRes = await fetchFn(`${baseUrl}/api/v2/admin/merchants`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          name: effectivePayeeName,
          email: typeof body.email === 'string' && body.email.trim() ? body.email.trim() : null,
          status: 'ACTIVE',
          webhookUrl,
          feeMode: 'SUBSCRIPTION',
          defaultExpirySeconds: 300,
          metadata: { staykoshHostelId: hostel.id, staykoshOwnerId: hostel.owner_id },
          receivingAccount: {
            label,
            vpa: payeeVpa,
            payeeName: effectivePayeeName,
            isActive: true,
            isPrimary: true,
            concurrencyMode: 'MULTI_ORDER',
          },
          initialCredential: {
            environment: environment === 'SANDBOX' ? 'TEST' : environment,
            scopes: ['payments:read', 'payments:write'],
          },
        }),
      });

      const merchJson = (await merchRes.json().catch(() => ({}))) as {
        merchant?: { id?: string };
        receivingAccount?: { id?: string };
        credential?: { apiKey?: string };
        webhookSecret?: string;
        error?: string;
      };
      if (
        !merchRes.ok ||
        !merchJson.merchant?.id ||
        !merchJson.receivingAccount?.id ||
        !merchJson.credential?.apiKey ||
        !merchJson.webhookSecret
      ) {
        return NextResponse.json(
          { error: merchJson.error || `YouPI admin merchant provisioning failed (${merchRes.status})` },
          { status: merchRes.status >= 400 && merchRes.status < 500 ? merchRes.status : 502 }
        );
      }

      externalMerchantId = merchJson.merchant.id;
      externalReceivingAccountId = merchJson.receivingAccount.id;
      issuedApiKey = merchJson.credential.apiKey;
      issuedWebhookSecret = merchJson.webhookSecret;
    }

    const mapping = await upsertOwnerYoupiHostelMapping(serviceClient, {
      ownerUserId: hostel.owner_id,
      hostelId: hostel.id,
      externalMerchantId,
      externalReceivingAccountId,
      ...(issuedApiKey ? { apiKey: issuedApiKey } : {}),
      ...(issuedWebhookSecret ? { webhookSecret: issuedWebhookSecret } : {}),
      payeeVpa,
      payeeName: effectivePayeeName,
      credentialEnvironment: environment,
      isActive: true,
    });

    await recordYoupiConfigAuditLog(serviceClient, {
      hostelId: hostel.id,
      actorType: 'PLATFORM_ADMIN',
      action: 'ADMIN_PROVISION_YOUPI_HOSTEL',
      nextStatus: 'PROVISIONED',
      details: {
        reusedMerchant,
        externalMerchantId,
        externalReceivingAccountId,
        environment,
      },
    });

    return NextResponse.json(
      {
        provisioned: true,
        reusedMerchant,
        mapping,
      },
      { status: 201 }
    );
  } catch (err: unknown) {
    if (err instanceof MerchantMappingError || err instanceof MerchantCredentialCryptoError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.statusCode });
    }
    if (err instanceof PaymentServiceConfigError) {
      return NextResponse.json({ error: err.message, code: 'CONFIG_ERROR' }, { status: 500 });
    }
    console.error('[YouPI:admin-provision:POST] Error:', err instanceof Error ? err.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error provisioning YouPI hostel' }, { status: 500 });
  }
}
