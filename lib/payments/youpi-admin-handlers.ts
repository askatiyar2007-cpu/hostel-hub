import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getPaymentServiceClient, PaymentServiceConfigError } from './service-client';
import { validateYoupiBaseUrl, YoupiPaymentGatewayAdapter } from './youpi-adapter';
import { resolveYoupiAdminToken, resolveYoupiBaseUrl } from './youpi-config';
import {
  getOwnerYoupiHostelMappingStatus,
  MerchantMappingError,
  recordYoupiConfigAuditLog,
  resolveHostelYoupiRuntimeConfig,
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

function resolveReceivingAccountProviderEnvironment(
  environment: 'LIVE' | 'TEST' | 'SANDBOX'
): 'LIVE' | 'SANDBOX' {
  return environment === 'LIVE' ? 'LIVE' : 'SANDBOX';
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

    const fetchFn = deps.fetchImpl ?? fetch;

    // Read-only platform-admin diagnostics against YouPI-PG V2 (never exposes tokens or DSNs)
    if (body.action === 'verify_ops') {
      const adminHeaders = { Authorization: `Bearer ${adminToken}` };
      const [liveRes, readyRes, opsRes, merchListRes] = await Promise.all([
        fetchFn(`${baseUrl}/api/v2/health/live`, { signal: AbortSignal.timeout(25_000) }).catch(() => null),
        fetchFn(`${baseUrl}/api/v2/health/ready`, { signal: AbortSignal.timeout(25_000) }).catch(() => null),
        fetchFn(`${baseUrl}/api/v2/ops/metrics`, {
          headers: adminHeaders,
          signal: AbortSignal.timeout(25_000),
        }).catch(() => null),
        fetchFn(`${baseUrl}/api/v2/admin/merchants?limit=50`, {
          headers: adminHeaders,
          signal: AbortSignal.timeout(25_000),
        }).catch(() => null),
      ]);

      let drainResult: Record<string, unknown> | null = null;
      if (body.drainOutbox === true) {
        const drainRes = await fetchFn(`${baseUrl}/api/v2/jobs/drain`, {
          method: 'POST',
          headers: { ...adminHeaders, 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(25_000),
          body: JSON.stringify({ maxJobs: 10, skipGmailPoll: true }),
        }).catch(() => null);
        if (drainRes) {
          drainResult = {
            httpStatus: drainRes.status,
            ok: drainRes.ok,
            body: await drainRes.json().catch(() => null),
          };
        }
      }

      const liveJson = liveRes ? await liveRes.json().catch(() => null) : null;
      const readyJson = readyRes ? await readyRes.json().catch(() => null) : null;
      const opsJson = opsRes ? await opsRes.json().catch(() => null) : null;
      const merchListJson = (merchListRes ? await merchListRes.json().catch(() => null) : null) as {
        count?: number;
        merchants?: Array<{ id?: string; name?: string; status?: string; webhookUrl?: string | null }>;
      } | null;

      return NextResponse.json({
        ok: Boolean(liveRes?.ok && readyRes?.ok && opsRes?.ok),
        healthLive: liveRes ? { httpStatus: liveRes.status, ...((liveJson as Record<string, unknown>) || {}) } : null,
        healthReady: readyRes ? { httpStatus: readyRes.status, ...((readyJson as Record<string, unknown>) || {}) } : null,
        opsMetrics: opsRes ? { httpStatus: opsRes.status, ...((opsJson as Record<string, unknown>) || {}) } : null,
        merchantsSummary: merchListRes
          ? {
              httpStatus: merchListRes.status,
              count: merchListJson?.count ?? (merchListJson?.merchants?.length || 0),
              merchants: (merchListJson?.merchants || []).map((m) => ({
                id: m.id,
                name: m.name,
                status: m.status,
                hasWebhookUrl: Boolean(m.webhookUrl),
              })),
            }
          : null,
        ...(drainResult ? { drainResult } : {}),
      });
    }

    const hostelId = typeof body.hostelId === 'string' ? body.hostelId.trim() : '';
    const requestedOwnerId = typeof body.ownerUserId === 'string' ? body.ownerUserId.trim() : '';
    const rawPayeeVpa = validateOptionalUpiVpa(typeof body.payeeVpa === 'string' ? body.payeeVpa : null);
    const payeeName = typeof body.payeeName === 'string' ? body.payeeName.trim() : '';
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : 'Primary Rent UPI';
    const rawEnv = typeof body.environment === 'string' ? body.environment.trim().toUpperCase() : 'LIVE';
    const environment: 'LIVE' | 'TEST' | 'SANDBOX' =
      rawEnv === 'TEST' || rawEnv === 'SANDBOX' ? rawEnv : 'LIVE';

    if (!UUID_RE.test(hostelId)) {
      return NextResponse.json({ error: 'Valid hostelId UUID is required' }, { status: 400 });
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

    // Never invent a UPI ID: if payeeVpa is omitted, resolve unambiguously from owner's active payment_methods
    let payeeVpa = rawPayeeVpa;
    if (!payeeVpa) {
      const { data: upiMethods } = await serviceClient
        .from('payment_methods')
        .select('id, upi_id, account_holder_name')
        .eq('hostel_id', hostel.id)
        .eq('owner_id', hostel.owner_id)
        .eq('payment_type', 'upi')
        .eq('is_active', true);

      const distinctVpas = Array.from(
        new Set(
          (Array.isArray(upiMethods) ? upiMethods : [])
            .map((pm: { upi_id?: string | null }) => validateOptionalUpiVpa(pm.upi_id))
            .filter((v): v is string => Boolean(v))
        )
      );
      if (distinctVpas.length !== 1) {
        return NextResponse.json(
          {
            error:
              distinctVpas.length === 0
                ? 'Valid receiving UPI VPA (payeeVpa) is required; none found in active hostel payment methods.'
                : 'Multiple active manual UPI IDs exist for this hostel; specify exact payeeVpa explicitly.',
            code: 'VERIFIED_UPI_ID_REQUIRED',
          },
          { status: 400 }
        );
      }
      payeeVpa = distinctVpas[0];
    }

    // Idempotent duplicate provisioning guard per hostel
    const existingMapping = await getOwnerYoupiHostelMappingStatus(serviceClient, hostel.owner_id, hostel.id);
    if (existingMapping.configured && existingMapping.externalReceivingAccountId) {
      const existingVpa = (existingMapping.payeeVpa || '').trim().toLowerCase();
      if (existingVpa === payeeVpa) {
        let liveVerification: Record<string, unknown> | null = null;
        if (body.verifyLive === true) {
          const runtime = await resolveHostelYoupiRuntimeConfig(serviceClient, hostel.id);
          const adapter = new YoupiPaymentGatewayAdapter({
            baseUrl,
            merchantId: runtime.externalMerchantId,
            apiKey: runtime.apiKey,
            timeoutMs: 25_000,
            fetchImpl: fetchFn,
          });
          const [meRes, raRes] = await Promise.all([
            adapter.getMerchantMeV2(),
            adapter.getReceivingAccountV2(runtime.externalReceivingAccountId),
          ]);
          liveVerification = {
            merchantOk: meRes.ok,
            receivingAccountOk: raRes.ok,
            receivingAccountVpa: raRes.receivingAccount?.vpa ?? null,
            receivingAccountActive: raRes.receivingAccount?.isActive ?? null,
          };
        }
        return NextResponse.json(
          {
            provisioned: true,
            idempotentReplay: true,
            reusedMerchant: true,
            reusedReceivingAccount: true,
            mapping: existingMapping,
            ...(liveVerification ? { liveVerification } : {}),
          },
          { status: 200 }
        );
      }

      return NextResponse.json(
        {
          error: `Hostel already has an active YouPI receiving account (${existingVpa || 'configured'}) with a different UPI VPA.`,
          code: 'HOSTEL_ALREADY_PROVISIONED',
          existingPayeeVpa: existingMapping.payeeVpa,
        },
        { status: 409 }
      );
    }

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
          signal: AbortSignal.timeout(25_000),
          body: JSON.stringify({
            label,
            vpa: payeeVpa,
            payeeName: effectivePayeeName,
            isActive: true,
            isPrimary: false,
            concurrencyMode: 'MULTI_ORDER',
            paymentMode: 'DIRECT_UPI',
            providerEnvironment: resolveReceivingAccountProviderEnvironment(environment),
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
        signal: AbortSignal.timeout(25_000),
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
            paymentMode: 'DIRECT_UPI',
            providerEnvironment: resolveReceivingAccountProviderEnvironment(environment),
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

    let liveVerification: Record<string, unknown> | null = null;
    if (body.verifyLive === true) {
      const runtime = await resolveHostelYoupiRuntimeConfig(serviceClient, hostel.id);
      const adapter = new YoupiPaymentGatewayAdapter({
        baseUrl,
        merchantId: runtime.externalMerchantId,
        apiKey: runtime.apiKey,
        timeoutMs: 25_000,
        fetchImpl: fetchFn,
      });
      const [meRes, raRes] = await Promise.all([
        adapter.getMerchantMeV2(),
        adapter.getReceivingAccountV2(runtime.externalReceivingAccountId),
      ]);
      liveVerification = {
        merchantOk: meRes.ok,
        receivingAccountOk: raRes.ok,
        receivingAccountVpa: raRes.receivingAccount?.vpa ?? null,
        receivingAccountActive: raRes.receivingAccount?.isActive ?? null,
      };
    }

    return NextResponse.json(
      {
        provisioned: true,
        idempotentReplay: false,
        reusedMerchant,
        reusedReceivingAccount: false,
        mapping,
        ...(liveVerification ? { liveVerification } : {}),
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
