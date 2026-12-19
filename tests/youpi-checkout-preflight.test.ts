import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  DEFAULT_PREFLIGHT_OVERALL_TIMEOUT_MS,
  DEFAULT_PREFLIGHT_REQUEST_TIMEOUT_MS,
  handleYoupiPreflightGet,
  PREFLIGHT_CONNECTING_MESSAGE,
  PREFLIGHT_READY_MESSAGE,
  PREFLIGHT_UNAVAILABLE_MESSAGE,
  probeYoupiReadinessOnce,
  runBoundedCheckoutPreflight,
} from '@/lib/payments/youpi-preflight';

describe('StayKosh — Read-Only YouPI Checkout Preflight', () => {
  it('1–2. Requires auth (401), uses GET only against /api/v2/health/ready, and never calls create-order', async () => {
    const unauthFetch = vi.fn();
    const unauthRes = await handleYoupiPreflightGet(
      new NextRequest('http://localhost:3000/api/payments/youpi/preflight', { method: 'GET' }),
      {
        getAuthUser: async () => null,
        fetchImpl: unauthFetch as unknown as typeof fetch,
      }
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthFetch).not.toHaveBeenCalled();

    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://youpi.example/api/v2/health/ready');
      expect(String(url)).not.toContain('create-order');
      expect(String(url)).not.toContain('/payments/orders');
      expect(init?.method).toBe('GET');
      return new Response(
        JSON.stringify({
          status: 'ready',
          service: 'youpi-payment-api-v2',
          database: {
            ok: true,
            dialect: 'postgres',
            latencyMs: 2,
            serverVersion: 'PostgreSQL 17.12 secret-build-details',
            databaseName: 'youpi_prod_internal',
          },
          outboxWorker: { workerId: 'worker-91-4ed33012' },
          uptimeSeconds: 133,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    const res = await handleYoupiPreflightGet(
      new NextRequest('http://localhost:3000/api/payments/youpi/preflight', { method: 'GET' }),
      {
        getAuthUser: async () => ({ id: 'user-1' }),
        isGatewayEnabled: () => true,
        getBaseUrl: () => 'https://youpi.example',
        fetchImpl: fetchMock as unknown as typeof fetch,
      }
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const json = await res.json();
    expect(json).toEqual({
      ready: true,
      state: 'ready',
      message: PREFLIGHT_READY_MESSAGE,
      retryAfterMs: null,
    });

    // Ensure 100% of internal infrastructure details are stripped
    const raw = JSON.stringify(json);
    for (const secret of [
      'PostgreSQL 17.12',
      'youpi_prod_internal',
      'worker-91-4ed33012',
      'uptimeSeconds',
      'latencyMs',
      'youpi.example',
      'dialect',
    ]) {
      expect(raw).not.toContain(secret);
    }
  });

  it('3–5. Distinguishes starting (503/502/timeout/HTML/oversized), unavailable (disabled/404), and bounded readiness recovery', async () => {
    // Sleeping / waking responses map to "starting"
    for (const mockResp of [
      () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
      () => new Response(JSON.stringify({ status: 'degraded', database: { ok: false, error: 'secret db err' } }), { status: 503 }),
      () => new Response('x'.repeat(20 * 1024), { status: 200, headers: { 'content-length': String(20 * 1024) } }),
    ]) {
      const r = await probeYoupiReadinessOnce({
        baseUrl: 'https://youpi.example',
        fetchImpl: (async () => mockResp()) as unknown as typeof fetch,
      });
      expect(r.ready).toBe(false);
      expect(r.state).toBe('starting');
      expect(r.message).toBe(PREFLIGHT_CONNECTING_MESSAGE);
      expect(JSON.stringify(r)).not.toContain('secret db err');
    }

    // Timeout maps to "starting"
    const timeoutRes = await probeYoupiReadinessOnce({
      baseUrl: 'https://youpi.example',
      fetchImpl: (async () => {
        const err = new Error('timed out');
        err.name = 'TimeoutError';
        throw err;
      }) as unknown as typeof fetch,
    });
    expect(timeoutRes.state).toBe('starting');

    // Gateway disabled or 404 maps immediately to "unavailable"
    const disabledRes = await handleYoupiPreflightGet(
      new NextRequest('http://localhost:3000/api/payments/youpi/preflight', { method: 'GET' }),
      {
        getAuthUser: async () => ({ id: 'user-1' }),
        isGatewayEnabled: () => false,
        getBaseUrl: () => 'https://youpi.example',
        fetchImpl: vi.fn() as unknown as typeof fetch,
      }
    );
    const disabledJson = await disabledRes.json();
    expect(disabledJson.state).toBe('unavailable');
    expect(disabledJson.ready).toBe(false);
    expect(disabledJson.message).toBe(PREFLIGHT_UNAVAILABLE_MESSAGE);

    const notFoundRes = await probeYoupiReadinessOnce({
      baseUrl: 'https://youpi.example',
      fetchImpl: (async () => new Response('', { status: 404 })) as unknown as typeof fetch,
    });
    expect(notFoundRes.state).toBe('unavailable');

    // Bounded polling: sleeping -> sleeping -> ready succeeds within window
    const seenStates: string[] = [];
    let clock = 0;
    let probeCalls = 0;
    const okRun = await runBoundedCheckoutPreflight({
      overallTimeoutMs: 40_000,
      pollDelaysMs: [2000, 3000],
      nowMs: () => clock,
      sleepMs: async (ms) => {
        clock += ms;
        return true;
      },
      probe: async () => {
        probeCalls += 1;
        if (probeCalls < 3) {
          return { ready: false, state: 'starting', message: PREFLIGHT_CONNECTING_MESSAGE, retryAfterMs: 2000 };
        }
        return { ready: true, state: 'ready', message: PREFLIGHT_READY_MESSAGE, retryAfterMs: null };
      },
      onStateChange: (s) => seenStates.push(`${s.state}:${s.message}`),
    });
    expect(okRun.ready).toBe(true);
    expect(okRun.state).toBe('ready');
    expect(okRun.aborted).toBe(false);
    expect(probeCalls).toBe(3);
    expect(seenStates).toEqual([
      `starting:${PREFLIGHT_CONNECTING_MESSAGE}`,
      `starting:${PREFLIGHT_CONNECTING_MESSAGE}`,
      `ready:${PREFLIGHT_READY_MESSAGE}`,
    ]);

    // Bounded polling: always sleeping stops strictly at overallTimeoutMs and returns unavailable
    let failClock = 0;
    let failProbes = 0;
    const failRun = await runBoundedCheckoutPreflight({
      overallTimeoutMs: 10_000,
      pollDelaysMs: [3000, 4000],
      nowMs: () => failClock,
      sleepMs: async (ms) => {
        failClock += ms;
        return true;
      },
      probe: async () => {
        failProbes += 1;
        return { ready: false, state: 'starting', message: PREFLIGHT_CONNECTING_MESSAGE, retryAfterMs: 3000 };
      },
    });
    expect(failRun.ready).toBe(false);
    expect(failRun.state).toBe('unavailable');
    expect(failRun.message).toBe(PREFLIGHT_UNAVAILABLE_MESSAGE);
    expect(failClock).toBe(10_000);
    expect(failProbes).toBeGreaterThanOrEqual(2);
    expect(failProbes).toBeLessThanOrEqual(6);

    // AbortSignal stops polling immediately
    const ctrl = new AbortController();
    let abortProbes = 0;
    const abortRun = await runBoundedCheckoutPreflight({
      overallTimeoutMs: 40_000,
      signal: ctrl.signal,
      probe: async () => {
        abortProbes += 1;
        ctrl.abort();
        return { ready: false, state: 'starting', message: PREFLIGHT_CONNECTING_MESSAGE, retryAfterMs: 2000 };
      },
    });
    expect(abortRun.aborted).toBe(true);
    expect(abortProbes).toBe(1);
  });

  it('per-request timeout aborts stalled probes, clamps to remaining overall deadline, ignores late resolutions, and cancels cleanly', async () => {
    expect(DEFAULT_PREFLIGHT_REQUEST_TIMEOUT_MS).toBe(6_000);
    expect(DEFAULT_PREFLIGHT_OVERALL_TIMEOUT_MS).toBe(40_000);

    // 1. Stalled probe aborted at per-request timeout while overall time remains -> starting -> next probe ready
    vi.useFakeTimers();
    try {
      const attemptSignals: AbortSignal[] = [];
      const lateBox: {
        resolve: ((v: { ready: boolean; state: 'ready'; message: string; retryAfterMs: null }) => void) | null;
      } = { resolve: null };
      const seenStates: string[] = [];
      let attempt = 0;

      const runPromise = runBoundedCheckoutPreflight({
        overallTimeoutMs: 40_000,
        requestTimeoutMs: 6_000,
        pollDelaysMs: [2000],
        onStateChange: (s) => seenStates.push(`${s.attempts}:${s.state}`),
        probe: async (signal) => {
          attempt += 1;
          if (signal) attemptSignals.push(signal);
          if (attempt === 1) {
            return new Promise((resolve) => {
              // Deliberately ignore abort signal so we verify race + late resolution discard
              lateBox.resolve = resolve;
            });
          }
          return { ready: true, state: 'ready', message: PREFLIGHT_READY_MESSAGE, retryAfterMs: null };
        },
      });

      await vi.advanceTimersByTimeAsync(5_999);
      expect(attemptSignals[0]?.aborted).toBe(false);
      expect(seenStates).toEqual([]);

      await vi.advanceTimersByTimeAsync(2);
      expect(attemptSignals[0]?.aborted).toBe(true);
      expect(seenStates).toEqual(['1:starting']);

      // Advance past retry delay -> attempt 2 succeeds cleanly
      await vi.advanceTimersByTimeAsync(2_500);
      const outcome = await runPromise;
      expect(outcome.ready).toBe(true);
      expect(outcome.state).toBe('ready');
      expect(outcome.attempts).toBe(2);
      expect(seenStates).toEqual(['1:starting', '2:ready']);

      // Resolving the stale timed-out promise later must NOT trigger any extra state changes
      lateBox.resolve?.({ ready: true, state: 'ready', message: PREFLIGHT_READY_MESSAGE, retryAfterMs: null });
      await Promise.resolve();
      expect(seenStates).toEqual(['1:starting', '2:ready']);
    } finally {
      vi.useRealTimers();
    }

    // 2. Request timeout is clamped to remaining overall deadline and transitions to unavailable at expiry
    vi.useFakeTimers();
    try {
      let clock = 0;
      const seenStates: string[] = [];
      let clampedSignal: AbortSignal | undefined;
      const startTime = Date.now();
      const clampedRun = runBoundedCheckoutPreflight({
        overallTimeoutMs: 1_500,
        requestTimeoutMs: 6_000,
        nowMs: () => startTime + clock,
        sleepMs: async (ms) => {
          clock += ms;
          return true;
        },
        onStateChange: (s) => seenStates.push(`${s.state}:${s.message}`),
        probe: async (signal) => {
          clampedSignal = signal;
          return new Promise(() => {});
        },
      });

      await vi.advanceTimersByTimeAsync(1_499);
      expect(clampedSignal?.aborted).toBe(false);
      clock = 1_500;
      await vi.advanceTimersByTimeAsync(2);
      const outcome = await clampedRun;
      expect(clampedSignal?.aborted).toBe(true);
      expect(outcome.ready).toBe(false);
      expect(outcome.state).toBe('unavailable');
      expect(outcome.message).toBe(PREFLIGHT_UNAVAILABLE_MESSAGE);
      expect(seenStates).toEqual([`unavailable:${PREFLIGHT_UNAVAILABLE_MESSAGE}`]);
    } finally {
      vi.useRealTimers();
    }

    // 3. Parent abort cancels an in-flight stalled request immediately without calling onStateChange
    vi.useFakeTimers();
    try {
      const parent = new AbortController();
      let innerSignal: AbortSignal | undefined;
      const onStateChange = vi.fn();
      const abortedRun = runBoundedCheckoutPreflight({
        overallTimeoutMs: 40_000,
        requestTimeoutMs: 6_000,
        signal: parent.signal,
        onStateChange,
        probe: async (signal) => {
          innerSignal = signal;
          return new Promise(() => {});
        },
      });

      await vi.advanceTimersByTimeAsync(100);
      expect(innerSignal?.aborted).toBe(false);
      parent.abort();
      const outcome = await abortedRun;
      expect(innerSignal?.aborted).toBe(true);
      expect(outcome.aborted).toBe(true);
      expect(onStateChange).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }

    // 4. Already-aborted parent signal returns aborted: true immediately with zero GET probes or state emissions
    const preAborted = new AbortController();
    preAborted.abort();
    const zeroProbe = vi.fn();
    const zeroStateChange = vi.fn();
    const preAbortedRun = await runBoundedCheckoutPreflight({
      overallTimeoutMs: 40_000,
      requestTimeoutMs: 6_000,
      signal: preAborted.signal,
      probe: zeroProbe as unknown as () => Promise<{
        ready: boolean;
        state: 'ready';
        message: string;
        retryAfterMs: null;
      }>,
      onStateChange: zeroStateChange,
    });
    expect(preAbortedRun.aborted).toBe(true);
    expect(preAbortedRun.attempts).toBe(0);
    expect(zeroProbe).not.toHaveBeenCalled();
    expect(zeroStateChange).not.toHaveBeenCalled();
  });

  it('9. Route exports GET only and preflight module performs zero rent/payment/electricity mutations', () => {
    const routeSrc = fs.readFileSync(
      path.join(process.cwd(), 'app/api/payments/youpi/preflight/route.ts'),
      'utf8'
    );
    const modSrc = fs.readFileSync(
      path.join(process.cwd(), 'lib/payments/youpi-preflight.ts'),
      'utf8'
    );

    expect(routeSrc).toContain('export async function GET');
    expect(routeSrc).not.toMatch(/export\s+async\s+function\s+(POST|PUT|PATCH|DELETE)/);
    for (const forbidden of [
      'create-order',
      'student_fees',
      'student_electricity_charges',
      'init_youpi_gateway_payment_order',
      'settle_youpi_gateway_payment',
      'apply_youpi_gateway_progress_state',
      "method: 'POST'",
    ]) {
      expect(modSrc).not.toContain(forbidden);
    }
  });
});
