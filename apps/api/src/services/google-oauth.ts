import crypto from 'node:crypto';

export const GOOGLE_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export type GoogleOAuthMode = 'login' | 'reauth';

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  configured: boolean;
}

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
}

export interface GoogleOAuthStatePayload {
  state: string;
  codeVerifier: string;
  mode: GoogleOAuthMode;
  actorUserId?: string;
  returnTo?: string;
  issuedAt: number;
}

export interface CreateSignedOAuthStateInput {
  codeVerifier: string;
  mode: GoogleOAuthMode;
  actorUserId?: string;
  returnTo?: string;
  state?: string;
  issuedAt?: number;
}

export interface BuildGoogleAuthUrlParams {
  state: string;
  codeChallenge: string;
  redirectUri?: string;
  loginHint?: string;
  prompt?: 'none' | 'consent' | 'select_account';
}

export interface GoogleIdentity {
  sub: string;
  email: string;
  emailVerified: boolean;
  fullName: string | null;
}

export interface ExchangeGoogleCodeParams {
  code: string;
  codeVerifier: string;
  redirectUri?: string;
}

export type GoogleCodeExchanger = (
  params: ExchangeGoogleCodeParams
) => Promise<GoogleIdentity>;

let testGoogleCodeExchanger: GoogleCodeExchanger | null = null;

function getOAuthStateKey(): Buffer {
  const configured =
    process.env.SESSION_SECRET?.trim() || process.env.APP_ENCRYPTION_KEY?.trim();
  if (!configured) {
    const allowFallback =
      process.env.DEMO_MODE === 'true' ||
      process.env.NODE_ENV === 'test' ||
      (!process.env.DATABASE_URL?.trim() && process.env.NODE_ENV !== 'production');
    if (!allowFallback) {
      throw new Error(
        'SESSION_SECRET or APP_ENCRYPTION_KEY must be configured when running in Postgres/production mode.'
      );
    }
  }
  const raw =
    configured ||
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  return crypto.createHash('sha256').update(`google-oauth-state:${raw}`).digest();
}

export function getGoogleOAuthConfig(overrideRedirectUri?: string): GoogleOAuthConfig {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim() ?? '';
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() ?? '';
  const defaultOrigin = (
    process.env.PUBLIC_APP_URL?.trim() ||
    process.env.CORS_ORIGIN?.split(',')[0]?.trim() ||
    'http://localhost:3000'
  ).replace(/\/+$/, '');
  const redirectUri =
    overrideRedirectUri?.trim() ||
    process.env.GOOGLE_REDIRECT_URI?.trim() ||
    `${defaultOrigin}/api/auth/google/callback`;

  return {
    clientId,
    clientSecret,
    redirectUri,
    configured: Boolean(clientId && clientSecret),
  };
}

export function isGoogleOAuthConfigured(): boolean {
  return getGoogleOAuthConfig().configured;
}

export function generatePkcePair(): PkcePair {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');

  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
  };
}

/**
 * Encrypts and authenticates OAuth state + PKCE codeVerifier using AES-256-GCM
 * so the verifier is never exposed in URL query strings or tamperable by clients.
 */
export function createSignedOAuthState(input: CreateSignedOAuthStateInput): string {
  const payload: GoogleOAuthStatePayload = {
    state: input.state ?? crypto.randomBytes(16).toString('base64url'),
    codeVerifier: input.codeVerifier,
    mode: input.mode,
    ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
    ...(input.returnTo ? { returnTo: input.returnTo } : {}),
    issuedAt: input.issuedAt ?? Date.now(),
  };

  const key = getOAuthStateKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(payload), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function verifySignedOAuthState(
  token: string,
  nowMs = Date.now()
): GoogleOAuthStatePayload | null {
  if (typeof token !== 'string' || token.length === 0) {
    return null;
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [ivB64, tagB64, dataB64] = parts;
  if (!ivB64 || !tagB64 || !dataB64) {
    return null;
  }

  try {
    const ivBuf = Buffer.from(ivB64, 'base64url');
    const tagBuf = Buffer.from(tagB64, 'base64url');
    if (ivBuf.length !== 12 || tagBuf.length !== 16) {
      return null;
    }
    const key = getOAuthStateKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, ivBuf);
    decipher.setAuthTag(tagBuf);
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64url')),
      decipher.final(),
    ]);
    const parsed = JSON.parse(decrypted.toString('utf8')) as Partial<GoogleOAuthStatePayload>;

    if (
      typeof parsed.state !== 'string' ||
      parsed.state.length === 0 ||
      typeof parsed.codeVerifier !== 'string' ||
      parsed.codeVerifier.length === 0 ||
      (parsed.mode !== 'login' && parsed.mode !== 'reauth') ||
      typeof parsed.issuedAt !== 'number' ||
      !Number.isFinite(parsed.issuedAt)
    ) {
      return null;
    }

    if (parsed.issuedAt > nowMs + 30_000) {
      return null;
    }
    if (nowMs - parsed.issuedAt > GOOGLE_OAUTH_STATE_TTL_MS) {
      return null;
    }

    return {
      state: parsed.state,
      codeVerifier: parsed.codeVerifier,
      mode: parsed.mode,
      ...(typeof parsed.actorUserId === 'string' && parsed.actorUserId.length > 0
        ? { actorUserId: parsed.actorUserId }
        : {}),
      ...(typeof parsed.returnTo === 'string' && parsed.returnTo.length > 0
        ? { returnTo: parsed.returnTo }
        : {}),
      issuedAt: parsed.issuedAt,
    };
  } catch {
    return null;
  }
}

export function buildGoogleAuthorizationUrl(params: BuildGoogleAuthUrlParams): string {
  const config = getGoogleOAuthConfig(params.redirectUri);
  if (!config.clientId) {
    throw new Error('GOOGLE_CLIENT_ID is not configured.');
  }

  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', params.state);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('access_type', 'online');
  url.searchParams.set('prompt', params.prompt ?? 'select_account');

  if (params.loginHint) {
    url.searchParams.set('login_hint', params.loginHint);
  }

  return url.toString();
}

export function setGoogleCodeExchangerForTests(fn: GoogleCodeExchanger | null): void {
  testGoogleCodeExchanger = fn;
}

export async function exchangeGoogleCodeForIdentity(
  params: ExchangeGoogleCodeParams
): Promise<GoogleIdentity> {
  if (testGoogleCodeExchanger) {
    return testGoogleCodeExchanger(params);
  }

  const config = getGoogleOAuthConfig(params.redirectUri);
  if (!config.configured) {
    throw new Error('Google OAuth is not configured.');
  }

  const tokenBody = new URLSearchParams({
    code: params.code,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: config.redirectUri,
    code_verifier: params.codeVerifier,
    grant_type: 'authorization_code',
  });

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: tokenBody.toString(),
  });

  const tokenJson = (await tokenRes.json().catch(() => ({}))) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };

  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new Error(
      tokenJson.error_description ||
        tokenJson.error ||
        `Google token exchange failed with status ${tokenRes.status}.`
    );
  }

  const userInfoRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${tokenJson.access_token}`,
    },
  });

  const userInfoJson = (await userInfoRes.json().catch(() => ({}))) as {
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
  };

  if (!userInfoRes.ok || !userInfoJson.sub || !userInfoJson.email) {
    throw new Error(
      `Google userinfo lookup failed with status ${userInfoRes.status}.`
    );
  }

  return {
    sub: userInfoJson.sub,
    email: userInfoJson.email.trim().toLowerCase(),
    emailVerified: Boolean(userInfoJson.email_verified),
    fullName:
      typeof userInfoJson.name === 'string' && userInfoJson.name.trim().length > 0
        ? userInfoJson.name.trim()
        : null,
  };
}
