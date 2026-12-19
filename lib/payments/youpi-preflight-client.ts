export const PREFLIGHT_CONNECTING_MESSAGE = 'Connecting to payment service…';
export const PREFLIGHT_UNAVAILABLE_MESSAGE =
  'Payment service is temporarily unavailable. Please try again shortly.';
export const PREFLIGHT_READY_MESSAGE = 'Payment service is ready.';

export const DEFAULT_PREFLIGHT_REQUEST_TIMEOUT_MS = 6_000;
export const DEFAULT_PREFLIGHT_OVERALL_TIMEOUT_MS = 40_000;
export const DEFAULT_PREFLIGHT_POLL_DELAYS_MS: readonly number[] = [2000, 3000, 4000, 5000];

export type YoupiPreflightState = 'ready' | 'starting' | 'unavailable';

export interface YoupiPreflightResult {
  ready: boolean;
  state: YoupiPreflightState;
  message: string;
  retryAfterMs: number | null;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve(true);
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Client-safe bounded polling controller for checkout preflight (`GET /api/payments/youpi/preflight`).
 * Strictly capped by `overallTimeoutMs` and `AbortSignal`. Never polls indefinitely and never creates orders.
 */
export async function runBoundedCheckoutPreflight(params: {
  probe: (signal?: AbortSignal) => Promise<YoupiPreflightResult>;
  overallTimeoutMs?: number;
  requestTimeoutMs?: number;
  pollDelaysMs?: readonly number[];
  signal?: AbortSignal;
  nowMs?: () => number;
  sleepMs?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
  onStateChange?: (state: YoupiPreflightResult & { attempts: number }) => void;
}): Promise<YoupiPreflightResult & { attempts: number; aborted: boolean }> {
  const now = params.nowMs ?? Date.now;
  const sleep = params.sleepMs ?? waitAbortable;
  const overallTimeoutMs = Math.max(
    1000,
    params.overallTimeoutMs ?? DEFAULT_PREFLIGHT_OVERALL_TIMEOUT_MS
  );
  const perRequestTimeoutMs = Math.max(
    50,
    params.requestTimeoutMs ?? DEFAULT_PREFLIGHT_REQUEST_TIMEOUT_MS
  );
  const delays =
    params.pollDelaysMs && params.pollDelaysMs.length > 0
      ? params.pollDelaysMs
      : DEFAULT_PREFLIGHT_POLL_DELAYS_MS;
  const deadlineMs = now() + overallTimeoutMs;
  let attempts = 0;

  while (true) {
    if (params.signal?.aborted) {
      return {
        ready: false,
        state: 'starting',
        message: PREFLIGHT_CONNECTING_MESSAGE,
        retryAfterMs: null,
        attempts,
        aborted: true,
      };
    }

    const remainingBeforeProbe = deadlineMs - now();
    if (remainingBeforeProbe <= 0) {
      const out = {
        ready: false,
        state: 'unavailable' as const,
        message: PREFLIGHT_UNAVAILABLE_MESSAGE,
        retryAfterMs: null,
        attempts,
      };
      params.onStateChange?.(out);
      return { ...out, aborted: false };
    }

    const requestTimeoutMs = Math.max(1, Math.min(perRequestTimeoutMs, remainingBeforeProbe));
    attempts += 1;

    // Combine parent cancellation and per-request deadline via a dedicated AbortController
    // for broad browser and React Native / Hermes compatibility (no AbortSignal.any required).
    const attemptController = new AbortController();
    let timedOut = false;
    const onParentAbort = () => {
      attemptController.abort();
    };
    params.signal?.addEventListener('abort', onParentAbort, { once: true });
    const requestTimer = setTimeout(() => {
      timedOut = true;
      attemptController.abort();
    }, requestTimeoutMs);

    let cleanupRace = () => {};
    let res: YoupiPreflightResult;
    try {
      const abortPromise = new Promise<never>((_resolve, reject) => {
        const onAttemptAbort = () => {
          const err = new Error(timedOut ? 'Preflight request timed out' : 'Preflight aborted');
          err.name = timedOut ? 'TimeoutError' : 'AbortError';
          reject(err);
        };
        if (attemptController.signal.aborted) {
          onAttemptAbort();
          return;
        }
        attemptController.signal.addEventListener('abort', onAttemptAbort, { once: true });
        cleanupRace = () => {
          attemptController.signal.removeEventListener('abort', onAttemptAbort);
        };
      });
      const probePromise = Promise.resolve().then(() => params.probe(attemptController.signal));
      // Prevent unhandled rejection if probe fails after timeout or cancellation already won the race.
      probePromise.catch(() => {});
      res = await Promise.race([probePromise, abortPromise]);
    } catch {
      res = {
        ready: false,
        state: 'starting',
        message: PREFLIGHT_CONNECTING_MESSAGE,
        retryAfterMs: 2500,
      };
    } finally {
      clearTimeout(requestTimer);
      cleanupRace();
      params.signal?.removeEventListener('abort', onParentAbort);
    }

    if (params.signal?.aborted) {
      return {
        ready: false,
        state: 'starting',
        message: PREFLIGHT_CONNECTING_MESSAGE,
        retryAfterMs: null,
        attempts,
        aborted: true,
      };
    }

    if (res.state === 'ready' && res.ready) {
      const out = {
        ready: true,
        state: 'ready' as const,
        message: PREFLIGHT_READY_MESSAGE,
        retryAfterMs: null,
        attempts,
      };
      params.onStateChange?.(out);
      return { ...out, aborted: false };
    }

    if (res.state === 'unavailable') {
      const out = {
        ready: false,
        state: 'unavailable' as const,
        message: PREFLIGHT_UNAVAILABLE_MESSAGE,
        retryAfterMs: null,
        attempts,
      };
      params.onStateChange?.(out);
      return { ...out, aborted: false };
    }

    const remainingMs = deadlineMs - now();
    if (remainingMs <= 0) {
      const out = {
        ready: false,
        state: 'unavailable' as const,
        message: PREFLIGHT_UNAVAILABLE_MESSAGE,
        retryAfterMs: null,
        attempts,
      };
      params.onStateChange?.(out);
      return { ...out, aborted: false };
    }

    const connecting = {
      ready: false,
      state: 'starting' as const,
      message: PREFLIGHT_CONNECTING_MESSAGE,
      retryAfterMs: null,
      attempts,
    };
    params.onStateChange?.(connecting);

    const delayIdx = Math.min(attempts - 1, delays.length - 1);
    const desiredDelay = Math.max(0, res.retryAfterMs ?? delays[delayIdx] ?? 3000);
    const waitMs = Math.min(desiredDelay, remainingMs);
    const proceeded = await sleep(waitMs, params.signal);
    if (!proceeded) {
      return { ...connecting, aborted: true };
    }
  }
}
