import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  DEFAULT_SYSTEM_SETTINGS,
  updateSystemSettingsSchema,
  type SystemSettingsConfig,
  type UserRole,
} from '@interstate/shared';
import { demoStore } from '../data/demo-store.js';
import { getDb } from '../db/client.js';
import {
  auditLogs,
  dimHomes,
  dimSubcontractors,
  estimateLines,
  estimates,
  factBudgets,
  factEstimates,
  factPurchaseOrders,
  factQuotes,
  googleAccessRequests,
  homes,
  jobCostBudgets,
  passwordResetTokens,
  purchaseOrders,
  quotes,
  sessions,
  subCompanies,
  systemSettings,
  userEmailAliases,
  users,
  warehouseRefreshRuns,
} from '../db/schema/index.js';
import {
  getDemoGoogleAccessRequestById,
  getMinPasswordLength,
  getOrInitDemoAuthState,
  invalidateUserDemoPasswordResetTokens,
  isUsingDemoStore,
  listDemoGoogleAccessRequests,
  requirePermission,
  revokeUserDemoSessions,
  setDemoAuthState,
  type DemoGoogleAccessRequest,
  type GoogleAccessRequestStatus,
} from '../security/auth-plugin.js';
import { isValidUuid, writeAuditLog } from '../security/audit.js';
import { hashPassword } from '../security/crypto.js';

const userRoleSchema = z.enum([
  'admin',
  'estimator_approver',
  'project_manager',
  'subcontractor',
  'homeowner',
]);

const createAdminUserSchema = z.object({
  email: z.string().trim().email().max(200),
  fullName: z.string().min(1).max(120),
  role: userRoleSchema,
  password: z.string().max(200).optional(),
  subCompanyId: z.string().nullable().optional(),
  approvalLimitCents: z.number().int().nonnegative().nullable().optional(),
  googleSsoEnabled: z.boolean().optional(),
});

const updateAdminUserSchema = z.object({
  role: userRoleSchema.optional(),
  status: z.enum(['active', 'disabled', 'locked']).optional(),
  approvalLimitCents: z.number().int().nonnegative().nullable().optional(),
  subCompanyId: z.string().nullable().optional(),
  unlock: z.boolean().optional(),
  resetMfa: z.boolean().optional(),
  googleSsoEnabled: z.boolean().optional(),
});

const googleAllowlistSchema = z.object({
  emails: z.array(z.string()).min(1).max(200),
  defaultRole: userRoleSchema.optional(),
  subCompanyId: z.string().nullable().optional(),
  createMissing: z.boolean().optional(),
});

const approveGoogleAccessRequestSchema = z
  .object({
    role: userRoleSchema.optional(),
    subCompanyId: z.string().nullable().optional(),
  })
  .optional();

const createUserAliasSchema = z.object({
  email: z.string().trim().email().max(255),
});

class AdminRouteError extends Error {
  constructor(
    readonly statusCode: number,
    readonly errorCode: string,
    message: string
  ) {
    super(message);
  }
}

function isPgUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';
}

async function isPgEmailInUse(
  db: Pick<ReturnType<typeof getDb>, 'select'>,
  emailNormalized: string
): Promise<boolean> {
  const [[primaryMatch], [aliasMatch]] = await Promise.all([
    db
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.email}) = ${emailNormalized}`)
      .limit(1),
    db
      .select({ id: userEmailAliases.id })
      .from(userEmailAliases)
      .where(sql`lower(${userEmailAliases.email}) = ${emailNormalized}`)
      .limit(1),
  ]);
  return Boolean(primaryMatch || aliasMatch);
}

const SIMPLE_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function generateTemporaryPassword(length = 16): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%^&*';
  const all = upper + lower + digits + symbols;
  const chars = [
    upper[crypto.randomInt(upper.length)]!,
    lower[crypto.randomInt(lower.length)]!,
    digits[crypto.randomInt(digits.length)]!,
    symbols[crypto.randomInt(symbols.length)]!,
  ];
  while (chars.length < length) {
    chars.push(all[crypto.randomInt(all.length)]!);
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

function deriveFullNameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? 'User';
  const parts = local
    .split(/[._-]+/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1));
  return parts.length > 0 ? parts.join(' ').slice(0, 120) : local.slice(0, 120);
}

function formatDemoGoogleAccessRequest(req: DemoGoogleAccessRequest) {
  return {
    id: req.id,
    email: req.email,
    googleSub: req.googleSub,
    fullName: req.fullName,
    status: req.status,
    attemptCount: req.attemptCount,
    lastAttemptAt: new Date(req.lastAttemptAt).toISOString(),
    reviewedByUserId: req.reviewedByUserId,
    reviewedAt: req.reviewedAt ? new Date(req.reviewedAt).toISOString() : null,
    createdAt: new Date(req.createdAt).toISOString(),
  };
}

function formatPgGoogleAccessRequest(req: typeof googleAccessRequests.$inferSelect) {
  return {
    id: req.id,
    email: req.email,
    googleSub: req.googleSub,
    fullName: req.fullName,
    status: req.status,
    attemptCount: req.attemptCount,
    lastAttemptAt: req.lastAttemptAt.toISOString(),
    reviewedByUserId: req.reviewedByUserId,
    reviewedAt: req.reviewedAt ? req.reviewedAt.toISOString() : null,
    createdAt: req.createdAt.toISOString(),
  };
}

function mapSettingsRow(row: typeof systemSettings.$inferSelect | undefined): SystemSettingsConfig {
  if (!row) return { ...DEFAULT_SYSTEM_SETTINGS };
  return {
    minPasswordLength: row.minPasswordLength,
    sessionTimeoutMinutes: row.sessionTimeoutMinutes,
    inactiveDisableDays: row.inactiveDisableDays,
    auditRetentionYears: row.auditRetentionYears,
    breachNoticeHours: row.breachNoticeHours,
    maxPlanUploadMb: row.maxPlanUploadMb,
    warehouseRefreshSchedule: row.warehouseRefreshSchedule,
    coiReminderDays: row.coiReminderDaysJson,
    requireMasterAgreement: row.requireMasterAgreement,
    currentMasterAgreementVersion: row.currentMasterAgreementVersion,
    defaultGlMinLimitCents: row.defaultGlMinLimitCents,
    defaultAutoMinLimitCents: row.defaultAutoMinLimitCents,
    poNumberFormat: row.poNumberFormat,
  };
}

export async function registerAdminRoutes(app: FastifyInstance) {
  app.get(
    '/api/admin/settings',
    {
      preHandler: [requirePermission('budgets:view')],
      schema: { tags: ['Admin'] },
    },
    async () => {
      if (isUsingDemoStore()) {
        return { settings: demoStore.settings };
      }
      const db = getDb();
      const [row] = await db
        .select()
        .from(systemSettings)
        .where(eq(systemSettings.id, 'default'))
        .limit(1);
      return { settings: mapSettingsRow(row) };
    }
  );

  app.patch(
    '/api/admin/settings',
    {
      preHandler: [requirePermission('settings:manage')],
      schema: { tags: ['Admin'] },
    },
    async (request, reply) => {
      const parsed = updateSystemSettingsSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }

      if (isUsingDemoStore()) {
        const before = { ...demoStore.settings };
        Object.assign(demoStore.settings, parsed.data);

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'SYSTEM_SETTINGS_UPDATED',
          entityType: 'system_settings',
          entityId: 'default',
          ipAddress: request.ip,
          beforeValues: before as unknown as Record<string, unknown>,
          afterValues: demoStore.settings as unknown as Record<string, unknown>,
        });

        return { settings: demoStore.settings };
      }

      const db = getDb();
      const [existing] = await db
        .select()
        .from(systemSettings)
        .where(eq(systemSettings.id, 'default'))
        .limit(1);

      const before = mapSettingsRow(existing);
      const next: SystemSettingsConfig = { ...before, ...parsed.data };

      const [updated] = await db
        .insert(systemSettings)
        .values({
          id: 'default',
          minPasswordLength: next.minPasswordLength,
          sessionTimeoutMinutes: next.sessionTimeoutMinutes,
          inactiveDisableDays: next.inactiveDisableDays,
          auditRetentionYears: next.auditRetentionYears,
          breachNoticeHours: next.breachNoticeHours,
          maxPlanUploadMb: next.maxPlanUploadMb,
          warehouseRefreshSchedule: next.warehouseRefreshSchedule,
          coiReminderDaysJson: next.coiReminderDays,
          requireMasterAgreement: next.requireMasterAgreement,
          currentMasterAgreementVersion: next.currentMasterAgreementVersion,
          defaultGlMinLimitCents: next.defaultGlMinLimitCents,
          defaultAutoMinLimitCents: next.defaultAutoMinLimitCents,
          poNumberFormat: next.poNumberFormat,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: systemSettings.id,
          set: {
            minPasswordLength: next.minPasswordLength,
            sessionTimeoutMinutes: next.sessionTimeoutMinutes,
            inactiveDisableDays: next.inactiveDisableDays,
            auditRetentionYears: next.auditRetentionYears,
            breachNoticeHours: next.breachNoticeHours,
            maxPlanUploadMb: next.maxPlanUploadMb,
            warehouseRefreshSchedule: next.warehouseRefreshSchedule,
            coiReminderDaysJson: next.coiReminderDays,
            requireMasterAgreement: next.requireMasterAgreement,
            currentMasterAgreementVersion: next.currentMasterAgreementVersion,
            defaultGlMinLimitCents: next.defaultGlMinLimitCents,
            defaultAutoMinLimitCents: next.defaultAutoMinLimitCents,
            poNumberFormat: next.poNumberFormat,
            updatedAt: new Date(),
          },
        })
        .returning();

      const mapped = mapSettingsRow(updated);
      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'SYSTEM_SETTINGS_UPDATED',
        entityType: 'system_settings',
        entityId: 'default',
        ipAddress: request.ip,
        beforeValues: before as unknown as Record<string, unknown>,
        afterValues: mapped as unknown as Record<string, unknown>,
      });

      return { settings: mapped };
    }
  );

  app.get(
    '/api/admin/users',
    {
      preHandler: [requirePermission('users:manage')],
      schema: { tags: ['Admin'] },
    },
    async () => {
      if (isUsingDemoStore()) {
        const enriched = await Promise.all(
          demoStore.users.map(async (u) => {
            const authState = await getOrInitDemoAuthState(u.id);
            const aliases = demoStore.userEmailAliases
              .filter((a) => a.userId === u.id)
              .map((a) => ({ id: a.id, email: a.email, createdAt: a.createdAt }));
            return {
              ...u,
              status: authState?.status ?? u.status,
              mfaEnabled: Boolean(authState?.mfaEnabled && authState?.mfaSecretEncrypted),
              failedLoginAttempts: authState?.failedLoginAttempts ?? 0,
              googleSsoEnabled: Boolean(authState?.googleSsoEnabled),
              googleLinked: Boolean(authState?.googleSub),
              mustChangePassword: Boolean(authState?.mustChangePassword),
              hasLocalPassword: Boolean(authState?.passwordHash),
              emailAliases: aliases,
            };
          })
        );
        return { users: enriched };
      }

      const db = getDb();
      const [rows, aliasRows] = await Promise.all([
        db
          .select({
            id: users.id,
            email: users.email,
            fullName: users.fullName,
            role: users.role,
            subCompanyId: users.subCompanyId,
            status: users.status,
            passwordHash: users.passwordHash,
            mfaEnabled: users.mfaEnabled,
            mfaSecretEncrypted: users.mfaSecretEncrypted,
            approvalLimitCents: users.approvalLimitCents,
            failedLoginAttempts: users.failedLoginAttempts,
            googleSub: users.googleSub,
            googleSsoEnabled: users.googleSsoEnabled,
            mustChangePassword: users.mustChangePassword,
            lastLoginAt: users.lastLoginAt,
          })
          .from(users)
          .orderBy(desc(users.createdAt)),
        db
          .select({
            id: userEmailAliases.id,
            userId: userEmailAliases.userId,
            email: userEmailAliases.email,
            createdAt: userEmailAliases.createdAt,
          })
          .from(userEmailAliases)
          .orderBy(asc(userEmailAliases.createdAt)),
      ]);

      const aliasesByUserId = new Map<
        string,
        Array<{ id: string; email: string; createdAt: string }>
      >();
      for (const alias of aliasRows) {
        const list = aliasesByUserId.get(alias.userId) ?? [];
        list.push({
          id: alias.id,
          email: alias.email,
          createdAt: alias.createdAt.toISOString(),
        });
        aliasesByUserId.set(alias.userId, list);
      }

      return {
        users: rows.map((u) => ({
          id: u.id,
          email: u.email,
          fullName: u.fullName,
          role: u.role,
          subCompanyId: u.subCompanyId,
          status: u.status,
          mfaEnabled: Boolean(u.mfaEnabled && u.mfaSecretEncrypted),
          approvalLimitCents: u.approvalLimitCents,
          failedLoginAttempts: u.failedLoginAttempts,
          googleSsoEnabled: Boolean(u.googleSsoEnabled),
          googleLinked: Boolean(u.googleSub),
          mustChangePassword: Boolean(u.mustChangePassword),
          hasLocalPassword: Boolean(u.passwordHash),
          lastLoginAt: u.lastLoginAt ? u.lastLoginAt.toISOString() : null,
          emailAliases: aliasesByUserId.get(u.id) ?? [],
        })),
      };
    }
  );

  app.post(
    '/api/admin/users',
    {
      preHandler: [requirePermission('users:manage')],
      schema: { tags: ['Admin'], summary: 'Create/invite a user account with scrypt password' },
    },
    async (request, reply) => {
      const parsed = createAdminUserSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;
      const emailNormalized = d.email.trim().toLowerCase();
      const minLen = await getMinPasswordLength();
      const googleSsoEnabled = Boolean(d.googleSsoEnabled);
      const hasProvidedPassword = Boolean(d.password && d.password.length > 0);

      let generatedPassword: string | undefined;
      let passwordHash: string | null = null;
      let mustChangePassword = false;

      if (hasProvidedPassword) {
        if (d.password!.length < minLen) {
          return reply.status(400).send({
            error: 'WeakPassword',
            message: `Password must be at least ${minLen} characters long.`,
          });
        }
        passwordHash = await hashPassword(d.password!);
      } else if (!googleSsoEnabled) {
        generatedPassword = generateTemporaryPassword(Math.max(16, minLen));
        passwordHash = await hashPassword(generatedPassword);
        mustChangePassword = true;
      }

      const subCompanyId =
        d.role === 'subcontractor' && d.subCompanyId ? d.subCompanyId : null;

      if (isUsingDemoStore()) {
        if (
          demoStore.users.some((u) => u.email.toLowerCase() === emailNormalized) ||
          demoStore.userEmailAliases.some((a) => a.email.toLowerCase() === emailNormalized)
        ) {
          return reply.status(409).send({
            error: 'DuplicateEmail',
            message: `A user or alias with email "${emailNormalized}" already exists.`,
          });
        }
        const id = `usr-${Date.now().toString(36)}`;
        const newUser = {
          id,
          email: emailNormalized,
          fullName: d.fullName.trim(),
          role: d.role as UserRole,
          subCompanyId,
          status: 'active' as const,
          approvalLimitCents: d.approvalLimitCents ?? null,
          lastLoginAt: '',
        };
        demoStore.users.unshift(newUser);
        setDemoAuthState(id, {
          userId: id,
          passwordHash: passwordHash ?? '',
          mfaEnabled: false,
          mfaSecretEncrypted: null,
          failedLoginAttempts: 0,
          status: 'active',
          googleSsoEnabled,
          googleSub: null,
          mustChangePassword,
        });

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'USER_CREATED',
          entityType: 'user',
          entityId: id,
          ipAddress: request.ip,
          afterValues: { email: emailNormalized, role: d.role, subCompanyId, googleSsoEnabled },
        });

        return reply.status(201).send({
          user: {
            ...newUser,
            mfaEnabled: false,
            failedLoginAttempts: 0,
            googleSsoEnabled,
            googleLinked: false,
            mustChangePassword,
            hasLocalPassword: Boolean(passwordHash),
            emailAliases: [],
          },
          ...(generatedPassword ? { temporaryPassword: generatedPassword } : {}),
        });
      }

      const db = getDb();

      let validSubId: string | null = null;
      if (subCompanyId) {
        if (!isValidUuid(subCompanyId)) {
          return reply.status(400).send({ error: 'InvalidSubcontractorId' });
        }
        const [subRow] = await db
          .select({ id: subCompanies.id })
          .from(subCompanies)
          .where(eq(subCompanies.id, subCompanyId))
          .limit(1);
        if (!subRow) {
          return reply.status(404).send({ error: 'SubcontractorNotFound' });
        }
        validSubId = subRow.id;
      }

      let inserted: typeof users.$inferSelect;
      try {
        inserted = await db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${emailNormalized}))`);
          if (await isPgEmailInUse(tx, emailNormalized)) {
            throw new AdminRouteError(
              409,
              'DuplicateEmail',
              `A user or alias with email "${emailNormalized}" already exists.`
            );
          }
          const [row] = await tx
            .insert(users)
            .values({
              email: emailNormalized,
              fullName: d.fullName.trim(),
              role: d.role,
              subCompanyId: validSubId,
              passwordHash,
              mfaEnabled: false,
              approvalLimitCents: d.approvalLimitCents ?? null,
              status: 'active',
              googleSsoEnabled,
              mustChangePassword,
              failedLoginAttempts: 0,
            })
            .returning();
          return row!;
        });
      } catch (err) {
        if (err instanceof AdminRouteError) {
          return reply.status(err.statusCode).send({ error: err.errorCode, message: err.message });
        }
        if (isPgUniqueViolation(err)) {
          return reply.status(409).send({
            error: 'DuplicateEmail',
            message: `A user or alias with email "${emailNormalized}" already exists.`,
          });
        }
        throw err;
      }

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'USER_CREATED',
        entityType: 'user',
        entityId: inserted!.id,
        ipAddress: request.ip,
        afterValues: { email: emailNormalized, role: d.role, subCompanyId: validSubId, googleSsoEnabled },
      });

      return reply.status(201).send({
        user: {
          id: inserted!.id,
          email: inserted!.email,
          fullName: inserted!.fullName,
          role: inserted!.role,
          subCompanyId: inserted!.subCompanyId,
          status: inserted!.status,
          mfaEnabled: false,
          approvalLimitCents: inserted!.approvalLimitCents,
          failedLoginAttempts: inserted!.failedLoginAttempts,
          googleSsoEnabled: Boolean(inserted!.googleSsoEnabled),
          googleLinked: Boolean(inserted!.googleSub),
          mustChangePassword: Boolean(inserted!.mustChangePassword),
          hasLocalPassword: Boolean(inserted!.passwordHash),
          lastLoginAt: null,
          emailAliases: [],
        },
        ...(generatedPassword ? { temporaryPassword: generatedPassword } : {}),
      });
    }
  );

  app.post(
    '/api/admin/users/:id/aliases',
    {
      preHandler: [requirePermission('users:manage')],
      schema: { tags: ['Admin'], summary: 'Attach an additional login email alias to a user' },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = createUserAliasSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const emailNormalized = parsed.data.email.trim().toLowerCase();

      if (isUsingDemoStore()) {
        const target = demoStore.users.find((u) => u.id === id);
        if (!target) return reply.status(404).send({ error: 'UserNotFound' });

        if (
          demoStore.users.some((u) => u.email.toLowerCase() === emailNormalized) ||
          demoStore.userEmailAliases.some((a) => a.email.toLowerCase() === emailNormalized)
        ) {
          return reply.status(409).send({
            error: 'DuplicateEmail',
            message: `Email "${emailNormalized}" is already assigned to an account.`,
          });
        }

        const alias = {
          id: `ual-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 4)}`,
          userId: target.id,
          email: emailNormalized,
          googleSub: null,
          createdByUserId: request.actor.userId,
          createdAt: new Date().toISOString(),
        };
        demoStore.userEmailAliases.push(alias);

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'USER_ALIAS_ADDED',
          entityType: 'user_email_alias',
          entityId: alias.id,
          ipAddress: request.ip,
          afterValues: { targetUserId: target.id, targetEmail: target.email, aliasEmail: emailNormalized },
        });

        return reply.status(201).send({
          alias: { id: alias.id, email: alias.email, createdAt: alias.createdAt },
        });
      }

      if (!isValidUuid(id)) return reply.status(404).send({ error: 'UserNotFound' });
      const db = getDb();
      let insertedRow: typeof userEmailAliases.$inferSelect;
      try {
        insertedRow = await db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${emailNormalized}))`);
          const [target] = await tx.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, id)).limit(1);
          if (!target) {
            throw new AdminRouteError(404, 'UserNotFound', 'Target user was not found.');
          }
          if (await isPgEmailInUse(tx, emailNormalized)) {
            throw new AdminRouteError(
              409,
              'DuplicateEmail',
              `Email "${emailNormalized}" is already assigned to an account.`
            );
          }
          const [row] = await tx
            .insert(userEmailAliases)
            .values({
              userId: target.id,
              email: emailNormalized,
              createdByUserId: isValidUuid(request.actor.userId) ? request.actor.userId : null,
            })
            .returning();
          return row!;
        });
      } catch (err) {
        if (err instanceof AdminRouteError) {
          return reply.status(err.statusCode).send({ error: err.errorCode, message: err.message });
        }
        if (isPgUniqueViolation(err)) {
          return reply.status(409).send({
            error: 'DuplicateEmail',
            message: `Email "${emailNormalized}" is already assigned to an account.`,
          });
        }
        throw err;
      }
      const [target] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, id)).limit(1);

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'USER_ALIAS_ADDED',
        entityType: 'user_email_alias',
        entityId: insertedRow.id,
        ipAddress: request.ip,
        afterValues: { targetUserId: target.id, targetEmail: target.email, aliasEmail: emailNormalized },
      });

      return reply.status(201).send({
        alias: {
          id: insertedRow.id,
          email: insertedRow.email,
          createdAt: insertedRow.createdAt.toISOString(),
        },
      });
    }
  );

  app.delete(
    '/api/admin/users/:id/aliases/:aliasId',
    {
      preHandler: [requirePermission('users:manage')],
      schema: { tags: ['Admin'], summary: 'Remove a login email alias from a user' },
    },
    async (request, reply) => {
      const { id, aliasId } = request.params as { id: string; aliasId: string };

      if (isUsingDemoStore()) {
        const idx = demoStore.userEmailAliases.findIndex(
          (a) => a.id === aliasId && a.userId === id
        );
        if (idx === -1) return reply.status(404).send({ error: 'AliasNotFound' });
        const [removed] = demoStore.userEmailAliases.splice(idx, 1);
        invalidateUserDemoPasswordResetTokens(id);

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'USER_ALIAS_REMOVED',
          entityType: 'user_email_alias',
          entityId: aliasId,
          ipAddress: request.ip,
          beforeValues: { targetUserId: id, aliasEmail: removed!.email },
        });

        return { ok: true };
      }

      if (!isValidUuid(id) || !isValidUuid(aliasId)) {
        return reply.status(404).send({ error: 'AliasNotFound' });
      }
      const db = getDb();
      const deleted = await db.transaction(async (tx) => {
        const [row] = await tx
          .delete(userEmailAliases)
          .where(and(eq(userEmailAliases.id, aliasId), eq(userEmailAliases.userId, id)))
          .returning();
        if (!row) return null;
        await tx
          .update(passwordResetTokens)
          .set({ usedAt: new Date() })
          .where(and(eq(passwordResetTokens.userId, id), isNull(passwordResetTokens.usedAt)));
        return row;
      });
      if (!deleted) return reply.status(404).send({ error: 'AliasNotFound' });

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'USER_ALIAS_REMOVED',
        entityType: 'user_email_alias',
        entityId: aliasId,
        ipAddress: request.ip,
        beforeValues: { targetUserId: id, aliasEmail: deleted.email },
      });

      return { ok: true };
    }
  );

  app.patch(
    '/api/admin/users/:id',
    {
      preHandler: [requirePermission('users:manage')],
      schema: {
        tags: ['Admin'],
        summary: 'Update user role/status/approval limit, unlock locked account, or reset MFA',
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = updateAdminUserSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;

      if (isUsingDemoStore()) {
        const user = demoStore.users.find((u) => u.id === id);
        if (!user) return reply.status(404).send({ error: 'UserNotFound' });
        const authState = (await getOrInitDemoAuthState(user.id))!;

        const before = {
          role: user.role,
          status: authState.status,
          approvalLimitCents: user.approvalLimitCents,
          failedLoginAttempts: authState.failedLoginAttempts,
          mfaEnabled: authState.mfaEnabled,
          googleSsoEnabled: authState.googleSsoEnabled,
        };

        if (d.role !== undefined) user.role = d.role;
        if (d.approvalLimitCents !== undefined) user.approvalLimitCents = d.approvalLimitCents;
        if (d.subCompanyId !== undefined) user.subCompanyId = d.subCompanyId;

        if (d.unlock || d.status === 'active') {
          authState.status = 'active';
          authState.failedLoginAttempts = 0;
          user.status = 'active';
        } else if (d.status === 'disabled' || d.status === 'locked') {
          authState.status = d.status;
          user.status = d.status === 'disabled' ? 'disabled' : 'active';
          revokeUserDemoSessions(user.id);
        }

        if (d.resetMfa) {
          authState.mfaEnabled = false;
          authState.mfaSecretEncrypted = null;
        }

        const googleSsoChanged =
          d.googleSsoEnabled !== undefined && d.googleSsoEnabled !== authState.googleSsoEnabled;
        if (d.googleSsoEnabled !== undefined) {
          authState.googleSsoEnabled = d.googleSsoEnabled;
        }

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'USER_UPDATED',
          entityType: 'user',
          entityId: user.id,
          ipAddress: request.ip,
          beforeValues: before,
          afterValues: {
            role: user.role,
            status: authState.status,
            approvalLimitCents: user.approvalLimitCents,
            failedLoginAttempts: authState.failedLoginAttempts,
            mfaEnabled: authState.mfaEnabled,
            googleSsoEnabled: authState.googleSsoEnabled,
          },
        });

        if (googleSsoChanged) {
          await writeAuditLog({
            actorUserId: request.actor.userId,
            actorEmail: request.actor.email,
            action: 'admin.user.google_sso_updated',
            entityType: 'user',
            entityId: user.id,
            ipAddress: request.ip,
            beforeValues: { googleSsoEnabled: before.googleSsoEnabled },
            afterValues: { googleSsoEnabled: authState.googleSsoEnabled },
          });
        }

        return {
          user: {
            ...user,
            status: authState.status,
            mfaEnabled: Boolean(authState.mfaEnabled && authState.mfaSecretEncrypted),
            failedLoginAttempts: authState.failedLoginAttempts,
            googleSsoEnabled: Boolean(authState.googleSsoEnabled),
            googleLinked: Boolean(authState.googleSub),
            mustChangePassword: Boolean(authState.mustChangePassword),
            hasLocalPassword: Boolean(authState.passwordHash),
          },
        };
      }

      if (!isValidUuid(id)) {
        return reply.status(404).send({ error: 'UserNotFound' });
      }
      const db = getDb();
      const [existing] = await db.select().from(users).where(eq(users.id, id)).limit(1);
      if (!existing) return reply.status(404).send({ error: 'UserNotFound' });

      const nextStatus =
        d.unlock || d.status === 'active'
          ? 'active'
          : d.status !== undefined
            ? d.status
            : existing.status;

      const nextFailedAttempts =
        d.unlock || d.status === 'active' ? 0 : existing.failedLoginAttempts;

      const nextSubId =
        d.subCompanyId === undefined
          ? existing.subCompanyId
          : d.subCompanyId === null
            ? null
            : isValidUuid(d.subCompanyId)
              ? d.subCompanyId
              : null;

      const nextGoogleSsoEnabled =
        d.googleSsoEnabled !== undefined ? d.googleSsoEnabled : existing.googleSsoEnabled;
      const googleSsoChanged =
        d.googleSsoEnabled !== undefined && d.googleSsoEnabled !== existing.googleSsoEnabled;

      const updated = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(users)
          .set({
            role: d.role ?? existing.role,
            status: nextStatus,
            failedLoginAttempts: nextFailedAttempts,
            approvalLimitCents:
              d.approvalLimitCents !== undefined
                ? d.approvalLimitCents
                : existing.approvalLimitCents,
            subCompanyId: nextSubId,
            mfaEnabled: d.resetMfa ? false : existing.mfaEnabled,
            mfaSecretEncrypted: d.resetMfa ? null : existing.mfaSecretEncrypted,
            googleSsoEnabled: nextGoogleSsoEnabled,
            updatedAt: new Date(),
          })
          .where(eq(users.id, existing.id))
          .returning();

        if (nextStatus !== 'active') {
          await tx
            .update(sessions)
            .set({ revokedAt: new Date() })
            .where(and(eq(sessions.userId, existing.id), isNull(sessions.revokedAt)));
        }

        return row!;
      });

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'USER_UPDATED',
        entityType: 'user',
        entityId: updated.id,
        ipAddress: request.ip,
        beforeValues: {
          role: existing.role,
          status: existing.status,
          approvalLimitCents: existing.approvalLimitCents,
          failedLoginAttempts: existing.failedLoginAttempts,
          googleSsoEnabled: existing.googleSsoEnabled,
        },
        afterValues: {
          role: updated.role,
          status: updated.status,
          approvalLimitCents: updated.approvalLimitCents,
          failedLoginAttempts: updated.failedLoginAttempts,
          googleSsoEnabled: updated.googleSsoEnabled,
        },
      });

      if (googleSsoChanged) {
        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'admin.user.google_sso_updated',
          entityType: 'user',
          entityId: updated.id,
          ipAddress: request.ip,
          beforeValues: { googleSsoEnabled: existing.googleSsoEnabled },
          afterValues: { googleSsoEnabled: updated.googleSsoEnabled },
        });
      }

      return {
        user: {
          id: updated.id,
          email: updated.email,
          fullName: updated.fullName,
          role: updated.role,
          subCompanyId: updated.subCompanyId,
          status: updated.status,
          mfaEnabled: Boolean(updated.mfaEnabled && updated.mfaSecretEncrypted),
          approvalLimitCents: updated.approvalLimitCents,
          failedLoginAttempts: updated.failedLoginAttempts,
          googleSsoEnabled: Boolean(updated.googleSsoEnabled),
          googleLinked: Boolean(updated.googleSub),
          mustChangePassword: Boolean(updated.mustChangePassword),
          hasLocalPassword: Boolean(updated.passwordHash),
          lastLoginAt: updated.lastLoginAt ? updated.lastLoginAt.toISOString() : null,
        },
      };
    }
  );

  app.post(
    '/api/admin/users/:id/reset-password',
    {
      preHandler: [requirePermission('users:manage')],
      schema: {
        tags: ['Admin'],
        summary: 'Admin-initiated temporary password reset with forced password change',
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const minLen = await getMinPasswordLength();
      const temporaryPassword = generateTemporaryPassword(Math.max(16, minLen));
      const newHash = await hashPassword(temporaryPassword);

      if (isUsingDemoStore()) {
        const user = demoStore.users.find((u) => u.id === id);
        if (!user) return reply.status(404).send({ error: 'UserNotFound' });
        const authState = (await getOrInitDemoAuthState(user.id))!;

        authState.passwordHash = newHash;
        authState.mustChangePassword = true;
        authState.failedLoginAttempts = 0;
        invalidateUserDemoPasswordResetTokens(user.id);
        revokeUserDemoSessions(user.id);

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'admin.user.password_reset',
          entityType: 'user',
          entityId: user.id,
          ipAddress: request.ip,
          afterValues: { targetEmail: user.email, mustChangePassword: true },
        });

        return {
          userId: user.id,
          temporaryPassword,
          mustChangePassword: true,
        };
      }

      if (!isValidUuid(id)) {
        return reply.status(404).send({ error: 'UserNotFound' });
      }
      const db = getDb();
      const [existing] = await db
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.id, id))
        .limit(1);
      if (!existing) return reply.status(404).send({ error: 'UserNotFound' });

      const now = new Date();
      await db.transaction(async (tx) => {
        await tx
          .update(users)
          .set({
            passwordHash: newHash,
            mustChangePassword: true,
            failedLoginAttempts: 0,
            updatedAt: now,
          })
          .where(eq(users.id, existing.id));

        await tx
          .update(passwordResetTokens)
          .set({ usedAt: now })
          .where(and(eq(passwordResetTokens.userId, existing.id), isNull(passwordResetTokens.usedAt)));

        await tx
          .update(sessions)
          .set({ revokedAt: now })
          .where(and(eq(sessions.userId, existing.id), isNull(sessions.revokedAt)));
      });

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'admin.user.password_reset',
        entityType: 'user',
        entityId: existing.id,
        ipAddress: request.ip,
        afterValues: { targetEmail: existing.email, mustChangePassword: true },
      });

      return {
        userId: existing.id,
        temporaryPassword,
        mustChangePassword: true,
      };
    }
  );

  app.post(
    '/api/admin/users/google-allowlist',
    {
      preHandler: [requirePermission('users:manage')],
      schema: {
        tags: ['Admin'],
        summary: 'Bulk allowlist emails for Google SSO (optionally creating Google-only users)',
      },
    },
    async (request, reply) => {
      const parsed = googleAllowlistSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }

      const d = parsed.data;
      const defaultRole: UserRole = d.defaultRole ?? 'homeowner';
      const createMissing = Boolean(d.createMissing);

      const seen = new Set<string>();
      const validEmails: string[] = [];
      const skipped: string[] = [];

      for (const raw of d.emails) {
        const normalized = raw.trim().toLowerCase();
        if (!normalized || seen.has(normalized)) continue;
        seen.add(normalized);
        if (!SIMPLE_EMAIL_REGEX.test(normalized) || normalized.length > 200) {
          skipped.push(normalized);
          continue;
        }
        validEmails.push(normalized);
      }

      let enabledCount = 0;
      let createdCount = 0;
      let alreadyEnabledCount = 0;

      if (createMissing && defaultRole === 'subcontractor' && !d.subCompanyId) {
        return reply.status(400).send({
          error: 'SubcontractorRequired',
          message: 'A subcontractor company must be selected when creating subcontractor accounts.',
        });
      }

      if (isUsingDemoStore()) {
        const subId =
          defaultRole === 'subcontractor' && d.subCompanyId ? d.subCompanyId : null;

        for (const email of validEmails) {
          const aliasMatch = demoStore.userEmailAliases.find(
            (a) => a.email.toLowerCase() === email
          );
          const existing =
            demoStore.users.find((u) => u.email.toLowerCase() === email) ??
            (aliasMatch ? demoStore.users.find((u) => u.id === aliasMatch.userId) : undefined);
          if (existing) {
            const authState = (await getOrInitDemoAuthState(existing.id))!;
            if (authState.googleSsoEnabled) {
              alreadyEnabledCount += 1;
            } else {
              authState.googleSsoEnabled = true;
              enabledCount += 1;
            }
          } else if (createMissing) {
            const id = `usr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
            const newUser = {
              id,
              email,
              fullName: deriveFullNameFromEmail(email),
              role: defaultRole,
              subCompanyId: subId,
              status: 'active' as const,
              approvalLimitCents: null,
              lastLoginAt: '',
            };
            demoStore.users.unshift(newUser);
            setDemoAuthState(id, {
              userId: id,
              passwordHash: '',
              mfaEnabled: false,
              mfaSecretEncrypted: null,
              failedLoginAttempts: 0,
              status: 'active',
              googleSsoEnabled: true,
              googleSub: null,
              mustChangePassword: false,
            });
            createdCount += 1;
          } else {
            skipped.push(email);
          }
        }

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'admin.google_allowlist_bulk_updated',
          entityType: 'user',
          entityId: 'google-allowlist',
          ipAddress: request.ip,
          afterValues: {
            enabledCount,
            createdCount,
            alreadyEnabledCount,
            skippedCount: skipped.length,
            defaultRole,
            createMissing,
          },
        });

        return { enabledCount, createdCount, alreadyEnabledCount, skipped };
      }

      const db = getDb();
      let validSubId: string | null = null;
      if (createMissing && defaultRole === 'subcontractor' && d.subCompanyId) {
        if (!isValidUuid(d.subCompanyId)) {
          return reply.status(400).send({ error: 'InvalidSubcontractorId' });
        }
        const [subRow] = await db
          .select({ id: subCompanies.id })
          .from(subCompanies)
          .where(eq(subCompanies.id, d.subCompanyId))
          .limit(1);
        if (!subRow) {
          return reply.status(404).send({ error: 'SubcontractorNotFound' });
        }
        validSubId = subRow.id;
      }

      const now = new Date();
      await db.transaction(async (tx) => {
        for (const email of validEmails) {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${email}))`);
          let [existing] = await tx
            .select({ id: users.id, googleSsoEnabled: users.googleSsoEnabled })
            .from(users)
            .where(sql`lower(${users.email}) = ${email}`)
            .limit(1);
          if (!existing) {
            const [aliasHit] = await tx
              .select({ userId: userEmailAliases.userId })
              .from(userEmailAliases)
              .where(sql`lower(${userEmailAliases.email}) = ${email}`)
              .limit(1);
            if (aliasHit) {
              [existing] = await tx
                .select({ id: users.id, googleSsoEnabled: users.googleSsoEnabled })
                .from(users)
                .where(eq(users.id, aliasHit.userId))
                .limit(1);
            }
          }

          if (existing) {
            if (existing.googleSsoEnabled) {
              alreadyEnabledCount += 1;
            } else {
              await tx
                .update(users)
                .set({ googleSsoEnabled: true, updatedAt: now })
                .where(eq(users.id, existing.id));
              enabledCount += 1;
            }
          } else if (createMissing) {
            try {
              await tx.insert(users).values({
                email,
                fullName: deriveFullNameFromEmail(email),
                role: defaultRole,
                subCompanyId: validSubId,
                passwordHash: null,
                mfaEnabled: false,
                approvalLimitCents: null,
                status: 'active',
                googleSsoEnabled: true,
                mustChangePassword: false,
                failedLoginAttempts: 0,
              });
              createdCount += 1;
            } catch (err) {
              if (isPgUniqueViolation(err)) {
                alreadyEnabledCount += 1;
              } else {
                throw err;
              }
            }
          } else {
            skipped.push(email);
          }
        }
      });

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'admin.google_allowlist_bulk_updated',
        entityType: 'user',
        entityId: 'google-allowlist',
        ipAddress: request.ip,
        afterValues: {
          enabledCount,
          createdCount,
          alreadyEnabledCount,
          skippedCount: skipped.length,
          defaultRole,
          createMissing,
        },
      });

      return { enabledCount, createdCount, alreadyEnabledCount, skipped };
    }
  );

  app.get(
    '/api/admin/google-access-requests',
    {
      preHandler: [requirePermission('users:manage')],
      schema: { tags: ['Admin'], summary: 'List pending and recent Google SSO access requests' },
    },
    async () => {
      if (isUsingDemoStore()) {
        const list = listDemoGoogleAccessRequests().map(formatDemoGoogleAccessRequest);
        return {
          requests: list,
          pendingCount: list.filter((r) => r.status === 'pending').length,
        };
      }

      const db = getDb();
      const rows = await db
        .select()
        .from(googleAccessRequests)
        .orderBy(desc(googleAccessRequests.lastAttemptAt))
        .limit(100);
      const list = rows.map(formatPgGoogleAccessRequest);
      return {
        requests: list,
        pendingCount: list.filter((r) => r.status === 'pending').length,
      };
    }
  );

  app.post(
    '/api/admin/google-access-requests/:id/approve',
    {
      preHandler: [requirePermission('users:manage')],
      schema: {
        tags: ['Admin'],
        summary: 'Approve a pending Google sign-in request and grant Google SSO access',
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = approveGoogleAccessRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;
      const now = Date.now();

      if (isUsingDemoStore()) {
        const accessReq = getDemoGoogleAccessRequestById(id);
        if (!accessReq) {
          return reply.status(404).send({ error: 'GoogleAccessRequestNotFound' });
        }

        const emailNormalized = accessReq.email.trim().toLowerCase();
        const primaryMatch = demoStore.users.find((u) => u.email.toLowerCase() === emailNormalized);
        const aliasHit = primaryMatch
          ? undefined
          : demoStore.userEmailAliases.find((a) => a.email.toLowerCase() === emailNormalized);
        let targetUser =
          primaryMatch ??
          (aliasHit ? demoStore.users.find((u) => u.id === aliasHit.userId) : undefined);

        if (targetUser) {
          const authState = (await getOrInitDemoAuthState(targetUser.id))!;
          if (authState.status === 'disabled' || targetUser.status === 'disabled') {
            return reply.status(409).send({
              error: 'AccountDisabled',
              message: 'User account is disabled. Reactivate the user explicitly before approving Google Sign-In.',
            });
          }

          if (accessReq.googleSub) {
            const subCollisionInAliases = demoStore.userEmailAliases.some(
              (a) => a.id !== aliasHit?.id && a.googleSub === accessReq.googleSub
            );
            let subCollisionInUsers = false;
            for (const other of demoStore.users) {
              if (!aliasHit && other.id === targetUser.id) continue;
              const otherState = await getOrInitDemoAuthState(other.id);
              if (otherState?.googleSub === accessReq.googleSub) {
                subCollisionInUsers = true;
                break;
              }
            }
            if (
              subCollisionInAliases ||
              subCollisionInUsers ||
              (aliasHit && aliasHit.googleSub && aliasHit.googleSub !== accessReq.googleSub) ||
              (!aliasHit && authState.googleSub && authState.googleSub !== accessReq.googleSub)
            ) {
              return reply.status(409).send({
                error: 'GoogleSubConflict',
                message: 'This Google account is already linked to another identity.',
              });
            }
          }

          accessReq.status = 'approved';
          accessReq.reviewedByUserId = request.actor.userId;
          accessReq.reviewedAt = now;

          if (d?.role) {
            targetUser.role = d.role;
            targetUser.subCompanyId =
              d.role === 'subcontractor' && d.subCompanyId ? d.subCompanyId : null;
          }
          targetUser.status = 'active';
          authState.status = 'active';
          authState.failedLoginAttempts = 0;
          authState.googleSsoEnabled = true;

          if (accessReq.googleSub) {
            if (aliasHit) {
              if (!aliasHit.googleSub) aliasHit.googleSub = accessReq.googleSub;
            } else if (!authState.googleSub) {
              authState.googleSub = accessReq.googleSub;
            }
          }

          const userAliases = demoStore.userEmailAliases
            .filter((a) => a.userId === targetUser!.id)
            .map((a) => ({ id: a.id, email: a.email, createdAt: a.createdAt }));

          await writeAuditLog({
            actorUserId: request.actor.userId,
            actorEmail: request.actor.email,
            action: 'admin.google_access_request_approved',
            entityType: 'google_access_request',
            entityId: accessReq.id,
            ipAddress: request.ip,
            afterValues: {
              email: emailNormalized,
              userId: targetUser.id,
              role: targetUser.role,
              ...(aliasHit ? { aliasId: aliasHit.id } : {}),
            },
          });

          return {
            request: formatDemoGoogleAccessRequest(accessReq),
            user: {
              ...targetUser,
              status: authState.status,
              mfaEnabled: Boolean(authState.mfaEnabled && authState.mfaSecretEncrypted),
              failedLoginAttempts: authState.failedLoginAttempts,
              googleSsoEnabled: true,
              googleLinked: Boolean(authState.googleSub),
              mustChangePassword: Boolean(authState.mustChangePassword),
              hasLocalPassword: Boolean(authState.passwordHash),
              emailAliases: userAliases,
            },
          };
        }

        accessReq.status = 'approved';
        accessReq.reviewedByUserId = request.actor.userId;
        accessReq.reviewedAt = now;

        if (accessReq.googleSub) {
          const subCollision =
            demoStore.userEmailAliases.some((a) => a.googleSub === accessReq.googleSub) ||
            (await (async () => {
              for (const other of demoStore.users) {
                const st = await getOrInitDemoAuthState(other.id);
                if (st?.googleSub === accessReq.googleSub) return true;
              }
              return false;
            })());
          if (subCollision) {
            return reply.status(409).send({
              error: 'GoogleSubConflict',
              message: 'This Google account is already linked to another user.',
            });
          }
        }

        const role: UserRole = d?.role ?? 'homeowner';
        const subCompanyId =
          role === 'subcontractor' && d?.subCompanyId ? d.subCompanyId : null;
        const userId = `usr-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        targetUser = {
          id: userId,
          email: emailNormalized,
          fullName: accessReq.fullName?.trim() || deriveFullNameFromEmail(emailNormalized),
          role,
          subCompanyId,
          status: 'active',
          approvalLimitCents: null,
          lastLoginAt: '',
        };
        demoStore.users.unshift(targetUser);
        setDemoAuthState(userId, {
          userId,
          passwordHash: '',
          mfaEnabled: false,
          mfaSecretEncrypted: null,
          failedLoginAttempts: 0,
          status: 'active',
          googleSsoEnabled: true,
          googleSub: accessReq.googleSub ?? null,
          mustChangePassword: false,
        });

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'admin.google_access_request_approved',
          entityType: 'google_access_request',
          entityId: accessReq.id,
          ipAddress: request.ip,
          afterValues: { email: emailNormalized, userId: targetUser.id, role, createdUser: true },
        });

        return {
          request: formatDemoGoogleAccessRequest(accessReq),
          user: {
            ...targetUser,
            mfaEnabled: false,
            failedLoginAttempts: 0,
            googleSsoEnabled: true,
            googleLinked: Boolean(accessReq.googleSub),
            mustChangePassword: false,
            hasLocalPassword: false,
          },
        };
      }

      if (!isValidUuid(id)) {
        return reply.status(404).send({ error: 'GoogleAccessRequestNotFound' });
      }

      const db = getDb();
      const [accessReq] = await db
        .select()
        .from(googleAccessRequests)
        .where(eq(googleAccessRequests.id, id))
        .limit(1);

      if (!accessReq) {
        return reply.status(404).send({ error: 'GoogleAccessRequestNotFound' });
      }

      const emailNormalized = accessReq.email.trim().toLowerCase();
      const chosenRole: UserRole | undefined = d?.role;

      let validSubId: string | null = null;
      if (d?.subCompanyId && (chosenRole === 'subcontractor' || !chosenRole)) {
        if (!isValidUuid(d.subCompanyId)) {
          return reply.status(400).send({ error: 'InvalidSubcontractorId' });
        }
        const [subRow] = await db
          .select({ id: subCompanies.id })
          .from(subCompanies)
          .where(eq(subCompanies.id, d.subCompanyId))
          .limit(1);
        if (!subRow) {
          return reply.status(404).send({ error: 'SubcontractorNotFound' });
        }
        validSubId = subRow.id;
      }

      const nowDate = new Date(now);
      let txResult: {
        updatedReq: typeof googleAccessRequests.$inferSelect;
        targetUser: typeof users.$inferSelect;
        aliases: Array<{ id: string; email: string; createdAt: string }>;
      };
      try {
        txResult = await db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${emailNormalized}))`);

          let [existingUser] = await tx
            .select()
            .from(users)
            .where(sql`lower(${users.email}) = ${emailNormalized}`)
            .limit(1);
          let matchedAliasRow: typeof userEmailAliases.$inferSelect | undefined;
          if (!existingUser) {
            const [aliasHit] = await tx
              .select()
              .from(userEmailAliases)
              .where(sql`lower(${userEmailAliases.email}) = ${emailNormalized}`)
              .limit(1);
            if (aliasHit) {
              matchedAliasRow = aliasHit;
              [existingUser] = await tx
                .select()
                .from(users)
                .where(eq(users.id, aliasHit.userId))
                .limit(1);
            }
          }

          let userRow: typeof users.$inferSelect;
          if (existingUser) {
            if (existingUser.status === 'disabled') {
              throw new AdminRouteError(
                409,
                'AccountDisabled',
                'User account is disabled. Reactivate the user explicitly before approving Google Sign-In.'
              );
            }

            if (accessReq.googleSub) {
              const targetConflict = matchedAliasRow
                ? Boolean(matchedAliasRow.googleSub && matchedAliasRow.googleSub !== accessReq.googleSub)
                : Boolean(existingUser.googleSub && existingUser.googleSub !== accessReq.googleSub);
              if (targetConflict) {
                throw new AdminRouteError(
                  409,
                  'GoogleSubConflict',
                  'This Google account is already linked to another identity.'
                );
              }
            }

            const nextRole = chosenRole ?? (existingUser.role as UserRole);
            const nextSubId =
              nextRole === 'subcontractor'
                ? validSubId ?? existingUser.subCompanyId
                : chosenRole
                  ? null
                  : existingUser.subCompanyId;

            if (matchedAliasRow) {
              if (accessReq.googleSub && !matchedAliasRow.googleSub) {
                await tx
                  .update(userEmailAliases)
                  .set({ googleSub: accessReq.googleSub })
                  .where(and(eq(userEmailAliases.id, matchedAliasRow.id), isNull(userEmailAliases.googleSub)));
              }
              const [updated] = await tx
                .update(users)
                .set({
                  role: nextRole,
                  subCompanyId: nextSubId,
                  status: 'active',
                  failedLoginAttempts: 0,
                  googleSsoEnabled: true,
                  updatedAt: nowDate,
                })
                .where(eq(users.id, existingUser.id))
                .returning();
              userRow = updated!;
            } else {
              const [updated] = await tx
                .update(users)
                .set({
                  role: nextRole,
                  subCompanyId: nextSubId,
                  status: 'active',
                  failedLoginAttempts: 0,
                  googleSsoEnabled: true,
                  googleSub: existingUser.googleSub ?? accessReq.googleSub ?? null,
                  updatedAt: nowDate,
                })
                .where(eq(users.id, existingUser.id))
                .returning();
              userRow = updated!;
            }
          } else {
            const finalRole: UserRole = chosenRole ?? 'homeowner';
            const [inserted] = await tx
              .insert(users)
              .values({
                email: emailNormalized,
                fullName: accessReq.fullName?.trim() || deriveFullNameFromEmail(emailNormalized),
                role: finalRole,
                subCompanyId: finalRole === 'subcontractor' ? validSubId : null,
                passwordHash: null,
                mfaEnabled: false,
                approvalLimitCents: null,
                status: 'active',
                googleSsoEnabled: true,
                googleSub: accessReq.googleSub ?? null,
                mustChangePassword: false,
                failedLoginAttempts: 0,
              })
              .returning();
            userRow = inserted!;
          }

          const [reqRow] = await tx
            .update(googleAccessRequests)
            .set({
              status: 'approved',
              reviewedByUserId: isValidUuid(request.actor.userId) ? request.actor.userId : null,
              reviewedAt: nowDate,
            })
            .where(eq(googleAccessRequests.id, accessReq.id))
            .returning();

          const userAliases = await tx
            .select({
              id: userEmailAliases.id,
              email: userEmailAliases.email,
              createdAt: userEmailAliases.createdAt,
            })
            .from(userEmailAliases)
            .where(eq(userEmailAliases.userId, userRow.id))
            .orderBy(asc(userEmailAliases.createdAt));

          return {
            updatedReq: reqRow!,
            targetUser: userRow,
            aliases: userAliases.map((a) => ({
              id: a.id,
              email: a.email,
              createdAt: a.createdAt.toISOString(),
            })),
          };
        });
      } catch (err) {
        if (err instanceof AdminRouteError) {
          return reply.status(err.statusCode).send({ error: err.errorCode, message: err.message });
        }
        if (isPgUniqueViolation(err)) {
          return reply.status(409).send({
            error: 'GoogleSubConflict',
            message: 'Email or Google account is already linked to another user.',
          });
        }
        throw err;
      }

      const { updatedReq, targetUser, aliases } = txResult;

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'admin.google_access_request_approved',
        entityType: 'google_access_request',
        entityId: updatedReq.id,
        ipAddress: request.ip,
        afterValues: { email: emailNormalized, userId: targetUser.id, role: targetUser.role },
      });

      return {
        request: formatPgGoogleAccessRequest(updatedReq),
        user: {
          id: targetUser.id,
          email: targetUser.email,
          fullName: targetUser.fullName,
          role: targetUser.role,
          subCompanyId: targetUser.subCompanyId,
          status: targetUser.status,
          mfaEnabled: Boolean(targetUser.mfaEnabled && targetUser.mfaSecretEncrypted),
          approvalLimitCents: targetUser.approvalLimitCents,
          failedLoginAttempts: targetUser.failedLoginAttempts,
          googleSsoEnabled: Boolean(targetUser.googleSsoEnabled),
          googleLinked: Boolean(targetUser.googleSub),
          mustChangePassword: Boolean(targetUser.mustChangePassword),
          hasLocalPassword: Boolean(targetUser.passwordHash),
          lastLoginAt: targetUser.lastLoginAt ? targetUser.lastLoginAt.toISOString() : null,
          emailAliases: aliases,
        },
      };
    }
  );

  app.post(
    '/api/admin/google-access-requests/:id/dismiss',
    {
      preHandler: [requirePermission('users:manage')],
      schema: {
        tags: ['Admin'],
        summary: 'Dismiss a pending Google sign-in access request',
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const now = Date.now();

      if (isUsingDemoStore()) {
        const accessReq = getDemoGoogleAccessRequestById(id);
        if (!accessReq) {
          return reply.status(404).send({ error: 'GoogleAccessRequestNotFound' });
        }
        accessReq.status = 'dismissed' as GoogleAccessRequestStatus;
        accessReq.reviewedByUserId = request.actor.userId;
        accessReq.reviewedAt = now;

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'admin.google_access_request_dismissed',
          entityType: 'google_access_request',
          entityId: accessReq.id,
          ipAddress: request.ip,
          afterValues: { email: accessReq.email },
        });

        return { request: formatDemoGoogleAccessRequest(accessReq) };
      }

      if (!isValidUuid(id)) {
        return reply.status(404).send({ error: 'GoogleAccessRequestNotFound' });
      }
      const db = getDb();
      const [updatedReq] = await db
        .update(googleAccessRequests)
        .set({
          status: 'dismissed',
          reviewedByUserId: isValidUuid(request.actor.userId) ? request.actor.userId : null,
          reviewedAt: new Date(now),
        })
        .where(eq(googleAccessRequests.id, id))
        .returning();

      if (!updatedReq) {
        return reply.status(404).send({ error: 'GoogleAccessRequestNotFound' });
      }

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'admin.google_access_request_dismissed',
        entityType: 'google_access_request',
        entityId: updatedReq.id,
        ipAddress: request.ip,
        afterValues: { email: updatedReq.email },
      });

      return { request: formatPgGoogleAccessRequest(updatedReq) };
    }
  );

  app.get(
    '/api/admin/audit-logs',
    {
      preHandler: [requirePermission('audit_log:view')],
      schema: { tags: ['Admin'] },
    },
    async () => {
      if (isUsingDemoStore()) {
        return { auditLogs: demoStore.auditLogs };
      }

      const db = getDb();
      const rows = await db
        .select()
        .from(auditLogs)
        .orderBy(desc(auditLogs.createdAt))
        .limit(200);

      return {
        auditLogs: rows.map((r) => ({
          id: r.id,
          actorUserId: r.actorUserId,
          actorEmail: r.actorEmail ?? 'system@interstatehomes.com',
          action: r.action,
          entityType: r.entityType,
          entityId: r.entityId,
          homeId: r.homeId,
          ipAddress: r.ipAddress ?? '',
          beforeValues: r.beforeValues,
          afterValues: r.afterValues,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    }
  );

  app.post(
    '/api/admin/warehouse/refresh',
    {
      preHandler: [requirePermission('settings:manage')],
      schema: {
        tags: ['Admin'],
        summary: 'Admin-only manual refresh of warehouse dimension and fact tables',
      },
    },
    async (request, reply) => {
      if (isUsingDemoStore()) {
        const factEstimatesCount = Array.from(demoStore.estimates.values()).reduce(
          (sum, e) => sum + e.lines.length,
          0
        );
        const tables = {
          dimHomes: demoStore.homes.length,
          dimSubcontractors: demoStore.subcontractors.length,
          factEstimates: factEstimatesCount,
          factQuotes: demoStore.quotes.length,
          factPurchaseOrders: demoStore.purchaseOrders.length,
          factBudgets: demoStore.jobCostBudgets.length,
        };
        const rowsWritten = Object.values(tables).reduce((a, b) => a + b, 0);
        const runId = `wh-demo-${Date.now().toString(36)}`;

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'WAREHOUSE_REFRESHED',
          entityType: 'warehouse_refresh_run',
          entityId: runId,
          ipAddress: request.ip,
          afterValues: { mode: 'demo', rowsWritten, tables },
        });

        return {
          ok: true,
          mode: 'demo',
          runId,
          status: 'succeeded',
          rowsWritten,
          tables,
          finishedAt: new Date().toISOString(),
        };
      }

      const db = getDb();
      const startedAt = new Date();
      const [run] = await db
        .insert(warehouseRefreshRuns)
        .values({
          triggerType: 'manual',
          status: 'running',
          rowsWritten: 0,
          startedAt,
        })
        .returning();

      try {
        const snapshotDate = startedAt.toISOString().slice(0, 10);
        const now = new Date();

        const tables = await db.transaction(async (tx) => {
          const [homeRows, subRows, estRows, lineRows, quoteRows, poRows, budgetRows] =
            await Promise.all([
              tx.select().from(homes),
              tx.select().from(subCompanies),
              tx.select().from(estimates),
              tx.select().from(estimateLines),
              tx.select().from(quotes),
              tx.select().from(purchaseOrders),
              tx.select().from(jobCostBudgets),
            ]);

          const estMap = new Map(estRows.map((e) => [e.id, e]));

          // 1. dim_homes
          await tx.delete(dimHomes);
          if (homeRows.length > 0) {
            await tx.insert(dimHomes).values(
              homeRows.map((h) => ({
                homeId: h.id,
                homeCode: h.homeCode,
                subdivisionCode: h.subdivisionCode,
                planName: h.planName,
                finishedSqFt: h.finishedSqFt,
                stage: h.stage,
                refreshedAt: now,
              }))
            );
          }

          // 2. dim_subcontractors
          await tx.delete(dimSubcontractors);
          if (subRows.length > 0) {
            await tx.insert(dimSubcontractors).values(
              subRows.map((s) => ({
                subCompanyId: s.id,
                legalName: s.legalName,
                companyType: s.companyType,
                status: s.status,
                refreshedAt: now,
              }))
            );
          }

          // 3. fact_estimates (idempotent per snapshotDate)
          await tx.delete(factEstimates).where(eq(factEstimates.snapshotDate, snapshotDate));
          const factEstValues = lineRows
            .map((l) => {
              const est = estMap.get(l.estimateId);
              if (!est) return null;
              return {
                homeId: est.homeId,
                estimateId: est.id,
                versionNumber: est.versionNumber,
                costCode: l.costCode,
                estimatedCents: l.extendedCents,
                snapshotDate,
              };
            })
            .filter((v): v is NonNullable<typeof v> => v !== null);
          if (factEstValues.length > 0) {
            await tx.insert(factEstimates).values(factEstValues);
          }

          // 4. fact_quotes (idempotent per snapshotDate)
          await tx.delete(factQuotes).where(eq(factQuotes.snapshotDate, snapshotDate));
          if (quoteRows.length > 0) {
            await tx.insert(factQuotes).values(
              quoteRows.map((q) => ({
                quoteId: q.id,
                homeId: q.homeId,
                subCompanyId: q.subCompanyId,
                costCode: q.costCode,
                status: q.status,
                quotedTotalCents: q.quotedTotalCents,
                snapshotDate,
              }))
            );
          }

          // 5. fact_purchase_orders (idempotent per snapshotDate)
          await tx
            .delete(factPurchaseOrders)
            .where(eq(factPurchaseOrders.snapshotDate, snapshotDate));
          if (poRows.length > 0) {
            await tx.insert(factPurchaseOrders).values(
              poRows.map((p) => ({
                poId: p.id,
                poNumber: p.poNumber,
                homeId: p.homeId,
                subCompanyId: p.subCompanyId,
                costCode: p.costCode,
                poType: p.poType,
                totalCents: p.totalCents,
                status: p.status,
                snapshotDate,
              }))
            );
          }

          // 6. fact_budgets
          await tx.delete(factBudgets);
          if (budgetRows.length > 0) {
            await tx.insert(factBudgets).values(
              budgetRows.map((b) => ({
                homeId: b.homeId,
                homeCode: b.homeCode,
                costCode: b.costCode,
                budgetCents: b.budgetCents,
                estimateVersion: b.estimateVersion,
                loadedAt: b.loadedAt,
              }))
            );
          }

          return {
            dimHomes: homeRows.length,
            dimSubcontractors: subRows.length,
            factEstimates: factEstValues.length,
            factQuotes: quoteRows.length,
            factPurchaseOrders: poRows.length,
            factBudgets: budgetRows.length,
          };
        });

        const rowsWritten = Object.values(tables).reduce((a, b) => a + b, 0);
        const finishedAt = new Date();

        await db
          .update(warehouseRefreshRuns)
          .set({
            status: 'succeeded',
            rowsWritten,
            finishedAt,
          })
          .where(eq(warehouseRefreshRuns.id, run!.id));

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'WAREHOUSE_REFRESHED',
          entityType: 'warehouse_refresh_run',
          entityId: run!.id,
          ipAddress: request.ip,
          afterValues: { mode: 'postgres', rowsWritten, tables },
        });

        return {
          ok: true,
          mode: 'postgres',
          runId: run!.id,
          status: 'succeeded',
          rowsWritten,
          tables,
          finishedAt: finishedAt.toISOString(),
        };
      } catch {
        await db
          .update(warehouseRefreshRuns)
          .set({ status: 'failed', finishedAt: new Date() })
          .where(eq(warehouseRefreshRuns.id, run!.id));
        return reply.status(500).send({
          error: 'WarehouseRefreshFailed',
          message: 'Warehouse refresh failed. Check server logs for details.',
          runId: run!.id,
        });
      }
    }
  );
}
