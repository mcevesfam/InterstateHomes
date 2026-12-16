import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  calculateFinalBudget,
  calculateNormalizedQuoteTotalCents,
  type HomeTakeoffMetrics,
} from '@interstate/shared';
import { buildApp } from '../app.js';
import { demoStore } from '../data/demo-store.js';
import { resetDemoAuthState } from '../security/auth-plugin.js';
import { generatePurchaseOrderPdf } from '../services/pdf-generator.js';
import { mockBufferStore } from '../services/storage.js';

const SAMPLE_PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
  'utf8'
);

const FULL_TAKEOFF_METRICS: HomeTakeoffMetrics = {
  plumbingFixtures: 15,
  carpetSqFt: 860,
  lvpSqFt: 1140,
  floorTileSqFt: 350,
  kitchenCtopSqFt: 72,
  kitchenSplashSqFt: 44,
  bathCtopSqFt: 40,
  bathSplashSqFt: 20,
  concreteFlatworkSqFt: 1920,
  wallTileLf: 48,
  exteriorStoneSqFt: 430,
  exteriorLf: 230,
  cabinetCount: 30,
};

function snapshotEstimates() {
  return Array.from(demoStore.estimates.entries()).map(([k, v]) => [k, structuredClone(v)] as const);
}

describe('Option 1 LK 25 Alignment API & Security', () => {
  const origDemoMode = process.env.DEMO_MODE;
  const origDbUrl = process.env.DATABASE_URL;

  const initialHomes = structuredClone(demoStore.homes);
  const initialRevisions = structuredClone(demoStore.homePlanRevisions);
  const initialEstimates = snapshotEstimates();
  const initialQuotes = structuredClone(demoStore.quotes);
  const initialQuoteAttachments = structuredClone(demoStore.quoteAttachments);
  const initialPos = structuredClone(demoStore.purchaseOrders);
  const initialFixed = structuredClone(demoStore.fixedBudgetEntries);
  const initialJobCost = structuredClone(demoStore.jobCostBudgets);
  const initialSubs = structuredClone(demoStore.subcontractors);
  const initialUsers = structuredClone(demoStore.users);
  const initialClarifications = structuredClone(demoStore.clarifications);
  const initialAuditLogs = structuredClone(demoStore.auditLogs);

  beforeEach(() => {
    process.env.DEMO_MODE = 'true';
    delete process.env.DATABASE_URL;
    resetDemoAuthState();
    mockBufferStore.clear();

    demoStore.homes.splice(0, demoStore.homes.length, ...structuredClone(initialHomes));
    demoStore.homePlanRevisions.splice(
      0,
      demoStore.homePlanRevisions.length,
      ...structuredClone(initialRevisions)
    );
    demoStore.estimates.clear();
    for (const [k, v] of initialEstimates) {
      demoStore.estimates.set(k, structuredClone(v));
    }
    demoStore.quotes.splice(0, demoStore.quotes.length, ...structuredClone(initialQuotes));
    demoStore.quoteAttachments.splice(
      0,
      demoStore.quoteAttachments.length,
      ...structuredClone(initialQuoteAttachments)
    );
    demoStore.purchaseOrders.splice(0, demoStore.purchaseOrders.length, ...structuredClone(initialPos));
    demoStore.fixedBudgetEntries.splice(
      0,
      demoStore.fixedBudgetEntries.length,
      ...structuredClone(initialFixed)
    );
    demoStore.jobCostBudgets.splice(
      0,
      demoStore.jobCostBudgets.length,
      ...structuredClone(initialJobCost)
    );
    demoStore.subcontractors.splice(
      0,
      demoStore.subcontractors.length,
      ...structuredClone(initialSubs)
    );
    demoStore.users.splice(0, demoStore.users.length, ...structuredClone(initialUsers));
    demoStore.clarifications.splice(
      0,
      demoStore.clarifications.length,
      ...structuredClone(initialClarifications)
    );
    demoStore.auditLogs.splice(0, demoStore.auditLogs.length, ...structuredClone(initialAuditLogs));
  });

  afterEach(() => {
    process.env.DEMO_MODE = origDemoMode;
    if (origDbUrl !== undefined) {
      process.env.DATABASE_URL = origDbUrl;
    } else {
      delete process.env.DATABASE_URL;
    }
    resetDemoAuthState();
    mockBufferStore.clear();
  });

  it('creates and patches home LK 25 fields and 13 takeoffMetrics while redacting lotPriceCents for PM and subcontractor', async () => {
    const app = await buildApp();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/homes',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        subdivisionCode: 'LK',
        lot: '25',
        address: '1250 S Lava Knolls Cir, Hurricane, UT 84737',
        planName: 'Coral 2120',
        elevation: 'Modern Prairie',
        garageHanding: 'Right',
        finishedSqFt: 2120,
        garageSqFt: 680,
        bedrooms: 3,
        baths: 2.5,
        stories: 1,
        roofPitch: '6:12',
        exteriorFinishMix: 'Stucco + Stone',
        modelName: 'Coral 2120-LK25',
        parcelNumber: 'HU-LK-0025',
        zoning: 'R-1-10',
        lotAreaSqFt: 11200,
        lotPriceCents: 16_250_000,
        porchSqFt: 155,
        rearPorchSqFt: 265,
        takeoffMetrics: FULL_TAKEOFF_METRICS,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json().home;
    expect(created.homeCode).toBe('LK 25');
    expect(created.modelName).toBe('Coral 2120-LK25');
    expect(created.parcelNumber).toBe('HU-LK-0025');
    expect(created.zoning).toBe('R-1-10');
    expect(created.lotAreaSqFt).toBe(11200);
    expect(created.lotPriceCents).toBe(16_250_000);
    expect(created.porchSqFt).toBe(155);
    expect(created.rearPorchSqFt).toBe(265);
    expect(created.takeoffMetrics).toEqual(FULL_TAKEOFF_METRICS);
    expect(Object.keys(created.takeoffMetrics)).toHaveLength(13);

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/homes/${created.id}`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        modelName: 'Coral 2120-LK25 Rev B',
        lotPriceCents: 17_000_000,
        takeoffMetrics: { ...FULL_TAKEOFF_METRICS, cabinetCount: 34, plumbingFixtures: 16 },
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().home.modelName).toBe('Coral 2120-LK25 Rev B');
    expect(patchRes.json().home.lotPriceCents).toBe(17_000_000);
    expect(patchRes.json().home.takeoffMetrics.cabinetCount).toBe(34);
    expect(patchRes.json().home.takeoffMetrics.plumbingFixtures).toBe(16);

    // Project manager sees takeoffMetrics & specs, but lotPriceCents and soldAmountCents are stripped to null
    const pmGet = await app.inject({
      method: 'GET',
      url: `/api/homes/${created.id}`,
      headers: { 'x-demo-role': 'project_manager' },
    });
    expect(pmGet.statusCode).toBe(200);
    expect(pmGet.json().home.lotPriceCents).toBeNull();
    expect(pmGet.json().home.soldAmountCents).toBeNull();
    expect(pmGet.json().home.takeoffMetrics.cabinetCount).toBe(34);

    const pmList = await app.inject({
      method: 'GET',
      url: '/api/homes',
      headers: { 'x-demo-role': 'project_manager' },
    });
    expect(pmList.statusCode).toBe(200);
    for (const h of pmList.json().homes as Array<{ lotPriceCents: number | null; soldAmountCents: number | null }>) {
      expect(h.lotPriceCents).toBeNull();
      expect(h.soldAmountCents).toBeNull();
    }

    // Assigned subcontractor (sub-red-cliffs on home-ch-14) sees home-ch-14 with lotPriceCents === null
    const subGet = await app.inject({
      method: 'GET',
      url: '/api/homes/home-ch-14',
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
    });
    expect(subGet.statusCode).toBe(200);
    expect(subGet.json().home.lotPriceCents).toBeNull();
    expect(subGet.json().home.soldAmountCents).toBeNull();

    const subList = await app.inject({
      method: 'GET',
      url: '/api/homes',
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
    });
    expect(subList.statusCode).toBe(200);
    for (const h of subList.json().homes as Array<{ lotPriceCents: number | null }>) {
      expect(h.lotPriceCents).toBeNull();
    }

    await app.close();
  });

  it('supports plan/redline revision upload/download round-trip and blocks unrelated subcontractor (403)', async () => {
    const app = await buildApp();

    // 1. Request upload URL
    const uploadUrlRes = await app.inject({
      method: 'POST',
      url: '/api/homes/home-ch-14/revisions/upload-url',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        fileName: 'CH14-Rev3-Redlines.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
      },
    });
    expect(uploadUrlRes.statusCode).toBe(200);
    const { uploadUrl, storageKey } = uploadUrlRes.json() as {
      uploadUrl: string;
      storageKey: string;
      expiresIn: number;
    };
    expect(storageKey.startsWith('homes/home-ch-14/plans/')).toBe(true);
    expect(uploadUrl.startsWith('/api/storage/mock-upload')).toBe(true);

    // 2. Binary PUT to mock-upload
    const putRes = await app.inject({
      method: 'PUT',
      url: uploadUrl,
      headers: {
        'x-demo-role': 'estimator_approver',
        'content-type': 'application/pdf',
      },
      payload: SAMPLE_PDF_BYTES,
    });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.json().ok).toBe(true);
    expect(putRes.json().fileSizeBytes).toBe(SAMPLE_PDF_BYTES.length);

    // 3. Path traversal / mismatched prefix key must be rejected
    const badKeyRes = await app.inject({
      method: 'POST',
      url: '/api/homes/home-ch-14/revisions',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        revisionLabel: 'Rev 3 Bad',
        fileType: 'redlines',
        fileName: 'CH14-Rev3-Redlines.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
        storageKey: 'homes/home-lk-22/plans/other-home.pdf',
        isRedline: true,
      },
    });
    expect(badKeyRes.statusCode).toBe(400);

    // 4. Register revision
    const createRevRes = await app.inject({
      method: 'POST',
      url: '/api/homes/home-ch-14/revisions',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        revisionLabel: 'Rev 3 Redline',
        fileType: 'redlines',
        fileName: 'CH14-Rev3-Redlines.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
        storageKey,
        isRedline: true,
        notes: 'Added garage man-door and shifted island electrical',
      },
    });
    expect(createRevRes.statusCode).toBe(201);
    const revId = createRevRes.json().revision.id as string;
    expect(createRevRes.json().revision.isRedline).toBe(true);
    expect(createRevRes.json().revision.fileType).toBe('redlines');

    // 5. Assigned subcontractor (sub-zion-electric on home-ch-14) can list & download
    const listSubRes = await app.inject({
      method: 'GET',
      url: '/api/homes/home-ch-14/revisions',
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-zion-electric' },
    });
    expect(listSubRes.statusCode).toBe(200);
    expect(listSubRes.json().revisions.some((r: { id: string }) => r.id === revId)).toBe(true);

    const dlMetaRes = await app.inject({
      method: 'GET',
      url: `/api/homes/home-ch-14/revisions/${revId}/download`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-zion-electric' },
    });
    expect(dlMetaRes.statusCode).toBe(200);
    const { downloadUrl } = dlMetaRes.json() as { downloadUrl: string };
    expect(downloadUrl.startsWith('/api/storage/mock-download')).toBe(true);

    const dlBytesRes = await app.inject({
      method: 'GET',
      url: downloadUrl,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-zion-electric' },
    });
    expect(dlBytesRes.statusCode).toBe(200);
    expect(dlBytesRes.headers['content-type']).toContain('application/pdf');
    expect(Buffer.compare(dlBytesRes.rawPayload, SAMPLE_PDF_BYTES)).toBe(0);

    // 6. Unrelated subcontractor (sub-red-cliffs has no quote/PO on home-lk-22) gets 403
    const unrelatedList = await app.inject({
      method: 'GET',
      url: '/api/homes/home-lk-22/revisions',
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
    });
    expect(unrelatedList.statusCode).toBe(403);

    const unrelatedDl = await app.inject({
      method: 'GET',
      url: '/api/homes/home-lk-22/revisions/hpr-lk22-rev1/download',
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
    });
    expect(unrelatedDl.statusCode).toBe(403);

    await app.close();
  });

  it('supports rich quote creation, option leveling, revision, cross-sub attachment isolation, and accept->estimate/draftPo sync', async () => {
    const app = await buildApp();

    // 1. Create rich quote with base + upgrade (+1500) + deduct (-500, unselected) + tax + delivery + allowance + exclusions
    const createQuoteRes = await app.inject({
      method: 'POST',
      url: '/api/quotes',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: 'home-ch-14',
        subCompanyId: 'sub-red-cliffs',
        costCode: '31',
        responseDeadline: '2026-12-20',
        quoteKind: 'base_bid',
        vendorQuoteNumber: 'RCD-LK25-900',
        vendorQuoteDate: '2026-12-01',
        validUntil: '2027-01-15',
        baseAmountCents: 2_000_000,
        taxCents: 120_000,
        deliveryCents: 30_000,
        allowanceCents: 100_000,
        paymentTerms: 'Net 30',
        exclusions: 'Excludes scaffolding above 14 ft and level 5 skim coat.',
        options: [
          {
            id: 'opt-level5-great-room',
            label: 'Level 5 finish in Great Room',
            amountCents: 150_000,
            kind: 'upgrade',
            selected: true,
          },
          {
            id: 'opt-garage-unpainted-deduct',
            label: 'Deduct garage texture & prime',
            amountCents: -50_000,
            kind: 'deduct',
            selected: false,
          },
        ],
      },
    });
    expect(createQuoteRes.statusCode).toBe(201);
    const quoteV1 = createQuoteRes.json().quote;
    expect(quoteV1.normalizedTotalCents).toBe(2_300_000); // 2,000,000 + 120,000 + 30,000 + 150,000 (allowance not double-counted)
    expect(quoteV1.quotedTotalCents).toBe(2_300_000);
    expect(quoteV1.exclusions).toBe('Excludes scaffolding above 14 ft and level 5 skim coat.');

    // 2. Toggle negative deduct option ON via PATCH /api/quotes/:id/options
    const toggleOptsRes = await app.inject({
      method: 'PATCH',
      url: `/api/quotes/${quoteV1.id}/options`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        options: [
          {
            id: 'opt-level5-great-room',
            label: 'Level 5 finish in Great Room',
            amountCents: 150_000,
            kind: 'upgrade',
            selected: true,
          },
          {
            id: 'opt-garage-unpainted-deduct',
            label: 'Deduct garage texture & prime',
            amountCents: -50_000,
            kind: 'deduct',
            selected: true,
          },
        ],
        comment: 'Apply garage texture deduct for leveling.',
      },
    });
    expect(toggleOptsRes.statusCode).toBe(200);
    expect(toggleOptsRes.json().quote.normalizedTotalCents).toBe(2_250_000);
    expect(toggleOptsRes.json().quote.quotedTotalCents).toBe(2_250_000);

    // 3. Revise quote -> creates linked Rev 2
    const reviseRes = await app.inject({
      method: 'POST',
      url: `/api/quotes/${quoteV1.id}/revise`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
      payload: {
        quoteKind: 'revision',
        vendorQuoteNumber: 'RCD-LK25-900-R2',
        baseAmountCents: 1_950_000,
        taxCents: 117_000,
        deliveryCents: 30_000,
        allowanceCents: 100_000,
        options: [
          {
            id: 'opt-level5-great-room',
            label: 'Level 5 finish in Great Room',
            amountCents: 150_000,
            kind: 'upgrade',
            selected: true,
          },
          {
            id: 'opt-garage-unpainted-deduct',
            label: 'Deduct garage texture & prime',
            amountCents: -50_000,
            kind: 'deduct',
            selected: true,
          },
        ],
        comment: 'Updated Rev 2 pricing after Redline review.',
      },
    });
    expect(reviseRes.statusCode).toBe(201);
    const quoteV2 = reviseRes.json().quote;
    expect(quoteV2.revisionNumber).toBe(2);
    expect(quoteV2.parentQuoteId).toBe(quoteV1.id);
    expect(quoteV2.quoteKind).toBe('revision');
    const expectedRev2Total = calculateNormalizedQuoteTotalCents({
      baseAmountCents: 1_950_000,
      taxCents: 117_000,
      deliveryCents: 30_000,
      allowanceCents: 100_000,
      options: quoteV2.options,
    });
    expect(quoteV2.normalizedTotalCents).toBe(expectedRev2Total);
    expect(expectedRev2Total).toBe(2_197_000);

    // 4. Quote attachment upload & download as Sub A (sub-red-cliffs)
    const attUploadUrlRes = await app.inject({
      method: 'POST',
      url: `/api/quotes/${quoteV2.id}/attachments/upload-url`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
      payload: {
        fileName: 'RCD-LK25-900-R2.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
      },
    });
    expect(attUploadUrlRes.statusCode).toBe(200);
    const { uploadUrl: attPutUrl, storageKey: attKey } = attUploadUrlRes.json() as {
      uploadUrl: string;
      storageKey: string;
    };
    expect(attKey.startsWith(`homes/home-ch-14/quotes/${quoteV2.id}/`)).toBe(true);

    const attPutRes = await app.inject({
      method: 'PUT',
      url: attPutUrl,
      headers: {
        'x-demo-role': 'subcontractor',
        'x-demo-sub-id': 'sub-red-cliffs',
        'content-type': 'application/pdf',
      },
      payload: SAMPLE_PDF_BYTES,
    });
    expect(attPutRes.statusCode).toBe(200);

    const attRegRes = await app.inject({
      method: 'POST',
      url: `/api/quotes/${quoteV2.id}/attachments`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
      payload: {
        attachmentType: 'bid_pdf',
        fileName: 'RCD-LK25-900-R2.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
        storageKey: attKey,
        revisionLabel: 'Rev 2',
      },
    });
    expect(attRegRes.statusCode).toBe(201);
    const attId = attRegRes.json().attachment.id as string;

    const attDlUrlRes = await app.inject({
      method: 'GET',
      url: `/api/quotes/${quoteV2.id}/attachments/${attId}/download`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
    });
    expect(attDlUrlRes.statusCode).toBe(200);

    const attBytesRes = await app.inject({
      method: 'GET',
      url: attDlUrlRes.json().downloadUrl,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
    });
    expect(attBytesRes.statusCode).toBe(200);
    expect(Buffer.compare(attBytesRes.rawPayload, SAMPLE_PDF_BYTES)).toBe(0);

    // 5. Cross-sub isolation: Sub B (sub-zion-electric) gets 403 on Sub A's quote and attachment endpoints
    const subBGetQuote = await app.inject({
      method: 'GET',
      url: `/api/quotes/${quoteV2.id}`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-zion-electric' },
    });
    expect(subBGetQuote.statusCode).toBe(403);

    const subBAttUrl = await app.inject({
      method: 'POST',
      url: `/api/quotes/${quoteV2.id}/attachments/upload-url`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-zion-electric' },
      payload: {
        fileName: 'evil.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
      },
    });
    expect(subBAttUrl.statusCode).toBe(403);

    const subBAttReg = await app.inject({
      method: 'POST',
      url: `/api/quotes/${quoteV2.id}/attachments`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-zion-electric' },
      payload: {
        attachmentType: 'bid_pdf',
        fileName: 'evil.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
        storageKey: attKey,
        revisionLabel: 'Rev 2',
      },
    });
    expect(subBAttReg.statusCode).toBe(403);

    const subBAttDl = await app.inject({
      method: 'GET',
      url: `/api/quotes/${quoteV2.id}/attachments/${attId}/download`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-zion-electric' },
    });
    expect(subBAttDl.statusCode).toBe(403);

    // 6. Accept quote -> auto-updates estimateLines and returns draftPoUrl + draftPoPayload
    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/quotes/${quoteV2.id}/decision`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: { decision: 'accept', note: 'Accepting Rev 2 with selected options.' },
    });
    expect(acceptRes.statusCode).toBe(200);
    const acceptJson = acceptRes.json();
    expect(acceptJson.quote.status).toBe('accepted');
    expect(acceptJson.draftPoUrl).toBe(`/purchase-orders?fromQuoteId=${quoteV2.id}`);
    expect(acceptJson.draftPoPayload).toMatchObject({
      quoteId: quoteV2.id,
      homeId: 'home-ch-14',
      costCode: '31',
      subId: 'sub-red-cliffs',
      poType: 'subcontractor',
      totalCents: expectedRev2Total,
    });

    const estRes = await app.inject({
      method: 'GET',
      url: '/api/homes/home-ch-14/estimate',
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(estRes.statusCode).toBe(200);
    const drywallLine = estRes
      .json()
      .estimate.lines.find((l: { costCode: string }) => l.costCode === '31');
    expect(drywallLine.selectedSubId).toBe('sub-red-cliffs');
    expect(drywallLine.extendedCents).toBe(expectedRev2Total);

    await app.close();
  });

  it('creates contract, $0.00 selection_release, and change_order POs, renders PDFs, and enforces sub PDF isolation', async () => {
    const app = await buildApp();

    // 1. Contract PO
    const contractRes = await app.inject({
      method: 'POST',
      url: '/api/purchase-orders',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: 'home-ch-14',
        costCode: '31',
        subId: 'sub-red-cliffs',
        poType: 'subcontractor',
        poKind: 'contract',
        poTitle: 'Drywall Hang, Tape & Texture Contract',
        scheduledCompletion: '2027-01-18',
        scopeSummary: 'Full drywall package per CH 14 Rev 2.',
        totalCents: 2_197_000,
        planRevision: 'Rev 2',
        lineItems: [
          {
            costCode: '31',
            costType: 'Subcontract',
            description: 'Hang & tape 8,800 sq ft + Level 5 Great Room',
            quantity: 8800,
            unit: 'sq ft',
            unitCostCents: 249,
            priceCents: 2_197_000,
          },
        ],
      },
    });
    expect(contractRes.statusCode).toBe(201);
    const contractPo = contractRes.json().purchaseOrder;
    expect(contractPo.poKind).toBe('contract');
    expect(contractPo.totalCents).toBe(2_197_000);

    // 2. $0.00 Selection Release PO (server forces totalCents === 0)
    const selectionRes = await app.inject({
      method: 'POST',
      url: '/api/purchase-orders',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: 'home-ch-14',
        costCode: '31',
        subId: 'sub-red-cliffs',
        poType: 'subcontractor',
        poKind: 'selection_release',
        poTitle: 'Drywall Finish Texture & Cornerbead Selection Release',
        scheduledCompletion: '2027-01-10',
        scopeSummary: 'Selection release specifying drywall texture and bullnose corner details.',
        totalCents: 500_000, // must be forced to 0 by server
        planRevision: 'Rev 2',
        splitScopeOverrideReason: 'Selection release issued against base drywall scope.',
        selections: [
          { category: 'Texture Profile', value: 'Light Skip Trowel (Main) / Smooth (Great Room)' },
          { category: 'Corner Bead', value: 'Square Drywall Bead Throughout' },
        ],
        lineItems: [
          {
            costCode: '31',
            costType: 'Subcontract',
            description: 'Selection release confirmation - no dollar adjustment',
            quantity: 1,
            unit: 'LS',
            unitCostCents: 0,
            priceCents: 0,
          },
        ],
      },
    });
    expect(selectionRes.statusCode).toBe(201);
    const selectionPo = selectionRes.json().purchaseOrder;
    expect(selectionPo.poKind).toBe('selection_release');
    expect(selectionPo.totalCents).toBe(0);
    expect(selectionPo.selections).toHaveLength(2);
    expect(selectionPo.lineItems).toHaveLength(1);

    // 3. Change Order PO linked to parentPoId (bypasses split-scope check against same sub / parentPoId)
    const changeOrderRes = await app.inject({
      method: 'POST',
      url: '/api/purchase-orders',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: 'home-ch-14',
        costCode: '31',
        subId: 'sub-red-cliffs',
        poType: 'subcontractor',
        poKind: 'change_order',
        parentPoId: contractPo.id,
        poTitle: 'CO #1 - Coffered Ceiling Framing Box-Out Drywall',
        scheduledCompletion: '2027-01-22',
        scopeSummary: 'Add coffered ceiling drywall labor and board per Rev 3 Redline.',
        totalCents: 98_000,
        planRevision: 'Rev 3',
        lineItems: [
          {
            costCode: '31',
            costType: 'Subcontract',
            description: 'Coffered ceiling drywall add-on',
            quantity: 400,
            unit: 'sq ft',
            unitCostCents: 245,
            priceCents: 98_000,
          },
        ],
      },
    });
    expect(changeOrderRes.statusCode).toBe(201);
    const changeOrderPo = changeOrderRes.json().purchaseOrder;
    expect(changeOrderPo.poKind).toBe('change_order');
    expect(changeOrderPo.parentPoId).toBe(contractPo.id);

    // 4. Verify PDF generation (> 1 KB, %PDF- header, application/pdf) for all 3 POs
    for (const poId of [contractPo.id, selectionPo.id, changeOrderPo.id] as string[]) {
      const pdfRes = await app.inject({
        method: 'GET',
        url: `/api/purchase-orders/${poId}/pdf`,
        headers: { 'x-demo-role': 'estimator_approver' },
      });
      expect(pdfRes.statusCode).toBe(200);
      expect(pdfRes.headers['content-type']).toContain('application/pdf');
      expect(pdfRes.rawPayload.subarray(0, 5).toString('utf8')).toBe('%PDF-');
      expect(pdfRes.rawPayload.length).toBeGreaterThan(1024);
    }

    // Owning subcontractor CAN download its PO PDF
    const ownSubPdf = await app.inject({
      method: 'GET',
      url: `/api/purchase-orders/${selectionPo.id}/pdf`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
    });
    expect(ownSubPdf.statusCode).toBe(200);
    expect(ownSubPdf.rawPayload.subarray(0, 5).toString('utf8')).toBe('%PDF-');

    // Unrelated subcontractor gets 403 on PO PDF
    const unrelatedSubPdf = await app.inject({
      method: 'GET',
      url: `/api/purchase-orders/${contractPo.id}/pdf`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-zion-electric' },
    });
    expect(unrelatedSubPdf.statusCode).toBe(403);

    await app.close();
  });

  it('enforces priced-PO budget gate against $0.00 selection_release POs and exports LK 25 budgets, PDF, and RFC 4180 CSV', async () => {
    const app = await buildApp();

    // 1. Unit verification: a fully_signed $0.00 selection_release PO NEVER satisfies the priced-PO gate
    const gateCheck = calculateFinalBudget(
      [
        {
          costCode: '31',
          costCodeName: 'Drywall',
          pricingSource: 'sub',
          baseBudgetCents: 1_700_000,
          estimatedAmountCents: 1_716_000,
          isAllowanceOrFixed: false,
        },
      ],
      [{ costCode: '31', totalCents: 0, status: 'fully_signed', poKind: 'selection_release' }],
      []
    );
    expect(gateCheck.canApprove).toBe(false);
    expect(gateCheck.lines[0]?.signedPoCents).toBe(0);
    expect(gateCheck.totalSignedPoCents).toBe(0);
    expect(gateCheck.blockingCostCodes.map((b) => b.costCode)).toContain('31');

    // 2. API verification: issue and fully sign a $0.00 selection_release PO on home-ch-14 costCode 31;
    // POST /api/budgets/home-ch-14/approve MUST still fail 422 with costCode 31 in blockingCostCodes
    const srRes = await app.inject({
      method: 'POST',
      url: '/api/purchase-orders',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: 'home-ch-14',
        costCode: '31',
        subId: 'sub-red-cliffs',
        poType: 'subcontractor',
        poKind: 'selection_release',
        poTitle: 'Drywall Texture Release',
        scopeSummary: 'Finish texture selection release only.',
        totalCents: 0,
        planRevision: 'Rev 2',
      },
    });
    expect(srRes.statusCode).toBe(201);
    const srId = srRes.json().purchaseOrder.id as string;

    const subSignRes = await app.inject({
      method: 'POST',
      url: `/api/purchase-orders/${srId}/sign`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
    });
    expect(subSignRes.statusCode).toBe(200);

    const appSignRes = await app.inject({
      method: 'POST',
      url: `/api/purchase-orders/${srId}/sign`,
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(appSignRes.statusCode).toBe(200);
    expect(appSignRes.json().purchaseOrder.status).toBe('fully_signed');

    const approveFailRes = await app.inject({
      method: 'POST',
      url: '/api/budgets/home-ch-14/approve',
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(approveFailRes.statusCode).toBe(422);
    expect(approveFailRes.json().error).toBe('UnsignedPurchaseOrders');
    expect(
      approveFailRes.json().blockingCostCodes.some((b: { costCode: string }) => b.costCode === '31')
    ).toBe(true);

    // 3. Patch baseBudgetCents on estimate line and verify 3-column LK 25 GET /api/budgets
    const patchBaseRes = await app.inject({
      method: 'PATCH',
      url: '/api/estimates/home-ch-14/lines/31',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: { baseBudgetCents: 1_650_000 },
    });
    expect(patchBaseRes.statusCode).toBe(200);

    const budgetsRes = await app.inject({
      method: 'GET',
      url: '/api/budgets',
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(budgetsRes.statusCode).toBe(200);
    const ch14Budget = (
      budgetsRes.json().budgets as Array<{
        homeId: string;
        homeTakeoff: { lotPriceCents: number | null; takeoffMetrics: HomeTakeoffMetrics | null };
        totalBaseBudgetCents: number;
        totalEstimatedFinalCents: number;
        totalBillsAndPosCents: number;
        totalVarianceVsBaseCents: number;
        lines: Array<{
          costCode: string;
          baseBudgetCents: number;
          estimatedFinalCents: number;
          billsAndPosCents: number;
          varianceVsBaseCents: number;
        }>;
      }>
    ).find((b) => b.homeId === 'home-ch-14')!;
    expect(ch14Budget).toBeDefined();
    expect(ch14Budget.homeTakeoff.lotPriceCents).toBe(14_500_000);
    expect(typeof ch14Budget.totalBaseBudgetCents).toBe('number');
    expect(typeof ch14Budget.totalEstimatedFinalCents).toBe('number');
    expect(typeof ch14Budget.totalBillsAndPosCents).toBe('number');
    expect(typeof ch14Budget.totalVarianceVsBaseCents).toBe('number');
    const drywallBudgetLine = ch14Budget.lines.find((l) => l.costCode === '31')!;
    expect(drywallBudgetLine.baseBudgetCents).toBe(1_650_000);
    expect(drywallBudgetLine.billsAndPosCents).toBe(0); // selection_release ignored

    // 4. Budget Sheet PDF export
    const pdfRes = await app.inject({
      method: 'GET',
      url: '/api/budgets/home-ch-14/export.pdf',
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(pdfRes.statusCode).toBe(200);
    expect(pdfRes.headers['content-type']).toContain('application/pdf');
    expect(pdfRes.rawPayload.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    expect(pdfRes.rawPayload.length).toBeGreaterThan(1024);

    // 5. Estimator CSV includes internal codes (00L, 88, 92, 93), whereas PM CSV omits internal codes and lotPriceCents
    const estCsvRes = await app.inject({
      method: 'GET',
      url: '/api/budgets/home-ch-14/export.csv',
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(estCsvRes.statusCode).toBe(200);
    expect(estCsvRes.body.includes('"00L"')).toBe(true);
    expect(estCsvRes.body.includes('"93"')).toBe(true);

    const pmCsvRes = await app.inject({
      method: 'GET',
      url: '/api/budgets/home-ch-14/export.csv',
      headers: { 'x-demo-role': 'project_manager' },
    });
    expect(pmCsvRes.statusCode).toBe(200);
    expect(pmCsvRes.headers['content-type']).toContain('text/csv');
    expect(pmCsvRes.body.startsWith('\uFEFF')).toBe(true);
    expect(pmCsvRes.body).toContain('\r\n');
    const lines = pmCsvRes.body.slice(1).split('\r\n').filter(Boolean);
    expect(lines[0]).toBe(
      'Cost Code,Name,Estimated Final Cost,Base Budget,Base Bills/POs,Variance vs Base'
    );
    expect(pmCsvRes.body.includes('"00L"')).toBe(false);
    expect(pmCsvRes.body.includes('"88"')).toBe(false);
    expect(pmCsvRes.body.includes('"92"')).toBe(false);
    expect(pmCsvRes.body.includes('"93"')).toBe(false);
    expect(pmCsvRes.body.includes('145000.00')).toBe(false); // lotPriceCents omitted

    await app.close();
  });

  it('normalizes positive deduct options negatively, guards negative totals and duplicate/mismatched splits', async () => {
    const app = await buildApp();

    // Positive amountCents on a deduct option must be stored negatively and subtracted
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/quotes',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: 'home-ch-14',
        subCompanyId: 'sub-red-cliffs',
        costCode: '31',
        responseDeadline: '2026-12-20',
        baseAmountCents: 1_000_000,
        options: [
          {
            id: 'opt-deduct-positive',
            label: 'Omit garage texture',
            amountCents: 125_000,
            kind: 'deduct',
            selected: true,
          },
        ],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdQuote = createRes.json().quote;
    expect(createdQuote.planName).toBe('Zion 2450');
    expect(createdQuote.subdivisionName).toBe('Cottonwood Hollow');
    expect(createdQuote.options[0].amountCents).toBe(-125_000);
    expect(createdQuote.normalizedTotalCents).toBe(875_000);

    // PATCH /:id/options also normalizes positive deduct amounts negatively
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/quotes/${createdQuote.id}/options`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        options: [
          {
            id: 'opt-deduct-positive',
            label: 'Omit garage texture',
            amountCents: 200_000,
            kind: 'deduct',
            selected: true,
          },
        ],
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().quote.options[0].amountCents).toBe(-200_000);
    expect(patchRes.json().quote.normalizedTotalCents).toBe(800_000);

    // Reject normalizedTotalCents < 0 on POST and PATCH
    const negPostRes = await app.inject({
      method: 'POST',
      url: '/api/quotes',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: 'home-ch-14',
        subCompanyId: 'sub-red-cliffs',
        costCode: '31',
        responseDeadline: '2026-12-20',
        baseAmountCents: 100_000,
        options: [
          {
            id: 'opt-too-big-deduct',
            label: 'Excessive deduct',
            amountCents: 250_000,
            kind: 'deduct',
            selected: true,
          },
        ],
      },
    });
    expect(negPostRes.statusCode).toBe(400);
    expect(negPostRes.json().error).toBe('InvalidQuoteTotal');

    const negPatchRes = await app.inject({
      method: 'PATCH',
      url: `/api/quotes/${createdQuote.id}/options`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        options: [
          {
            id: 'opt-too-big-deduct',
            label: 'Excessive deduct',
            amountCents: 1_500_000,
            kind: 'deduct',
            selected: true,
          },
        ],
      },
    });
    expect(negPatchRes.statusCode).toBe(400);
    expect(negPatchRes.json().error).toBe('InvalidQuoteTotal');

    // Reject duplicate costCode in costCodeSplits
    const dupSplitsRes = await app.inject({
      method: 'POST',
      url: '/api/quotes',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: 'home-ch-14',
        subCompanyId: 'sub-red-cliffs',
        costCode: '31',
        responseDeadline: '2026-12-20',
        baseAmountCents: 500_000,
        costCodeSplits: [
          { costCode: '31', amountCents: 250_000 },
          { costCode: '31', amountCents: 250_000 },
        ],
      },
    });
    expect(dupSplitsRes.statusCode).toBe(400);
    expect(dupSplitsRes.json().error).toBe('DuplicateCostCodeSplit');

    await app.close();
  });

  it('supersedes parent quote on revise, carries attachments forward, and blocks operations on superseded quotes', async () => {
    const app = await buildApp();

    const q1Res = await app.inject({
      method: 'POST',
      url: '/api/quotes',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: 'home-ch-14',
        subCompanyId: 'sub-red-cliffs',
        costCode: '31',
        responseDeadline: '2026-12-20',
        baseAmountCents: 1_500_000,
      },
    });
    expect(q1Res.statusCode).toBe(201);
    const q1 = q1Res.json().quote;

    const upUrlRes = await app.inject({
      method: 'POST',
      url: `/api/quotes/${q1.id}/attachments/upload-url`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        fileName: 'Q1-Bid.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
      },
    });
    expect(upUrlRes.statusCode).toBe(200);
    const { storageKey } = upUrlRes.json() as { storageKey: string };

    const regAttRes = await app.inject({
      method: 'POST',
      url: `/api/quotes/${q1.id}/attachments`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        attachmentType: 'bid_pdf',
        fileName: 'Q1-Bid.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
        storageKey,
        revisionLabel: 'Rev 1',
      },
    });
    expect(regAttRes.statusCode).toBe(201);

    // Revise -> marks q1 superseded and carries attachment to Rev 2
    const rev2Res = await app.inject({
      method: 'POST',
      url: `/api/quotes/${q1.id}/revise`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        baseAmountCents: 1_450_000,
        comment: 'Rev 2 price adjustment',
      },
    });
    expect(rev2Res.statusCode).toBe(201);
    const q2 = rev2Res.json().quote;
    expect(q2.revisionNumber).toBe(2);
    expect(q2.attachments).toHaveLength(1);
    expect(q2.attachments[0].fileName).toBe('Q1-Bid.pdf');
    expect(q2.attachments[0].quoteId).toBe(q2.id);

    const q1Get = await app.inject({
      method: 'GET',
      url: `/api/quotes/${q1.id}`,
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(q1Get.statusCode).toBe(200);
    expect(q1Get.json().quote.status).toBe('superseded');

    // Revising or deciding a superseded quote returns 409 QuoteSuperseded
    const reviseSuperseded = await app.inject({
      method: 'POST',
      url: `/api/quotes/${q1.id}/revise`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: { baseAmountCents: 1_400_000 },
    });
    expect(reviseSuperseded.statusCode).toBe(409);
    expect(reviseSuperseded.json().error).toBe('QuoteSuperseded');

    const decideSuperseded = await app.inject({
      method: 'POST',
      url: `/api/quotes/${q1.id}/decision`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: { decision: 'accept' },
    });
    expect(decideSuperseded.statusCode).toBe(409);
    expect(decideSuperseded.json().error).toBe('QuoteSuperseded');

    // Reject revising finalized (accepted / rejected) quotes with 409 InvalidQuoteState, and enforce BudgetLocked on /accept
    const acceptQ2 = await app.inject({
      method: 'POST',
      url: `/api/quotes/${q2.id}/decision`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: { decision: 'accept' },
    });
    expect(acceptQ2.statusCode).toBe(200);

    const reviseAccepted = await app.inject({
      method: 'POST',
      url: `/api/quotes/${q2.id}/revise`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
      payload: { baseAmountCents: 1_200_000 },
    });
    expect(reviseAccepted.statusCode).toBe(409);
    expect(reviseAccepted.json().error).toBe('InvalidQuoteState');

    const sentQuoteRes = await app.inject({
      method: 'POST',
      url: '/api/quotes',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: 'home-ch-14',
        subCompanyId: 'sub-red-cliffs',
        costCode: '31',
        responseDeadline: '2026-12-20',
        baseAmountCents: 900_000,
      },
    });
    expect(sentQuoteRes.statusCode).toBe(201);
    const sentQuote = sentQuoteRes.json().quote;

    const homeToLock = demoStore.homes.find((h) => h.id === 'home-ch-14')!;
    homeToLock.stage = 'live_budget';

    const subAcceptLocked = await app.inject({
      method: 'POST',
      url: `/api/quotes/${sentQuote.id}/accept`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
    });
    expect(subAcceptLocked.statusCode).toBe(409);
    expect(subAcceptLocked.json().error).toBe('BudgetLocked');

    await app.close();
  });

  it('guards BudgetLocked on quote accept and CostCodeSplitsMismatch when options change without updating splits', async () => {
    const app = await buildApp();

    const splitQuoteRes = await app.inject({
      method: 'POST',
      url: '/api/quotes',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: 'home-ch-14',
        subCompanyId: 'sub-red-cliffs',
        costCode: '31',
        responseDeadline: '2026-12-20',
        baseAmountCents: 1_000_000,
        options: [
          {
            id: 'opt-upgrade',
            label: 'Level 5 finish',
            amountCents: 200_000,
            kind: 'upgrade',
            selected: false,
          },
        ],
        costCodeSplits: [
          { costCode: '31', amountCents: 700_000 },
          { costCode: '32', amountCents: 300_000 },
        ],
      },
    });
    expect(splitQuoteRes.statusCode).toBe(201);
    const splitQuote = splitQuoteRes.json().quote;

    // Toggling option ON without providing updated costCodeSplits must fail 400 CostCodeSplitsMismatch
    const mismatchPatch = await app.inject({
      method: 'PATCH',
      url: `/api/quotes/${splitQuote.id}/options`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        options: [
          {
            id: 'opt-upgrade',
            label: 'Level 5 finish',
            amountCents: 200_000,
            kind: 'upgrade',
            selected: true,
          },
        ],
      },
    });
    expect(mismatchPatch.statusCode).toBe(400);
    expect(mismatchPatch.json().error).toBe('CostCodeSplitsMismatch');

    // Lock home-ch-14 estimate/stage and verify accept returns 409 BudgetLocked
    const home = demoStore.homes.find((h) => h.id === 'home-ch-14')!;
    const est = demoStore.estimates.get('home-ch-14')!;
    home.stage = 'live_budget';
    est.status = 'approved';

    const lockedAcceptRes = await app.inject({
      method: 'POST',
      url: `/api/quotes/${splitQuote.id}/decision`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: { decision: 'accept' },
    });
    expect(lockedAcceptRes.statusCode).toBe(409);
    expect(lockedAcceptRes.json().error).toBe('BudgetLocked');

    // Also verify lotAreaSqFt is returned on GET /api/budgets
    const budgetsRes = await app.inject({
      method: 'GET',
      url: '/api/budgets',
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(budgetsRes.statusCode).toBe(200);
    const ch14Budget = budgetsRes.json().budgets.find((b: { homeId: string }) => b.homeId === 'home-ch-14');
    expect(ch14Budget.homeTakeoff.lotAreaSqFt).toBe(9800);

    await app.close();
  });

  it('synthesizes scopeSummary for selection_release PO with empty scopeSummary and renders PO PDF cleanly with long quoteReference and costCodeName', async () => {
    const app = await buildApp();

    // Create a quote with no vendorQuoteNumber so quoteReference falls back to #id.slice(0, 8)
    const qRes = await app.inject({
      method: 'POST',
      url: '/api/quotes',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: 'home-ch-14',
        subCompanyId: 'sub-red-cliffs',
        costCode: '31',
        responseDeadline: '2026-12-20',
        baseAmountCents: 1_200_000,
      },
    });
    expect(qRes.statusCode).toBe(201);
    const quoteId = qRes.json().quote.id as string;

    const srRes = await app.inject({
      method: 'POST',
      url: '/api/purchase-orders',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: 'home-ch-14',
        costCode: '31',
        subId: 'sub-red-cliffs',
        poType: 'subcontractor',
        poKind: 'selection_release',
        quoteId,
        scopeSummary: '',
        totalCents: 0,
        planRevision: 'Rev 2',
        selections: [
          { category: 'Texture Profile', value: 'Light Skip Trowel' },
          { category: 'Corner Bead', value: 'Square Drywall Bead' },
        ],
      },
    });
    expect(srRes.statusCode).toBe(201);
    const po = srRes.json().purchaseOrder;
    expect(po.scopeSummary).toBe('Light Skip Trowel : Texture Profile; Square Drywall Bead : Corner Bead');

    const pdfRes = await app.inject({
      method: 'GET',
      url: `/api/purchase-orders/${po.id}/pdf`,
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(pdfRes.statusCode).toBe(200);
    expect(pdfRes.rawPayload.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    expect(pdfRes.rawPayload.length).toBeGreaterThan(1024);

    // Direct PDF generator check with very long quoteReference + long costCodeName
    const longPdfBytes = await generatePurchaseOrderPdf({
      poNumber: 'CH14-31-99',
      poKind: 'contract',
      poType: 'subcontractor',
      poTitle: 'Long Metadata Overlap Guard Test',
      status: 'pending_sub_signature',
      planRevision: 'Rev 12 - Architectural & Structural Addendum B',
      issuedAt: '2026-12-16T00:00:00.000Z',
      masterAgreementRef: 'MSA v2026.1',
      parentPoNumber: 'CH14-31-01-EXTENDED-PARENT',
      quoteReference: 'VENDOR-QUOTE-2026-SUPER-LONG-REFERENCE-NUMBER-1234567890-ABCDEFG',
      homeCode: 'CH 14',
      subdivisionName: 'Crimson Heights',
      lot: '14',
      address: '1420 N Crimson View Dr',
      planName: 'Zion 2450',
      vendorName: 'Red Cliffs Drywall LLC',
      costCode: '31',
      costCodeName: 'Drywall Hang, Tape, Texture, Level 5 Skim Coat & Specialty Corner Bead Package',
      scopeSummary: 'Full scope summary.',
      totalCents: 1_200_000,
      selections: [],
      lineItems: [],
    });
    expect(Buffer.from(longPdfBytes).subarray(0, 5).toString('utf8')).toBe('%PDF-');
    expect(longPdfBytes.length).toBeGreaterThan(1024);

    await app.close();
  });

  it('supports private compliance document upload-url, binary PUT, download URL, cross-sub/role isolation, and metadata-only 404 handling', async () => {
    const app = await buildApp();

    // 1. Seeded compliance docs without uploaded binary report hasFile: false and return 404 NoFileAttached on /download
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/subcontractors',
      headers: { 'x-demo-role': 'admin' },
    });
    expect(listRes.statusCode).toBe(200);
    const hurricane = listRes.json().subcontractors.find(
      (s: { id: string }) => s.id === 'sub-hurricane-plumbing'
    );
    expect(hurricane).toBeTruthy();
    const seededDoc = hurricane.complianceDocs[0];
    expect(seededDoc.hasFile).toBe(false);

    const noFileRes = await app.inject({
      method: 'GET',
      url: `/api/subcontractors/sub-hurricane-plumbing/compliance-docs/${seededDoc.id}/download`,
      headers: { 'x-demo-role': 'admin' },
    });
    expect(noFileRes.statusCode).toBe(404);
    expect(noFileRes.json().error).toBe('NoFileAttached');

    // 2. Estimator / PM roles cannot request compliance upload-url or download (least privilege)
    const estUpUrl = await app.inject({
      method: 'POST',
      url: '/api/subcontractors/sub-red-cliffs/compliance-docs/upload-url',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        fileName: 'COI-2027.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
      },
    });
    expect(estUpUrl.statusCode).toBe(403);

    // 3. Cross-subcontractor cannot request upload-url for another vendor
    const crossSubUpUrl = await app.inject({
      method: 'POST',
      url: '/api/subcontractors/sub-red-cliffs/compliance-docs/upload-url',
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-zion-electric' },
      payload: {
        fileName: 'COI-2027.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
      },
    });
    expect(crossSubUpUrl.statusCode).toBe(403);

    // 4. Owning subcontractor requests upload-url -> uploads PDF bytes -> registers compliance doc
    const upUrlRes = await app.inject({
      method: 'POST',
      url: '/api/subcontractors/sub-red-cliffs/compliance-docs/upload-url',
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
      payload: {
        fileName: 'RedCliffs-COI-GL-2027.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
      },
    });
    expect(upUrlRes.statusCode).toBe(200);
    const { uploadUrl, storageKey } = upUrlRes.json() as { uploadUrl: string; storageKey: string };
    expect(storageKey.startsWith('compliance/sub-red-cliffs/')).toBe(true);

    const putRes = await app.inject({
      method: 'PUT',
      url: uploadUrl,
      headers: {
        'x-demo-role': 'subcontractor',
        'x-demo-sub-id': 'sub-red-cliffs',
        'content-type': 'application/pdf',
      },
      payload: SAMPLE_PDF_BYTES,
    });
    expect(putRes.statusCode).toBe(200);

    // Bad storageKey prefix must be rejected (400 InvalidStorageKey)
    const badKeyRes = await app.inject({
      method: 'POST',
      url: '/api/subcontractors/sub-red-cliffs/compliance-docs',
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
      payload: {
        docType: 'coi_gl',
        fileName: 'RedCliffs-COI-GL-2027.pdf',
        storageKey: 'compliance/sub-hurricane-plumbing/other.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
        expiresAt: '2027-12-31',
      },
    });
    expect(badKeyRes.statusCode).toBe(400);
    expect(badKeyRes.json().error).toBe('InvalidStorageKey');

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/subcontractors/sub-red-cliffs/compliance-docs',
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
      payload: {
        docType: 'coi_gl',
        fileName: 'RedCliffs-COI-GL-2027.pdf',
        storageKey,
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
        carrier: 'Travelers',
        policyOrLicenseNumber: 'GL-2027-8891',
        limitAmountCents: 100_000_000,
        additionalInsured: true,
        expiresAt: '2027-12-31',
      },
    });
    expect(regRes.statusCode).toBe(201);
    const createdDoc = regRes.json().document;
    expect(createdDoc.hasFile).toBe(true);
    expect(createdDoc.fileSizeBytes).toBe(SAMPLE_PDF_BYTES.length);
    expect(JSON.stringify(createdDoc)).not.toContain('storageKey');

    // 5. Estimator_approver and unrelated sub are blocked (403); admin + owning sub can download exact PDF bytes
    const estDlRes = await app.inject({
      method: 'GET',
      url: `/api/subcontractors/sub-red-cliffs/compliance-docs/${createdDoc.id}/download`,
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(estDlRes.statusCode).toBe(403);

    const otherSubDlRes = await app.inject({
      method: 'GET',
      url: `/api/subcontractors/sub-red-cliffs/compliance-docs/${createdDoc.id}/download`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-zion-electric' },
    });
    expect(otherSubDlRes.statusCode).toBe(403);

    const adminDlRes = await app.inject({
      method: 'GET',
      url: `/api/subcontractors/sub-red-cliffs/compliance-docs/${createdDoc.id}/download`,
      headers: { 'x-demo-role': 'admin' },
    });
    expect(adminDlRes.statusCode).toBe(200);
    const { downloadUrl } = adminDlRes.json() as { downloadUrl: string };
    expect(downloadUrl.startsWith('/api/storage/mock-download')).toBe(true);

    const bytesRes = await app.inject({
      method: 'GET',
      url: downloadUrl,
      headers: { 'x-demo-role': 'admin' },
    });
    expect(bytesRes.statusCode).toBe(200);
    expect(bytesRes.headers['content-type']).toContain('application/pdf');
    expect(Buffer.compare(bytesRes.rawPayload, SAMPLE_PDF_BYTES)).toBe(0);

    // 6. Approving/reviewing the document preserves storageKey, hasFile: true, and download access
    const reviewRes = await app.inject({
      method: 'PATCH',
      url: `/api/subcontractors/sub-red-cliffs/compliance-docs/${createdDoc.id}/review`,
      headers: { 'x-demo-role': 'admin' },
      payload: { reviewStatus: 'approved' },
    });
    expect(reviewRes.statusCode).toBe(200);
    expect(reviewRes.json().document.hasFile).toBe(true);
    expect(JSON.stringify(reviewRes.json().document)).not.toContain('storageKey');

    const postReviewList = await app.inject({
      method: 'GET',
      url: '/api/subcontractors',
      headers: { 'x-demo-role': 'admin' },
    });
    const postReviewSub = postReviewList.json().subcontractors.find(
      (s: { id: string }) => s.id === 'sub-red-cliffs'
    );
    const postReviewDoc = postReviewSub.complianceDocs.find(
      (d: { id: string }) => d.id === createdDoc.id
    );
    expect(postReviewDoc.hasFile).toBe(true);
    expect(postReviewDoc.reviewStatus).toBe('approved');

    const postReviewDl = await app.inject({
      method: 'GET',
      url: `/api/subcontractors/sub-red-cliffs/compliance-docs/${createdDoc.id}/download`,
      headers: { 'x-demo-role': 'admin' },
    });
    expect(postReviewDl.statusCode).toBe(200);

    await app.close();
  });
});
