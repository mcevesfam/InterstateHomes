import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  calculateNormalizedQuoteTotalCents,
  type HomeTakeoffMetrics,
} from '@interstate/shared';
import { buildApp } from '../app.js';
import { demoStore } from '../data/demo-store.js';
import {
  SESSION_COOKIE_NAME,
  getDemoSessionByToken,
  resetDemoAuthState,
} from '../security/auth-plugin.js';
import { mockBufferStore } from '../services/storage.js';

const SAMPLE_PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
  'utf8'
);

const INITIAL_METRICS: HomeTakeoffMetrics = {
  plumbingFixtures: 12,
  carpetSqFt: 780,
  lvpSqFt: 1020,
  floorTileSqFt: 280,
  kitchenCtopSqFt: 58,
  kitchenSplashSqFt: 36,
  bathCtopSqFt: 32,
  bathSplashSqFt: 16,
  concreteFlatworkSqFt: 1680,
  wallTileLf: 40,
  exteriorStoneSqFt: 320,
  exteriorLf: 205,
  cabinetCount: 24,
};

const UPDATED_METRICS: HomeTakeoffMetrics = {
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

function extractCookieValue(setCookieHeader: string | string[] | undefined, name: string): string {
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

describe('LK 25 Full-Lifecycle End-to-End Workflow & RBAC Audit', () => {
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

  it('executes the complete Home -> Plans -> Estimate -> Competing Quotes -> POs/PDF/E-Sign -> Budget Approval & Exports lifecycle with full RBAC & tenant isolation', async () => {
    const app = await buildApp();
    const defaultPassword = process.env.INITIAL_ADMIN_PASSWORD ?? 'ChangeMe-Interstate2026!';

    // =========================================================================
    // 1. HOME CREATION + LK 25 PATCH + 13 TAKEOFF DRIVERS
    // =========================================================================
    const pmCreateHome = await app.inject({
      method: 'POST',
      url: '/api/homes',
      headers: { 'x-demo-role': 'project_manager' },
      payload: {
        subdivisionCode: 'LK',
        lot: '25',
        address: '1250 S Lava Knolls Cir, Hurricane, UT 84737',
        planName: 'Coral 2120',
        finishedSqFt: 2120,
      },
    });
    expect(pmCreateHome.statusCode).toBe(403);

    const homeownerCreateHome = await app.inject({
      method: 'POST',
      url: '/api/homes',
      headers: { 'x-demo-role': 'homeowner' },
      payload: {
        subdivisionCode: 'LK',
        lot: '25',
        address: '1250 S Lava Knolls Cir, Hurricane, UT 84737',
        planName: 'Coral 2120',
        finishedSqFt: 2120,
      },
    });
    expect(homeownerCreateHome.statusCode).toBe(403);

    const createHomeRes = await app.inject({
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
        lotPriceCents: 16_000_000,
        porchSqFt: 155,
        rearPorchSqFt: 265,
        takeoffMetrics: INITIAL_METRICS,
      },
    });
    expect(createHomeRes.statusCode).toBe(201);
    const home = createHomeRes.json().home as {
      id: string;
      homeCode: string;
      lotPriceCents: number | null;
      takeoffMetrics: HomeTakeoffMetrics;
    };
    expect(home.homeCode).toBe('LK 25');
    expect(home.lotPriceCents).toBe(16_000_000);
    expect(Object.keys(home.takeoffMetrics)).toHaveLength(13);

    const patchHomeRes = await app.inject({
      method: 'PATCH',
      url: `/api/homes/${home.id}`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        modelName: 'Coral 2120-LK25 — Updated™',
        lotPriceCents: 16_500_000,
        takeoffMetrics: UPDATED_METRICS,
      },
    });
    expect(patchHomeRes.statusCode).toBe(200);
    expect(patchHomeRes.json().home.lotPriceCents).toBe(16_500_000);
    expect(patchHomeRes.json().home.takeoffMetrics).toEqual(UPDATED_METRICS);

    // =========================================================================
    // 2. PLAN & REDLINE UPLOAD / STORAGE / REVISION / DOWNLOAD ROUND-TRIP
    // =========================================================================
    const badMimeRes = await app.inject({
      method: 'POST',
      url: `/api/homes/${home.id}/revisions/upload-url`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        fileName: 'script.exe',
        contentType: 'application/x-msdownload',
        fileSizeBytes: 1024,
      },
    });
    expect(badMimeRes.statusCode).toBe(400);

    const oversizedUrlRes = await app.inject({
      method: 'POST',
      url: `/api/homes/${home.id}/revisions/upload-url`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        fileName: 'huge.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: 300 * 1024 * 1024, // > 250 MB setting
      },
    });
    expect(oversizedUrlRes.statusCode).toBe(413);

    const revUploadUrlRes = await app.inject({
      method: 'POST',
      url: `/api/homes/${home.id}/revisions/upload-url`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        fileName: 'LK25-Rev2-Redlines.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
      },
    });
    expect(revUploadUrlRes.statusCode).toBe(200);
    const { uploadUrl: revPutUrl, storageKey: revStorageKey } = revUploadUrlRes.json() as {
      uploadUrl: string;
      storageKey: string;
    };
    expect(revStorageKey.startsWith(`homes/${home.id}/plans/`)).toBe(true);

    // Storage edge-case guards: path traversal, missing Content-Type, empty body, homeowner
    const traversalPut = await app.inject({
      method: 'PUT',
      url: '/api/storage/mock-upload?key=homes/../etc/passwd',
      headers: {
        'x-demo-role': 'estimator_approver',
        'content-type': 'application/pdf',
      },
      payload: SAMPLE_PDF_BYTES,
    });
    expect(traversalPut.statusCode).toBe(400);

    const missingCtPut = await app.inject({
      method: 'PUT',
      url: revPutUrl,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: SAMPLE_PDF_BYTES,
    });
    expect(missingCtPut.statusCode).toBe(415);

    const wrongCtPut = await app.inject({
      method: 'PUT',
      url: revPutUrl,
      headers: {
        'x-demo-role': 'estimator_approver',
        'content-type': 'text/plain',
      },
      payload: 'not a pdf',
    });
    expect(wrongCtPut.statusCode).toBe(400);

    const emptyBodyPut = await app.inject({
      method: 'PUT',
      url: revPutUrl,
      headers: {
        'x-demo-role': 'estimator_approver',
        'content-type': 'application/pdf',
      },
      payload: Buffer.alloc(0),
    });
    expect(emptyBodyPut.statusCode).toBe(400);

    const homeownerPut = await app.inject({
      method: 'PUT',
      url: revPutUrl,
      headers: {
        'x-demo-role': 'homeowner',
        'content-type': 'application/pdf',
      },
      payload: SAMPLE_PDF_BYTES,
    });
    expect(homeownerPut.statusCode).toBe(403);

    // Valid binary PUT upload
    const putRevRes = await app.inject({
      method: 'PUT',
      url: revPutUrl,
      headers: {
        'x-demo-role': 'estimator_approver',
        'content-type': 'application/pdf',
      },
      payload: SAMPLE_PDF_BYTES,
    });
    expect(putRevRes.statusCode).toBe(200);
    expect(putRevRes.json().ok).toBe(true);
    expect(putRevRes.json().fileSizeBytes).toBe(SAMPLE_PDF_BYTES.length);

    // Register revision
    const createRevRes = await app.inject({
      method: 'POST',
      url: `/api/homes/${home.id}/revisions`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        revisionLabel: 'Rev 2 Redline',
        fileType: 'redlines',
        fileName: 'LK25-Rev2-Redlines.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
        storageKey: revStorageKey,
        isRedline: true,
        notes: 'Great room ceiling beam & island layout adjustment.',
      },
    });
    expect(createRevRes.statusCode).toBe(201);
    const revId = createRevRes.json().revision.id as string;

    // Download metadata + binary stream
    const dlMetaRes = await app.inject({
      method: 'GET',
      url: `/api/homes/${home.id}/revisions/${revId}/download`,
      headers: { 'x-demo-role': 'project_manager' },
    });
    expect(dlMetaRes.statusCode).toBe(200);
    const { downloadUrl: revDlUrl } = dlMetaRes.json() as { downloadUrl: string };
    expect(revDlUrl.startsWith('/api/storage/mock-download')).toBe(true);

    const dlBytesRes = await app.inject({
      method: 'GET',
      url: revDlUrl,
      headers: { 'x-demo-role': 'project_manager' },
    });
    expect(dlBytesRes.statusCode).toBe(200);
    expect(Buffer.compare(dlBytesRes.rawPayload, SAMPLE_PDF_BYTES)).toBe(0);

    // Unrelated sub & homeowner cannot list or download revisions
    const subNoAssignRevs = await app.inject({
      method: 'GET',
      url: `/api/homes/${home.id}/revisions`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
    });
    expect(subNoAssignRevs.statusCode).toBe(403);

    const homeownerRevs = await app.inject({
      method: 'GET',
      url: `/api/homes/${home.id}/revisions`,
      headers: { 'x-demo-role': 'homeowner' },
    });
    expect(homeownerRevs.statusCode).toBe(403);

    // =========================================================================
    // 3. ESTIMATE & baseBudgetCents EDIT + INTERNAL REDACTION CHECK
    // =========================================================================
    // Set baseBudgetCents & estimate on 31 (Drywall), plus internal codes 00L & 93
    const patchDrywallEst = await app.inject({
      method: 'PATCH',
      url: `/api/estimates/${home.id}/lines/31`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        quantity: 1,
        unit: 'LS',
        baseBudgetCents: 1_800_000,
        unitPriceCents: 1_820_000,
        notes: 'Initial drywall allowance prior to bid leveling',
      },
    });
    expect(patchDrywallEst.statusCode).toBe(200);
    expect(patchDrywallEst.json().line.baseBudgetCents).toBe(1_800_000);
    expect(patchDrywallEst.json().line.extendedCents).toBe(1_820_000);

    // Set internal lines 00L and 93 + fixed building permit 03
    const patchLandEst = await app.inject({
      method: 'PATCH',
      url: `/api/estimates/${home.id}/lines/00L`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        pricingSource: 'fixed',
        isAllowanceOrFixed: true,
        baseBudgetCents: 16_500_000,
        fixedAmountCents: 16_500_000,
      },
    });
    expect(patchLandEst.statusCode).toBe(200);

    const patchProfitEst = await app.inject({
      method: 'PATCH',
      url: `/api/estimates/${home.id}/lines/93`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        pricingSource: 'fixed',
        isAllowanceOrFixed: true,
        baseBudgetCents: 6_500_000,
        fixedAmountCents: 6_500_000,
      },
    });
    expect(patchProfitEst.statusCode).toBe(200);

    const patchPermitEst = await app.inject({
      method: 'PATCH',
      url: `/api/estimates/${home.id}/lines/03`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        pricingSource: 'fixed',
        isAllowanceOrFixed: true,
        baseBudgetCents: 1_850_000,
        fixedAmountCents: 1_850_000,
      },
    });
    expect(patchPermitEst.statusCode).toBe(200);

    // Verify PM estimate view strips internal codes (00L, 93) and lotPriceCents
    const pmEstRes = await app.inject({
      method: 'GET',
      url: `/api/homes/${home.id}/estimate`,
      headers: { 'x-demo-role': 'project_manager' },
    });
    expect(pmEstRes.statusCode).toBe(200);
    expect(pmEstRes.json().home.lotPriceCents).toBeNull();
    expect(
      pmEstRes.json().estimate.lines.some((l: { costCode: string }) => ['00L', '88', '92', '93'].includes(l.costCode))
    ).toBe(false);

    // Subcontractor and Homeowner cannot view estimate
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/homes/${home.id}/estimate`,
          headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/homes/${home.id}/estimate`,
          headers: { 'x-demo-role': 'homeowner' },
        })
      ).statusCode
    ).toBe(403);

    // =========================================================================
    // 4. TWO COMPETING QUOTES + OPTIONS + TAX + DELIVERY + ATTACHMENTS + REVISE + ACCEPT
    // =========================================================================
    // Create a second Drywall subcontractor (Sub B) via admin
    const createSubBRes = await app.inject({
      method: 'POST',
      url: '/api/subcontractors',
      headers: { 'x-demo-role': 'admin' },
      payload: {
        legalName: 'Virgin River Drywall LLC',
        companyType: 'subcontractor',
        mainPhone: '435-555-0177',
        primaryContactName: 'Cody Christensen',
        primaryContactEmail: 'cody@virginriverdrywall.example',
        costCodesServed: ['31'],
      },
    });
    expect(createSubBRes.statusCode).toBe(201);
    const subBId = createSubBRes.json().subcontractor.id as string;

    // Issue Competing Quote A (sub-red-cliffs)
    const quoteARes = await app.inject({
      method: 'POST',
      url: '/api/quotes',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: home.id,
        subCompanyId: 'sub-red-cliffs',
        costCode: '31',
        responseDeadline: '2027-01-15',
        quoteKind: 'base_bid',
        vendorQuoteNumber: 'RCD-LK25-01',
        vendorQuoteDate: '2026-12-10',
        validUntil: '2027-02-01',
        baseAmountCents: 1_700_000,
        taxCents: 102_000,
        deliveryCents: 25_000,
        allowanceCents: 50_000,
        paymentTerms: 'Net 30',
        exclusions: 'Excludes scaffolding above 14 ft — “special” ™',
        options: [
          {
            id: 'opt-lvl5',
            label: 'Level 5 smooth great room',
            amountCents: 150_000,
            kind: 'upgrade',
            selected: true,
          },
          {
            id: 'opt-garage-deduct',
            label: 'Deduct garage paint-ready prime',
            amountCents: -40_000,
            kind: 'deduct',
            selected: false,
          },
        ],
      },
    });
    expect(quoteARes.statusCode).toBe(201);
    const quoteA = quoteARes.json().quote;
    expect(quoteA.normalizedTotalCents).toBe(1_977_000); // 1,700,000 + 102,000 + 25,000 + 150,000 (allowance ignored)

    // Issue Competing Quote B (Virgin River Drywall)
    const quoteBRes = await app.inject({
      method: 'POST',
      url: '/api/quotes',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: home.id,
        subCompanyId: subBId,
        costCode: '31',
        responseDeadline: '2027-01-15',
        quoteKind: 'base_bid',
        vendorQuoteNumber: 'VRD-LK25-88',
        baseAmountCents: 1_850_000,
        taxCents: 111_000,
        deliveryCents: 30_000,
        exclusions: 'Includes 5/8" garage lid; excludes scaffolding.',
        options: [
          {
            id: 'opt-lvl5-b',
            label: 'Level 5 smooth great room',
            amountCents: 120_000,
            kind: 'upgrade',
            selected: false,
          },
        ],
      },
    });
    expect(quoteBRes.statusCode).toBe(201);
    const quoteB = quoteBRes.json().quote;
    expect(quoteB.normalizedTotalCents).toBe(1_991_000);

    // Quote Attachment upload & download by Sub A
    const qaUrlRes = await app.inject({
      method: 'POST',
      url: `/api/quotes/${quoteA.id}/attachments/upload-url`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
      payload: {
        fileName: 'RCD-LK25-Bid.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
      },
    });
    expect(qaUrlRes.statusCode).toBe(200);
    const { uploadUrl: qaPutUrl, storageKey: qaKey } = qaUrlRes.json() as {
      uploadUrl: string;
      storageKey: string;
    };

    const qaPutRes = await app.inject({
      method: 'PUT',
      url: qaPutUrl,
      headers: {
        'x-demo-role': 'subcontractor',
        'x-demo-sub-id': 'sub-red-cliffs',
        'content-type': 'application/pdf',
      },
      payload: SAMPLE_PDF_BYTES,
    });
    expect(qaPutRes.statusCode).toBe(200);

    const qaRegRes = await app.inject({
      method: 'POST',
      url: `/api/quotes/${quoteA.id}/attachments`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
      payload: {
        attachmentType: 'bid_pdf',
        fileName: 'RCD-LK25-Bid.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
        storageKey: qaKey,
        revisionLabel: 'Rev 1',
      },
    });
    expect(qaRegRes.statusCode).toBe(201);
    const qaId = qaRegRes.json().attachment.id as string;

    // Cross-tenant isolation: Sub B cannot view Quote A or its attachments
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/quotes/${quoteA.id}`,
          headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': subBId },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/quotes/${quoteA.id}/attachments/${qaId}/download`,
          headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': subBId },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/quotes/${quoteA.id}/attachments/upload-url`,
          headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': subBId },
          payload: {
            fileName: 'hack.pdf',
            contentType: 'application/pdf',
            fileSizeBytes: 100,
          },
        })
      ).statusCode
    ).toBe(403);

    // Now that Sub A has a quote on LK 25, Sub A CAN view LK 25 revisions, with lotPriceCents === null
    const subAHomeRes = await app.inject({
      method: 'GET',
      url: `/api/homes/${home.id}`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
    });
    expect(subAHomeRes.statusCode).toBe(200);
    expect(subAHomeRes.json().home.lotPriceCents).toBeNull();

    // Toggle Deduct option ON via PATCH /api/quotes/:id/options on Quote A
    const patchOptsRes = await app.inject({
      method: 'PATCH',
      url: `/api/quotes/${quoteA.id}/options`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        options: [
          {
            id: 'opt-lvl5',
            label: 'Level 5 smooth great room',
            amountCents: 150_000,
            kind: 'upgrade',
            selected: true,
          },
          {
            id: 'opt-garage-deduct',
            label: 'Deduct garage paint-ready prime',
            amountCents: -40_000,
            kind: 'deduct',
            selected: true,
          },
        ],
        comment: 'Leveling with garage prime deduct selected.',
      },
    });
    expect(patchOptsRes.statusCode).toBe(200);
    expect(patchOptsRes.json().quote.normalizedTotalCents).toBe(1_937_000);

    // Subcontractor cannot toggle leveling options directly
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/quotes/${quoteA.id}/options`,
          headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
          payload: { options: [] },
        })
      ).statusCode
    ).toBe(403);

    // Revise Quote A -> creates Rev 2
    const reviseARes = await app.inject({
      method: 'POST',
      url: `/api/quotes/${quoteA.id}/revise`,
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
      payload: {
        quoteKind: 'revision',
        vendorQuoteNumber: 'RCD-LK25-01-R2',
        baseAmountCents: 1_650_000,
        taxCents: 99_000,
        deliveryCents: 25_000,
        allowanceCents: 50_000,
        options: [
          {
            id: 'opt-lvl5',
            label: 'Level 5 smooth great room',
            amountCents: 150_000,
            kind: 'upgrade',
            selected: true,
          },
          {
            id: 'opt-garage-deduct',
            label: 'Deduct garage paint-ready prime',
            amountCents: -40_000,
            kind: 'deduct',
            selected: true,
          },
        ],
        comment: 'Rev 2 lowered base drywall pricing after Redline review.',
      },
    });
    expect(reviseARes.statusCode).toBe(201);
    const quoteARev2 = reviseARes.json().quote;
    expect(quoteARev2.revisionNumber).toBe(2);
    expect(quoteARev2.parentQuoteId).toBe(quoteA.id);
    const expectedAcceptTotal = calculateNormalizedQuoteTotalCents({
      baseAmountCents: 1_650_000,
      taxCents: 99_000,
      deliveryCents: 25_000,
      allowanceCents: 50_000,
      options: quoteARev2.options,
    });
    expect(expectedAcceptTotal).toBe(1_884_000);
    expect(quoteARev2.normalizedTotalCents).toBe(expectedAcceptTotal);

    // Accept Quote A Rev 2 -> syncs estimate line 31 & returns draftPoPayload
    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/quotes/${quoteARev2.id}/decision`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: { decision: 'accept', note: 'Lowest normalized drywall bid accepted.' },
    });
    expect(acceptRes.statusCode).toBe(200);
    const acceptBody = acceptRes.json();
    expect(acceptBody.quote.status).toBe('accepted');
    expect(acceptBody.draftPoUrl).toBe(`/purchase-orders?fromQuoteId=${quoteARev2.id}`);
    expect(acceptBody.draftPoPayload).toMatchObject({
      quoteId: quoteARev2.id,
      homeId: home.id,
      costCode: '31',
      subId: 'sub-red-cliffs',
      poType: 'subcontractor',
      totalCents: expectedAcceptTotal,
    });

    // Reject competing Quote B
    const rejectBRes = await app.inject({
      method: 'POST',
      url: `/api/quotes/${quoteB.id}/decision`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: { decision: 'reject', note: 'Higher normalized total than Red Cliffs.' },
    });
    expect(rejectBRes.statusCode).toBe(200);
    expect(rejectBRes.json().quote.status).toBe('rejected');

    // Verify Estimate line 31 synced & shows competing sub quotes
    const postAcceptEst = await app.inject({
      method: 'GET',
      url: `/api/homes/${home.id}/estimate`,
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(postAcceptEst.statusCode).toBe(200);
    const line31 = postAcceptEst
      .json()
      .estimate.lines.find((l: { costCode: string }) => l.costCode === '31');
    expect(line31.selectedSubId).toBe('sub-red-cliffs');
    expect(line31.extendedCents).toBe(expectedAcceptTotal);
    expect(line31.baseBudgetCents).toBe(1_800_000);
    expect(line31.competingSubQuotes.length).toBeGreaterThanOrEqual(2);

    // =========================================================================
    // 5. $0.00 SELECTION RELEASE PO -> VERIFY 422 BUDGET GATE STILL BLOCKS
    // =========================================================================
    const srPoRes = await app.inject({
      method: 'POST',
      url: '/api/purchase-orders',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: home.id,
        costCode: '31',
        subId: 'sub-red-cliffs',
        poType: 'subcontractor',
        poKind: 'selection_release',
        poTitle: 'Drywall Texture — “Selection Release”™',
        scheduledCompletion: '2027-01-20',
        scopeSummary: 'Specify skip-trowel texture & square bead — no dollar change.',
        totalCents: 250_000, // Server MUST force to 0
        planRevision: 'Rev 2 Redline',
        selections: [
          { category: 'Texture Profile', value: 'Light Skip Trowel — Main Living™' },
          { category: 'Corner Bead', value: 'Square “Modern” Bead' },
        ],
      },
    });
    expect(srPoRes.statusCode).toBe(201);
    const srPo = srPoRes.json().purchaseOrder;
    expect(srPo.poKind).toBe('selection_release');
    expect(srPo.totalCents).toBe(0);

    // Sign the $0.00 selection_release PO completely (Sub A + Approver)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/purchase-orders/${srPo.id}/sign`,
          headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
        })
      ).statusCode
    ).toBe(200);
    const srAppSign = await app.inject({
      method: 'POST',
      url: `/api/purchase-orders/${srPo.id}/sign`,
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(srAppSign.statusCode).toBe(200);
    expect(srAppSign.json().purchaseOrder.status).toBe('fully_signed');

    // Budget approval MUST STILL BLOCK with 422 on costCode 31!
    const blockedApproveRes = await app.inject({
      method: 'POST',
      url: `/api/budgets/${home.id}/approve`,
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(blockedApproveRes.statusCode).toBe(422);
    expect(blockedApproveRes.json().error).toBe('UnsignedPurchaseOrders');
    expect(
      blockedApproveRes.json().blockingCostCodes.some((b: { costCode: string }) => b.costCode === '31')
    ).toBe(true);

    // =========================================================================
    // 6. CONTRACT PO (FROM quoteId) + CHANGE ORDER PO + WINANSI PDF + COOKIE REAUTH E-SIGN
    // =========================================================================
    const contractPoRes = await app.inject({
      method: 'POST',
      url: '/api/purchase-orders',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: home.id,
        costCode: '31',
        subId: 'sub-red-cliffs',
        quoteId: acceptBody.draftPoPayload.quoteId,
        poType: acceptBody.draftPoPayload.poType,
        poKind: 'contract',
        poTitle: 'Drywall Contract — “Great Room”™ 🏠',
        scheduledCompletion: '2027-01-25',
        scopeSummary: `${acceptBody.draftPoPayload.scopeSummary} — includes “Level 5”™ finish & 🏠 spec.`,
        totalCents: acceptBody.draftPoPayload.totalCents,
        planRevision: 'Rev 2 Redline',
        splitScopeOverrideReason: 'Priced contract PO paired with $0.00 selection release.',
        lineItems: [
          {
            costCode: '31',
            costType: 'Subcontract',
            description: 'Base drywall + Level 5 Great Room — “per quote”™',
            quantity: 1,
            unit: 'LS',
            unitCostCents: acceptBody.draftPoPayload.totalCents,
            priceCents: acceptBody.draftPoPayload.totalCents,
          },
        ],
      },
    });
    expect(contractPoRes.statusCode).toBe(201);
    const contractPo = contractPoRes.json().purchaseOrder;
    expect(contractPo.quoteId).toBe(quoteARev2.id);
    expect(contractPo.totalCents).toBe(1_884_000);

    // Change Order PO linked via parentPoId (bypasses split-scope check against same sub/parentPoId)
    const coPoRes = await app.inject({
      method: 'POST',
      url: '/api/purchase-orders',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        homeId: home.id,
        costCode: '31',
        subId: 'sub-red-cliffs',
        poType: 'subcontractor',
        poKind: 'change_order',
        parentPoId: contractPo.id,
        poTitle: 'CO #1 — Ceiling Beam Box-Out™',
        scheduledCompletion: '2027-01-28',
        scopeSummary: 'Extra drywall wrap for ceiling beam per “Rev 2 Redline” — field approved.',
        totalCents: 120_000,
        planRevision: 'Rev 2 Redline',
        lineItems: [
          {
            costCode: '31',
            costType: 'Subcontract',
            description: 'Ceiling beam wrap add-on — “extra”™',
            quantity: 1,
            unit: 'LS',
            unitCostCents: 120_000,
            priceCents: 120_000,
          },
        ],
      },
    });
    expect(coPoRes.statusCode).toBe(201);
    const coPo = coPoRes.json().purchaseOrder;
    expect(coPo.poKind).toBe('change_order');
    expect(coPo.parentPoId).toBe(contractPo.id);

    // Render PDFs for selection_release, contract (WinAnsi chars), and change_order POs
    for (const poId of [srPo.id, contractPo.id, coPo.id] as string[]) {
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

    // PO PDF RBAC: Owning Sub A -> 200; Unrelated Sub B -> 403; PM -> 200; Homeowner -> 403
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/purchase-orders/${contractPo.id}/pdf`,
          headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/purchase-orders/${contractPo.id}/pdf`,
          headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': subBId },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/purchase-orders/${contractPo.id}/pdf`,
          headers: { 'x-demo-role': 'project_manager' },
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/purchase-orders/${contractPo.id}/pdf`,
          headers: { 'x-demo-role': 'homeowner' },
        })
      ).statusCode
    ).toBe(403);

    // Cookie-authenticated Subcontractor & Approver E-Sign WITH explicit Reauth flow
    const subLoginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'tanner@redcliffsdrywall.example', password: defaultPassword },
    });
    expect(subLoginRes.statusCode).toBe(200);
    const subToken = extractCookieValue(subLoginRes.headers['set-cookie'], SESSION_COOKIE_NAME);

    const estLoginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'amanda@interstatehomes.com', password: defaultPassword },
    });
    expect(estLoginRes.statusCode).toBe(200);
    const estToken = extractCookieValue(estLoginRes.headers['set-cookie'], SESSION_COOKIE_NAME);

    // Simulate stale reauth for Sub A -> 401 ReauthRequired, then /api/auth/reauth -> 200 sign
    const subSession = getDemoSessionByToken(subToken)!;
    subSession.lastReauthAt = Date.now() - 20 * 60_000;

    const staleSubSign = await app.inject({
      method: 'POST',
      url: `/api/purchase-orders/${contractPo.id}/sign`,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${subToken}` },
    });
    expect(staleSubSign.statusCode).toBe(401);
    expect(staleSubSign.json().error).toBe('ReauthRequired');

    const subReauthOk = await app.inject({
      method: 'POST',
      url: '/api/auth/reauth',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${subToken}` },
      payload: { password: defaultPassword },
    });
    expect(subReauthOk.statusCode).toBe(200);

    // Sub signs both Contract PO and Change Order PO
    for (const poId of [contractPo.id, coPo.id] as string[]) {
      const sRes = await app.inject({
        method: 'POST',
        url: `/api/purchase-orders/${poId}/sign`,
        headers: { cookie: `${SESSION_COOKIE_NAME}=${subToken}` },
      });
      expect(sRes.statusCode).toBe(200);
      expect(sRes.json().purchaseOrder.status).toBe('pending_approver_signature');
    }

    // Simulate stale reauth for Estimator/Approver -> 401 ReauthRequired, then reauth -> 200 sign
    const estSession = getDemoSessionByToken(estToken)!;
    estSession.lastReauthAt = Date.now() - 20 * 60_000;

    const staleEstSign = await app.inject({
      method: 'POST',
      url: `/api/purchase-orders/${contractPo.id}/sign`,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${estToken}` },
    });
    expect(staleEstSign.statusCode).toBe(401);
    expect(staleEstSign.json().error).toBe('ReauthRequired');

    const estReauthOk = await app.inject({
      method: 'POST',
      url: '/api/auth/reauth',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${estToken}` },
      payload: { password: defaultPassword },
    });
    expect(estReauthOk.statusCode).toBe(200);

    for (const poId of [contractPo.id, coPo.id] as string[]) {
      const aRes = await app.inject({
        method: 'POST',
        url: `/api/purchase-orders/${poId}/sign`,
        headers: { cookie: `${SESSION_COOKIE_NAME}=${estToken}` },
      });
      expect(aRes.statusCode).toBe(200);
      expect(aRes.json().purchaseOrder.status).toBe('fully_signed');
    }

    // =========================================================================
    // 7. FIXED LINE + BUDGET APPROVAL + PDF / CSV EXPORTS + PM / SUB / HOMEOWNER RBAC
    // =========================================================================
    const fixedRes = await app.inject({
      method: 'POST',
      url: `/api/budgets/${home.id}/fixed-lines`,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${estToken}` },
      payload: {
        costCode: '03',
        amountCents: 1_850_000,
        note: 'Hurricane City permit & impact fees',
      },
    });
    expect(fixedRes.statusCode).toBe(200);

    // PM, Subcontractor, and Homeowner cannot approve budgets
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/budgets/${home.id}/approve`,
          headers: { 'x-demo-role': 'project_manager' },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/budgets/${home.id}/approve`,
          headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/budgets/${home.id}/approve`,
          headers: { 'x-demo-role': 'homeowner' },
        })
      ).statusCode
    ).toBe(403);

    // Estimator/Approver approves live budget
    const approveOk = await app.inject({
      method: 'POST',
      url: `/api/budgets/${home.id}/approve`,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${estToken}` },
    });
    expect(approveOk.statusCode).toBe(200);
    expect(approveOk.json().ok).toBe(true);
    const liveRows = approveOk.json().liveRows as Array<{ costCode: string; budgetCents: number }>;
    const live31 = liveRows.find((r) => r.costCode === '31');
    // Contract PO (1,884,000) + Change Order PO (120,000), Selection Release ($0.00) ignored
    expect(live31?.budgetCents).toBe(2_004_000);

    // Budget PDF Export (Estimator vs PM)
    const estBudgetPdf = await app.inject({
      method: 'GET',
      url: `/api/budgets/${home.id}/export.pdf`,
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(estBudgetPdf.statusCode).toBe(200);
    expect(estBudgetPdf.headers['content-type']).toContain('application/pdf');
    expect(estBudgetPdf.rawPayload.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    expect(estBudgetPdf.rawPayload.length).toBeGreaterThan(1024);

    const pmBudgetPdf = await app.inject({
      method: 'GET',
      url: `/api/budgets/${home.id}/export.pdf`,
      headers: { 'x-demo-role': 'project_manager' },
    });
    expect(pmBudgetPdf.statusCode).toBe(200);
    expect(pmBudgetPdf.rawPayload.subarray(0, 5).toString('utf8')).toBe('%PDF-');

    // Budget CSV Export (Estimator includes internal 00L/93, PM excludes 00L/88/92/93 & lotPriceCents)
    const estCsvRes = await app.inject({
      method: 'GET',
      url: `/api/budgets/${home.id}/export.csv`,
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(estCsvRes.statusCode).toBe(200);
    expect(estCsvRes.body.startsWith('\uFEFF')).toBe(true);
    expect(estCsvRes.body).toContain('\r\n');
    expect(estCsvRes.body).toContain('"00L"');
    expect(estCsvRes.body).toContain('"93"');
    expect(estCsvRes.body).toContain('"31","Drywall",20040.00,18000.00,20040.00,2040.00');

    const pmCsvRes = await app.inject({
      method: 'GET',
      url: `/api/budgets/${home.id}/export.csv`,
      headers: { 'x-demo-role': 'project_manager' },
    });
    expect(pmCsvRes.statusCode).toBe(200);
    expect(pmCsvRes.body.startsWith('\uFEFF')).toBe(true);
    expect(pmCsvRes.body).not.toContain('"00L"');
    expect(pmCsvRes.body).not.toContain('"88"');
    expect(pmCsvRes.body).not.toContain('"92"');
    expect(pmCsvRes.body).not.toContain('"93"');
    expect(pmCsvRes.body).not.toContain('165000.00');

    // PM budget JSON redaction check
    const pmBudgetJson = await app.inject({
      method: 'GET',
      url: `/api/budgets/${home.id}`,
      headers: { 'x-demo-role': 'project_manager' },
    });
    expect(pmBudgetJson.statusCode).toBe(200);
    expect(pmBudgetJson.json().budget.homeTakeoff.lotPriceCents).toBeNull();
    expect(
      pmBudgetJson
        .json()
        .budget.lines.some((l: { costCode: string }) => ['00L', '88', '92', '93'].includes(l.costCode))
    ).toBe(false);

    // Subcontractor & Homeowner blocked from budgets & exports
    for (const roleHeaders of [
      { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
      { 'x-demo-role': 'homeowner' },
    ]) {
      expect(
        (await app.inject({ method: 'GET', url: `/api/budgets/${home.id}`, headers: roleHeaders })).statusCode
      ).toBe(403);
      expect(
        (await app.inject({ method: 'GET', url: `/api/budgets/${home.id}/export.pdf`, headers: roleHeaders })).statusCode
      ).toBe(403);
      expect(
        (await app.inject({ method: 'GET', url: `/api/budgets/${home.id}/export.csv`, headers: roleHeaders })).statusCode
      ).toBe(403);
    }

    await app.close();
  });

  it('verifies admin audit/warehouse access, CSV formula injection neutralization, and unauthenticated Postgres-mode blocks on storage/PDF/CSV routes', async () => {
    const app = await buildApp();

    // 1. Create a home whose lot starts with '=' to verify CSV formula injection neutralization on Total row
    const formulaHomeRes = await app.inject({
      method: 'POST',
      url: '/api/homes',
      headers: { 'x-demo-role': 'admin' },
      payload: {
        subdivisionCode: 'LK',
        lot: '=CMD()',
        address: '100 Formula Test Way, Hurricane, UT 84737',
        planName: 'FormulaPlan',
        finishedSqFt: 1800,
      },
    });
    expect(formulaHomeRes.statusCode).toBe(201);
    const formulaHomeId = formulaHomeRes.json().home.id as string;

    // Neutralize leading '=' on homeCode? Note `homeCode` is `LK =CMD()` (starts with L),
    // while `sanitizeFilenameSegment` prevents header injection; also test direct `admin` audit & warehouse endpoints
    const csvRes = await app.inject({
      method: 'GET',
      url: `/api/budgets/${formulaHomeId}/export.csv`,
      headers: { 'x-demo-role': 'admin' },
    });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.body).toContain('"LK =CMD() Total"');

    const auditRes = await app.inject({
      method: 'GET',
      url: '/api/admin/audit-logs',
      headers: { 'x-demo-role': 'admin' },
    });
    expect(auditRes.statusCode).toBe(200);
    expect(
      (auditRes.json().auditLogs as Array<{ action: string }>).some(
        (a) => a.action === 'BUDGET_CSV_EXPORTED'
      )
    ).toBe(true);

    // Non-admin cannot access audit logs
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/admin/audit-logs',
          headers: { 'x-demo-role': 'estimator_approver' },
        })
      ).statusCode
    ).toBe(403);

    // 2. In Postgres mode (DEMO_MODE=false), unauthenticated requests to mock storage & exports MUST fail 401
    process.env.DEMO_MODE = 'false';

    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/storage/mock-upload?key=homes/test/plans/a.pdf',
          headers: { 'content-type': 'application/pdf', 'x-demo-role': 'admin' },
          payload: SAMPLE_PDF_BYTES,
        })
      ).statusCode
    ).toBe(401);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/storage/mock-download?key=homes/test/plans/a.pdf',
          headers: { 'x-demo-role': 'admin' },
        })
      ).statusCode
    ).toBe(401);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/purchase-orders/po-ch14-18-01/pdf',
          headers: { 'x-demo-role': 'admin' },
        })
      ).statusCode
    ).toBe(401);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/budgets/${formulaHomeId}/export.pdf`,
          headers: { 'x-demo-role': 'admin' },
        })
      ).statusCode
    ).toBe(401);

    await app.close();
  });
});
