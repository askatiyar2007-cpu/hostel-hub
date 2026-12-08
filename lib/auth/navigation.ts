/**
 * Single-flight hard navigation & sign-out redirect coordinator.
 *
 * Calling `window.location.replace` / `window.location.assign` multiple times in
 * quick succession (e.g. AuthProvider + OwnerShell/StudentShell, or Login
 * submit + useEffect) cancels the first HTTP/2 Document request (`ERR_ABORTED`)
 * and causes Chrome against Vercel Edge HTTP/2 to fail the second request with
 * `net::ERR_HTTP2_PROTOCOL_ERROR` ("This site can't be reached").
 */

const HARD_NAV_LOCK_WINDOW_MS = 3000;

let lastHardNavAt = 0;
let lastHardNavTarget: string | null = null;
let lastReplaceFn: unknown = null;
let lastAssignFn: unknown = null;
let pageshowListenerAttached = false;

let globalSignOutInFlight = false;
let signOutStartedAt = 0;
let signOutReplaceFn: unknown = null;

function resetHardNavLock(): void {
  lastHardNavAt = 0;
  lastHardNavTarget = null;
}

function ensurePageShowResetListener(): void {
  if (
    typeof window === 'undefined' ||
    pageshowListenerAttached ||
    typeof window.addEventListener !== 'function'
  ) {
    return;
  }
  pageshowListenerAttached = true;
  window.addEventListener('pageshow', (event: PageTransitionEvent) => {
    if (event?.persisted) {
      resetHardNavLock();
      endGlobalSignOut();
    }
  });
}

export function beginGlobalSignOut(): void {
  globalSignOutInFlight = true;
  signOutStartedAt = Date.now();
  signOutReplaceFn =
    typeof window !== 'undefined' && window.location ? window.location.replace : null;
}

export function endGlobalSignOut(): void {
  globalSignOutInFlight = false;
  signOutStartedAt = 0;
  signOutReplaceFn = null;
}

export function isGlobalSignOutInFlight(): boolean {
  if (!globalSignOutInFlight) {
    return false;
  }
  if (typeof window !== 'undefined' && window.location && signOutReplaceFn !== window.location.replace) {
    endGlobalSignOut();
    return false;
  }
  if (Date.now() - signOutStartedAt >= HARD_NAV_LOCK_WINDOW_MS) {
    endGlobalSignOut();
    return false;
  }
  return true;
}

export function navigateHardOnce(url: string, mode: 'replace' | 'assign' = 'replace'): boolean {
  if (typeof window === 'undefined' || !window.location) {
    return false;
  }

  ensurePageShowResetListener();

  const currentReplace = window.location.replace;
  const currentAssign = window.location.assign;
  const isSameLocationApi =
    lastReplaceFn === currentReplace && lastAssignFn === currentAssign;

  if (!isSameLocationApi) {
    resetHardNavLock();
    lastReplaceFn = currentReplace;
    lastAssignFn = currentAssign;
  }

  const now = Date.now();
  if (lastHardNavTarget !== null && now - lastHardNavAt < HARD_NAV_LOCK_WINDOW_MS) {
    return false;
  }

  lastHardNavAt = now;
  lastHardNavTarget = url;

  try {
    if (mode === 'assign' && typeof currentAssign === 'function') {
      window.location.assign(url);
    } else if (typeof currentReplace === 'function') {
      window.location.replace(url);
    } else {
      window.location.href = url;
    }
  } catch {
    window.location.href = url;
  }

  return true;
}

export function __resetNavigationGuardForTests(): void {
  resetHardNavLock();
  endGlobalSignOut();
  lastReplaceFn = null;
  lastAssignFn = null;
}
