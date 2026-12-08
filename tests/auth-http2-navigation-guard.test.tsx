import React from 'react';
import { render, screen, act, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NextRequest } from 'next/server';

const mockGetSession = vi.fn();
const mockOnAuthStateChange = vi.fn();
const mockClientSignOut = vi.fn();
const mockSignInWithPassword = vi.fn();
const mockClientFrom = vi.fn();

let authChangeCallback: ((event: string, session: unknown) => void) | null = null;

vi.mock('@/lib/supabase/client', () => ({
  supabase: {
    auth: {
      getSession: (...args: unknown[]) => mockGetSession(...args),
      onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
        authChangeCallback = cb;
        return mockOnAuthStateChange(cb);
      },
      signOut: (...args: unknown[]) => mockClientSignOut(...args),
      signInWithPassword: (...args: unknown[]) => mockSignInWithPassword(...args),
      signInWithOAuth: vi.fn(),
    },
    from: (...args: unknown[]) => mockClientFrom(...args),
  },
}));

const mockRouterPush = vi.fn();
const mockRouterReplace = vi.fn();
const mockRouter = {
  push: mockRouterPush,
  replace: mockRouterReplace,
};

vi.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
  useSearchParams: () => new URLSearchParams('tab=login'),
  usePathname: () => '/owner/dashboard',
}));

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

const mockMiddlewareGetUser = vi.fn();
vi.mock('@supabase/ssr', () => ({
  createServerClient: vi.fn(() => ({
    auth: {
      getUser: (...args: unknown[]) => mockMiddlewareGetUser(...args),
    },
  })),
}));

import { AuthProvider, useAuth } from '@/lib/auth/context';
import { __resetNavigationGuardForTests, navigateHardOnce } from '@/lib/auth/navigation';
import LoginPage from '@/app/auth/login/page';
import { middleware } from '@/middleware';

function OwnerLikeLogoutGuard() {
  const { user, profile, loading, signOut } = useAuth();
  React.useEffect(() => {
    if (!loading && (!user || !profile)) {
      navigateHardOnce('/auth/login', 'replace');
    }
  }, [loading, user, profile]);

  return (
    <button data-testid="logout-trigger" onClick={() => void signOut()}>
      Trigger Logout
    </button>
  );
}

describe('HTTP/2 Navigation & Auth Redirect Race Prevention', () => {
  let originalLocation: Location;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    __resetNavigationGuardForTests();
    authChangeCallback = null;

    originalLocation = window.location;
    // @ts-expect-error mock window.location
    delete window.location;
    (window as unknown as { location: Record<string, unknown> }).location = {
      ...originalLocation,
      pathname: '/owner/dashboard',
      href: 'https://staykosh-phi.vercel.app/owner/dashboard',
      replace: vi.fn(),
      assign: vi.fn(),
    };

    originalFetch = global.fetch;

    const storageMap = new Map<string, string>();
    const storageStub: Storage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
      removeItem: (k: string) => { storageMap.delete(k); },
      clear: () => { storageMap.clear(); },
      key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
      get length() { return storageMap.size; },
    };
    Object.defineProperty(window, 'localStorage', { value: storageStub, configurable: true, writable: true });
    Object.defineProperty(global, 'localStorage', { value: storageStub, configurable: true, writable: true });

    mockGetSession.mockResolvedValue({
      data: {
        session: {
          user: { id: 'owner-1', email: 'owner@staykosh.test' },
          access_token: 'tok_owner_1',
        },
      },
      error: null,
    });

    mockOnAuthStateChange.mockReturnValue({
      data: { subscription: { unsubscribe: vi.fn() } },
    });

    mockClientFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'prof-1', user_id: 'owner-1', email: 'owner@staykosh.test', role: 'owner', full_name: 'Owner', password_set: true },
            error: null,
          }),
        }),
      }),
    });

    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/account-state') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ missing_step: 'complete', is_complete: true, role: 'owner', password_set: true }),
        } as Response;
      }
      if (url === '/api/auth/signout') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, remoteRevoked: true }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    (window as unknown as { location: Location }).location = originalLocation;
    global.fetch = originalFetch;
  });

  it('1. navigateHardOnce suppresses duplicate back-to-back hard navigations that trigger ERR_HTTP2_PROTOCOL_ERROR', () => {
    expect(navigateHardOnce('/auth/login', 'replace')).toBe(true);
    expect(navigateHardOnce('/auth/login', 'replace')).toBe(false);
    expect(navigateHardOnce('/owner/dashboard', 'assign')).toBe(false);

    expect(window.location.replace).toHaveBeenCalledTimes(1);
    expect(window.location.replace).toHaveBeenCalledWith('/auth/login');
    expect(window.location.assign).not.toHaveBeenCalled();

    // BFCache restore clears the lock cleanly
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(navigateHardOnce('/owner/dashboard', 'assign')).toBe(true);
    expect(window.location.assign).toHaveBeenCalledTimes(1);
  });

  it('2. Logout suppresses competing SIGNED_OUT & shell redirects so window.location.replace fires exactly once', async () => {
    mockClientSignOut.mockImplementation(async () => {
      if (authChangeCallback) {
        authChangeCallback('SIGNED_OUT', null);
      }
      return { error: null };
    });

    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <OwnerLikeLogoutGuard />
        </AuthProvider>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(mockClientFrom).toHaveBeenCalled();
    });

    fireEvent.click(screen.getByTestId('logout-trigger'));
    const confirmLogoutBtn = await screen.findByRole('button', { name: /^Logout$/i });

    await act(async () => {
      fireEvent.click(confirmLogoutBtn);
    });

    expect(window.location.replace).toHaveBeenCalledTimes(1);
    expect(window.location.replace).toHaveBeenCalledWith('/auth/login');
  });

  it('3. Login submission navigates once via window.location.assign without a competing router.push race', async () => {
    mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
    mockSignInWithPassword.mockImplementation(async () => {
      mockGetSession.mockResolvedValue({
        data: {
          session: {
            user: { id: 'owner-1', email: 'owner@staykosh.test' },
            access_token: 'tok_owner_1',
          },
        },
        error: null,
      });
      return {
        data: {
          user: { id: 'owner-1', email: 'owner@staykosh.test' },
          session: { access_token: 'tok_owner_1' },
        },
        error: null,
      };
    });

    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <LoginPage />
        </AuthProvider>
      </QueryClientProvider>
    );

    fireEvent.change(screen.getByLabelText(/Email Address/i), { target: { value: 'owner@staykosh.test' } });
    fireEvent.change(screen.getByPlaceholderText('••••••••••••'), { target: { value: 'StrongPass123!' } });

    const submitBtn = screen
      .getAllByRole('button', { name: /^Sign In$/i })
      .find((btn) => btn.getAttribute('type') === 'submit');
    expect(submitBtn).toBeTruthy();
    await act(async () => {
      fireEvent.submit(submitBtn!.closest('form')!);
    });

    await waitFor(() => {
      expect(mockSignInWithPassword).toHaveBeenCalledTimes(1);
      expect(window.location.assign).toHaveBeenCalledTimes(1);
      expect(window.location.assign).toHaveBeenCalledWith('/owner/dashboard');
    });
    expect(mockRouterPush).not.toHaveBeenCalledWith('/owner/dashboard');
  });

  it('4. Middleware bypasses GoTrue churn on public/auth routes and preserves auth cookies on background prefetch races', async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://mockproj.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'mock-anon';

    const publicRes = await middleware(new NextRequest('https://staykosh-phi.vercel.app/auth/login'));
    expect(publicRes.status).toBe(200);
    expect(mockMiddlewareGetUser).not.toHaveBeenCalled();

    mockMiddlewareGetUser.mockResolvedValueOnce({
      data: { user: null },
      error: { message: 'Invalid Refresh Token: Refresh Token Not Found', code: 'refresh_token_not_found' },
    });

    const prefetchReq = new NextRequest('https://staykosh-phi.vercel.app/owner/payments?_rsc=abc', {
      headers: {
        'next-router-prefetch': '1',
        cookie: 'sb-mockproj-auth-token=valid-cookie',
      },
    });
    const prefetchRes = await middleware(prefetchReq);
    expect(prefetchRes.status).toBe(307);
    expect(prefetchRes.cookies.get('sb-mockproj-auth-token')).toBeUndefined();
  });
});
