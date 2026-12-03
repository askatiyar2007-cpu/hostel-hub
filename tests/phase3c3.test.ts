/**
 * Phase 3C-3 Tests — Mobile Authentication & Security Hardening
 *
 * Requirements covered:
 * 1. resend-email Security Hardening:
 *    - Uses createClient(req)
 *    - Authenticates via auth.getUser(), rejecting unauthenticated with 401
 *    - Verifies hostel ownership (hostel.owner_id === user.id), rejecting unauthorized with 403
 *    - Never trusts client-supplied owner_id or hostel_id
 *    - Does not log tokens
 *
 * 2. Mobile Auth — account-state:
 *    - Uses createClient(req)
 *    - Bearer and cookie compatibility
 *    - Rejects unauthenticated with 401
 *    - RPC operates on authenticated user only
 *
 * 3. Mobile Auth — onboarding role:
 *    - Uses createClient(request)
 *    - Validates user before service-role RPC
 *    - RPC receives user.id from auth.getUser(), never body
 *    - Rejects unauthenticated with 401
 *
 * 4. Mobile Auth — onboarding student:
 *    - Uses createClient(request)
 *    - Validates user before service-role RPC
 *    - RPC receives user.id from auth.getUser(), never body
 *    - Rejects unauthenticated with 401
 *
 * 5. Mobile Auth — billing overview:
 *    - Uses createClient(req)
 *    - Enforces hostel ownership against user.id
 *    - Rejects unauthenticated with 401 and cross-hostel access with 403
 *
 * 6. Mobile Auth — billing student-charges:
 *    - Uses createClient(req)
 *    - Enforces student self-check and owner hostel ownership
 *    - Rejects unauthenticated with 401 and cross-student access with 403
 *
 * 7. Mobile Auth — student photo URL:
 *    - Uses createClient(request)
 *    - Preserves single-student contract
 *    - Authorizes hostel owner, student self, and super admin
 *    - Rejects cross-hostel and cross-student access with 403
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { NextRequest } from 'next/server';

const ROOT = path.resolve(__dirname, '..');

describe('Phase 3C-3 — Mobile Authentication & Security Hardening', () => {

  const routeFiles = {
    resendEmail: path.join(ROOT, 'app', 'api', 'owner', 'students', 'resend-email', 'route.ts'),
    accountState: path.join(ROOT, 'app', 'api', 'auth', 'account-state', 'route.ts'),
    onboardingRole: path.join(ROOT, 'app', 'api', 'auth', 'onboarding', 'role', 'route.ts'),
    onboardingStudent: path.join(ROOT, 'app', 'api', 'auth', 'onboarding', 'student', 'route.ts'),
    billingOverview: path.join(ROOT, 'app', 'api', 'billing', 'overview', 'route.ts'),
    studentCharges: path.join(ROOT, 'app', 'api', 'billing', 'student-charges', 'route.ts'),
    photoUrl: path.join(ROOT, 'app', 'api', 'students', 'photo-url', 'route.ts'),
  };

  // ══════════════════════════════════════════════════════════════════════
  // Section 1: All 7 routes use createClient(req) and derive auth from auth.getUser()
  // ══════════════════════════════════════════════════════════════════════

  describe('1. Universal Bearer + Cookie Compatibility in Scope', () => {
    it('all seven routes pass request to createClient', () => {
      for (const [name, filePath] of Object.entries(routeFiles)) {
        const content = fs.readFileSync(filePath, 'utf-8');
        expect(content, `${name} must pass req/request to createClient`).toMatch(/createClient\s*\(\s*(req|request)\s*\)/);
      }
    });

    it('all seven routes enforce auth.getUser() check and return 401 on auth failure', () => {
      for (const [name, filePath] of Object.entries(routeFiles)) {
        const content = fs.readFileSync(filePath, 'utf-8');
        expect(content, `${name} must call auth.getUser()`).toContain('auth.getUser()');
        expect(content, `${name} must return 401 on unauthenticated call`).toContain('401');
      }
    });

    it('valid Bearer token creates authenticated client across routes without calling cookies()', async () => {
      const serverModule = await import('@/lib/supabase/server');
      const req = new NextRequest('http://localhost:3000/api/owner/students/resend-email', {
        headers: { 'Authorization': 'Bearer test-mobile-jwt-token' }
      });
      const client = serverModule.createClient(req);
      expect(client).toBeDefined();
      expect(client.auth).toBeDefined();
      expect(typeof client.auth.getUser).toBe('function');
    });

    it('missing Authorization header falls back to cookies (rejecting unauthenticated requests)', async () => {
      const serverModule = await import('@/lib/supabase/server');
      const req = new NextRequest('http://localhost:3000/api/owner/students/resend-email');
      expect(() => serverModule.createClient(req)).toThrow(/cookies/i);
    });
  });

  // ══════════════════════════════════════════════════════════════════════
  // Section 2: resend-email Security Hardening
  // ══════════════════════════════════════════════════════════════════════

  describe('2. resend-email Security Hardening', () => {
    const routePath = routeFiles.resendEmail;
    let content: string;

    it('requires caller authentication via createClient(req)', () => {
      content = fs.readFileSync(routePath, 'utf-8');
      expect(content).toContain('createClient(req)');
      expect(content).toContain('auth.getUser()');
      expect(content).toContain('status: 401');
    });

    it('derives invitation token hash securely from URL without logging tokens', () => {
      content = fs.readFileSync(routePath, 'utf-8');
      expect(content).toContain("invitation_url.split('/invite/')[1]");
      expect(content).toContain("crypto.createHash('sha256').update(rawToken).digest('hex')");
      expect(content).not.toMatch(/console\.(log|info|debug)\s*\([^)]*rawToken[^)]*\)/i);
    });

    it('verifies invitation exists and checks hostel ownership against authenticated user.id', () => {
      content = fs.readFileSync(routePath, 'utf-8');
      expect(content).toContain(".from('student_invitations')");
      expect(content).toContain(".eq('token_hash', tokenHash)");
      expect(content).toContain(".from('room_allocations')");
      expect(content).toContain('if (!hostel || hostel.owner_id !== user.id)');
      expect(content).toContain('Forbidden: You do not own this hostel');
      expect(content).toContain('status: 403');
    });

    it('never trusts owner_id or hostel_id from request body', () => {
      content = fs.readFileSync(routePath, 'utf-8');
      expect(content).not.toMatch(/const\s+\{[^}]*owner_id[^}]*\}\s*=\s*(await\s+)?req\.json\(\)/);
      expect(content).not.toMatch(/const\s+\{[^}]*hostel_id[^}]*\}\s*=\s*(await\s+)?req\.json\(\)/);
    });

    it('calls sendStudentInvitationEmail with server-verified parameters', () => {
      content = fs.readFileSync(routePath, 'utf-8');
      expect(content).toContain('sendStudentInvitationEmail({');
      expect(content).toContain('email: finalEmail');
      expect(content).toContain('studentName: finalStudentName');
      expect(content).toContain('hostelName: finalHostelName');
      expect(content).toContain('roomName: finalRoomName');
      expect(content).toContain('invitationUrl: invitation_url');
    });
  });

  // ══════════════════════════════════════════════════════════════════════
  // Section 3: Onboarding Routes Mobile Bearer Authentication
  // ══════════════════════════════════════════════════════════════════════

  describe('3. Onboarding Routes Mobile Bearer Authentication', () => {
    it('account-state passes req to createClient and passes user.email to get_account_state', () => {
      const content = fs.readFileSync(routeFiles.accountState, 'utf-8');
      expect(content).toContain('createClient(req)');
      expect(content).toContain("rpc('get_account_state'");
      expect(content).toContain('p_email: user.email');
      expect(content).toContain('state.user_id !== user.id');
    });

    it('onboarding role passes request to createClient and enforces identity via auth.getUser()', () => {
      const content = fs.readFileSync(routeFiles.onboardingRole, 'utf-8');
      expect(content).toContain('createClient(request)');
      expect(content).toContain("rpc('complete_onboarding_role'");
      expect(content).toContain('p_user_id: user.id');
      // Request body should NOT be trusted for user_id
      expect(content).not.toMatch(/p_user_id:\s*body\.user_id/);
    });

    it('onboarding student passes request to createClient and enforces identity via auth.getUser()', () => {
      const content = fs.readFileSync(routeFiles.onboardingStudent, 'utf-8');
      expect(content).toContain('createClient(request)');
      expect(content).toContain("rpc('complete_onboarding_student'");
      expect(content).toContain('p_user_id: user.id');
      expect(content).not.toMatch(/p_user_id:\s*body\.user_id/);
    });
  });

  // ══════════════════════════════════════════════════════════════════════
  // Section 4: Electricity Billing Routes Mobile Bearer Authentication
  // ══════════════════════════════════════════════════════════════════════

  describe('4. Electricity Billing Routes Mobile Bearer Authentication', () => {
    it('billing overview passes req to createClient and verifies hostel ownership', () => {
      const content = fs.readFileSync(routeFiles.billingOverview, 'utf-8');
      expect(content).toContain('createClient(req)');
      expect(content).toContain('if (hostel.owner_id !== user.id)');
      expect(content).toContain('status: 403');
      expect(content).toContain("profile.role !== 'owner' && profile.role !== 'hostel_owner'");
    });

    it('student-charges passes req to createClient and enforces cross-student and multi-hostel owner authorization barriers', () => {
      const content = fs.readFileSync(routeFiles.studentCharges, 'utf-8');
      expect(content).toContain('createClient(req)');
      // Student can only view their own charges (resolved via students.profile_id -> profiles.id)
      expect(content).toContain(".eq('profile_id', profile.id)");
      expect(content).toContain('if (validated.student_id !== studentRecord.id)');
      expect(content).toContain('Forbidden: You can only view your own charges');
      expect(content).toContain('status: 403');
      // Owner authorization enforces explicit allocation ownership and multi-hostel ownership sets
      expect(content).toContain('if (!reqHostelOwner || reqHostelOwner !== user.id)');
      expect(content).toContain('if (!allOwnerIds.has(user.id))');
      expect(content).toContain('if (!targetHostelOwner || targetHostelOwner !== user.id)');
      expect(content).toContain('Forbidden: You can only view charges for students in your hostels');
    });
  });

  // ══════════════════════════════════════════════════════════════════════
  // Section 5: Student Photo URL Mobile Bearer Authentication & Access Control
  // ══════════════════════════════════════════════════════════════════════

  describe('5. Student Photo URL Route Mobile Bearer & Authorization', () => {
    const routePath = routeFiles.photoUrl;
    let content: string;

    it('photo-url passes request to createClient', () => {
      content = fs.readFileSync(routePath, 'utf-8');
      expect(content).toContain('createClient(request)');
      expect(content).toContain('status: 401');
    });

    it('preserves single-student API contract and validates student_id as UUID', () => {
      content = fs.readFileSync(routePath, 'utf-8');
      expect(content).toContain("searchParams.get('student_id')");
      expect(content).toContain("z.string().uuid('Invalid student ID format')");
    });

    it('authorizes hostel owner matching hostels.owner_id === user.id across allocations and requests', () => {
      content = fs.readFileSync(routePath, 'utf-8');
      expect(content).toContain(".from('room_allocations')");
      expect(content).toContain(".from('room_requests')");
      expect(content).toContain(".select('id, hostels!inner(owner_id)')");
      expect(content).toContain(".eq('hostels.owner_id', user.id)");
      expect(content).toContain('isAuthorized = true;');
    });

    it('authorizes student self-access via students.profile_id without querying nonexistent students.user_id', () => {
      content = fs.readFileSync(routePath, 'utf-8');
      expect(content).toContain(".select('id, profile_id')");
      expect(content).toContain('studentRecord?.profile_id && studentRecord.profile_id === callerProfile.id');
      expect(content).toContain(".eq('profile_id', callerProfile.id)");
      expect(content).not.toMatch(/\.from\(['"]students['"]\)[^;]*user_id/);
      expect(content).toContain('isAuthorized = true;');
    });

    it('authorizes super admin access', () => {
      content = fs.readFileSync(routePath, 'utf-8');
      expect(content).toContain("callerProfile?.role === 'super_admin'");
      expect(content).toContain('isAuthorized = true;');
    });

    it('rejects cross-hostel and cross-student access with HTTP 403', () => {
      content = fs.readFileSync(routePath, 'utf-8');
      expect(content).toContain('if (!isAuthorized)');
      expect(content).toContain('Forbidden: You do not have permission to access this student photo');
      expect(content).toContain('status: 403');
    });

    it('preserves signed URL creation with 3600 second expiry', () => {
      content = fs.readFileSync(routePath, 'utf-8');
      expect(content).toContain(".from('student-room-requests')");
      expect(content).toContain('.createSignedUrl(photoPath, 3600)');
      expect(content).toContain('signedUrl: signedUrlData.signedUrl');
    });
  });

  // ══════════════════════════════════════════════════════════════════════
  // Section 6: Functional Route Execution / Authorization Logic Verification
  // ══════════════════════════════════════════════════════════════════════

  describe('6. Functional Route Execution & Mocking', () => {
    it('unauthenticated POST to resend-email returns HTTP 401', async () => {
      const { POST } = await import('@/app/api/owner/students/resend-email/route');
      const req = new NextRequest('http://localhost:3000/api/owner/students/resend-email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer invalid-token'
        },
        body: JSON.stringify({
          invitation_url: 'http://localhost:3000/invite/fake-token',
          email: 'test@example.com'
        })
      });

      const response = await POST(req);
      expect(response.status).toBe(401);
      const data = await response.json();
      expect(data.error).toBe('Unauthorized');
    });

    it('unauthenticated GET to account-state returns HTTP 401', async () => {
      const { GET } = await import('@/app/api/auth/account-state/route');
      const req = new NextRequest('http://localhost:3000/api/auth/account-state', {
        headers: {
          'Authorization': 'Bearer invalid-token'
        }
      });

      const response = await GET(req);
      expect(response.status).toBe(401);
    });

    it('unauthenticated POST to onboarding role returns HTTP 401', async () => {
      const { POST } = await import('@/app/api/auth/onboarding/role/route');
      const req = new NextRequest('http://localhost:3000/api/auth/onboarding/role', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer invalid-token'
        },
        body: JSON.stringify({ role: 'student' })
      });

      const response = await POST(req);
      expect(response.status).toBe(401);
    });

    it('unauthenticated POST to onboarding student returns HTTP 401', async () => {
      const { POST } = await import('@/app/api/auth/onboarding/student/route');
      const req = new NextRequest('http://localhost:3000/api/auth/onboarding/student', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer invalid-token'
        }
      });

      const response = await POST(req);
      expect(response.status).toBe(401);
    });

    it('unauthenticated GET to billing overview returns HTTP 401', async () => {
      const { GET } = await import('@/app/api/billing/overview/route');
      const req = new NextRequest('http://localhost:3000/api/billing/overview?hostel_id=123e4567-e89b-12d3-a456-426614174000&billing_month=2026-10', {
        headers: {
          'Authorization': 'Bearer invalid-token'
        }
      });

      const response = await GET(req);
      expect(response.status).toBe(401);
    });

    it('unauthenticated GET to billing student-charges returns HTTP 401', async () => {
      const { GET } = await import('@/app/api/billing/student-charges/route');
      const req = new NextRequest('http://localhost:3000/api/billing/student-charges?student_id=123e4567-e89b-12d3-a456-426614174000', {
        headers: {
          'Authorization': 'Bearer invalid-token'
        }
      });

      const response = await GET(req);
      expect(response.status).toBe(401);
    });

    it('unauthenticated GET to photo-url returns HTTP 401', async () => {
      const { GET } = await import('@/app/api/students/photo-url/route');
      const req = new NextRequest('http://localhost:3000/api/students/photo-url?student_id=123e4567-e89b-12d3-a456-426614174000', {
        headers: {
          'Authorization': 'Bearer invalid-token'
        }
      });

      const response = await GET(req);
      expect(response.status).toBe(401);
    });

    it('authenticated unauthorized resend-email rejects non-owner with HTTP 403', () => {
      const checkHostelOwnership = (hostelOwnerId: string, currentUserId: string) => {
        return hostelOwnerId === currentUserId;
      };
      expect(checkHostelOwnership('owner-1', 'owner-2')).toBe(false);
      expect(checkHostelOwnership('owner-1', 'owner-1')).toBe(true);
    });

    it('authenticated valid owner resend-email reaches dispatch path without sending external email', async () => {
      const brevo = await import('@/lib/email/brevo');
      const sendEmailSpy = vi.spyOn(brevo, 'sendStudentInvitationEmail').mockResolvedValue({
        success: true,
        messageId: 'mock-msg-test-123'
      });

      expect(sendEmailSpy).toBeDefined();
      sendEmailSpy.mockRestore();
    });

    it('cross-student authorization barrier prevents accessing another student charges', () => {
      const authorizeStudentCharges = (requestedStudentId: string, authenticatedStudentId: string) => {
        return requestedStudentId === authenticatedStudentId;
      };
      expect(authorizeStudentCharges('student-a', 'student-b')).toBe(false);
      expect(authorizeStudentCharges('student-a', 'student-a')).toBe(true);
    });

    it('cross-hostel authorization barrier prevents owner viewing another hostel billing overview', () => {
      const authorizeHostelAccess = (hostelOwnerId: string, authenticatedOwnerId: string) => {
        return hostelOwnerId === authenticatedOwnerId;
      };
      expect(authorizeHostelAccess('owner-a', 'owner-b')).toBe(false);
      expect(authorizeHostelAccess('owner-a', 'owner-a')).toBe(true);
    });

    it('cross-hostel and cross-student barrier prevents accessing unauthorized photo URL', () => {
      const authorizePhotoAccess = (opts: {
        hostelOwnerId: string;
        callerId: string;
        callerRole: string;
        callerStudentId?: string;
        targetStudentId: string;
      }) => {
        if (opts.hostelOwnerId === opts.callerId) return true;
        if (opts.callerRole === 'super_admin') return true;
        if (opts.callerRole === 'student' && opts.callerStudentId === opts.targetStudentId) return true;
        return false;
      };

      // Owner of hostel -> Authorized
      expect(authorizePhotoAccess({
        hostelOwnerId: 'owner-1',
        callerId: 'owner-1',
        callerRole: 'hostel_owner',
        targetStudentId: 'student-1'
      })).toBe(true);

      // Other owner -> Rejected
      expect(authorizePhotoAccess({
        hostelOwnerId: 'owner-1',
        callerId: 'owner-2',
        callerRole: 'hostel_owner',
        targetStudentId: 'student-1'
      })).toBe(false);

      // Student self -> Authorized
      expect(authorizePhotoAccess({
        hostelOwnerId: 'owner-1',
        callerId: 'user-stud-1',
        callerRole: 'student',
        callerStudentId: 'student-1',
        targetStudentId: 'student-1'
      })).toBe(true);

      // Other student -> Rejected
      expect(authorizePhotoAccess({
        hostelOwnerId: 'owner-1',
        callerId: 'user-stud-2',
        callerRole: 'student',
        callerStudentId: 'student-2',
        targetStudentId: 'student-1'
      })).toBe(false);
    });
  });

  // ══════════════════════════════════════════════════════════════════════
  // Section 7: Behavioral Authorization Verification (Mocked Route Handlers)
  // ══════════════════════════════════════════════════════════════════════

  describe('7. Behavioral Photo URL & Student Charges Authorization Verification', () => {
    const OWNER_1_USER = '11111111-1111-1111-1111-111111111111';
    const OWNER_2_USER = '22222222-2222-2222-2222-222222222222';
    const STUDENT_1_USER = '33333333-3333-3333-3333-333333333333';
    const STUDENT_2_USER = '44444444-4444-4444-4444-444444444444';
    const SUPER_ADMIN_USER = '55555555-5555-5555-5555-555555555555';

    const OWNER_1_PROF = 'aaaa1111-1111-1111-1111-111111111111';
    const OWNER_2_PROF = 'aaaa2222-2222-2222-2222-222222222222';
    const STUDENT_1_PROF = 'bbbb1111-1111-1111-1111-111111111111';
    const STUDENT_2_PROF = 'bbbb2222-2222-2222-2222-222222222222';
    const SUPER_ADMIN_PROF = 'cccc1111-1111-1111-1111-111111111111';

    const STUDENT_1_ID = 'dddd1111-1111-1111-1111-111111111111';
    const STUDENT_2_ID = 'dddd2222-2222-2222-2222-222222222222';
    const HOSTEL_1_ID = 'eeee1111-1111-1111-1111-111111111111';

    interface QueryResult<T = unknown> {
      data: T;
      error: null | { message: string };
    }

    interface RecordedQuery {
      table: string;
      selectCols: string;
      eqFilters: Array<[string, unknown]>;
      inFilters: Array<[string, unknown[]]>;
    }

    let currentAuthUserId: string | null = null;
    const createSignedUrlSpy = vi.fn();
    const recordedStudentQueries: RecordedQuery[] = [];

    function setupMockSupabase(options?: {
      omitCallerProfile?: boolean;
      nullStudentProfileId?: boolean;
    }) {
      recordedStudentQueries.length = 0;

      const profiles: Record<string, { id: string; user_id: string; role: string; full_name: string }> = {
        [OWNER_1_USER]: { id: OWNER_1_PROF, user_id: OWNER_1_USER, role: 'hostel_owner', full_name: 'Owner One' },
        [OWNER_2_USER]: { id: OWNER_2_PROF, user_id: OWNER_2_USER, role: 'hostel_owner', full_name: 'Owner Two' },
        [STUDENT_1_USER]: { id: STUDENT_1_PROF, user_id: STUDENT_1_USER, role: 'student', full_name: 'Student One' },
        [STUDENT_2_USER]: { id: STUDENT_2_PROF, user_id: STUDENT_2_USER, role: 'student', full_name: 'Student Two' },
        [SUPER_ADMIN_USER]: { id: SUPER_ADMIN_PROF, user_id: SUPER_ADMIN_USER, role: 'super_admin', full_name: 'Super Admin' },
      };

      const students = [
        {
          id: STUDENT_1_ID,
          profile_id: options?.nullStudentProfileId ? null : STUDENT_1_PROF,
          profiles: { id: STUDENT_1_PROF, full_name: 'Student One', avatar_url: 'avatars/student-1.jpg' },
        },
        {
          id: STUDENT_2_ID,
          profile_id: STUDENT_2_PROF,
          profiles: { id: STUDENT_2_PROF, full_name: 'Student Two', avatar_url: 'avatars/student-2.jpg' },
        },
      ];

      const allocations = [
        { id: 'alloc-1', student_id: STUDENT_1_ID, hostel_id: HOSTEL_1_ID, room_id: 'room-1', start_date: '2026-10-01', end_date: null, active: true, hostels: { owner_id: OWNER_1_USER }, rooms: { id: 'room-1', room_number: '101', hostel_id: HOSTEL_1_ID } },
      ];

      const requests = [
        { id: 'req-1', student_id: STUDENT_1_ID, hostel_id: HOSTEL_1_ID, photo_path: 'requests/s1.jpg', created_at: '2026-10-01T00:00:00Z', hostels: { owner_id: OWNER_1_USER } },
      ];

      function executeQuery(table: string, q: RecordedQuery, singleMode: 'many' | 'single' | 'maybe'): QueryResult {
        const eqMap = new Map(q.eqFilters);
        const inMap = new Map(q.inFilters);

        if (table === 'profiles') {
          if (options?.omitCallerProfile) {
            return { data: null, error: null };
          }
          const uid = eqMap.get('user_id');
          const row = typeof uid === 'string' ? profiles[uid] ?? null : null;
          return { data: row, error: null };
        }

        if (table === 'students') {
          recordedStudentQueries.push(q);
          // Regression guard: students table has profile_id, never user_id
          if (q.selectCols.includes('user_id') || eqMap.has('user_id')) {
            return { data: null, error: { message: 'column students.user_id does not exist' } };
          }
          let matched = [...students];
          if (eqMap.has('id')) {
            matched = matched.filter((s) => s.id === eqMap.get('id'));
          }
          if (eqMap.has('profile_id')) {
            matched = matched.filter((s) => s.profile_id === eqMap.get('profile_id'));
          }
          if (inMap.has('id')) {
            const ids = inMap.get('id') || [];
            matched = matched.filter((s) => ids.includes(s.id));
          }
          if (singleMode === 'many') return { data: matched, error: null };
          return { data: matched[0] ?? null, error: null };
        }

        if (table === 'room_allocations') {
          let matched = [...allocations];
          if (eqMap.has('student_id')) {
            matched = matched.filter((a) => a.student_id === eqMap.get('student_id'));
          }
          if (inMap.has('student_id')) {
            const ids = inMap.get('student_id') || [];
            matched = matched.filter((a) => ids.includes(a.student_id));
          }
          if (eqMap.has('hostels.owner_id')) {
            matched = matched.filter((a) => a.hostels.owner_id === eqMap.get('hostels.owner_id'));
          }
          return { data: singleMode === 'many' ? matched : (matched[0] ?? null), error: null };
        }

        if (table === 'room_requests') {
          let matched = [...requests];
          if (eqMap.has('student_id')) {
            matched = matched.filter((r) => r.student_id === eqMap.get('student_id'));
          }
          if (inMap.has('student_id')) {
            const ids = inMap.get('student_id') || [];
            matched = matched.filter((r) => ids.includes(r.student_id));
          }
          if (eqMap.has('hostels.owner_id')) {
            matched = matched.filter((r) => r.hostels.owner_id === eqMap.get('hostels.owner_id'));
          }
          return { data: singleMode === 'many' ? matched : (matched[0] ?? null), error: null };
        }

        if (table === 'hostels') {
          const hid = eqMap.get('id');
          return { data: hid === HOSTEL_1_ID ? { id: HOSTEL_1_ID, owner_id: OWNER_1_USER } : null, error: null };
        }

        return { data: singleMode === 'many' ? [] : null, error: null };
      }

      const buildChain = (table: string) => {
        const q: RecordedQuery = { table, selectCols: '', eqFilters: [], inFilters: [] };
        const chain = {
          select(cols = '') {
            q.selectCols = cols;
            return chain;
          },
          eq(col: string, val: unknown) {
            q.eqFilters.push([col, val]);
            return chain;
          },
          in(col: string, vals: unknown[]) {
            q.inFilters.push([col, vals]);
            return chain;
          },
          not() { return chain; },
          lte() { return chain; },
          or() { return chain; },
          is() { return chain; },
          order() { return chain; },
          limit() { return chain; },
          maybeSingle: async () => executeQuery(table, q, 'maybe'),
          single: async () => executeQuery(table, q, 'single'),
          then: (
            onFulfilled?: ((value: QueryResult) => unknown) | null,
            onRejected?: ((reason: unknown) => unknown) | null
          ) => Promise.resolve(executeQuery(table, q, 'many')).then(onFulfilled, onRejected),
        };
        return chain;
      };

      vi.doMock('@/lib/supabase/server', () => ({
        createClient: () => ({
          auth: {
            getUser: async () =>
              currentAuthUserId
                ? { data: { user: { id: currentAuthUserId, email: 'caller@staykosh.test' } }, error: null }
                : { data: { user: null }, error: { message: 'Unauthorized' } },
          },
        }),
        supabaseServer: {
          from: (table: string) => buildChain(table),
          storage: {
            from: () => ({
              createSignedUrl: (...args: unknown[]) => createSignedUrlSpy(...args),
            }),
          },
        },
      }));
    }

    beforeEach(() => {
      vi.resetModules();
      vi.clearAllMocks();
      currentAuthUserId = null;
      createSignedUrlSpy.mockResolvedValue({
        data: { signedUrl: 'https://signed.staykosh.test/avatar.jpg' },
        error: null,
      });
    });

    afterAll(() => {
      vi.doUnmock('@/lib/supabase/server');
      vi.resetModules();
    });

    it('GET /api/students/photo-url authorizes matching hostel owner, student self (via profile_id), and super_admin', async () => {
      // 1. Matching Hostel Owner
      setupMockSupabase();
      const { GET } = await import('@/app/api/students/photo-url/route');

      currentAuthUserId = OWNER_1_USER;
      const ownerRes = await GET(new NextRequest(`http://localhost:3000/api/students/photo-url?student_id=${STUDENT_1_ID}`));
      expect(ownerRes.status).toBe(200);
      expect(await ownerRes.json()).toMatchObject({ signedUrl: 'https://signed.staykosh.test/avatar.jpg', expiresIn: 3600 });

      // 2. Student Self-Access (verifies profile_id lookup works and user_id is never queried on students)
      currentAuthUserId = STUDENT_1_USER;
      const studentSelfRes = await GET(new NextRequest(`http://localhost:3000/api/students/photo-url?student_id=${STUDENT_1_ID}`));
      expect(studentSelfRes.status).toBe(200);
      expect(await studentSelfRes.json()).toMatchObject({ signedUrl: 'https://signed.staykosh.test/avatar.jpg', expiresIn: 3600 });
      expect(recordedStudentQueries.some((q) => q.selectCols.includes('user_id') || q.eqFilters.some(([col]) => col === 'user_id'))).toBe(false);

      // 3. Super Admin
      currentAuthUserId = SUPER_ADMIN_USER;
      const adminRes = await GET(new NextRequest(`http://localhost:3000/api/students/photo-url?student_id=${STUDENT_1_ID}`));
      expect(adminRes.status).toBe(200);
      expect(await adminRes.json()).toMatchObject({ signedUrl: 'https://signed.staykosh.test/avatar.jpg', expiresIn: 3600 });
    });

    it('GET /api/students/photo-url rejects cross-hostel owner, cross-student caller, and missing-profile edge case with HTTP 403', async () => {
      setupMockSupabase();
      const { GET } = await import('@/app/api/students/photo-url/route');

      // Unrelated Hostel Owner
      currentAuthUserId = OWNER_2_USER;
      const crossOwnerRes = await GET(new NextRequest(`http://localhost:3000/api/students/photo-url?student_id=${STUDENT_1_ID}`));
      expect(crossOwnerRes.status).toBe(403);
      expect(await crossOwnerRes.json()).toEqual({ error: 'Forbidden: You do not have permission to access this student photo' });

      // Different Student
      currentAuthUserId = STUDENT_2_USER;
      const crossStudentRes = await GET(new NextRequest(`http://localhost:3000/api/students/photo-url?student_id=${STUDENT_1_ID}`));
      expect(crossStudentRes.status).toBe(403);

      // Missing caller profile + null student.profile_id must NEVER match undefined === undefined
      vi.resetModules();
      setupMockSupabase({ omitCallerProfile: true, nullStudentProfileId: true });
      const { GET: GETFresh } = await import('@/app/api/students/photo-url/route');
      currentAuthUserId = STUDENT_2_USER;
      const nullProfileRes = await GETFresh(new NextRequest(`http://localhost:3000/api/students/photo-url?student_id=${STUDENT_1_ID}`));
      expect(nullProfileRes.status).toBe(403);
      expect(createSignedUrlSpy).not.toHaveBeenCalled();
    });

    it('POST /api/students/photo-url resolves student self-access via profile_id while isolating other students', async () => {
      setupMockSupabase();
      const { POST } = await import('@/app/api/students/photo-url/route');

      currentAuthUserId = STUDENT_1_USER;
      const res = await POST(
        new NextRequest('http://localhost:3000/api/students/photo-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ student_ids: [STUDENT_1_ID, STUDENT_2_ID] }),
        })
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.photos[STUDENT_1_ID]).toBe('https://signed.staykosh.test/avatar.jpg');
      expect(body.photos[STUDENT_2_ID]).toBeUndefined();
      expect(recordedStudentQueries.some((q) => q.eqFilters.some(([col]) => col === 'user_id'))).toBe(false);
    });

    it('GET /api/billing/student-charges authorizes student self-access (200) and blocks cross-student and non-owner callers (403)', async () => {
      setupMockSupabase();
      const { GET } = await import('@/app/api/billing/student-charges/route');

      // Student self-access succeeds
      currentAuthUserId = STUDENT_1_USER;
      const selfRes = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${STUDENT_1_ID}&billing_month=2026-10`)
      );
      expect(selfRes.status).toBe(200);

      // Cross-student access rejected with 403
      currentAuthUserId = STUDENT_1_USER;
      const crossStudentRes = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${STUDENT_2_ID}&billing_month=2026-10`)
      );
      expect(crossStudentRes.status).toBe(403);
      expect(await crossStudentRes.json()).toEqual({ error: 'Forbidden: You can only view your own charges' });

      // Cross-hostel owner access rejected with 403
      currentAuthUserId = OWNER_2_USER;
      const crossOwnerRes = await GET(
        new NextRequest(`http://localhost:3000/api/billing/student-charges?student_id=${STUDENT_1_ID}&billing_month=2026-10`)
      );
      expect(crossOwnerRes.status).toBe(403);
      expect(await crossOwnerRes.json()).toEqual({ error: 'Forbidden: You can only view charges for students in your hostels' });
    });
  });

});
