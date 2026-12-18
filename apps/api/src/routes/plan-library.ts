import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  COST_CODE_MAP,
  DEFAULT_SYSTEM_SETTINGS,
  canAccess,
  createPlanLibrarySchema,
  extractPlanSpecsRequestSchema,
  planLibraryUploadUrlSchema,
  replacePlanLibraryQuantitiesSchema,
  updatePlanLibrarySchema,
  type HomeTakeoffMetrics,
  type PlanLibraryItemDTO,
  type PlanLibraryQuantityDTO,
} from '@interstate/shared';
import {
  demoStore,
  type DemoPlanLibraryItem,
  type DemoPlanLibraryQuantity,
} from '../data/demo-store.js';
import { getDb } from '../db/client.js';
import { costCodes, planLibrary, planLibraryQuantities, systemSettings } from '../db/schema/index.js';
import { isUsingDemoStore, requirePermission } from '../security/auth-plugin.js';
import { isValidUuid, writeAuditLog } from '../security/audit.js';
import { extractPlanSpecsFromBuffer } from '../services/plan-extract.js';
import {
  StorageObjectTooLargeError,
  downloadBufferFromStorage,
  getPresignedDownloadUrl,
  getPresignedUploadUrl,
  hasValidStorageKeyPrefix,
  isSafeStorageKey,
  sanitizeFileName,
  validateAllowedMimeType,
  validateUploadSize,
} from '../services/storage.js';

const MAX_EXTRACT_BYTES = 20 * 1024 * 1024; // 20 MB

function normalizeMimeType(mime: string): string {
  return mime.split(';')[0]?.trim().toLowerCase() ?? mime.trim().toLowerCase();
}

function normalizeOptionalText(val: string | null | undefined): string | null | undefined {
  if (val === undefined) return undefined;
  if (val === null) return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeTakeoffMetrics(
  val: HomeTakeoffMetrics | null | undefined
): HomeTakeoffMetrics | null | undefined {
  if (val === undefined) return undefined;
  if (val === null || Object.keys(val).length === 0) return null;
  return val;
}

export function serializeDemoPlan(p: DemoPlanLibraryItem, quantityCount = 0): PlanLibraryItemDTO {
  return {
    id: p.id,
    planName: p.planName,
    modelName: p.modelName ?? null,
    defaultElevation: p.defaultElevation,
    defaultGarageHanding: p.defaultGarageHanding,
    baseFinishedSqFt: p.baseFinishedSqFt,
    baseGarageSqFt: p.baseGarageSqFt,
    porchSqFt: p.porchSqFt ?? null,
    rearPorchSqFt: p.rearPorchSqFt ?? null,
    bedrooms: p.bedrooms,
    baths: p.baths,
    stories: p.stories,
    plateHeightFt: p.plateHeightFt,
    roofPitch: p.roofPitch,
    exteriorFinishMix: p.exteriorFinishMix,
    defaultTakeoffMetrics: p.defaultTakeoffMetrics ?? null,
    masterPlanFileName: p.masterPlanFileName ?? null,
    masterPlanStorageKey: p.masterPlanStorageKey ?? null,
    masterPlanContentType: p.masterPlanContentType ?? null,
    masterPlanFileSizeBytes: p.masterPlanFileSizeBytes ?? null,
    hasMasterPlanFile: Boolean(p.masterPlanStorageKey),
    quantityCount,
    notes: p.notes ?? null,
    active: p.active,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export function serializeDbPlan(
  p: typeof planLibrary.$inferSelect,
  quantityCount = 0
): PlanLibraryItemDTO {
  return {
    id: p.id,
    planName: p.planName,
    modelName: p.modelName ?? null,
    defaultElevation: p.defaultElevation,
    defaultGarageHanding: p.defaultGarageHanding,
    baseFinishedSqFt: p.baseFinishedSqFt,
    baseGarageSqFt: p.baseGarageSqFt,
    porchSqFt: p.porchSqFt ?? null,
    rearPorchSqFt: p.rearPorchSqFt ?? null,
    bedrooms: p.bedrooms,
    baths: Number(p.baths),
    stories: p.stories,
    plateHeightFt: Number(p.plateHeightFt),
    roofPitch: p.roofPitch,
    exteriorFinishMix: p.exteriorFinishMix,
    defaultTakeoffMetrics: p.defaultTakeoffMetricsJson ?? null,
    masterPlanFileName: p.masterPlanFileName ?? null,
    masterPlanStorageKey: p.masterPlanStorageKey ?? null,
    masterPlanContentType: p.masterPlanContentType ?? null,
    masterPlanFileSizeBytes: p.masterPlanFileSizeBytes ?? null,
    hasMasterPlanFile: Boolean(p.masterPlanStorageKey),
    quantityCount,
    notes: p.notes ?? null,
    active: p.active,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

async function getMaxPlanUploadMb(): Promise<number> {
  if (isUsingDemoStore()) {
    return demoStore.settings.maxPlanUploadMb;
  }
  const db = getDb();
  const [row] = await db
    .select({ maxPlanUploadMb: systemSettings.maxPlanUploadMb })
    .from(systemSettings)
    .where(eq(systemSettings.id, 'default'))
    .limit(1);
  return row?.maxPlanUploadMb ?? DEFAULT_SYSTEM_SETTINGS.maxPlanUploadMb;
}

async function requireInternalPlanReader(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  if (!request.actor?.authenticated) {
    return reply.status(401).send({
      error: 'Unauthorized',
      message: 'Authentication required.',
    });
  }
  if (
    !canAccess(request.actor.role, 'plans:intake') &&
    !canAccess(request.actor.role, 'budgets:view')
  ) {
    return reply.status(403).send({
      error: 'Forbidden',
      message: `Role "${request.actor.role}" lacks permission to access the plan library.`,
    });
  }
}

async function validateMasterPlanAttachment(
  reply: FastifyReply,
  input: {
    storageKey: string | null | undefined;
    contentType: string | null | undefined;
    fileSizeBytes: number | null | undefined;
  }
): Promise<{ ok: true; normalizedContentType: string | null } | { ok: false }> {
  const key = input.storageKey?.trim();
  if (!key) {
    return { ok: true, normalizedContentType: input.contentType ? normalizeMimeType(input.contentType) : null };
  }

  if (!hasValidStorageKeyPrefix(key, 'plan-library/')) {
    reply.status(400).send({
      error: 'InvalidStorageKey',
      message: 'Master plan storageKey must start with "plan-library/" and contain no path traversal.',
    });
    return { ok: false };
  }

  const normalizedContentType = input.contentType ? normalizeMimeType(input.contentType) : '';
  if (!normalizedContentType || !validateAllowedMimeType(normalizedContentType)) {
    reply.status(400).send({
      error: 'UnsupportedMediaType',
      message:
        'A valid masterPlanContentType (application/pdf, image/png, image/jpeg, image/webp) is required when masterPlanStorageKey is provided.',
    });
    return { ok: false };
  }

  if (input.fileSizeBytes !== undefined && input.fileSizeBytes !== null) {
    const maxPlanUploadMb = await getMaxPlanUploadMb();
    try {
      validateUploadSize(input.fileSizeBytes, maxPlanUploadMb);
    } catch (err) {
      reply.status(413).send({
        error: 'PayloadTooLarge',
        message: err instanceof Error ? err.message : 'File exceeds maximum upload size.',
      });
      return { ok: false };
    }
  }

  return { ok: true, normalizedContentType };
}

function serializeQuantityRow(
  q: {
    id: string;
    planId: string;
    costCode: string;
    quantity: number | string;
    unit: string;
    sourceNote: string | null;
    updatedAt: string | Date;
  },
  codeMeta?: { name: string; classificationCode: string; classificationName: string; sortOrder: number }
): PlanLibraryQuantityDTO & { _sortOrder: number } {
  const def = COST_CODE_MAP.get(q.costCode);
  return {
    id: q.id,
    planId: q.planId,
    costCode: q.costCode,
    costCodeName: codeMeta?.name ?? def?.name ?? q.costCode,
    classificationCode: codeMeta?.classificationCode ?? def?.classificationCode ?? '',
    classificationName: codeMeta?.classificationName ?? def?.classificationName ?? '',
    quantity: Number(q.quantity),
    unit: q.unit,
    sourceNote: q.sourceNote ?? null,
    updatedAt: typeof q.updatedAt === 'string' ? q.updatedAt : q.updatedAt.toISOString(),
    _sortOrder: codeMeta?.sortOrder ?? def?.sortOrder ?? 9999,
  };
}

function sortAndStripQuantities(
  items: Array<PlanLibraryQuantityDTO & { _sortOrder: number }>
): PlanLibraryQuantityDTO[] {
  return items
    .sort((a, b) => a._sortOrder - b._sortOrder || a.costCode.localeCompare(b.costCode))
    .map(({ _sortOrder: _omit, ...dto }) => dto);
}

export async function registerPlanLibraryRoutes(app: FastifyInstance) {
  app.get(
    '/api/plan-library',
    {
      preHandler: [requireInternalPlanReader],
      schema: { tags: ['Plan Library'], summary: 'List active standard floor plans in the Plan Library' },
    },
    async () => {
      if (isUsingDemoStore()) {
        const countMap = new Map<string, number>();
        for (const q of demoStore.planLibraryQuantities) {
          countMap.set(q.planId, (countMap.get(q.planId) ?? 0) + 1);
        }
        const plans = demoStore.planLibrary
          .filter((p) => p.active)
          .sort((a, b) => a.planName.localeCompare(b.planName))
          .map((p) => serializeDemoPlan(p, countMap.get(p.id) ?? 0));
        return { plans };
      }

      const db = getDb();
      const [rows, qtyCounts] = await Promise.all([
        db
          .select()
          .from(planLibrary)
          .where(eq(planLibrary.active, true))
          .orderBy(asc(planLibrary.planName)),
        db
          .select({
            planId: planLibraryQuantities.planId,
            count: sql<number>`count(*)::int`,
          })
          .from(planLibraryQuantities)
          .groupBy(planLibraryQuantities.planId),
      ]);

      const countMap = new Map(qtyCounts.map((q) => [q.planId, Number(q.count)]));
      return {
        plans: rows.map((r) => serializeDbPlan(r, countMap.get(r.id) ?? 0)),
      };
    }
  );

  app.post(
    '/api/plan-library',
    {
      preHandler: [requirePermission('plans:intake')],
      schema: { tags: ['Plan Library'], summary: 'Create a standard floor plan in the Plan Library' },
    },
    async (request, reply) => {
      const parsed = createPlanLibrarySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;
      const planName = d.planName.trim();
      if (!planName) {
        return reply.status(400).send({ error: 'ValidationError', message: 'planName is required.' });
      }

      const attachmentCheck = await validateMasterPlanAttachment(reply, {
        storageKey: d.masterPlanStorageKey,
        contentType: d.masterPlanContentType,
        fileSizeBytes: d.masterPlanFileSizeBytes,
      });
      if (!attachmentCheck.ok) return;

      const masterPlanStorageKey = normalizeOptionalText(d.masterPlanStorageKey) ?? null;
      const masterPlanFileName = normalizeOptionalText(d.masterPlanFileName) ?? null;
      const masterPlanContentType = masterPlanStorageKey
        ? attachmentCheck.normalizedContentType
        : normalizeOptionalText(d.masterPlanContentType) ?? null;
      const masterPlanFileSizeBytes = masterPlanStorageKey
        ? (d.masterPlanFileSizeBytes ?? null)
        : (d.masterPlanFileSizeBytes ?? null);

      if (isUsingDemoStore()) {
        const duplicate = demoStore.planLibrary.some(
          (p) => p.active && p.planName.trim().toLowerCase() === planName.toLowerCase()
        );
        if (duplicate) {
          return reply.status(409).send({
            error: 'DuplicatePlanName',
            message: `A plan named "${planName}" already exists in the Plan Library.`,
          });
        }

        const now = new Date().toISOString();
        const created: DemoPlanLibraryItem = {
          id: `plan-${crypto.randomUUID()}`,
          planName,
          modelName: normalizeOptionalText(d.modelName) ?? null,
          defaultElevation: d.defaultElevation.trim(),
          defaultGarageHanding: d.defaultGarageHanding,
          baseFinishedSqFt: d.baseFinishedSqFt,
          baseGarageSqFt: d.baseGarageSqFt,
          porchSqFt: d.porchSqFt ?? null,
          rearPorchSqFt: d.rearPorchSqFt ?? null,
          bedrooms: d.bedrooms,
          baths: d.baths,
          stories: d.stories,
          plateHeightFt: d.plateHeightFt,
          roofPitch: d.roofPitch.trim(),
          exteriorFinishMix: d.exteriorFinishMix.trim(),
          defaultTakeoffMetrics: normalizeTakeoffMetrics(d.defaultTakeoffMetrics) ?? null,
          masterPlanFileName,
          masterPlanStorageKey,
          masterPlanContentType,
          masterPlanFileSizeBytes,
          notes: normalizeOptionalText(d.notes) ?? null,
          active: true,
          createdAt: now,
          updatedAt: now,
        };

        demoStore.planLibrary.push(created);

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'PLAN_LIBRARY_CREATED',
          entityType: 'plan_library',
          entityId: created.id,
          ipAddress: request.ip,
          afterValues: {
            planName: created.planName,
            modelName: created.modelName,
            baseFinishedSqFt: created.baseFinishedSqFt,
            hasMasterPlanFile: Boolean(created.masterPlanStorageKey),
          },
        });

        return reply.status(201).send({ plan: serializeDemoPlan(created, 0) });
      }

      const db = getDb();
      const [existingDup] = await db
        .select({ id: planLibrary.id })
        .from(planLibrary)
        .where(sql`lower(trim(${planLibrary.planName})) = lower(${planName})`)
        .limit(1);

      if (existingDup) {
        return reply.status(409).send({
          error: 'DuplicatePlanName',
          message: `A plan named "${planName}" already exists in the Plan Library.`,
        });
      }

      const [inserted] = await db
        .insert(planLibrary)
        .values({
          planName,
          modelName: normalizeOptionalText(d.modelName) ?? null,
          defaultElevation: d.defaultElevation.trim(),
          defaultGarageHanding: d.defaultGarageHanding,
          baseFinishedSqFt: d.baseFinishedSqFt,
          baseGarageSqFt: d.baseGarageSqFt,
          porchSqFt: d.porchSqFt ?? null,
          rearPorchSqFt: d.rearPorchSqFt ?? null,
          bedrooms: d.bedrooms,
          baths: String(d.baths),
          stories: d.stories,
          plateHeightFt: String(d.plateHeightFt),
          roofPitch: d.roofPitch.trim(),
          exteriorFinishMix: d.exteriorFinishMix.trim(),
          defaultTakeoffMetricsJson: normalizeTakeoffMetrics(d.defaultTakeoffMetrics) ?? null,
          masterPlanFileName,
          masterPlanStorageKey,
          masterPlanContentType,
          masterPlanFileSizeBytes,
          notes: normalizeOptionalText(d.notes) ?? null,
          active: true,
        })
        .returning();

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'PLAN_LIBRARY_CREATED',
        entityType: 'plan_library',
        entityId: inserted!.id,
        ipAddress: request.ip,
        afterValues: {
          planName: inserted!.planName,
          modelName: inserted!.modelName,
          baseFinishedSqFt: inserted!.baseFinishedSqFt,
          hasMasterPlanFile: Boolean(inserted!.masterPlanStorageKey),
        },
      });

      return reply.status(201).send({ plan: serializeDbPlan(inserted!, 0) });
    }
  );

  app.patch(
    '/api/plan-library/:id',
    {
      preHandler: [requirePermission('plans:intake')],
      schema: { tags: ['Plan Library'], summary: 'Update a Plan Library entry' },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = updatePlanLibrarySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;

      if (isUsingDemoStore()) {
        const existing = demoStore.planLibrary.find((p) => p.id === id);
        if (!existing) {
          return reply.status(404).send({ error: 'PlanNotFound' });
        }

        const nextStorageKey =
          d.masterPlanStorageKey !== undefined
            ? normalizeOptionalText(d.masterPlanStorageKey) ?? null
            : existing.masterPlanStorageKey;
        const nextContentType =
          d.masterPlanContentType !== undefined
            ? normalizeOptionalText(d.masterPlanContentType) ?? null
            : existing.masterPlanContentType;
        const nextFileSize =
          d.masterPlanFileSizeBytes !== undefined
            ? d.masterPlanFileSizeBytes
            : existing.masterPlanFileSizeBytes;
        const hasAttachmentField =
          d.masterPlanStorageKey !== undefined ||
          d.masterPlanContentType !== undefined ||
          d.masterPlanFileSizeBytes !== undefined;

        if (nextStorageKey && hasAttachmentField) {
          const attachmentCheck = await validateMasterPlanAttachment(reply, {
            storageKey: nextStorageKey,
            contentType: nextContentType,
            fileSizeBytes: nextFileSize,
          });
          if (!attachmentCheck.ok) return;
        }

        let nextPlanName = existing.planName;
        if (d.planName !== undefined) {
          nextPlanName = d.planName.trim();
          if (!nextPlanName) {
            return reply.status(400).send({ error: 'ValidationError', message: 'planName cannot be empty.' });
          }
          const dup = demoStore.planLibrary.some(
            (p) =>
              p.id !== id &&
              p.active &&
              p.planName.trim().toLowerCase() === nextPlanName.toLowerCase()
          );
          if (dup) {
            return reply.status(409).send({
              error: 'DuplicatePlanName',
              message: `A plan named "${nextPlanName}" already exists in the Plan Library.`,
            });
          }
        }

        const beforeValues = {
          planName: existing.planName,
          baseFinishedSqFt: existing.baseFinishedSqFt,
          baseGarageSqFt: existing.baseGarageSqFt,
          masterPlanStorageKey: existing.masterPlanStorageKey,
        };

        if (d.planName !== undefined) existing.planName = nextPlanName;
        if (d.modelName !== undefined) existing.modelName = normalizeOptionalText(d.modelName) ?? null;
        if (d.defaultElevation !== undefined) existing.defaultElevation = d.defaultElevation.trim();
        if (d.defaultGarageHanding !== undefined) existing.defaultGarageHanding = d.defaultGarageHanding;
        if (d.baseFinishedSqFt !== undefined) existing.baseFinishedSqFt = d.baseFinishedSqFt;
        if (d.baseGarageSqFt !== undefined) existing.baseGarageSqFt = d.baseGarageSqFt;
        if (d.porchSqFt !== undefined) existing.porchSqFt = d.porchSqFt;
        if (d.rearPorchSqFt !== undefined) existing.rearPorchSqFt = d.rearPorchSqFt;
        if (d.bedrooms !== undefined) existing.bedrooms = d.bedrooms;
        if (d.baths !== undefined) existing.baths = d.baths;
        if (d.stories !== undefined) existing.stories = d.stories;
        if (d.plateHeightFt !== undefined) existing.plateHeightFt = d.plateHeightFt;
        if (d.roofPitch !== undefined) existing.roofPitch = d.roofPitch.trim();
        if (d.exteriorFinishMix !== undefined) existing.exteriorFinishMix = d.exteriorFinishMix.trim();
        if (d.defaultTakeoffMetrics !== undefined) {
          existing.defaultTakeoffMetrics = normalizeTakeoffMetrics(d.defaultTakeoffMetrics) ?? null;
        }
        if (d.masterPlanFileName !== undefined) {
          existing.masterPlanFileName = normalizeOptionalText(d.masterPlanFileName) ?? null;
        }
        if (d.masterPlanStorageKey !== undefined) {
          existing.masterPlanStorageKey = nextStorageKey;
        }
        if (d.masterPlanContentType !== undefined) {
          existing.masterPlanContentType = nextContentType ? normalizeMimeType(nextContentType) : null;
        }
        if (d.masterPlanFileSizeBytes !== undefined) {
          existing.masterPlanFileSizeBytes = d.masterPlanFileSizeBytes ?? null;
        }
        if (d.notes !== undefined) existing.notes = normalizeOptionalText(d.notes) ?? null;
        existing.updatedAt = new Date().toISOString();

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'PLAN_LIBRARY_UPDATED',
          entityType: 'plan_library',
          entityId: existing.id,
          ipAddress: request.ip,
          beforeValues,
          afterValues: {
            planName: existing.planName,
            baseFinishedSqFt: existing.baseFinishedSqFt,
            baseGarageSqFt: existing.baseGarageSqFt,
            masterPlanStorageKey: existing.masterPlanStorageKey,
          },
        });

        return { plan: serializeDemoPlan(existing, 0) };
      }

      if (!isValidUuid(id)) {
        return reply.status(404).send({ error: 'PlanNotFound' });
      }

      const db = getDb();
      const [existing] = await db
        .select()
        .from(planLibrary)
        .where(eq(planLibrary.id, id))
        .limit(1);

      if (!existing) {
        return reply.status(404).send({ error: 'PlanNotFound' });
      }

      const nextStorageKey =
        d.masterPlanStorageKey !== undefined
          ? normalizeOptionalText(d.masterPlanStorageKey) ?? null
          : existing.masterPlanStorageKey;
      const nextContentType =
        d.masterPlanContentType !== undefined
          ? normalizeOptionalText(d.masterPlanContentType) ?? null
          : existing.masterPlanContentType;
      const nextFileSize =
        d.masterPlanFileSizeBytes !== undefined
          ? d.masterPlanFileSizeBytes
          : existing.masterPlanFileSizeBytes;
      const hasAttachmentField =
        d.masterPlanStorageKey !== undefined ||
        d.masterPlanContentType !== undefined ||
        d.masterPlanFileSizeBytes !== undefined;

      if (nextStorageKey && hasAttachmentField) {
        const attachmentCheck = await validateMasterPlanAttachment(reply, {
          storageKey: nextStorageKey,
          contentType: nextContentType,
          fileSizeBytes: nextFileSize,
        });
        if (!attachmentCheck.ok) return;
      }

      let nextPlanName: string | undefined;
      if (d.planName !== undefined) {
        nextPlanName = d.planName.trim();
        if (!nextPlanName) {
          return reply.status(400).send({ error: 'ValidationError', message: 'planName cannot be empty.' });
        }
        const [dup] = await db
          .select({ id: planLibrary.id })
          .from(planLibrary)
          .where(sql`lower(trim(${planLibrary.planName})) = lower(${nextPlanName}) AND ${planLibrary.id} <> ${id}`)
          .limit(1);
        if (dup) {
          return reply.status(409).send({
            error: 'DuplicatePlanName',
            message: `A plan named "${nextPlanName}" already exists in the Plan Library.`,
          });
        }
      }

      const updates: Partial<typeof planLibrary.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (nextPlanName !== undefined) updates.planName = nextPlanName;
      if (d.modelName !== undefined) updates.modelName = normalizeOptionalText(d.modelName) ?? null;
      if (d.defaultElevation !== undefined) updates.defaultElevation = d.defaultElevation.trim();
      if (d.defaultGarageHanding !== undefined) updates.defaultGarageHanding = d.defaultGarageHanding;
      if (d.baseFinishedSqFt !== undefined) updates.baseFinishedSqFt = d.baseFinishedSqFt;
      if (d.baseGarageSqFt !== undefined) updates.baseGarageSqFt = d.baseGarageSqFt;
      if (d.porchSqFt !== undefined) updates.porchSqFt = d.porchSqFt;
      if (d.rearPorchSqFt !== undefined) updates.rearPorchSqFt = d.rearPorchSqFt;
      if (d.bedrooms !== undefined) updates.bedrooms = d.bedrooms;
      if (d.baths !== undefined) updates.baths = String(d.baths);
      if (d.stories !== undefined) updates.stories = d.stories;
      if (d.plateHeightFt !== undefined) updates.plateHeightFt = String(d.plateHeightFt);
      if (d.roofPitch !== undefined) updates.roofPitch = d.roofPitch.trim();
      if (d.exteriorFinishMix !== undefined) updates.exteriorFinishMix = d.exteriorFinishMix.trim();
      if (d.defaultTakeoffMetrics !== undefined) {
        updates.defaultTakeoffMetricsJson = normalizeTakeoffMetrics(d.defaultTakeoffMetrics) ?? null;
      }
      if (d.masterPlanFileName !== undefined) {
        updates.masterPlanFileName = normalizeOptionalText(d.masterPlanFileName) ?? null;
      }
      if (d.masterPlanStorageKey !== undefined) {
        updates.masterPlanStorageKey = nextStorageKey;
      }
      if (d.masterPlanContentType !== undefined) {
        updates.masterPlanContentType = nextContentType ? normalizeMimeType(nextContentType) : null;
      }
      if (d.masterPlanFileSizeBytes !== undefined) {
        updates.masterPlanFileSizeBytes = d.masterPlanFileSizeBytes ?? null;
      }
      if (d.notes !== undefined) updates.notes = normalizeOptionalText(d.notes) ?? null;

      const [[updated], [qtyCount]] = await Promise.all([
        db.update(planLibrary).set(updates).where(eq(planLibrary.id, id)).returning(),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(planLibraryQuantities)
          .where(eq(planLibraryQuantities.planId, id)),
      ]);

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'PLAN_LIBRARY_UPDATED',
        entityType: 'plan_library',
        entityId: id,
        ipAddress: request.ip,
        beforeValues: {
          planName: existing.planName,
          baseFinishedSqFt: existing.baseFinishedSqFt,
          baseGarageSqFt: existing.baseGarageSqFt,
          masterPlanStorageKey: existing.masterPlanStorageKey,
        },
        afterValues: {
          planName: updated!.planName,
          baseFinishedSqFt: updated!.baseFinishedSqFt,
          baseGarageSqFt: updated!.baseGarageSqFt,
          masterPlanStorageKey: updated!.masterPlanStorageKey,
        },
      });

      return { plan: serializeDbPlan(updated!, Number(qtyCount?.count ?? 0)) };
    }
  );

  app.delete(
    '/api/plan-library/:id',
    {
      preHandler: [requirePermission('plans:intake')],
      schema: { tags: ['Plan Library'], summary: 'Soft-archive a Plan Library entry' },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      if (isUsingDemoStore()) {
        const existing = demoStore.planLibrary.find((p) => p.id === id);
        if (!existing) {
          return reply.status(404).send({ error: 'PlanNotFound' });
        }

        existing.active = false;
        existing.updatedAt = new Date().toISOString();

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'PLAN_LIBRARY_ARCHIVED',
          entityType: 'plan_library',
          entityId: existing.id,
          ipAddress: request.ip,
          beforeValues: { active: true, planName: existing.planName },
          afterValues: { active: false, planName: existing.planName },
        });

        return { ok: true, id: existing.id };
      }

      if (!isValidUuid(id)) {
        return reply.status(404).send({ error: 'PlanNotFound' });
      }

      const db = getDb();
      const [existing] = await db
        .select()
        .from(planLibrary)
        .where(eq(planLibrary.id, id))
        .limit(1);

      if (!existing) {
        return reply.status(404).send({ error: 'PlanNotFound' });
      }

      await db
        .update(planLibrary)
        .set({ active: false, updatedAt: new Date() })
        .where(eq(planLibrary.id, id));

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'PLAN_LIBRARY_ARCHIVED',
        entityType: 'plan_library',
        entityId: id,
        ipAddress: request.ip,
        beforeValues: { active: existing.active, planName: existing.planName },
        afterValues: { active: false, planName: existing.planName },
      });

      return { ok: true, id };
    }
  );

  app.post(
    '/api/plan-library/upload-url',
    {
      preHandler: [requirePermission('plans:intake')],
      schema: { tags: ['Plan Library'], summary: 'Generate presigned upload URL for plan intake or master plan file' },
    },
    async (request, reply) => {
      const parsed = planLibraryUploadUrlSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }

      const { fileName, contentType, fileSizeBytes, purpose } = parsed.data;
      const normalizedContentType = normalizeMimeType(contentType);
      if (!validateAllowedMimeType(normalizedContentType)) {
        return reply.status(400).send({
          error: 'UnsupportedMediaType',
          message:
            'Only PDF, PNG, JPEG, and WebP files are allowed (application/pdf, image/png, image/jpeg, image/webp).',
        });
      }

      const maxPlanUploadMb = await getMaxPlanUploadMb();
      try {
        validateUploadSize(fileSizeBytes, maxPlanUploadMb);
      } catch (err) {
        return reply.status(413).send({
          error: 'PayloadTooLarge',
          message: err instanceof Error ? err.message : 'File exceeds maximum upload size.',
        });
      }

      const prefix = purpose === 'library' ? 'plan-library/' : 'plan-intake/';
      const storageKey = `${prefix}${crypto.randomUUID()}-${sanitizeFileName(fileName)}`;
      const { url: uploadUrl, expiresIn } = await getPresignedUploadUrl(
        storageKey,
        normalizedContentType
      );

      return { uploadUrl, storageKey, expiresIn };
    }
  );

  app.get(
    '/api/plan-library/:id/master-plan/download',
    {
      preHandler: [requireInternalPlanReader],
      schema: { tags: ['Plan Library'], summary: 'Get expiring download URL for a Plan Library master plan PDF' },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      let masterFile: {
        storageKey: string | null;
        fileName: string | null;
        contentType: string | null;
      } | null = null;

      if (isUsingDemoStore()) {
        const plan = demoStore.planLibrary.find((p) => p.id === id);
        if (!plan) {
          return reply.status(404).send({ error: 'PlanNotFound' });
        }
        masterFile = {
          storageKey: plan.masterPlanStorageKey,
          fileName: plan.masterPlanFileName,
          contentType: plan.masterPlanContentType,
        };
      } else {
        if (!isValidUuid(id)) {
          return reply.status(404).send({ error: 'PlanNotFound' });
        }
        const db = getDb();
        const [plan] = await db
          .select({
            masterPlanStorageKey: planLibrary.masterPlanStorageKey,
            masterPlanFileName: planLibrary.masterPlanFileName,
            masterPlanContentType: planLibrary.masterPlanContentType,
          })
          .from(planLibrary)
          .where(eq(planLibrary.id, id))
          .limit(1);
        if (!plan) {
          return reply.status(404).send({ error: 'PlanNotFound' });
        }
        masterFile = {
          storageKey: plan.masterPlanStorageKey,
          fileName: plan.masterPlanFileName,
          contentType: plan.masterPlanContentType,
        };
      }

      if (!masterFile.storageKey || !isSafeStorageKey(masterFile.storageKey)) {
        return reply.status(404).send({
          error: 'NoMasterPlanAttached',
          message: 'This plan does not have a master plan file attached.',
        });
      }

      const { url, expiresIn } = await getPresignedDownloadUrl(masterFile.storageKey);

      return {
        downloadUrl: url,
        fileName: masterFile.fileName ?? 'master-plan.pdf',
        contentType: masterFile.contentType ?? 'application/pdf',
        expiresIn,
      };
    }
  );

  app.post(
    '/api/plan-library/extract',
    {
      preHandler: [requirePermission('plans:intake')],
      schema: { tags: ['Plan Library'], summary: 'Extract plan specs from an uploaded plan PDF/image' },
    },
    async (request, reply) => {
      const parsed = extractPlanSpecsRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const { storageKey, fileName, contentType } = parsed.data;

      if (
        !hasValidStorageKeyPrefix(storageKey, 'plan-intake/') &&
        !hasValidStorageKeyPrefix(storageKey, 'plan-library/')
      ) {
        return reply.status(400).send({
          error: 'InvalidStorageKey',
          message:
            'Storage key must start with "plan-intake/" or "plan-library/" and contain no path traversal.',
        });
      }

      const normalizedContentType = normalizeMimeType(contentType);
      if (!validateAllowedMimeType(normalizedContentType)) {
        return reply.status(400).send({
          error: 'UnsupportedMediaType',
          message:
            'Only PDF, PNG, JPEG, and WebP files are allowed (application/pdf, image/png, image/jpeg, image/webp).',
        });
      }

      let stored: { buffer: Buffer; contentType: string } | null;
      try {
        stored = await downloadBufferFromStorage(storageKey, { maxBytes: MAX_EXTRACT_BYTES });
      } catch (err) {
        if (err instanceof StorageObjectTooLargeError) {
          return reply.status(413).send({
            error: 'PayloadTooLarge',
            message: 'Extraction is limited to files up to 20 MB.',
          });
        }
        throw err;
      }
      if (!stored) {
        return reply.status(404).send({
          error: 'UploadedFileNotFound',
          message: 'The uploaded plan file could not be found in storage.',
        });
      }

      if (stored.buffer.byteLength > MAX_EXTRACT_BYTES) {
        return reply.status(413).send({
          error: 'PayloadTooLarge',
          message: 'Extraction is limited to files up to 20 MB.',
        });
      }

      const knownPlanNames = isUsingDemoStore()
        ? demoStore.planLibrary.filter((p) => p.active).map((p) => p.planName)
        : (
            await getDb()
              .select({ planName: planLibrary.planName })
              .from(planLibrary)
              .where(eq(planLibrary.active, true))
          ).map((r) => r.planName);

      const extracted = await extractPlanSpecsFromBuffer({
        buffer: stored.buffer,
        contentType: normalizedContentType,
        fileName: fileName.trim(),
        knownPlanNames,
      });

      return { extracted };
    }
  );

  app.get(
    '/api/plan-library/:id/quantities',
    {
      preHandler: [requireInternalPlanReader],
      schema: { tags: ['Plan Library'], summary: 'Get saved per-cost-code takeoff quantities for a standard plan' },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      if (isUsingDemoStore()) {
        const plan = demoStore.planLibrary.find((p) => p.id === id && p.active);
        if (!plan) {
          return reply.status(404).send({ error: 'PlanLibraryNotFound' });
        }
        const quantities = sortAndStripQuantities(
          demoStore.planLibraryQuantities
            .filter((q) => q.planId === id)
            .map((q) => serializeQuantityRow(q))
        );
        return { planId: id, quantities };
      }

      if (!isValidUuid(id)) {
        return reply.status(404).send({ error: 'PlanLibraryNotFound' });
      }
      const db = getDb();
      const [plan] = await db
        .select({ id: planLibrary.id })
        .from(planLibrary)
        .where(and(eq(planLibrary.id, id), eq(planLibrary.active, true)))
        .limit(1);
      if (!plan) {
        return reply.status(404).send({ error: 'PlanLibraryNotFound' });
      }

      const rows = await db
        .select({
          id: planLibraryQuantities.id,
          planId: planLibraryQuantities.planId,
          costCode: planLibraryQuantities.costCode,
          quantity: planLibraryQuantities.quantity,
          unit: planLibraryQuantities.unit,
          sourceNote: planLibraryQuantities.sourceNote,
          updatedAt: planLibraryQuantities.updatedAt,
          codeName: costCodes.name,
          classificationCode: costCodes.classificationCode,
          sortOrder: costCodes.sortOrder,
        })
        .from(planLibraryQuantities)
        .innerJoin(costCodes, eq(planLibraryQuantities.costCode, costCodes.code))
        .where(eq(planLibraryQuantities.planId, id))
        .orderBy(asc(costCodes.sortOrder));

      const quantities = sortAndStripQuantities(
        rows.map((r) =>
          serializeQuantityRow(r, {
            name: r.codeName,
            classificationCode: r.classificationCode,
            classificationName: COST_CODE_MAP.get(r.costCode)?.classificationName ?? r.classificationCode,
            sortOrder: r.sortOrder,
          })
        )
      );

      return { planId: id, quantities };
    }
  );

  app.put(
    '/api/plan-library/:id/quantities',
    {
      preHandler: [requirePermission('plans:intake')],
      schema: { tags: ['Plan Library'], summary: 'Replace saved per-cost-code takeoff quantities for a standard plan' },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = replacePlanLibraryQuantitiesSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;

      const seenCodes = new Set<string>();
      for (const item of d.quantities) {
        if (seenCodes.has(item.costCode)) {
          return reply.status(400).send({
            error: 'DuplicateCostCode',
            message: `Cost code "${item.costCode}" appears more than once.`,
          });
        }
        seenCodes.add(item.costCode);
      }

      if (isUsingDemoStore()) {
        const plan = demoStore.planLibrary.find((p) => p.id === id && p.active);
        if (!plan) {
          return reply.status(404).send({ error: 'PlanLibraryNotFound' });
        }

        const now = new Date().toISOString();
        for (let i = demoStore.planLibraryQuantities.length - 1; i >= 0; i--) {
          if (demoStore.planLibraryQuantities[i]!.planId === id) {
            demoStore.planLibraryQuantities.splice(i, 1);
          }
        }

        const insertedDemo: DemoPlanLibraryQuantity[] = d.quantities.map((q) => ({
          id: `plq-${crypto.randomUUID()}`,
          planId: id,
          costCode: q.costCode,
          quantity: q.quantity,
          unit: q.unit.trim() || 'LS',
          sourceNote: normalizeOptionalText(q.sourceNote) ?? null,
          updatedAt: now,
        }));
        demoStore.planLibraryQuantities.push(...insertedDemo);
        plan.updatedAt = now;

        const quantities = sortAndStripQuantities(
          insertedDemo.map((q) => serializeQuantityRow(q))
        );

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'PLAN_LIBRARY_QUANTITIES_UPDATED',
          entityType: 'plan_library',
          entityId: id,
          ipAddress: request.ip,
          afterValues: { planId: id, quantityCount: quantities.length },
        });

        return { planId: id, quantities, quantityCount: quantities.length };
      }

      if (!isValidUuid(id)) {
        return reply.status(404).send({ error: 'PlanLibraryNotFound' });
      }
      const db = getDb();
      const [plan] = await db
        .select({ id: planLibrary.id })
        .from(planLibrary)
        .where(and(eq(planLibrary.id, id), eq(planLibrary.active, true)))
        .limit(1);
      if (!plan) {
        return reply.status(404).send({ error: 'PlanLibraryNotFound' });
      }

      const submittedCodes = Array.from(seenCodes);
      const validCodeMap = new Map<
        string,
        { name: string; classificationCode: string; sortOrder: number }
      >();

      if (submittedCodes.length > 0) {
        const dbCodes = await db
          .select({
            code: costCodes.code,
            name: costCodes.name,
            classificationCode: costCodes.classificationCode,
            sortOrder: costCodes.sortOrder,
          })
          .from(costCodes)
          .where(inArray(costCodes.code, submittedCodes));

        for (const c of dbCodes) {
          validCodeMap.set(c.code, c);
        }
        const missingCode = submittedCodes.find((c) => !validCodeMap.has(c));
        if (missingCode) {
          return reply.status(400).send({
            error: 'InvalidCostCode',
            message: `Cost code "${missingCode}" does not exist.`,
          });
        }
      }

      const now = new Date();
      const insertedRows = await db.transaction(async (tx) => {
        await tx.delete(planLibraryQuantities).where(eq(planLibraryQuantities.planId, id));

        let rows: Array<typeof planLibraryQuantities.$inferSelect> = [];
        if (d.quantities.length > 0) {
          rows = await tx
            .insert(planLibraryQuantities)
            .values(
              d.quantities.map((q) => ({
                planId: id,
                costCode: q.costCode,
                quantity: String(q.quantity),
                unit: q.unit.trim() || 'LS',
                sourceNote: normalizeOptionalText(q.sourceNote) ?? null,
                updatedAt: now,
              }))
            )
            .returning();
        }

        await tx
          .update(planLibrary)
          .set({ updatedAt: now })
          .where(eq(planLibrary.id, id));

        return rows;
      });

      const quantities = sortAndStripQuantities(
        insertedRows.map((r) => {
          const meta = validCodeMap.get(r.costCode);
          return serializeQuantityRow(
            r,
            meta
              ? {
                  name: meta.name,
                  classificationCode: meta.classificationCode,
                  classificationName:
                    COST_CODE_MAP.get(r.costCode)?.classificationName ?? meta.classificationCode,
                  sortOrder: meta.sortOrder,
                }
              : undefined
          );
        })
      );

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'PLAN_LIBRARY_QUANTITIES_UPDATED',
        entityType: 'plan_library',
        entityId: id,
        ipAddress: request.ip,
        afterValues: { planId: id, quantityCount: quantities.length },
      });

      return { planId: id, quantities, quantityCount: quantities.length };
    }
  );
}
