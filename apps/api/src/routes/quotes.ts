import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  COST_CODE_MAP,
  INTERNAL_ONLY_COST_CODES,
  calculateNormalizedQuoteTotalCents,
  canAccess,
  costCodeTextSchema,
  createQuoteAttachmentSchema,
  createQuoteSchema,
  hasDuplicateCostCodeSplits,
  isoDateSchema,
  normalizeQuoteOptions,
  quoteCounterSchema,
  quoteDecisionSchema,
  reviseQuoteSchema,
  updateQuoteOptionsSchema,
  type QuoteAttachmentDTO,
  type QuoteCostCodeSplit,
  type QuoteKind,
  type QuoteOptionItem,
} from '@interstate/shared';
import { demoStore, type DemoQuote, type DemoQuoteAttachment } from '../data/demo-store.js';
import { getDb } from '../db/client.js';
import {
  costCodes,
  estimateLines,
  estimates,
  homes,
  quoteAttachments,
  quoteRounds,
  quotes,
  subCompanies,
  subdivisions,
} from '../db/schema/index.js';
import { isUsingDemoStore, requirePermission, type RequestActor } from '../security/auth-plugin.js';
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

const MAX_QUOTE_ATTACHMENT_MB = 25;

class QuoteRouteConflictError extends Error {
  constructor(
    readonly statusCode: number,
    readonly errorCode: string,
    message: string
  ) {
    super(message);
  }
}

// Backward-compatible create payload: supports full LK 25 createQuoteSchema AND legacy quotedTotalCents callers.
const createQuoteRequestSchema = createQuoteSchema
  .extend({
    baseAmountCents: z.number().int().nonnegative().optional(),
    quotedTotalCents: z.number().int().nonnegative().optional(),
  })
  .refine((d) => d.baseAmountCents !== undefined || d.quotedTotalCents !== undefined, {
    message: 'Either baseAmountCents or quotedTotalCents is required.',
  });

const quoteAttachmentUploadUrlSchema = z.object({
  fileName: z.string().min(1).max(255),
  contentType: z.string().min(1).max(120),
  fileSizeBytes: z.number().int().nonnegative(),
});

function hasInvalidCostCode(code: string): boolean {
  return code === '00' || INTERNAL_ONLY_COST_CODES.has(code);
}

function validateQuoteSplitsInput(splits: ReadonlyArray<QuoteCostCodeSplit>): {
  status: number;
  body: { error: string; message: string };
} | null {
  for (const split of splits) {
    if (hasInvalidCostCode(split.costCode)) {
      return {
        status: 400,
        body: {
          error: 'InvalidCostCode',
          message: `Split cost code "${split.costCode}" cannot be used on a subcontractor quote.`,
        },
      };
    }
  }
  if (hasDuplicateCostCodeSplits(splits)) {
    return {
      status: 400,
      body: {
        error: 'DuplicateCostCodeSplit',
        message: 'Each cost code may appear at most once in costCodeSplits.',
      },
    };
  }
  return null;
}

async function checkPgSplitCostCodesExist(splits: ReadonlyArray<QuoteCostCodeSplit>): Promise<string | null> {
  if (splits.length === 0) return null;
  const db = getDb();
  const codes = splits.map((s) => s.costCode);
  const existing = await db
    .select({ code: costCodes.code })
    .from(costCodes)
    .where(inArray(costCodes.code, codes));
  const found = new Set(existing.map((r) => r.code));
  return codes.find((c) => !found.has(c)) ?? null;
}

function canAccessQuoteAttachments(
  actor: RequestActor,
  quote: { subCompanyId: string; costCode: string }
): boolean {
  if (actor.role === 'homeowner') return false;
  if (INTERNAL_ONLY_COST_CODES.has(quote.costCode) && !canAccess(actor.role, 'financials:view_internal')) {
    return false;
  }
  if (canAccess(actor.role, 'quotes:issue') || canAccess(actor.role, 'quotes:decide')) {
    return true;
  }
  if (actor.role === 'subcontractor' && actor.subCompanyId && actor.subCompanyId === quote.subCompanyId) {
    return true;
  }
  return false;
}

function toAttachmentDto(att: {
  id: string;
  quoteId: string;
  attachmentType: string;
  fileName: string;
  contentType: string;
  fileSizeBytes: number;
  revisionLabel: string;
  uploadedAt: string | Date;
}): QuoteAttachmentDTO {
  return {
    id: att.id,
    quoteId: att.quoteId,
    attachmentType: att.attachmentType as QuoteAttachmentDTO['attachmentType'],
    fileName: att.fileName,
    contentType: att.contentType,
    fileSizeBytes: att.fileSizeBytes,
    revisionLabel: att.revisionLabel,
    uploadedAt: att.uploadedAt instanceof Date ? att.uploadedAt.toISOString() : att.uploadedAt,
  };
}

function resolveBaseAmountCents(input: {
  baseAmountCents?: number | null;
  taxCents?: number | null;
  deliveryCents?: number | null;
  options?: QuoteOptionItem[] | null;
  quotedTotalCents: number;
}): number {
  const base = input.baseAmountCents;
  const tax = input.taxCents ?? 0;
  const delivery = input.deliveryCents ?? 0;
  const options = input.options ?? [];
  if (base === undefined || base === null) {
    return input.quotedTotalCents;
  }
  // Fallback for pre-migration Postgres rows whose base_amount_cents defaulted to 0
  if (base === 0 && tax === 0 && delivery === 0 && options.length === 0 && input.quotedTotalCents > 0) {
    return input.quotedTotalCents;
  }
  return base;
}

function formatDemoQuote(q: DemoQuote) {
  const options = normalizeQuoteOptions(q.options ?? []);
  const costCodeSplits = q.costCodeSplits ?? [];
  const home = demoStore.homes.find((h) => h.id === q.homeId);
  const baseAmountCents = resolveBaseAmountCents({
    baseAmountCents: q.baseAmountCents,
    taxCents: q.taxCents,
    deliveryCents: q.deliveryCents,
    options,
    quotedTotalCents: q.quotedTotalCents,
  });
  const taxCents = q.taxCents ?? 0;
  const deliveryCents = q.deliveryCents ?? 0;
  const allowanceCents = q.allowanceCents ?? 0;
  const normalizedTotalCents = calculateNormalizedQuoteTotalCents({
    baseAmountCents,
    taxCents,
    deliveryCents,
    allowanceCents,
    options,
  });

  const attachments = demoStore.quoteAttachments
    .filter((a) => a.quoteId === q.id)
    .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))
    .map(toAttachmentDto);

  return {
    ...q,
    planName: home?.planName ?? null,
    subdivisionName: home?.subdivisionName ?? null,
    quoteKind: (q.quoteKind ?? 'base_bid') as QuoteKind,
    revisionNumber: q.revisionNumber ?? 1,
    parentQuoteId: q.parentQuoteId ?? null,
    vendorQuoteNumber: q.vendorQuoteNumber ?? null,
    vendorQuoteDate: q.vendorQuoteDate ?? null,
    validUntil: q.validUntil ?? null,
    baseAmountCents,
    taxCents,
    deliveryCents,
    allowanceCents,
    paymentTerms: q.paymentTerms ?? null,
    exclusions: q.exclusions ?? null,
    options,
    costCodeSplits,
    normalizedTotalCents,
    attachments,
  };
}

function formatPgQuote(
  q: typeof quotes.$inferSelect,
  meta: {
    homeCode: string;
    planName: string | null;
    subdivisionName: string | null;
    subName: string;
    costCodeName: string;
    rounds: Array<{
      roundNumber: number;
      actorType: string;
      proposedTotalCents: number;
      proposedQuantity?: number;
      comment: string;
      createdAt: string;
    }>;
    attachments: QuoteAttachmentDTO[];
  }
) {
  const options = normalizeQuoteOptions((q.optionsJson ?? []) as QuoteOptionItem[]);
  const costCodeSplits = (q.costCodeSplitsJson ?? []) as QuoteCostCodeSplit[];
  const baseAmountCents = resolveBaseAmountCents({
    baseAmountCents: q.baseAmountCents,
    taxCents: q.taxCents,
    deliveryCents: q.deliveryCents,
    options,
    quotedTotalCents: q.quotedTotalCents,
  });
  const taxCents = q.taxCents ?? 0;
  const deliveryCents = q.deliveryCents ?? 0;
  const allowanceCents = q.allowanceCents ?? 0;
  const normalizedTotalCents = calculateNormalizedQuoteTotalCents({
    baseAmountCents,
    taxCents,
    deliveryCents,
    allowanceCents,
    options,
  });

  return {
    id: q.id,
    homeId: q.homeId,
    homeCode: meta.homeCode,
    planName: meta.planName,
    subdivisionName: meta.subdivisionName,
    subCompanyId: q.subCompanyId,
    subName: meta.subName,
    costCode: q.costCode,
    costCodeName: meta.costCodeName,
    status: q.status,
    responseDeadline: q.responseDeadline,
    quotedTotalCents: q.quotedTotalCents,
    quoteKind: (q.quoteKind ?? 'base_bid') as QuoteKind,
    revisionNumber: q.revisionNumber ?? 1,
    parentQuoteId: q.parentQuoteId ?? null,
    vendorQuoteNumber: q.vendorQuoteNumber ?? null,
    vendorQuoteDate: q.vendorQuoteDate ?? null,
    validUntil: q.validUntil ?? null,
    baseAmountCents,
    taxCents,
    deliveryCents,
    allowanceCents,
    paymentTerms: q.paymentTerms ?? null,
    exclusions: q.exclusions ?? null,
    options,
    costCodeSplits,
    normalizedTotalCents,
    attachments: meta.attachments,
    rounds: meta.rounds,
  };
}

function resolvePoType(
  subCompanyType: string | undefined,
  costCode: string
): 'subcontractor' | 'supplier' {
  if (subCompanyType === 'supplier') return 'supplier';
  if (subCompanyType === 'both') {
    const cc = COST_CODE_MAP.get(costCode);
    if (cc && !cc.pricingSources.includes('sub') && cc.pricingSources.includes('supplier')) {
      return 'supplier';
    }
  }
  return 'subcontractor';
}

function buildScopeSummary(params: {
  costCodeName: string;
  vendorQuoteNumber?: string | null;
  options?: QuoteOptionItem[];
  latestComment?: string | null;
}): string {
  const selectedOpts = (params.options ?? []).filter((o) => o.selected).map((o) => o.label);
  const base =
    params.latestComment?.trim() ||
    `${params.costCodeName} scope per accepted quote${params.vendorQuoteNumber ? ` #${params.vendorQuoteNumber}` : ''}`;
  const full = selectedOpts.length > 0 ? `${base} (Selected options: ${selectedOpts.join(', ')})` : base;
  return full.slice(0, 2000);
}

async function loadPostgresQuoteById(id: string) {
  if (!isValidUuid(id)) return null;
  const db = getDb();
  const [quote] = await db.select().from(quotes).where(eq(quotes.id, id)).limit(1);
  if (!quote) return null;

  const [[home], [sub], [cc], rounds, attRows] = await Promise.all([
    db.select().from(homes).where(eq(homes.id, quote.homeId)).limit(1),
    db.select().from(subCompanies).where(eq(subCompanies.id, quote.subCompanyId)).limit(1),
    db.select().from(costCodes).where(eq(costCodes.code, quote.costCode)).limit(1),
    db
      .select()
      .from(quoteRounds)
      .where(eq(quoteRounds.quoteId, quote.id))
      .orderBy(asc(quoteRounds.roundNumber)),
    db
      .select()
      .from(quoteAttachments)
      .where(eq(quoteAttachments.quoteId, quote.id))
      .orderBy(desc(quoteAttachments.uploadedAt)),
  ]);

  const [subdivision] = home
    ? await db
        .select({ name: subdivisions.name })
        .from(subdivisions)
        .where(eq(subdivisions.code, home.subdivisionCode))
        .limit(1)
    : [];

  return formatPgQuote(quote, {
    homeCode: home?.homeCode ?? quote.homeId,
    planName: home?.planName ?? null,
    subdivisionName: subdivision?.name ?? home?.subdivisionCode ?? null,
    subName: sub?.legalName ?? quote.subCompanyId,
    costCodeName: cc?.name ?? quote.costCode,
    rounds: rounds.map((r) => ({
      roundNumber: r.roundNumber,
      actorType: r.actorType,
      proposedTotalCents: r.proposedTotalCents,
      proposedQuantity: r.proposedQuantity !== null ? Number(r.proposedQuantity) : undefined,
      comment: r.comment ?? '',
      createdAt: r.createdAt.toISOString(),
    })),
    attachments: attRows.map(toAttachmentDto),
  });
}

export async function registerQuoteRoutes(app: FastifyInstance) {
  app.get('/api/quotes', { schema: { tags: ['Quotes'] } }, async (request, reply) => {
    if (request.actor.role === 'homeowner') {
      return reply.status(403).send({ error: 'Forbidden' });
    }
    const canSeeInternal = canAccess(request.actor.role, 'financials:view_internal');

    if (isUsingDemoStore()) {
      if (request.actor.role === 'subcontractor') {
        if (!request.actor.subCompanyId) return { quotes: [] };
        return {
          quotes: demoStore.quotes
            .filter(
              (q) =>
                q.subCompanyId === request.actor.subCompanyId &&
                !INTERNAL_ONLY_COST_CODES.has(q.costCode)
            )
            .map(formatDemoQuote),
        };
      }
      const list = demoStore.quotes
        .filter((q) => canSeeInternal || !INTERNAL_ONLY_COST_CODES.has(q.costCode))
        .map(formatDemoQuote);
      return { quotes: list };
    }

    const db = getDb();
    const isSubRole = request.actor.role === 'subcontractor';
    const subFilterId =
      isSubRole && isValidUuid(request.actor.subCompanyId) ? request.actor.subCompanyId : null;

    if (isSubRole && !subFilterId) {
      return { quotes: [] };
    }

    const [quoteRows, roundRows, attRows, homeRows, subdivisionRows, subRows, codeRows] = await Promise.all([
      subFilterId
        ? db
            .select()
            .from(quotes)
            .where(eq(quotes.subCompanyId, subFilterId))
            .orderBy(desc(quotes.sentAt))
        : db.select().from(quotes).orderBy(desc(quotes.sentAt)),
      db.select().from(quoteRounds).orderBy(asc(quoteRounds.roundNumber)),
      db.select().from(quoteAttachments).orderBy(desc(quoteAttachments.uploadedAt)),
      db
        .select({
          id: homes.id,
          homeCode: homes.homeCode,
          planName: homes.planName,
          subdivisionCode: homes.subdivisionCode,
        })
        .from(homes),
      db.select({ code: subdivisions.code, name: subdivisions.name }).from(subdivisions),
      db.select({ id: subCompanies.id, legalName: subCompanies.legalName }).from(subCompanies),
      db.select({ code: costCodes.code, name: costCodes.name }).from(costCodes),
    ]);

    const homeMap = new Map(homeRows.map((h) => [h.id, h]));
    const subdivisionMap = new Map(subdivisionRows.map((s) => [s.code, s.name]));
    const subMap = new Map(subRows.map((s) => [s.id, s.legalName]));
    const codeMap = new Map(codeRows.map((c) => [c.code, c.name]));
    const roundsByQuote = new Map<
      string,
      Array<{
        roundNumber: number;
        actorType: string;
        proposedTotalCents: number;
        proposedQuantity?: number;
        comment: string;
        createdAt: string;
      }>
    >();

    for (const r of roundRows) {
      const list = roundsByQuote.get(r.quoteId) ?? [];
      list.push({
        roundNumber: r.roundNumber,
        actorType: r.actorType,
        proposedTotalCents: r.proposedTotalCents,
        proposedQuantity: r.proposedQuantity !== null ? Number(r.proposedQuantity) : undefined,
        comment: r.comment ?? '',
        createdAt: r.createdAt.toISOString(),
      });
      roundsByQuote.set(r.quoteId, list);
    }

    const attsByQuote = new Map<string, QuoteAttachmentDTO[]>();
    for (const a of attRows) {
      const list = attsByQuote.get(a.quoteId) ?? [];
      list.push(toAttachmentDto(a));
      attsByQuote.set(a.quoteId, list);
    }

    const visibleQuotes = quoteRows.filter(
      (q) => canSeeInternal || !INTERNAL_ONLY_COST_CODES.has(q.costCode)
    );

    return {
      quotes: visibleQuotes.map((q) => {
        const homeRow = homeMap.get(q.homeId);
        return formatPgQuote(q, {
          homeCode: homeRow?.homeCode ?? q.homeId,
          planName: homeRow?.planName ?? null,
          subdivisionName: homeRow
            ? (subdivisionMap.get(homeRow.subdivisionCode) ?? homeRow.subdivisionCode)
            : null,
          subName: subMap.get(q.subCompanyId) ?? q.subCompanyId,
          costCodeName: codeMap.get(q.costCode) ?? q.costCode,
          rounds: roundsByQuote.get(q.id) ?? [],
          attachments: attsByQuote.get(q.id) ?? [],
        });
      }),
    };
  });

  app.get('/api/quotes/:id', { schema: { tags: ['Quotes'] } }, async (request, reply) => {
    if (request.actor.role === 'homeowner') {
      return reply.status(403).send({ error: 'Forbidden' });
    }
    const { id } = request.params as { id: string };
    const canSeeInternal = canAccess(request.actor.role, 'financials:view_internal');

    if (isUsingDemoStore()) {
      const quote = demoStore.quotes.find((q) => q.id === id);
      if (!quote) return reply.status(404).send({ error: 'QuoteNotFound' });

      if (request.actor.role === 'subcontractor') {
        if (!request.actor.subCompanyId || quote.subCompanyId !== request.actor.subCompanyId) {
          return reply.status(403).send({ error: 'Forbidden' });
        }
      }
      if (!canSeeInternal && INTERNAL_ONLY_COST_CODES.has(quote.costCode)) {
        return reply.status(403).send({ error: 'Forbidden' });
      }
      return { quote: formatDemoQuote(quote) };
    }

    if (!isValidUuid(id)) return reply.status(404).send({ error: 'QuoteNotFound' });
    const fullQuote = await loadPostgresQuoteById(id);
    if (!fullQuote) return reply.status(404).send({ error: 'QuoteNotFound' });

    if (request.actor.role === 'subcontractor') {
      if (!request.actor.subCompanyId || fullQuote.subCompanyId !== request.actor.subCompanyId) {
        return reply.status(403).send({ error: 'Forbidden' });
      }
    }
    if (!canSeeInternal && INTERNAL_ONLY_COST_CODES.has(fullQuote.costCode)) {
      return reply.status(403).send({ error: 'Forbidden' });
    }

    return { quote: fullQuote };
  });

  app.post(
    '/api/quotes',
    {
      preHandler: [requirePermission('quotes:issue')],
      schema: { tags: ['Quotes'], summary: 'Issue a new quote with immutable snapshot' },
    },
    async (request, reply) => {
      const parsed = createQuoteRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;

      if (hasInvalidCostCode(d.costCode)) {
        return reply.status(400).send({
          error: 'InvalidCostCode',
          message: `Cost code "${d.costCode}" cannot be sent to subcontractors as a quote.`,
        });
      }
      const splitErr = validateQuoteSplitsInput(d.costCodeSplits);
      if (splitErr) {
        return reply.status(splitErr.status).send(splitErr.body);
      }

      const normalizedOptions = normalizeQuoteOptions(d.options);
      const baseAmountCents = d.baseAmountCents ?? d.quotedTotalCents ?? 0;
      const normalizedTotalCents = calculateNormalizedQuoteTotalCents({
        baseAmountCents,
        taxCents: d.taxCents,
        deliveryCents: d.deliveryCents,
        allowanceCents: d.allowanceCents,
        options: normalizedOptions,
      });
      if (normalizedTotalCents < 0) {
        return reply.status(400).send({
          error: 'InvalidQuoteTotal',
          message: 'Normalized quote total cannot be negative.',
        });
      }
      if (d.costCodeSplits.length > 0) {
        const splitSum = d.costCodeSplits.reduce((sum, s) => sum + s.amountCents, 0);
        if (splitSum !== normalizedTotalCents) {
          return reply.status(400).send({
            error: 'CostCodeSplitMismatch',
            message: `Cost code splits total (${splitSum} cents) must equal normalized quote total (${normalizedTotalCents} cents).`,
          });
        }
      }
      const comment = d.comment?.trim() || 'Initial quote sent from estimate.';

      if (isUsingDemoStore()) {
        const home = demoStore.homes.find((h) => h.id === d.homeId);
        const sub = demoStore.subcontractors.find((s) => s.id === d.subCompanyId);
        const cc = COST_CODE_MAP.get(d.costCode);
        if (!home || !sub || !cc) {
          return reply.status(404).send({ error: 'ReferencedEntityNotFound' });
        }

        const newQuote: DemoQuote = {
          id: `q-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 4)}`,
          homeId: home.id,
          homeCode: home.homeCode,
          subCompanyId: sub.id,
          subName: sub.legalName,
          costCode: d.costCode,
          costCodeName: cc.name,
          status: 'sent',
          responseDeadline: d.responseDeadline,
          quotedTotalCents: normalizedTotalCents,
          quoteKind: d.quoteKind,
          revisionNumber: 1,
          parentQuoteId: null,
          vendorQuoteNumber: d.vendorQuoteNumber ?? null,
          vendorQuoteDate: d.vendorQuoteDate ?? null,
          validUntil: d.validUntil ?? null,
          baseAmountCents,
          taxCents: d.taxCents,
          deliveryCents: d.deliveryCents,
          allowanceCents: d.allowanceCents,
          paymentTerms: d.paymentTerms ?? null,
          exclusions: d.exclusions ?? null,
          options: normalizedOptions,
          costCodeSplits: d.costCodeSplits,
          rounds: [
            {
              roundNumber: 1,
              actorType: 'estimator',
              proposedTotalCents: normalizedTotalCents,
              proposedQuantity: d.proposedQuantity,
              comment,
              createdAt: new Date().toISOString(),
            },
          ],
        };
        demoStore.quotes.unshift(newQuote);

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'QUOTE_ISSUED',
          entityType: 'quote',
          entityId: newQuote.id,
          homeId: home.id,
          ipAddress: request.ip,
          afterValues: {
            costCode: d.costCode,
            quotedTotalCents: normalizedTotalCents,
            quoteKind: d.quoteKind,
          },
        });

        return reply.status(201).send({ quote: formatDemoQuote(newQuote) });
      }

      if (!isValidUuid(d.homeId) || !isValidUuid(d.subCompanyId)) {
        return reply.status(404).send({ error: 'ReferencedEntityNotFound' });
      }
      const missingSplitCode = await checkPgSplitCostCodesExist(d.costCodeSplits);
      if (missingSplitCode) {
        return reply.status(400).send({
          error: 'InvalidCostCode',
          message: `Split cost code "${missingSplitCode}" does not exist.`,
        });
      }
      const db = getDb();
      const [[home], [sub], [cc], [est]] = await Promise.all([
        db.select().from(homes).where(eq(homes.id, d.homeId)).limit(1),
        db.select().from(subCompanies).where(eq(subCompanies.id, d.subCompanyId)).limit(1),
        db.select().from(costCodes).where(eq(costCodes.code, d.costCode)).limit(1),
        db
          .select()
          .from(estimates)
          .where(eq(estimates.homeId, d.homeId))
          .orderBy(desc(estimates.versionNumber))
          .limit(1),
      ]);

      if (!home || !sub || !cc || !est) {
        return reply.status(404).send({ error: 'ReferencedEntityNotFound' });
      }

      const createdId = await db.transaction(async (tx) => {
        const [inserted] = await tx
          .insert(quotes)
          .values({
            homeId: home.id,
            estimateId: est.id,
            subCompanyId: sub.id,
            costCode: cc.code,
            status: 'sent',
            responseDeadline: d.responseDeadline,
            quotedTotalCents: normalizedTotalCents,
            quoteKind: d.quoteKind,
            revisionNumber: 1,
            parentQuoteId: null,
            vendorQuoteNumber: d.vendorQuoteNumber ?? null,
            vendorQuoteDate: d.vendorQuoteDate ?? null,
            validUntil: d.validUntil ?? null,
            baseAmountCents,
            taxCents: d.taxCents,
            deliveryCents: d.deliveryCents,
            allowanceCents: d.allowanceCents,
            paymentTerms: d.paymentTerms ?? null,
            exclusions: d.exclusions ?? null,
            optionsJson: normalizedOptions,
            costCodeSplitsJson: d.costCodeSplits,
            snapshotJson: {
              homeCode: home.homeCode,
              costCode: cc.code,
              costCodeName: cc.name,
              quotedTotalCents: normalizedTotalCents,
              baseAmountCents,
              taxCents: d.taxCents,
              deliveryCents: d.deliveryCents,
              allowanceCents: d.allowanceCents,
              options: normalizedOptions,
              costCodeSplits: d.costCodeSplits,
              proposedQuantity: d.proposedQuantity ?? null,
              sentAt: new Date().toISOString(),
            },
          })
          .returning({ id: quotes.id });

        await tx.insert(quoteRounds).values({
          quoteId: inserted!.id,
          roundNumber: 1,
          actorType: 'estimator',
          actorUserId: isValidUuid(request.actor.userId) ? request.actor.userId : null,
          proposedTotalCents: normalizedTotalCents,
          proposedQuantity: d.proposedQuantity !== undefined ? String(d.proposedQuantity) : null,
          comment,
        });

        return inserted!.id;
      });

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'QUOTE_ISSUED',
        entityType: 'quote',
        entityId: createdId,
        homeId: home.id,
        ipAddress: request.ip,
        afterValues: {
          costCode: d.costCode,
          quotedTotalCents: normalizedTotalCents,
          quoteKind: d.quoteKind,
        },
      });

      const fullQuote = await loadPostgresQuoteById(createdId);
      return reply.status(201).send({ quote: fullQuote });
    }
  );

  app.post(
    '/api/quotes/:id/revise',
    {
      schema: { tags: ['Quotes'], summary: 'Create a linked quote revision (estimator or owning sub)' },
    },
    async (request, reply) => {
      const canIssue = canAccess(request.actor.role, 'quotes:issue');
      const canRespondOwn = canAccess(request.actor.role, 'quotes:respond_own');
      if (!canIssue && !canRespondOwn) {
        return reply.status(403).send({
          error: 'Forbidden',
          message: `Role "${request.actor.role}" lacks permission to revise quotes.`,
        });
      }

      const { id } = request.params as { id: string };
      const parsed = reviseQuoteSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;

      const splitErr = validateQuoteSplitsInput(d.costCodeSplits);
      if (splitErr) {
        return reply.status(splitErr.status).send(splitErr.body);
      }

      const normalizedOptions = normalizeQuoteOptions(d.options);
      const normalizedTotalCents = calculateNormalizedQuoteTotalCents({
        baseAmountCents: d.baseAmountCents,
        taxCents: d.taxCents,
        deliveryCents: d.deliveryCents,
        allowanceCents: d.allowanceCents,
        options: normalizedOptions,
      });
      if (normalizedTotalCents < 0) {
        return reply.status(400).send({
          error: 'InvalidQuoteTotal',
          message: 'Normalized quote total cannot be negative.',
        });
      }
      if (d.costCodeSplits.length > 0) {
        const splitSum = d.costCodeSplits.reduce((sum, s) => sum + s.amountCents, 0);
        if (splitSum !== normalizedTotalCents) {
          return reply.status(400).send({
            error: 'CostCodeSplitMismatch',
            message: `Cost code splits total (${splitSum} cents) must equal normalized quote total (${normalizedTotalCents} cents).`,
          });
        }
      }
      const initialStatus = canIssue ? 'sent' : 'sub_adjusted';
      const roundActorType = canIssue ? 'estimator' : 'subcontractor';

      if (isUsingDemoStore()) {
        const parent = demoStore.quotes.find((q) => q.id === id);
        if (!parent) return reply.status(404).send({ error: 'QuoteNotFound' });

        if (!canIssue) {
          if (!request.actor.subCompanyId || parent.subCompanyId !== request.actor.subCompanyId) {
            return reply.status(403).send({ error: 'Forbidden' });
          }
          if (INTERNAL_ONLY_COST_CODES.has(parent.costCode)) {
            return reply.status(403).send({ error: 'Forbidden' });
          }
        }

        if (parent.status === 'superseded') {
          return reply.status(409).send({
            error: 'QuoteSuperseded',
            message: 'Cannot revise a superseded quote revision.',
          });
        }
        if (parent.status !== 'sent' && parent.status !== 'sub_adjusted') {
          return reply.status(409).send({
            error: 'InvalidQuoteState',
            message: `Cannot revise a finalized quote ("${parent.status}").`,
          });
        }
        const parentHome = demoStore.homes.find((h) => h.id === parent.homeId);
        const parentEst = demoStore.estimates.get(parent.homeId);
        if (parentHome?.stage === 'live_budget' || parentEst?.status === 'approved') {
          return reply.status(409).send({
            error: 'BudgetLocked',
            message: 'Cannot revise a quote on an approved or live job cost budget.',
          });
        }

        const parentRevisionNumber = parent.revisionNumber ?? 1;
        const revisionNumber = parentRevisionNumber + 1;
        const rootParentId = parent.parentQuoteId ?? parent.id;
        const comment = d.comment?.trim() || `Revision ${revisionNumber} issued.`;

        const revisedQuote: DemoQuote = {
          id: `q-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 4)}`,
          homeId: parent.homeId,
          homeCode: parent.homeCode,
          subCompanyId: parent.subCompanyId,
          subName: parent.subName,
          costCode: parent.costCode,
          costCodeName: parent.costCodeName,
          status: initialStatus,
          responseDeadline: d.responseDeadline ?? parent.responseDeadline,
          quotedTotalCents: normalizedTotalCents,
          quoteKind: d.quoteKind ?? 'revision',
          revisionNumber,
          parentQuoteId: rootParentId,
          vendorQuoteNumber: d.vendorQuoteNumber ?? parent.vendorQuoteNumber ?? null,
          vendorQuoteDate: d.vendorQuoteDate ?? parent.vendorQuoteDate ?? null,
          validUntil: d.validUntil ?? parent.validUntil ?? null,
          baseAmountCents: d.baseAmountCents,
          taxCents: d.taxCents,
          deliveryCents: d.deliveryCents,
          allowanceCents: d.allowanceCents,
          paymentTerms: d.paymentTerms ?? parent.paymentTerms ?? null,
          exclusions: d.exclusions ?? parent.exclusions ?? null,
          options: normalizedOptions,
          costCodeSplits: d.costCodeSplits,
          rounds: [
            {
              roundNumber: 1,
              actorType: roundActorType,
              proposedTotalCents: normalizedTotalCents,
              proposedQuantity: d.proposedQuantity,
              comment,
              createdAt: new Date().toISOString(),
            },
          ],
        };

        parent.status = 'superseded';
        demoStore.quotes.unshift(revisedQuote);

        const parentAttachments = demoStore.quoteAttachments.filter((a) => a.quoteId === parent.id);
        for (const att of parentAttachments) {
          demoStore.quoteAttachments.unshift({
            id: `qa-${crypto.randomUUID().slice(0, 8)}`,
            quoteId: revisedQuote.id,
            attachmentType: att.attachmentType,
            fileName: att.fileName,
            contentType: att.contentType,
            fileSizeBytes: att.fileSizeBytes,
            storageKey: att.storageKey,
            revisionLabel: att.revisionLabel,
            uploadedBy: att.uploadedBy,
            uploadedAt: att.uploadedAt,
          });
        }

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'QUOTE_REVISED',
          entityType: 'quote',
          entityId: revisedQuote.id,
          homeId: parent.homeId,
          ipAddress: request.ip,
          beforeValues: { parentQuoteId: parent.id, revisionNumber: parentRevisionNumber },
          afterValues: {
            revisionNumber,
            parentQuoteId: rootParentId,
            quoteKind: revisedQuote.quoteKind,
            quotedTotalCents: normalizedTotalCents,
          },
        });

        return reply.status(201).send({ quote: formatDemoQuote(revisedQuote) });
      }

      if (!isValidUuid(id)) return reply.status(404).send({ error: 'QuoteNotFound' });
      const missingSplitCode = await checkPgSplitCostCodesExist(d.costCodeSplits);
      if (missingSplitCode) {
        return reply.status(400).send({
          error: 'InvalidCostCode',
          message: `Split cost code "${missingSplitCode}" does not exist.`,
        });
      }
      const db = getDb();
      const [parent] = await db.select().from(quotes).where(eq(quotes.id, id)).limit(1);
      if (!parent) return reply.status(404).send({ error: 'QuoteNotFound' });

      if (!canIssue) {
        if (!request.actor.subCompanyId || parent.subCompanyId !== request.actor.subCompanyId) {
          return reply.status(403).send({ error: 'Forbidden' });
        }
        if (INTERNAL_ONLY_COST_CODES.has(parent.costCode)) {
          return reply.status(403).send({ error: 'Forbidden' });
        }
      }

      if (parent.status === 'superseded') {
        return reply.status(409).send({
          error: 'QuoteSuperseded',
          message: 'Cannot revise a superseded quote revision.',
        });
      }
      if (parent.status !== 'sent' && parent.status !== 'sub_adjusted') {
        return reply.status(409).send({
          error: 'InvalidQuoteState',
          message: `Cannot revise a finalized quote ("${parent.status}").`,
        });
      }

      const [[parentHome], [parentEst]] = await Promise.all([
        db.select().from(homes).where(eq(homes.id, parent.homeId)).limit(1),
        db
          .select()
          .from(estimates)
          .where(eq(estimates.homeId, parent.homeId))
          .orderBy(desc(estimates.versionNumber))
          .limit(1),
      ]);
      if (parentHome?.stage === 'live_budget' || parentEst?.status === 'approved') {
        return reply.status(409).send({
          error: 'BudgetLocked',
          message: 'Cannot revise a quote on an approved or live job cost budget.',
        });
      }

      const parentRevisionNumber = parent.revisionNumber ?? 1;
      const revisionNumber = parentRevisionNumber + 1;
      const rootParentId = parent.parentQuoteId ?? parent.id;
      const comment = d.comment?.trim() || `Revision ${revisionNumber} issued.`;
      const quoteKind = d.quoteKind ?? 'revision';

      let createdId: string;
      try {
        createdId = await db.transaction(async (tx) => {
          const [txHome] = await tx.select().from(homes).where(eq(homes.id, parent.homeId)).limit(1);
          const [txEst] = await tx
            .select()
            .from(estimates)
            .where(eq(estimates.homeId, parent.homeId))
            .orderBy(desc(estimates.versionNumber))
            .limit(1);
          if (txHome?.stage === 'live_budget' || txEst?.status === 'approved') {
            throw new QuoteRouteConflictError(
              409,
              'BudgetLocked',
              'Cannot revise a quote on an approved or live job cost budget.'
            );
          }

          const [superseded] = await tx
            .update(quotes)
            .set({ status: 'superseded' })
            .where(and(eq(quotes.id, parent.id), inArray(quotes.status, ['sent', 'sub_adjusted'])))
            .returning({ id: quotes.id });
          if (!superseded) {
            throw new QuoteRouteConflictError(
              409,
              'InvalidQuoteState',
              'Quote revision state changed concurrently and cannot be revised.'
            );
          }

          const [inserted] = await tx
            .insert(quotes)
            .values({
              homeId: parent.homeId,
              estimateId: parent.estimateId,
              subCompanyId: parent.subCompanyId,
              costCode: parent.costCode,
              status: initialStatus,
              responseDeadline: d.responseDeadline ?? parent.responseDeadline,
              quotedTotalCents: normalizedTotalCents,
              quoteKind,
              revisionNumber,
              parentQuoteId: rootParentId,
              vendorQuoteNumber: d.vendorQuoteNumber ?? parent.vendorQuoteNumber ?? null,
              vendorQuoteDate: d.vendorQuoteDate ?? parent.vendorQuoteDate ?? null,
              validUntil: d.validUntil ?? parent.validUntil ?? null,
              baseAmountCents: d.baseAmountCents,
              taxCents: d.taxCents,
              deliveryCents: d.deliveryCents,
              allowanceCents: d.allowanceCents,
              paymentTerms: d.paymentTerms ?? parent.paymentTerms ?? null,
              exclusions: d.exclusions ?? parent.exclusions ?? null,
              optionsJson: normalizedOptions,
              costCodeSplitsJson: d.costCodeSplits,
              snapshotJson: {
                parentQuoteId: rootParentId,
                revisedFromQuoteId: parent.id,
                revisionNumber,
                quoteKind,
                quotedTotalCents: normalizedTotalCents,
                baseAmountCents: d.baseAmountCents,
                taxCents: d.taxCents,
                deliveryCents: d.deliveryCents,
                allowanceCents: d.allowanceCents,
                options: normalizedOptions,
                costCodeSplits: d.costCodeSplits,
                proposedQuantity: d.proposedQuantity ?? null,
                sentAt: new Date().toISOString(),
              },
            })
            .returning({ id: quotes.id });

          await tx.insert(quoteRounds).values({
            quoteId: inserted!.id,
            roundNumber: 1,
            actorType: roundActorType,
            actorUserId: isValidUuid(request.actor.userId) ? request.actor.userId : null,
            proposedTotalCents: normalizedTotalCents,
            proposedQuantity: d.proposedQuantity !== undefined ? String(d.proposedQuantity) : null,
            comment,
          });

          const parentAttRows = await tx
            .select()
            .from(quoteAttachments)
            .where(eq(quoteAttachments.quoteId, parent.id));
          if (parentAttRows.length > 0) {
            await tx.insert(quoteAttachments).values(
              parentAttRows.map((att) => ({
                quoteId: inserted!.id,
                attachmentType: att.attachmentType,
                fileName: att.fileName,
                contentType: att.contentType,
                fileSizeBytes: att.fileSizeBytes,
                storageKey: att.storageKey,
                revisionLabel: att.revisionLabel,
                uploadedBy: att.uploadedBy,
                uploadedAt: att.uploadedAt,
              }))
            );
          }

          return inserted!.id;
        });
      } catch (err) {
        if (err instanceof QuoteRouteConflictError) {
          return reply.status(err.statusCode).send({ error: err.errorCode, message: err.message });
        }
        throw err;
      }

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'QUOTE_REVISED',
        entityType: 'quote',
        entityId: createdId,
        homeId: parent.homeId,
        ipAddress: request.ip,
        beforeValues: { parentQuoteId: parent.id, revisionNumber: parentRevisionNumber },
        afterValues: {
          revisionNumber,
          parentQuoteId: rootParentId,
          quoteKind,
          quotedTotalCents: normalizedTotalCents,
        },
      });

      const fullQuote = await loadPostgresQuoteById(createdId);
      return reply.status(201).send({ quote: fullQuote });
    }
  );

  app.patch(
    '/api/quotes/:id/options',
    {
      schema: { tags: ['Quotes'], summary: 'Toggle quote options/alternates for bid leveling' },
    },
    async (request, reply) => {
      if (!canAccess(request.actor.role, 'quotes:issue') && !canAccess(request.actor.role, 'quotes:decide')) {
        return reply.status(403).send({
          error: 'Forbidden',
          message: `Role "${request.actor.role}" lacks permission to update quote options.`,
        });
      }

      const { id } = request.params as { id: string };
      const parsed = updateQuoteOptionsSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;

      if (d.costCodeSplits) {
        const splitErr = validateQuoteSplitsInput(d.costCodeSplits);
        if (splitErr) {
          return reply.status(splitErr.status).send(splitErr.body);
        }
      }

      const normalizedOptions = normalizeQuoteOptions(d.options);

      if (isUsingDemoStore()) {
        const quote = demoStore.quotes.find((q) => q.id === id);
        if (!quote) return reply.status(404).send({ error: 'QuoteNotFound' });

        if (quote.status !== 'sent' && quote.status !== 'sub_adjusted') {
          return reply.status(409).send({
            error: 'InvalidQuoteState',
            message: `Cannot update options on a finalized quote ("${quote.status}").`,
          });
        }

        const prevTotal = quote.quotedTotalCents;
        const prevOptions = normalizeQuoteOptions(quote.options ?? []);
        const prevLatest = quote.rounds[quote.rounds.length - 1];
        const prevSelectedOptionsCents = prevOptions.reduce(
          (sum, o) => (o.selected ? sum + o.amountCents : sum),
          0
        );
        const prevNonBase =
          (quote.taxCents ?? 0) + (quote.deliveryCents ?? 0) + prevSelectedOptionsCents;
        const baseAmountCents =
          quote.status === 'sub_adjusted' &&
          prevLatest?.actorType === 'subcontractor' &&
          prevLatest.proposedTotalCents >= prevNonBase
            ? prevLatest.proposedTotalCents - prevNonBase
            : resolveBaseAmountCents({
                baseAmountCents: quote.baseAmountCents,
                taxCents: quote.taxCents,
                deliveryCents: quote.deliveryCents,
                options: prevOptions,
                quotedTotalCents: quote.quotedTotalCents,
              });
        const newTotal = calculateNormalizedQuoteTotalCents({
          baseAmountCents,
          taxCents: quote.taxCents ?? 0,
          deliveryCents: quote.deliveryCents ?? 0,
          allowanceCents: quote.allowanceCents ?? 0,
          options: normalizedOptions,
        });
        if (newTotal < 0) {
          return reply.status(400).send({
            error: 'InvalidQuoteTotal',
            message: 'Normalized quote total cannot be negative.',
          });
        }

        const existingSplits = quote.costCodeSplits ?? [];
        const effectiveSplits = d.costCodeSplits !== undefined ? d.costCodeSplits : existingSplits;
        if (effectiveSplits.length > 0) {
          const splitSum = effectiveSplits.reduce((sum, s) => sum + s.amountCents, 0);
          if (splitSum !== newTotal) {
            return reply.status(400).send({
              error: 'CostCodeSplitsMismatch',
              message: 'Updated costCodeSplits matching the new normalized total are required.',
            });
          }
        }

        quote.baseAmountCents = baseAmountCents;
        quote.options = normalizedOptions;
        if (d.costCodeSplits !== undefined) quote.costCodeSplits = d.costCodeSplits;
        if (d.exclusions !== undefined) quote.exclusions = d.exclusions;
        quote.quotedTotalCents = newTotal;

        if (quote.status === 'sub_adjusted') {
          quote.rounds.push({
            roundNumber: quote.rounds.length + 1,
            actorType: 'estimator',
            proposedTotalCents: newTotal,
            comment: d.comment?.trim() || 'Estimator updated quote options/alternates.',
            createdAt: new Date().toISOString(),
          });
        }

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'QUOTE_OPTIONS_UPDATED',
          entityType: 'quote',
          entityId: quote.id,
          homeId: quote.homeId,
          ipAddress: request.ip,
          beforeValues: { quotedTotalCents: prevTotal, options: prevOptions },
          afterValues: {
            quotedTotalCents: newTotal,
            options: normalizedOptions,
            ...(d.comment ? { comment: d.comment } : {}),
          },
        });

        return { quote: formatDemoQuote(quote) };
      }

      if (!isValidUuid(id)) return reply.status(404).send({ error: 'QuoteNotFound' });
      if (d.costCodeSplits) {
        const missingSplitCode = await checkPgSplitCostCodesExist(d.costCodeSplits);
        if (missingSplitCode) {
          return reply.status(400).send({
            error: 'InvalidCostCode',
            message: `Split cost code "${missingSplitCode}" does not exist.`,
          });
        }
      }
      const db = getDb();
      const [quote] = await db.select().from(quotes).where(eq(quotes.id, id)).limit(1);
      if (!quote) return reply.status(404).send({ error: 'QuoteNotFound' });

      if (quote.status !== 'sent' && quote.status !== 'sub_adjusted') {
        return reply.status(409).send({
          error: 'InvalidQuoteState',
          message: `Cannot update options on a finalized quote ("${quote.status}").`,
        });
      }

      const prevOptions = normalizeQuoteOptions((quote.optionsJson ?? []) as QuoteOptionItem[]);
      const existingRounds = await db
        .select()
        .from(quoteRounds)
        .where(eq(quoteRounds.quoteId, quote.id))
        .orderBy(asc(quoteRounds.roundNumber));
      const prevLatest = existingRounds[existingRounds.length - 1];
      const prevSelectedOptionsCents = prevOptions.reduce(
        (sum, o) => (o.selected ? sum + o.amountCents : sum),
        0
      );
      const prevNonBase =
        (quote.taxCents ?? 0) + (quote.deliveryCents ?? 0) + prevSelectedOptionsCents;
      const baseAmountCents =
        quote.status === 'sub_adjusted' &&
        prevLatest?.actorType === 'subcontractor' &&
        prevLatest.proposedTotalCents >= prevNonBase
          ? prevLatest.proposedTotalCents - prevNonBase
          : resolveBaseAmountCents({
              baseAmountCents: quote.baseAmountCents,
              taxCents: quote.taxCents,
              deliveryCents: quote.deliveryCents,
              options: prevOptions,
              quotedTotalCents: quote.quotedTotalCents,
            });
      const newTotal = calculateNormalizedQuoteTotalCents({
        baseAmountCents,
        taxCents: quote.taxCents ?? 0,
        deliveryCents: quote.deliveryCents ?? 0,
        allowanceCents: quote.allowanceCents ?? 0,
        options: normalizedOptions,
      });
      if (newTotal < 0) {
        return reply.status(400).send({
          error: 'InvalidQuoteTotal',
          message: 'Normalized quote total cannot be negative.',
        });
      }

      const existingSplits = (quote.costCodeSplitsJson ?? []) as QuoteCostCodeSplit[];
      const effectiveSplits = d.costCodeSplits !== undefined ? d.costCodeSplits : existingSplits;
      if (effectiveSplits.length > 0) {
        const splitSum = effectiveSplits.reduce((sum, s) => sum + s.amountCents, 0);
        if (splitSum !== newTotal) {
          return reply.status(400).send({
            error: 'CostCodeSplitsMismatch',
            message: 'Updated costCodeSplits matching the new normalized total are required.',
          });
        }
      }

      await db.transaction(async (tx) => {
        await tx
          .update(quotes)
          .set({
            baseAmountCents,
            optionsJson: normalizedOptions,
            ...(d.costCodeSplits !== undefined ? { costCodeSplitsJson: d.costCodeSplits } : {}),
            ...(d.exclusions !== undefined ? { exclusions: d.exclusions } : {}),
            quotedTotalCents: newTotal,
          })
          .where(eq(quotes.id, quote.id));

        if (quote.status === 'sub_adjusted') {
          await tx.insert(quoteRounds).values({
            quoteId: quote.id,
            roundNumber: (prevLatest?.roundNumber ?? 0) + 1,
            actorType: 'estimator',
            actorUserId: isValidUuid(request.actor.userId) ? request.actor.userId : null,
            proposedTotalCents: newTotal,
            comment: d.comment?.trim() || 'Estimator updated quote options/alternates.',
          });
        }
      });

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'QUOTE_OPTIONS_UPDATED',
        entityType: 'quote',
        entityId: quote.id,
        homeId: quote.homeId,
        ipAddress: request.ip,
        beforeValues: { quotedTotalCents: quote.quotedTotalCents, options: prevOptions },
        afterValues: {
          quotedTotalCents: newTotal,
          options: normalizedOptions,
          ...(d.comment ? { comment: d.comment } : {}),
        },
      });

      const updatedQuote = await loadPostgresQuoteById(quote.id);
      return { quote: updatedQuote };
    }
  );

  app.post(
    '/api/quotes/:id/attachments/upload-url',
    { schema: { tags: ['Quotes'], summary: 'Request a presigned upload URL for a quote attachment' } },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = quoteAttachmentUploadUrlSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;

      let quoteMeta: { id: string; homeId: string; subCompanyId: string; costCode: string } | null = null;
      if (isUsingDemoStore()) {
        const found = demoStore.quotes.find((q) => q.id === id);
        if (found) {
          quoteMeta = {
            id: found.id,
            homeId: found.homeId,
            subCompanyId: found.subCompanyId,
            costCode: found.costCode,
          };
        }
      } else if (isValidUuid(id)) {
        const db = getDb();
        const [found] = await db
          .select({
            id: quotes.id,
            homeId: quotes.homeId,
            subCompanyId: quotes.subCompanyId,
            costCode: quotes.costCode,
          })
          .from(quotes)
          .where(eq(quotes.id, id))
          .limit(1);
        if (found) quoteMeta = found;
      }

      if (!quoteMeta) return reply.status(404).send({ error: 'QuoteNotFound' });
      if (!canAccessQuoteAttachments(request.actor, quoteMeta)) {
        return reply.status(403).send({ error: 'Forbidden' });
      }

      const normalizedContentType = d.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
      if (!validateAllowedMimeType(normalizedContentType)) {
        return reply.status(400).send({
          error: 'UnsupportedMediaType',
          message: 'Only PDF, PNG, JPEG, and WebP files are allowed.',
        });
      }

      try {
        validateUploadSize(d.fileSizeBytes, MAX_QUOTE_ATTACHMENT_MB);
      } catch (err) {
        return reply.status(413).send({
          error: 'PayloadTooLarge',
          message: err instanceof Error ? err.message : 'File exceeds maximum upload size.',
        });
      }

      const sanitized = sanitizeFileName(d.fileName);
      const storageKey = `homes/${quoteMeta.homeId}/quotes/${quoteMeta.id}/${crypto.randomUUID()}-${sanitized}`;
      const { url, expiresIn } = await getPresignedUploadUrl(storageKey, normalizedContentType);

      return { uploadUrl: url, storageKey, expiresIn };
    }
  );

  app.post(
    '/api/quotes/:id/attachments',
    { schema: { tags: ['Quotes'], summary: 'Register uploaded attachment metadata on a quote' } },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = createQuoteAttachmentSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;

      let quoteMeta: { id: string; homeId: string; subCompanyId: string; costCode: string } | null = null;
      if (isUsingDemoStore()) {
        const found = demoStore.quotes.find((q) => q.id === id);
        if (found) {
          quoteMeta = {
            id: found.id,
            homeId: found.homeId,
            subCompanyId: found.subCompanyId,
            costCode: found.costCode,
          };
        }
      } else if (isValidUuid(id)) {
        const db = getDb();
        const [found] = await db
          .select({
            id: quotes.id,
            homeId: quotes.homeId,
            subCompanyId: quotes.subCompanyId,
            costCode: quotes.costCode,
          })
          .from(quotes)
          .where(eq(quotes.id, id))
          .limit(1);
        if (found) quoteMeta = found;
      }

      if (!quoteMeta) return reply.status(404).send({ error: 'QuoteNotFound' });
      if (!canAccessQuoteAttachments(request.actor, quoteMeta)) {
        return reply.status(403).send({ error: 'Forbidden' });
      }

      const normalizedContentType = d.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
      if (!validateAllowedMimeType(normalizedContentType)) {
        return reply.status(400).send({
          error: 'UnsupportedMediaType',
          message: 'Only PDF, PNG, JPEG, and WebP files are allowed.',
        });
      }

      try {
        validateUploadSize(d.fileSizeBytes, MAX_QUOTE_ATTACHMENT_MB);
      } catch (err) {
        return reply.status(413).send({
          error: 'PayloadTooLarge',
          message: err instanceof Error ? err.message : 'File exceeds maximum upload size.',
        });
      }

      const expectedPrefix = `homes/${quoteMeta.homeId}/quotes/${quoteMeta.id}/`;
      if (!hasValidStorageKeyPrefix(d.storageKey, expectedPrefix)) {
        return reply.status(403).send({
          error: 'InvalidStorageKey',
          message: 'Storage key prefix does not match this quote.',
        });
      }

      if (isUsingDemoStore()) {
        const attachment: DemoQuoteAttachment = {
          id: `qa-${crypto.randomUUID().slice(0, 8)}`,
          quoteId: quoteMeta.id,
          attachmentType: d.attachmentType,
          fileName: sanitizeFileName(d.fileName),
          contentType: normalizedContentType,
          fileSizeBytes: d.fileSizeBytes,
          storageKey: d.storageKey,
          revisionLabel: d.revisionLabel,
          uploadedBy: request.actor.userId,
          uploadedAt: new Date().toISOString(),
        };
        demoStore.quoteAttachments.unshift(attachment);

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'QUOTE_ATTACHMENT_UPLOADED',
          entityType: 'quote_attachment',
          entityId: attachment.id,
          homeId: quoteMeta.homeId,
          ipAddress: request.ip,
          afterValues: {
            quoteId: quoteMeta.id,
            attachmentType: attachment.attachmentType,
            fileName: attachment.fileName,
            revisionLabel: attachment.revisionLabel,
          },
        });

        return reply.status(201).send({ attachment: toAttachmentDto(attachment) });
      }

      const db = getDb();
      const [inserted] = await db
        .insert(quoteAttachments)
        .values({
          quoteId: quoteMeta.id,
          attachmentType: d.attachmentType,
          fileName: sanitizeFileName(d.fileName),
          contentType: normalizedContentType,
          fileSizeBytes: d.fileSizeBytes,
          storageKey: d.storageKey,
          revisionLabel: d.revisionLabel,
          uploadedBy: isValidUuid(request.actor.userId) ? request.actor.userId : null,
        })
        .returning();

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'QUOTE_ATTACHMENT_UPLOADED',
        entityType: 'quote_attachment',
        entityId: inserted!.id,
        homeId: quoteMeta.homeId,
        ipAddress: request.ip,
        afterValues: {
          quoteId: quoteMeta.id,
          attachmentType: inserted!.attachmentType,
          fileName: inserted!.fileName,
          revisionLabel: inserted!.revisionLabel,
        },
      });

      return reply.status(201).send({ attachment: toAttachmentDto(inserted!) });
    }
  );

  app.get(
    '/api/quotes/:id/attachments/:attId/download',
    { schema: { tags: ['Quotes'], summary: 'Get a presigned download URL for a quote attachment' } },
    async (request, reply) => {
      const { id, attId } = request.params as { id: string; attId: string };

      let quoteMeta: { id: string; homeId: string; subCompanyId: string; costCode: string } | null = null;
      let attRecord: {
        id: string;
        quoteId: string;
        fileName: string;
        contentType: string;
        storageKey: string;
      } | null = null;

      if (isUsingDemoStore()) {
        const found = demoStore.quotes.find((q) => q.id === id);
        if (found) {
          quoteMeta = {
            id: found.id,
            homeId: found.homeId,
            subCompanyId: found.subCompanyId,
            costCode: found.costCode,
          };
          const att = demoStore.quoteAttachments.find((a) => a.id === attId && a.quoteId === found.id);
          if (att) {
            attRecord = {
              id: att.id,
              quoteId: att.quoteId,
              fileName: att.fileName,
              contentType: att.contentType,
              storageKey: att.storageKey,
            };
          }
        }
      } else if (isValidUuid(id) && isValidUuid(attId)) {
        const db = getDb();
        const [[found], [att]] = await Promise.all([
          db
            .select({
              id: quotes.id,
              homeId: quotes.homeId,
              subCompanyId: quotes.subCompanyId,
              costCode: quotes.costCode,
            })
            .from(quotes)
            .where(eq(quotes.id, id))
            .limit(1),
          db
            .select({
              id: quoteAttachments.id,
              quoteId: quoteAttachments.quoteId,
              fileName: quoteAttachments.fileName,
              contentType: quoteAttachments.contentType,
              storageKey: quoteAttachments.storageKey,
            })
            .from(quoteAttachments)
            .where(and(eq(quoteAttachments.id, attId), eq(quoteAttachments.quoteId, id)))
            .limit(1),
        ]);
        if (found) quoteMeta = found;
        if (att) attRecord = att;
      }

      if (!quoteMeta) return reply.status(404).send({ error: 'QuoteNotFound' });
      if (!canAccessQuoteAttachments(request.actor, quoteMeta)) {
        return reply.status(403).send({ error: 'Forbidden' });
      }
      if (!attRecord || !isSafeStorageKey(attRecord.storageKey)) {
        return reply.status(404).send({ error: 'AttachmentNotFound' });
      }

      const { url, expiresIn } = await getPresignedDownloadUrl(attRecord.storageKey);
      return {
        downloadUrl: url,
        fileName: attRecord.fileName,
        contentType: attRecord.contentType,
        expiresIn,
      };
    }
  );

  app.post(
    '/api/quotes/:id/counter',
    {
      preHandler: [requirePermission('quotes:respond_own')],
      schema: { tags: ['Quotes'], summary: 'Subcontractor adjusts quote price or quantity (Rule 3)' },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = quoteCounterSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }

      if (!request.actor.subCompanyId) {
        return reply.status(403).send({ error: 'Forbidden', message: 'Subcontractor company link required.' });
      }

      const d = parsed.data;
      if (d.costCodeSplits) {
        const splitErr = validateQuoteSplitsInput(d.costCodeSplits);
        if (splitErr) {
          return reply.status(splitErr.status).send(splitErr.body);
        }
      }

      const normalizedTotalCents = d.proposedTotalCents;
      if (normalizedTotalCents < 0) {
        return reply.status(400).send({
          error: 'InvalidQuoteTotal',
          message: 'Normalized quote total cannot be negative.',
        });
      }

      if (isUsingDemoStore()) {
        const quote = demoStore.quotes.find((q) => q.id === id);
        if (!quote) return reply.status(404).send({ error: 'QuoteNotFound' });

        if (quote.subCompanyId !== request.actor.subCompanyId) {
          return reply.status(403).send({ error: 'Forbidden' });
        }
        if (quote.status !== 'sent') {
          return reply.status(409).send({
            error: 'InvalidQuoteState',
            message: `Cannot counter a quote with status "${quote.status}". Only sent quotes can be adjusted.`,
          });
        }

        const existingSplits = quote.costCodeSplits ?? [];
        const effectiveSplits = d.costCodeSplits !== undefined ? d.costCodeSplits : existingSplits;
        if (effectiveSplits.length > 0) {
          const splitSum = effectiveSplits.reduce((sum, s) => sum + s.amountCents, 0);
          if (splitSum !== normalizedTotalCents) {
            return reply.status(400).send({
              error: 'CostCodeSplitsMismatch',
              message: 'Updated costCodeSplits matching the new normalized total are required.',
            });
          }
        }

        const prevTotal = quote.quotedTotalCents;
        quote.status = 'sub_adjusted';
        quote.rounds.push({
          roundNumber: quote.rounds.length + 1,
          actorType: 'subcontractor',
          proposedTotalCents: normalizedTotalCents,
          proposedQuantity: d.proposedQuantity,
          comment: d.comment,
          createdAt: new Date().toISOString(),
        });

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'QUOTE_COUNTER_SUBMITTED',
          entityType: 'quote',
          entityId: quote.id,
          homeId: quote.homeId,
          ipAddress: request.ip,
          beforeValues: { quotedTotalCents: prevTotal },
          afterValues: {
            proposedTotalCents: normalizedTotalCents,
            proposedQuantity: d.proposedQuantity,
          },
        });

        return { quote: formatDemoQuote(quote) };
      }

      if (!isValidUuid(id)) return reply.status(404).send({ error: 'QuoteNotFound' });
      if (d.costCodeSplits) {
        const missingSplitCode = await checkPgSplitCostCodesExist(d.costCodeSplits);
        if (missingSplitCode) {
          return reply.status(400).send({
            error: 'InvalidCostCode',
            message: `Split cost code "${missingSplitCode}" does not exist.`,
          });
        }
      }
      const db = getDb();
      const [quote] = await db.select().from(quotes).where(eq(quotes.id, id)).limit(1);
      if (!quote) return reply.status(404).send({ error: 'QuoteNotFound' });

      if (quote.subCompanyId !== request.actor.subCompanyId) {
        return reply.status(403).send({ error: 'Forbidden' });
      }
      if (quote.status !== 'sent') {
        return reply.status(409).send({
          error: 'InvalidQuoteState',
          message: `Cannot counter a quote with status "${quote.status}". Only sent quotes can be adjusted.`,
        });
      }

      const existingSplits = (quote.costCodeSplitsJson ?? []) as QuoteCostCodeSplit[];
      const effectiveSplits = d.costCodeSplits !== undefined ? d.costCodeSplits : existingSplits;
      if (effectiveSplits.length > 0) {
        const splitSum = effectiveSplits.reduce((sum, s) => sum + s.amountCents, 0);
        if (splitSum !== normalizedTotalCents) {
          return reply.status(400).send({
            error: 'CostCodeSplitsMismatch',
            message: 'Updated costCodeSplits matching the new normalized total are required.',
          });
        }
      }

      const existingRounds = await db
        .select({ roundNumber: quoteRounds.roundNumber })
        .from(quoteRounds)
        .where(eq(quoteRounds.quoteId, quote.id));

      const nextRoundNumber =
        existingRounds.reduce((max, r) => Math.max(max, r.roundNumber), 0) + 1;

      await db.transaction(async (tx) => {
        await tx
          .update(quotes)
          .set({
            status: 'sub_adjusted',
          })
          .where(eq(quotes.id, quote.id));

        await tx.insert(quoteRounds).values({
          quoteId: quote.id,
          roundNumber: nextRoundNumber,
          actorType: 'subcontractor',
          actorUserId: isValidUuid(request.actor.userId) ? request.actor.userId : null,
          proposedTotalCents: normalizedTotalCents,
          proposedQuantity:
            d.proposedQuantity !== undefined ? String(d.proposedQuantity) : null,
          comment: d.comment,
        });
      });

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'QUOTE_COUNTER_SUBMITTED',
        entityType: 'quote',
        entityId: quote.id,
        homeId: quote.homeId,
        ipAddress: request.ip,
        beforeValues: { quotedTotalCents: quote.quotedTotalCents },
        afterValues: {
          proposedTotalCents: normalizedTotalCents,
          proposedQuantity: d.proposedQuantity,
        },
      });

      const updatedQuote = await loadPostgresQuoteById(quote.id);
      return { quote: updatedQuote };
    }
  );

  app.post(
    '/api/quotes/:id/accept',
    {
      preHandler: [requirePermission('quotes:respond_own')],
      schema: { tags: ['Quotes'], summary: 'Subcontractor accepts a sent quote as-is' },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!request.actor.subCompanyId) {
        return reply.status(403).send({ error: 'Forbidden', message: 'Subcontractor company link required.' });
      }

      if (isUsingDemoStore()) {
        const quote = demoStore.quotes.find((q) => q.id === id);
        if (!quote) return reply.status(404).send({ error: 'QuoteNotFound' });
        if (quote.subCompanyId !== request.actor.subCompanyId) {
          return reply.status(403).send({ error: 'Forbidden' });
        }
        if (quote.status !== 'sent') {
          return reply.status(409).send({
            error: 'InvalidQuoteState',
            message: `Cannot accept a quote with status "${quote.status}".`,
          });
        }
        const home = demoStore.homes.find((h) => h.id === quote.homeId);
        const est = demoStore.estimates.get(quote.homeId);
        if (home?.stage === 'live_budget' || est?.status === 'approved') {
          return reply.status(409).send({
            error: 'BudgetLocked',
            message: 'Cannot accept a quote onto an approved or live job cost budget.',
          });
        }

        const prevStatus = quote.status;
        quote.status = 'accepted';
        quote.rounds.push({
          roundNumber: quote.rounds.length + 1,
          actorType: 'subcontractor',
          proposedTotalCents: quote.quotedTotalCents,
          comment: 'Accepted quote as issued.',
          createdAt: new Date().toISOString(),
        });

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'QUOTE_ACCEPTED_BY_SUB',
          entityType: 'quote',
          entityId: quote.id,
          homeId: quote.homeId,
          ipAddress: request.ip,
          beforeValues: { status: prevStatus },
          afterValues: { status: quote.status, quotedTotalCents: quote.quotedTotalCents },
        });

        return { quote: formatDemoQuote(quote) };
      }

      if (!isValidUuid(id)) return reply.status(404).send({ error: 'QuoteNotFound' });
      const db = getDb();
      const [quote] = await db.select().from(quotes).where(eq(quotes.id, id)).limit(1);
      if (!quote) return reply.status(404).send({ error: 'QuoteNotFound' });
      if (quote.subCompanyId !== request.actor.subCompanyId) {
        return reply.status(403).send({ error: 'Forbidden' });
      }
      if (quote.status !== 'sent') {
        return reply.status(409).send({
          error: 'InvalidQuoteState',
          message: `Cannot accept a quote with status "${quote.status}".`,
        });
      }

      const [[home], [quoteEst], [latestEst]] = await Promise.all([
        db.select().from(homes).where(eq(homes.id, quote.homeId)).limit(1),
        db.select().from(estimates).where(eq(estimates.id, quote.estimateId)).limit(1),
        db
          .select()
          .from(estimates)
          .where(eq(estimates.homeId, quote.homeId))
          .orderBy(desc(estimates.versionNumber))
          .limit(1),
      ]);
      if (
        home?.stage === 'live_budget' ||
        quoteEst?.status === 'approved' ||
        latestEst?.status === 'approved'
      ) {
        return reply.status(409).send({
          error: 'BudgetLocked',
          message: 'Cannot accept a quote onto an approved or live job cost budget.',
        });
      }

      const existingRounds = await db
        .select({ roundNumber: quoteRounds.roundNumber })
        .from(quoteRounds)
        .where(eq(quoteRounds.quoteId, quote.id));
      const nextRoundNumber =
        existingRounds.reduce((max, r) => Math.max(max, r.roundNumber), 0) + 1;

      try {
        await db.transaction(async (tx) => {
          const [txHome] = await tx.select().from(homes).where(eq(homes.id, quote.homeId)).limit(1);
          const [txLatestEst] = await tx
            .select()
            .from(estimates)
            .where(eq(estimates.homeId, quote.homeId))
            .orderBy(desc(estimates.versionNumber))
            .limit(1);
          if (txHome?.stage === 'live_budget' || txLatestEst?.status === 'approved') {
            throw new QuoteRouteConflictError(
              409,
              'BudgetLocked',
              'Cannot accept a quote onto an approved or live job cost budget.'
            );
          }

          const [acceptedRow] = await tx
            .update(quotes)
            .set({ status: 'accepted', decidedAt: new Date() })
            .where(and(eq(quotes.id, quote.id), eq(quotes.status, 'sent')))
            .returning({ id: quotes.id });
          if (!acceptedRow) {
            throw new QuoteRouteConflictError(
              409,
              'InvalidQuoteState',
              'Quote state changed concurrently and cannot be accepted.'
            );
          }

          await tx.insert(quoteRounds).values({
            quoteId: quote.id,
            roundNumber: nextRoundNumber,
            actorType: 'subcontractor',
            actorUserId: isValidUuid(request.actor.userId) ? request.actor.userId : null,
            proposedTotalCents: quote.quotedTotalCents,
            comment: 'Accepted quote as issued.',
          });
        });
      } catch (err) {
        if (err instanceof QuoteRouteConflictError) {
          return reply.status(err.statusCode).send({ error: err.errorCode, message: err.message });
        }
        throw err;
      }

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'QUOTE_ACCEPTED_BY_SUB',
        entityType: 'quote',
        entityId: quote.id,
        homeId: quote.homeId,
        ipAddress: request.ip,
        beforeValues: { status: quote.status },
        afterValues: { status: 'accepted', quotedTotalCents: quote.quotedTotalCents },
      });

      const updatedQuote = await loadPostgresQuoteById(quote.id);
      return { quote: updatedQuote };
    }
  );

  app.post(
    '/api/quotes/:id/decision',
    {
      preHandler: [requirePermission('quotes:decide')],
      schema: { tags: ['Quotes'], summary: 'Estimator accepts, rejects, or renegotiates a quote' },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = quoteDecisionSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }

      if (isUsingDemoStore()) {
        const quote = demoStore.quotes.find((q) => q.id === id);
        if (!quote) return reply.status(404).send({ error: 'QuoteNotFound' });

        if (quote.status === 'superseded') {
          return reply.status(409).send({
            error: 'QuoteSuperseded',
            message: 'Superseded quote revisions cannot be accepted or rejected.',
          });
        }
        if (quote.status !== 'sent' && quote.status !== 'sub_adjusted') {
          return reply.status(409).send({
            error: 'InvalidQuoteState',
            message: `Quote is already finalized ("${quote.status}") and cannot be modified.`,
          });
        }

        const prevStatus = quote.status;
        if (parsed.data.decision === 'accept') {
          const home = demoStore.homes.find((h) => h.id === quote.homeId);
          const est = demoStore.estimates.get(quote.homeId);
          if (home?.stage === 'live_budget' || est?.status === 'approved') {
            return reply.status(409).send({
              error: 'BudgetLocked',
              message: 'Cannot accept a quote onto an approved or live job cost budget.',
            });
          }

          const latest = quote.rounds[quote.rounds.length - 1];
          const options = normalizeQuoteOptions(quote.options ?? []);
          const taxCents = quote.taxCents ?? 0;
          const deliveryCents = quote.deliveryCents ?? 0;
          const allowanceCents = quote.allowanceCents ?? 0;
          const selectedOptionsCents = options.reduce((sum, o) => (o.selected ? sum + o.amountCents : sum), 0);

          let nextBaseAmount = resolveBaseAmountCents({
            baseAmountCents: quote.baseAmountCents,
            taxCents,
            deliveryCents,
            options,
            quotedTotalCents: quote.quotedTotalCents,
          });
          let normalizedTotal: number;
          if (prevStatus === 'sub_adjusted' && latest?.actorType === 'subcontractor') {
            normalizedTotal = latest.proposedTotalCents;
            const nonBase = taxCents + deliveryCents + selectedOptionsCents;
            if (normalizedTotal >= nonBase) {
              nextBaseAmount = normalizedTotal - nonBase;
            }
          } else {
            normalizedTotal = calculateNormalizedQuoteTotalCents({
              baseAmountCents: nextBaseAmount,
              taxCents,
              deliveryCents,
              allowanceCents,
              options,
            });
          }
          if (normalizedTotal < 0) {
            return reply.status(400).send({
              error: 'InvalidQuoteTotal',
              message: 'Normalized quote total cannot be negative.',
            });
          }

          const splits = quote.costCodeSplits ?? [];
          if (splits.length > 0) {
            const splitSum = splits.reduce((sum, s) => sum + s.amountCents, 0);
            if (splitSum !== normalizedTotal) {
              return reply.status(400).send({
                error: 'CostCodeSplitsMismatch',
                message: 'Updated costCodeSplits matching the new normalized total are required.',
              });
            }
          }

          quote.baseAmountCents = nextBaseAmount;
          quote.options = options;
          quote.quotedTotalCents = normalizedTotal;
          quote.status = 'accepted';

          const sub = demoStore.subcontractors.find((s) => s.id === quote.subCompanyId);
          const pricingSource = sub?.companyType === 'supplier' ? 'supplier' : 'sub';
          const poType = resolvePoType(sub?.companyType, quote.costCode);

          if (est) {
            if (splits.length > 0) {
              for (const split of splits) {
                const line = est.lines.find((l) => l.costCode === split.costCode);
                if (line) {
                  line.selectedSubId = quote.subCompanyId;
                  line.selectedSubName = sub?.legalName ?? quote.subName;
                  line.quantity = 1;
                  line.unit = 'LS';
                  line.unitPriceCents = split.amountCents;
                  line.extendedCents = split.amountCents;
                  line.pricingSource = pricingSource;
                  line.isAllowanceOrFixed = false;
                }
              }
            } else {
              const line = est.lines.find((l) => l.costCode === quote.costCode);
              if (line) {
                line.selectedSubId = quote.subCompanyId;
                line.selectedSubName = sub?.legalName ?? quote.subName;
                line.quantity = 1;
                line.unit = 'LS';
                line.unitPriceCents = normalizedTotal;
                line.extendedCents = normalizedTotal;
                line.pricingSource = pricingSource;
                line.isAllowanceOrFixed = false;
              }
            }
          }

          await writeAuditLog({
            actorUserId: request.actor.userId,
            actorEmail: request.actor.email,
            action: 'QUOTE_DECISION',
            entityType: 'quote',
            entityId: quote.id,
            homeId: quote.homeId,
            ipAddress: request.ip,
            beforeValues: { status: prevStatus },
            afterValues: {
              status: quote.status,
              decision: parsed.data.decision,
              normalizedTotalCents: normalizedTotal,
            },
          });

          const scopeSummary = buildScopeSummary({
            costCodeName: quote.costCodeName,
            vendorQuoteNumber: quote.vendorQuoteNumber,
            options,
            latestComment: latest?.comment,
          });

          return {
            quote: formatDemoQuote(quote),
            draftPoUrl: `/purchase-orders?fromQuoteId=${quote.id}`,
            draftPoPayload: {
              quoteId: quote.id,
              homeId: quote.homeId,
              costCode: quote.costCode,
              subId: quote.subCompanyId,
              poType,
              totalCents: normalizedTotal,
              scopeSummary,
            },
          };
        }

        if (parsed.data.decision === 'reject') {
          quote.status = 'rejected';
        } else {
          quote.status = 'sent';
          quote.rounds.push({
            roundNumber: quote.rounds.length + 1,
            actorType: 'estimator',
            proposedTotalCents: quote.quotedTotalCents,
            comment: parsed.data.note ?? 'Returned to subcontractor for renegotiation.',
            createdAt: new Date().toISOString(),
          });
        }

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'QUOTE_DECISION',
          entityType: 'quote',
          entityId: quote.id,
          homeId: quote.homeId,
          ipAddress: request.ip,
          beforeValues: { status: prevStatus },
          afterValues: { status: quote.status, decision: parsed.data.decision },
        });

        return { quote: formatDemoQuote(quote) };
      }

      if (!isValidUuid(id)) return reply.status(404).send({ error: 'QuoteNotFound' });
      const db = getDb();
      const [quote] = await db.select().from(quotes).where(eq(quotes.id, id)).limit(1);
      if (!quote) return reply.status(404).send({ error: 'QuoteNotFound' });

      if (quote.status === 'superseded') {
        return reply.status(409).send({
          error: 'QuoteSuperseded',
          message: 'Superseded quote revisions cannot be accepted or rejected.',
        });
      }
      if (quote.status !== 'sent' && quote.status !== 'sub_adjusted') {
        return reply.status(409).send({
          error: 'InvalidQuoteState',
          message: `Quote is already finalized ("${quote.status}") and cannot be modified.`,
        });
      }

      const [rounds, [sub], [cc], [home], [quoteEst], [latestEst]] = await Promise.all([
        db
          .select()
          .from(quoteRounds)
          .where(eq(quoteRounds.quoteId, quote.id))
          .orderBy(asc(quoteRounds.roundNumber)),
        db.select().from(subCompanies).where(eq(subCompanies.id, quote.subCompanyId)).limit(1),
        db.select().from(costCodes).where(eq(costCodes.code, quote.costCode)).limit(1),
        db.select().from(homes).where(eq(homes.id, quote.homeId)).limit(1),
        db.select().from(estimates).where(eq(estimates.id, quote.estimateId)).limit(1),
        db
          .select()
          .from(estimates)
          .where(eq(estimates.homeId, quote.homeId))
          .orderBy(desc(estimates.versionNumber))
          .limit(1),
      ]);

      const prevStatus = quote.status;
      const latest = rounds[rounds.length - 1];
      let nextStatus = quote.status;
      let acceptedNormalizedTotal: number | null = null;
      let acceptedOptions: QuoteOptionItem[] = [];
      let acceptedBaseAmount = quote.baseAmountCents;
      const splits = (quote.costCodeSplitsJson ?? []) as QuoteCostCodeSplit[];

      if (parsed.data.decision === 'accept') {
        if (
          home?.stage === 'live_budget' ||
          quoteEst?.status === 'approved' ||
          latestEst?.status === 'approved'
        ) {
          return reply.status(409).send({
            error: 'BudgetLocked',
            message: 'Cannot accept a quote onto an approved or live job cost budget.',
          });
        }

        acceptedOptions = normalizeQuoteOptions((quote.optionsJson ?? []) as QuoteOptionItem[]);
        const taxCents = quote.taxCents ?? 0;
        const deliveryCents = quote.deliveryCents ?? 0;
        const allowanceCents = quote.allowanceCents ?? 0;
        const selectedOptionsCents = acceptedOptions.reduce(
          (sum, o) => (o.selected ? sum + o.amountCents : sum),
          0
        );

        acceptedBaseAmount = resolveBaseAmountCents({
          baseAmountCents: quote.baseAmountCents,
          taxCents,
          deliveryCents,
          options: acceptedOptions,
          quotedTotalCents: quote.quotedTotalCents,
        });
        let normalizedTotal: number;
        if (prevStatus === 'sub_adjusted' && latest?.actorType === 'subcontractor') {
          normalizedTotal = latest.proposedTotalCents;
          const nonBase = taxCents + deliveryCents + selectedOptionsCents;
          if (normalizedTotal >= nonBase) {
            acceptedBaseAmount = normalizedTotal - nonBase;
          }
        } else {
          normalizedTotal = calculateNormalizedQuoteTotalCents({
            baseAmountCents: acceptedBaseAmount,
            taxCents,
            deliveryCents,
            allowanceCents,
            options: acceptedOptions,
          });
        }
        if (normalizedTotal < 0) {
          return reply.status(400).send({
            error: 'InvalidQuoteTotal',
            message: 'Normalized quote total cannot be negative.',
          });
        }
        if (splits.length > 0) {
          const splitSum = splits.reduce((sum, s) => sum + s.amountCents, 0);
          if (splitSum !== normalizedTotal) {
            return reply.status(400).send({
              error: 'CostCodeSplitsMismatch',
              message: 'Updated costCodeSplits matching the new normalized total are required.',
            });
          }
        }
        acceptedNormalizedTotal = normalizedTotal;
      }

      try {
        await db.transaction(async (tx) => {
          if (parsed.data.decision === 'accept' && acceptedNormalizedTotal !== null) {
            const [txHome] = await tx.select().from(homes).where(eq(homes.id, quote.homeId)).limit(1);
            const [txQuoteEst] = await tx
              .select()
              .from(estimates)
              .where(eq(estimates.id, quote.estimateId))
              .limit(1);
            const [txLatestEst] = await tx
              .select()
              .from(estimates)
              .where(eq(estimates.homeId, quote.homeId))
              .orderBy(desc(estimates.versionNumber))
              .limit(1);
            if (
              txHome?.stage === 'live_budget' ||
              txQuoteEst?.status === 'approved' ||
              txLatestEst?.status === 'approved'
            ) {
              throw new QuoteRouteConflictError(
                409,
                'BudgetLocked',
                'Cannot accept a quote onto an approved or live job cost budget.'
              );
            }

            nextStatus = 'accepted';
            const [updated] = await tx
              .update(quotes)
              .set({
                baseAmountCents: acceptedBaseAmount,
                optionsJson: acceptedOptions,
                quotedTotalCents: acceptedNormalizedTotal,
                status: 'accepted',
                decidedAt: new Date(),
              })
              .where(and(eq(quotes.id, quote.id), inArray(quotes.status, ['sent', 'sub_adjusted'])))
              .returning({ id: quotes.id });
            if (!updated) {
              throw new QuoteRouteConflictError(
                409,
                'InvalidQuoteState',
                'Quote state changed concurrently and cannot be modified.'
              );
            }

            const pricingSource = sub?.companyType === 'supplier' ? 'supplier' : 'sub';
            if (splits.length > 0) {
              for (const split of splits) {
                await tx
                  .update(estimateLines)
                  .set({
                    selectedSubId: quote.subCompanyId,
                    quantity: '1',
                    unit: 'LS',
                    unitPriceCents: split.amountCents,
                    extendedCents: split.amountCents,
                    pricingSource,
                    isAllowanceOrFixed: false,
                  })
                  .where(
                    and(
                      eq(estimateLines.estimateId, quote.estimateId),
                      eq(estimateLines.costCode, split.costCode)
                    )
                  );
              }
            } else {
              await tx
                .update(estimateLines)
                .set({
                  selectedSubId: quote.subCompanyId,
                  quantity: '1',
                  unit: 'LS',
                  unitPriceCents: acceptedNormalizedTotal,
                  extendedCents: acceptedNormalizedTotal,
                  pricingSource,
                  isAllowanceOrFixed: false,
                })
                .where(
                  and(
                    eq(estimateLines.estimateId, quote.estimateId),
                    eq(estimateLines.costCode, quote.costCode)
                  )
                );
            }
          } else if (parsed.data.decision === 'reject') {
            nextStatus = 'rejected';
            const [updated] = await tx
              .update(quotes)
              .set({ status: 'rejected', decidedAt: new Date() })
              .where(and(eq(quotes.id, quote.id), inArray(quotes.status, ['sent', 'sub_adjusted'])))
              .returning({ id: quotes.id });
            if (!updated) {
              throw new QuoteRouteConflictError(
                409,
                'InvalidQuoteState',
                'Quote state changed concurrently and cannot be modified.'
              );
            }
          } else {
            nextStatus = 'sent';
            const [updated] = await tx
              .update(quotes)
              .set({ status: 'sent' })
              .where(and(eq(quotes.id, quote.id), inArray(quotes.status, ['sent', 'sub_adjusted'])))
              .returning({ id: quotes.id });
            if (!updated) {
              throw new QuoteRouteConflictError(
                409,
                'InvalidQuoteState',
                'Quote state changed concurrently and cannot be modified.'
              );
            }

            await tx.insert(quoteRounds).values({
              quoteId: quote.id,
              roundNumber: (latest?.roundNumber ?? 0) + 1,
              actorType: 'estimator',
              actorUserId: isValidUuid(request.actor.userId) ? request.actor.userId : null,
              proposedTotalCents: quote.quotedTotalCents,
              comment: parsed.data.note ?? 'Returned to subcontractor for renegotiation.',
            });
          }
        });
      } catch (err) {
        if (err instanceof QuoteRouteConflictError) {
          return reply.status(err.statusCode).send({ error: err.errorCode, message: err.message });
        }
        throw err;
      }

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'QUOTE_DECISION',
        entityType: 'quote',
        entityId: quote.id,
        homeId: quote.homeId,
        ipAddress: request.ip,
        beforeValues: { status: prevStatus },
        afterValues: {
          status: nextStatus,
          decision: parsed.data.decision,
          ...(acceptedNormalizedTotal !== null ? { normalizedTotalCents: acceptedNormalizedTotal } : {}),
        },
      });

      const updatedQuote = await loadPostgresQuoteById(quote.id);
      if (parsed.data.decision === 'accept' && acceptedNormalizedTotal !== null) {
        const poType = resolvePoType(sub?.companyType, quote.costCode);
        const scopeSummary = buildScopeSummary({
          costCodeName: cc?.name ?? quote.costCode,
          vendorQuoteNumber: quote.vendorQuoteNumber,
          options: (quote.optionsJson ?? []) as QuoteOptionItem[],
          latestComment: latest?.comment,
        });
        return {
          quote: updatedQuote,
          draftPoUrl: `/purchase-orders?fromQuoteId=${quote.id}`,
          draftPoPayload: {
            quoteId: quote.id,
            homeId: quote.homeId,
            costCode: quote.costCode,
            subId: quote.subCompanyId,
            poType,
            totalCents: acceptedNormalizedTotal,
            scopeSummary,
          },
        };
      }

      return { quote: updatedQuote };
    }
  );
}
