import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { demoStore } from '../data/demo-store.js';
import {
  SESSION_COOKIE_NAME,
  demoGoogleAccessRequests,
  demoPasswordResetTokens,
  getDemoSessionByToken,
  getOrInitDemoAuthState,
  resetDemoAuthState,
  saveDemoPasswordResetToken,
} from '../security/auth-plugin.js';
import { generateTotpCode, hashToken } from '../security/crypto.js';
import { setGoogleCodeExchangerForTests } from '../services/google-oauth.js';

function extractCookieValue(
  setCookieHeader: string | string[] | undefined,
  name: string
): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const header of list) {
    const firstPart = header.split(';')[0] ?? '';
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx === -1) continue;
    const key = firstPart.slice(0, eqIdx).trim();
    const val = firstPart.slice(eqIdx + 1).trim();
    if (key === name) return val;
  }
  return '';
}

function parseQueryParam(urlStr: string, key: string): string {
  const parsed = new URL(urlStr, 'http://localhost:3000');
  return parsed.searchParams.get(key) ?? '';
}

describe('Auth Password Reset & Google SSO Flows', () => {
  const origEnv = {
    DEMO_MODE: process.env.DEMO_MODE,
    DATABASE_URL: process.env.DATABASE_URL,
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URI: process.env.GOOGLE_REDIRECT_URI,
    PUBLIC_APP_URL: process.env.PUBLIC_APP_URL,
    EMAIL_PROVIDER: process.env.EMAIL_PROVIDER,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
  };
  const origFetch = globalThis.fetch;

  const initialUsers = structuredClone(demoStore.users);
  const initialAuditLogs = structuredClone(demoStore.auditLogs);
  const initialPurchaseOrders = structuredClone(demoStore.purchaseOrders);
  const initialSettings = structuredClone(demoStore.settings);

  const defaultPassword =
    process.env.INITIAL_ADMIN_PASSWORD ?? 'ChangeMe-Interstate2026!';

  function restoreEnvVar(key: keyof typeof origEnv, val: string | undefined): void {
    if (val !== undefined) {
      process.env[key] = val;
    } else {
      delete process.env[key];
    }
  }

  beforeEach(() => {
    process.env.DEMO_MODE = 'true';
    delete process.env.DATABASE_URL;
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    delete process.env.GOOGLE_REDIRECT_URI;
    delete process.env.PUBLIC_APP_URL;
    delete process.env.EMAIL_PROVIDER;
    delete process.env.RESEND_API_KEY;

    setGoogleCodeExchangerForTests(null);
    resetDemoAuthState();

    demoStore.users.splice(0, demoStore.users.length, ...structuredClone(initialUsers));
    demoStore.auditLogs.splice(
      0,
      demoStore.auditLogs.length,
      ...structuredClone(initialAuditLogs)
    );
    demoStore.purchaseOrders.splice(
      0,
      demoStore.purchaseOrders.length,
      ...structuredClone(initialPurchaseOrders)
    );
    Object.assign(demoStore.settings, structuredClone(initialSettings));
  });

  afterEach(() => {
    setGoogleCodeExchangerForTests(null);
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();

    for (const [key, val] of Object.entries(origEnv) as Array<
      [keyof typeof origEnv, string | undefined]
    >) {
      restoreEnvVar(key, val);
    }

    resetDemoAuthState();
    demoStore.users.splice(0, demoStore.users.length, ...structuredClone(initialUsers));
    demoStore.auditLogs.splice(
      0,
      demoStore.auditLogs.length,
      ...structuredClone(initialAuditLogs)
    );
    demoStore.purchaseOrders.splice(
      0,
      demoStore.purchaseOrders.length,
      ...structuredClone(initialPurchaseOrders)
    );
    Object.assign(demoStore.settings, structuredClone(initialSettings));
  });

  function enableGoogleOAuthEnv(): void {
    process.env.GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'test-google-client-secret';
    process.env.GOOGLE_REDIRECT_URI = 'http://localhost:3000/api/auth/google/callback';
    process.env.PUBLIC_APP_URL = 'http://localhost:3000';
  }

  async function startGoogleFlow(
    app: Awaited<ReturnType<typeof buildApp>>,
    options?: {
      mode?: 'login' | 'reauth';
      returnTo?: string;
      sessionCookie?: string;
    }
  ): Promise<{ state: string; stateCookie: string; location: string }> {
    const params = new URLSearchParams();
    if (options?.mode) params.set('mode', options.mode);
    if (options?.returnTo) params.set('returnTo', options.returnTo);
    const qs = params.toString();

    const startRes = await app.inject({
      method: 'GET',
      url: `/api/auth/google/start${qs ? `?${qs}` : ''}`,
      headers: options?.sessionCookie
        ? { cookie: `${SESSION_COOKIE_NAME}=${options.sessionCookie}` }
        : undefined,
    });

    expect(startRes.statusCode).toBe(302);
    const location = String(startRes.headers.location ?? '');
    const state = parseQueryParam(location, 'state');
    const stateCookie = extractCookieValue(
      startRes.headers['set-cookie'],
      'ih_google_oauth_state'
    );
    return { state, stateCookie, location };
  }

  it('GET /api/auth/providers reports demo flags/accounts vs live configured mode', async () => {
    const app = await buildApp();

    // 1. Demo mode
    const demoRes = await app.inject({ method: 'GET', url: '/api/auth/providers' });
    expect(demoRes.statusCode).toBe(200);
    const demoBody = demoRes.json();
    expect(demoBody.demoMode).toBe(true);
    expect(demoBody.googleEnabled).toBe(true);
    expect(Array.isArray(demoBody.demoGoogleAccounts)).toBe(true);

    const chase = demoBody.demoGoogleAccounts.find(
      (u: { email: string }) => u.email === 'chase@interstatehomes.com'
    );
    const derek = demoBody.demoGoogleAccounts.find(
      (u: { email: string }) => u.email === 'super@interstatehomes.com'
    );
    expect(chase?.googleSsoEnabled).toBe(true);
    expect(derek?.googleSsoEnabled).toBe(false);

    // 2. Live mode without Google credentials (DEMO_MODE=false + DATABASE_URL set)
    process.env.DEMO_MODE = 'false';
    process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:5432/test';
    const liveUnconfiguredRes = await app.inject({
      method: 'GET',
      url: '/api/auth/providers',
    });
    expect(liveUnconfiguredRes.statusCode).toBe(200);
    expect(liveUnconfiguredRes.json()).toEqual({
      googleEnabled: false,
      demoMode: false,
    });

    // 3. Live configured mode
    enableGoogleOAuthEnv();
    const liveConfiguredRes = await app.inject({
      method: 'GET',
      url: '/api/auth/providers',
    });
    expect(liveConfiguredRes.statusCode).toBe(200);
    expect(liveConfiguredRes.json()).toEqual({
      googleEnabled: true,
      demoMode: false,
    });

    await app.close();
  });

  it('handles forgot-password & reset-password with non-enumeration, single-use/expiry, weak password rejection, and full session revocation', async () => {
    const app = await buildApp();

    // Capture outbound reset email HTML via Resend transport mock so we obtain the real raw token
    let capturedResetToken = '';
    process.env.EMAIL_PROVIDER = 'resend';
    process.env.RESEND_API_KEY = 're_test_key';
    globalThis.fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { html?: string };
      const match = body.html?.match(/\/reset-password\?token=([^"&]+)/);
      if (match?.[1]) {
        capturedResetToken = decodeURIComponent(match[1]);
      }
      return new Response(JSON.stringify({ id: 'email-msg-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    // 1. Unknown email returns generic 200 and does NOT create token or reveal anything
    const unknownRes = await app.inject({
      method: 'POST',
      url: '/api/auth/forgot-password',
      payload: { email: 'nonexistent@example.com' },
    });
    expect(unknownRes.statusCode).toBe(200);
    expect(unknownRes.json()).toEqual({
      sent: true,
      message:
        'If an active account matches that email, password reset instructions have been sent.',
    });
    expect(demoPasswordResetTokens.size).toBe(0);
    expect(capturedResetToken).toBe('');

    // 2. Active user receives identical 200 (never returns token in HTTP response)
    // First sign in two active sessions for Amanda to verify all prior sessions get revoked
    const login1 = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'amanda@interstatehomes.com', password: defaultPassword },
    });
    const login2 = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'amanda@interstatehomes.com', password: defaultPassword },
    });
    const sessionCookie1 = extractCookieValue(
      login1.headers['set-cookie'],
      SESSION_COOKIE_NAME
    );
    const sessionCookie2 = extractCookieValue(
      login2.headers['set-cookie'],
      SESSION_COOKIE_NAME
    );
    expect(sessionCookie1).not.toBe('');
    expect(sessionCookie2).not.toBe('');

    // Mark Amanda as mustChangePassword to verify reset-password clears it
    const amandaAuth = await getOrInitDemoAuthState('usr-amanda');
    expect(amandaAuth).not.toBeNull();
    amandaAuth!.mustChangePassword = true;

    const knownRes = await app.inject({
      method: 'POST',
      url: '/api/auth/forgot-password',
      payload: { email: 'amanda@interstatehomes.com' },
    });
    expect(knownRes.statusCode).toBe(200);
    expect(knownRes.json()).toEqual(unknownRes.json());
    expect(JSON.stringify(knownRes.json())).not.toContain('token=');
    expect(capturedResetToken.length).toBeGreaterThan(20);
    expect(JSON.stringify(knownRes.json())).not.toContain(capturedResetToken);
    expect(demoPasswordResetTokens.size).toBe(1);

    // 3. Weak password (< 12 chars) is rejected with 400 and does NOT consume the token
    const weakRes = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      payload: { token: capturedResetToken, newPassword: 'TooShort1!' },
    });
    expect(weakRes.statusCode).toBe(400);
    expect(weakRes.json().error).toBe('WeakPassword');

    // 4. Wrong token is rejected with 400
    const wrongTokenRes = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      payload: { token: 'invalid-reset-token-value', newPassword: 'ValidResetPassword2026!' },
    });
    expect(wrongTokenRes.statusCode).toBe(400);
    expect(wrongTokenRes.json().error).toBe('InvalidOrExpiredToken');

    // 5. Expired token is rejected with 400
    const expiredRawToken = 'expired-token-sample-12345';
    saveDemoPasswordResetToken({
      id: 'prt-expired',
      userId: 'usr-amanda',
      tokenHash: hashToken(expiredRawToken),
      expiresAt: Date.now() - 60_000,
      usedAt: null,
      createdAt: Date.now() - 120_000,
    });
    const expiredRes = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      payload: { token: expiredRawToken, newPassword: 'ValidResetPassword2026!' },
    });
    expect(expiredRes.statusCode).toBe(400);
    expect(expiredRes.json().error).toBe('InvalidOrExpiredToken');

    // 6. Valid reset succeeds, updates password, clears mustChangePassword, revokes ALL prior sessions
    const resetOkRes = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      payload: { token: capturedResetToken, newPassword: 'BrandNewStrongPassword2026!' },
    });
    expect(resetOkRes.statusCode).toBe(200);
    expect(resetOkRes.json()).toEqual({ reset: true });

    // Token is single-use: reusing it fails with 400
    const reuseRes = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      payload: { token: capturedResetToken, newPassword: 'AnotherStrongPassword2026!' },
    });
    expect(reuseRes.statusCode).toBe(400);
    expect(reuseRes.json().error).toBe('InvalidOrExpiredToken');

    // Both old session cookies are revoked (401)
    const oldMe1 = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie1}` },
    });
    expect(oldMe1.statusCode).toBe(401);

    const oldMe2 = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie2}` },
    });
    expect(oldMe2.statusCode).toBe(401);

    // Old password fails; new password signs in with mustChangePassword: false
    const oldPwdLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'amanda@interstatehomes.com', password: defaultPassword },
    });
    expect(oldPwdLogin.statusCode).toBe(401);

    const newPwdLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: 'amanda@interstatehomes.com',
        password: 'BrandNewStrongPassword2026!',
      },
    });
    expect(newPwdLogin.statusCode).toBe(200);
    expect(newPwdLogin.json().mustChangePassword).toBe(false);
    expect(newPwdLogin.json().user.mustChangePassword).toBe(false);

    await app.close();
  });

  it('enforces admin RBAC on temporary password reset, revokes sessions, forces mustChangePassword, and clears it on change-password', async () => {
    const app = await buildApp();

    // 1. Target user (Derek / usr-super) signs in first
    const userLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'super@interstatehomes.com', password: defaultPassword },
    });
    expect(userLogin.statusCode).toBe(200);
    const priorCookie = extractCookieValue(
      userLogin.headers['set-cookie'],
      SESSION_COOKIE_NAME
    );

    // 2. Non-admin roles get 403
    for (const nonAdminRole of ['project_manager', 'estimator_approver', 'subcontractor']) {
      const deniedRes = await app.inject({
        method: 'POST',
        url: '/api/admin/users/usr-super/reset-password',
        headers: { 'x-demo-role': nonAdminRole },
      });
      expect(deniedRes.statusCode).toBe(403);
    }

    // 3. Admin resets usr-super password
    const resetRes = await app.inject({
      method: 'POST',
      url: '/api/admin/users/usr-super/reset-password',
      headers: { 'x-demo-role': 'admin' },
    });
    expect(resetRes.statusCode).toBe(200);
    const resetBody = resetRes.json() as {
      userId: string;
      temporaryPassword: string;
      mustChangePassword: boolean;
    };
    expect(resetBody.userId).toBe('usr-super');
    expect(resetBody.mustChangePassword).toBe(true);
    expect(resetBody.temporaryPassword.length).toBeGreaterThanOrEqual(16);

    // 4. Prior active session was revoked
    const staleMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${priorCookie}` },
    });
    expect(staleMe.statusCode).toBe(401);

    // 5. Login with temporary password returns mustChangePassword: true
    const tempLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: 'super@interstatehomes.com',
        password: resetBody.temporaryPassword,
      },
    });
    expect(tempLogin.statusCode).toBe(200);
    expect(tempLogin.json().mustChangePassword).toBe(true);
    expect(tempLogin.json().user.mustChangePassword).toBe(true);
    const tempCookie = extractCookieValue(
      tempLogin.headers['set-cookie'],
      SESSION_COOKIE_NAME
    );

    const meBeforeChange = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${tempCookie}` },
    });
    expect(meBeforeChange.statusCode).toBe(200);
    expect(meBeforeChange.json().user.mustChangePassword).toBe(true);

    // Server-side enforcement: protected endpoints and MFA setup must reject while mustChangePassword is true
    const blockedHomes = await app.inject({
      method: 'GET',
      url: '/api/homes',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${tempCookie}` },
    });
    expect(blockedHomes.statusCode).toBe(403);
    expect(blockedHomes.json().error).toBe('PasswordChangeRequired');

    const blockedMfaSetup = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/setup',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${tempCookie}` },
    });
    expect(blockedMfaSetup.statusCode).toBe(403);
    expect(blockedMfaSetup.json().error).toBe('PasswordChangeRequired');

    // 6. /api/auth/change-password clears mustChangePassword: false
    const changeRes = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${tempCookie}` },
      payload: {
        currentPassword: resetBody.temporaryPassword,
        newPassword: 'DerekUpdatedPassword2026!',
      },
    });
    expect(changeRes.statusCode).toBe(200);

    const allowedHomes = await app.inject({
      method: 'GET',
      url: '/api/homes',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${tempCookie}` },
    });
    expect(allowedHomes.statusCode).toBe(200);

    const meAfterChange = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${tempCookie}` },
    });
    expect(meAfterChange.statusCode).toBe(200);
    expect(meAfterChange.json().user.mustChangePassword).toBe(false);

    const loginAfterChange = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: 'super@interstatehomes.com',
        password: 'DerekUpdatedPassword2026!',
      },
    });
    expect(loginAfterChange.statusCode).toBe(200);
    expect(loginAfterChange.json().mustChangePassword).toBe(false);

    await app.close();
  });

  it('handles live Google OAuth PKCE start & callback: state checks, unverified email, denied access request, sub binding, MFA pending, sub mismatch, and reauth', async () => {
    const app = await buildApp();

    // Unconfigured Google OAuth redirects to /login?googleError=not_configured
    const unconfiguredStart = await app.inject({
      method: 'GET',
      url: '/api/auth/google/start',
    });
    expect(unconfiguredStart.statusCode).toBe(302);
    expect(unconfiguredStart.headers.location).toBe(
      'http://localhost:3000/login?googleError=not_configured'
    );

    enableGoogleOAuthEnv();

    // 1. Start returns PKCE redirect + encrypted state cookie
    const start1 = await startGoogleFlow(app, { mode: 'login', returnTo: '/estimates' });
    expect(start1.location.startsWith('https://accounts.google.com/o/oauth2/v2/auth')).toBe(
      true
    );
    expect(parseQueryParam(start1.location, 'code_challenge_method')).toBe('S256');
    expect(parseQueryParam(start1.location, 'code_challenge').length).toBeGreaterThan(20);
    expect(start1.stateCookie.length).toBeGreaterThan(20);

    // 2. Missing or mismatched state cookie -> googleError=invalid_state
    const missingCookieCb = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=auth-code-1&state=${encodeURIComponent(start1.state)}`,
    });
    expect(missingCookieCb.statusCode).toBe(302);
    expect(missingCookieCb.headers.location).toBe(
      'http://localhost:3000/login?googleError=invalid_state'
    );

    const wrongStateCb = await app.inject({
      method: 'GET',
      url: '/api/auth/google/callback?code=auth-code-1&state=tampered-state',
      headers: { cookie: `ih_google_oauth_state=${start1.stateCookie}` },
    });
    expect(wrongStateCb.statusCode).toBe(302);
    expect(wrongStateCb.headers.location).toBe(
      'http://localhost:3000/login?googleError=invalid_state'
    );

    // 3. Unverified Google email -> googleError=email_unverified
    setGoogleCodeExchangerForTests(async () => ({
      sub: 'google-sub-unverified',
      email: 'amanda@interstatehomes.com',
      emailVerified: false,
      fullName: 'Amanda Miller',
    }));
    const unverifiedCb = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=auth-code-2&state=${encodeURIComponent(start1.state)}`,
      headers: { cookie: `ih_google_oauth_state=${start1.stateCookie}` },
    });
    expect(unverifiedCb.statusCode).toBe(302);
    expect(unverifiedCb.headers.location).toBe(
      'http://localhost:3000/login?googleError=email_unverified'
    );

    // 4. Unapproved / googleSsoEnabled: false email -> not_authorized, upserts googleAccessRequests, logs audit
    const startDenied = await startGoogleFlow(app, { mode: 'login' });
    setGoogleCodeExchangerForTests(async () => ({
      sub: 'google-sub-derek',
      email: 'super@interstatehomes.com',
      emailVerified: true,
      fullName: 'Derek Bradshaw',
    }));
    const deniedCb = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=auth-code-3&state=${encodeURIComponent(startDenied.state)}`,
      headers: { cookie: `ih_google_oauth_state=${startDenied.stateCookie}` },
    });
    expect(deniedCb.statusCode).toBe(302);
    expect(deniedCb.headers.location).toBe(
      'http://localhost:3000/login?googleError=not_authorized&email=super%40interstatehomes.com&reason=sso_disabled'
    );
    expect(demoGoogleAccessRequests.size).toBe(1);
    const createdReq = Array.from(demoGoogleAccessRequests.values())[0]!;
    expect(createdReq.email).toBe('super@interstatehomes.com');
    expect(createdReq.status).toBe('pending');
    expect(createdReq.googleSub).toBe('google-sub-derek');
    expect(
      demoStore.auditLogs.some(
        (a) =>
          a.action === 'auth.google_login_denied' &&
          a.actorEmail === 'super@interstatehomes.com'
      )
    ).toBe(true);

    // 5. Approved email without MFA binds googleSub, creates session, sets cookie, redirects returnTo
    const startApproved = await startGoogleFlow(app, {
      mode: 'login',
      returnTo: '/estimates',
    });
    setGoogleCodeExchangerForTests(async ({ codeVerifier }) => {
      expect(codeVerifier.length).toBeGreaterThan(20);
      return {
        sub: 'google-sub-amanda-123',
        email: 'amanda@interstatehomes.com',
        emailVerified: true,
        fullName: 'Amanda Miller',
      };
    });
    const approvedCb = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=auth-code-4&state=${encodeURIComponent(startApproved.state)}`,
      headers: { cookie: `ih_google_oauth_state=${startApproved.stateCookie}` },
    });
    expect(approvedCb.statusCode).toBe(302);
    expect(approvedCb.headers.location).toBe('http://localhost:3000/estimates');
    const amandaCookie = extractCookieValue(
      approvedCb.headers['set-cookie'],
      SESSION_COOKIE_NAME
    );
    expect(amandaCookie.length).toBeGreaterThan(20);
    const amandaAuthState = await getOrInitDemoAuthState('usr-amanda');
    expect(amandaAuthState?.googleSub).toBe('google-sub-amanda-123');

    const amandaMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${amandaCookie}` },
    });
    expect(amandaMe.statusCode).toBe(200);
    expect(amandaMe.json().user.email).toBe('amanda@interstatehomes.com');
    expect(amandaMe.json().user.googleSsoEnabled).toBe(true);

    // 6. googleSub mismatch rejected (googleError=account_mismatch)
    const startMismatch = await startGoogleFlow(app, { mode: 'login' });
    setGoogleCodeExchangerForTests(async () => ({
      sub: 'google-sub-different-999',
      email: 'amanda@interstatehomes.com',
      emailVerified: true,
      fullName: 'Amanda Miller',
    }));
    const mismatchCb = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=auth-code-5&state=${encodeURIComponent(startMismatch.state)}`,
      headers: { cookie: `ih_google_oauth_state=${startMismatch.stateCookie}` },
    });
    expect(mismatchCb.statusCode).toBe(302);
    expect(mismatchCb.headers.location).toBe(
      'http://localhost:3000/login?googleError=account_mismatch'
    );
    expect(
      extractCookieValue(mismatchCb.headers['set-cookie'], SESSION_COOKIE_NAME)
    ).toBe('');

    // 7. Approved email WITH local TOTP MFA creates mfaPending session & redirects /login?mfa=1
    const mfaSetupRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/setup',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${amandaCookie}` },
    });
    expect(mfaSetupRes.statusCode).toBe(200);
    const { secret } = mfaSetupRes.json() as { secret: string };
    const mfaEnableRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/verify',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${amandaCookie}` },
      payload: { code: generateTotpCode(secret) },
    });
    expect(mfaEnableRes.statusCode).toBe(200);

    const startMfaLogin = await startGoogleFlow(app, { mode: 'login' });
    setGoogleCodeExchangerForTests(async () => ({
      sub: 'google-sub-amanda-123',
      email: 'amanda@interstatehomes.com',
      emailVerified: true,
      fullName: 'Amanda Miller',
    }));
    const mfaCb = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=auth-code-6&state=${encodeURIComponent(startMfaLogin.state)}`,
      headers: { cookie: `ih_google_oauth_state=${startMfaLogin.stateCookie}` },
    });
    expect(mfaCb.statusCode).toBe(302);
    expect(mfaCb.headers.location).toBe('http://localhost:3000/login?mfa=1');
    const pendingMfaCookie = extractCookieValue(
      mfaCb.headers['set-cookie'],
      SESSION_COOKIE_NAME
    );
    expect(pendingMfaCookie.length).toBeGreaterThan(20);

    const blockedMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${pendingMfaCookie}` },
    });
    expect(blockedMe.statusCode).toBe(401);
    expect(blockedMe.json().error).toBe('MfaRequired');

    const completeMfa = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/verify',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${pendingMfaCookie}` },
      payload: { code: generateTotpCode(secret) },
    });
    expect(completeMfa.statusCode).toBe(200);

    // 8. Step-up Google reauth updates lastReauthAt; mismatched actorUserId rejected
    const memSess = getDemoSessionByToken(pendingMfaCookie)!;
    const staleReauthAt = Date.now() - 25 * 60_000;
    memSess.lastReauthAt = staleReauthAt;

    // Stale session is blocked from signing PO
    const staleSign = await app.inject({
      method: 'POST',
      url: '/api/purchase-orders/po-ch14-22-01/sign',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${pendingMfaCookie}` },
    });
    expect(staleSign.statusCode).toBe(401);
    expect(staleSign.json().error).toBe('ReauthRequired');

    // Mismatched actorUserId (Amanda started reauth, callback returns Chase)
    const startBadReauth = await startGoogleFlow(app, {
      mode: 'reauth',
      returnTo: '/purchase-orders',
      sessionCookie: pendingMfaCookie,
    });
    setGoogleCodeExchangerForTests(async () => ({
      sub: 'google-sub-chase-456',
      email: 'chase@interstatehomes.com',
      emailVerified: true,
      fullName: 'Chase Stratton',
    }));
    const badReauthCb = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=auth-code-7&state=${encodeURIComponent(startBadReauth.state)}`,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${pendingMfaCookie}; ih_google_oauth_state=${startBadReauth.stateCookie}`,
      },
    });
    expect(badReauthCb.statusCode).toBe(302);
    expect(badReauthCb.headers.location).toBe(
      'http://localhost:3000/login?googleError=account_mismatch'
    );
    expect(memSess.lastReauthAt).toBe(staleReauthAt);

    // Matching actorUserId refreshes lastReauthAt & redirects with ?reauth=google_ok
    const startOkReauth = await startGoogleFlow(app, {
      mode: 'reauth',
      returnTo: '/purchase-orders',
      sessionCookie: pendingMfaCookie,
    });
    setGoogleCodeExchangerForTests(async () => ({
      sub: 'google-sub-amanda-123',
      email: 'amanda@interstatehomes.com',
      emailVerified: true,
      fullName: 'Amanda Miller',
    }));
    const okReauthCb = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=auth-code-8&state=${encodeURIComponent(startOkReauth.state)}`,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${pendingMfaCookie}; ih_google_oauth_state=${startOkReauth.stateCookie}`,
      },
    });
    expect(okReauthCb.statusCode).toBe(302);
    expect(okReauthCb.headers.location).toBe(
      'http://localhost:3000/purchase-orders?reauth=google_ok'
    );
    expect(memSess.lastReauthAt).toBeGreaterThan(staleReauthAt);

    // PO signing succeeds now that lastReauthAt is refreshed
    const freshSign = await app.inject({
      method: 'POST',
      url: '/api/purchase-orders/po-ch14-22-01/sign',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${pendingMfaCookie}` },
    });
    expect(freshSign.statusCode).toBe(200);

    // Multi-byte UTF-8 state with same character count must redirect cleanly (never 500 RangeError)
    const utf8Start = await startGoogleFlow(app);
    const sameCharLenUtf8State = 'é'.repeat(utf8Start.state.length);
    const utf8Cb = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=auth-code-utf8&state=${encodeURIComponent(sameCharLenUtf8State)}`,
      headers: { cookie: `ih_google_oauth_state=${utf8Start.stateCookie}` },
    });
    expect(utf8Cb.statusCode).toBe(302);
    expect(utf8Cb.headers.location).toBe('http://localhost:3000/login?googleError=invalid_state');

    await app.close();
  });

  it('supports POST /api/auth/google/demo-login in Demo mode and returns 404 when Google OAuth is configured or in Postgres mode', async () => {
    const app = await buildApp();

    // 1. Approved user in Demo mode -> 200 + session cookie
    const okRes = await app.inject({
      method: 'POST',
      url: '/api/auth/google/demo-login',
      payload: { email: 'amanda@interstatehomes.com' },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json().authorized).toBe(true);
    expect(okRes.json().user.email).toBe('amanda@interstatehomes.com');
    const demoCookie = extractCookieValue(
      okRes.headers['set-cookie'],
      SESSION_COOKIE_NAME
    );
    expect(demoCookie.length).toBeGreaterThan(20);

    // Demo reauth works for active session
    const memSess = getDemoSessionByToken(demoCookie)!;
    const oldReauthAt = Date.now() - 20 * 60_000;
    memSess.lastReauthAt = oldReauthAt;
    const reauthRes = await app.inject({
      method: 'POST',
      url: '/api/auth/google/demo-login',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${demoCookie}` },
      payload: { email: 'amanda@interstatehomes.com', mode: 'reauth' },
    });
    expect(reauthRes.statusCode).toBe(200);
    expect(reauthRes.json().authorized).toBe(true);
    expect(memSess.lastReauthAt).toBeGreaterThan(oldReauthAt);

    // Demo reauth without active matching session must be rejected
    const unauthReauthRes = await app.inject({
      method: 'POST',
      url: '/api/auth/google/demo-login',
      payload: { email: 'amanda@interstatehomes.com', mode: 'reauth' },
    });
    expect(unauthReauthRes.statusCode).toBe(403);
    expect(unauthReauthRes.json().error).toBe('account_mismatch');

    // 2. Denied user in Demo mode -> 403 + logs access request
    const deniedRes = await app.inject({
      method: 'POST',
      url: '/api/auth/google/demo-login',
      payload: { email: 'outsider@example.com', fullName: 'Outside Guest' },
    });
    expect(deniedRes.statusCode).toBe(403);
    expect(deniedRes.json()).toEqual({
      authorized: false,
      error: 'not_authorized',
      email: 'outsider@example.com',
      reason: 'not_on_allowlist',
    });
    expect(demoGoogleAccessRequests.size).toBe(1);

    // 3. Returns 404 when Google OAuth IS configured even in Demo mode
    enableGoogleOAuthEnv();
    const configuredRes = await app.inject({
      method: 'POST',
      url: '/api/auth/google/demo-login',
      payload: { email: 'amanda@interstatehomes.com' },
    });
    expect(configuredRes.statusCode).toBe(404);

    // 4. Returns 404 when !isUsingDemoStore() (DEMO_MODE=false + DATABASE_URL set, even without Google OAuth env vars)
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    process.env.DEMO_MODE = 'false';
    process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:5432/test';
    const postgresRes = await app.inject({
      method: 'POST',
      url: '/api/auth/google/demo-login',
      payload: { email: 'amanda@interstatehomes.com' },
    });
    expect(postgresRes.statusCode).toBe(404);

    await app.close();
  });

  it('enforces RBAC and end-to-end workflows for Admin Bulk Google Allowlist & Google Access Requests Queue', async () => {
    const app = await buildApp();

    // 1. RBAC 403 checks on all 4 admin endpoints
    for (const nonAdmin of ['estimator_approver', 'project_manager', 'subcontractor']) {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/admin/users/google-allowlist',
            headers: { 'x-demo-role': nonAdmin },
            payload: { emails: ['super@interstatehomes.com'] },
          })
        ).statusCode
      ).toBe(403);

      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/admin/google-access-requests',
            headers: { 'x-demo-role': nonAdmin },
          })
        ).statusCode
      ).toBe(403);

      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/admin/google-access-requests/fake-id/approve',
            headers: { 'x-demo-role': nonAdmin },
          })
        ).statusCode
      ).toBe(403);

      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/admin/google-access-requests/fake-id/dismiss',
            headers: { 'x-demo-role': nonAdmin },
          })
        ).statusCode
      ).toBe(403);
    }

    // 2. Bulk allowlist without createMissing enables existing disabled user, counts already-enabled, skips missing & malformed
    const bulk1 = await app.inject({
      method: 'POST',
      url: '/api/admin/users/google-allowlist',
      headers: { 'x-demo-role': 'admin' },
      payload: {
        emails: [
          'super@interstatehomes.com',
          'amanda@interstatehomes.com',
          'future.pm@interstatehomes.com',
          'not-an-email',
        ],
        createMissing: false,
      },
    });
    expect(bulk1.statusCode).toBe(200);
    expect(bulk1.json()).toEqual({
      enabledCount: 1,
      createdCount: 0,
      alreadyEnabledCount: 1,
      skipped: ['not-an-email', 'future.pm@interstatehomes.com'],
    });

    // Derek (super@interstatehomes.com) can now sign in with Google
    const derekDemoLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/google/demo-login',
      payload: { email: 'super@interstatehomes.com' },
    });
    expect(derekDemoLogin.statusCode).toBe(200);
    expect(derekDemoLogin.json().authorized).toBe(true);

    // 3. Bulk allowlist with createMissing: true creates Google-only user
    const bulk2 = await app.inject({
      method: 'POST',
      url: '/api/admin/users/google-allowlist',
      headers: { 'x-demo-role': 'admin' },
      payload: {
        emails: ['future.pm@interstatehomes.com'],
        defaultRole: 'project_manager',
        createMissing: true,
      },
    });
    expect(bulk2.statusCode).toBe(200);
    expect(bulk2.json()).toEqual({
      enabledCount: 0,
      createdCount: 1,
      alreadyEnabledCount: 0,
      skipped: [],
    });

    const createdPmLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/google/demo-login',
      payload: { email: 'future.pm@interstatehomes.com' },
    });
    expect(createdPmLogin.statusCode).toBe(200);
    expect(createdPmLogin.json().user.role).toBe('project_manager');
    expect(createdPmLogin.json().user.hasLocalPassword).toBe(false);

    // 4. Access requests queue: denied attempt creates pending request -> dismiss -> reopen -> approve -> login succeeds
    const denied1 = await app.inject({
      method: 'POST',
      url: '/api/auth/google/demo-login',
      payload: { email: 'new.estimator@interstatehomes.com', fullName: 'New Estimator' },
    });
    expect(denied1.statusCode).toBe(403);

    const list1 = await app.inject({
      method: 'GET',
      url: '/api/admin/google-access-requests',
      headers: { 'x-demo-role': 'admin' },
    });
    expect(list1.statusCode).toBe(200);
    expect(list1.json().pendingCount).toBe(1);
    const reqId = list1.json().requests[0].id as string;

    // Dismiss
    const dismissRes = await app.inject({
      method: 'POST',
      url: `/api/admin/google-access-requests/${reqId}/dismiss`,
      headers: { 'x-demo-role': 'admin' },
    });
    expect(dismissRes.statusCode).toBe(200);
    expect(dismissRes.json().request.status).toBe('dismissed');

    const listAfterDismiss = await app.inject({
      method: 'GET',
      url: '/api/admin/google-access-requests',
      headers: { 'x-demo-role': 'admin' },
    });
    expect(listAfterDismiss.json().pendingCount).toBe(0);

    // Repeated attempt reopens dismissed request to pending and increments attemptCount
    const denied2 = await app.inject({
      method: 'POST',
      url: '/api/auth/google/demo-login',
      payload: { email: 'new.estimator@interstatehomes.com', fullName: 'New Estimator' },
    });
    expect(denied2.statusCode).toBe(403);

    const listReopened = await app.inject({
      method: 'GET',
      url: '/api/admin/google-access-requests',
      headers: { 'x-demo-role': 'admin' },
    });
    expect(listReopened.json().pendingCount).toBe(1);
    expect(listReopened.json().requests[0].attemptCount).toBe(2);

    // Approve request with estimator_approver role
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/admin/google-access-requests/${reqId}/approve`,
      headers: { 'x-demo-role': 'admin' },
      payload: { role: 'estimator_approver' },
    });
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.json().request.status).toBe('approved');
    expect(approveRes.json().user.role).toBe('estimator_approver');
    expect(approveRes.json().user.googleSsoEnabled).toBe(true);

    // Approved user can now sign in via live Google OAuth callback too
    enableGoogleOAuthEnv();
    const approvedStart = await startGoogleFlow(app, { mode: 'login' });
    setGoogleCodeExchangerForTests(async () => ({
      sub: 'demo-sub-new.estimator@interstatehomes.com',
      email: 'new.estimator@interstatehomes.com',
      emailVerified: true,
      fullName: 'New Estimator',
    }));
    const approvedCb = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=auth-code-approved&state=${encodeURIComponent(approvedStart.state)}`,
      headers: { cookie: `ih_google_oauth_state=${approvedStart.stateCookie}` },
    });
    expect(approvedCb.statusCode).toBe(302);
    expect(approvedCb.headers.location).toBe('http://localhost:3000/');
    const approvedCookie = extractCookieValue(
      approvedCb.headers['set-cookie'],
      SESSION_COOKIE_NAME
    );
    const approvedMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${approvedCookie}` },
    });
    expect(approvedMe.statusCode).toBe(200);
    expect(approvedMe.json().user.email).toBe('new.estimator@interstatehomes.com');
    expect(approvedMe.json().user.role).toBe('estimator_approver');

    await app.close();
  });

  it('supports explicit per-user login aliases across password login, lockout sharing, forgot-password, Google SSO sub pinning, and removal', async () => {
    const app = await buildApp();

    // 1. Non-admin cannot add aliases (403); admin can add alias (201)
    const nonAdminAlias = await app.inject({
      method: 'POST',
      url: '/api/admin/users/usr-chase/aliases',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: { email: 'chase.stratton@interstaterock.com' },
    });
    expect(nonAdminAlias.statusCode).toBe(403);

    const addAliasRes = await app.inject({
      method: 'POST',
      url: '/api/admin/users/usr-chase/aliases',
      headers: { 'x-demo-role': 'admin' },
      payload: { email: 'Chase.Stratton@InterstateRock.com' },
    });
    expect(addAliasRes.statusCode).toBe(201);
    const aliasId = addAliasRes.json().alias.id as string;
    expect(addAliasRes.json().alias.email).toBe('chase.stratton@interstaterock.com');

    // Duplicate email against existing primary OR existing alias returns 409 DuplicateEmail
    const dupPrimary = await app.inject({
      method: 'POST',
      url: '/api/admin/users/usr-chase/aliases',
      headers: { 'x-demo-role': 'admin' },
      payload: { email: 'amanda@interstatehomes.com' },
    });
    expect(dupPrimary.statusCode).toBe(409);
    expect(dupPrimary.json().error).toBe('DuplicateEmail');

    const dupAlias = await app.inject({
      method: 'POST',
      url: '/api/admin/users/usr-amanda/aliases',
      headers: { 'x-demo-role': 'admin' },
      payload: { email: 'chase.stratton@interstaterock.com' },
    });
    expect(dupAlias.statusCode).toBe(409);
    expect(dupAlias.json().error).toBe('DuplicateEmail');

    // 2. Password login via alias authenticates into canonical Chase account
    const aliasLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'chase.stratton@interstaterock.com', password: defaultPassword },
    });
    expect(aliasLogin.statusCode).toBe(200);
    expect(aliasLogin.json().user.email).toBe('chase@interstatehomes.com');
    expect(aliasLogin.json().user.role).toBe('admin');

    const aliasCookie = extractCookieValue(aliasLogin.headers['set-cookie'], SESSION_COOKIE_NAME);
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${aliasCookie}` },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().user.email).toBe('chase@interstatehomes.com');

    // 3. Forgot-password via alias issues reset token for canonical Chase user
    const forgotAliasRes = await app.inject({
      method: 'POST',
      url: '/api/auth/forgot-password',
      payload: { email: 'chase.stratton@interstaterock.com' },
    });
    expect(forgotAliasRes.statusCode).toBe(200);
    expect(demoPasswordResetTokens.size).toBe(1);

    // 4. Google SSO via alias works once enabled on canonical user and pins googleSub per alias
    enableGoogleOAuthEnv();
    const chaseAuth = await getOrInitDemoAuthState('usr-chase');
    chaseAuth!.googleSsoEnabled = true;
    chaseAuth!.googleSub = 'sub-primary-chase-google';

    const startAliasGoogle = await startGoogleFlow(app, { mode: 'login' });
    setGoogleCodeExchangerForTests(async () => ({
      sub: 'sub-interstaterock-chase-google',
      email: 'chase.stratton@interstaterock.com',
      emailVerified: true,
      fullName: 'Chase Stratton',
    }));
    const cbAlias = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=alias-code&state=${encodeURIComponent(startAliasGoogle.state)}`,
      headers: { cookie: `ih_google_oauth_state=${startAliasGoogle.stateCookie}` },
    });
    expect(cbAlias.statusCode).toBe(302);
    expect(cbAlias.headers.location).toBe('http://localhost:3000/');

    // Mismatched sub on alias fails with account_mismatch
    const startMismatchGoogle = await startGoogleFlow(app, { mode: 'login' });
    setGoogleCodeExchangerForTests(async () => ({
      sub: 'sub-wrong-interstaterock-actor',
      email: 'chase.stratton@interstaterock.com',
      emailVerified: true,
      fullName: 'Chase Stratton',
    }));
    const cbMismatch = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=alias-bad&state=${encodeURIComponent(startMismatchGoogle.state)}`,
      headers: { cookie: `ih_google_oauth_state=${startMismatchGoogle.stateCookie}` },
    });
    expect(cbMismatch.statusCode).toBe(302);
    expect(parseQueryParam(cbMismatch.headers.location as string, 'googleError')).toBe(
      'account_mismatch'
    );

    // 5. Failed login attempts lock across BOTH alias and primary
    for (let i = 0; i < 3; i++) {
      const badAlias = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'chase.stratton@interstaterock.com', password: 'WrongPassword123!' },
      });
      expect(badAlias.statusCode).toBe(401);
    }
    const badPrimary4 = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'chase@interstatehomes.com', password: 'WrongPassword123!' },
    });
    expect(badPrimary4.statusCode).toBe(401);
    const badPrimary5 = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'chase@interstatehomes.com', password: 'WrongPassword123!' },
    });
    expect(badPrimary5.statusCode).toBe(423);

    // 6. Failed reauth on an unpinned alias must NOT pin googleSub, and approving an alias Google request preserves existing role + pins alias sub
    const unlockChaseRes = await app.inject({
      method: 'PATCH',
      url: '/api/admin/users/usr-chase',
      headers: { 'x-demo-role': 'admin' },
      payload: { unlock: true, status: 'active' },
    });
    expect(unlockChaseRes.statusCode).toBe(200);

    const secondaryAliasRes = await app.inject({
      method: 'POST',
      url: '/api/admin/users/usr-chase/aliases',
      headers: { 'x-demo-role': 'admin' },
      payload: { email: 'chase@myinterstatehome.com' },
    });
    expect(secondaryAliasRes.statusCode).toBe(201);

    // Log in as Amanda (different user) and attempt Google reauth matching Chase's unpinned alias -> fails & must not pin
    const amandaLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'amanda@interstatehomes.com', password: defaultPassword },
    });
    expect(amandaLogin.statusCode).toBe(200);
    const amandaCookie = extractCookieValue(amandaLogin.headers['set-cookie'], SESSION_COOKIE_NAME);

    const reauthCrossUserStart = await startGoogleFlow(app, {
      mode: 'reauth',
      sessionCookie: amandaCookie,
    });
    setGoogleCodeExchangerForTests(async () => ({
      sub: 'sub-stolen-alias-attempt',
      email: 'chase@myinterstatehome.com',
      emailVerified: true,
      fullName: 'Chase Stratton',
    }));
    const reauthCrossRes = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=reauth-cross&state=${encodeURIComponent(reauthCrossUserStart.state)}`,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${amandaCookie}; ih_google_oauth_state=${reauthCrossUserStart.stateCookie}`,
      },
    });
    expect(reauthCrossRes.statusCode).toBe(302);
    expect(parseQueryParam(reauthCrossRes.headers.location as string, 'googleError')).toBe(
      'account_mismatch'
    );
    const unpinnedAlias = demoStore.userEmailAliases.find(
      (a) => a.email === 'chase@myinterstatehome.com'
    );
    expect(unpinnedAlias?.googleSub).toBeNull();

    // Disable Google SSO on Chase so alias sign-in creates a pending request, then approve without role overwrite
    chaseAuth!.googleSsoEnabled = false;
    const deniedStart = await startGoogleFlow(app, { mode: 'login' });
    setGoogleCodeExchangerForTests(async () => ({
      sub: 'sub-valid-myinterstate-chase',
      email: 'chase@myinterstatehome.com',
      emailVerified: true,
      fullName: 'Chase Stratton',
    }));
    await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=req-alias&state=${encodeURIComponent(deniedStart.state)}`,
      headers: { cookie: `ih_google_oauth_state=${deniedStart.stateCookie}` },
    });
    const reqListRes = await app.inject({
      method: 'GET',
      url: '/api/admin/google-access-requests',
      headers: { 'x-demo-role': 'admin' },
    });
    const pendingReqId = reqListRes.json().requests.find(
      (r: { email: string; status: string }) =>
        r.email === 'chase@myinterstatehome.com' && r.status === 'pending'
    )?.id as string;
    expect(pendingReqId).toBeTruthy();

    const approveAliasReq = await app.inject({
      method: 'POST',
      url: `/api/admin/google-access-requests/${pendingReqId}/approve`,
      headers: { 'x-demo-role': 'admin' },
      payload: {},
    });
    expect(approveAliasReq.statusCode).toBe(200);
    expect(approveAliasReq.json().user.role).toBe('admin');
    expect(chaseAuth!.googleSub).toBe('sub-primary-chase-google');
    expect(
      demoStore.userEmailAliases.find((a) => a.email === 'chase@myinterstatehome.com')?.googleSub
    ).toBe('sub-valid-myinterstate-chase');

    // 7. Removing alias invalidates pending reset tokens and revokes login via that alias
    const delAlias = await app.inject({
      method: 'DELETE',
      url: `/api/admin/users/usr-chase/aliases/${aliasId}`,
      headers: { 'x-demo-role': 'admin' },
    });
    expect(delAlias.statusCode).toBe(200);
    for (const tok of demoPasswordResetTokens.values()) {
      if (tok.userId === 'usr-chase') expect(tok.usedAt).not.toBeNull();
    }

    const postDeleteLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'chase.stratton@interstaterock.com', password: defaultPassword },
    });
    expect(postDeleteLogin.statusCode).toBe(401);

    await app.close();
  });
});
