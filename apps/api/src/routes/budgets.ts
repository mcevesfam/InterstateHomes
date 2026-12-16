import type { FastifyInstance } from 'fastify';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  type BudgetSheetPdfData,
  type HomeTakeoffMetrics,
  INTERNAL_ONLY_COST_CODES,
  type PoKind,
  calculateFinalBudget,
  canAccess,
  costCodeTextSchema,
} from '@interstate/shared';
import { demoStore } from '../data/demo-store.js';
import { getDb } from '../db/client.js';
import {
  costClassifications,
  costCodes,
  estimateLines,
  estimates,
  homeBudgetFixedLines,
  homes,
  jobCostBudgets,
  purchaseOrders,
  subCompanies,
  subdivisions,
} from '../db/schema/index.js';
import {
  isUsingDemoStore,
  requirePermission,
  requireRecentReauth,
} from '../security/auth-plugin.js';
import { isValidUuid, writeAuditLog } from '../security/audit.js';
import { generateBudgetSheetPdf } from '../services/pdf-generator.js';

const fixedLineSchema = z.object({
  costCode: costCodeTextSchema,
  amountCents: z.number().int().nonnegative(),
  note: z.string().max(500).default(''),
});

interface NormalizedBudgetLineInput {
  costCode: string;
  costCodeName: string;
  classificationCode: string;
  classificationName: string;
  pricingSource: 'sub' | 'supplier' | 'fixed' | 'allowance' | 'none';
  selectedSubName: string | null;
  notes: string | null;
  baseBudgetCents?: number | null;
  estimatedAmountCents: number;
  isAllowanceOrFixed: boolean;
}

interface NormalizedBudgetHomeInput {
  homeId: string;
  homeCode: string;
  subdivisionName: string;
  lot: string;
  address: string;
  planName: string;
  modelName: string | null;
  elevation: string | null;
  parcelNumber: string | null;
  zoning: string | null;
  finishedSqFt: number;
  garageSqFt: number;
  porchSqFt: number | null;
  rearPorchSqFt: number | null;
  lotAreaSqFt: number | null;
  lotPriceCents: number | null;
  soldAmountCents: number | null;
  stage: string;
  estimateVersion: number;
  takeoffMetrics: HomeTakeoffMetrics | null;
}

function buildHomeBudgetBundle(params: {
  home: NormalizedBudgetHomeInput;
  lines: NormalizedBudgetLineInput[];
  pos: Array<{ costCode: string; totalCents: number; status: string; poKind?: PoKind }>;
  fixed: Array<{ costCode: string; amountCents: number }>;
  canSeeInternal: boolean;
  generatedBy?: string | null;
}) {
  const visibleLines = params.lines.filter(
    (l) => params.canSeeInternal || !INTERNAL_ONLY_COST_CODES.has(l.costCode)
  );
  const metaByCode = new Map(visibleLines.map((l) => [l.costCode, l]));

  const calc = calculateFinalBudget(
    visibleLines.map((l) => ({
      costCode: l.costCode,
      costCodeName: l.costCodeName,
      pricingSource: l.pricingSource,
      baseBudgetCents: l.baseBudgetCents ?? undefined,
      estimatedAmountCents: l.estimatedAmountCents,
      isAllowanceOrFixed: l.isAllowanceOrFixed,
    })),
    params.pos,
    params.fixed
  );

  const gatedLotPriceCents = params.canSeeInternal ? params.home.lotPriceCents : null;
  const gatedSoldAmountCents = params.canSeeInternal ? params.home.soldAmountCents : null;

  const summary = {
    homeId: params.home.homeId,
    homeCode: params.home.homeCode,
    subdivisionName: params.home.subdivisionName,
    lot: params.home.lot,
    address: params.home.address,
    planName: params.home.planName,
    stage: params.home.stage,
    estimateVersion: params.home.estimateVersion,
    homeTakeoff: {
      modelName: params.home.modelName,
      parcelNumber: params.home.parcelNumber,
      zoning: params.home.zoning,
      lotAreaSqFt: params.home.lotAreaSqFt,
      lotPriceCents: gatedLotPriceCents,
      takeoffMetrics: params.home.takeoffMetrics,
    },
    ...calc,
  };

  const pdfData: BudgetSheetPdfData = {
    homeCode: params.home.homeCode,
    subdivisionName: params.home.subdivisionName,
    lot: params.home.lot,
    address: params.home.address,
    planName: params.home.planName,
    modelName: params.home.modelName,
    elevation: params.home.elevation,
    parcelNumber: params.home.parcelNumber,
    zoning: params.home.zoning,
    finishedSqFt: params.home.finishedSqFt,
    garageSqFt: params.home.garageSqFt,
    porchSqFt: params.home.porchSqFt,
    rearPorchSqFt: params.home.rearPorchSqFt,
    lotAreaSqFt: params.home.lotAreaSqFt,
    lotPriceCents: gatedLotPriceCents,
    soldAmountCents: gatedSoldAmountCents,
    stage: params.home.stage,
    estimateVersion: params.home.estimateVersion,
    generatedAt: new Date().toISOString(),
    generatedBy: params.generatedBy ?? null,
    takeoffMetrics: params.home.takeoffMetrics,
    lines: calc.lines.map((l) => {
      const meta = metaByCode.get(l.costCode);
      return {
        ...l,
        classificationCode: meta?.classificationCode,
        classificationName: meta?.classificationName,
        pricingSource: meta?.pricingSource,
        selectedSubName: meta?.selectedSubName ?? null,
        notes: meta?.notes ?? null,
      };
    }),
    totalBaseBudgetCents: calc.totalBaseBudgetCents,
    totalEstimatedCents: calc.totalEstimatedCents,
    totalEstimatedFinalCents: calc.totalEstimatedFinalCents,
    totalSignedPoCents: calc.totalSignedPoCents,
    totalFixedCents: calc.totalFixedCents,
    totalBillsAndPosCents: calc.totalBillsAndPosCents,
    totalFinalBudgetCents: calc.totalFinalBudgetCents,
    totalVarianceCents: calc.totalVarianceCents,
    totalVarianceVsBaseCents: calc.totalVarianceVsBaseCents,
    canApprove: calc.canApprove,
    blockingCostCodes: calc.blockingCostCodes,
  };

  return { summary, pdfData };
}

function neutralizeCsvText(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

function formatCentsForCsv(cents: number): string {
  return (cents / 100).toFixed(2);
}

function sanitizeFilenameSegment(raw: string): string {
  return raw.replace(/["\\\r\n/]/g, '-');
}

function buildDemoBudgetBundle(homeId: string, canSeeInternal: boolean, generatedBy?: string | null) {
  const home = demoStore.homes.find((h) => h.id === homeId);
  if (!home) return null;
  const est = demoStore.estimates.get(home.id);
  const pos = demoStore.purchaseOrders.filter((p) => p.homeId === home.id);
  const fixed = demoStore.fixedBudgetEntries.filter((f) => f.homeId === home.id);

  return buildHomeBudgetBundle({
    home: {
      homeId: home.id,
      homeCode: home.homeCode,
      subdivisionName: home.subdivisionName,
      lot: home.lot,
      address: home.address,
      planName: home.planName,
      modelName: home.modelName ?? null,
      elevation: home.elevation ?? null,
      parcelNumber: home.parcelNumber ?? null,
      zoning: home.zoning ?? null,
      finishedSqFt: home.finishedSqFt,
      garageSqFt: home.garageSqFt,
      porchSqFt: home.porchSqFt ?? null,
      rearPorchSqFt: home.rearPorchSqFt ?? null,
      lotAreaSqFt: home.lotAreaSqFt ?? null,
      lotPriceCents: home.lotPriceCents ?? null,
      soldAmountCents: home.soldAmountCents ?? null,
      stage: home.stage,
      estimateVersion: est?.versionNumber ?? 1,
      takeoffMetrics: home.takeoffMetrics ?? null,
    },
    lines: (est?.lines ?? []).map((l) => ({
      costCode: l.costCode,
      costCodeName: l.costCodeName,
      classificationCode: l.classificationCode,
      classificationName: l.classificationName,
      pricingSource: l.pricingSource,
      selectedSubName: l.selectedSubName,
      notes: l.notes ?? null,
      baseBudgetCents: l.baseBudgetCents ?? null,
      estimatedAmountCents: l.extendedCents,
      isAllowanceOrFixed: l.isAllowanceOrFixed,
    })),
    pos: pos.map((p) => ({
      costCode: p.costCode,
      totalCents: p.totalCents,
      status: p.status,
      poKind: p.poKind,
    })),
    fixed: fixed.map((f) => ({ costCode: f.costCode, amountCents: f.amountCents })),
    canSeeInternal,
    generatedBy,
  });
}

async function loadPostgresBudgetBundle(
  homeId: string,
  canSeeInternal: boolean,
  generatedBy?: string | null
) {
  if (!isValidUuid(homeId)) return null;
  const db = getDb();
  const [[home], [est]] = await Promise.all([
    db.select().from(homes).where(eq(homes.id, homeId)).limit(1),
    db
      .select()
      .from(estimates)
      .where(eq(estimates.homeId, homeId))
      .orderBy(desc(estimates.versionNumber))
      .limit(1),
  ]);
  if (!home) return null;

  const [subdivisionRows, codeRows, clsRows, subRows, lineRows, homePos, homeFixed] =
    await Promise.all([
      db.select().from(subdivisions).where(eq(subdivisions.code, home.subdivisionCode)).limit(1),
      db.select().from(costCodes),
      db.select().from(costClassifications),
      db.select({ id: subCompanies.id, legalName: subCompanies.legalName }).from(subCompanies),
      est ? db.select().from(estimateLines).where(eq(estimateLines.estimateId, est.id)) : Promise.resolve([]),
      db.select().from(purchaseOrders).where(eq(purchaseOrders.homeId, home.id)),
      db.select().from(homeBudgetFixedLines).where(eq(homeBudgetFixedLines.homeId, home.id)),
    ]);

  const subdivision = subdivisionRows[0];
  const codeMap = new Map(codeRows.map((c) => [c.code, c]));
  const clsMap = new Map(clsRows.map((c) => [c.code, c.name]));
  const subNameMap = new Map(subRows.map((s) => [s.id, s.legalName]));

  const sortedLines = [...lineRows].sort(
    (a, b) =>
      (codeMap.get(a.costCode)?.sortOrder ?? 999) -
      (codeMap.get(b.costCode)?.sortOrder ?? 999)
  );

  return buildHomeBudgetBundle({
    home: {
      homeId: home.id,
      homeCode: home.homeCode,
      subdivisionName: subdivision?.name ?? home.subdivisionCode,
      lot: home.lot,
      address: home.address,
      planName: home.planName,
      modelName: home.modelName ?? null,
      elevation: home.elevation ?? null,
      parcelNumber: home.parcelNumber ?? null,
      zoning: home.zoning ?? null,
      finishedSqFt: home.finishedSqFt,
      garageSqFt: home.garageSqFt,
      porchSqFt: home.porchSqFt ?? null,
      rearPorchSqFt: home.rearPorchSqFt ?? null,
      lotAreaSqFt: home.lotAreaSqFt ?? null,
      lotPriceCents: home.lotPriceCents ?? null,
      soldAmountCents: home.soldAmountCents ?? null,
      stage: home.stage,
      estimateVersion: est?.versionNumber ?? 1,
      takeoffMetrics: home.takeoffMetricsJson ?? null,
    },
    lines: sortedLines.map((l) => {
      const cc = codeMap.get(l.costCode);
      const clsCode = cc?.classificationCode ?? '';
      return {
        costCode: l.costCode,
        costCodeName: cc?.name ?? l.costCode,
        classificationCode: clsCode,
        classificationName: clsMap.get(clsCode) ?? clsCode,
        pricingSource: l.pricingSource as 'sub' | 'supplier' | 'fixed' | 'allowance' | 'none',
        selectedSubName: l.selectedSubId ? (subNameMap.get(l.selectedSubId) ?? null) : null,
        notes: l.notes ?? null,
        baseBudgetCents: l.baseBudgetCents ?? null,
        estimatedAmountCents: l.extendedCents,
        isAllowanceOrFixed: l.isAllowanceOrFixed,
      };
    }),
    pos: homePos.map((p) => ({
      costCode: p.costCode,
      totalCents: p.totalCents,
      status: p.status,
      poKind: p.poKind as PoKind | undefined,
    })),
    fixed: homeFixed.map((f) => ({ costCode: f.costCode, amountCents: f.amountCents })),
    canSeeInternal,
    generatedBy,
  });
}

export async function registerBudgetRoutes(app: FastifyInstance) {
  app.get(
    '/api/budgets',
    {
      preHandler: [requirePermission('budgets:view')],
      schema: { tags: ['Budgets'] },
    },
    async (request) => {
      const canSeeInternal = canAccess(request.actor.role, 'financials:view_internal');

      if (isUsingDemoStore()) {
        const summaries = demoStore.homes
          .map((home) => buildDemoBudgetBundle(home.id, canSeeInternal, request.actor.email)?.summary)
          .filter((s): s is NonNullable<typeof s> => Boolean(s));

        const liveJobCostRows = demoStore.jobCostBudgets.filter(
          (r) => canSeeInternal || !INTERNAL_ONLY_COST_CODES.has(r.costCode)
        );

        return {
          budgets: summaries,
          liveJobCostRows,
        };
      }

      const db = getDb();
      const [
        homeRows,
        subdivisionRows,
        estRows,
        lineRows,
        codeRows,
        clsRows,
        subRows,
        poRows,
        fixedRows,
        liveRows,
      ] = await Promise.all([
        db.select().from(homes).orderBy(desc(homes.createdAt)),
        db.select().from(subdivisions),
        db.select().from(estimates).orderBy(desc(estimates.versionNumber)),
        db.select().from(estimateLines),
        db.select().from(costCodes),
        db.select().from(costClassifications),
        db.select({ id: subCompanies.id, legalName: subCompanies.legalName }).from(subCompanies),
        db.select().from(purchaseOrders),
        db.select().from(homeBudgetFixedLines),
        db.select().from(jobCostBudgets).orderBy(desc(jobCostBudgets.loadedAt)),
      ]);

      const subdivisionMap = new Map(subdivisionRows.map((s) => [s.code, s.name]));
      const codeMap = new Map(codeRows.map((c) => [c.code, c]));
      const clsMap = new Map(clsRows.map((c) => [c.code, c.name]));
      const subNameMap = new Map(subRows.map((s) => [s.id, s.legalName]));
      const latestEstByHome = new Map<string, typeof estimates.$inferSelect>();
      for (const e of estRows) {
        if (!latestEstByHome.has(e.homeId)) {
          latestEstByHome.set(e.homeId, e);
        }
      }

      const linesByEstimate = new Map<string, Array<typeof estimateLines.$inferSelect>>();
      for (const l of lineRows) {
        const list = linesByEstimate.get(l.estimateId) ?? [];
        list.push(l);
        linesByEstimate.set(l.estimateId, list);
      }

      const posByHome = new Map<string, Array<typeof purchaseOrders.$inferSelect>>();
      for (const p of poRows) {
        const list = posByHome.get(p.homeId) ?? [];
        list.push(p);
        posByHome.set(p.homeId, list);
      }

      const fixedByHome = new Map<string, Array<typeof homeBudgetFixedLines.$inferSelect>>();
      for (const f of fixedRows) {
        const list = fixedByHome.get(f.homeId) ?? [];
        list.push(f);
        fixedByHome.set(f.homeId, list);
      }

      const summaries = homeRows.map((home) => {
        const est = latestEstByHome.get(home.id);
        const estLines = [...(est ? (linesByEstimate.get(est.id) ?? []) : [])].sort(
          (a, b) =>
            (codeMap.get(a.costCode)?.sortOrder ?? 999) -
            (codeMap.get(b.costCode)?.sortOrder ?? 999)
        );
        const homePos = posByHome.get(home.id) ?? [];
        const homeFixed = fixedByHome.get(home.id) ?? [];

        return buildHomeBudgetBundle({
          home: {
            homeId: home.id,
            homeCode: home.homeCode,
            subdivisionName: subdivisionMap.get(home.subdivisionCode) ?? home.subdivisionCode,
            lot: home.lot,
            address: home.address,
            planName: home.planName,
            modelName: home.modelName ?? null,
            elevation: home.elevation ?? null,
            parcelNumber: home.parcelNumber ?? null,
            zoning: home.zoning ?? null,
            finishedSqFt: home.finishedSqFt,
            garageSqFt: home.garageSqFt,
            porchSqFt: home.porchSqFt ?? null,
            rearPorchSqFt: home.rearPorchSqFt ?? null,
            lotAreaSqFt: home.lotAreaSqFt ?? null,
            lotPriceCents: home.lotPriceCents ?? null,
            soldAmountCents: home.soldAmountCents ?? null,
            stage: home.stage,
            estimateVersion: est?.versionNumber ?? 1,
            takeoffMetrics: home.takeoffMetricsJson ?? null,
          },
          lines: estLines.map((l) => {
            const cc = codeMap.get(l.costCode);
            const clsCode = cc?.classificationCode ?? '';
            return {
              costCode: l.costCode,
              costCodeName: cc?.name ?? l.costCode,
              classificationCode: clsCode,
              classificationName: clsMap.get(clsCode) ?? clsCode,
              pricingSource: l.pricingSource as 'sub' | 'supplier' | 'fixed' | 'allowance' | 'none',
              selectedSubName: l.selectedSubId ? (subNameMap.get(l.selectedSubId) ?? null) : null,
              notes: l.notes ?? null,
              baseBudgetCents: l.baseBudgetCents ?? null,
              estimatedAmountCents: l.extendedCents,
              isAllowanceOrFixed: l.isAllowanceOrFixed,
            };
          }),
          pos: homePos.map((p) => ({
            costCode: p.costCode,
            totalCents: p.totalCents,
            status: p.status,
            poKind: p.poKind as PoKind | undefined,
          })),
          fixed: homeFixed.map((f) => ({ costCode: f.costCode, amountCents: f.amountCents })),
          canSeeInternal,
          generatedBy: request.actor.email,
        }).summary;
      });

      const liveJobCostRows = liveRows
        .filter((r) => canSeeInternal || !INTERNAL_ONLY_COST_CODES.has(r.costCode))
        .map((r) => ({
          homeId: r.homeId,
          homeCode: r.homeCode,
          costCode: r.costCode,
          costCodeName: r.costCodeName,
          budgetCents: r.budgetCents,
          source: r.source,
          loadedAt: r.loadedAt.toISOString(),
          estimateVersion: r.estimateVersion,
        }));

      return {
        budgets: summaries,
        liveJobCostRows,
      };
    }
  );

  app.get(
    '/api/budgets/:homeId',
    {
      preHandler: [requirePermission('budgets:view')],
      schema: { tags: ['Budgets'] },
    },
    async (request, reply) => {
      const { homeId } = request.params as { homeId: string };
      const canSeeInternal = canAccess(request.actor.role, 'financials:view_internal');

      if (isUsingDemoStore()) {
        const bundle = buildDemoBudgetBundle(homeId, canSeeInternal, request.actor.email);
        if (!bundle) return reply.status(404).send({ error: 'HomeNotFound' });
        const liveJobCostRows = demoStore.jobCostBudgets.filter(
          (r) => r.homeId === homeId && (canSeeInternal || !INTERNAL_ONLY_COST_CODES.has(r.costCode))
        );
        return { budget: bundle.summary, liveJobCostRows };
      }

      const bundle = await loadPostgresBudgetBundle(homeId, canSeeInternal, request.actor.email);
      if (!bundle) return reply.status(404).send({ error: 'HomeNotFound' });
      const db = getDb();
      const liveRows = await db
        .select()
        .from(jobCostBudgets)
        .where(eq(jobCostBudgets.homeId, homeId))
        .orderBy(desc(jobCostBudgets.loadedAt));
      const liveJobCostRows = liveRows
        .filter((r) => canSeeInternal || !INTERNAL_ONLY_COST_CODES.has(r.costCode))
        .map((r) => ({
          homeId: r.homeId,
          homeCode: r.homeCode,
          costCode: r.costCode,
          costCodeName: r.costCodeName,
          budgetCents: r.budgetCents,
          source: r.source,
          loadedAt: r.loadedAt.toISOString(),
          estimateVersion: r.estimateVersion,
        }));

      return { budget: bundle.summary, liveJobCostRows };
    }
  );

  app.get(
    '/api/budgets/:homeId/export.pdf',
    {
      preHandler: [requirePermission('budgets:view')],
      schema: { tags: ['Budgets'], summary: 'Generate LK 25 Budget Sheet PDF' },
    },
    async (request, reply) => {
      const { homeId } = request.params as { homeId: string };
      const canSeeInternal = canAccess(request.actor.role, 'financials:view_internal');

      const bundle = isUsingDemoStore()
        ? buildDemoBudgetBundle(homeId, canSeeInternal, request.actor.email)
        : await loadPostgresBudgetBundle(homeId, canSeeInternal, request.actor.email);

      if (!bundle) return reply.status(404).send({ error: 'HomeNotFound' });

      const pdfBytes = await generateBudgetSheetPdf(bundle.pdfData);
      const safeHomeCode = sanitizeFilenameSegment(bundle.pdfData.homeCode);

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'BUDGET_PDF_EXPORTED',
        entityType: 'job_cost_budget',
        entityId: bundle.pdfData.homeCode,
        homeId,
        ipAddress: request.ip,
      });

      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `inline; filename="${safeHomeCode}-Budget-Sheet.pdf"`)
        .send(Buffer.from(pdfBytes));
    }
  );

  app.get(
    '/api/budgets/:homeId/export.csv',
    {
      preHandler: [requirePermission('budgets:view')],
      schema: { tags: ['Budgets'], summary: 'Export LK 25 Budget Sheet CSV (RFC 4180 + UTF-8 BOM)' },
    },
    async (request, reply) => {
      const { homeId } = request.params as { homeId: string };
      const canSeeInternal = canAccess(request.actor.role, 'financials:view_internal');

      const bundle = isUsingDemoStore()
        ? buildDemoBudgetBundle(homeId, canSeeInternal, request.actor.email)
        : await loadPostgresBudgetBundle(homeId, canSeeInternal, request.actor.email);

      if (!bundle) return reply.status(404).send({ error: 'HomeNotFound' });

      const { pdfData } = bundle;
      const safeHomeCode = sanitizeFilenameSegment(pdfData.homeCode);
      const csvRows: string[] = [
        'Cost Code,Name,Estimated Final Cost,Base Budget,Base Bills/POs,Variance vs Base',
        ...pdfData.lines.map((line) =>
          [
            neutralizeCsvText(line.costCode),
            neutralizeCsvText(line.costCodeName),
            formatCentsForCsv(line.estimatedFinalCents),
            formatCentsForCsv(line.baseBudgetCents),
            formatCentsForCsv(line.billsAndPosCents),
            formatCentsForCsv(line.varianceVsBaseCents),
          ].join(',')
        ),
        [
          neutralizeCsvText('TOTAL'),
          neutralizeCsvText(`${pdfData.homeCode} Total`),
          formatCentsForCsv(pdfData.totalEstimatedFinalCents),
          formatCentsForCsv(pdfData.totalBaseBudgetCents),
          formatCentsForCsv(pdfData.totalBillsAndPosCents),
          formatCentsForCsv(pdfData.totalVarianceVsBaseCents),
        ].join(','),
      ];
      const csvBody = `\uFEFF${csvRows.join('\r\n')}\r\n`;

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'BUDGET_CSV_EXPORTED',
        entityType: 'job_cost_budget',
        entityId: pdfData.homeCode,
        homeId,
        ipAddress: request.ip,
      });

      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="${safeHomeCode}-Budget-Sheet.csv"`)
        .send(csvBody);
    }
  );

  app.post(
    '/api/budgets/:homeId/fixed-lines',
    {
      preHandler: [requirePermission('estimates:build')],
      schema: {
        tags: ['Budgets'],
        summary: 'Upsert hand-entered fixed budget entry for a cost code (Rule 7)',
      },
    },
    async (request, reply) => {
      const { homeId } = request.params as { homeId: string };
      const parsed = fixedLineSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;

      if (d.costCode === '00') {
        return reply.status(400).send({
          error: 'InvalidCostCode',
          message: 'Cost code "00" (Uncategorized) cannot carry a budget line.',
        });
      }

      if (isUsingDemoStore()) {
        const home = demoStore.homes.find((h) => h.id === homeId);
        if (!home) return reply.status(404).send({ error: 'HomeNotFound' });
        if (home.stage === 'live_budget') {
          return reply.status(409).send({
            error: 'BudgetLocked',
            message: 'This home already has an approved live budget and is locked against direct edits.',
          });
        }
        const existing = demoStore.fixedBudgetEntries.find(
          (f) => f.homeId === homeId && f.costCode === d.costCode
        );
        if (existing) {
          existing.amountCents = d.amountCents;
          existing.note = d.note;
        } else {
          demoStore.fixedBudgetEntries.push({
            homeId,
            costCode: d.costCode,
            amountCents: d.amountCents,
            note: d.note,
          });
        }
        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'BUDGET_FIXED_LINE_UPSERTED',
          entityType: 'home_budget_fixed_line',
          entityId: `${homeId}:${d.costCode}`,
          homeId,
          ipAddress: request.ip,
          afterValues: { costCode: d.costCode, amountCents: d.amountCents },
        });
        return {
          ok: true,
          entry: { homeId, costCode: d.costCode, amountCents: d.amountCents, note: d.note },
        };
      }

      if (!isValidUuid(homeId)) return reply.status(404).send({ error: 'HomeNotFound' });
      const db = getDb();
      const [home] = await db.select().from(homes).where(eq(homes.id, homeId)).limit(1);
      if (!home) return reply.status(404).send({ error: 'HomeNotFound' });
      if (home.stage === 'live_budget') {
        return reply.status(409).send({
          error: 'BudgetLocked',
          message: 'This home already has an approved live budget and is locked against direct edits.',
        });
      }

      const [existing] = await db
        .select()
        .from(homeBudgetFixedLines)
        .where(
          and(
            eq(homeBudgetFixedLines.homeId, homeId),
            eq(homeBudgetFixedLines.costCode, d.costCode)
          )
        )
        .limit(1);

      if (existing) {
        await db
          .update(homeBudgetFixedLines)
          .set({
            amountCents: d.amountCents,
            note: d.note,
            enteredBy: isValidUuid(request.actor.userId) ? request.actor.userId : null,
            updatedAt: new Date(),
          })
          .where(eq(homeBudgetFixedLines.id, existing.id));
      } else {
        await db.insert(homeBudgetFixedLines).values({
          homeId,
          costCode: d.costCode,
          amountCents: d.amountCents,
          note: d.note,
          enteredBy: isValidUuid(request.actor.userId) ? request.actor.userId : null,
        });
      }

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'BUDGET_FIXED_LINE_UPSERTED',
        entityType: 'home_budget_fixed_line',
        entityId: `${homeId}:${d.costCode}`,
        homeId,
        ipAddress: request.ip,
        afterValues: { costCode: d.costCode, amountCents: d.amountCents },
      });

      return {
        ok: true,
        entry: { homeId, costCode: d.costCode, amountCents: d.amountCents, note: d.note },
      };
    }
  );

  app.post(
    '/api/budgets/:homeId/approve',
    {
      preHandler: [requirePermission('budgets:approve'), requireRecentReauth(15)],
      schema: {
        tags: ['Budgets'],
        summary: 'Approve final budget and write live rows to job_cost_budgets (Rules 7, 8, 11)',
      },
    },
    async (request, reply) => {
      const { homeId } = request.params as { homeId: string };

      if (isUsingDemoStore()) {
        const home = demoStore.homes.find((h) => h.id === homeId);
        const est = demoStore.estimates.get(homeId);
        if (!home || !est) return reply.status(404).send({ error: 'HomeOrEstimateNotFound' });

        const pos = demoStore.purchaseOrders.filter((p) => p.homeId === home.id);
        const fixed = demoStore.fixedBudgetEntries.filter((f) => f.homeId === home.id);
        const calc = calculateFinalBudget(
          est.lines.map((l) => ({
            costCode: l.costCode,
            costCodeName: l.costCodeName,
            pricingSource: l.pricingSource,
            baseBudgetCents: l.baseBudgetCents ?? undefined,
            estimatedAmountCents: l.extendedCents,
            isAllowanceOrFixed: l.isAllowanceOrFixed,
          })),
          pos.map((p) => ({
            costCode: p.costCode,
            totalCents: p.totalCents,
            status: p.status,
            poKind: p.poKind,
          })),
          fixed.map((f) => ({ costCode: f.costCode, amountCents: f.amountCents }))
        );

        if (!calc.canApprove) {
          return reply.status(422).send({
            error: 'UnsignedPurchaseOrders',
            message: 'Cannot approve budget while priced lines lack a fully signed PO.',
            blockingCostCodes: calc.blockingCostCodes,
          });
        }

        // Replace existing live job cost rows for this home (Section 5.9 & Rule 11)
        demoStore.jobCostBudgets = demoStore.jobCostBudgets.filter((r) => r.homeId !== home.id);
        const loadedAt = new Date().toISOString();
        const newRows = calc.lines
          .filter((l) => l.finalBudgetCents > 0)
          .map((l) => ({
            homeId: home.id,
            homeCode: home.homeCode,
            costCode: l.costCode,
            costCodeName: l.costCodeName,
            budgetCents: l.finalBudgetCents,
            source: `Estimating system v${est.versionNumber}`,
            loadedAt,
            estimateVersion: est.versionNumber,
          }));

        demoStore.jobCostBudgets.push(...newRows);
        home.stage = 'live_budget';
        est.status = 'approved';

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'BUDGET_APPROVED_LIVE',
          entityType: 'job_cost_budget',
          entityId: home.homeCode,
          homeId: home.id,
          ipAddress: request.ip,
          afterValues: {
            rowsWritten: newRows.length,
            totalFinalBudgetCents: calc.totalFinalBudgetCents,
          },
        });

        return { ok: true, rowsWritten: newRows.length, liveRows: newRows };
      }

      // Postgres mode
      if (!isValidUuid(homeId)) {
        return reply.status(404).send({ error: 'HomeOrEstimateNotFound' });
      }
      const db = getDb();
      const [[home], [est]] = await Promise.all([
        db.select().from(homes).where(eq(homes.id, homeId)).limit(1),
        db
          .select()
          .from(estimates)
          .where(eq(estimates.homeId, homeId))
          .orderBy(desc(estimates.versionNumber))
          .limit(1),
      ]);

      if (!home || !est) return reply.status(404).send({ error: 'HomeOrEstimateNotFound' });

      const [lines, codeRows, pos, fixed] = await Promise.all([
        db.select().from(estimateLines).where(eq(estimateLines.estimateId, est.id)),
        db.select().from(costCodes),
        db.select().from(purchaseOrders).where(eq(purchaseOrders.homeId, home.id)),
        db.select().from(homeBudgetFixedLines).where(eq(homeBudgetFixedLines.homeId, home.id)),
      ]);

      const codeMap = new Map(codeRows.map((c) => [c.code, c]));
      const calc = calculateFinalBudget(
        lines.map((l) => ({
          costCode: l.costCode,
          costCodeName: codeMap.get(l.costCode)?.name ?? l.costCode,
          pricingSource: l.pricingSource as 'sub' | 'supplier' | 'fixed' | 'allowance' | 'none',
          baseBudgetCents: l.baseBudgetCents ?? undefined,
          estimatedAmountCents: l.extendedCents,
          isAllowanceOrFixed: l.isAllowanceOrFixed,
        })),
        pos.map((p) => ({
          costCode: p.costCode,
          totalCents: p.totalCents,
          status: p.status,
          poKind: p.poKind as PoKind | undefined,
        })),
        fixed.map((f) => ({ costCode: f.costCode, amountCents: f.amountCents }))
      );

      if (!calc.canApprove) {
        return reply.status(422).send({
          error: 'UnsignedPurchaseOrders',
          message: 'Cannot approve budget while priced lines lack a fully signed PO.',
          blockingCostCodes: calc.blockingCostCodes,
        });
      }

      const loadedAtDate = new Date();
      const newRows = calc.lines
        .filter((l) => l.finalBudgetCents > 0)
        .map((l) => ({
          homeId: home.id,
          homeCode: home.homeCode,
          costCode: l.costCode,
          costCodeName: l.costCodeName,
          budgetCents: l.finalBudgetCents,
          source: `Estimating system v${est.versionNumber}`,
          loadedAt: loadedAtDate,
          estimateVersion: est.versionNumber,
        }));

      await db.transaction(async (tx) => {
        // Section 5.9 & Rule 11: replace live job_cost_budgets rows for this home
        await tx.delete(jobCostBudgets).where(eq(jobCostBudgets.homeId, home.id));
        if (newRows.length > 0) {
          await tx.insert(jobCostBudgets).values(newRows);
        }
        await tx
          .update(homes)
          .set({ stage: 'live_budget', updatedAt: loadedAtDate })
          .where(eq(homes.id, home.id));
        await tx
          .update(estimates)
          .set({
            status: 'approved',
            approvedBy: isValidUuid(request.actor.userId) ? request.actor.userId : null,
            approvedAt: loadedAtDate,
          })
          .where(eq(estimates.id, est.id));
      });

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'BUDGET_APPROVED_LIVE',
        entityType: 'job_cost_budget',
        entityId: home.homeCode,
        homeId: home.id,
        ipAddress: request.ip,
        afterValues: {
          rowsWritten: newRows.length,
          totalFinalBudgetCents: calc.totalFinalBudgetCents,
        },
      });

      return {
        ok: true,
        rowsWritten: newRows.length,
        liveRows: newRows.map((r) => ({ ...r, loadedAt: loadedAtDate.toISOString() })),
      };
    }
  );
}
