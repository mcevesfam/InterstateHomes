import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { writeAuditLog } from '../security/audit.js';
import { demoStore, type DemoUser, type DemoUserEmailAlias } from '../data/demo-store.js';
import { getDb } from '../db/client.js';
import {
  googleAccessRequests,
  passwordResetTokens,
  sessions,
  userEmailAliases,
  users,
} from '../db/schema/index.js';
import {
  decryptSensitive,
  encryptSensitive,
  generateSessionToken,
  generateTotpSecret,
  hashPassword,
  hashToken,
  verifyPassword,
  verifyTotpToken,
} from '../security/crypto.js';
import {
  MAX_FAILED_LOGIN_ATTEMPTS,
  PENDING_MFA_PREFIX,
  SESSION_COOKIE_NAME,
  authenticateRequest,
  checkAuthAttemptLimit,
  clearAuthAttempts,
  clearSessionCookie,
  clearStagedPendingMfaSecret,
  createSessionForUser,
  deleteDemoSession,
  getDemoPasswordResetTokenByHash,
  getDemoSessionByToken,
  getMinPasswordLength,
  getOrInitDemoAuthState,
  getRuntimeMode,
  getSessionTimeoutMinutes,
  getStagedPendingMfaSecret,
  invalidateUserDemoPasswordResetTokens,
  isSecureRequest,
  isUsingDemoStore,
  recordFailedAuthAttempt,
  revokeUserDemoSessions,
  saveDemoPasswordResetToken,
  setSessionCookie,
  stagePendingMfaSecret,
  upsertDemoGoogleAccessRequest,
} from '../security/auth-plugin.js';
import { sendAndLogEmail, wrapBrandedEmailHtml } from '../services/email.js';
import {
  GOOGLE_OAUTH_STATE_TTL_MS,
  buildGoogleAuthorizationUrl,
  createSignedOAuthState,
  exchangeGoogleCodeForIdentity,
  generatePkcePair,
  isGoogleOAuthConfigured,
  verifySignedOAuthState,
  type GoogleIdentity,
  type GoogleOAuthMode,
} from '../services/google-oauth.js';

const GOOGLE_OAUTH_STATE_COOKIE = 'ih_google_oauth_state';
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

function getPublicAppUrl(): string {
  const raw =
    process.env.PUBLIC_APP_URL?.trim() ||
    process.env.CORS_ORIGIN?.split(',')[0]?.trim() ||
    'http://localhost:3000';
  return raw.replace(/\/+$/, '');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeReturnTo(raw?: string): string {
  if (!raw || typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (
    trimmed.startsWith('/') &&
    !trimmed.startsWith('//') &&
    !trimmed.includes('\\') &&
    !/[\u0000-\u001F\u007F]/.test(trimmed)
  ) {
    return trimmed;
  }
  return '/';
}

function setGoogleStateCookie(
  reply: FastifyReply,
  encryptedState: string,
  request: FastifyRequest
): void {
  reply.setCookie(GOOGLE_OAUTH_STATE_COOKIE, encryptedState, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureRequest(request),
    path: '/api/auth/google',
    maxAge: Math.floor(GOOGLE_OAUTH_STATE_TTL_MS / 1000),
  });
}

function clearGoogleStateCookie(reply: FastifyReply, request: FastifyRequest): void {
  reply.clearCookie(GOOGLE_OAUTH_STATE_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureRequest(request),
    path: '/api/auth/google',
  });
}

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const mfaVerifySchema = z
  .object({
    code: z.string().min(6).max(12).optional(),
    token: z.string().min(6).max(12).optional(),
  })
  .refine((v) => Boolean(v.code || v.token), {
    message: 'A 6-digit TOTP code is required.',
  });

const reauthSchema = z.object({
  password: z.string().min(1),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(1).max(200),
});

const forgotPasswordSchema = z.object({
  email: z.string().email().max(200),
});

const resetPasswordSchema = z.object({
  token: z.string().min(1).max(500),
  newPassword: z.string().min(1).max(200),
});

const demoGoogleLoginSchema = z.object({
  email: z.string().email().max(200),
  fullName: z.string().max(120).optional(),
  mode: z.enum(['login', 'reauth']).optional(),
  sub: z.string().max(255).optional(),
});

type GoogleAuthOutcome =
  | {
      ok: false;
      error: 'not_authorized';
      email: string;
      reason: 'not_on_allowlist' | 'inactive' | 'sso_disabled';
    }
  | {
      ok: false;
      error: 'account_mismatch';
      email: string;
    }
  | {
      ok: true;
      mode: 'reauth';
      reauthenticatedAt: string;
    }
  | {
      ok: true;
      mode: 'login';
      mfaRequired: boolean;
      mustChangePassword: boolean;
      user: {
        id: string;
        userId: string;
        email: string;
        fullName: string;
        role: string;
        subCompanyId: string | null;
        mfaEnabled: boolean;
        mustChangePassword: boolean;
        googleSsoEnabled: boolean;
        hasLocalPassword: boolean;
      };
    };

async function isDemoGoogleSubInUse(
  sub: string,
  ignoreUserId?: string,
  ignoreAliasId?: string
): Promise<boolean> {
  for (const u of demoStore.users) {
    if (u.id === ignoreUserId) continue;
    const state = await getOrInitDemoAuthState(u.id);
    if (state?.googleSub === sub) return true;
  }
  return demoStore.userEmailAliases.some(
    (a) => a.id !== ignoreAliasId && a.googleSub === sub
  );
}

function isPgUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';
}

async function resolveDemoUserByEmailOrAlias(emailNormalized: string): Promise<{
  user: DemoUser | null;
  matchedAlias: DemoUserEmailAlias | null;
}> {
  const primary = demoStore.users.find((u) => u.email.toLowerCase() === emailNormalized);
  if (primary) return { user: primary, matchedAlias: null };

  const alias = demoStore.userEmailAliases.find((a) => a.email.toLowerCase() === emailNormalized);
  if (!alias) return { user: null, matchedAlias: null };

  const user = demoStore.users.find((u) => u.id === alias.userId) ?? null;
  return { user, matchedAlias: user ? alias : null };
}

async function resolvePgUserByEmailOrAlias(
  db: ReturnType<typeof getDb>,
  emailNormalized: string
): Promise<{
  user: typeof users.$inferSelect | null;
  matchedAlias: typeof userEmailAliases.$inferSelect | null;
}> {
  const [primary] = await db
    .select()
    .from(users)
    .where(sql`lower(${users.email}) = ${emailNormalized}`)
    .limit(1);
  if (primary) return { user: primary, matchedAlias: null };

  const [aliasRow] = await db
    .select()
    .from(userEmailAliases)
    .where(sql`lower(${userEmailAliases.email}) = ${emailNormalized}`)
    .limit(1);
  if (!aliasRow) return { user: null, matchedAlias: null };

  const [userRow] = await db
    .select()
    .from(users)
    .where(eq(users.id, aliasRow.userId))
    .limit(1);
  return { user: userRow ?? null, matchedAlias: userRow ? aliasRow : null };
}

async function recordDeniedGoogleAccessRequest(params: {
  email: string;
  googleSub: string;
  fullName: string | null;
}): Promise<void> {
  if (isUsingDemoStore()) {
    const reqRecord = upsertDemoGoogleAccessRequest(params);
    if ((reqRecord.status as string) !== 'pending') {
      reqRecord.status = 'pending';
      reqRecord.reviewedByUserId = null;
      reqRecord.reviewedAt = null;
    }
    return;
  }

  const db = getDb();
  const now = new Date();
  const [existing] = await db
    .select()
    .from(googleAccessRequests)
    .where(sql`lower(${googleAccessRequests.email}) = ${params.email}`)
    .limit(1);

  if (existing) {
    const reopen = existing.status !== 'pending';
    await db
      .update(googleAccessRequests)
      .set({
        attemptCount: sql`${googleAccessRequests.attemptCount} + 1`,
        lastAttemptAt: now,
        googleSub: params.googleSub || existing.googleSub,
        fullName: params.fullName || existing.fullName,
        ...(reopen ? { status: 'pending', reviewedByUserId: null, reviewedAt: null } : {}),
      })
      .where(eq(googleAccessRequests.id, existing.id));
    return;
  }

  await db.insert(googleAccessRequests).values({
    email: params.email,
    googleSub: params.googleSub,
    fullName: params.fullName,
    status: 'pending',
    attemptCount: 1,
    lastAttemptAt: now,
  });
}

async function processGoogleIdentityAuth(params: {
  identity: GoogleIdentity;
  mode: GoogleOAuthMode;
  actorUserId?: string;
  request: FastifyRequest;
  reply: FastifyReply;
}): Promise<GoogleAuthOutcome> {
  const { identity, mode, actorUserId, request, reply } = params;
  const email = identity.email.trim().toLowerCase();
  const userAgent =
    typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : null;
  const now = Date.now();

  if (isUsingDemoStore()) {
    const { user, matchedAlias } = await resolveDemoUserByEmailOrAlias(email);
    const authState = user ? await getOrInitDemoAuthState(user.id) : null;
    const status = authState?.status ?? user?.status;
    const googleSsoEnabled = Boolean(authState?.googleSsoEnabled);

    if (!user || !authState || !googleSsoEnabled || status !== 'active') {
      const reason = !user ? 'not_on_allowlist' : status !== 'active' ? 'inactive' : 'sso_disabled';
      await recordDeniedGoogleAccessRequest({
        email,
        googleSub: identity.sub,
        fullName: identity.fullName,
      });
      await writeAuditLog({
        actorUserId: user?.id ?? null,
        actorEmail: email,
        action: 'auth.google_login_denied',
        entityType: 'user',
        entityId: user?.id ?? email,
        ipAddress: request.ip,
        afterValues: {
          reason,
          mode,
          ...(matchedAlias ? { loginViaAlias: matchedAlias.email } : {}),
        },
      });
      return { ok: false, error: 'not_authorized', email, reason };
    }

    if (matchedAlias) {
      if (
        (matchedAlias.googleSub && matchedAlias.googleSub !== identity.sub) ||
        (!matchedAlias.googleSub && (await isDemoGoogleSubInUse(identity.sub, undefined, matchedAlias.id)))
      ) {
        await writeAuditLog({
          actorUserId: user.id,
          actorEmail: user.email,
          action: 'auth.google_sub_mismatch',
          entityType: 'user',
          entityId: user.id,
          ipAddress: request.ip,
          afterValues: { mode, loginViaAlias: matchedAlias.email },
        });
        return { ok: false, error: 'account_mismatch', email };
      }
    } else {
      if (
        (authState.googleSub && authState.googleSub !== identity.sub) ||
        (!authState.googleSub && (await isDemoGoogleSubInUse(identity.sub, user.id)))
      ) {
        await writeAuditLog({
          actorUserId: user.id,
          actorEmail: user.email,
          action: 'auth.google_sub_mismatch',
          entityType: 'user',
          entityId: user.id,
          ipAddress: request.ip,
          afterValues: { mode },
        });
        return { ok: false, error: 'account_mismatch', email };
      }
    }

    if (mode === 'reauth') {
      const hasMatchingActiveSession =
        Boolean(request.actor?.authenticated) &&
        request.actor.userId === user.id &&
        Boolean(request.sessionId);

      if (!actorUserId || actorUserId !== user.id || !hasMatchingActiveSession) {
        await writeAuditLog({
          actorUserId: actorUserId ?? null,
          actorEmail: user.email,
          action: 'auth.google_sub_mismatch',
          entityType: 'user',
          entityId: user.id,
          ipAddress: request.ip,
          afterValues: { mode: 'reauth', expectedUserId: actorUserId ?? null },
        });
        return { ok: false, error: 'account_mismatch', email };
      }

      const rawToken = request.cookies?.[SESSION_COOKIE_NAME];
      const memSession = rawToken ? getDemoSessionByToken(rawToken) : null;
      if (!memSession || memSession.userId !== user.id || memSession.revokedAt !== null) {
        return { ok: false, error: 'account_mismatch', email };
      }

      if (matchedAlias && !matchedAlias.googleSub) {
        matchedAlias.googleSub = identity.sub;
      } else if (!matchedAlias && !authState.googleSub) {
        authState.googleSub = identity.sub;
      }

      memSession.lastReauthAt = now;
      memSession.lastActivityAt = now;
      request.actor.lastReauthAt = now;

      await writeAuditLog({
        actorUserId: user.id,
        actorEmail: user.email,
        action: 'AUTH_REAUTH_VERIFIED',
        entityType: 'session',
        entityId: request.sessionId ?? user.id,
        ipAddress: request.ip,
        afterValues: { provider: 'google' },
      });

      return {
        ok: true,
        mode: 'reauth',
        reauthenticatedAt: new Date(now).toISOString(),
      };
    }

    if (matchedAlias && !matchedAlias.googleSub) {
      matchedAlias.googleSub = identity.sub;
    } else if (!matchedAlias && !authState.googleSub) {
      authState.googleSub = identity.sub;
    }

    authState.failedLoginAttempts = 0;
    user.lastLoginAt = new Date(now).toISOString();
    const mfaRequired = Boolean(authState.mfaEnabled && authState.mfaSecretEncrypted);
    const mustChangePassword = Boolean(authState.mustChangePassword);
    const hasLocalPassword = Boolean(authState.passwordHash);

    const { rawToken } = await createSessionForUser({
      userId: user.id,
      mfaPending: mfaRequired,
      ipAddress: request.ip,
      userAgent,
    });
    setSessionCookie(reply, rawToken, request);

    await writeAuditLog({
      actorUserId: user.id,
      actorEmail: user.email,
      action: 'auth.google_login_success',
      entityType: 'user',
      entityId: user.id,
      ipAddress: request.ip,
      afterValues: {
        mfaRequired,
        ...(matchedAlias ? { loginViaAlias: matchedAlias.email } : {}),
      },
    });

    return {
      ok: true,
      mode: 'login',
      mfaRequired,
      mustChangePassword,
      user: {
        id: user.id,
        userId: user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
        subCompanyId: user.subCompanyId,
        mfaEnabled: mfaRequired,
        mustChangePassword,
        googleSsoEnabled: true,
        hasLocalPassword,
      },
    };
  }

  // Postgres mode
  const db = getDb();
  const { user, matchedAlias } = await resolvePgUserByEmailOrAlias(db, email);

  if (!user || !user.googleSsoEnabled || user.status !== 'active') {
    const reason = !user ? 'not_on_allowlist' : user.status !== 'active' ? 'inactive' : 'sso_disabled';
    await recordDeniedGoogleAccessRequest({
      email,
      googleSub: identity.sub,
      fullName: identity.fullName,
    });
    await writeAuditLog({
      actorUserId: user?.id ?? null,
      actorEmail: email,
      action: 'auth.google_login_denied',
      entityType: 'user',
      entityId: user?.id ?? email,
      ipAddress: request.ip,
      afterValues: {
        reason,
        mode,
        ...(matchedAlias ? { loginViaAlias: matchedAlias.email } : {}),
      },
    });
    return { ok: false, error: 'not_authorized', email, reason };
  }

  if (matchedAlias) {
    if (matchedAlias.googleSub && matchedAlias.googleSub !== identity.sub) {
      await writeAuditLog({
        actorUserId: user.id,
        actorEmail: user.email,
        action: 'auth.google_sub_mismatch',
        entityType: 'user',
        entityId: user.id,
        ipAddress: request.ip,
        afterValues: { mode, loginViaAlias: matchedAlias.email },
      });
      return { ok: false, error: 'account_mismatch', email };
    }
  } else if (user.googleSub && user.googleSub !== identity.sub) {
    await writeAuditLog({
      actorUserId: user.id,
      actorEmail: user.email,
      action: 'auth.google_sub_mismatch',
      entityType: 'user',
      entityId: user.id,
      ipAddress: request.ip,
      afterValues: { mode },
    });
    return { ok: false, error: 'account_mismatch', email };
  }

  if (mode === 'reauth') {
    const hasMatchingActiveSession =
      Boolean(request.actor?.authenticated) &&
      request.actor.userId === user.id &&
      Boolean(request.sessionId);

    if (!actorUserId || actorUserId !== user.id || !hasMatchingActiveSession || !request.sessionId) {
      await writeAuditLog({
        actorUserId: actorUserId ?? null,
        actorEmail: user.email,
        action: 'auth.google_sub_mismatch',
        entityType: 'user',
        entityId: user.id,
        ipAddress: request.ip,
        afterValues: { mode: 'reauth', expectedUserId: actorUserId ?? null },
      });
      return { ok: false, error: 'account_mismatch', email };
    }

    const updatedSessions = await db
      .update(sessions)
      .set({ lastReauthAt: new Date(now), lastActivityAt: new Date(now) })
      .where(
        and(
          eq(sessions.id, request.sessionId),
          eq(sessions.userId, user.id),
          isNull(sessions.revokedAt)
        )
      )
      .returning({ id: sessions.id });

    if (updatedSessions.length === 0) {
      return { ok: false, error: 'account_mismatch', email };
    }

    if (matchedAlias && !matchedAlias.googleSub) {
      try {
        await db
          .update(userEmailAliases)
          .set({ googleSub: identity.sub })
          .where(and(eq(userEmailAliases.id, matchedAlias.id), isNull(userEmailAliases.googleSub)));
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          await writeAuditLog({
            actorUserId: user.id,
            actorEmail: user.email,
            action: 'auth.google_sub_mismatch',
            entityType: 'user',
            entityId: user.id,
            ipAddress: request.ip,
            afterValues: { mode, loginViaAlias: matchedAlias.email },
          });
          return { ok: false, error: 'account_mismatch', email };
        }
        throw err;
      }
    } else if (!matchedAlias && !user.googleSub) {
      try {
        await db
          .update(users)
          .set({ googleSub: identity.sub, updatedAt: new Date(now) })
          .where(and(eq(users.id, user.id), isNull(users.googleSub)));
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          await writeAuditLog({
            actorUserId: user.id,
            actorEmail: user.email,
            action: 'auth.google_sub_mismatch',
            entityType: 'user',
            entityId: user.id,
            ipAddress: request.ip,
            afterValues: { mode },
          });
          return { ok: false, error: 'account_mismatch', email };
        }
        throw err;
      }
    }

    request.actor.lastReauthAt = now;

    await writeAuditLog({
      actorUserId: user.id,
      actorEmail: user.email,
      action: 'AUTH_REAUTH_VERIFIED',
      entityType: 'session',
      entityId: request.sessionId ?? user.id,
      ipAddress: request.ip,
      afterValues: { provider: 'google' },
    });

    return {
      ok: true,
      mode: 'reauth',
      reauthenticatedAt: new Date(now).toISOString(),
    };
  }

  if (matchedAlias && !matchedAlias.googleSub) {
    try {
      await db
        .update(userEmailAliases)
        .set({ googleSub: identity.sub })
        .where(and(eq(userEmailAliases.id, matchedAlias.id), isNull(userEmailAliases.googleSub)));
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        await writeAuditLog({
          actorUserId: user.id,
          actorEmail: user.email,
          action: 'auth.google_sub_mismatch',
          entityType: 'user',
          entityId: user.id,
          ipAddress: request.ip,
          afterValues: { mode, loginViaAlias: matchedAlias.email },
        });
        return { ok: false, error: 'account_mismatch', email };
      }
      throw err;
    }
  } else if (!matchedAlias && !user.googleSub) {
    try {
      await db
        .update(users)
        .set({ googleSub: identity.sub, updatedAt: new Date(now) })
        .where(and(eq(users.id, user.id), isNull(users.googleSub)));
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        await writeAuditLog({
          actorUserId: user.id,
          actorEmail: user.email,
          action: 'auth.google_sub_mismatch',
          entityType: 'user',
          entityId: user.id,
          ipAddress: request.ip,
          afterValues: { mode },
        });
        return { ok: false, error: 'account_mismatch', email };
      }
      throw err;
    }
  }

  await db
    .update(users)
    .set({
      failedLoginAttempts: 0,
      lastLoginAt: new Date(now),
      updatedAt: new Date(now),
    })
    .where(eq(users.id, user.id));

  const mfaRequired = Boolean(user.mfaEnabled && user.mfaSecretEncrypted);
  const mustChangePassword = Boolean(user.mustChangePassword);
  const hasLocalPassword = Boolean(user.passwordHash);

  const { rawToken } = await createSessionForUser({
    userId: user.id,
    mfaPending: mfaRequired,
    ipAddress: request.ip,
    userAgent,
  });
  setSessionCookie(reply, rawToken, request);

  await writeAuditLog({
    actorUserId: user.id,
    actorEmail: user.email,
    action: 'auth.google_login_success',
    entityType: 'user',
    entityId: user.id,
    ipAddress: request.ip,
    afterValues: {
      mfaRequired,
      ...(matchedAlias ? { loginViaAlias: matchedAlias.email } : {}),
    },
  });

  return {
    ok: true,
    mode: 'login',
    mfaRequired,
    mustChangePassword,
    user: {
      id: user.id,
      userId: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      subCompanyId: user.subCompanyId ?? null,
      mfaEnabled: mfaRequired,
      mustChangePassword,
      googleSsoEnabled: true,
      hasLocalPassword,
    },
  };
}

export async function registerAuthRoutes(app: FastifyInstance) {
  // Register async session & MFA verification hook on the root Fastify instance
  app.addHook('preHandler', authenticateRequest);

  app.get('/api/auth/providers', { schema: { tags: ['Auth'] } }, async () => {
    const demoMode = isUsingDemoStore();
    const googleEnabled = isGoogleOAuthConfigured() || demoMode;

    if (!demoMode) {
      return {
        googleEnabled,
        demoMode: false,
      };
    }

    const demoGoogleAccounts = await Promise.all(
      demoStore.users.map(async (u) => {
        const authState = await getOrInitDemoAuthState(u.id);
        return {
          id: u.id,
          email: u.email,
          fullName: u.fullName,
          role: u.role,
          googleSsoEnabled: Boolean(authState?.googleSsoEnabled),
        };
      })
    );

    return {
      googleEnabled,
      demoMode: true,
      demoGoogleAccounts,
    };
  });

  app.get('/api/auth/me', { schema: { tags: ['Auth'] } }, async (request) => {
    const mode = getRuntimeMode();
    const sessionTimeoutMinutes = await getSessionTimeoutMinutes();
    return {
      authenticated: request.actor.authenticated ?? true,
      mode,
      user: {
        ...request.actor,
        id: request.actor.userId,
        mustChangePassword: Boolean(request.actor.mustChangePassword),
        googleSsoEnabled: Boolean(request.actor.googleSsoEnabled),
        hasLocalPassword: Boolean(request.actor.hasLocalPassword),
      },
      sessionTimeoutMinutes,
    };
  });

  app.post('/api/auth/forgot-password', { schema: { tags: ['Auth'] } }, async (request, reply) => {
    const parsed = forgotPasswordSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
    }

    const emailNormalized = parsed.data.email.trim().toLowerCase();
    const genericResponse = {
      sent: true,
      message: 'If an active account matches that email, password reset instructions have been sent.',
    };

    const emailLimit = checkAuthAttemptLimit('forgot', emailNormalized, 5);
    const ipLimit = checkAuthAttemptLimit('forgot', `ip:${request.ip}`, 20);
    if (!emailLimit.allowed || !ipLimit.allowed) {
      return reply.status(200).send(genericResponse);
    }
    recordFailedAuthAttempt('forgot', emailNormalized);
    recordFailedAuthAttempt('forgot', `ip:${request.ip}`);

    const rawToken = generateSessionToken();
    const tokenHash = hashToken(rawToken);
    const expiresAtMs = Date.now() + PASSWORD_RESET_TTL_MS;
    const resetUrl = `${getPublicAppUrl()}/reset-password?token=${encodeURIComponent(rawToken)}`;

    if (isUsingDemoStore()) {
      const { user, matchedAlias } = await resolveDemoUserByEmailOrAlias(emailNormalized);
      const authState = user ? await getOrInitDemoAuthState(user.id) : null;
      if (!user || !authState || authState.status !== 'active') {
        return reply.status(200).send(genericResponse);
      }

      const canonicalEmail = user.email.toLowerCase();
      if (canonicalEmail !== emailNormalized) {
        const canonicalLimit = checkAuthAttemptLimit('forgot', canonicalEmail, 5);
        recordFailedAuthAttempt('forgot', canonicalEmail);
        if (!canonicalLimit.allowed) {
          return reply.status(200).send(genericResponse);
        }
      }

      saveDemoPasswordResetToken({
        id: `prt-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
        userId: user.id,
        tokenHash,
        expiresAt: expiresAtMs,
        usedAt: null,
        createdAt: Date.now(),
      });

      const html = wrapBrandedEmailHtml({
        title: 'Reset Your Password',
        eyebrow: 'Account Security',
        bodyHtml: `
          <p style="margin:0 0 14px 0;">Hello ${escapeHtml(user.fullName)},</p>
          <p style="margin:0 0 18px 0;">We received a request to reset the password for your Interstate Homes account. Use the button below to choose a new password. This link expires in 30 minutes.</p>
          <p style="margin:0 0 20px 0;">
            <a href="${resetUrl}" style="display:inline-block;background-color:#0E1320;color:#FFFFFF;text-decoration:none;font-family:Montserrat,Arial,sans-serif;font-weight:700;font-size:14px;padding:12px 20px;">Reset Password</a>
          </p>
          <p style="margin:0;font-size:13px;color:#5F5F5A;">If you did not request a password reset, you can safely ignore this email.</p>
        `,
        footerNote: 'For your security, all active sessions will be signed out once your password is reset.',
      });

      await sendAndLogEmail({
        to: matchedAlias ? matchedAlias.email : user.email,
        subject: 'Interstate Homes — Password Reset Instructions',
        templateName: 'password_reset',
        html,
        triggeredByUserId: user.id,
        relatedEntityType: 'user',
        relatedEntityId: user.id,
      });

      await writeAuditLog({
        actorUserId: user.id,
        actorEmail: user.email,
        action: 'auth.password_reset_requested',
        entityType: 'user',
        entityId: user.id,
        ipAddress: request.ip,
        afterValues: matchedAlias ? { requestedViaAlias: matchedAlias.email } : undefined,
      });

      return reply.status(200).send(genericResponse);
    }

    const db = getDb();
    const { user, matchedAlias } = await resolvePgUserByEmailOrAlias(db, emailNormalized);

    if (!user || user.status !== 'active') {
      return reply.status(200).send(genericResponse);
    }

    const canonicalEmail = user.email.toLowerCase();
    if (canonicalEmail !== emailNormalized) {
      const canonicalLimit = checkAuthAttemptLimit('forgot', canonicalEmail, 5);
      recordFailedAuthAttempt('forgot', canonicalEmail);
      if (!canonicalLimit.allowed) {
        return reply.status(200).send(genericResponse);
      }
    }

    await db.insert(passwordResetTokens).values({
      userId: user.id,
      tokenHash,
      expiresAt: new Date(expiresAtMs),
    });

    const html = wrapBrandedEmailHtml({
      title: 'Reset Your Password',
      eyebrow: 'Account Security',
      bodyHtml: `
        <p style="margin:0 0 14px 0;">Hello ${escapeHtml(user.fullName)},</p>
        <p style="margin:0 0 18px 0;">We received a request to reset the password for your Interstate Homes account. Use the button below to choose a new password. This link expires in 30 minutes.</p>
        <p style="margin:0 0 20px 0;">
          <a href="${resetUrl}" style="display:inline-block;background-color:#0E1320;color:#FFFFFF;text-decoration:none;font-family:Montserrat,Arial,sans-serif;font-weight:700;font-size:14px;padding:12px 20px;">Reset Password</a>
        </p>
        <p style="margin:0;font-size:13px;color:#5F5F5A;">If you did not request a password reset, you can safely ignore this email.</p>
      `,
      footerNote: 'For your security, all active sessions will be signed out once your password is reset.',
    });

    await sendAndLogEmail({
      to: matchedAlias ? matchedAlias.email : user.email,
      subject: 'Interstate Homes — Password Reset Instructions',
      templateName: 'password_reset',
      html,
      triggeredByUserId: user.id,
      relatedEntityType: 'user',
      relatedEntityId: user.id,
    });

    await writeAuditLog({
      actorUserId: user.id,
      actorEmail: user.email,
      action: 'auth.password_reset_requested',
      entityType: 'user',
      entityId: user.id,
      ipAddress: request.ip,
      afterValues: matchedAlias ? { requestedViaAlias: matchedAlias.email } : undefined,
    });

    return reply.status(200).send(genericResponse);
  });

  app.post('/api/auth/reset-password', { schema: { tags: ['Auth'] } }, async (request, reply) => {
    const resetLimitKey = `ip:${request.ip}`;
    const resetLimit = checkAuthAttemptLimit('reset', resetLimitKey, 15);
    if (!resetLimit.allowed) {
      return reply.status(429).send({
        error: 'RateLimitExceeded',
        message: 'Too many password reset attempts. Try again later.',
      });
    }

    const parsed = resetPasswordSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
    }

    const minLength = await getMinPasswordLength();
    if (parsed.data.newPassword.length < minLength) {
      return reply.status(400).send({
        error: 'WeakPassword',
        message: `New password must be at least ${minLength} characters long.`,
      });
    }

    const tokenHash = hashToken(parsed.data.token.trim());
    const now = Date.now();

    if (isUsingDemoStore()) {
      const tokenRecord = getDemoPasswordResetTokenByHash(tokenHash);
      if (!tokenRecord || tokenRecord.usedAt !== null || tokenRecord.expiresAt <= now) {
        recordFailedAuthAttempt('reset', resetLimitKey);
        return reply.status(400).send({
          error: 'InvalidOrExpiredToken',
          message: 'Password reset link is invalid or has expired.',
        });
      }

      const user = demoStore.users.find((u) => u.id === tokenRecord.userId);
      const authState = user ? await getOrInitDemoAuthState(user.id) : null;
      if (!user || !authState || authState.status !== 'active') {
        recordFailedAuthAttempt('reset', resetLimitKey);
        return reply.status(400).send({
          error: 'InvalidOrExpiredToken',
          message: 'Password reset link is invalid or has expired.',
        });
      }

      clearAuthAttempts('reset', resetLimitKey);
      authState.passwordHash = await hashPassword(parsed.data.newPassword);
      authState.mustChangePassword = false;
      authState.failedLoginAttempts = 0;
      tokenRecord.usedAt = now;
      invalidateUserDemoPasswordResetTokens(user.id);
      revokeUserDemoSessions(user.id);

      await writeAuditLog({
        actorUserId: user.id,
        actorEmail: user.email,
        action: 'auth.password_reset_completed',
        entityType: 'user',
        entityId: user.id,
        ipAddress: request.ip,
      });

      return { reset: true };
    }

    const db = getDb();
    const [tokenRow] = await db
      .select()
      .from(passwordResetTokens)
      .where(eq(passwordResetTokens.tokenHash, tokenHash))
      .limit(1);

    if (!tokenRow || tokenRow.usedAt !== null || tokenRow.expiresAt.getTime() <= now) {
      recordFailedAuthAttempt('reset', resetLimitKey);
      return reply.status(400).send({
        error: 'InvalidOrExpiredToken',
        message: 'Password reset link is invalid or has expired.',
      });
    }

    const [user] = await db
      .select({ id: users.id, email: users.email, status: users.status })
      .from(users)
      .where(eq(users.id, tokenRow.userId))
      .limit(1);

    if (!user || user.status !== 'active') {
      recordFailedAuthAttempt('reset', resetLimitKey);
      return reply.status(400).send({
        error: 'InvalidOrExpiredToken',
        message: 'Password reset link is invalid or has expired.',
      });
    }

    const newHash = await hashPassword(parsed.data.newPassword);
    const nowDate = new Date(now);

    const claimed = await db.transaction(async (tx) => {
      const [claimRow] = await tx
        .update(passwordResetTokens)
        .set({ usedAt: nowDate })
        .where(
          and(
            eq(passwordResetTokens.id, tokenRow.id),
            isNull(passwordResetTokens.usedAt),
            sql`${passwordResetTokens.expiresAt} > ${nowDate}`
          )
        )
        .returning({ id: passwordResetTokens.id });

      if (!claimRow) {
        return false;
      }

      await tx
        .update(users)
        .set({
          passwordHash: newHash,
          mustChangePassword: false,
          failedLoginAttempts: 0,
          updatedAt: nowDate,
        })
        .where(eq(users.id, user.id));

      await tx
        .update(passwordResetTokens)
        .set({ usedAt: nowDate })
        .where(and(eq(passwordResetTokens.userId, user.id), isNull(passwordResetTokens.usedAt)));

      await tx
        .update(sessions)
        .set({ revokedAt: nowDate })
        .where(and(eq(sessions.userId, user.id), isNull(sessions.revokedAt)));

      return true;
    });

    if (!claimed) {
      recordFailedAuthAttempt('reset', resetLimitKey);
      return reply.status(400).send({
        error: 'InvalidOrExpiredToken',
        message: 'Password reset link is invalid or has expired.',
      });
    }

    clearAuthAttempts('reset', resetLimitKey);

    await writeAuditLog({
      actorUserId: user.id,
      actorEmail: user.email,
      action: 'auth.password_reset_completed',
      entityType: 'user',
      entityId: user.id,
      ipAddress: request.ip,
    });

    return { reset: true };
  });

  app.post('/api/auth/login', { schema: { tags: ['Auth'] } }, async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'InvalidCredentialsPayload' });
    }

    const emailNormalized = parsed.data.email.trim().toLowerCase();
    const userAgent =
      typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : null;

    if (isUsingDemoStore()) {
      const { user, matchedAlias } = await resolveDemoUserByEmailOrAlias(emailNormalized);
      if (!user) {
        await writeAuditLog({
          actorUserId: null,
          actorEmail: emailNormalized,
          action: 'AUTH_LOGIN_FAILED',
          entityType: 'user',
          entityId: emailNormalized,
          ipAddress: request.ip,
          afterValues: { reason: 'user_not_found' },
        });
        return reply.status(401).send({ error: 'InvalidCredentials', message: 'Invalid email or password.' });
      }

      const authState = (await getOrInitDemoAuthState(user.id))!;
      if (authState.status === 'locked') {
        await writeAuditLog({
          actorUserId: user.id,
          actorEmail: user.email,
          action: 'AUTH_LOGIN_FAILED',
          entityType: 'user',
          entityId: user.id,
          ipAddress: request.ip,
          afterValues: {
            reason: 'account_locked',
            ...(matchedAlias ? { loginViaAlias: matchedAlias.email } : {}),
          },
        });
        return reply.status(423).send({
          error: 'AccountLocked',
          message: 'Account is locked after too many failed login attempts. Contact an administrator.',
        });
      }
      if (authState.status === 'disabled') {
        await writeAuditLog({
          actorUserId: user.id,
          actorEmail: user.email,
          action: 'AUTH_LOGIN_FAILED',
          entityType: 'user',
          entityId: user.id,
          ipAddress: request.ip,
          afterValues: {
            reason: 'account_disabled',
            ...(matchedAlias ? { loginViaAlias: matchedAlias.email } : {}),
          },
        });
        return reply.status(403).send({ error: 'AccountDisabled', message: 'User account is disabled.' });
      }

      if (!authState.passwordHash) {
        await writeAuditLog({
          actorUserId: user.id,
          actorEmail: emailNormalized,
          action: 'AUTH_LOGIN_FAILED',
          entityType: 'user',
          entityId: user.id,
          ipAddress: request.ip,
          afterValues: { reason: 'user_not_found_or_no_password' },
        });
        return reply.status(401).send({ error: 'InvalidCredentials', message: 'Invalid email or password.' });
      }

      const valid = await verifyPassword(parsed.data.password, authState.passwordHash);
      if (!valid) {
        authState.failedLoginAttempts += 1;
        const nowLocked = authState.failedLoginAttempts >= MAX_FAILED_LOGIN_ATTEMPTS;
        if (nowLocked) {
          authState.status = 'locked';
        }
        await writeAuditLog({
          actorUserId: user.id,
          actorEmail: user.email,
          action: 'AUTH_LOGIN_FAILED',
          entityType: 'user',
          entityId: user.id,
          ipAddress: request.ip,
          afterValues: {
            failedLoginAttempts: authState.failedLoginAttempts,
            locked: nowLocked,
            ...(matchedAlias ? { loginViaAlias: matchedAlias.email } : {}),
          },
        });
        if (nowLocked) {
          return reply.status(423).send({
            error: 'AccountLocked',
            message: 'Account locked after 5 failed login attempts.',
          });
        }
        return reply.status(401).send({
          error: 'InvalidCredentials',
          message: 'Invalid email or password.',
        });
      }

      authState.failedLoginAttempts = 0;
      user.lastLoginAt = new Date().toISOString();

      const mfaRequired = Boolean(authState.mfaEnabled && authState.mfaSecretEncrypted);
      const { rawToken } = await createSessionForUser({
        userId: user.id,
        mfaPending: mfaRequired,
        ipAddress: request.ip,
        userAgent,
      });
      setSessionCookie(reply, rawToken, request);

      await writeAuditLog({
        actorUserId: user.id,
        actorEmail: user.email,
        action: 'AUTH_LOGIN_SUCCESS',
        entityType: 'user',
        entityId: user.id,
        ipAddress: request.ip,
        afterValues: {
          mfaRequired,
          ...(matchedAlias ? { loginViaAlias: matchedAlias.email } : {}),
        },
      });

      return {
        mfaRequired,
        mustChangePassword: Boolean(authState.mustChangePassword),
        user: {
          id: user.id,
          userId: user.id,
          email: user.email,
          fullName: user.fullName,
          role: user.role,
          subCompanyId: user.subCompanyId,
          mfaEnabled: mfaRequired,
          mustChangePassword: Boolean(authState.mustChangePassword),
          googleSsoEnabled: Boolean(authState.googleSsoEnabled),
          hasLocalPassword: Boolean(authState.passwordHash),
        },
      };
    }

    // Postgres mode
    const db = getDb();
    const { user, matchedAlias } = await resolvePgUserByEmailOrAlias(db, emailNormalized);

    if (!user || !user.passwordHash) {
      await writeAuditLog({
        actorUserId: user?.id ?? null,
        actorEmail: emailNormalized,
        action: 'AUTH_LOGIN_FAILED',
        entityType: 'user',
        entityId: user?.id ?? emailNormalized,
        ipAddress: request.ip,
        afterValues: { reason: 'user_not_found_or_no_password' },
      });
      return reply.status(401).send({ error: 'InvalidCredentials', message: 'Invalid email or password.' });
    }

    if (user.status === 'locked') {
      await writeAuditLog({
        actorUserId: user.id,
        actorEmail: user.email,
        action: 'AUTH_LOGIN_FAILED',
        entityType: 'user',
        entityId: user.id,
        ipAddress: request.ip,
        afterValues: {
          reason: 'account_locked',
          ...(matchedAlias ? { loginViaAlias: matchedAlias.email } : {}),
        },
      });
      return reply.status(423).send({
        error: 'AccountLocked',
        message: 'Account is locked after too many failed login attempts. Contact an administrator.',
      });
    }

    if (user.status !== 'active') {
      await writeAuditLog({
        actorUserId: user.id,
        actorEmail: user.email,
        action: 'AUTH_LOGIN_FAILED',
        entityType: 'user',
        entityId: user.id,
        ipAddress: request.ip,
        afterValues: {
          reason: 'account_disabled',
          ...(matchedAlias ? { loginViaAlias: matchedAlias.email } : {}),
        },
      });
      return reply.status(403).send({ error: 'AccountDisabled', message: 'User account is disabled.' });
    }

    const valid = await verifyPassword(parsed.data.password, user.passwordHash);
    if (!valid) {
      // Atomic increment prevents concurrent brute-force past lockout threshold
      const [updated] = await db
        .update(users)
        .set({
          failedLoginAttempts: sql`${users.failedLoginAttempts} + 1`,
          status: sql`CASE WHEN ${users.failedLoginAttempts} + 1 >= ${MAX_FAILED_LOGIN_ATTEMPTS} THEN 'locked' ELSE ${users.status} END`,
          updatedAt: new Date(),
        })
        .where(eq(users.id, user.id))
        .returning({
          failedLoginAttempts: users.failedLoginAttempts,
          status: users.status,
        });

      const nextAttempts = updated?.failedLoginAttempts ?? user.failedLoginAttempts + 1;
      const nowLocked = updated?.status === 'locked' || nextAttempts >= MAX_FAILED_LOGIN_ATTEMPTS;

      await writeAuditLog({
        actorUserId: user.id,
        actorEmail: user.email,
        action: 'AUTH_LOGIN_FAILED',
        entityType: 'user',
        entityId: user.id,
        ipAddress: request.ip,
        afterValues: {
          failedLoginAttempts: nextAttempts,
          locked: nowLocked,
          ...(matchedAlias ? { loginViaAlias: matchedAlias.email } : {}),
        },
      });

      if (nowLocked) {
        return reply.status(423).send({
          error: 'AccountLocked',
          message: 'Account locked after 5 failed login attempts.',
        });
      }
      return reply.status(401).send({ error: 'InvalidCredentials', message: 'Invalid email or password.' });
    }

    await db
      .update(users)
      .set({
        failedLoginAttempts: 0,
        lastLoginAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(users.id, user.id));

    const mfaRequired = Boolean(user.mfaEnabled && user.mfaSecretEncrypted);
    const { rawToken } = await createSessionForUser({
      userId: user.id,
      mfaPending: mfaRequired,
      ipAddress: request.ip,
      userAgent,
    });
    setSessionCookie(reply, rawToken, request);

    await writeAuditLog({
      actorUserId: user.id,
      actorEmail: user.email,
      action: 'AUTH_LOGIN_SUCCESS',
      entityType: 'user',
      entityId: user.id,
      ipAddress: request.ip,
      afterValues: {
        mfaRequired,
        ...(matchedAlias ? { loginViaAlias: matchedAlias.email } : {}),
      },
    });

    return {
      mfaRequired,
      mustChangePassword: Boolean(user.mustChangePassword),
      user: {
        id: user.id,
        userId: user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
        subCompanyId: user.subCompanyId ?? null,
        mfaEnabled: mfaRequired,
        mustChangePassword: Boolean(user.mustChangePassword),
        googleSsoEnabled: Boolean(user.googleSsoEnabled),
        hasLocalPassword: Boolean(user.passwordHash),
      },
    };
  });

  app.post('/api/auth/mfa/setup', { schema: { tags: ['Auth'] } }, async (request, reply) => {
    if (!request.actor.authenticated || request.actor.userId === 'anonymous') {
      return reply.status(401).send({ error: 'Unauthorized', message: 'Authentication required.' });
    }

    // If MFA is already active, require recent reauth before staging a secret rotation
    if (request.actor.mfaEnabled && Date.now() - request.actor.lastReauthAt > 15 * 60_000) {
      return reply.status(401).send({
        error: 'ReauthRequired',
        message: 'Recent re-authentication is required to rotate an existing MFA secret.',
      });
    }

    const secret = generateTotpSecret();
    const encrypted = encryptSensitive(secret);
    const label = encodeURIComponent(`Interstate Homes:${request.actor.email}`);
    const issuer = encodeURIComponent('Interstate Homes');
    const otpauthUri = `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;

    // Stage pending secret so abandoning setup never breaks an active MFA enrollment
    stagePendingMfaSecret(request.actor.userId, encrypted);

    if (isUsingDemoStore()) {
      const authState = await getOrInitDemoAuthState(request.actor.userId);
      if (!authState) {
        return reply.status(404).send({ error: 'UserNotFound' });
      }
      if (!authState.mfaEnabled) {
        authState.mfaSecretEncrypted = encrypted;
      }
    } else if (!request.actor.mfaEnabled) {
      // For initial enrollment (mfaEnabled is false), persist encrypted secret for multi-instance Cloud Run
      const db = getDb();
      await db
        .update(users)
        .set({ mfaSecretEncrypted: encrypted, updatedAt: new Date() })
        .where(eq(users.id, request.actor.userId));
    }

    await writeAuditLog({
      actorUserId: request.actor.userId,
      actorEmail: request.actor.email,
      action: 'AUTH_MFA_SETUP_INITIATED',
      entityType: 'user',
      entityId: request.actor.userId,
      ipAddress: request.ip,
    });

    return { secret, otpauthUri };
  });

  app.post('/api/auth/mfa/verify', { schema: { tags: ['Auth'] } }, async (request, reply) => {
    const parsed = mfaVerifySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'InvalidMfaPayload', details: parsed.error.flatten() });
    }
    const totpCode = (parsed.data.code ?? parsed.data.token ?? '').trim();

    const rawToken = request.cookies?.[SESSION_COOKIE_NAME];
    if (!request.sessionId && !rawToken) {
      return reply.status(401).send({ error: 'Unauthorized', message: 'Active or pending session required.' });
    }

    if (isUsingDemoStore()) {
      const memSession = rawToken ? getDemoSessionByToken(rawToken) : undefined;
      if (!memSession || memSession.revokedAt !== null || memSession.expiresAt <= Date.now()) {
        return reply.status(401).send({ error: 'SessionExpired', message: 'Session is invalid or expired.' });
      }

      const limitCheck = checkAuthAttemptLimit('mfa', memSession.userId, 5);
      if (!limitCheck.allowed) {
        if (memSession.mfaPending) {
          memSession.revokedAt = Date.now();
          deleteDemoSession(memSession.tokenHash);
          clearSessionCookie(reply, request);
        }
        return reply.status(429).send({
          error: 'TooManyMfaAttempts',
          message: 'Too many invalid MFA verification attempts. Please sign in again.',
        });
      }

      const user = demoStore.users.find((u) => u.id === memSession.userId);
      const authState = user ? await getOrInitDemoAuthState(user.id) : null;
      const stagedSecret = user ? getStagedPendingMfaSecret(user.id) : null;
      const encryptedCandidate = !memSession.mfaPending && stagedSecret
        ? stagedSecret
        : authState?.mfaSecretEncrypted ?? stagedSecret;

      if (!user || !authState || !encryptedCandidate) {
        return reply.status(400).send({ error: 'MfaNotConfigured', message: 'MFA setup has not been initiated.' });
      }

      const secret = decryptSensitive(encryptedCandidate);
      if (!verifyTotpToken(secret, totpCode)) {
        const failedCount = recordFailedAuthAttempt('mfa', user.id);
        await writeAuditLog({
          actorUserId: user.id,
          actorEmail: user.email,
          action: 'AUTH_MFA_FAILED',
          entityType: 'user',
          entityId: user.id,
          ipAddress: request.ip,
          afterValues: { failedAttempts: failedCount },
        });
        if (failedCount >= 5 && memSession.mfaPending) {
          memSession.revokedAt = Date.now();
          deleteDemoSession(memSession.tokenHash);
          clearSessionCookie(reply, request);
          return reply.status(429).send({
            error: 'TooManyMfaAttempts',
            message: 'Too many invalid MFA attempts. Session revoked; please sign in again.',
          });
        }
        return reply.status(401).send({ error: 'InvalidMfaCode', message: 'Invalid 6-digit MFA code.' });
      }

      clearAuthAttempts('mfa', user.id);
      if (!memSession.mfaPending && stagedSecret) {
        authState.mfaSecretEncrypted = stagedSecret;
        clearStagedPendingMfaSecret(user.id);
      }
      authState.mfaEnabled = true;
      memSession.mfaPending = false;
      memSession.lastActivityAt = Date.now();
      memSession.lastReauthAt = Date.now();

      await writeAuditLog({
        actorUserId: user.id,
        actorEmail: user.email,
        action: 'AUTH_MFA_VERIFIED',
        entityType: 'session',
        entityId: memSession.id,
        ipAddress: request.ip,
      });

      return {
        ok: true,
        mfaVerified: true,
        user: {
          id: user.id,
          userId: user.id,
          email: user.email,
          fullName: user.fullName,
          role: user.role,
          subCompanyId: user.subCompanyId,
          mfaEnabled: true,
          mustChangePassword: Boolean(authState.mustChangePassword),
          googleSsoEnabled: Boolean(authState.googleSsoEnabled),
          hasLocalPassword: Boolean(authState.passwordHash),
        },
      };
    }

    // Postgres mode
    if (!request.sessionId || request.actor.userId === 'anonymous') {
      return reply.status(401).send({ error: 'Unauthorized', message: 'Valid session required for MFA verification.' });
    }

    const db = getDb();
    const limitCheck = checkAuthAttemptLimit('mfa', request.actor.userId, 5);
    if (!limitCheck.allowed) {
      if (request.mfaPending) {
        await db
          .update(sessions)
          .set({ revokedAt: new Date() })
          .where(eq(sessions.id, request.sessionId));
        clearSessionCookie(reply, request);
      }
      return reply.status(429).send({
        error: 'TooManyMfaAttempts',
        message: 'Too many invalid MFA verification attempts. Please sign in again.',
      });
    }

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.id, request.actor.userId))
      .limit(1);

    const stagedSecret = user ? getStagedPendingMfaSecret(user.id) : null;
    const encryptedCandidate = !request.mfaPending && stagedSecret
      ? stagedSecret
      : user?.mfaSecretEncrypted ?? stagedSecret;

    if (!user || !encryptedCandidate) {
      return reply.status(400).send({ error: 'MfaNotConfigured', message: 'MFA setup has not been initiated.' });
    }

    const secret = decryptSensitive(encryptedCandidate);
    if (!verifyTotpToken(secret, totpCode)) {
      const failedCount = recordFailedAuthAttempt('mfa', user.id);
      await writeAuditLog({
        actorUserId: user.id,
        actorEmail: user.email,
        action: 'AUTH_MFA_FAILED',
        entityType: 'user',
        entityId: user.id,
        ipAddress: request.ip,
        afterValues: { failedAttempts: failedCount },
      });
      if (failedCount >= 5 && request.mfaPending) {
        await db
          .update(sessions)
          .set({ revokedAt: new Date() })
          .where(eq(sessions.id, request.sessionId));
        clearSessionCookie(reply, request);
        return reply.status(429).send({
          error: 'TooManyMfaAttempts',
          message: 'Too many invalid MFA attempts. Session revoked; please sign in again.',
        });
      }
      return reply.status(401).send({ error: 'InvalidMfaCode', message: 'Invalid 6-digit MFA code.' });
    }

    clearAuthAttempts('mfa', user.id);
    const now = new Date();
    const cleanTokenHash = rawToken
      ? hashToken(rawToken)
      : (request.sessionTokenHash ?? '').replace(PENDING_MFA_PREFIX, '');

    await db
      .update(sessions)
      .set({
        tokenHash: cleanTokenHash,
        lastActivityAt: now,
        lastReauthAt: now,
      })
      .where(eq(sessions.id, request.sessionId));

    if (!user.mfaEnabled || (!request.mfaPending && stagedSecret)) {
      await db
        .update(users)
        .set({
          mfaEnabled: true,
          mfaSecretEncrypted: encryptedCandidate,
          updatedAt: now,
        })
        .where(eq(users.id, user.id));
      clearStagedPendingMfaSecret(user.id);
    }

    await writeAuditLog({
      actorUserId: user.id,
      actorEmail: user.email,
      action: 'AUTH_MFA_VERIFIED',
      entityType: 'session',
      entityId: request.sessionId,
      ipAddress: request.ip,
    });

    return {
      ok: true,
      mfaVerified: true,
      user: {
        id: user.id,
        userId: user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
        subCompanyId: user.subCompanyId ?? null,
        mfaEnabled: true,
        mustChangePassword: Boolean(user.mustChangePassword),
        googleSsoEnabled: Boolean(user.googleSsoEnabled),
        hasLocalPassword: Boolean(user.passwordHash),
      },
    };
  });

  app.post('/api/auth/reauth', { schema: { tags: ['Auth'] } }, async (request, reply) => {
    const parsed = reauthSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'InvalidReauthPayload', message: 'Password is required.' });
    }

    if (!request.actor.authenticated || request.actor.userId === 'anonymous') {
      return reply.status(401).send({ error: 'Unauthorized', message: 'Authentication required.' });
    }

    const limitCheck = checkAuthAttemptLimit('reauth', request.actor.userId, 5);
    if (!limitCheck.allowed) {
      return reply.status(429).send({
        error: 'TooManyReauthAttempts',
        message: 'Too many failed re-authentication attempts. Please wait 15 minutes or sign in again.',
      });
    }

    const now = Date.now();

    if (isUsingDemoStore()) {
      const authState = await getOrInitDemoAuthState(request.actor.userId);
      if (!authState) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      if (!authState.passwordHash) {
        return reply.status(401).send({ error: 'InvalidCredentials', message: 'Password verification failed.' });
      }
      const valid = await verifyPassword(parsed.data.password, authState.passwordHash);
      if (!valid) {
        const attempts = recordFailedAuthAttempt('reauth', request.actor.userId);
        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'AUTH_REAUTH_FAILED',
          entityType: 'session',
          entityId: request.sessionId ?? request.actor.userId,
          ipAddress: request.ip,
          afterValues: { failedAttempts: attempts },
        });
        return reply.status(401).send({ error: 'InvalidCredentials', message: 'Password verification failed.' });
      }

      clearAuthAttempts('reauth', request.actor.userId);
      const rawToken = request.cookies?.[SESSION_COOKIE_NAME];
      if (rawToken) {
        const memSession = getDemoSessionByToken(rawToken);
        if (memSession) {
          memSession.lastReauthAt = now;
          memSession.lastActivityAt = now;
        }
      }
      request.actor.lastReauthAt = now;

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'AUTH_REAUTH_VERIFIED',
        entityType: 'session',
        entityId: request.sessionId ?? request.actor.userId,
        ipAddress: request.ip,
      });

      return { ok: true, reauthenticatedAt: new Date(now).toISOString() };
    }

    // Postgres mode
    const db = getDb();
    const [user] = await db
      .select({ id: users.id, email: users.email, passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, request.actor.userId))
      .limit(1);

    if (!user || !user.passwordHash) {
      return reply.status(401).send({ error: 'InvalidCredentials', message: 'Password verification failed.' });
    }

    const valid = await verifyPassword(parsed.data.password, user.passwordHash);
    if (!valid) {
      const attempts = recordFailedAuthAttempt('reauth', user.id);
      await writeAuditLog({
        actorUserId: user.id,
        actorEmail: user.email,
        action: 'AUTH_REAUTH_FAILED',
        entityType: 'session',
        entityId: request.sessionId ?? user.id,
        ipAddress: request.ip,
        afterValues: { failedAttempts: attempts },
      });
      return reply.status(401).send({ error: 'InvalidCredentials', message: 'Password verification failed.' });
    }

    clearAuthAttempts('reauth', user.id);
    if (request.sessionId) {
      await db
        .update(sessions)
        .set({ lastReauthAt: new Date(now), lastActivityAt: new Date(now) })
        .where(eq(sessions.id, request.sessionId));
    }
    request.actor.lastReauthAt = now;

    await writeAuditLog({
      actorUserId: user.id,
      actorEmail: user.email,
      action: 'AUTH_REAUTH_VERIFIED',
      entityType: 'session',
      entityId: request.sessionId ?? user.id,
      ipAddress: request.ip,
    });

    return { ok: true, reauthenticatedAt: new Date(now).toISOString() };
  });

  app.post('/api/auth/change-password', { schema: { tags: ['Auth'] } }, async (request, reply) => {
    if (!request.actor.authenticated || request.actor.userId === 'anonymous') {
      return reply.status(401).send({ error: 'Unauthorized', message: 'Authentication required.' });
    }

    const parsed = changePasswordSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
    }

    const minLength = await getMinPasswordLength();
    if (parsed.data.newPassword.length < minLength) {
      return reply.status(400).send({
        error: 'WeakPassword',
        message: `New password must be at least ${minLength} characters long.`,
      });
    }

    if (parsed.data.currentPassword === parsed.data.newPassword) {
      return reply.status(400).send({
        error: 'PasswordUnchanged',
        message: 'New password must be different from your current password.',
      });
    }

    const newHash = await hashPassword(parsed.data.newPassword);

    if (isUsingDemoStore()) {
      const authState = await getOrInitDemoAuthState(request.actor.userId);
      if (!authState) {
        return reply.status(404).send({ error: 'UserNotFound' });
      }
      if (!authState.passwordHash) {
        return reply.status(401).send({
          error: 'InvalidCredentials',
          message: 'Current password is incorrect.',
        });
      }
      const valid = await verifyPassword(parsed.data.currentPassword, authState.passwordHash);
      if (!valid) {
        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'AUTH_PASSWORD_CHANGE_FAILED',
          entityType: 'user',
          entityId: request.actor.userId,
          ipAddress: request.ip,
        });
        return reply.status(401).send({
          error: 'InvalidCredentials',
          message: 'Current password is incorrect.',
        });
      }

      authState.passwordHash = newHash;
      authState.mustChangePassword = false;
      request.actor.mustChangePassword = false;
      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'AUTH_PASSWORD_CHANGED',
        entityType: 'user',
        entityId: request.actor.userId,
        ipAddress: request.ip,
      });

      return { ok: true, message: 'Password updated successfully.' };
    }

    const db = getDb();
    const [user] = await db
      .select({ id: users.id, email: users.email, passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, request.actor.userId))
      .limit(1);

    if (!user || !user.passwordHash) {
      return reply.status(401).send({ error: 'InvalidCredentials', message: 'Current password is incorrect.' });
    }

    const valid = await verifyPassword(parsed.data.currentPassword, user.passwordHash);
    if (!valid) {
      await writeAuditLog({
        actorUserId: user.id,
        actorEmail: user.email,
        action: 'AUTH_PASSWORD_CHANGE_FAILED',
        entityType: 'user',
        entityId: user.id,
        ipAddress: request.ip,
      });
      return reply.status(401).send({
        error: 'InvalidCredentials',
        message: 'Current password is incorrect.',
      });
    }

    await db
      .update(users)
      .set({ passwordHash: newHash, mustChangePassword: false, updatedAt: new Date() })
      .where(eq(users.id, user.id));
    request.actor.mustChangePassword = false;

    await writeAuditLog({
      actorUserId: user.id,
      actorEmail: user.email,
      action: 'AUTH_PASSWORD_CHANGED',
      entityType: 'user',
      entityId: user.id,
      ipAddress: request.ip,
    });

    return { ok: true, message: 'Password updated successfully.' };
  });

  app.post('/api/auth/logout', { schema: { tags: ['Auth'] } }, async (request, reply) => {
    const rawToken = request.cookies?.[SESSION_COOKIE_NAME];

    if (isUsingDemoStore()) {
      if (rawToken) {
        const memSession = getDemoSessionByToken(rawToken);
        if (memSession) {
          memSession.revokedAt = Date.now();
          deleteDemoSession(memSession.tokenHash);
        }
      }
    } else if (request.sessionId) {
      const db = getDb();
      await db
        .update(sessions)
        .set({ revokedAt: new Date() })
        .where(eq(sessions.id, request.sessionId));
    } else if (rawToken) {
      const db = getDb();
      const baseHash = hashToken(rawToken);
      await db
        .update(sessions)
        .set({ revokedAt: new Date() })
        .where(eq(sessions.tokenHash, baseHash));
    }

    clearSessionCookie(reply, request);

    if (request.actor.userId !== 'anonymous') {
      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'AUTH_LOGOUT',
        entityType: 'session',
        entityId: request.sessionId ?? request.actor.userId,
        ipAddress: request.ip,
      });
    }

    return { ok: true };
  });

  app.get('/api/auth/google/start', { schema: { tags: ['Auth'] } }, async (request, reply) => {
    const query = (request.query ?? {}) as { mode?: string; returnTo?: string };
    const mode: GoogleOAuthMode = query.mode === 'reauth' ? 'reauth' : 'login';
    const safeReturnTo = sanitizeReturnTo(query.returnTo);
    const publicAppUrl = getPublicAppUrl();

    if (!isGoogleOAuthConfigured()) {
      return reply.status(302).redirect(`${publicAppUrl}/login?googleError=not_configured`);
    }

    const actorUserId =
      request.actor?.authenticated && request.actor.userId !== 'anonymous'
        ? request.actor.userId
        : undefined;

    if (mode === 'reauth' && !actorUserId) {
      return reply.status(302).redirect(`${publicAppUrl}/login?googleError=invalid_state`);
    }

    const pkce = generatePkcePair();
    const oauthState = crypto.randomBytes(16).toString('base64url');
    const encryptedState = createSignedOAuthState({
      codeVerifier: pkce.codeVerifier,
      mode,
      actorUserId: mode === 'reauth' ? actorUserId : undefined,
      returnTo: safeReturnTo,
      state: oauthState,
    });

    setGoogleStateCookie(reply, encryptedState, request);
    const authUrl = buildGoogleAuthorizationUrl({
      state: oauthState,
      codeChallenge: pkce.codeChallenge,
      loginHint: mode === 'reauth' ? request.actor.email : undefined,
    });

    return reply.status(302).redirect(authUrl);
  });

  app.get('/api/auth/google/callback', { schema: { tags: ['Auth'] } }, async (request, reply) => {
    const query = (request.query ?? {}) as { code?: string; state?: string; error?: string };
    const publicAppUrl = getPublicAppUrl();
    const cookieToken = request.cookies?.[GOOGLE_OAUTH_STATE_COOKIE];

    clearGoogleStateCookie(reply, request);

    const statePayload = cookieToken ? verifySignedOAuthState(cookieToken) : null;
    const stateBuf = statePayload ? Buffer.from(statePayload.state, 'utf8') : null;
    const queryBuf =
      typeof query.state === 'string' && query.state.length > 0
        ? Buffer.from(query.state, 'utf8')
        : null;
    const stateMatches =
      Boolean(stateBuf) &&
      Boolean(queryBuf) &&
      stateBuf!.length === queryBuf!.length &&
      crypto.timingSafeEqual(stateBuf!, queryBuf!);

    if (!statePayload || !stateMatches) {
      return reply.status(302).redirect(`${publicAppUrl}/login?googleError=invalid_state`);
    }

    if (query.error || !query.code) {
      return reply.status(302).redirect(`${publicAppUrl}/login?googleError=cancelled`);
    }

    let identity: GoogleIdentity;
    try {
      identity = await exchangeGoogleCodeForIdentity({
        code: query.code,
        codeVerifier: statePayload.codeVerifier,
      });
    } catch {
      return reply.status(302).redirect(`${publicAppUrl}/login?googleError=cancelled`);
    }

    if (!identity.emailVerified) {
      return reply.status(302).redirect(`${publicAppUrl}/login?googleError=email_unverified`);
    }

    const result = await processGoogleIdentityAuth({
      identity,
      mode: statePayload.mode,
      actorUserId: statePayload.actorUserId,
      request,
      reply,
    });

    if (!result.ok) {
      if (result.error === 'account_mismatch') {
        return reply.status(302).redirect(`${publicAppUrl}/login?googleError=account_mismatch`);
      }
      return reply
        .status(302)
        .redirect(
          `${publicAppUrl}/login?googleError=not_authorized&email=${encodeURIComponent(result.email)}&reason=${result.reason}`
        );
    }

    const safeReturnTo = sanitizeReturnTo(statePayload.returnTo);
    if (result.mode === 'reauth') {
      const separator = safeReturnTo.includes('?') ? '&' : '?';
      return reply.status(302).redirect(`${publicAppUrl}${safeReturnTo}${separator}reauth=google_ok`);
    }

    if (result.mfaRequired) {
      return reply.status(302).redirect(`${publicAppUrl}/login?mfa=1`);
    }
    if (result.mustChangePassword) {
      return reply.status(302).redirect(`${publicAppUrl}/login?changePassword=1`);
    }
    return reply.status(302).redirect(`${publicAppUrl}${safeReturnTo || '/'}`);
  });

  app.post('/api/auth/google/demo-login', { schema: { tags: ['Auth'] } }, async (request, reply) => {
    if (!isUsingDemoStore() || isGoogleOAuthConfigured()) {
      return reply.status(404).send({ error: 'Not found' });
    }

    const parsed = demoGoogleLoginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
    }

    const emailNormalized = parsed.data.email.trim().toLowerCase();
    const mode: GoogleOAuthMode = parsed.data.mode === 'reauth' ? 'reauth' : 'login';

    if (mode === 'reauth' && (!request.actor?.authenticated || request.actor.userId === 'anonymous')) {
      return reply.status(401).send({ error: 'Unauthorized', message: 'Authentication required.' });
    }

    const { user: existingUser, matchedAlias } = await resolveDemoUserByEmailOrAlias(emailNormalized);
    const existingAuthState = existingUser ? await getOrInitDemoAuthState(existingUser.id) : null;
    const resolvedSub =
      parsed.data.sub?.trim() ||
      matchedAlias?.googleSub ||
      existingAuthState?.googleSub ||
      `demo-sub-${emailNormalized}`;

    const result = await processGoogleIdentityAuth({
      identity: {
        sub: resolvedSub,
        email: emailNormalized,
        emailVerified: true,
        fullName: parsed.data.fullName?.trim() || existingUser?.fullName || null,
      },
      mode,
      actorUserId: mode === 'reauth' ? request.actor.userId : undefined,
      request,
      reply,
    });

    if (!result.ok) {
      if (result.error === 'account_mismatch') {
        return reply.status(403).send({
          authorized: false,
          error: 'account_mismatch',
          email: result.email,
        });
      }
      return reply.status(403).send({
        authorized: false,
        error: 'not_authorized',
        email: result.email,
        reason: result.reason,
      });
    }

    if (result.mode === 'reauth') {
      return {
        authorized: true,
        reauthenticatedAt: result.reauthenticatedAt,
      };
    }

    return {
      authorized: true,
      mfaRequired: result.mfaRequired,
      mustChangePassword: result.mustChangePassword,
      user: result.user,
    };
  });
}
