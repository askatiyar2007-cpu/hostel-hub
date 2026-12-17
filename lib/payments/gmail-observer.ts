import { createHash, randomBytes } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  decryptMerchantSecret,
  encryptMerchantSecret,
} from './credentials-crypto';
import {
  GMAIL_OBSERVER_CONSENT_DISCLOSURE,
  GMAIL_PAYMENT_SEARCH_QUERY,
  parseTransactionNotification,
} from './observer-parser';
import {
  ingestAndMatchTransactionObservation,
  isMissingObserverSchemaError,
  recordObserverConsentAudit,
  type StoredObservationSummary,
} from './observer-matching';

export interface LocalGmailOAuthConfig {
  configured: boolean;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: readonly string[];
}

export function resolveLocalGmailOAuthConfig(fallbackOrigin?: string): LocalGmailOAuthConfig {
  const clientId = String(process.env.GOOGLE_OAUTH_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.GOOGLE_OAUTH_CLIENT_SECRET || '').trim();
  const explicitRedirect = String(process.env.GOOGLE_OAUTH_REDIRECT_URI || '').trim();
  const publicBase = String(process.env.NEXT_PUBLIC_APP_URL || process.env.PUBLIC_APP_URL || '').trim();
  const originBase = publicBase || fallbackOrigin || '';
  const redirectUri =
    explicitRedirect ||
    (originBase ? `${originBase.replace(/\/+$/, '')}/api/owner/payments/observers/gmail/callback` : '');

  return {
    configured: Boolean(clientId && clientSecret && redirectUri),
    clientId,
    clientSecret,
    redirectUri,
    scopes: GMAIL_OBSERVER_CONSENT_DISCLOSURE.scopesRequested,
  };
}

export function isSafeGmailReturnUrl(rawUrl: string | null | undefined, allowedOrigins: string[] = []): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const trimmed = rawUrl.trim();
    if (trimmed.startsWith('hostelhubmobile://')) {
      return true;
    }
    const u = new URL(trimmed);
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) {
      return true;
    }
    if (u.protocol !== 'https:') return false;
    const validOrigins = new Set(
      [
        process.env.NEXT_PUBLIC_APP_URL,
        process.env.PUBLIC_APP_URL,
        process.env.STAYKOSH_APP_URL,
        ...allowedOrigins,
      ]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => {
          try {
            return new URL(v.trim()).origin;
          } catch {
            return '';
          }
        })
        .filter(Boolean)
    );
    return validOrigins.has(u.origin);
  } catch {
    return false;
  }
}

export function extractEmailBodyIgnoringAttachments(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  type MimePart = {
    mimeType?: string;
    filename?: string;
    headers?: Array<{ name?: string; value?: string }>;
    body?: { data?: string };
    parts?: MimePart[];
  };

  const isAttachment = (part: MimePart): boolean =>
    Boolean(part?.filename && part.filename.trim().length > 0) ||
    (Array.isArray(part?.headers) &&
      part.headers.some(
        (h) =>
          String(h?.name || '').toLowerCase() === 'content-disposition' &&
          /^\s*attachment(?:\s*;|\s*$)/i.test(String(h?.value || ''))
      ));

  const candidates: MimePart[] = [];
  const walk = (part: MimePart, isRoot = false) => {
    if (!part || (!isRoot && isAttachment(part))) return;
    candidates.push(part);
    if (String(part.mimeType || '').startsWith('multipart/') && Array.isArray(part.parts)) {
      for (const child of part.parts) {
        walk(child, false);
      }
    }
  };
  walk(payload as MimePart, true);

  for (const preferredMime of ['text/plain', 'text/html']) {
    for (const part of candidates) {
      if (part.mimeType === preferredMime && part.body?.data) {
        try {
          const decoded = Buffer.from(part.body.data, 'base64url').toString('utf8');
          return preferredMime === 'text/html'
            ? decoded.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
            : decoded;
        } catch {
          // Ignore malformed MIME chunk
        }
      }
    }
  }

  for (const part of candidates) {
    if (!String(part.mimeType || '').startsWith('multipart/') && part.body?.data) {
      try {
        return Buffer.from(part.body.data, 'base64url').toString('utf8');
      } catch {
        // Ignore malformed fallback
      }
    }
  }

  return '';
}

function getEmailHeader(
  headers: Array<{ name?: string; value?: string }> | undefined,
  headerName: string
): string {
  if (!Array.isArray(headers)) return '';
  const lower = headerName.toLowerCase();
  const match = headers.find((h) => String(h?.name || '').toLowerCase() === lower);
  return typeof match?.value === 'string' ? match.value : '';
}

function hashState(rawState: string): string {
  return createHash('sha256').update(rawState).digest('hex');
}

export async function startLocalGmailOAuth(
  serviceClient: SupabaseClient,
  params: {
    hostelId: string;
    ownerId: string;
    returnUrl?: string | null;
    fallbackOrigin?: string;
  }
): Promise<{
  authorizationUrl: string;
  expiresAt: string;
  scopes: readonly string[];
  disclosures: typeof GMAIL_OBSERVER_CONSENT_DISCLOSURE;
}> {
  const cfg = resolveLocalGmailOAuthConfig(params.fallbackOrigin);
  if (!cfg.configured) {
    throw new Error(
      'Google OAuth credentials (GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET / redirect URI) are not configured on StayKosh server.'
    );
  }

  // Enforce explicit consent before generating OAuth redirect
  const { data: connRow, error: connErr } = await serviceClient
    .from('payment_observer_connections')
    .select('consent_granted')
    .eq('hostel_id', params.hostelId)
    .eq('observer_type', 'GMAIL')
    .maybeSingle();

  if (connErr && !isMissingObserverSchemaError(connErr)) {
    throw new Error(connErr.message || 'Failed verifying Gmail consent record');
  }
  if (!connErr && !(connRow as { consent_granted?: boolean } | null)?.consent_granted) {
    throw new Error('Explicit owner Gmail consent must be recorded before starting Google OAuth.');
  }

  const rawState = `sgos_${randomBytes(24).toString('hex')}`;
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  const safeReturn =
    params.returnUrl && isSafeGmailReturnUrl(params.returnUrl, params.fallbackOrigin ? [params.fallbackOrigin] : [])
      ? params.returnUrl.trim()
      : null;

  const { error: stateErr } = await serviceClient.from('payment_observer_oauth_states').insert({
    state_hash: hashState(rawState),
    hostel_id: params.hostelId,
    owner_id: params.ownerId,
    return_url: safeReturn,
    expires_at: expiresAt,
  });

  if (stateErr) {
    throw new Error(stateErr.message || 'Unable to persist Gmail OAuth state nonce');
  }

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', cfg.clientId);
  authUrl.searchParams.set('redirect_uri', cfg.redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');
  authUrl.searchParams.set('include_granted_scopes', 'true');
  authUrl.searchParams.set('scope', cfg.scopes.join(' '));
  authUrl.searchParams.set('state', rawState);

  await recordObserverConsentAudit(serviceClient, {
    hostelId: params.hostelId,
    ownerId: params.ownerId,
    observerType: 'GMAIL',
    action: 'GMAIL_OAUTH_STARTED',
  });

  return {
    authorizationUrl: authUrl.toString(),
    expiresAt,
    scopes: cfg.scopes,
    disclosures: GMAIL_OBSERVER_CONSENT_DISCLOSURE,
  };
}

export async function handleLocalGmailOAuthCallback(
  serviceClient: SupabaseClient,
  params: {
    code?: string | null;
    state?: string | null;
    error?: string | null;
    fallbackOrigin?: string;
    fetchImpl?: typeof fetch;
  }
): Promise<{
  connected: boolean;
  hostelId: string;
  ownerId: string;
  connectedEmail: string | null;
  returnUrl: string | null;
  errorCode?: string;
}> {
  const rawState = typeof params.state === 'string' ? params.state.trim() : '';
  if (!rawState) {
    throw new Error('Missing Google OAuth state parameter');
  }

  const nowIso = new Date().toISOString();
  const { data: stateRow, error: stateErr } = await serviceClient
    .from('payment_observer_oauth_states')
    .update({ consumed_at: nowIso })
    .eq('state_hash', hashState(rawState))
    .is('consumed_at', null)
    .gt('expires_at', nowIso)
    .select('id, hostel_id, owner_id, return_url')
    .maybeSingle();

  if (stateErr || !stateRow) {
    throw new Error('Google OAuth state is invalid, expired, or already used');
  }

  const row = stateRow as { hostel_id: string; owner_id: string; return_url?: string | null };

  if (params.error) {
    await serviceClient
      .from('payment_observer_connections')
      .update({
        status: 'DISCONNECTED',
        last_error: `Google OAuth declined: ${String(params.error).slice(0, 100)}`,
        updated_at: nowIso,
      })
      .eq('hostel_id', row.hostel_id)
      .eq('observer_type', 'GMAIL');

    await recordObserverConsentAudit(serviceClient, {
      hostelId: row.hostel_id,
      ownerId: row.owner_id,
      observerType: 'GMAIL',
      action: 'GMAIL_OAUTH_DENIED',
      details: { error: String(params.error).slice(0, 100) },
    });

    return {
      connected: false,
      hostelId: row.hostel_id,
      ownerId: row.owner_id,
      connectedEmail: null,
      returnUrl: row.return_url || null,
      errorCode: 'GOOGLE_OAUTH_DENIED',
    };
  }

  const code = typeof params.code === 'string' ? params.code.trim() : '';
  if (!code) {
    throw new Error('Missing authorization code from Google OAuth callback');
  }

  const cfg = resolveLocalGmailOAuthConfig(params.fallbackOrigin);
  if (!cfg.configured) {
    throw new Error('Google OAuth server credentials missing on StayKosh');
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const tokenRes = await fetchFn('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    signal: AbortSignal.timeout(15_000),
    body: new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: cfg.redirectUri,
      grant_type: 'authorization_code',
    }).toString(),
  });

  const tokenData = (await tokenRes.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    scope?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!tokenRes.ok || !tokenData.access_token) {
    throw new Error(tokenData.error_description || tokenData.error || 'Google token exchange failed');
  }

  const { data: prevConn } = await serviceClient
    .from('payment_observer_connections')
    .select('encrypted_refresh_token')
    .eq('hostel_id', row.hostel_id)
    .eq('observer_type', 'GMAIL')
    .maybeSingle();

  let encryptedRefreshToken: string | null =
    (prevConn as { encrypted_refresh_token?: string | null } | null)?.encrypted_refresh_token || null;

  if (tokenData.refresh_token && tokenData.refresh_token.trim()) {
    encryptedRefreshToken = encryptMerchantSecret(tokenData.refresh_token.trim());
  }

  if (!encryptedRefreshToken) {
    throw new Error('Google OAuth did not return a refresh_token; prompt=consent offline access is required');
  }

  let connectedEmail: string | null = null;
  const userInfoRes = await fetchFn('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);

  if (userInfoRes?.ok) {
    const profile = (await userInfoRes.json().catch(() => ({}))) as { email?: string };
    if (profile.email) {
      connectedEmail = profile.email.trim().toLowerCase();
    }
  }

  const grantedScopes =
    typeof tokenData.scope === 'string' && tokenData.scope.trim()
      ? tokenData.scope.split(/\s+/).filter(Boolean)
      : [...cfg.scopes];
  const tokenExpiresAt = tokenData.expires_in
    ? new Date(Date.now() + Number(tokenData.expires_in) * 1000).toISOString()
    : null;

  const { error: upsertErr } = await serviceClient.from('payment_observer_connections').upsert(
    {
      hostel_id: row.hostel_id,
      owner_id: row.owner_id,
      observer_type: 'GMAIL',
      status: 'CONNECTED',
      consent_granted: true,
      consent_granted_at: nowIso,
      consent_revoked_at: null,
      connected_email: connectedEmail,
      oauth_scopes: grantedScopes,
      encrypted_refresh_token: encryptedRefreshToken,
      token_expires_at: tokenExpiresAt,
      last_error: null,
      updated_at: nowIso,
    },
    { onConflict: 'hostel_id,observer_type' }
  );

  if (upsertErr) {
    throw new Error(upsertErr.message || 'Failed saving encrypted Gmail OAuth token');
  }

  await recordObserverConsentAudit(serviceClient, {
    hostelId: row.hostel_id,
    ownerId: row.owner_id,
    observerType: 'GMAIL',
    action: 'GMAIL_OAUTH_CONNECTED',
    details: { hasEmail: Boolean(connectedEmail), scopesCount: grantedScopes.length },
  });

  return {
    connected: true,
    hostelId: row.hostel_id,
    ownerId: row.owner_id,
    connectedEmail,
    returnUrl: row.return_url || null,
  };
}

export async function pollLocalGmailTransactions(
  serviceClient: SupabaseClient,
  params: {
    hostelId: string;
    ownerId: string;
    expectedReceivingVpa: string | null;
    maxMessages?: number;
    fallbackOrigin?: string;
    fetchImpl?: typeof fetch;
  }
): Promise<{
  polled: boolean;
  status: string;
  fetchedCount: number;
  observedCount: number;
  matchedCount: number;
  duplicateCount: number;
  ignoredCount: number;
  reason?: string;
  observations: StoredObservationSummary[];
}> {
  const { data: connRow, error: connErr } = await serviceClient
    .from('payment_observer_connections')
    .select('*')
    .eq('hostel_id', params.hostelId)
    .eq('observer_type', 'GMAIL')
    .maybeSingle();

  if (connErr) {
    if (isMissingObserverSchemaError(connErr)) {
      return {
        polled: false,
        status: 'DISCONNECTED',
        fetchedCount: 0,
        observedCount: 0,
        matchedCount: 0,
        duplicateCount: 0,
        ignoredCount: 0,
        reason: 'OBSERVER_SCHEMA_NOT_READY',
        observations: [],
      };
    }
    throw new Error(connErr.message || 'Failed loading Gmail observer connection');
  }

  const conn = connRow as {
    consent_granted?: boolean;
    status?: string;
    encrypted_refresh_token?: string | null;
  } | null;

  if (!conn || !conn.consent_granted || !conn.encrypted_refresh_token || conn.status === 'REVOKED') {
    return {
      polled: false,
      status: conn?.status || 'DISCONNECTED',
      fetchedCount: 0,
      observedCount: 0,
      matchedCount: 0,
      duplicateCount: 0,
      ignoredCount: 0,
      reason: 'GMAIL_NOT_CONNECTED_OR_CONSENT_MISSING',
      observations: [],
    };
  }

  const cfg = resolveLocalGmailOAuthConfig(params.fallbackOrigin);
  if (!cfg.configured) {
    return {
      polled: false,
      status: 'ERROR',
      fetchedCount: 0,
      observedCount: 0,
      matchedCount: 0,
      duplicateCount: 0,
      ignoredCount: 0,
      reason: 'GOOGLE_OAUTH_NOT_CONFIGURED',
      observations: [],
    };
  }

  const refreshToken = decryptMerchantSecret(conn.encrypted_refresh_token);
  const fetchFn = params.fetchImpl ?? fetch;

  const tokenRes = await fetchFn('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    signal: AbortSignal.timeout(15_000),
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }).toString(),
  });

  const tokenJson = (await tokenRes.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!tokenRes.ok || !tokenJson.access_token) {
    const errCode = String(tokenJson.error || '').toLowerCase();
    const expiredOrRevoked = errCode === 'invalid_grant' || tokenRes.status === 400 || tokenRes.status === 401;
    const nextStatus = expiredOrRevoked ? 'TOKEN_EXPIRED' : 'ERROR';
    await serviceClient
      .from('payment_observer_connections')
      .update({
        status: nextStatus,
        last_error: tokenJson.error_description || tokenJson.error || `Token refresh failed (${tokenRes.status})`,
        updated_at: new Date().toISOString(),
      })
      .eq('hostel_id', params.hostelId)
      .eq('observer_type', 'GMAIL');

    return {
      polled: false,
      status: nextStatus,
      fetchedCount: 0,
      observedCount: 0,
      matchedCount: 0,
      duplicateCount: 0,
      ignoredCount: 0,
      reason: expiredOrRevoked ? 'TOKEN_EXPIRED_OR_REVOKED' : 'TOKEN_REFRESH_FAILED',
      observations: [],
    };
  }

  const maxResults = Math.min(25, Math.max(1, Number(params.maxMessages || 15)));
  const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(
    GMAIL_PAYMENT_SEARCH_QUERY
  )}&maxResults=${maxResults}`;

  const listRes = await fetchFn(listUrl, {
    headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    signal: AbortSignal.timeout(15_000),
  });

  if (!listRes.ok) {
    const nextStatus = listRes.status === 401 || listRes.status === 403 ? 'REVOKED' : 'ERROR';
    await serviceClient
      .from('payment_observer_connections')
      .update({
        status: nextStatus,
        last_error: `Gmail API list failed (${listRes.status})`,
        updated_at: new Date().toISOString(),
      })
      .eq('hostel_id', params.hostelId)
      .eq('observer_type', 'GMAIL');

    return {
      polled: false,
      status: nextStatus,
      fetchedCount: 0,
      observedCount: 0,
      matchedCount: 0,
      duplicateCount: 0,
      ignoredCount: 0,
      reason: nextStatus === 'REVOKED' ? 'GMAIL_PERMISSION_REVOKED' : 'GMAIL_LIST_FAILED',
      observations: [],
    };
  }

  const listJson = (await listRes.json().catch(() => ({}))) as { messages?: Array<{ id?: string }> };
  const messageIds = (Array.isArray(listJson.messages) ? listJson.messages : [])
    .map((m) => (typeof m?.id === 'string' ? m.id.trim() : ''))
    .filter(Boolean);

  let observedCount = 0;
  let matchedCount = 0;
  let duplicateCount = 0;
  let ignoredCount = 0;
  const storedObservations: StoredObservationSummary[] = [];

  for (const msgId of messageIds) {
    const msgRes = await fetchFn(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgId)}?format=full`,
      {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` },
        signal: AbortSignal.timeout(12_000),
      }
    ).catch(() => null);

    if (!msgRes?.ok) {
      ignoredCount += 1;
      continue;
    }

    const msgJson = (await msgRes.json().catch(() => null)) as {
      internalDate?: string;
      snippet?: string;
      payload?: {
        headers?: Array<{ name?: string; value?: string }>;
      };
    } | null;

    if (!msgJson) {
      ignoredCount += 1;
      continue;
    }

    const headers = msgJson.payload?.headers;
    const from = getEmailHeader(headers, 'From');
    const subject = getEmailHeader(headers, 'Subject');
    const dateHdr = getEmailHeader(headers, 'Date');
    const bodyText =
      extractEmailBodyIgnoringAttachments(msgJson.payload) || String(msgJson.snippet || '');
    const receivedAt =
      dateHdr || (msgJson.internalDate ? new Date(Number(msgJson.internalDate)).toISOString() : null);

    const outcome = parseTransactionNotification({
      source: 'GMAIL',
      subject,
      text: bodyText,
      sender: from,
      receivedAt,
      enforceBankDomain: true,
    });

    if (!outcome.accepted) {
      ignoredCount += 1;
      continue;
    }

    const ingested = await ingestAndMatchTransactionObservation(serviceClient, {
      hostelId: params.hostelId,
      ownerId: params.ownerId,
      source: 'GMAIL',
      externalEventId: `gmail:${msgId}`,
      parsed: outcome.parsed,
      expectedReceivingVpa: params.expectedReceivingVpa,
    });

    if (ingested.duplicate) {
      duplicateCount += 1;
    } else {
      observedCount += 1;
      if (
        ingested.match.verificationStatus === 'POSSIBLE_PAYMENT_MATCH' ||
        ingested.match.verificationStatus === 'AWAITING_AUTHORITATIVE_VERIFICATION' ||
        ingested.match.verificationStatus === 'PAYMENT_RECONCILED'
      ) {
        matchedCount += 1;
      }
      if (ingested.observation) {
        storedObservations.push(ingested.observation);
      }
    }
  }

  const nowIso = new Date().toISOString();
  await serviceClient
    .from('payment_observer_connections')
    .update({
      status: 'CONNECTED',
      last_synced_at: nowIso,
      last_error: null,
      token_expires_at: tokenJson.expires_in
        ? new Date(Date.now() + Number(tokenJson.expires_in) * 1000).toISOString()
        : null,
      updated_at: nowIso,
    })
    .eq('hostel_id', params.hostelId)
    .eq('observer_type', 'GMAIL');

  return {
    polled: true,
    status: 'CONNECTED',
    fetchedCount: messageIds.length,
    observedCount,
    matchedCount,
    duplicateCount,
    ignoredCount,
    observations: storedObservations,
  };
}

export async function disconnectLocalGmailObserver(
  serviceClient: SupabaseClient,
  params: {
    hostelId: string;
    ownerId: string;
    reason?: string;
    fetchImpl?: typeof fetch;
  }
): Promise<{ disconnected: boolean; remoteRevoked: boolean }> {
  let remoteRevoked = false;
  const { data: connRow } = await serviceClient
    .from('payment_observer_connections')
    .select('encrypted_refresh_token')
    .eq('hostel_id', params.hostelId)
    .eq('observer_type', 'GMAIL')
    .maybeSingle();

  const encrypted = (connRow as { encrypted_refresh_token?: string | null } | null)?.encrypted_refresh_token;
  if (encrypted) {
    try {
      const token = decryptMerchantSecret(encrypted);
      const fetchFn = params.fetchImpl ?? fetch;
      const revRes = await fetchFn(
        `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          signal: AbortSignal.timeout(10_000),
        }
      );
      remoteRevoked = revRes.ok;
    } catch {
      remoteRevoked = false;
    }
  }

  const nowIso = new Date().toISOString();
  await serviceClient
    .from('payment_observer_connections')
    .update({
      status: 'DISCONNECTED',
      consent_granted: false,
      consent_revoked_at: nowIso,
      connected_email: null,
      encrypted_refresh_token: null,
      token_expires_at: null,
      oauth_scopes: [],
      last_error: null,
      updated_at: nowIso,
    })
    .eq('hostel_id', params.hostelId)
    .eq('observer_type', 'GMAIL');

  await recordObserverConsentAudit(serviceClient, {
    hostelId: params.hostelId,
    ownerId: params.ownerId,
    observerType: 'GMAIL',
    action: 'GMAIL_OAUTH_DISCONNECTED',
    details: { remoteRevoked, reason: params.reason || 'OWNER_DISCONNECTED' },
  });

  return { disconnected: true, remoteRevoked };
}
