import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { isPaymentGatewayEnabled, resolveYoupiBaseUrl } from './youpi-config';
import {
  PREFLIGHT_CONNECTING_MESSAGE,
  PREFLIGHT_READY_MESSAGE,
  PREFLIGHT_UNAVAILABLE_MESSAGE,
  type YoupiPreflightResult,
} from './youpi-preflight-client';

export {
  DEFAULT_PREFLIGHT_OVERALL_TIMEOUT_MS,
  DEFAULT_PREFLIGHT_POLL_DELAYS_MS,
  DEFAULT_PREFLIGHT_REQUEST_TIMEOUT_MS,
  PREFLIGHT_CONNECTING_MESSAGE,
  PREFLIGHT_READY_MESSAGE,
  PREFLIGHT_UNAVAILABLE_MESSAGE,
  runBoundedCheckoutPreflight,
  type YoupiPreflightResult,
  type YoupiPreflightState,
} from './youpi-preflight-client';

export const DEFAULT_PREFLIGHT_PROBE_TIMEOUT_MS = 4_500;
export const PREFLIGHT_MAX_HEALTH_BYTES = 16 * 1024;

export interface YoupiPreflightDeps {
  getAuthUser?: (req?: NextRequest) => Promise<{ id: string } | null>;
  isGatewayEnabled?: () => boolean;
  getBaseUrl?: () => string | null;
  fetchImpl?: typeof fetch;
  probeTimeoutMs?: number;
}

async function readHealthJsonBounded(
  response: Response,
  maxBytes = PREFLIGHT_MAX_HEALTH_BYTES
): Promise<Record<string, unknown> | null> {
  const lenHeader = response.headers?.get?.('content-length');
  if (typeof lenHeader === 'string' && /^\d+$/.test(lenHeader.trim()) && Number(lenHeader.trim()) > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    return null;
  }

  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes || !text.trim()) return null;
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        if (total + value.byteLength > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        total += value.byteLength;
        chunks.push(value);
      }
    }
  } catch {
    return null;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released on error/cancel.
    }
  }

  const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
  if (!text.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Single read-only GET readiness probe against YouPI-PG `/api/v2/health/ready`.
 * Strips 100% of upstream infrastructure metadata (DB version, DB name, workerId, uptime, errors).
 * Never mutates any database record or creates a payment order.
 */
export async function probeYoupiReadinessOnce(params: {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<YoupiPreflightResult> {
  const fetchFn = params.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1000, params.timeoutMs ?? DEFAULT_PREFLIGHT_PROBE_TIMEOUT_MS);
  const cleanBase = params.baseUrl.replace(/\/+$/, '');

  try {
    const response = await fetchFn(`${cleanBase}/api/v2/health/ready`, {
      method: 'GET',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json' },
    });

    if (response.status === 401 || response.status === 403 || response.status === 404) {
      await response.body?.cancel?.().catch(() => {});
      return {
        ready: false,
        state: 'unavailable',
        message: PREFLIGHT_UNAVAILABLE_MESSAGE,
        retryAfterMs: null,
      };
    }

    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      return {
        ready: false,
        state: 'starting',
        message: PREFLIGHT_CONNECTING_MESSAGE,
        retryAfterMs: 2500,
      };
    }

    const payload = await readHealthJsonBounded(response);
    const dbObj =
      payload && typeof payload.database === 'object' && payload.database !== null
        ? (payload.database as Record<string, unknown>)
        : null;

    if (payload && payload.status === 'ready' && dbObj?.ok === true) {
      return {
        ready: true,
        state: 'ready',
        message: PREFLIGHT_READY_MESSAGE,
        retryAfterMs: null,
      };
    }

    return {
      ready: false,
      state: 'starting',
      message: PREFLIGHT_CONNECTING_MESSAGE,
      retryAfterMs: 2500,
    };
  } catch {
    return {
      ready: false,
      state: 'starting',
      message: PREFLIGHT_CONNECTING_MESSAGE,
      retryAfterMs: 2500,
    };
  }
}

async function defaultGetAuthUser(): Promise<{ id: string } | null> {
  const supabase = await createClient();
  const { data } = await supabase.auth.getUser();
  return data?.user ? { id: data.user.id } : null;
}

/**
 * Authenticated, read-only GET handler for `/api/payments/youpi/preflight`.
 * Never creates orders, never touches fee/payment/electricity tables, and never leaks YouPI internals.
 */
export async function handleYoupiPreflightGet(
  req: NextRequest,
  deps: YoupiPreflightDeps = {}
): Promise<NextResponse> {
  const authUser = await (deps.getAuthUser ?? defaultGetAuthUser)(req);
  if (!authUser) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  }

  const gatewayEnabled = (deps.isGatewayEnabled ?? isPaymentGatewayEnabled)();
  const baseUrl = (deps.getBaseUrl ?? resolveYoupiBaseUrl)();
  if (!gatewayEnabled || !baseUrl) {
    return NextResponse.json(
      {
        ready: false,
        state: 'unavailable',
        message: PREFLIGHT_UNAVAILABLE_MESSAGE,
        retryAfterMs: null,
      } satisfies YoupiPreflightResult,
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const result = await probeYoupiReadinessOnce({
    baseUrl,
    fetchImpl: deps.fetchImpl,
    timeoutMs: deps.probeTimeoutMs,
  });

  return NextResponse.json(result, {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
  });
}
