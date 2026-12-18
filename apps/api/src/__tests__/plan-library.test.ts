import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { demoStore } from '../data/demo-store.js';
import { resetDemoAuthState } from '../security/auth-plugin.js';
import { mockBufferStore } from '../services/storage.js';

const SAMPLE_PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
  'utf8'
);

function snapshotEstimates() {
  return Array.from(demoStore.estimates.entries()).map(([k, v]) => [k, structuredClone(v)] as const);
}

describe('Plan Library, AI Extraction & Intake Attachment API', () => {
  const origDemoMode = process.env.DEMO_MODE;
  const origDbUrl = process.env.DATABASE_URL;

  const initialPlanLibrary = structuredClone(demoStore.planLibrary);
  const initialHomes = structuredClone(demoStore.homes);
  const initialRevisions = structuredClone(demoStore.homePlanRevisions);
  const initialEstimates = snapshotEstimates();
  const initialAuditLogs = structuredClone(demoStore.auditLogs);

  beforeEach(() => {
    process.env.DEMO_MODE = 'true';
    delete process.env.DATABASE_URL;
    resetDemoAuthState();
    mockBufferStore.clear();

    demoStore.planLibrary.splice(0, demoStore.planLibrary.length, ...structuredClone(initialPlanLibrary));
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

  it('lists starter plans for internal roles and rejects subcontractor/homeowner with 403', async () => {
    const app = await buildApp();

    const adminRes = await app.inject({
      method: 'GET',
      url: '/api/plan-library',
      headers: { 'x-demo-role': 'admin' },
    });
    expect(adminRes.statusCode).toBe(200);
    const planNames = (adminRes.json().plans as Array<{ planName: string }>).map((p) => p.planName);
    expect(planNames).toContain('Watchman');
    expect(planNames).toContain('Zion 2450');

    const pmRes = await app.inject({
      method: 'GET',
      url: '/api/plan-library',
      headers: { 'x-demo-role': 'project_manager' },
    });
    expect(pmRes.statusCode).toBe(200);

    const subRes = await app.inject({
      method: 'GET',
      url: '/api/plan-library',
      headers: { 'x-demo-role': 'subcontractor', 'x-demo-sub-id': 'sub-red-cliffs' },
    });
    expect(subRes.statusCode).toBe(403);

    const homeownerRes = await app.inject({
      method: 'GET',
      url: '/api/plan-library',
      headers: { 'x-demo-role': 'homeowner' },
    });
    expect(homeownerRes.statusCode).toBe(403);

    await app.close();
  });

  it('creates, prevents case-insensitive duplicate (409), updates (PATCH), and archives (DELETE) plans', async () => {
    const app = await buildApp();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/plan-library',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        planName: 'Red Cliffs 2700',
        modelName: 'RC-2700',
        defaultElevation: 'Desert Modern',
        defaultGarageHanding: 'Left',
        baseFinishedSqFt: 2700,
        baseGarageSqFt: 820,
        porchSqFt: 160,
        rearPorchSqFt: 280,
        bedrooms: 4,
        baths: 3.5,
        stories: 1,
        plateHeightFt: 10,
        roofPitch: '5:12',
        exteriorFinishMix: 'Stucco + Stone',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdPlan = createRes.json().plan;
    expect(createdPlan.planName).toBe('Red Cliffs 2700');
    expect(createdPlan.hasMasterPlanFile).toBe(false);

    // Duplicate name (case-insensitive with surrounding whitespace) -> 409 DuplicatePlanName
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/plan-library',
      headers: { 'x-demo-role': 'admin' },
      payload: {
        planName: '  red cliffs 2700 ',
        baseFinishedSqFt: 2700,
      },
    });
    expect(dupRes.statusCode).toBe(409);
    expect(dupRes.json().error).toBe('DuplicatePlanName');

    // PATCH updates specs -> 200
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/plan-library/${createdPlan.id}`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        baseFinishedSqFt: 2740,
        roofPitch: '6:12',
        notes: 'Updated roof pitch & living sq ft.',
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().plan.baseFinishedSqFt).toBe(2740);
    expect(patchRes.json().plan.roofPitch).toBe('6:12');

    // Attach valid master plan PDF then ensure omitting masterPlanStorageKey still validates mutated attachment fields
    const attachMasterRes = await app.inject({
      method: 'PATCH',
      url: `/api/plan-library/${createdPlan.id}`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        masterPlanStorageKey: 'plan-library/master-rc-2700.pdf',
        masterPlanFileName: 'RC-2700-Master.pdf',
        masterPlanContentType: 'application/pdf',
        masterPlanFileSizeBytes: SAMPLE_PDF_BYTES.length,
      },
    });
    expect(attachMasterRes.statusCode).toBe(200);
    expect(attachMasterRes.json().plan.hasMasterPlanFile).toBe(true);

    const badMimePatchRes = await app.inject({
      method: 'PATCH',
      url: `/api/plan-library/${createdPlan.id}`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        masterPlanContentType: 'text/html',
      },
    });
    expect(badMimePatchRes.statusCode).toBe(400);
    expect(badMimePatchRes.json().error).toBe('UnsupportedMediaType');

    // Clear master plan attachment before checking NoMasterPlanAttached
    const clearMasterRes = await app.inject({
      method: 'PATCH',
      url: `/api/plan-library/${createdPlan.id}`,
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        masterPlanStorageKey: null,
        masterPlanFileName: null,
        masterPlanContentType: null,
        masterPlanFileSizeBytes: null,
      },
    });
    expect(clearMasterRes.statusCode).toBe(200);
    expect(clearMasterRes.json().plan.hasMasterPlanFile).toBe(false);

    // Master plan download when none attached -> 404 NoMasterPlanAttached
    const noMasterDl = await app.inject({
      method: 'GET',
      url: `/api/plan-library/${createdPlan.id}/master-plan/download`,
      headers: { 'x-demo-role': 'admin' },
    });
    expect(noMasterDl.statusCode).toBe(404);
    expect(noMasterDl.json().error).toBe('NoMasterPlanAttached');

    // DELETE soft-archives -> 200 and removes from GET
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/plan-library/${createdPlan.id}`,
      headers: { 'x-demo-role': 'admin' },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toEqual({ ok: true, id: createdPlan.id });

    const listAfterDel = await app.inject({
      method: 'GET',
      url: '/api/plan-library',
      headers: { 'x-demo-role': 'admin' },
    });
    expect(listAfterDel.statusCode).toBe(200);
    const ids = (listAfterDel.json().plans as Array<{ id: string }>).map((p) => p.id);
    expect(ids).not.toContain(createdPlan.id);

    await app.close();
  });

  it('supports upload-url -> mock PUT -> extract filename_fallback and rejects invalid storageKey/MIME', async () => {
    const app = await buildApp();

    // Disallowed MIME on upload-url -> 400
    const badMimeUploadUrl = await app.inject({
      method: 'POST',
      url: '/api/plan-library/upload-url',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        fileName: 'bad.exe',
        contentType: 'application/x-msdownload',
        fileSizeBytes: 1024,
        purpose: 'intake',
      },
    });
    expect(badMimeUploadUrl.statusCode).toBe(400);

    // Request valid intake upload URL
    const uploadUrlRes = await app.inject({
      method: 'POST',
      url: '/api/plan-library/upload-url',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        fileName: 'LK22 (Watchman) - Plans.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
        purpose: 'intake',
      },
    });
    expect(uploadUrlRes.statusCode).toBe(200);
    const { uploadUrl, storageKey } = uploadUrlRes.json() as {
      uploadUrl: string;
      storageKey: string;
    };
    expect(storageKey.startsWith('plan-intake/')).toBe(true);

    // Binary PUT upload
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

    // Extract specs -> filename_fallback matches Watchman
    const extractRes = await app.inject({
      method: 'POST',
      url: '/api/plan-library/extract',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        storageKey,
        fileName: 'LK22 (Watchman) - Plans.pdf',
        contentType: 'application/pdf',
      },
    });
    expect(extractRes.statusCode).toBe(200);
    const { extracted } = extractRes.json();
    expect(extracted.extractionSource).toBe('filename_fallback');
    expect(extracted.planName).toBe('Watchman');
    expect(extracted.modelName).toBe('Watchman');
    expect(extracted.notes.length).toBeGreaterThan(0);

    // Invalid storageKey prefix on extract -> 400
    const badPrefixExtract = await app.inject({
      method: 'POST',
      url: '/api/plan-library/extract',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        storageKey: 'homes/home-ch-14/plans/secret.pdf',
        fileName: 'secret.pdf',
        contentType: 'application/pdf',
      },
    });
    expect(badPrefixExtract.statusCode).toBe(400);
    expect(badPrefixExtract.json().error).toBe('InvalidStorageKey');

    // Disallowed MIME on extract -> 400
    const badMimeExtract = await app.inject({
      method: 'POST',
      url: '/api/plan-library/extract',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        storageKey,
        fileName: 'LK22 (Watchman) - Plans.pdf',
        contentType: 'text/html',
      },
    });
    expect(badMimeExtract.statusCode).toBe(400);

    // Oversized (>20 MB) object in storage -> 413 PayloadTooLarge before extraction
    const oversizedKey = 'plan-intake/oversized-plan.pdf';
    mockBufferStore.set(oversizedKey, {
      buffer: Buffer.alloc(20 * 1024 * 1024 + 1, 0x25),
      contentType: 'application/pdf',
    });
    const oversizedExtract = await app.inject({
      method: 'POST',
      url: '/api/plan-library/extract',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        storageKey: oversizedKey,
        fileName: 'Huge-Plan.pdf',
        contentType: 'application/pdf',
      },
    });
    expect(oversizedExtract.statusCode).toBe(413);
    expect(oversizedExtract.json().error).toBe('PayloadTooLarge');

    await app.close();
  });

  it('links planLibraryId + auto-creates initial home_plan_revisions on POST /api/homes and rejects invalid planLibraryId', async () => {
    const app = await buildApp();

    // Invalid planLibraryId -> 400
    const invalidPlanRes = await app.inject({
      method: 'POST',
      url: '/api/homes',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        subdivisionCode: 'LK',
        lot: '99',
        address: '999 W Lava Knolls Dr, Hurricane, UT 84737',
        planLibraryId: 'plan-does-not-exist',
        planName: 'Watchman',
        finishedSqFt: 1551,
      },
    });
    expect(invalidPlanRes.statusCode).toBe(400);
    expect(invalidPlanRes.json().error).toBe('InvalidPlanLibraryId');

    // Upload initial plan PDF via plan-library/upload-url (purpose: 'intake')
    const urlRes = await app.inject({
      method: 'POST',
      url: '/api/plan-library/upload-url',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        fileName: 'LK99-Watchman-Initial.pdf',
        contentType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF_BYTES.length,
        purpose: 'intake',
      },
    });
    expect(urlRes.statusCode).toBe(200);
    const { uploadUrl, storageKey } = urlRes.json() as { uploadUrl: string; storageKey: string };

    const putRes = await app.inject({
      method: 'PUT',
      url: uploadUrl,
      headers: { 'x-demo-role': 'estimator_approver', 'content-type': 'application/pdf' },
      payload: SAMPLE_PDF_BYTES,
    });
    expect(putRes.statusCode).toBe(200);

    // Create home with valid planLibraryId + initialPlanUpload
    const createHomeRes = await app.inject({
      method: 'POST',
      url: '/api/homes',
      headers: { 'x-demo-role': 'estimator_approver' },
      payload: {
        subdivisionCode: 'LK',
        lot: '99',
        address: '999 W Lava Knolls Dr, Hurricane, UT 84737',
        planLibraryId: 'plan-watchman',
        planName: 'Watchman',
        elevation: 'Traditional',
        garageHanding: 'Right',
        finishedSqFt: 1551,
        garageSqFt: 865,
        initialPlanUpload: {
          fileName: 'LK99-Watchman-Initial.pdf',
          contentType: 'application/pdf',
          fileSizeBytes: SAMPLE_PDF_BYTES.length,
          storageKey,
          fileType: 'plan_set',
          revisionLabel: 'Rev 1 (Intake)',
        },
      },
    });
    expect(createHomeRes.statusCode).toBe(201);
    const home = createHomeRes.json().home;
    expect(home.planLibraryId).toBe('plan-watchman');
    expect(home.planRevision).toBe('Rev 1 (Intake)');

    // Verify revision record was automatically created and is downloadable
    const revsRes = await app.inject({
      method: 'GET',
      url: `/api/homes/${home.id}/revisions`,
      headers: { 'x-demo-role': 'estimator_approver' },
    });
    expect(revsRes.statusCode).toBe(200);
    const revisions = revsRes.json().revisions as Array<{
      id: string;
      revisionLabel: string;
      fileType: string;
      storageKey: string;
    }>;
    expect(revisions).toHaveLength(1);
    expect(revisions[0]?.revisionLabel).toBe('Rev 1 (Intake)');
    expect(revisions[0]?.fileType).toBe('plan_set');
    expect(revisions[0]?.storageKey).toBe(storageKey);

    await app.close();
  });

  it('accepts expanded plan revision categories on POST /api/homes/:id/revisions', async () => {
    const app = await buildApp();
    const categories = [
      'engineering_calcs',
      'site_map',
      'truss_design',
      'soils_geotech',
      'other',
    ] as const;

    for (const fileType of categories) {
      const uploadUrlRes = await app.inject({
        method: 'POST',
        url: '/api/homes/home-ch-14/revisions/upload-url',
        headers: { 'x-demo-role': 'estimator_approver' },
        payload: {
          fileName: `CH14-${fileType}.pdf`,
          contentType: 'application/pdf',
          fileSizeBytes: SAMPLE_PDF_BYTES.length,
        },
      });
      expect(uploadUrlRes.statusCode).toBe(200);
      const { storageKey } = uploadUrlRes.json() as { storageKey: string };

      const createRevRes = await app.inject({
        method: 'POST',
        url: '/api/homes/home-ch-14/revisions',
        headers: { 'x-demo-role': 'estimator_approver' },
        payload: {
          revisionLabel: `Rev-${fileType}`,
          fileType,
          fileName: `CH14-${fileType}.pdf`,
          contentType: 'application/pdf',
          fileSizeBytes: SAMPLE_PDF_BYTES.length,
          storageKey,
          isRedline: false,
        },
      });
      expect(createRevRes.statusCode).toBe(201);
      expect(createRevRes.json().revision.fileType).toBe(fileType);
    }

    await app.close();
  });
});
