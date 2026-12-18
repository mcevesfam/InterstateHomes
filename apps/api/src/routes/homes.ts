import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  COST_CODES,
  DEFAULT_SYSTEM_SETTINGS,
  canAccess,
  createHomePlanRevisionSchema,
  createHomeSchema,
  saveHomeToPlanLibrarySchema,
  updateHomePlanRevisionSchema,
  updateHomeSchema,
  type HomeTakeoffMetrics,
} from '@interstate/shared';
import {
  demoStore,
  type DemoHome,
  type DemoHomePlanRevision,
  type DemoPlanLibraryItem,
  type DemoPlanLibraryQuantity,
} from '../data/demo-store.js';
import { serializeDbPlan, serializeDemoPlan } from './plan-library.js';
import { getDb } from '../db/client.js';
import {
  costCodes,
  estimateLines,
  estimates,
  homePlanRevisions,
  homes,
  planLibrary,
  planLibraryQuantities,
  purchaseOrders,
  quotes,
  subdivisions,
  systemSettings,
} from '../db/schema/index.js';
import { isUsingDemoStore, requirePermission } from '../security/auth-plugin.js';
import { isValidUuid, writeAuditLog } from '../security/audit.js';
import {
  getPresignedDownloadUrl,
  getPresignedUploadUrl,
  hasValidStorageKeyPrefix,
  isSafeStorageKey,
  sanitizeFileName,
  validateAllowedMimeType,
  validateUploadSize,
} from '../services/storage.js';

const revisionUploadUrlSchema = z.object({
  fileName: z.string().min(1).max(255),
  contentType: z.string().min(1).max(120),
  fileSizeBytes: z.number().int().nonnegative(),
});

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

function serializeDemoHome(
  h: DemoHome & { plateHeightFt?: number },
  canSeeInternal: boolean,
  latestRevision?: string
) {
  return {
    ...h,
    planLibraryId: h.planLibraryId ?? null,
    plateHeightFt: h.plateHeightFt ?? 9,
    modelName: h.modelName ?? null,
    parcelNumber: h.parcelNumber ?? null,
    zoning: h.zoning ?? null,
    lotAreaSqFt: h.lotAreaSqFt ?? null,
    lotPriceCents: canSeeInternal ? (h.lotPriceCents ?? null) : null,
    porchSqFt: h.porchSqFt ?? null,
    rearPorchSqFt: h.rearPorchSqFt ?? null,
    takeoffMetrics: h.takeoffMetrics ?? null,
    soldAmountCents: canSeeInternal ? h.soldAmountCents : null,
    planRevision: latestRevision ?? h.planRevision,
  };
}

function serializeDbHome(
  h: typeof homes.$inferSelect,
  subdivisionName: string,
  planRevision: string,
  canSeeInternal: boolean
) {
  return {
    id: h.id,
    homeCode: h.homeCode,
    subdivisionCode: h.subdivisionCode,
    subdivisionName,
    lot: h.lot,
    address: h.address,
    planLibraryId: h.planId ?? null,
    planName: h.planName,
    elevation: h.elevation,
    garageHanding: h.garageHanding,
    finishedSqFt: h.finishedSqFt,
    garageSqFt: h.garageSqFt,
    bedrooms: h.bedrooms,
    baths: Number(h.baths),
    stories: h.stories,
    plateHeightFt: h.plateHeightFt !== null && h.plateHeightFt !== undefined ? Number(h.plateHeightFt) : 9,
    roofPitch: h.roofPitch,
    exteriorFinishMix: h.exteriorFinishMix,
    modelName: h.modelName ?? null,
    parcelNumber: h.parcelNumber ?? null,
    zoning: h.zoning ?? null,
    lotAreaSqFt: h.lotAreaSqFt ?? null,
    lotPriceCents: canSeeInternal ? (h.lotPriceCents ?? null) : null,
    porchSqFt: h.porchSqFt ?? null,
    rearPorchSqFt: h.rearPorchSqFt ?? null,
    takeoffMetrics: h.takeoffMetricsJson ?? null,
    stage: h.stage,
    soldAmountCents: canSeeInternal ? h.soldAmountCents : null,
    planRevision,
    createdAt: h.createdAt.toISOString(),
  };
}

function serializeRevision(r: DemoHomePlanRevision | typeof homePlanRevisions.$inferSelect) {
  return {
    id: r.id,
    homeId: r.homeId,
    revisionLabel: r.revisionLabel,
    fileType: r.fileType,
    fileName: r.fileName,
    contentType: r.contentType,
    fileSizeBytes: r.fileSizeBytes,
    storageKey: r.storageKey,
    isRedline: r.isRedline,
    notes: r.notes ?? null,
    uploadedBy: r.uploadedBy ?? null,
    uploadedAt: typeof r.uploadedAt === 'string' ? r.uploadedAt : r.uploadedAt.toISOString(),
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

type HomeAccessResult =
  | { ok: false; status: 403 | 404; error: string }
  | { ok: true; mode: 'demo'; home: DemoHome }
  | { ok: true; mode: 'db'; home: typeof homes.$inferSelect };

async function verifyHomeAccess(
  homeId: string,
  actor: FastifyRequest['actor']
): Promise<HomeAccessResult> {
  if (actor.role === 'homeowner') {
    return { ok: false, status: 403, error: 'Forbidden' };
  }

  if (isUsingDemoStore()) {
    const home = demoStore.homes.find((h) => h.id === homeId);
    if (!home) {
      return { ok: false, status: 404, error: 'HomeNotFound' };
    }
    if (actor.role === 'subcontractor') {
      const subId = actor.subCompanyId;
      const assigned =
        Boolean(subId) &&
        (demoStore.quotes.some((q) => q.homeId === homeId && q.subCompanyId === subId) ||
          demoStore.purchaseOrders.some((p) => p.homeId === homeId && p.subCompanyId === subId));
      if (!assigned) {
        return { ok: false, status: 403, error: 'Forbidden' };
      }
    }
    return { ok: true, mode: 'demo', home };
  }

  if (!isValidUuid(homeId)) {
    return { ok: false, status: 404, error: 'HomeNotFound' };
  }

  const db = getDb();
  const [home] = await db.select().from(homes).where(eq(homes.id, homeId)).limit(1);
  if (!home) {
    return { ok: false, status: 404, error: 'HomeNotFound' };
  }

  if (actor.role === 'subcontractor') {
    if (!isValidUuid(actor.subCompanyId)) {
      return { ok: false, status: 403, error: 'Forbidden' };
    }
    const subId = actor.subCompanyId;
    const [matchingQ, matchingP] = await Promise.all([
      db
        .select({ id: quotes.id })
        .from(quotes)
        .where(and(eq(quotes.homeId, homeId), eq(quotes.subCompanyId, subId)))
        .limit(1),
      db
        .select({ id: purchaseOrders.id })
        .from(purchaseOrders)
        .where(and(eq(purchaseOrders.homeId, homeId), eq(purchaseOrders.subCompanyId, subId)))
        .limit(1),
    ]);
    if (matchingQ.length === 0 && matchingP.length === 0) {
      return { ok: false, status: 403, error: 'Forbidden' };
    }
  }

  return { ok: true, mode: 'db', home };
}

export async function registerHomesRoutes(app: FastifyInstance) {
  app.get('/api/homes', { schema: { tags: ['Homes & Plans'] } }, async (request, reply) => {
    if (request.actor.role === 'homeowner') {
      return reply.status(403).send({ error: 'Forbidden' });
    }
    const canSeeInternal = canAccess(request.actor.role, 'financials:view_internal');

    if (isUsingDemoStore()) {
      let visibleHomes = demoStore.homes;
      if (request.actor.role === 'subcontractor') {
        const subId = request.actor.subCompanyId;
        if (!subId) return { homes: [] };
        const allowedHomeIds = new Set<string>([
          ...demoStore.quotes.filter((q) => q.subCompanyId === subId).map((q) => q.homeId),
          ...demoStore.purchaseOrders.filter((p) => p.subCompanyId === subId).map((p) => p.homeId),
        ]);
        visibleHomes = demoStore.homes.filter((h) => allowedHomeIds.has(h.id));
      }
      const latestRevByHome = new Map<string, string>();
      const sortedRevs = [...demoStore.homePlanRevisions].sort((a, b) =>
        b.uploadedAt.localeCompare(a.uploadedAt)
      );
      for (const r of sortedRevs) {
        if (!latestRevByHome.has(r.homeId)) {
          latestRevByHome.set(r.homeId, r.revisionLabel);
        }
      }
      return {
        homes: visibleHomes.map((h) =>
          serializeDemoHome(h, canSeeInternal, latestRevByHome.get(h.id))
        ),
      };
    }

    const db = getDb();
    let allowedHomeIds: string[] | null = null;
    if (request.actor.role === 'subcontractor') {
      if (!isValidUuid(request.actor.subCompanyId)) {
        return { homes: [] };
      }
      const [subQuotes, subPos] = await Promise.all([
        db
          .select({ homeId: quotes.homeId })
          .from(quotes)
          .where(eq(quotes.subCompanyId, request.actor.subCompanyId)),
        db
          .select({ homeId: purchaseOrders.homeId })
          .from(purchaseOrders)
          .where(eq(purchaseOrders.subCompanyId, request.actor.subCompanyId)),
      ]);
      allowedHomeIds = Array.from(
        new Set([...subQuotes.map((q) => q.homeId), ...subPos.map((p) => p.homeId)])
      );
      if (allowedHomeIds.length === 0) {
        return { homes: [] };
      }
    }

    const [homeRows, subRows, revRows] = await Promise.all([
      allowedHomeIds
        ? db
            .select()
            .from(homes)
            .where(inArray(homes.id, allowedHomeIds))
            .orderBy(desc(homes.createdAt))
        : db.select().from(homes).orderBy(desc(homes.createdAt)),
      db.select().from(subdivisions),
      db.select().from(homePlanRevisions).orderBy(desc(homePlanRevisions.uploadedAt)),
    ]);

    const subMap = new Map(subRows.map((s) => [s.code, s.name]));
    const latestRevByHome = new Map<string, string>();
    for (const r of revRows) {
      if (!latestRevByHome.has(r.homeId)) {
        latestRevByHome.set(r.homeId, r.revisionLabel);
      }
    }

    return {
      homes: homeRows.map((h) =>
        serializeDbHome(
          h,
          subMap.get(h.subdivisionCode) ?? h.subdivisionCode,
          latestRevByHome.get(h.id) ?? 'Rev 1',
          canSeeInternal
        )
      ),
    };
  });

  app.get('/api/homes/:id', { schema: { tags: ['Homes & Plans'] } }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const canSeeInternal = canAccess(request.actor.role, 'financials:view_internal');

    const access = await verifyHomeAccess(id, request.actor);
    if (!access.ok) {
      return reply.status(access.status).send({ error: access.error });
    }

    if (access.mode === 'demo') {
      const latestRev = [...demoStore.homePlanRevisions]
        .filter((r) => r.homeId === id)
        .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))[0];
      return {
        home: serializeDemoHome(access.home, canSeeInternal, latestRev?.revisionLabel),
      };
    }

    const db = getDb();
    const home = access.home;
    const [[sub], [latestRev]] = await Promise.all([
      db
        .select()
        .from(subdivisions)
        .where(eq(subdivisions.code, home.subdivisionCode))
        .limit(1),
      db
        .select()
        .from(homePlanRevisions)
        .where(eq(homePlanRevisions.homeId, home.id))
        .orderBy(desc(homePlanRevisions.uploadedAt))
        .limit(1),
    ]);

    return {
      home: serializeDbHome(
        home,
        sub?.name ?? home.subdivisionCode,
        latestRev?.revisionLabel ?? 'Rev 1',
        canSeeInternal
      ),
    };
  });

  app.post(
    '/api/homes',
    {
      preHandler: [requirePermission('plans:intake')],
      schema: { tags: ['Homes & Plans'], summary: 'Intake a new home and initialize 81-line estimate' },
    },
    async (request, reply) => {
      const parsed = createHomeSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;
      const canSeeInternal = canAccess(request.actor.role, 'financials:view_internal');
      const subCode = d.subdivisionCode.trim().toUpperCase();
      const homeCode = `${subCode} ${d.lot.trim()}`;

      let normalizedInitialUpload: {
        fileName: string;
        contentType: string;
        fileSizeBytes: number;
        storageKey: string;
        fileType: DemoHomePlanRevision['fileType'];
        revisionLabel: string;
      } | null = null;

      if (d.initialPlanUpload) {
        const u = d.initialPlanUpload;
        if (!hasValidStorageKeyPrefix(u.storageKey, 'plan-intake/')) {
          return reply.status(400).send({
            error: 'InvalidStorageKey',
            message:
              'Initial plan upload storageKey must start with "plan-intake/" and contain no path traversal.',
          });
        }
        const normalizedMime = normalizeMimeType(u.contentType);
        if (!validateAllowedMimeType(normalizedMime)) {
          return reply.status(400).send({
            error: 'UnsupportedMediaType',
            message:
              'Only PDF, PNG, JPEG, and WebP files are allowed (application/pdf, image/png, image/jpeg, image/webp).',
          });
        }
        const maxPlanUploadMb = await getMaxPlanUploadMb();
        try {
          validateUploadSize(u.fileSizeBytes, maxPlanUploadMb);
        } catch (err) {
          return reply.status(413).send({
            error: 'PayloadTooLarge',
            message: err instanceof Error ? err.message : 'File exceeds maximum upload size.',
          });
        }
        normalizedInitialUpload = {
          fileName: u.fileName.trim(),
          contentType: normalizedMime,
          fileSizeBytes: u.fileSizeBytes,
          storageKey: u.storageKey,
          fileType: u.fileType,
          revisionLabel: u.revisionLabel.trim(),
        };
      }

      if (isUsingDemoStore()) {
        if (demoStore.homes.some((h) => h.homeCode === homeCode)) {
          return reply.status(409).send({ error: 'DuplicateHomeCode', message: `${homeCode} already exists.` });
        }

        let resolvedPlanLibraryId: string | null = null;
        if (d.planLibraryId !== undefined) {
          const matchedPlan = demoStore.planLibrary.find(
            (p) => p.id === d.planLibraryId && p.active
          );
          if (!matchedPlan) {
            return reply.status(400).send({
              error: 'InvalidPlanLibraryId',
              message: 'Selected Plan Library entry does not exist or is inactive.',
            });
          }
          resolvedPlanLibraryId = matchedPlan.id;
        }

        const initialRevisionLabel = normalizedInitialUpload?.revisionLabel ?? 'Rev 1';
        const id = `home-${subCode.toLowerCase()}-${d.lot.trim().toLowerCase()}-${Date.now().toString(36)}`;
        const newHome: DemoHome & { plateHeightFt?: number } = {
          id,
          homeCode,
          subdivisionCode: subCode,
          subdivisionName: demoStore.helper.getSubdivisionName(subCode),
          lot: d.lot.trim(),
          address: d.address,
          planLibraryId: resolvedPlanLibraryId,
          planName: d.planName,
          elevation: d.elevation,
          garageHanding: d.garageHanding,
          finishedSqFt: d.finishedSqFt,
          garageSqFt: d.garageSqFt,
          bedrooms: d.bedrooms,
          baths: d.baths,
          stories: d.stories,
          plateHeightFt: d.plateHeightFt,
          roofPitch: d.roofPitch,
          exteriorFinishMix: d.exteriorFinishMix,
          modelName: d.modelName ?? null,
          parcelNumber: d.parcelNumber ?? null,
          zoning: d.zoning ?? null,
          lotAreaSqFt: d.lotAreaSqFt ?? null,
          lotPriceCents: canSeeInternal ? (d.lotPriceCents ?? null) : null,
          porchSqFt: d.porchSqFt ?? null,
          rearPorchSqFt: d.rearPorchSqFt ?? null,
          takeoffMetrics: d.takeoffMetrics ?? null,
          stage: 'plan_intake' as const,
          soldAmountCents: null,
          planRevision: initialRevisionLabel,
          createdAt: new Date().toISOString(),
        };

        demoStore.homes.unshift(newHome);
        if (normalizedInitialUpload) {
          demoStore.homePlanRevisions.unshift({
            id: `hpr-${crypto.randomUUID()}`,
            homeId: id,
            revisionLabel: normalizedInitialUpload.revisionLabel,
            fileType: normalizedInitialUpload.fileType,
            fileName: normalizedInitialUpload.fileName,
            contentType: normalizedInitialUpload.contentType,
            fileSizeBytes: normalizedInitialUpload.fileSizeBytes,
            storageKey: normalizedInitialUpload.storageKey,
            isRedline: normalizedInitialUpload.fileType === 'redlines',
            notes: null,
            uploadedBy: request.actor.userId ?? null,
            uploadedAt: new Date().toISOString(),
          });
        }
        const demoPlanQtyMap = new Map(
          resolvedPlanLibraryId
            ? demoStore.planLibraryQuantities
                .filter((q) => q.planId === resolvedPlanLibraryId)
                .map((q) => [q.costCode, q])
            : []
        );

        demoStore.estimates.set(id, {
          id: `est-${id}`,
          homeId: id,
          versionNumber: 1,
          status: 'draft',
          lines: COST_CODES.map((cc) => {
            const planQty = demoPlanQtyMap.get(cc.code);
            return {
              costCode: cc.code,
              costCodeName: cc.name,
              classificationCode: cc.classificationCode,
              classificationName: cc.classificationName,
              quantity: planQty ? planQty.quantity : cc.isEstimateable ? 1 : 0,
              unit: planQty ? planQty.unit : 'LS',
              quantitySource: planQty ? 'plan_library' : 'manual',
              pricingSource: cc.pricingSources[0] ?? 'none',
              selectedSubId: null,
              selectedSubName: null,
              unitPriceCents: 0,
              extendedCents: 0,
              isAllowanceOrFixed:
                cc.pricingSources[0] === 'fixed' || cc.pricingSources[0] === 'allowance',
              showOnHomeownerPdf: !cc.isInternalOnly,
              notes: '',
              competingSubQuotes: [],
            };
          }),
        });

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'HOME_INTAKE_CREATED',
          entityType: 'home',
          entityId: homeCode,
          homeId: id,
          ipAddress: request.ip,
          afterValues: {
            homeCode,
            planLibraryId: resolvedPlanLibraryId,
            planName: d.planName,
            finishedSqFt: d.finishedSqFt,
            modelName: newHome.modelName,
            parcelNumber: newHome.parcelNumber,
          },
        });

        return reply
          .status(201)
          .send({ home: serializeDemoHome(newHome, canSeeInternal, initialRevisionLabel) });
      }

      // Postgres mode
      const db = getDb();
      let planId: string | null = null;
      if (d.planLibraryId !== undefined) {
        if (!isValidUuid(d.planLibraryId)) {
          return reply.status(400).send({
            error: 'InvalidPlanLibraryId',
            message: 'Selected Plan Library entry does not exist or is inactive.',
          });
        }
        const [matchedPlan] = await db
          .select({ id: planLibrary.id })
          .from(planLibrary)
          .where(and(eq(planLibrary.id, d.planLibraryId), eq(planLibrary.active, true)))
          .limit(1);
        if (!matchedPlan) {
          return reply.status(400).send({
            error: 'InvalidPlanLibraryId',
            message: 'Selected Plan Library entry does not exist or is inactive.',
          });
        }
        planId = matchedPlan.id;
      }

      const [[subdivision], [existingHome]] = await Promise.all([
        db.select().from(subdivisions).where(eq(subdivisions.code, subCode)).limit(1),
        db.select({ id: homes.id }).from(homes).where(eq(homes.homeCode, homeCode)).limit(1),
      ]);

      if (!subdivision) {
        return reply.status(400).send({
          error: 'InvalidSubdivision',
          message: `Subdivision "${subCode}" does not exist.`,
        });
      }
      if (existingHome) {
        return reply.status(409).send({
          error: 'DuplicateHomeCode',
          message: `${homeCode} already exists.`,
        });
      }

      const [activeCodes, planQtys] = await Promise.all([
        db
          .select()
          .from(costCodes)
          .where(eq(costCodes.active, true))
          .orderBy(asc(costCodes.sortOrder)),
        planId
          ? db.select().from(planLibraryQuantities).where(eq(planLibraryQuantities.planId, planId))
          : Promise.resolve([]),
      ]);

      const planQtyMap = new Map(planQtys.map((q) => [q.costCode, q]));
      const initialRevisionLabel = normalizedInitialUpload?.revisionLabel ?? 'Rev 1';

      const createdHome = await db.transaction(async (tx) => {
        const [insertedHome] = await tx
          .insert(homes)
          .values({
            homeCode,
            subdivisionCode: subCode,
            lot: d.lot.trim(),
            address: d.address,
            planId,
            planName: d.planName,
            elevation: d.elevation,
            garageHanding: d.garageHanding,
            optionsJson: d.optionsSelected,
            finishedSqFt: d.finishedSqFt,
            garageSqFt: d.garageSqFt,
            bedrooms: d.bedrooms,
            baths: String(d.baths),
            stories: d.stories,
            plateHeightFt: String(d.plateHeightFt),
            roofPitch: d.roofPitch,
            exteriorFinishMix: d.exteriorFinishMix,
            modelName: d.modelName ?? null,
            parcelNumber: d.parcelNumber ?? null,
            zoning: d.zoning ?? null,
            lotAreaSqFt: d.lotAreaSqFt ?? null,
            lotPriceCents: canSeeInternal ? (d.lotPriceCents ?? null) : null,
            porchSqFt: d.porchSqFt ?? null,
            rearPorchSqFt: d.rearPorchSqFt ?? null,
            takeoffMetricsJson: d.takeoffMetrics ?? null,
            stage: 'plan_intake',
            soldAmountCents: null,
            createdBy: isValidUuid(request.actor.userId) ? request.actor.userId : null,
          })
          .returning();

        if (normalizedInitialUpload) {
          await tx.insert(homePlanRevisions).values({
            homeId: insertedHome!.id,
            revisionLabel: normalizedInitialUpload.revisionLabel,
            fileType: normalizedInitialUpload.fileType,
            fileName: normalizedInitialUpload.fileName,
            contentType: normalizedInitialUpload.contentType,
            fileSizeBytes: normalizedInitialUpload.fileSizeBytes,
            storageKey: normalizedInitialUpload.storageKey,
            isRedline: normalizedInitialUpload.fileType === 'redlines',
            notes: null,
            uploadedBy: isValidUuid(request.actor.userId) ? request.actor.userId : null,
          });
        }

        const [insertedEstimate] = await tx
          .insert(estimates)
          .values({
            homeId: insertedHome!.id,
            versionNumber: 1,
            status: 'draft',
          })
          .returning();

        if (activeCodes.length > 0) {
          await tx.insert(estimateLines).values(
            activeCodes.map((cc) => {
              const planQty = planQtyMap.get(cc.code);
              const defaultSource = cc.pricingSourcesJson[0] ?? 'none';
              return {
                estimateId: insertedEstimate!.id,
                costCode: cc.code,
                quantity: planQty ? planQty.quantity : cc.isEstimateable ? '1' : '0',
                unit: planQty ? planQty.unit : 'LS',
                quantitySource: planQty ? 'plan_library' : 'manual',
                pricingSource: defaultSource,
                selectedSubId: null,
                unitPriceCents: 0,
                extendedCents: 0,
                isAllowanceOrFixed: defaultSource === 'fixed' || defaultSource === 'allowance',
                showOnHomeownerPdf: !cc.isInternalOnly,
                notes: '',
              };
            })
          );
        }

        return insertedHome!;
      });

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'HOME_INTAKE_CREATED',
        entityType: 'home',
        entityId: homeCode,
        homeId: createdHome.id,
        ipAddress: request.ip,
        afterValues: {
          homeCode,
          planLibraryId: planId,
          planName: d.planName,
          finishedSqFt: d.finishedSqFt,
          modelName: createdHome.modelName,
          parcelNumber: createdHome.parcelNumber,
        },
      });

      return reply.status(201).send({
        home: serializeDbHome(createdHome, subdivision.name, initialRevisionLabel, canSeeInternal),
      });
    }
  );

  app.patch(
    '/api/homes/:id',
    {
      preHandler: [requirePermission('plans:intake')],
      schema: { tags: ['Homes & Plans'], summary: 'Update home specs and LK 25 takeoff metrics' },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = updateHomeSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;
      const canSeeInternal = canAccess(request.actor.role, 'financials:view_internal');

      if (isUsingDemoStore()) {
        const home = demoStore.homes.find((h) => h.id === id);
        if (!home) {
          return reply.status(404).send({ error: 'HomeNotFound' });
        }

        const beforeValues: Record<string, unknown> = {
          address: home.address,
          planName: home.planName,
          finishedSqFt: home.finishedSqFt,
          modelName: home.modelName ?? null,
          parcelNumber: home.parcelNumber ?? null,
          zoning: home.zoning ?? null,
          lotAreaSqFt: home.lotAreaSqFt ?? null,
          lotPriceCents: home.lotPriceCents ?? null,
          porchSqFt: home.porchSqFt ?? null,
          rearPorchSqFt: home.rearPorchSqFt ?? null,
          takeoffMetrics: home.takeoffMetrics ?? null,
        };

        if (d.address !== undefined) home.address = d.address;
        if (d.planName !== undefined) home.planName = d.planName;
        if (d.elevation !== undefined) home.elevation = d.elevation;
        if (d.garageHanding !== undefined) home.garageHanding = d.garageHanding;
        if (d.finishedSqFt !== undefined) home.finishedSqFt = d.finishedSqFt;
        if (d.garageSqFt !== undefined) home.garageSqFt = d.garageSqFt;
        if (d.bedrooms !== undefined) home.bedrooms = d.bedrooms;
        if (d.baths !== undefined) home.baths = d.baths;
        if (d.stories !== undefined) home.stories = d.stories;
        if (d.plateHeightFt !== undefined) {
          (home as DemoHome & { plateHeightFt?: number }).plateHeightFt = d.plateHeightFt;
        }
        if (d.roofPitch !== undefined) home.roofPitch = d.roofPitch;
        if (d.exteriorFinishMix !== undefined) home.exteriorFinishMix = d.exteriorFinishMix;
        if (d.modelName !== undefined) home.modelName = normalizeOptionalText(d.modelName) ?? null;
        if (d.parcelNumber !== undefined) home.parcelNumber = normalizeOptionalText(d.parcelNumber) ?? null;
        if (d.zoning !== undefined) home.zoning = normalizeOptionalText(d.zoning) ?? null;
        if (d.lotAreaSqFt !== undefined) home.lotAreaSqFt = d.lotAreaSqFt;
        if (canSeeInternal && d.lotPriceCents !== undefined) home.lotPriceCents = d.lotPriceCents;
        if (d.porchSqFt !== undefined) home.porchSqFt = d.porchSqFt;
        if (d.rearPorchSqFt !== undefined) home.rearPorchSqFt = d.rearPorchSqFt;
        if (d.takeoffMetrics !== undefined) {
          home.takeoffMetrics = normalizeTakeoffMetrics(d.takeoffMetrics) ?? null;
        }

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'HOME_UPDATED',
          entityType: 'home',
          entityId: home.homeCode,
          homeId: home.id,
          ipAddress: request.ip,
          beforeValues,
          afterValues: {
            address: home.address,
            planName: home.planName,
            finishedSqFt: home.finishedSqFt,
            modelName: home.modelName ?? null,
            parcelNumber: home.parcelNumber ?? null,
            zoning: home.zoning ?? null,
            lotAreaSqFt: home.lotAreaSqFt ?? null,
            lotPriceCents: home.lotPriceCents ?? null,
            porchSqFt: home.porchSqFt ?? null,
            rearPorchSqFt: home.rearPorchSqFt ?? null,
            takeoffMetrics: home.takeoffMetrics ?? null,
          },
        });

        const latestRev = [...demoStore.homePlanRevisions]
          .filter((r) => r.homeId === id)
          .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))[0];

        return { home: serializeDemoHome(home, canSeeInternal, latestRev?.revisionLabel) };
      }

      if (!isValidUuid(id)) {
        return reply.status(404).send({ error: 'HomeNotFound' });
      }

      const db = getDb();
      const [existing] = await db.select().from(homes).where(eq(homes.id, id)).limit(1);
      if (!existing) {
        return reply.status(404).send({ error: 'HomeNotFound' });
      }

      const updates: {
        address?: string;
        planName?: string;
        elevation?: string;
        garageHanding?: string;
        optionsJson?: string[];
        finishedSqFt?: number;
        garageSqFt?: number;
        bedrooms?: number;
        baths?: string;
        stories?: number;
        plateHeightFt?: string;
        roofPitch?: string;
        exteriorFinishMix?: string;
        modelName?: string | null;
        parcelNumber?: string | null;
        zoning?: string | null;
        lotAreaSqFt?: number | null;
        lotPriceCents?: number | null;
        porchSqFt?: number | null;
        rearPorchSqFt?: number | null;
        takeoffMetricsJson?: HomeTakeoffMetrics | null;
        updatedAt: Date;
      } = { updatedAt: new Date() };

      if (d.address !== undefined) updates.address = d.address;
      if (d.planName !== undefined) updates.planName = d.planName;
      if (d.elevation !== undefined) updates.elevation = d.elevation;
      if (d.garageHanding !== undefined) updates.garageHanding = d.garageHanding;
      if (d.optionsSelected !== undefined) updates.optionsJson = d.optionsSelected;
      if (d.finishedSqFt !== undefined) updates.finishedSqFt = d.finishedSqFt;
      if (d.garageSqFt !== undefined) updates.garageSqFt = d.garageSqFt;
      if (d.bedrooms !== undefined) updates.bedrooms = d.bedrooms;
      if (d.baths !== undefined) updates.baths = String(d.baths);
      if (d.stories !== undefined) updates.stories = d.stories;
      if (d.plateHeightFt !== undefined) updates.plateHeightFt = String(d.plateHeightFt);
      if (d.roofPitch !== undefined) updates.roofPitch = d.roofPitch;
      if (d.exteriorFinishMix !== undefined) updates.exteriorFinishMix = d.exteriorFinishMix;
      if (d.modelName !== undefined) updates.modelName = normalizeOptionalText(d.modelName);
      if (d.parcelNumber !== undefined) updates.parcelNumber = normalizeOptionalText(d.parcelNumber);
      if (d.zoning !== undefined) updates.zoning = normalizeOptionalText(d.zoning);
      if (d.lotAreaSqFt !== undefined) updates.lotAreaSqFt = d.lotAreaSqFt;
      if (canSeeInternal && d.lotPriceCents !== undefined) updates.lotPriceCents = d.lotPriceCents;
      if (d.porchSqFt !== undefined) updates.porchSqFt = d.porchSqFt;
      if (d.rearPorchSqFt !== undefined) updates.rearPorchSqFt = d.rearPorchSqFt;
      if (d.takeoffMetrics !== undefined) {
        updates.takeoffMetricsJson = normalizeTakeoffMetrics(d.takeoffMetrics);
      }

      const [updated] = await db
        .update(homes)
        .set(updates)
        .where(eq(homes.id, id))
        .returning();

      const [[sub], [latestRev]] = await Promise.all([
        db
          .select()
          .from(subdivisions)
          .where(eq(subdivisions.code, updated!.subdivisionCode))
          .limit(1),
        db
          .select()
          .from(homePlanRevisions)
          .where(eq(homePlanRevisions.homeId, id))
          .orderBy(desc(homePlanRevisions.uploadedAt))
          .limit(1),
      ]);

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'HOME_UPDATED',
        entityType: 'home',
        entityId: updated!.homeCode,
        homeId: id,
        ipAddress: request.ip,
        beforeValues: {
          address: existing.address,
          planName: existing.planName,
          finishedSqFt: existing.finishedSqFt,
          modelName: existing.modelName,
          parcelNumber: existing.parcelNumber,
          zoning: existing.zoning,
          lotAreaSqFt: existing.lotAreaSqFt,
          lotPriceCents: existing.lotPriceCents,
          porchSqFt: existing.porchSqFt,
          rearPorchSqFt: existing.rearPorchSqFt,
          takeoffMetrics: existing.takeoffMetricsJson,
        },
        afterValues: {
          address: updated!.address,
          planName: updated!.planName,
          finishedSqFt: updated!.finishedSqFt,
          modelName: updated!.modelName,
          parcelNumber: updated!.parcelNumber,
          zoning: updated!.zoning,
          lotAreaSqFt: updated!.lotAreaSqFt,
          lotPriceCents: updated!.lotPriceCents,
          porchSqFt: updated!.porchSqFt,
          rearPorchSqFt: updated!.rearPorchSqFt,
          takeoffMetrics: updated!.takeoffMetricsJson,
        },
      });

      return {
        home: serializeDbHome(
          updated!,
          sub?.name ?? updated!.subdivisionCode,
          latestRev?.revisionLabel ?? 'Rev 1',
          canSeeInternal
        ),
      };
    }
  );

  app.get(
    '/api/homes/:id/revisions',
    { schema: { tags: ['Homes & Plans'], summary: 'List plan and redline revisions for a home' } },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const access = await verifyHomeAccess(id, request.actor);
      if (!access.ok) {
        return reply.status(access.status).send({ error: access.error });
      }

      if (access.mode === 'demo') {
        const rows = demoStore.homePlanRevisions
          .filter((r) => r.homeId === id)
          .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
        return { revisions: rows.map(serializeRevision) };
      }

      const db = getDb();
      const rows = await db
        .select()
        .from(homePlanRevisions)
        .where(eq(homePlanRevisions.homeId, id))
        .orderBy(desc(homePlanRevisions.uploadedAt));
      return { revisions: rows.map(serializeRevision) };
    }
  );

  app.post(
    '/api/homes/:id/revisions/upload-url',
    {
      preHandler: [requirePermission('plans:intake')],
      schema: { tags: ['Homes & Plans'], summary: 'Generate presigned upload URL for a plan or redline revision' },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const access = await verifyHomeAccess(id, request.actor);
      if (!access.ok) {
        return reply.status(access.status).send({ error: access.error });
      }

      const parsed = revisionUploadUrlSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }

      const { fileName, contentType, fileSizeBytes } = parsed.data;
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

      const sanitizedFileName = sanitizeFileName(fileName);
      const storageKey = `homes/${id}/plans/${crypto.randomUUID()}-${sanitizedFileName}`;
      const { url: uploadUrl, expiresIn } = await getPresignedUploadUrl(
        storageKey,
        normalizedContentType
      );

      return { uploadUrl, storageKey, expiresIn };
    }
  );

  app.post(
    '/api/homes/:id/revisions',
    {
      preHandler: [requirePermission('plans:intake')],
      schema: { tags: ['Homes & Plans'], summary: 'Record an uploaded plan or redline revision for a home' },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const access = await verifyHomeAccess(id, request.actor);
      if (!access.ok) {
        return reply.status(access.status).send({ error: access.error });
      }

      const parsed = createHomePlanRevisionSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;

      const expectedPrefix = `homes/${id}/plans/`;
      if (!hasValidStorageKeyPrefix(d.storageKey, expectedPrefix)) {
        return reply.status(400).send({
          error: 'InvalidStorageKey',
          message: `Storage key must start with "${expectedPrefix}" and contain no path traversal.`,
        });
      }

      const normalizedContentType = normalizeMimeType(d.contentType);
      if (!validateAllowedMimeType(normalizedContentType)) {
        return reply.status(400).send({
          error: 'UnsupportedMediaType',
          message:
            'Only PDF, PNG, JPEG, and WebP files are allowed (application/pdf, image/png, image/jpeg, image/webp).',
        });
      }

      const maxPlanUploadMb = await getMaxPlanUploadMb();
      try {
        validateUploadSize(d.fileSizeBytes, maxPlanUploadMb);
      } catch (err) {
        return reply.status(413).send({
          error: 'PayloadTooLarge',
          message: err instanceof Error ? err.message : 'File exceeds maximum upload size.',
        });
      }

      if (access.mode === 'demo') {
        const created: DemoHomePlanRevision = {
          id: `hpr-${crypto.randomUUID()}`,
          homeId: id,
          revisionLabel: d.revisionLabel.trim(),
          fileType: d.fileType,
          fileName: d.fileName.trim(),
          contentType: normalizedContentType,
          fileSizeBytes: d.fileSizeBytes,
          storageKey: d.storageKey,
          isRedline: d.isRedline,
          notes: d.notes?.trim() || null,
          uploadedBy: request.actor.userId ?? null,
          uploadedAt: new Date().toISOString(),
        };
        demoStore.homePlanRevisions.unshift(created);
        access.home.planRevision = created.revisionLabel;

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'HOME_PLAN_REVISION_UPLOADED',
          entityType: 'home_plan_revision',
          entityId: created.id,
          homeId: id,
          ipAddress: request.ip,
          afterValues: {
            revisionLabel: created.revisionLabel,
            fileType: created.fileType,
            fileName: created.fileName,
            isRedline: created.isRedline,
            storageKey: created.storageKey,
          },
        });

        return reply.status(201).send({ revision: serializeRevision(created) });
      }

      const db = getDb();
      const [inserted] = await db
        .insert(homePlanRevisions)
        .values({
          homeId: id,
          revisionLabel: d.revisionLabel.trim(),
          fileType: d.fileType,
          fileName: d.fileName.trim(),
          contentType: normalizedContentType,
          fileSizeBytes: d.fileSizeBytes,
          storageKey: d.storageKey,
          isRedline: d.isRedline,
          notes: d.notes?.trim() || null,
          uploadedBy: isValidUuid(request.actor.userId) ? request.actor.userId : null,
        })
        .returning();

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'HOME_PLAN_REVISION_UPLOADED',
        entityType: 'home_plan_revision',
        entityId: inserted!.id,
        homeId: id,
        ipAddress: request.ip,
        afterValues: {
          revisionLabel: inserted!.revisionLabel,
          fileType: inserted!.fileType,
          fileName: inserted!.fileName,
          isRedline: inserted!.isRedline,
          storageKey: inserted!.storageKey,
        },
      });

      return reply.status(201).send({ revision: serializeRevision(inserted!) });
    }
  );

  app.get(
    '/api/homes/:id/revisions/:revId/download',
    { schema: { tags: ['Homes & Plans'], summary: 'Get expiring download URL for a home plan or redline revision' } },
    async (request, reply) => {
      const { id, revId } = request.params as { id: string; revId: string };
      const access = await verifyHomeAccess(id, request.actor);
      if (!access.ok) {
        return reply.status(access.status).send({ error: access.error });
      }

      let rev: DemoHomePlanRevision | typeof homePlanRevisions.$inferSelect | undefined;
      if (access.mode === 'demo') {
        rev = demoStore.homePlanRevisions.find((r) => r.id === revId && r.homeId === id);
      } else {
        if (!isValidUuid(revId)) {
          return reply.status(404).send({ error: 'RevisionNotFound' });
        }
        const db = getDb();
        const [row] = await db
          .select()
          .from(homePlanRevisions)
          .where(and(eq(homePlanRevisions.id, revId), eq(homePlanRevisions.homeId, id)))
          .limit(1);
        rev = row;
      }

      if (!rev) {
        return reply.status(404).send({ error: 'RevisionNotFound' });
      }

      if (!isSafeStorageKey(rev.storageKey)) {
        return reply.status(400).send({ error: 'InvalidStorageKey' });
      }

      const { url, expiresIn } = await getPresignedDownloadUrl(rev.storageKey);

      return {
        downloadUrl: url,
        fileName: rev.fileName,
        contentType: rev.contentType,
        expiresIn,
      };
    }
  );

  app.patch(
    '/api/homes/:id/revisions/:revId',
    {
      preHandler: [requirePermission('plans:intake')],
      schema: { tags: ['Homes & Plans'], summary: 'Edit metadata on an existing home plan or redline revision' },
    },
    async (request, reply) => {
      const { id, revId } = request.params as { id: string; revId: string };
      const access = await verifyHomeAccess(id, request.actor);
      if (!access.ok) {
        return reply.status(access.status).send({ error: access.error });
      }

      const parsed = updateHomePlanRevisionSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;

      if (d.revisionLabel !== undefined && d.revisionLabel.trim().length === 0) {
        return reply.status(400).send({
          error: 'ValidationError',
          message: 'revisionLabel cannot be empty.',
        });
      }

      if (access.mode === 'demo') {
        const rev = demoStore.homePlanRevisions.find((r) => r.id === revId && r.homeId === id);
        if (!rev) {
          return reply.status(404).send({ error: 'RevisionNotFound' });
        }

        const beforeValues = {
          revisionLabel: rev.revisionLabel,
          fileType: rev.fileType,
          isRedline: rev.isRedline,
          notes: rev.notes,
        };

        if (d.revisionLabel !== undefined) rev.revisionLabel = d.revisionLabel.trim();
        if (d.fileType !== undefined) rev.fileType = d.fileType;
        if (d.isRedline !== undefined) rev.isRedline = d.isRedline;
        if (d.notes !== undefined) rev.notes = normalizeOptionalText(d.notes) ?? null;

        const latestRev = [...demoStore.homePlanRevisions]
          .filter((r) => r.homeId === id)
          .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))[0];
        if (latestRev?.id === rev.id) {
          access.home.planRevision = rev.revisionLabel;
        }

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'HOME_PLAN_REVISION_UPDATED',
          entityType: 'home_plan_revision',
          entityId: rev.id,
          homeId: id,
          ipAddress: request.ip,
          beforeValues,
          afterValues: {
            homeCode: access.home.homeCode,
            revId: rev.id,
            revisionLabel: rev.revisionLabel,
            fileType: rev.fileType,
            isRedline: rev.isRedline,
            notes: rev.notes,
          },
        });

        return { revision: serializeRevision(rev) };
      }

      if (!isValidUuid(revId)) {
        return reply.status(404).send({ error: 'RevisionNotFound' });
      }
      const db = getDb();
      const [existing] = await db
        .select()
        .from(homePlanRevisions)
        .where(and(eq(homePlanRevisions.id, revId), eq(homePlanRevisions.homeId, id)))
        .limit(1);
      if (!existing) {
        return reply.status(404).send({ error: 'RevisionNotFound' });
      }

      const updates: Partial<typeof homePlanRevisions.$inferInsert> = {};
      if (d.revisionLabel !== undefined) updates.revisionLabel = d.revisionLabel.trim();
      if (d.fileType !== undefined) updates.fileType = d.fileType;
      if (d.isRedline !== undefined) updates.isRedline = d.isRedline;
      if (d.notes !== undefined) updates.notes = normalizeOptionalText(d.notes) ?? null;

      const updated =
        Object.keys(updates).length > 0
          ? (
              await db
                .update(homePlanRevisions)
                .set(updates)
                .where(and(eq(homePlanRevisions.id, revId), eq(homePlanRevisions.homeId, id)))
                .returning()
            )[0]!
          : existing;

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'HOME_PLAN_REVISION_UPDATED',
        entityType: 'home_plan_revision',
        entityId: updated.id,
        homeId: id,
        ipAddress: request.ip,
        beforeValues: {
          revisionLabel: existing.revisionLabel,
          fileType: existing.fileType,
          isRedline: existing.isRedline,
          notes: existing.notes,
        },
        afterValues: {
          homeCode: access.home.homeCode,
          revId: updated.id,
          revisionLabel: updated.revisionLabel,
          fileType: updated.fileType,
          isRedline: updated.isRedline,
          notes: updated.notes,
        },
      });

      return { revision: serializeRevision(updated) };
    }
  );

  app.post(
    '/api/homes/:id/save-to-plan-library',
    {
      preHandler: [requirePermission('plans:intake')],
      schema: {
        tags: ['Homes & Plans', 'Plan Library'],
        summary: 'Save or update a Standard Plan Library entry from a home (specs + takeoff quantities/units only)',
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const access = await verifyHomeAccess(id, request.actor);
      if (!access.ok) {
        return reply.status(access.status).send({ error: access.error });
      }

      const parsed = saveHomeToPlanLibrarySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;

      if (access.mode === 'demo') {
        const home = access.home as DemoHome & { plateHeightFt?: number };
        const estimate = demoStore.estimates.get(id);
        const capturedLines = d.includeQuantities
          ? (estimate?.lines ?? [])
              .filter((l) => l.quantity > 0)
              .map((l) => ({
                costCode: l.costCode,
                quantity: l.quantity,
                unit: l.unit,
                sourceNote: `Captured from ${home.homeCode}`,
              }))
          : [];

        const now = new Date().toISOString();
        let savedPlan: DemoPlanLibraryItem;

        if (d.mode === 'update') {
          const targetId = d.targetPlanId!.trim();
          const existing = demoStore.planLibrary.find((p) => p.id === targetId && p.active);
          if (!existing) {
            return reply.status(404).send({ error: 'PlanLibraryNotFound' });
          }

          existing.modelName = home.modelName ?? null;
          existing.defaultElevation = home.elevation;
          existing.defaultGarageHanding = home.garageHanding;
          existing.baseFinishedSqFt = home.finishedSqFt;
          existing.baseGarageSqFt = home.garageSqFt;
          existing.porchSqFt = home.porchSqFt ?? null;
          existing.rearPorchSqFt = home.rearPorchSqFt ?? null;
          existing.bedrooms = home.bedrooms;
          existing.baths = home.baths;
          existing.stories = home.stories;
          existing.plateHeightFt = home.plateHeightFt ?? existing.plateHeightFt ?? 9;
          existing.roofPitch = home.roofPitch;
          existing.exteriorFinishMix = home.exteriorFinishMix;
          existing.defaultTakeoffMetrics = home.takeoffMetrics ?? null;
          if (d.notes !== undefined) {
            existing.notes = normalizeOptionalText(d.notes) ?? null;
          }
          existing.updatedAt = now;

          if (d.includeQuantities) {
            for (let i = demoStore.planLibraryQuantities.length - 1; i >= 0; i--) {
              if (demoStore.planLibraryQuantities[i]!.planId === targetId) {
                demoStore.planLibraryQuantities.splice(i, 1);
              }
            }
            const nextQtys: DemoPlanLibraryQuantity[] = capturedLines.map((line) => ({
              id: `plq-${crypto.randomUUID()}`,
              planId: targetId,
              costCode: line.costCode,
              quantity: line.quantity,
              unit: line.unit,
              sourceNote: line.sourceNote,
              updatedAt: now,
            }));
            demoStore.planLibraryQuantities.push(...nextQtys);
          }

          home.planLibraryId = existing.id;
          savedPlan = existing;
        } else {
          const planName = d.planName!.trim();
          if (!planName) {
            return reply.status(400).send({ error: 'ValidationError', message: 'planName is required.' });
          }
          const dup = demoStore.planLibrary.some(
            (p) => p.active && p.planName.trim().toLowerCase() === planName.toLowerCase()
          );
          if (dup) {
            return reply.status(409).send({
              error: 'DuplicatePlanName',
              message: `A plan named "${planName}" already exists in the Plan Library.`,
            });
          }

          const created: DemoPlanLibraryItem = {
            id: `plan-${crypto.randomUUID()}`,
            planName,
            modelName: home.modelName ?? null,
            defaultElevation: home.elevation,
            defaultGarageHanding: home.garageHanding,
            baseFinishedSqFt: home.finishedSqFt,
            baseGarageSqFt: home.garageSqFt,
            porchSqFt: home.porchSqFt ?? null,
            rearPorchSqFt: home.rearPorchSqFt ?? null,
            bedrooms: home.bedrooms,
            baths: home.baths,
            stories: home.stories,
            plateHeightFt: home.plateHeightFt ?? 9,
            roofPitch: home.roofPitch,
            exteriorFinishMix: home.exteriorFinishMix,
            defaultTakeoffMetrics: home.takeoffMetrics ?? null,
            masterPlanFileName: null,
            masterPlanStorageKey: null,
            masterPlanContentType: null,
            masterPlanFileSizeBytes: null,
            notes: d.notes !== undefined ? (normalizeOptionalText(d.notes) ?? null) : null,
            active: true,
            createdAt: now,
            updatedAt: now,
          };
          demoStore.planLibrary.push(created);

          if (d.includeQuantities && capturedLines.length > 0) {
            demoStore.planLibraryQuantities.push(
              ...capturedLines.map((line) => ({
                id: `plq-${crypto.randomUUID()}`,
                planId: created.id,
                costCode: line.costCode,
                quantity: line.quantity,
                unit: line.unit,
                sourceNote: line.sourceNote,
                updatedAt: now,
              }))
            );
          }

          home.planLibraryId = created.id;
          savedPlan = created;
        }

        const quantitiesSavedCount = d.includeQuantities ? capturedLines.length : 0;
        const totalPlanQtyCount = demoStore.planLibraryQuantities.filter(
          (q) => q.planId === savedPlan.id
        ).length;

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'PLAN_LIBRARY_SAVED_FROM_HOME',
          entityType: 'plan_library',
          entityId: savedPlan.id,
          homeId: id,
          ipAddress: request.ip,
          afterValues: {
            homeCode: home.homeCode,
            planId: savedPlan.id,
            mode: d.mode,
            quantitiesSavedCount,
          },
        });

        return reply.status(d.mode === 'create' ? 201 : 200).send({
          plan: serializeDemoPlan(savedPlan, totalPlanQtyCount),
          quantitiesSavedCount,
          homePlanLibraryId: savedPlan.id,
        });
      }

      // Postgres mode
      const db = getDb();
      const home = access.home;

      const [latestEst] = await db
        .select({ id: estimates.id })
        .from(estimates)
        .where(eq(estimates.homeId, id))
        .orderBy(desc(estimates.versionNumber))
        .limit(1);

      const estLines =
        d.includeQuantities && latestEst
          ? await db
              .select({
                costCode: estimateLines.costCode,
                quantity: estimateLines.quantity,
                unit: estimateLines.unit,
              })
              .from(estimateLines)
              .where(eq(estimateLines.estimateId, latestEst.id))
          : [];

      const capturedLines = d.includeQuantities
        ? estLines
            .filter((l) => Number(l.quantity) > 0)
            .map((l) => ({
              costCode: l.costCode,
              quantity: String(Number(l.quantity)),
              unit: l.unit,
              sourceNote: `Captured from ${home.homeCode}`,
            }))
        : [];

      const now = new Date();
      let savedPlanRow: typeof planLibrary.$inferSelect;

      if (d.mode === 'update') {
        const targetId = d.targetPlanId!.trim();
        if (!isValidUuid(targetId)) {
          return reply.status(404).send({ error: 'PlanLibraryNotFound' });
        }
        const [existing] = await db
          .select()
          .from(planLibrary)
          .where(and(eq(planLibrary.id, targetId), eq(planLibrary.active, true)))
          .limit(1);
        if (!existing) {
          return reply.status(404).send({ error: 'PlanLibraryNotFound' });
        }

        savedPlanRow = await db.transaction(async (tx) => {
          const [updatedPlan] = await tx
            .update(planLibrary)
            .set({
              modelName: home.modelName ?? null,
              defaultElevation: home.elevation,
              defaultGarageHanding: home.garageHanding,
              baseFinishedSqFt: home.finishedSqFt,
              baseGarageSqFt: home.garageSqFt,
              porchSqFt: home.porchSqFt ?? null,
              rearPorchSqFt: home.rearPorchSqFt ?? null,
              bedrooms: home.bedrooms,
              baths: home.baths,
              stories: home.stories,
              plateHeightFt: home.plateHeightFt,
              roofPitch: home.roofPitch,
              exteriorFinishMix: home.exteriorFinishMix,
              defaultTakeoffMetricsJson: home.takeoffMetricsJson ?? null,
              notes: d.notes !== undefined ? (normalizeOptionalText(d.notes) ?? null) : existing.notes,
              updatedAt: now,
            })
            .where(eq(planLibrary.id, targetId))
            .returning();

          if (d.includeQuantities) {
            await tx.delete(planLibraryQuantities).where(eq(planLibraryQuantities.planId, targetId));
            if (capturedLines.length > 0) {
              await tx.insert(planLibraryQuantities).values(
                capturedLines.map((line) => ({
                  planId: targetId,
                  costCode: line.costCode,
                  quantity: line.quantity,
                  unit: line.unit,
                  sourceNote: line.sourceNote,
                  updatedAt: now,
                }))
              );
            }
          }

          await tx
            .update(homes)
            .set({ planId: targetId, updatedAt: now })
            .where(eq(homes.id, id));

          return updatedPlan!;
        });
      } else {
        const planName = d.planName!.trim();
        if (!planName) {
          return reply.status(400).send({ error: 'ValidationError', message: 'planName is required.' });
        }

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

        try {
          savedPlanRow = await db.transaction(async (tx) => {
            const [createdPlan] = await tx
              .insert(planLibrary)
              .values({
                planName,
                modelName: home.modelName ?? null,
                defaultElevation: home.elevation,
                defaultGarageHanding: home.garageHanding,
                baseFinishedSqFt: home.finishedSqFt,
                baseGarageSqFt: home.garageSqFt,
                porchSqFt: home.porchSqFt ?? null,
                rearPorchSqFt: home.rearPorchSqFt ?? null,
                bedrooms: home.bedrooms,
                baths: home.baths,
                stories: home.stories,
                plateHeightFt: home.plateHeightFt,
                roofPitch: home.roofPitch,
                exteriorFinishMix: home.exteriorFinishMix,
                defaultTakeoffMetricsJson: home.takeoffMetricsJson ?? null,
                notes: d.notes !== undefined ? (normalizeOptionalText(d.notes) ?? null) : null,
                active: true,
                createdAt: now,
                updatedAt: now,
              })
              .returning();

            if (d.includeQuantities && capturedLines.length > 0) {
              await tx.insert(planLibraryQuantities).values(
                capturedLines.map((line) => ({
                  planId: createdPlan!.id,
                  costCode: line.costCode,
                  quantity: line.quantity,
                  unit: line.unit,
                  sourceNote: line.sourceNote,
                  updatedAt: now,
                }))
              );
            }

            await tx
              .update(homes)
              .set({ planId: createdPlan!.id, updatedAt: now })
              .where(eq(homes.id, id));

            return createdPlan!;
          });
        } catch (err) {
          if ((err as { code?: string })?.code === '23505') {
            return reply.status(409).send({
              error: 'DuplicatePlanName',
              message: `A plan named "${planName}" already exists in the Plan Library.`,
            });
          }
          throw err;
        }
      }

      const [qtyCountRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(planLibraryQuantities)
        .where(eq(planLibraryQuantities.planId, savedPlanRow.id));

      const quantitiesSavedCount = d.includeQuantities ? capturedLines.length : 0;

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'PLAN_LIBRARY_SAVED_FROM_HOME',
        entityType: 'plan_library',
        entityId: savedPlanRow.id,
        homeId: id,
        ipAddress: request.ip,
        afterValues: {
          homeCode: home.homeCode,
          planId: savedPlanRow.id,
          mode: d.mode,
          quantitiesSavedCount,
        },
      });

      return reply.status(d.mode === 'create' ? 201 : 200).send({
        plan: serializeDbPlan(savedPlanRow, Number(qtyCountRow?.count ?? 0)),
        quantitiesSavedCount,
        homePlanLibraryId: savedPlanRow.id,
      });
    }
  );
}
