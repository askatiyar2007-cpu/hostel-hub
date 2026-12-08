import type { SupabaseClient } from '@supabase/supabase-js';
import {
  decryptMerchantSecret,
  encryptMerchantSecret,
  extractYoupiKeyId,
  validateYoupiApiKeyFormat,
  validateYoupiWebhookSecretFormat,
} from './credentials-crypto';

export class MerchantMappingError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode = 400, code = 'MERCHANT_MAPPING_ERROR') {
    super(message);
    this.name = 'MerchantMappingError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const UPI_VPA_RE = /^[a-z0-9._-]{2,256}@[a-z0-9.-]{2,64}$/i;

export function validateOptionalUpiVpa(rawVpa: string | null | undefined): string | null {
  if (rawVpa === null || rawVpa === undefined) return null;
  const clean = String(rawVpa).trim();
  if (!clean) return null;
  if (!UPI_VPA_RE.test(clean) || clean.includes('..')) {
    throw new MerchantMappingError(
      'Invalid Receiving UPI ID format (expected handle@bank, e.g. hostel@okicici).',
      400,
      'INVALID_UPI_VPA'
    );
  }
  return clean.toLowerCase();
}

export async function recordYoupiConfigAuditLog(
  serviceClient: SupabaseClient,
  entry: {
    hostelId: string;
    actorType?: string;
    action: string;
    previousStatus?: string | null;
    nextStatus?: string | null;
    details?: Record<string, unknown>;
  }
): Promise<void> {
  try {
    await serviceClient.from('payment_gateway_audit_logs').insert({
      hostel_id: entry.hostelId,
      provider: 'youpi',
      actor_type: entry.actorType || 'OWNER',
      action: entry.action,
      previous_status: entry.previousStatus ?? null,
      next_status: entry.nextStatus ?? null,
      details: entry.details ?? {},
    });
  } catch {
    // Non-fatal fallback for lightweight mocks or schema lag
  }
}

export interface HostelYoupiRuntimeConfig {
  hostelAccountId: string;
  hostelId: string;
  ownerId: string;
  gatewayMerchantId: string;
  externalMerchantId: string;
  externalReceivingAccountId: string;
  payeeVpa: string | null;
  payeeName: string | null;
  credentialKeyId: string | null;
  credentialEnvironment: 'LIVE' | 'TEST' | 'SANDBOX';
  apiKey: string;
  webhookSecret: string;
  previousWebhookSecrets: string[];
}

export interface RedactedYoupiVerificationSummary {
  verified: boolean;
  checkedAt: string | null;
  status: string | null;
  summary?: string | null;
  checks?: {
    mappingPresent?: boolean;
    upstreamReachable?: boolean;
    merchantActive?: boolean;
    receivingAccountActive?: boolean;
    vpaMatches?: boolean;
    webhookConfigured?: boolean;
  };
}

export interface RedactedHostelYoupiMapping {
  hostelId: string;
  hostelName?: string | null;
  configured: boolean;
  hostelAccountId: string | null;
  externalMerchantId: string | null;
  externalReceivingAccountId: string | null;
  paymentMethodId: string | null;
  payeeVpa: string | null;
  payeeName: string | null;
  credentialKeyId: string | null;
  credentialEnvironment: 'LIVE' | 'TEST' | 'SANDBOX' | null;
  hasApiKey: boolean;
  hasWebhookSecret: boolean;
  hasPreviousWebhookSecret: boolean;
  isActive: boolean;
  updatedAt: string | null;
  lastVerification?: RedactedYoupiVerificationSummary | null;
}

/**
 * Redacted status view safe for ordinary hostel owner browsers.
 * Excludes internal externalMerchantId, externalReceivingAccountId,
 * credentialKeyId, API keys, webhook secrets, and provisioning IDs.
 */
export interface OwnerSafeHostelYoupiStatus {
  hostelId: string;
  hostelName?: string | null;
  configured: boolean;
  merchantConnected: boolean;
  receivingAccountConnected: boolean;
  paymentNotificationsConnected: boolean;
  paymentMethodId: string | null;
  payeeVpa: string | null;
  payeeName: string | null;
  credentialEnvironment: 'LIVE' | 'TEST' | 'SANDBOX' | null;
  isActive: boolean;
  updatedAt: string | null;
  lastVerification?: RedactedYoupiVerificationSummary | null;
}

export function sanitizeMappingForOwnerUi(
  mapping: RedactedHostelYoupiMapping
): OwnerSafeHostelYoupiStatus {
  return {
    hostelId: mapping.hostelId,
    hostelName: mapping.hostelName ?? null,
    configured: Boolean(mapping.configured),
    merchantConnected: Boolean(mapping.hasApiKey),
    receivingAccountConnected: Boolean(
      mapping.hostelAccountId && mapping.externalReceivingAccountId
    ),
    paymentNotificationsConnected: Boolean(mapping.hasWebhookSecret),
    paymentMethodId: mapping.paymentMethodId ?? null,
    payeeVpa: mapping.payeeVpa ?? null,
    payeeName: mapping.payeeName ?? null,
    credentialEnvironment: mapping.credentialEnvironment ?? null,
    isActive: Boolean(mapping.isActive),
    updatedAt: mapping.updatedAt ?? null,
    lastVerification: mapping.lastVerification ?? null,
  };
}

export interface UpsertOwnerYoupiMappingInput {
  ownerUserId: string;
  hostelId: string;
  externalMerchantId: string;
  externalReceivingAccountId: string;
  apiKey?: string;
  webhookSecret?: string;
  paymentMethodId?: string | null;
  payeeVpa?: string | null;
  payeeName?: string | null;
  credentialEnvironment?: 'LIVE' | 'TEST' | 'SANDBOX';
  isActive?: boolean;
}

interface MerchantRow {
  id: string;
  owner_id: string;
  provider: string;
  external_merchant_id: string;
  api_key_encrypted: string;
  webhook_secret_encrypted: string;
  webhook_secret_previous_encrypted?: string | null;
  credential_key_id?: string | null;
  credential_environment?: 'LIVE' | 'TEST' | 'SANDBOX';
  is_active: boolean;
  created_at?: string;
  updated_at?: string;
}

interface HostelAccountRow {
  id: string;
  hostel_id: string;
  owner_id: string;
  gateway_merchant_id: string;
  provider: string;
  external_merchant_id: string;
  external_receiving_account_id: string;
  payment_method_id?: string | null;
  payee_vpa?: string | null;
  payee_name?: string | null;
  is_active: boolean;
  created_at?: string;
  updated_at?: string;
}

/**
 * Resolves the active per-hostel YouPI runtime credentials server-side ONLY.
 * Validates hostel ownership -> hostel account -> merchant credential chain and
 * fails closed if any link is missing, inactive, mismatched, or fails decryption.
 */
export async function resolveHostelYoupiRuntimeConfig(
  serviceClient: SupabaseClient,
  hostelId: string,
  options: { allowInactiveAccount?: boolean } = {}
): Promise<HostelYoupiRuntimeConfig> {
  const cleanHostelId = hostelId?.trim();
  if (!cleanHostelId) {
    throw new MerchantMappingError('Hostel ID is required for payment routing', 400, 'INVALID_HOSTEL_ID');
  }

  const { data: hostel, error: hostelErr } = await serviceClient
    .from('hostels')
    .select('id, owner_id, name')
    .eq('id', cleanHostelId)
    .maybeSingle();

  if (hostelErr) {
    throw new MerchantMappingError('Failed to verify hostel ownership', 500, 'HOSTEL_LOOKUP_FAILED');
  }
  if (!hostel) {
    throw new MerchantMappingError('Associated hostel not found', 404, 'HOSTEL_NOT_FOUND');
  }

  let accQuery = serviceClient
    .from('payment_gateway_hostel_accounts')
    .select('*')
    .eq('hostel_id', cleanHostelId)
    .eq('provider', 'youpi');

  if (!options.allowInactiveAccount) {
    accQuery = accQuery.eq('is_active', true);
  }

  const { data: accountRow, error: accErr } = await accQuery
    .order('is_active', { ascending: false })
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (accErr) {
    throw new MerchantMappingError(
      'Failed to inspect hostel YouPI receiving-account mapping',
      500,
      'MERCHANT_MAPPING_LOOKUP_FAILED'
    );
  }
  if (!accountRow) {
    throw new MerchantMappingError(
      'Online UPI payment is not configured for this hostel.',
      503,
      'MERCHANT_MAPPING_NOT_CONFIGURED'
    );
  }

  const account = accountRow as unknown as HostelAccountRow;
  if (account.owner_id !== hostel.owner_id) {
    throw new MerchantMappingError(
      'Cross-owner hostel gateway mapping mismatch detected (fail-closed).',
      403,
      'CROSS_HOSTEL_OWNER_MISMATCH'
    );
  }

  const { data: merchantRow, error: merchErr } = await serviceClient
    .from('payment_gateway_merchants')
    .select('*')
    .eq('id', account.gateway_merchant_id)
    .eq('provider', 'youpi')
    .maybeSingle();

  if (merchErr) {
    throw new MerchantMappingError('Failed to load merchant gateway credentials', 500, 'MERCHANT_LOAD_FAILED');
  }
  if (!merchantRow) {
    throw new MerchantMappingError(
      'YouPI merchant credential record not found for hostel.',
      503,
      'MERCHANT_CREDENTIAL_NOT_FOUND'
    );
  }

  const merchant = merchantRow as unknown as MerchantRow;
  if (!options.allowInactiveAccount && !merchant.is_active) {
    throw new MerchantMappingError(
      'Hostel YouPI merchant account is suspended or inactive.',
      503,
      'MERCHANT_MAPPING_INACTIVE'
    );
  }
  if (
    merchant.owner_id !== hostel.owner_id ||
    merchant.external_merchant_id !== account.external_merchant_id
  ) {
    throw new MerchantMappingError(
      'Merchant ownership integrity check failed (fail-closed).',
      403,
      'MERCHANT_OWNERSHIP_MISMATCH'
    );
  }

  const apiKey = decryptMerchantSecret(merchant.api_key_encrypted);
  const webhookSecret = decryptMerchantSecret(merchant.webhook_secret_encrypted);
  const previousWebhookSecrets = merchant.webhook_secret_previous_encrypted
    ? [decryptMerchantSecret(merchant.webhook_secret_previous_encrypted)]
    : [];

  return {
    hostelAccountId: account.id,
    hostelId: hostel.id,
    ownerId: hostel.owner_id,
    gatewayMerchantId: merchant.id,
    externalMerchantId: merchant.external_merchant_id,
    externalReceivingAccountId: account.external_receiving_account_id,
    payeeVpa: account.payee_vpa ?? null,
    payeeName: account.payee_name ?? null,
    credentialKeyId: merchant.credential_key_id ?? null,
    credentialEnvironment: merchant.credential_environment ?? 'LIVE',
    apiKey,
    webhookSecret,
    previousWebhookSecrets,
  };
}

/**
 * Looks up webhook signing secret(s) strictly by `X-YouPI-Merchant-Id` header
 * (never trusting payload fields prior to signature verification).
 */
export async function resolveWebhookSecretsByExternalMerchantId(
  serviceClient: SupabaseClient,
  externalMerchantId: string
): Promise<string[]> {
  const cleanId = externalMerchantId?.trim();
  if (!cleanId) return [];

  const { data: merchantRow, error } = await serviceClient
    .from('payment_gateway_merchants')
    .select('id, external_merchant_id, webhook_secret_encrypted, webhook_secret_previous_encrypted, is_active')
    .eq('provider', 'youpi')
    .eq('external_merchant_id', cleanId)
    .maybeSingle();

  if (error || !merchantRow) {
    return [];
  }

  const row = merchantRow as unknown as MerchantRow;
  // Allow HMAC webhook verification for existing orders even if merchant is later deactivated mid-flight;
  // new order creation remains strictly blocked by resolveHostelYoupiRuntimeConfig().

  const secrets: string[] = [];
  if (row.webhook_secret_encrypted) {
    secrets.push(decryptMerchantSecret(row.webhook_secret_encrypted));
  }
  if (row.webhook_secret_previous_encrypted) {
    secrets.push(decryptMerchantSecret(row.webhook_secret_previous_encrypted));
  }
  return secrets;
}

export async function getOwnerYoupiHostelMappingStatus(
  serviceClient: SupabaseClient,
  ownerUserId: string,
  hostelId: string
): Promise<RedactedHostelYoupiMapping> {
  const { data: hostel, error: hostelErr } = await serviceClient
    .from('hostels')
    .select('id, owner_id, name')
    .eq('id', hostelId)
    .maybeSingle();

  if (hostelErr) {
    throw new MerchantMappingError('Failed to verify hostel ownership', 500, 'HOSTEL_LOOKUP_FAILED');
  }
  if (!hostel) {
    throw new MerchantMappingError('Hostel not found', 404, 'HOSTEL_NOT_FOUND');
  }
  if (hostel.owner_id !== ownerUserId) {
    throw new MerchantMappingError('Forbidden: You do not own this hostel', 403, 'FORBIDDEN_HOSTEL_ACCESS');
  }

  const { data: accountRow } = await serviceClient
    .from('payment_gateway_hostel_accounts')
    .select('*')
    .eq('hostel_id', hostelId)
    .eq('provider', 'youpi')
    .order('is_active', { ascending: false })
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!accountRow) {
    return {
      hostelId: hostel.id,
      hostelName: hostel.name ?? null,
      configured: false,
      hostelAccountId: null,
      externalMerchantId: null,
      externalReceivingAccountId: null,
      paymentMethodId: null,
      payeeVpa: null,
      payeeName: null,
      credentialKeyId: null,
      credentialEnvironment: null,
      hasApiKey: false,
      hasWebhookSecret: false,
      hasPreviousWebhookSecret: false,
      isActive: false,
      updatedAt: null,
    };
  }

  const account = accountRow as unknown as HostelAccountRow;
  const { data: merchantRow } = await serviceClient
    .from('payment_gateway_merchants')
    .select(
      'id, owner_id, external_merchant_id, api_key_encrypted, webhook_secret_encrypted, webhook_secret_previous_encrypted, credential_key_id, credential_environment, is_active'
    )
    .eq('id', account.gateway_merchant_id)
    .maybeSingle();

  const merchant = (merchantRow as unknown as MerchantRow | null) || null;
  const hasApiKey = Boolean(merchant?.api_key_encrypted);
  const hasWebhookSecret = Boolean(merchant?.webhook_secret_encrypted);

  // Best-effort read of the latest redacted owner verification result (never exposing raw IDs or secrets)
  let lastVerification: RedactedYoupiVerificationSummary | null = null;
  try {
    const { data: latestAudit } = await serviceClient
      .from('payment_gateway_audit_logs')
      .select('next_status, details, created_at')
      .eq('hostel_id', hostelId)
      .eq('provider', 'youpi')
      .eq('action', 'OWNER_YOUPI_CONFIG_VERIFIED')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (latestAudit && typeof latestAudit === 'object') {
      const auditRow = latestAudit as {
        next_status?: string | null;
        details?: Record<string, unknown> | null;
        created_at?: string | null;
      };
      const details =
        auditRow.details && typeof auditRow.details === 'object' ? auditRow.details : {};
      const verifiedFlag =
        typeof details.verified === 'boolean'
          ? details.verified
          : auditRow.next_status === 'VERIFIED';
      const checkedAt =
        typeof details.checkedAt === 'string' && details.checkedAt.trim()
          ? details.checkedAt
          : typeof auditRow.created_at === 'string'
            ? auditRow.created_at
            : null;
      const summaryText =
        typeof details.summary === 'string' && details.summary.trim()
          ? details.summary.trim()
          : verifiedFlag
            ? 'Previously verified against YouPI-PG.'
            : 'Previous configuration verification incomplete.';

      lastVerification = {
        verified: verifiedFlag,
        checkedAt,
        status: auditRow.next_status ?? (verifiedFlag ? 'VERIFIED' : 'INCOMPLETE'),
        summary: summaryText,
        checks: {
          mappingPresent: true,
          upstreamReachable:
            typeof details.upstreamReachable === 'boolean'
              ? details.upstreamReachable
              : verifiedFlag,
          merchantActive: Boolean(details.merchantActive),
          receivingAccountActive: Boolean(details.receivingAccountActive),
          vpaMatches: Boolean(details.vpaMatches),
          webhookConfigured:
            typeof details.webhookConfigured === 'boolean'
              ? details.webhookConfigured
              : verifiedFlag && hasWebhookSecret,
        },
      };
    }
  } catch {
    // Non-fatal fallback for lightweight mocks without audit log querying
  }

  return {
    hostelId: hostel.id,
    hostelName: hostel.name ?? null,
    configured: Boolean(account.is_active && merchant?.is_active && hasApiKey && hasWebhookSecret),
    hostelAccountId: account.id,
    externalMerchantId: account.external_merchant_id,
    externalReceivingAccountId: account.external_receiving_account_id,
    paymentMethodId: account.payment_method_id ?? null,
    payeeVpa: account.payee_vpa ?? null,
    payeeName: account.payee_name ?? null,
    credentialKeyId: merchant?.credential_key_id ?? null,
    credentialEnvironment: merchant?.credential_environment ?? null,
    hasApiKey,
    hasWebhookSecret,
    hasPreviousWebhookSecret: Boolean(merchant?.webhook_secret_previous_encrypted),
    isActive: Boolean(account.is_active && (merchant?.is_active ?? false)),
    updatedAt: account.updated_at ?? null,
    lastVerification,
  };
}

export async function upsertOwnerYoupiHostelMapping(
  serviceClient: SupabaseClient,
  input: UpsertOwnerYoupiMappingInput
): Promise<RedactedHostelYoupiMapping> {
  const cleanExternalMerchantId = input.externalMerchantId?.trim();
  const cleanExternalRaId = input.externalReceivingAccountId?.trim();
  if (!cleanExternalMerchantId || !cleanExternalRaId) {
    throw new MerchantMappingError(
      'externalMerchantId and externalReceivingAccountId are required',
      400,
      'INVALID_REQUEST'
    );
  }

  const { data: hostel, error: hostelErr } = await serviceClient
    .from('hostels')
    .select('id, owner_id, name')
    .eq('id', input.hostelId)
    .maybeSingle();

  if (hostelErr) {
    throw new MerchantMappingError('Failed to verify hostel ownership', 500, 'HOSTEL_LOOKUP_FAILED');
  }
  if (!hostel) {
    throw new MerchantMappingError('Hostel not found', 404, 'HOSTEL_NOT_FOUND');
  }
  if (hostel.owner_id !== input.ownerUserId) {
    throw new MerchantMappingError(
      'Forbidden: Only the hostel owner may configure YouPI merchant mapping',
      403,
      'FORBIDDEN_HOSTEL_ACCESS'
    );
  }

  let validatedVpa = validateOptionalUpiVpa(input.payeeVpa);
  if (input.paymentMethodId) {
    const { data: pm, error: pmErr } = await serviceClient
      .from('payment_methods')
      .select('id, hostel_id, owner_id, payment_type, upi_id, account_holder_name')
      .eq('id', input.paymentMethodId)
      .maybeSingle();
    if (pmErr || !pm) {
      throw new MerchantMappingError('Referenced payment method not found', 404, 'PAYMENT_METHOD_NOT_FOUND');
    }
    if (pm.hostel_id !== input.hostelId || pm.owner_id !== input.ownerUserId) {
      throw new MerchantMappingError(
        'Payment method does not belong to this hostel and owner',
        403,
        'FORBIDDEN_PAYMENT_METHOD'
      );
    }
    if (String(pm.payment_type || '').toLowerCase() !== 'upi') {
      throw new MerchantMappingError(
        'YouPI gateway receiving account must link to a payment_type=upi method',
        400,
        'INVALID_PAYMENT_METHOD_TYPE'
      );
    }
    validatedVpa = validatedVpa || validateOptionalUpiVpa(pm.upi_id) || null;
  }

  // Reject duplicate binding of the same receiving account across distinct hostels
  const { data: existingRaBindings, error: raBindErr } = await serviceClient
    .from('payment_gateway_hostel_accounts')
    .select('id, hostel_id, owner_id, external_receiving_account_id')
    .eq('provider', 'youpi')
    .eq('external_receiving_account_id', cleanExternalRaId);

  if (raBindErr) {
    throw new MerchantMappingError('Failed to inspect existing receiving account mappings', 500, 'RA_LOOKUP_FAILED');
  }
  const conflictBinding = (Array.isArray(existingRaBindings) ? existingRaBindings : []).find(
    (row: Record<string, unknown>) => String(row.hostel_id || '') !== input.hostelId
  );
  if (conflictBinding) {
    throw new MerchantMappingError(
      'Conflict: externalReceivingAccountId is already bound to another hostel.',
      409,
      'DUPLICATE_RECEIVING_ACCOUNT_CONFLICT'
    );
  }

  // Enforce strict per-owner isolation on external_merchant_id
  const { data: existingMerchant, error: merchErr } = await serviceClient
    .from('payment_gateway_merchants')
    .select('*')
    .eq('provider', 'youpi')
    .eq('external_merchant_id', cleanExternalMerchantId)
    .maybeSingle();

  if (merchErr) {
    throw new MerchantMappingError('Failed to inspect existing YouPI merchant mapping', 500, 'MERCHANT_LOOKUP_FAILED');
  }

  const existingMerch = existingMerchant as unknown as MerchantRow | null;
  if (existingMerch && existingMerch.owner_id !== input.ownerUserId) {
    throw new MerchantMappingError(
      'Conflict: externalMerchantId is already registered to a different hostel owner.',
      409,
      'CROSS_OWNER_MERCHANT_CONFLICT'
    );
  }

  const envMode = input.credentialEnvironment || existingMerch?.credential_environment || 'LIVE';
  let apiKeyEncrypted: string | null = null;
  let credentialKeyId: string | null = null;
  let webhookSecretEncrypted: string | null = null;

  if (!existingMerch) {
    if (!input.apiKey || !input.webhookSecret) {
      throw new MerchantMappingError(
        'Initial merchant setup requires both apiKey and webhookSecret',
        400,
        'MISSING_INITIAL_CREDENTIALS'
      );
    }
    const cleanApiKey = validateYoupiApiKeyFormat(input.apiKey);
    const cleanWhSec = validateYoupiWebhookSecretFormat(input.webhookSecret);
    if (cleanApiKey === cleanWhSec) {
      throw new MerchantMappingError(
        'API credential and webhook signing secret must be distinct',
        400,
        'SECRET_SEPARATION_VIOLATION'
      );
    }
    apiKeyEncrypted = encryptMerchantSecret(cleanApiKey);
    credentialKeyId = extractYoupiKeyId(cleanApiKey);
    webhookSecretEncrypted = encryptMerchantSecret(cleanWhSec);
  } else {
    const cleanApiKey = input.apiKey !== undefined ? validateYoupiApiKeyFormat(input.apiKey) : null;
    const cleanWhSec =
      input.webhookSecret !== undefined ? validateYoupiWebhookSecretFormat(input.webhookSecret) : null;
    if (cleanApiKey && cleanWhSec && cleanApiKey === cleanWhSec) {
      throw new MerchantMappingError(
        'API credential and webhook signing secret must be distinct',
        400,
        'SECRET_SEPARATION_VIOLATION'
      );
    }
    if (cleanApiKey) {
      apiKeyEncrypted = encryptMerchantSecret(cleanApiKey);
      credentialKeyId = extractYoupiKeyId(cleanApiKey);
    }
    if (cleanWhSec) {
      webhookSecretEncrypted = encryptMerchantSecret(cleanWhSec);
    }
  }

  const nextActive = input.isActive !== undefined ? input.isActive : true;

  // Execute merchant credential upsert + prior hostel-account deactivation + new account upsert
  // inside ONE atomic PostgreSQL transaction. `isActive: false` affects ONLY this hostel account
  // and never deactivates the shared `payment_gateway_merchants` row used by sibling hostels.
  const { data: rpcRes, error: rpcErr } = await serviceClient.rpc(
    'upsert_youpi_gateway_hostel_mapping',
    {
      p_owner_id: input.ownerUserId,
      p_hostel_id: input.hostelId,
      p_external_merchant_id: cleanExternalMerchantId,
      p_external_receiving_account_id: cleanExternalRaId,
      p_api_key_encrypted: apiKeyEncrypted,
      p_webhook_secret_encrypted: webhookSecretEncrypted,
      p_credential_key_id: credentialKeyId,
      p_credential_environment: envMode,
      p_payment_method_id: input.paymentMethodId ?? null,
      p_payee_vpa: validatedVpa,
      p_payee_name: input.payeeName?.trim() || hostel.name || null,
      p_is_active: nextActive,
    }
  );

  if (rpcErr || !rpcRes || rpcRes.success !== true) {
    const msg = rpcErr?.message || 'Failed to save YouPI hostel merchant mapping atomically';
    const lowerMsg = msg.toLowerCase();
    if (lowerMsg.includes('conflict') || lowerMsg.includes('different hostel owner')) {
      throw new MerchantMappingError(msg, 409, 'CROSS_OWNER_MERCHANT_CONFLICT');
    }
    if (lowerMsg.includes('forbidden') || lowerMsg.includes('does not belong')) {
      throw new MerchantMappingError(msg, 403, 'FORBIDDEN_HOSTEL_ACCESS');
    }
    if (lowerMsg.includes('not found')) {
      throw new MerchantMappingError(msg, 404, 'MAPPING_TARGET_NOT_FOUND');
    }
    if (lowerMsg.includes('required') || lowerMsg.includes('invalid') || lowerMsg.includes('payment_type=upi')) {
      throw new MerchantMappingError(msg, 400, 'INVALID_MAPPING_REQUEST');
    }
    throw new MerchantMappingError(msg, 500, 'HOSTEL_MAPPING_UPSERT_FAILED');
  }

  await recordYoupiConfigAuditLog(serviceClient, {
    hostelId: input.hostelId,
    actorType: 'OWNER',
    action: nextActive ? 'OWNER_YOUPI_MAPPING_SAVED' : 'OWNER_YOUPI_MAPPING_DEACTIVATED',
    nextStatus: nextActive ? 'ACTIVE' : 'DEACTIVATED',
    details: {
      externalMerchantId: cleanExternalMerchantId,
      externalReceivingAccountId: cleanExternalRaId,
      credentialEnvironment: envMode,
      hasPayeeVpa: Boolean(validatedVpa),
      hasRotatedApiKey: Boolean(apiKeyEncrypted),
      hasRotatedWebhookSecret: Boolean(webhookSecretEncrypted),
    },
  });

  return getOwnerYoupiHostelMappingStatus(serviceClient, input.ownerUserId, input.hostelId);
}
