import type { FastifyInstance } from 'fastify';
import { and, desc, eq } from 'drizzle-orm';
import {
  COST_CODE_MAP,
  DEFAULT_SYSTEM_SETTINGS,
  INTERNAL_ONLY_COST_CODES,
  canAccess,
  checkSubComplianceForPO,
  createPurchaseOrderSchema,
  formatPoNumber,
  type ComplianceDocRecord,
  type ComplianceDocType,
  type PoKind,
  type PoLineItem,
  type PoPdfData,
  type PoSelectionItem,
} from '@interstate/shared';
import { demoStore, type DemoPurchaseOrder } from '../data/demo-store.js';
import { getDb } from '../db/client.js';
import {
  complianceDocuments,
  costCodes,
  homes,
  purchaseOrders,
  quotes,
  subCompanies,
  subContacts,
  subdivisions,
  systemSettings,
} from '../db/schema/index.js';
import {
  isUsingDemoStore,
  requirePermission,
  requireRecentReauth,
} from '../security/auth-plugin.js';
import { isValidUuid, writeAuditLog } from '../security/audit.js';
import { createPoDocuSealSubmission } from '../services/docuseal.js';
import { generatePurchaseOrderPdf } from '../services/pdf-generator.js';

function serializeDemoPo(p: DemoPurchaseOrder) {
  return {
    id: p.id,
    poNumber: p.poNumber,
    homeId: p.homeId,
    homeCode: p.homeCode,
    costCode: p.costCode,
    costCodeName: p.costCodeName,
    subCompanyId: p.subCompanyId,
    subName: p.subName,
    quoteId: p.quoteId ?? null,
    parentPoId: p.parentPoId ?? null,
    poKind: (p.poKind ?? 'contract') as PoKind,
    poTitle: p.poTitle ?? null,
    scheduledCompletion: p.scheduledCompletion ?? null,
    selections: p.selections ?? [],
    lineItems: p.lineItems ?? [],
    poType: p.poType,
    scopeSummary: p.scopeSummary,
    planRevision: p.planRevision,
    totalCents: p.totalCents,
    masterAgreementRef: p.masterAgreementRef,
    status: p.status,
    docusealSubmissionId: p.docusealSubmissionId,
    subSignedAt: p.subSignedAt,
    approverSignedAt: p.approverSignedAt,
  };
}

function serializePgPo(
  p: typeof purchaseOrders.$inferSelect,
  homeCode: string,
  costCodeName: string,
  subName: string
) {
  return {
    id: p.id,
    poNumber: p.poNumber,
    homeId: p.homeId,
    homeCode,
    costCode: p.costCode,
    costCodeName,
    subCompanyId: p.subCompanyId,
    subName,
    quoteId: p.quoteId ?? null,
    parentPoId: p.parentPoId ?? null,
    poKind: (p.poKind ?? 'contract') as PoKind,
    poTitle: p.poTitle ?? null,
    scheduledCompletion: p.scheduledCompletion ?? null,
    selections: (p.selectionsJson ?? []) as PoSelectionItem[],
    lineItems: (p.lineItemsJson ?? []) as PoLineItem[],
    poType: p.poType,
    scopeSummary: p.scopeSummary,
    planRevision: p.planRevision,
    totalCents: p.totalCents,
    masterAgreementRef: p.masterAgreementRef,
    status: p.status,
    docusealSubmissionId: p.docusealSubmissionId ?? '',
    subSignedAt: p.subSignedAt ? p.subSignedAt.toISOString() : null,
    approverSignedAt: p.approverSignedAt ? p.approverSignedAt.toISOString() : null,
  };
}

export async function registerPurchaseOrderRoutes(app: FastifyInstance) {
  app.get('/api/purchase-orders', { schema: { tags: ['Purchase Orders'] } }, async (request, reply) => {
    if (request.actor.role === 'homeowner') {
      return reply.status(403).send({ error: 'Forbidden' });
    }
    const canSeeInternal = canAccess(request.actor.role, 'financials:view_internal');

    if (isUsingDemoStore()) {
      if (request.actor.role === 'subcontractor') {
        if (!request.actor.subCompanyId) {
          return { purchaseOrders: [] };
        }
        return {
          purchaseOrders: demoStore.purchaseOrders
            .filter(
              (p) =>
                p.subCompanyId === request.actor.subCompanyId &&
                !INTERNAL_ONLY_COST_CODES.has(p.costCode)
            )
            .map(serializeDemoPo),
        };
      }
      const pos = demoStore.purchaseOrders
        .filter((p) => canSeeInternal || !INTERNAL_ONLY_COST_CODES.has(p.costCode))
        .map(serializeDemoPo);
      return { purchaseOrders: pos };
    }

    const db = getDb();
    const isSubRole = request.actor.role === 'subcontractor';
    const subFilterId =
      isSubRole && isValidUuid(request.actor.subCompanyId) ? request.actor.subCompanyId : null;

    if (isSubRole && !subFilterId) {
      return { purchaseOrders: [] };
    }

    const [poRows, homeRows, subRows, codeRows] = await Promise.all([
      subFilterId
        ? db
            .select()
            .from(purchaseOrders)
            .where(eq(purchaseOrders.subCompanyId, subFilterId))
            .orderBy(desc(purchaseOrders.createdAt))
        : db.select().from(purchaseOrders).orderBy(desc(purchaseOrders.createdAt)),
      db.select({ id: homes.id, homeCode: homes.homeCode }).from(homes),
      db.select({ id: subCompanies.id, legalName: subCompanies.legalName }).from(subCompanies),
      db.select({ code: costCodes.code, name: costCodes.name }).from(costCodes),
    ]);

    const homeMap = new Map(homeRows.map((h) => [h.id, h.homeCode]));
    const subMap = new Map(subRows.map((s) => [s.id, s.legalName]));
    const codeMap = new Map(codeRows.map((c) => [c.code, c.name]));

    const visibleRows = poRows.filter(
      (p) => canSeeInternal || !INTERNAL_ONLY_COST_CODES.has(p.costCode)
    );

    return {
      purchaseOrders: visibleRows.map((p) =>
        serializePgPo(
          p,
          homeMap.get(p.homeId) ?? p.homeId,
          codeMap.get(p.costCode) ?? p.costCode,
          subMap.get(p.subCompanyId) ?? p.subCompanyId
        )
      ),
    };
  });

  app.get('/api/purchase-orders/:id', { schema: { tags: ['Purchase Orders'] } }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (request.actor.role === 'homeowner') {
      return reply.status(403).send({ error: 'Forbidden' });
    }
    const canSeeInternal = canAccess(request.actor.role, 'financials:view_internal');

    if (isUsingDemoStore()) {
      const po = demoStore.purchaseOrders.find((p) => p.id === id);
      if (!po) return reply.status(404).send({ error: 'PurchaseOrderNotFound' });
      if (
        request.actor.role === 'subcontractor' &&
        (!request.actor.subCompanyId || po.subCompanyId !== request.actor.subCompanyId)
      ) {
        return reply.status(403).send({ error: 'Forbidden' });
      }
      if (!canSeeInternal && INTERNAL_ONLY_COST_CODES.has(po.costCode)) {
        return reply.status(403).send({ error: 'Forbidden' });
      }
      return { purchaseOrder: serializeDemoPo(po) };
    }

    if (!isValidUuid(id)) {
      return reply.status(404).send({ error: 'PurchaseOrderNotFound' });
    }

    const db = getDb();
    const [po] = await db.select().from(purchaseOrders).where(eq(purchaseOrders.id, id)).limit(1);
    if (!po) return reply.status(404).send({ error: 'PurchaseOrderNotFound' });

    if (
      request.actor.role === 'subcontractor' &&
      (!request.actor.subCompanyId || po.subCompanyId !== request.actor.subCompanyId)
    ) {
      return reply.status(403).send({ error: 'Forbidden' });
    }
    if (!canSeeInternal && INTERNAL_ONLY_COST_CODES.has(po.costCode)) {
      return reply.status(403).send({ error: 'Forbidden' });
    }

    const [[home], [sub], [cc]] = await Promise.all([
      db.select({ homeCode: homes.homeCode }).from(homes).where(eq(homes.id, po.homeId)).limit(1),
      db
        .select({ legalName: subCompanies.legalName })
        .from(subCompanies)
        .where(eq(subCompanies.id, po.subCompanyId))
        .limit(1),
      db.select({ name: costCodes.name }).from(costCodes).where(eq(costCodes.code, po.costCode)).limit(1),
    ]);

    return {
      purchaseOrder: serializePgPo(
        po,
        home?.homeCode ?? po.homeId,
        cc?.name ?? po.costCode,
        sub?.legalName ?? po.subCompanyId
      ),
    };
  });

  app.get(
    '/api/purchase-orders/:id/pdf',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'Generate and stream the Purchase Order PDF',
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const isStaffAllowed =
        canAccess(request.actor.role, 'budgets:view') ||
        canAccess(request.actor.role, 'pos:issue') ||
        canAccess(request.actor.role, 'pos:sign_approver');
      const isSubRole = request.actor.role === 'subcontractor';

      if (!isStaffAllowed && !isSubRole) {
        return reply.status(403).send({ error: 'Forbidden' });
      }

      const canSeeInternal = canAccess(request.actor.role, 'financials:view_internal');

      if (isUsingDemoStore()) {
        const po = demoStore.purchaseOrders.find((p) => p.id === id);
        if (!po) {
          return reply.status(404).send({ error: 'PurchaseOrderNotFound' });
        }
        if (!isStaffAllowed && (!request.actor.subCompanyId || po.subCompanyId !== request.actor.subCompanyId)) {
          return reply.status(403).send({ error: 'Forbidden' });
        }
        if (!canSeeInternal && INTERNAL_ONLY_COST_CODES.has(po.costCode)) {
          return reply.status(403).send({ error: 'Forbidden' });
        }

        const home = demoStore.homes.find((h) => h.id === po.homeId);
        const sub = demoStore.subcontractors.find((s) => s.id === po.subCompanyId);
        const cc = COST_CODE_MAP.get(po.costCode);
        const parentPo = po.parentPoId
          ? demoStore.purchaseOrders.find((p) => p.id === po.parentPoId)
          : undefined;
        const quote = po.quoteId ? demoStore.quotes.find((q) => q.id === po.quoteId) : undefined;

        const pdfData: PoPdfData = {
          poNumber: po.poNumber,
          poKind: (po.poKind ?? 'contract') as PoKind,
          poType: po.poType,
          poTitle: po.poTitle ?? null,
          status: po.status,
          planRevision: po.planRevision,
          issuedAt: po.subSignedAt ?? home?.createdAt ?? new Date().toISOString(),
          scheduledCompletion: po.scheduledCompletion ?? null,
          masterAgreementRef: po.masterAgreementRef ?? null,
          parentPoNumber: parentPo?.poNumber ?? null,
          quoteReference: quote
            ? quote.vendorQuoteNumber?.trim() || `#${quote.id.slice(0, 8)}`
            : null,
          homeCode: home?.homeCode ?? po.homeCode,
          subdivisionName:
            home?.subdivisionName ??
            (home ? demoStore.helper.getSubdivisionName(home.subdivisionCode) : ''),
          lot: home?.lot ?? '',
          address: home?.address ?? '',
          planName: home?.planName ?? '',
          elevation: home?.elevation ?? null,
          modelName: home?.modelName ?? null,
          parcelNumber: home?.parcelNumber ?? null,
          vendorName: sub?.legalName ?? po.subName,
          vendorAddress: null,
          vendorPhone: sub?.mainPhone ?? null,
          vendorContactName: sub?.primaryContactName ?? null,
          vendorContactEmail: sub?.primaryContactEmail ?? null,
          costCode: po.costCode,
          costCodeName: cc?.name ?? po.costCodeName,
          scopeSummary: po.scopeSummary,
          totalCents: po.totalCents,
          selections: po.selections ?? [],
          lineItems: po.lineItems ?? [],
          subSignedAt: po.subSignedAt,
          approverSignedAt: po.approverSignedAt,
          approverName: null,
        };

        const pdfBytes = await generatePurchaseOrderPdf(pdfData);
        const safePoFile = po.poNumber.replace(/[^A-Za-z0-9._-]/g, '_');
        return reply
          .header('Content-Type', 'application/pdf')
          .header('Content-Disposition', `inline; filename="PO-${safePoFile}.pdf"`)
          .send(Buffer.from(pdfBytes));
      }

      // Postgres mode
      if (!isValidUuid(id)) {
        return reply.status(404).send({ error: 'PurchaseOrderNotFound' });
      }
      const db = getDb();
      const [po] = await db.select().from(purchaseOrders).where(eq(purchaseOrders.id, id)).limit(1);
      if (!po) {
        return reply.status(404).send({ error: 'PurchaseOrderNotFound' });
      }
      if (!isStaffAllowed && (!request.actor.subCompanyId || po.subCompanyId !== request.actor.subCompanyId)) {
        return reply.status(403).send({ error: 'Forbidden' });
      }
      if (!canSeeInternal && INTERNAL_ONLY_COST_CODES.has(po.costCode)) {
        return reply.status(403).send({ error: 'Forbidden' });
      }

      const [[home], [sub], contacts, [cc], parentPoRows, quoteRows] = await Promise.all([
        db.select().from(homes).where(eq(homes.id, po.homeId)).limit(1),
        db.select().from(subCompanies).where(eq(subCompanies.id, po.subCompanyId)).limit(1),
        db.select().from(subContacts).where(eq(subContacts.subCompanyId, po.subCompanyId)),
        db.select().from(costCodes).where(eq(costCodes.code, po.costCode)).limit(1),
        po.parentPoId
          ? db
              .select({ poNumber: purchaseOrders.poNumber })
              .from(purchaseOrders)
              .where(eq(purchaseOrders.id, po.parentPoId))
              .limit(1)
          : Promise.resolve([]),
        po.quoteId
          ? db
              .select({ id: quotes.id, vendorQuoteNumber: quotes.vendorQuoteNumber })
              .from(quotes)
              .where(eq(quotes.id, po.quoteId))
              .limit(1)
          : Promise.resolve([]),
      ]);

      let subdivisionName = home?.subdivisionCode ?? '';
      if (home?.subdivisionCode) {
        const [subdiv] = await db
          .select({ name: subdivisions.name })
          .from(subdivisions)
          .where(eq(subdivisions.code, home.subdivisionCode))
          .limit(1);
        if (subdiv?.name) subdivisionName = subdiv.name;
      }

      const primaryContact = contacts.find((c) => c.isSigner) ?? contacts[0];
      const parentPo = parentPoRows[0];
      const quote = quoteRows[0];

      const pdfData: PoPdfData = {
        poNumber: po.poNumber,
        poKind: (po.poKind ?? 'contract') as PoKind,
        poType: po.poType as 'subcontractor' | 'supplier',
        poTitle: po.poTitle ?? null,
        status: po.status,
        planRevision: po.planRevision,
        issuedAt: po.createdAt.toISOString(),
        scheduledCompletion: po.scheduledCompletion ?? null,
        masterAgreementRef: po.masterAgreementRef ?? null,
        parentPoNumber: parentPo?.poNumber ?? null,
        quoteReference: quote
          ? quote.vendorQuoteNumber?.trim() || `#${quote.id.slice(0, 8)}`
          : null,
        homeCode: home?.homeCode ?? po.homeId,
        subdivisionName,
        lot: home?.lot ?? '',
        address: home?.address ?? '',
        planName: home?.planName ?? '',
        elevation: home?.elevation ?? null,
        modelName: home?.modelName ?? null,
        parcelNumber: home?.parcelNumber ?? null,
        vendorName: sub?.legalName ?? po.subCompanyId,
        vendorAddress: sub?.address ?? null,
        vendorPhone: sub?.mainPhone ?? null,
        vendorContactName: primaryContact?.fullName ?? null,
        vendorContactEmail: primaryContact?.email ?? null,
        costCode: po.costCode,
        costCodeName: cc?.name ?? po.costCode,
        scopeSummary: po.scopeSummary,
        totalCents: po.totalCents,
        selections: (po.selectionsJson ?? []) as PoSelectionItem[],
        lineItems: (po.lineItemsJson ?? []) as PoLineItem[],
        subSignedAt: po.subSignedAt ? po.subSignedAt.toISOString() : null,
        approverSignedAt: po.approverSignedAt ? po.approverSignedAt.toISOString() : null,
        approverName: null,
      };

      const pdfBytes = await generatePurchaseOrderPdf(pdfData);
      const safePoFile = po.poNumber.replace(/[^A-Za-z0-9._-]/g, '_');
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `inline; filename="PO-${safePoFile}.pdf"`)
        .send(Buffer.from(pdfBytes));
    }
  );

  app.post(
    '/api/purchase-orders',
    {
      preHandler: [requirePermission('pos:issue')],
      schema: {
        tags: ['Purchase Orders'],
        summary: 'Issue a compliance-gated Subcontractor or Supplier PO and create DocuSeal envelope',
      },
    },
    async (request, reply) => {
      const parsed = createPurchaseOrderSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', details: parsed.error.flatten() });
      }
      const d = parsed.data;
      const resolvedScopeSummary =
        d.poKind === 'selection_release' && !d.scopeSummary.trim()
          ? (
              d.selections.map((s) => `${s.value} : ${s.category}`).join('; ') ||
              'Finish selection release'
            ).slice(0, 2000)
          : d.scopeSummary;
      const effectiveTotalCents = d.poKind === 'selection_release' ? 0 : d.totalCents;
      const normalizedLineItems: PoLineItem[] =
        d.poKind === 'selection_release'
          ? d.lineItems.map((li) => ({ ...li, unitCostCents: 0, priceCents: 0 }))
          : d.lineItems;

      if (d.poKind !== 'selection_release' && normalizedLineItems.length > 0) {
        const lineItemsSum = normalizedLineItems.reduce((sum, li) => sum + li.priceCents, 0);
        if (lineItemsSum !== effectiveTotalCents) {
          return reply.status(400).send({
            error: 'LineItemsTotalMismatch',
            message: `Line items sum (${lineItemsSum} cents) does not match PO totalCents (${effectiveTotalCents} cents).`,
          });
        }
      }

      // Reject non-estimateable "00" and internal-only cost codes on POs (SOW Section 7 & 9)
      if (d.costCode === '00' || INTERNAL_ONLY_COST_CODES.has(d.costCode)) {
        return reply.status(400).send({
          error: 'InvalidCostCode',
          message: `Cost code "${d.costCode}" cannot be used for a subcontractor or supplier Purchase Order.`,
        });
      }

      if (isUsingDemoStore()) {
        const home = demoStore.homes.find((h) => h.id === d.homeId);
        const sub = demoStore.subcontractors.find((s) => s.id === d.subId);
        const cc = COST_CODE_MAP.get(d.costCode);
        if (!home || !sub || !cc) {
          return reply.status(404).send({ error: 'ReferencedEntityNotFound' });
        }

        if (d.quoteId) {
          const quote = demoStore.quotes.find((q) => q.id === d.quoteId);
          if (!quote) {
            return reply.status(404).send({ error: 'QuoteNotFound' });
          }
          if (quote.homeId !== home.id) {
            return reply.status(422).send({
              error: 'QuoteHomeMismatch',
              message: `Quote ${quote.id} belongs to home ${quote.homeCode}, not ${home.homeCode}.`,
            });
          }
          if (quote.subCompanyId !== sub.id) {
            return reply.status(422).send({
              error: 'QuoteVendorMismatch',
              message: `Quote ${quote.id} belongs to ${quote.subName}, not ${sub.legalName}.`,
            });
          }
          const matchesSplit = (quote.costCodeSplits ?? []).some((s) => s.costCode === d.costCode);
          if (quote.costCode !== d.costCode && !matchesSplit) {
            return reply.status(422).send({
              error: 'QuoteCostCodeMismatch',
              message: `Quote ${quote.id} is for cost code ${quote.costCode}, not ${d.costCode}.`,
            });
          }
        }

        if (d.parentPoId) {
          const parentPo = demoStore.purchaseOrders.find((p) => p.id === d.parentPoId);
          if (!parentPo) {
            return reply.status(404).send({ error: 'ParentPoNotFound' });
          }
          if (parentPo.homeId !== home.id) {
            return reply.status(422).send({
              error: 'ParentPoHomeMismatch',
              message: `Parent PO ${parentPo.poNumber} does not belong to ${home.homeCode}.`,
            });
          }
        }

        // Prevent compliance gate bypass via client-controlled poType
        if (
          d.poType === 'supplier' &&
          (sub.companyType === 'subcontractor' || !cc.pricingSources.includes('supplier'))
        ) {
          return reply.status(422).send({
            error: 'InvalidPoType',
            message: `Cannot issue a supplier PO for subcontractor "${sub.legalName}" on cost code ${cc.code}.`,
          });
        }
        if (d.poType === 'subcontractor' && sub.companyType === 'supplier') {
          return reply.status(422).send({
            error: 'InvalidPoType',
            message: `Cannot issue a subcontractor PO to supplier-only vendor "${sub.legalName}".`,
          });
        }

        // Section 8.2 & Rule 4: Block PO if any required compliance document is missing/expired (applies to ALL PO kinds)
        const compliance = checkSubComplianceForPO(
          { status: sub.status, hasVehiclesOnSite: sub.hasVehiclesOnSite },
          sub.complianceDocs,
          {
            poType: d.poType,
            requiresUtahLicense: cc.requiresUtahLicense,
            minGlLimitCents: demoStore.settings.defaultGlMinLimitCents,
            minAutoLimitCents: demoStore.settings.defaultAutoMinLimitCents,
            requireMasterAgreement: demoStore.settings.requireMasterAgreement,
            currentMasterAgreementVersion: demoStore.settings.currentMasterAgreementVersion,
          }
        );

        if (!compliance.eligible) {
          await writeAuditLog({
            actorUserId: request.actor.userId,
            actorEmail: request.actor.email,
            action: 'PO_BLOCKED_COMPLIANCE',
            entityType: 'subcontractor',
            entityId: sub.id,
            homeId: home.id,
            ipAddress: request.ip,
            afterValues: { costCode: d.costCode, poKind: d.poKind, blockingReasons: compliance.blockingReasons },
          });
          return reply.status(422).send({
            error: 'ComplianceBlocked',
            subCompanyId: sub.id,
            message: `${sub.legalName} cannot receive a PO due to compliance issues.`,
            blockingReasons: compliance.blockingReasons,
          });
        }

        const existingSameCode = demoStore.purchaseOrders.filter(
          (p) => p.homeId === home.id && p.costCode === d.costCode
        );
        const existingSameType =
          d.poKind === 'selection_release'
            ? []
            : existingSameCode.filter((p) => {
                if ((p.poKind ?? 'contract') === 'selection_release') return false;
                if (p.poType !== d.poType) return false;
                if (d.poKind === 'change_order') {
                  if (d.parentPoId && p.id === d.parentPoId) return false;
                  if (p.subCompanyId === sub.id) return false;
                }
                return true;
              });
        if (existingSameType.length > 0 && !d.splitScopeOverrideReason?.trim()) {
          return reply.status(422).send({
            error: 'SplitScopeOverrideRequired',
            message: `A ${d.poType} PO already exists for ${home.homeCode} cost code ${d.costCode}. Provide a split-scope override reason to issue an additional PO.`,
          });
        }

        const poNumber = formatPoNumber(
          home.subdivisionCode,
          home.lot,
          d.costCode,
          existingSameCode.length + 1
        );

        const docuseal = await createPoDocuSealSubmission({
          poNumber,
          documentTitle: `${poNumber} - ${cc.name}`,
          subSignerName: sub.primaryContactName,
          subSignerEmail: sub.primaryContactEmail,
          approverName: request.actor.fullName,
          approverEmail: request.actor.email,
          masterAgreementRef:
            d.poType === 'subcontractor'
              ? `MSA v${demoStore.settings.currentMasterAgreementVersion}`
              : 'Supplier Terms',
          totalCents: effectiveTotalCents,
          poKind: d.poKind,
        });

        const newPo: DemoPurchaseOrder = {
          id: `po-${poNumber.toLowerCase()}`,
          poNumber,
          homeId: home.id,
          homeCode: home.homeCode,
          costCode: d.costCode,
          costCodeName: cc.name,
          subCompanyId: sub.id,
          subName: sub.legalName,
          quoteId: d.quoteId ?? null,
          parentPoId: d.parentPoId ?? null,
          poKind: d.poKind,
          poTitle: d.poTitle?.trim() || null,
          scheduledCompletion: d.scheduledCompletion ?? null,
          selections: d.selections,
          lineItems: normalizedLineItems,
          poType: d.poType,
          scopeSummary: resolvedScopeSummary,
          planRevision: d.planRevision,
          totalCents: effectiveTotalCents,
          masterAgreementRef:
            d.poType === 'subcontractor'
              ? `MSA v${demoStore.settings.currentMasterAgreementVersion}`
              : null,
          status: 'pending_sub_signature' as const,
          docusealSubmissionId: docuseal.submissionId,
          subSignedAt: null,
          approverSignedAt: null,
        };

        demoStore.purchaseOrders.unshift(newPo);
        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'PO_ISSUED',
          entityType: 'purchase_order',
          entityId: poNumber,
          homeId: home.id,
          ipAddress: request.ip,
          afterValues: {
            poNumber,
            poKind: d.poKind,
            poType: d.poType,
            totalCents: effectiveTotalCents,
            quoteId: d.quoteId ?? null,
            parentPoId: d.parentPoId ?? null,
            splitScopeOverrideReason: d.splitScopeOverrideReason ?? null,
          },
        });

        return reply.status(201).send({ purchaseOrder: serializeDemoPo(newPo), docuseal });
      }

      // Postgres mode
      if (!isValidUuid(d.homeId) || !isValidUuid(d.subId)) {
        return reply.status(404).send({ error: 'ReferencedEntityNotFound' });
      }
      if (d.quoteId && !isValidUuid(d.quoteId)) {
        return reply.status(404).send({ error: 'QuoteNotFound' });
      }
      if (d.parentPoId && !isValidUuid(d.parentPoId)) {
        return reply.status(404).send({ error: 'ParentPoNotFound' });
      }

      const db = getDb();
      const [[home], [sub], [cc], docs, contacts, [settingsRow], existingPos, quoteRows, parentPoRows] =
        await Promise.all([
          db.select().from(homes).where(eq(homes.id, d.homeId)).limit(1),
          db.select().from(subCompanies).where(eq(subCompanies.id, d.subId)).limit(1),
          db.select().from(costCodes).where(eq(costCodes.code, d.costCode)).limit(1),
          db
            .select()
            .from(complianceDocuments)
            .where(eq(complianceDocuments.subCompanyId, d.subId))
            .orderBy(desc(complianceDocuments.receivedAt)),
          db.select().from(subContacts).where(eq(subContacts.subCompanyId, d.subId)),
          db.select().from(systemSettings).where(eq(systemSettings.id, 'default')).limit(1),
          db
            .select({
              id: purchaseOrders.id,
              poType: purchaseOrders.poType,
              poKind: purchaseOrders.poKind,
              status: purchaseOrders.status,
              subCompanyId: purchaseOrders.subCompanyId,
            })
            .from(purchaseOrders)
            .where(
              and(eq(purchaseOrders.homeId, d.homeId), eq(purchaseOrders.costCode, d.costCode))
            ),
          d.quoteId
            ? db
                .select({
                  id: quotes.id,
                  homeId: quotes.homeId,
                  subCompanyId: quotes.subCompanyId,
                  costCode: quotes.costCode,
                  costCodeSplitsJson: quotes.costCodeSplitsJson,
                })
                .from(quotes)
                .where(eq(quotes.id, d.quoteId))
                .limit(1)
            : Promise.resolve([]),
          d.parentPoId
            ? db
                .select({
                  id: purchaseOrders.id,
                  homeId: purchaseOrders.homeId,
                  poNumber: purchaseOrders.poNumber,
                })
                .from(purchaseOrders)
                .where(eq(purchaseOrders.id, d.parentPoId))
                .limit(1)
            : Promise.resolve([]),
        ]);

      if (!home || !sub || !cc) {
        return reply.status(404).send({ error: 'ReferencedEntityNotFound' });
      }

      if (d.quoteId) {
        const quote = quoteRows[0];
        if (!quote) {
          return reply.status(404).send({ error: 'QuoteNotFound' });
        }
        if (quote.homeId !== home.id) {
          return reply.status(422).send({
            error: 'QuoteHomeMismatch',
            message: `Quote ${quote.id} does not belong to ${home.homeCode}.`,
          });
        }
        if (quote.subCompanyId !== sub.id) {
          return reply.status(422).send({
            error: 'QuoteVendorMismatch',
            message: `Quote ${quote.id} does not belong to ${sub.legalName}.`,
          });
        }
        const matchesSplit = (quote.costCodeSplitsJson ?? []).some((s) => s.costCode === d.costCode);
        if (quote.costCode !== d.costCode && !matchesSplit) {
          return reply.status(422).send({
            error: 'QuoteCostCodeMismatch',
            message: `Quote ${quote.id} is for cost code ${quote.costCode}, not ${d.costCode}.`,
          });
        }
      }

      if (d.parentPoId) {
        const parentPo = parentPoRows[0];
        if (!parentPo) {
          return reply.status(404).send({ error: 'ParentPoNotFound' });
        }
        if (parentPo.homeId !== home.id) {
          return reply.status(422).send({
            error: 'ParentPoHomeMismatch',
            message: `Parent PO ${parentPo.poNumber} does not belong to ${home.homeCode}.`,
          });
        }
      }

      // Prevent compliance gate bypass via client-controlled poType
      if (
        d.poType === 'supplier' &&
        (sub.companyType === 'subcontractor' || !cc.pricingSourcesJson.includes('supplier'))
      ) {
        return reply.status(422).send({
          error: 'InvalidPoType',
          message: `Cannot issue a supplier PO for subcontractor "${sub.legalName}" on cost code ${cc.code}.`,
        });
      }
      if (d.poType === 'subcontractor' && sub.companyType === 'supplier') {
        return reply.status(422).send({
          error: 'InvalidPoType',
          message: `Cannot issue a subcontractor PO to supplier-only vendor "${sub.legalName}".`,
        });
      }

      const minGlLimitCents =
        settingsRow?.defaultGlMinLimitCents ?? DEFAULT_SYSTEM_SETTINGS.defaultGlMinLimitCents;
      const minAutoLimitCents =
        settingsRow?.defaultAutoMinLimitCents ?? DEFAULT_SYSTEM_SETTINGS.defaultAutoMinLimitCents;
      const requireMasterAgreement =
        settingsRow?.requireMasterAgreement ?? DEFAULT_SYSTEM_SETTINGS.requireMasterAgreement;
      const currentMasterAgreementVersion =
        settingsRow?.currentMasterAgreementVersion ??
        DEFAULT_SYSTEM_SETTINGS.currentMasterAgreementVersion;

      const mappedDocs: ComplianceDocRecord[] = docs.map((doc) => ({
        id: doc.id,
        fileName: doc.fileName,
        docType: doc.docType as ComplianceDocType,
        reviewStatus: doc.reviewStatus as 'pending' | 'approved' | 'rejected',
        expiresAt: doc.expiresAt ?? null,
        limitAmountCents: doc.limitAmountCents ?? null,
        additionalInsured: doc.additionalInsured ?? false,
        licenseClassification: doc.licenseClassification ?? null,
        agreementVersion: doc.agreementVersion ?? null,
      }));

      // Section 8.2 & Rule 4: Block PO if any required compliance document is missing/expired (applies to ALL PO kinds)
      const compliance = checkSubComplianceForPO(
        {
          status: sub.status as 'active' | 'on_hold' | 'inactive',
          hasVehiclesOnSite: sub.hasVehiclesOnSite,
        },
        mappedDocs,
        {
          poType: d.poType,
          requiresUtahLicense: cc.requiresUtahLicense,
          minGlLimitCents,
          minAutoLimitCents,
          requireMasterAgreement,
          currentMasterAgreementVersion,
        }
      );

      if (!compliance.eligible) {
        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'PO_BLOCKED_COMPLIANCE',
          entityType: 'subcontractor',
          entityId: sub.id,
          homeId: home.id,
          ipAddress: request.ip,
          afterValues: { costCode: d.costCode, poKind: d.poKind, blockingReasons: compliance.blockingReasons },
        });
        return reply.status(422).send({
          error: 'ComplianceBlocked',
          subCompanyId: sub.id,
          message: `${sub.legalName} cannot receive a PO due to compliance issues.`,
          blockingReasons: compliance.blockingReasons,
        });
      }

      const existingSameType =
        d.poKind === 'selection_release'
          ? []
          : existingPos.filter((p) => {
              if ((p.poKind ?? 'contract') === 'selection_release') return false;
              if (p.poType !== d.poType || p.status === 'voided') return false;
              if (d.poKind === 'change_order') {
                if (d.parentPoId && p.id === d.parentPoId) return false;
                if (p.subCompanyId === sub.id) return false;
              }
              return true;
            });
      if (existingSameType.length > 0 && !d.splitScopeOverrideReason?.trim()) {
        return reply.status(422).send({
          error: 'SplitScopeOverrideRequired',
          message: `A ${d.poType} PO already exists for ${home.homeCode} cost code ${d.costCode}. Provide a split-scope override reason to issue an additional PO.`,
        });
      }

      const primaryContact = contacts.find((c) => c.isSigner) ?? contacts[0];
      const masterAgreementRef =
        d.poType === 'subcontractor' ? `MSA v${currentMasterAgreementVersion}` : null;

      let inserted: typeof purchaseOrders.$inferSelect | undefined;
      let poNumber = '';
      let docuseal: Awaited<ReturnType<typeof createPoDocuSealSubmission>> | undefined;

      for (let attempt = 0; attempt < 5; attempt++) {
        const currentPos = await db
          .select({ id: purchaseOrders.id })
          .from(purchaseOrders)
          .where(
            and(eq(purchaseOrders.homeId, d.homeId), eq(purchaseOrders.costCode, d.costCode))
          );
        poNumber = formatPoNumber(
          home.subdivisionCode,
          home.lot,
          d.costCode,
          currentPos.length + 1 + attempt
        );

        docuseal = await createPoDocuSealSubmission({
          poNumber,
          documentTitle: `${poNumber} - ${cc.name}`,
          subSignerName: primaryContact?.fullName ?? sub.legalName,
          subSignerEmail: primaryContact?.email ?? 'office@interstatehomes.com',
          approverName: request.actor.fullName,
          approverEmail: request.actor.email,
          masterAgreementRef: masterAgreementRef ?? 'Supplier Terms',
          totalCents: effectiveTotalCents,
          poKind: d.poKind,
        });

        try {
          const [row] = await db
            .insert(purchaseOrders)
            .values({
              poNumber,
              homeId: home.id,
              costCode: cc.code,
              subCompanyId: sub.id,
              quoteId: d.quoteId ?? null,
              parentPoId: d.parentPoId ?? null,
              poKind: d.poKind,
              poTitle: d.poTitle?.trim() || null,
              scheduledCompletion: d.scheduledCompletion ?? null,
              selectionsJson: d.selections,
              lineItemsJson: normalizedLineItems,
              poType: d.poType,
              scopeSummary: resolvedScopeSummary,
              planRevision: d.planRevision,
              totalCents: effectiveTotalCents,
              masterAgreementRef,
              splitScopeOverrideBy:
                d.splitScopeOverrideReason && isValidUuid(request.actor.userId)
                  ? request.actor.userId
                  : null,
              splitScopeOverrideReason: d.splitScopeOverrideReason ?? null,
              status: 'pending_sub_signature',
              docusealSubmissionId: docuseal.submissionId,
            })
            .returning();
          inserted = row;
          break;
        } catch (err) {
          const pgCode = (err as { code?: string })?.code;
          if (pgCode === '23505' && attempt < 4) continue;
          throw err;
        }
      }

      if (!inserted || !docuseal) {
        return reply.status(409).send({ error: 'PoNumberConflict', message: 'Could not allocate unique PO number.' });
      }

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'PO_ISSUED',
        entityType: 'purchase_order',
        entityId: poNumber,
        homeId: home.id,
        ipAddress: request.ip,
        afterValues: {
          poNumber,
          poKind: d.poKind,
          poType: d.poType,
          totalCents: effectiveTotalCents,
          quoteId: d.quoteId ?? null,
          parentPoId: d.parentPoId ?? null,
          splitScopeOverrideReason: d.splitScopeOverrideReason ?? null,
        },
      });

      return reply.status(201).send({
        purchaseOrder: serializePgPo(inserted, home.homeCode, cc.name, sub.legalName),
        docuseal,
      });
    }
  );

  app.post(
    '/api/purchase-orders/:id/sign',
    {
      preHandler: [requireRecentReauth(15)],
      schema: { tags: ['Purchase Orders'], summary: 'Record subcontractor or approver e-signature' },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      if (isUsingDemoStore()) {
        const po = demoStore.purchaseOrders.find((p) => p.id === id);
        if (!po) return reply.status(404).send({ error: 'PurchaseOrderNotFound' });

        const prevStatus = po.status;
        if (po.status === 'pending_sub_signature') {
          if (
            !canAccess(request.actor.role, 'pos:sign_sub') ||
            !request.actor.subCompanyId ||
            po.subCompanyId !== request.actor.subCompanyId
          ) {
            return reply.status(403).send({
              error: 'Forbidden',
              message: 'Only the assigned subcontractor can apply the subcontractor e-signature.',
            });
          }
          po.status = 'pending_approver_signature';
          po.subSignedAt = new Date().toISOString();
        } else if (po.status === 'pending_approver_signature') {
          if (!canAccess(request.actor.role, 'pos:sign_approver')) {
            return reply.status(403).send({
              error: 'Forbidden',
              message: 'Approver permission is required for final PO counter-signature.',
            });
          }
          if (
            request.actor.approvalLimitCents !== null &&
            request.actor.approvalLimitCents !== undefined &&
            po.totalCents > request.actor.approvalLimitCents
          ) {
            return reply.status(403).send({
              error: 'ApprovalLimitExceeded',
              message: `PO total exceeds your approval limit of $${(request.actor.approvalLimitCents / 100).toLocaleString()}.`,
            });
          }
          po.status = 'fully_signed';
          po.approverSignedAt = new Date().toISOString();
        } else {
          return reply.status(409).send({
            error: 'InvalidPoState',
            message: `Purchase order ${po.poNumber} is already "${po.status}" and cannot be signed again.`,
          });
        }

        await writeAuditLog({
          actorUserId: request.actor.userId,
          actorEmail: request.actor.email,
          action: 'PO_SIGNED',
          entityType: 'purchase_order',
          entityId: po.poNumber,
          homeId: po.homeId,
          ipAddress: request.ip,
          beforeValues: { status: prevStatus },
          afterValues: { status: po.status },
        });

        return { purchaseOrder: serializeDemoPo(po) };
      }

      if (!isValidUuid(id)) {
        return reply.status(404).send({ error: 'PurchaseOrderNotFound' });
      }
      const db = getDb();
      const [po] = await db
        .select()
        .from(purchaseOrders)
        .where(eq(purchaseOrders.id, id))
        .limit(1);
      if (!po) return reply.status(404).send({ error: 'PurchaseOrderNotFound' });

      const prevStatus = po.status;
      const now = new Date();
      let nextStatus = po.status;
      let nextSubSignedAt = po.subSignedAt;
      let nextApproverSignedAt = po.approverSignedAt;

      if (po.status === 'pending_sub_signature') {
        if (
          !canAccess(request.actor.role, 'pos:sign_sub') ||
          !request.actor.subCompanyId ||
          po.subCompanyId !== request.actor.subCompanyId
        ) {
          return reply.status(403).send({
            error: 'Forbidden',
            message: 'Only the assigned subcontractor can apply the subcontractor e-signature.',
          });
        }
        nextStatus = 'pending_approver_signature';
        nextSubSignedAt = now;
      } else if (po.status === 'pending_approver_signature') {
        if (!canAccess(request.actor.role, 'pos:sign_approver')) {
          return reply.status(403).send({
            error: 'Forbidden',
            message: 'Approver permission is required for final PO counter-signature.',
          });
        }
        if (
          request.actor.approvalLimitCents !== null &&
          request.actor.approvalLimitCents !== undefined &&
          po.totalCents > request.actor.approvalLimitCents
        ) {
          return reply.status(403).send({
            error: 'ApprovalLimitExceeded',
            message: `PO total exceeds your approval limit of $${(request.actor.approvalLimitCents / 100).toLocaleString()}.`,
          });
        }
        nextStatus = 'fully_signed';
        nextApproverSignedAt = now;
      } else {
        return reply.status(409).send({
          error: 'InvalidPoState',
          message: `Purchase order ${po.poNumber} is already "${po.status}" and cannot be signed again.`,
        });
      }

      const [updated] = await db
        .update(purchaseOrders)
        .set({
          status: nextStatus,
          subSignedAt: nextSubSignedAt,
          approverSignedAt: nextApproverSignedAt,
        })
        .where(eq(purchaseOrders.id, po.id))
        .returning();

      const [[home], [sub], [cc]] = await Promise.all([
        db.select({ homeCode: homes.homeCode }).from(homes).where(eq(homes.id, po.homeId)).limit(1),
        db
          .select({ legalName: subCompanies.legalName })
          .from(subCompanies)
          .where(eq(subCompanies.id, po.subCompanyId))
          .limit(1),
        db
          .select({ name: costCodes.name })
          .from(costCodes)
          .where(eq(costCodes.code, po.costCode))
          .limit(1),
      ]);

      await writeAuditLog({
        actorUserId: request.actor.userId,
        actorEmail: request.actor.email,
        action: 'PO_SIGNED',
        entityType: 'purchase_order',
        entityId: po.poNumber,
        homeId: po.homeId,
        ipAddress: request.ip,
        beforeValues: { status: prevStatus },
        afterValues: { status: nextStatus },
      });

      return {
        purchaseOrder: serializePgPo(
          updated!,
          home?.homeCode ?? updated!.homeId,
          cc?.name ?? updated!.costCode,
          sub?.legalName ?? updated!.subCompanyId
        ),
      };
    }
  );
}
