'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { BookmarkPlus, Eye, FolderOpen, Pencil } from 'lucide-react';
import {
  canAccess,
  HOME_PLAN_REVISION_FILE_TYPES,
  HOME_PLAN_REVISION_FILE_TYPE_LABELS,
  type ExtractedPlanSpecs,
  type HomePlanRevisionFileType,
  type HomeTakeoffMetrics,
  type PlanLibraryItemDTO,
} from '@interstate/shared';
import {
  apiFetch,
  downloadApiFile,
  formatCurrency,
  uploadFileToPresignedUrl,
} from '@/lib/api';
import { usePageContext } from '@/lib/page-context';
import { useRole } from '@/lib/role-context';
import {
  PlanLibraryModal,
  PlanQuickViewModal,
  type PlanQuickViewTarget,
} from '@/components/PlanLibraryModal';
import {
  PlanIntakeAssistant,
  type ExtractedFieldApplyKey,
  type InitialPlanUploadState,
} from '@/components/PlanIntakeAssistant';
import { SaveToPlanLibraryModal } from '@/components/SaveToPlanLibraryModal';

type GarageHanding = 'Left' | 'Right' | 'Detached' | 'N/A';

interface HomeItem {
  id: string;
  homeCode: string;
  subdivisionCode: string;
  subdivisionName: string;
  lot: string;
  address: string;
  planName: string;
  elevation: string;
  garageHanding: string;
  finishedSqFt: number;
  garageSqFt: number;
  bedrooms: number;
  baths: number;
  stories: number;
  plateHeightFt?: number;
  roofPitch: string;
  exteriorFinishMix: string;
  modelName: string | null;
  parcelNumber: string | null;
  zoning: string | null;
  lotAreaSqFt: number | null;
  lotPriceCents: number | null;
  porchSqFt: number | null;
  rearPorchSqFt: number | null;
  takeoffMetrics: HomeTakeoffMetrics | null;
  stage: string;
  planRevision: string;
  planLibraryId?: string | null;
  soldAmountCents: number | null;
}

interface HomePlanRevisionItem {
  id: string;
  homeId: string;
  revisionLabel: string;
  fileType: HomePlanRevisionFileType;
  fileName: string;
  contentType: string;
  fileSizeBytes: number;
  storageKey: string;
  isRedline: boolean;
  notes: string | null;
  uploadedBy: string | null;
  uploadedAt: string;
}

type TakeoffMetricKey = keyof HomeTakeoffMetrics;
type TakeoffFormValues = Record<TakeoffMetricKey, string>;

interface HomeFormState {
  subdivisionCode: string;
  lot: string;
  address: string;
  planName: string;
  elevation: string;
  garageHanding: GarageHanding;
  finishedSqFt: number;
  garageSqFt: number;
  bedrooms: number;
  baths: number;
  stories: number;
  plateHeightFt: number;
  roofPitch: string;
  exteriorFinishMix: string;
  modelName: string;
  parcelNumber: string;
  zoning: string;
  lotAreaSqFt: string;
  lotPriceDollars: string;
  porchSqFt: string;
  rearPorchSqFt: string;
  takeoffMetrics: TakeoffFormValues;
}

const TAKEOFF_METRIC_FIELDS: Array<{
  key: TakeoffMetricKey;
  label: string;
  unit: string;
}> = [
  { key: 'plumbingFixtures', label: 'Plumbing Fixtures', unit: 'ea' },
  { key: 'carpetSqFt', label: 'Carpet', unit: 'sq ft' },
  { key: 'lvpSqFt', label: 'LVP Flooring', unit: 'sq ft' },
  { key: 'floorTileSqFt', label: 'Floor Tile', unit: 'sq ft' },
  { key: 'kitchenCtopSqFt', label: 'Kitchen Countertop', unit: 'sq ft' },
  { key: 'kitchenSplashSqFt', label: 'Kitchen Backsplash', unit: 'sq ft' },
  { key: 'bathCtopSqFt', label: 'Bath Countertop', unit: 'sq ft' },
  { key: 'bathSplashSqFt', label: 'Bath Backsplash', unit: 'sq ft' },
  { key: 'concreteFlatworkSqFt', label: 'Concrete Flatwork', unit: 'sq ft' },
  { key: 'wallTileLf', label: 'Wall Tile', unit: 'lf' },
  { key: 'exteriorStoneSqFt', label: 'Exterior Stone', unit: 'sq ft' },
  { key: 'exteriorLf', label: 'Exterior Linear Ft', unit: 'lf' },
  { key: 'cabinetCount', label: 'Cabinet Count', unit: 'ea' },
];

const STAGE_PILLS: Record<string, { label: string; cls: string }> = {
  plan_intake: { label: 'Plan Intake', cls: 'bg-[#F4F4F1] text-[#3B3B38]' },
  estimating: { label: 'Estimating', cls: 'bg-[#DBEAFE] text-[#1E40AF]' },
  quotes_out: { label: 'Quotes Out', cls: 'bg-[#FEF3C7] text-[#8A5A00]' },
  pos_esign: { label: 'POs / E-Sign', cls: 'bg-[#FFEDD5] text-[#9A3412]' },
  live_budget: { label: 'Live Budget', cls: 'bg-[#DCFCE7] text-[#166534]' },
};

function emptyTakeoffFormValues(metrics?: HomeTakeoffMetrics | null): TakeoffFormValues {
  const result = {} as TakeoffFormValues;
  for (const field of TAKEOFF_METRIC_FIELDS) {
    const val = metrics?.[field.key];
    result[field.key] = val !== undefined && val !== null ? String(val) : '';
  }
  return result;
}

function createDefaultFormState(): HomeFormState {
  return {
    subdivisionCode: 'CH',
    lot: '',
    address: '',
    planName: 'Zion 2450',
    elevation: 'Modern Desert',
    garageHanding: 'Right',
    finishedSqFt: 2450,
    garageSqFt: 720,
    bedrooms: 4,
    baths: 3,
    stories: 1,
    plateHeightFt: 9,
    roofPitch: '5:12',
    exteriorFinishMix: 'Stucco + Stone',
    modelName: '',
    parcelNumber: '',
    zoning: '',
    lotAreaSqFt: '',
    lotPriceDollars: '',
    porchSqFt: '',
    rearPorchSqFt: '',
    takeoffMetrics: emptyTakeoffFormValues(),
  };
}

function formStateFromHome(h: HomeItem): HomeFormState {
  const validHanding: GarageHanding =
    h.garageHanding === 'Left' ||
    h.garageHanding === 'Right' ||
    h.garageHanding === 'Detached' ||
    h.garageHanding === 'N/A'
      ? h.garageHanding
      : 'Right';
  return {
    subdivisionCode: h.subdivisionCode,
    lot: h.lot,
    address: h.address,
    planName: h.planName,
    elevation: h.elevation,
    garageHanding: validHanding,
    finishedSqFt: h.finishedSqFt,
    garageSqFt: h.garageSqFt,
    bedrooms: h.bedrooms,
    baths: h.baths,
    stories: h.stories,
    plateHeightFt: h.plateHeightFt ?? 9,
    roofPitch: h.roofPitch,
    exteriorFinishMix: h.exteriorFinishMix,
    modelName: h.modelName ?? '',
    parcelNumber: h.parcelNumber ?? '',
    zoning: h.zoning ?? '',
    lotAreaSqFt: h.lotAreaSqFt !== null && h.lotAreaSqFt !== undefined ? String(h.lotAreaSqFt) : '',
    lotPriceDollars:
      h.lotPriceCents !== null && h.lotPriceCents !== undefined
        ? String(h.lotPriceCents / 100)
        : '',
    porchSqFt: h.porchSqFt !== null && h.porchSqFt !== undefined ? String(h.porchSqFt) : '',
    rearPorchSqFt:
      h.rearPorchSqFt !== null && h.rearPorchSqFt !== undefined ? String(h.rearPorchSqFt) : '',
    takeoffMetrics: emptyTakeoffFormValues(h.takeoffMetrics),
  };
}

function parseOptionalInt(val: string): number | undefined {
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return Math.round(num);
}

function parseOptionalNumber(val: string): number | undefined {
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return num;
}

function buildTakeoffMetricsPayload(
  values: TakeoffFormValues,
  includeEmptyObject: boolean
): HomeTakeoffMetrics | undefined {
  const metrics: HomeTakeoffMetrics = {};
  let count = 0;
  for (const field of TAKEOFF_METRIC_FIELDS) {
    const parsed = parseOptionalNumber(values[field.key]);
    if (parsed !== undefined) {
      metrics[field.key] = parsed;
      count += 1;
    }
  }
  if (count === 0 && !includeEmptyObject) return undefined;
  return metrics;
}

function countPopulatedTakeoffMetrics(metrics: HomeTakeoffMetrics | null | undefined): number {
  if (!metrics) return 0;
  let count = 0;
  for (const field of TAKEOFF_METRIC_FIELDS) {
    const val = metrics[field.key];
    if (val !== undefined && val !== null) count += 1;
  }
  return count;
}

function resolveRevisionMimeType(file: File): string {
  const normalized = file.type.split(';')[0]?.trim().toLowerCase();
  if (normalized) return normalized;
  const lowerName = file.name.toLowerCase();
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) return 'image/jpeg';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  return 'application/pdf';
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function HomeLk25FieldsSection({
  form,
  setForm,
  canViewInternalFinancials,
  takeoffExpanded,
  setTakeoffExpanded,
}: {
  form: HomeFormState;
  setForm: React.Dispatch<React.SetStateAction<HomeFormState>>;
  canViewInternalFinancials: boolean;
  takeoffExpanded: boolean;
  setTakeoffExpanded: React.Dispatch<React.SetStateAction<boolean>>;
}) {
  const populatedCount = TAKEOFF_METRIC_FIELDS.filter(
    (f) => form.takeoffMetrics[f.key].trim() !== ''
  ).length;

  return (
    <>
      <div className="md:col-span-3 pt-2 border-t border-[#E3E3DE]">
        <div className="text-[11px] font-display font-bold uppercase tracking-wider text-[#5F5F5A] mb-3">
          Lot, Parcel &amp; Porch Specs (LK 25)
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-semibold text-[#111111] mb-1">Model Name</label>
            <input
              placeholder="e.g. Zion 2450-MD"
              value={form.modelName}
              onChange={(e) => setForm((prev) => ({ ...prev, modelName: e.target.value }))}
              className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#111111] mb-1">Parcel Number</label>
            <input
              placeholder="e.g. HU-LK-0025"
              value={form.parcelNumber}
              onChange={(e) => setForm((prev) => ({ ...prev, parcelNumber: e.target.value }))}
              className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#111111] mb-1">Zoning</label>
            <input
              placeholder="e.g. R-1-10"
              value={form.zoning}
              onChange={(e) => setForm((prev) => ({ ...prev, zoning: e.target.value }))}
              className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#111111] mb-1">
              Lot Area (sq ft)
            </label>
            <input
              type="number"
              min={0}
              step={1}
              placeholder="e.g. 10500"
              value={form.lotAreaSqFt}
              onChange={(e) => setForm((prev) => ({ ...prev, lotAreaSqFt: e.target.value }))}
              className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#111111] mb-1">
              Porch / Rear Porch (sq ft)
            </label>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                min={0}
                step={1}
                aria-label="Front Porch Sq Ft"
                placeholder="Front"
                value={form.porchSqFt}
                onChange={(e) => setForm((prev) => ({ ...prev, porchSqFt: e.target.value }))}
                className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
              />
              <input
                type="number"
                min={0}
                step={1}
                aria-label="Rear Porch Sq Ft"
                placeholder="Rear"
                value={form.rearPorchSqFt}
                onChange={(e) => setForm((prev) => ({ ...prev, rearPorchSqFt: e.target.value }))}
                className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
              />
            </div>
          </div>
          {canViewInternalFinancials ? (
            <div>
              <label className="block text-xs font-semibold text-[#111111] mb-1">
                Lot Price (USD · Internal)
              </label>
              <input
                type="number"
                min={0}
                step="0.01"
                placeholder="e.g. 145000"
                value={form.lotPriceDollars}
                onChange={(e) => setForm((prev) => ({ ...prev, lotPriceDollars: e.target.value }))}
                className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
              />
            </div>
          ) : null}
        </div>
      </div>

      <div className="md:col-span-3 pt-2 border-t border-[#E3E3DE]">
        <button
          type="button"
          onClick={() => setTakeoffExpanded((v) => !v)}
          aria-expanded={takeoffExpanded}
          className="w-full min-h-[44px] flex items-center justify-between gap-2 px-3 py-2 rounded-md bg-[#F4F4F1] hover:bg-[#E3E3DE]/70 text-left transition-colors cursor-pointer"
        >
          <span className="text-xs font-display font-bold text-[#111111]">
            Takeoff Quantities (LK 25 Drivers, 13 fields)
            <span className="ml-2 font-sans font-normal text-[#5F5F5A] tabular-nums">
              ({populatedCount}/13 populated)
            </span>
          </span>
          <span className="text-xs font-semibold text-[#5F5F5A]">
            {takeoffExpanded ? 'Hide ▲' : 'Expand ▼'}
          </span>
        </button>

        {takeoffExpanded ? (
          <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 bg-[#F4F4F1]/50 border border-[#E3E3DE] rounded-md p-3">
            {TAKEOFF_METRIC_FIELDS.map((field) => (
              <div key={field.key}>
                <label className="block text-[11px] font-semibold text-[#3B3B38] mb-1">
                  {field.label}{' '}
                  <span className="text-[#5F5F5A] font-normal">({field.unit})</span>
                </label>
                <input
                  type="number"
                  min={0}
                  step="any"
                  aria-label={`${field.label} (${field.unit})`}
                  placeholder="0"
                  value={form.takeoffMetrics[field.key]}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setForm((prev) => ({
                      ...prev,
                      takeoffMetrics: {
                        ...prev.takeoffMetrics,
                        [field.key]: nextVal,
                      },
                    }));
                  }}
                  className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-1.5 text-base sm:text-sm text-[#111111] tabular-nums"
                />
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </>
  );
}

export default function HomesPage() {
  const { role, subCompanyId } = useRole();
  const [homes, setHomes] = useState<HomeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [planLibrary, setPlanLibrary] = useState<PlanLibraryItemDTO[]>([]);
  const [planLibraryLoading, setPlanLibraryLoading] = useState(false);
  const [showPlanLibraryModal, setShowPlanLibraryModal] = useState(false);
  const [selectedPlanLibraryId, setSelectedPlanLibraryId] = useState<string>('');
  const [initialPlanUpload, setInitialPlanUpload] = useState<InitialPlanUploadState | null>(null);
  const [quickViewTarget, setQuickViewTarget] = useState<PlanQuickViewTarget | null>(null);
  const [saveToPlanHome, setSaveToPlanHome] = useState<HomeItem | null>(null);
  const [showIntake, setShowIntake] = useState(false);
  const [intakeTakeoffExpanded, setIntakeTakeoffExpanded] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Edit modal state
  const [editingHome, setEditingHome] = useState<HomeItem | null>(null);
  const [editForm, setEditForm] = useState<HomeFormState>(createDefaultFormState);
  const [editTakeoffExpanded, setEditTakeoffExpanded] = useState(true);
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  // Plans & Redlines drawer state
  const [revisionsHome, setRevisionsHome] = useState<HomeItem | null>(null);
  const [revisions, setRevisions] = useState<HomePlanRevisionItem[]>([]);
  const [revisionsLoading, setRevisionsLoading] = useState(false);
  const [revisionsError, setRevisionsError] = useState<string | null>(null);
  const [revisionsNotice, setRevisionsNotice] = useState<{
    type: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [downloadingRevId, setDownloadingRevId] = useState<string | null>(null);
  const [revCategoryFilter, setRevCategoryFilter] = useState<'all' | HomePlanRevisionFileType>(
    'all'
  );
  const [editingRevId, setEditingRevId] = useState<string | null>(null);
  const [editRevLabel, setEditRevLabel] = useState('');
  const [editRevFileType, setEditRevFileType] = useState<HomePlanRevisionFileType>('plan_set');
  const [editRevIsRedline, setEditRevIsRedline] = useState(false);
  const [editRevNotes, setEditRevNotes] = useState('');
  const [savingRevEdit, setSavingRevEdit] = useState(false);

  // Upload revision form state
  const [revLabel, setRevLabel] = useState('');
  const [revFileType, setRevFileType] = useState<HomePlanRevisionFileType>('plan_set');
  const [revIsRedline, setRevIsRedline] = useState(false);
  const [revNotes, setRevNotes] = useState('');
  const [revFile, setRevFile] = useState<File | null>(null);
  const [revFileInputKey, setRevFileInputKey] = useState(0);
  const [uploadingRev, setUploadingRev] = useState(false);

  const canIntake = canAccess(role, 'plans:intake');
  const canReadPlanLibrary = canAccess(role, 'plans:intake') || canAccess(role, 'budgets:view');
  const canViewInternalFinancials = canAccess(role, 'financials:view_internal');
  const canBuildEstimates = canAccess(role, 'estimates:build');

  usePageContext({
    section: 'Homes & Plans',
    entityType: revisionsHome ? 'home_revisions' : editingHome ? 'home_edit' : 'home_list',
    entityId: revisionsHome?.id ?? editingHome?.id,
    entityLabel: revisionsHome
      ? `${revisionsHome.homeCode} Plans & Redlines`
      : editingHome
        ? `Edit ${editingHome.homeCode}`
        : showIntake
          ? 'Plan Intake Form'
          : `${homes.length} Homes`,
    summary: { homeCount: homes.length, intakeOpen: showIntake },
  });

  const [form, setForm] = useState<HomeFormState>(createDefaultFormState);

  const loadHomes = useCallback(
    async (isCancelled?: () => boolean) => {
      setLoading(true);
      setLoadError(null);
      try {
        const res = await apiFetch<{ homes: HomeItem[] }>('/api/homes', { role, subCompanyId });
        if (!isCancelled?.()) {
          setHomes(res.homes ?? []);
        }
      } catch (err: unknown) {
        if (!isCancelled?.()) {
          setLoadError(err instanceof Error ? err.message : 'Unable to load homes.');
        }
      } finally {
        if (!isCancelled?.()) setLoading(false);
      }
    },
    [role, subCompanyId]
  );

  const loadPlanLibrary = useCallback(
    async (isCancelled?: () => boolean) => {
      if (!canReadPlanLibrary) {
        if (!isCancelled?.()) {
          setPlanLibrary([]);
          setPlanLibraryLoading(false);
        }
        return;
      }
      setPlanLibraryLoading(true);
      try {
        const res = await apiFetch<{ plans: PlanLibraryItemDTO[] }>('/api/plan-library', {
          role,
          subCompanyId,
        });
        if (!isCancelled?.()) {
          setPlanLibrary(res.plans ?? []);
        }
      } catch {
        // Graceful fallback if plan library endpoint is unavailable
        if (!isCancelled?.()) {
          setPlanLibrary([]);
        }
      } finally {
        if (!isCancelled?.()) setPlanLibraryLoading(false);
      }
    },
    [canReadPlanLibrary, role, subCompanyId]
  );

  useEffect(() => {
    let cancelled = false;
    void loadHomes(() => cancelled);
    void loadPlanLibrary(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [loadHomes, loadPlanLibrary]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('intake') === '1' && canIntake) {
      setShowIntake(true);
    }
  }, [canIntake]);

  const loadRevisions = useCallback(
    async (homeId: string) => {
      setRevisionsLoading(true);
      setRevisionsError(null);
      try {
        const res = await apiFetch<{ revisions: HomePlanRevisionItem[] }>(
          `/api/homes/${homeId}/revisions`,
          { role, subCompanyId }
        );
        setRevisions(res.revisions ?? []);
      } catch (err: unknown) {
        setRevisionsError(err instanceof Error ? err.message : 'Unable to load revisions.');
      } finally {
        setRevisionsLoading(false);
      }
    },
    [role, subCompanyId]
  );

  const openRevisionsDrawer = (home: HomeItem) => {
    setRevisionsHome(home);
    setRevisions([]);
    setRevisionsNotice(null);
    setRevisionsError(null);
    setRevCategoryFilter('all');
    setEditingRevId(null);
    setRevLabel('');
    setRevFileType('plan_set');
    setRevIsRedline(false);
    setRevNotes('');
    setRevFile(null);
    setRevFileInputKey((k) => k + 1);
    void loadRevisions(home.id);
  };

  const startEditRevision = (rev: HomePlanRevisionItem) => {
    setEditingRevId(rev.id);
    setEditRevLabel(rev.revisionLabel);
    setEditRevFileType(rev.fileType);
    setEditRevIsRedline(rev.isRedline);
    setEditRevNotes(rev.notes ?? '');
    setRevisionsNotice(null);
  };

  const handleSaveRevisionEdit = async (e: React.FormEvent, rev: HomePlanRevisionItem) => {
    e.preventDefault();
    if (!revisionsHome) return;
    if (!editRevLabel.trim()) {
      setRevisionsNotice({ type: 'err', text: 'Revision label is required.' });
      return;
    }
    setSavingRevEdit(true);
    setRevisionsNotice(null);
    try {
      const res = await apiFetch<{ revision: HomePlanRevisionItem }>(
        `/api/homes/${revisionsHome.id}/revisions/${rev.id}`,
        {
          method: 'PATCH',
          role,
          subCompanyId,
          body: JSON.stringify({
            revisionLabel: editRevLabel.trim(),
            fileType: editRevFileType,
            isRedline: editRevIsRedline,
            notes: editRevNotes.trim() || null,
          }),
        }
      );
      setRevisions((prev) => prev.map((r) => (r.id === rev.id ? res.revision : r)));
      setEditingRevId(null);
      setRevisionsNotice({
        type: 'ok',
        text: `Updated "${res.revision.revisionLabel}" (${HOME_PLAN_REVISION_FILE_TYPE_LABELS[res.revision.fileType] ?? res.revision.fileType}).`,
      });
      await loadHomes();
    } catch (err: unknown) {
      setRevisionsNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to update revision metadata.',
      });
    } finally {
      setSavingRevEdit(false);
    }
  };

  const resetIntakeState = () => {
    setForm(createDefaultFormState());
    setSelectedPlanLibraryId('');
    setInitialPlanUpload(null);
    setIntakeTakeoffExpanded(false);
  };

  const applyPlanToIntake = (plan: PlanLibraryItemDTO) => {
    const validHanding: GarageHanding =
      plan.defaultGarageHanding === 'Left' ||
      plan.defaultGarageHanding === 'Right' ||
      plan.defaultGarageHanding === 'Detached' ||
      plan.defaultGarageHanding === 'N/A'
        ? plan.defaultGarageHanding
        : 'Right';
    setSelectedPlanLibraryId(plan.id);
    setForm((prev) => ({
      ...prev,
      planName: plan.planName,
      modelName: plan.modelName ?? '',
      elevation: plan.defaultElevation,
      garageHanding: validHanding,
      finishedSqFt: plan.baseFinishedSqFt,
      garageSqFt: plan.baseGarageSqFt,
      porchSqFt:
        plan.porchSqFt !== null && plan.porchSqFt !== undefined ? String(plan.porchSqFt) : '',
      rearPorchSqFt:
        plan.rearPorchSqFt !== null && plan.rearPorchSqFt !== undefined
          ? String(plan.rearPorchSqFt)
          : '',
      bedrooms: plan.bedrooms,
      baths: plan.baths,
      stories: plan.stories,
      plateHeightFt: plan.plateHeightFt ?? 9,
      roofPitch: plan.roofPitch,
      exteriorFinishMix: plan.exteriorFinishMix,
      takeoffMetrics: emptyTakeoffFormValues(plan.defaultTakeoffMetrics),
    }));
  };

  const handleSelectStandardPlan = (planId: string) => {
    setSelectedPlanLibraryId(planId);
    if (!planId || planId === 'custom') return;
    const matched = planLibrary.find((p) => p.id === planId);
    if (matched) {
      applyPlanToIntake(matched);
    }
  };

  const applyExtractedToIntake = (
    extracted: ExtractedPlanSpecs,
    onlyField?: ExtractedFieldApplyKey
  ) => {
    const shouldApply = (key: ExtractedFieldApplyKey) => !onlyField || onlyField === key;
    setForm((prev) => {
      const next = { ...prev };
      if (shouldApply('planName') && extracted.planName) {
        next.planName = extracted.planName;
      }
      if (shouldApply('modelName') && extracted.modelName) {
        next.modelName = extracted.modelName;
      }
      if (shouldApply('elevation') && extracted.elevation) {
        next.elevation = extracted.elevation;
      }
      if (
        shouldApply('garageHanding') &&
        (extracted.garageHanding === 'Left' ||
          extracted.garageHanding === 'Right' ||
          extracted.garageHanding === 'Detached' ||
          extracted.garageHanding === 'N/A')
      ) {
        next.garageHanding = extracted.garageHanding;
      }
      if (shouldApply('finishedSqFt') && extracted.finishedSqFt && extracted.finishedSqFt > 0) {
        next.finishedSqFt = Math.round(extracted.finishedSqFt);
      }
      if (
        shouldApply('garageSqFt') &&
        extracted.garageSqFt !== null &&
        extracted.garageSqFt !== undefined
      ) {
        next.garageSqFt = Math.round(extracted.garageSqFt);
      }
      if (
        shouldApply('porchSqFt') &&
        extracted.porchSqFt !== null &&
        extracted.porchSqFt !== undefined
      ) {
        next.porchSqFt = String(Math.round(extracted.porchSqFt));
      }
      if (
        shouldApply('rearPorchSqFt') &&
        extracted.rearPorchSqFt !== null &&
        extracted.rearPorchSqFt !== undefined
      ) {
        next.rearPorchSqFt = String(Math.round(extracted.rearPorchSqFt));
      }
      if (shouldApply('bedrooms') && extracted.bedrooms && extracted.bedrooms > 0) {
        next.bedrooms = Math.round(extracted.bedrooms);
      }
      if (shouldApply('baths') && extracted.baths && extracted.baths > 0) {
        next.baths = extracted.baths;
      }
      if (shouldApply('stories') && extracted.stories && extracted.stories > 0) {
        next.stories = Math.round(extracted.stories);
      }
      if (shouldApply('plateHeightFt') && extracted.plateHeightFt && extracted.plateHeightFt > 0) {
        next.plateHeightFt = extracted.plateHeightFt;
      }
      if (shouldApply('roofPitch') && extracted.roofPitch) {
        next.roofPitch = extracted.roofPitch;
      }
      if (shouldApply('exteriorFinishMix') && extracted.exteriorFinishMix) {
        next.exteriorFinishMix = extracted.exteriorFinishMix;
      }
      if (
        shouldApply('lotAreaSqFt') &&
        extracted.lotAreaSqFt !== null &&
        extracted.lotAreaSqFt !== undefined
      ) {
        next.lotAreaSqFt = String(Math.round(extracted.lotAreaSqFt));
      }
      if (shouldApply('parcelNumber') && extracted.parcelNumber) {
        next.parcelNumber = extracted.parcelNumber;
      }
      if (shouldApply('zoning') && extracted.zoning) {
        next.zoning = extracted.zoning;
      }
      if (shouldApply('takeoffMetrics') && extracted.takeoffMetrics) {
        const merged = { ...prev.takeoffMetrics };
        for (const field of TAKEOFF_METRIC_FIELDS) {
          const val = extracted.takeoffMetrics[field.key];
          if (val !== undefined && val !== null && Number.isFinite(val)) {
            merged[field.key] = String(val);
          }
        }
        next.takeoffMetrics = merged;
      }
      return next;
    });
    if (onlyField === 'takeoffMetrics' && extracted.takeoffMetrics) {
      setIntakeTakeoffExpanded(true);
    }
  };

  const handleRevFileChange = (file: File | null) => {
    setRevFile(file);
    if (!file) return;

    if (!revLabel.trim()) {
      const stem = file.name
        .replace(/\.[^/.]+$/, '')
        .replace(/[_]+/g, ' ')
        .trim()
        .slice(0, 60);
      if (stem) {
        setRevLabel(stem);
      }
    }

    const lower = file.name.toLowerCase();
    if (lower.includes('redline')) {
      setRevFileType('redlines');
      setRevIsRedline(true);
    } else if (lower.includes('calc')) {
      setRevFileType('engineering_calcs');
    } else if (lower.includes('truss')) {
      setRevFileType('truss_design');
    } else if (lower.includes('site') || lower.includes('plot')) {
      setRevFileType('site_map');
    } else if (lower.includes('soil') || lower.includes('geo')) {
      setRevFileType('soils_geotech');
    } else if (lower.includes('spec')) {
      setRevFileType('specs');
    } else if (lower.includes('select')) {
      setRevFileType('selections');
    } else if (lower.includes('eng')) {
      setRevFileType('engineering');
    }
  };

  const openEditModal = (home: HomeItem) => {
    setEditingHome(home);
    setEditForm(formStateFromHome(home));
    setEditError(null);
    setEditTakeoffExpanded(countPopulatedTakeoffMetrics(home.takeoffMetrics) > 0);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    try {
      const lotPriceDollars = parseOptionalNumber(form.lotPriceDollars);
      const payload = {
        subdivisionCode: form.subdivisionCode,
        lot: form.lot,
        address: form.address,
        planName: form.planName,
        elevation: form.elevation,
        garageHanding: form.garageHanding,
        finishedSqFt: form.finishedSqFt,
        garageSqFt: form.garageSqFt,
        bedrooms: form.bedrooms,
        baths: form.baths,
        stories: form.stories,
        plateHeightFt: form.plateHeightFt,
        roofPitch: form.roofPitch,
        exteriorFinishMix: form.exteriorFinishMix,
        planLibraryId:
          selectedPlanLibraryId && selectedPlanLibraryId !== 'custom'
            ? selectedPlanLibraryId
            : undefined,
        initialPlanUpload: initialPlanUpload
          ? {
              fileName: initialPlanUpload.fileName,
              contentType: initialPlanUpload.contentType,
              fileSizeBytes: initialPlanUpload.fileSizeBytes,
              storageKey: initialPlanUpload.storageKey,
              fileType: initialPlanUpload.fileType,
              revisionLabel: initialPlanUpload.revisionLabel.trim() || 'Initial Plan Set',
            }
          : null,
        modelName: form.modelName.trim() || undefined,
        parcelNumber: form.parcelNumber.trim() || undefined,
        zoning: form.zoning.trim() || undefined,
        lotAreaSqFt: parseOptionalInt(form.lotAreaSqFt),
        lotPriceCents:
          canViewInternalFinancials && lotPriceDollars !== undefined
            ? Math.round(lotPriceDollars * 100)
            : undefined,
        porchSqFt: parseOptionalInt(form.porchSqFt),
        rearPorchSqFt: parseOptionalInt(form.rearPorchSqFt),
        takeoffMetrics: buildTakeoffMetricsPayload(form.takeoffMetrics, false),
      };

      const res = await apiFetch<{ home: HomeItem }>('/api/homes', {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify(payload),
      });
      setFeedback({
        type: 'ok',
        text: `Created ${res.home.homeCode} and initialized all 81 estimate cost codes.`,
      });
      setShowIntake(false);
      resetIntakeState();
      await loadHomes();
    } catch (err: unknown) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to create home.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingHome) return;
    setEditSubmitting(true);
    setEditError(null);
    try {
      const lotPriceDollars = parseOptionalNumber(editForm.lotPriceDollars);
      const payload = {
        address: editForm.address,
        planName: editForm.planName,
        elevation: editForm.elevation,
        garageHanding: editForm.garageHanding,
        finishedSqFt: editForm.finishedSqFt,
        garageSqFt: editForm.garageSqFt,
        bedrooms: editForm.bedrooms,
        baths: editForm.baths,
        stories: editForm.stories,
        plateHeightFt: editForm.plateHeightFt,
        roofPitch: editForm.roofPitch,
        exteriorFinishMix: editForm.exteriorFinishMix,
        modelName: editForm.modelName.trim() || null,
        parcelNumber: editForm.parcelNumber.trim() || null,
        zoning: editForm.zoning.trim() || null,
        lotAreaSqFt: parseOptionalInt(editForm.lotAreaSqFt) ?? null,
        lotPriceCents: canViewInternalFinancials
          ? lotPriceDollars !== undefined
            ? Math.round(lotPriceDollars * 100)
            : null
          : undefined,
        porchSqFt: parseOptionalInt(editForm.porchSqFt) ?? null,
        rearPorchSqFt: parseOptionalInt(editForm.rearPorchSqFt) ?? null,
        takeoffMetrics: buildTakeoffMetricsPayload(editForm.takeoffMetrics, false) ?? null,
      };

      const res = await apiFetch<{ home: HomeItem }>(`/api/homes/${editingHome.id}`, {
        method: 'PATCH',
        role,
        subCompanyId,
        body: JSON.stringify(payload),
      });
      setFeedback({
        type: 'ok',
        text: `Updated ${res.home.homeCode} specs and takeoff drivers.`,
      });
      setEditingHome(null);
      await loadHomes();
    } catch (err: unknown) {
      setEditError(err instanceof Error ? err.message : 'Failed to update home.');
    } finally {
      setEditSubmitting(false);
    }
  };

  const handleUploadRevision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!revisionsHome) return;
    if (!revFile) {
      setRevisionsNotice({ type: 'err', text: 'Please select a PDF or image file to upload.' });
      return;
    }
    if (!revLabel.trim()) {
      setRevisionsNotice({ type: 'err', text: 'Revision label is required (e.g. Rev 3).' });
      return;
    }

    setUploadingRev(true);
    setRevisionsNotice(null);
    try {
      const uploadedRevisionLabel = revLabel.trim();
      const contentType = resolveRevisionMimeType(revFile);
      const uploadMeta = await apiFetch<{
        uploadUrl: string;
        storageKey: string;
        expiresIn: number;
      }>(`/api/homes/${revisionsHome.id}/revisions/upload-url`, {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify({
          fileName: revFile.name,
          contentType,
          fileSizeBytes: revFile.size,
        }),
      });

      await uploadFileToPresignedUrl(uploadMeta.uploadUrl, revFile, {
        contentType,
        role,
        subCompanyId,
      });

      await apiFetch<{ revision: HomePlanRevisionItem }>(
        `/api/homes/${revisionsHome.id}/revisions`,
        {
          method: 'POST',
          role,
          subCompanyId,
          body: JSON.stringify({
            revisionLabel: uploadedRevisionLabel,
            fileType: revFileType,
            fileName: revFile.name,
            contentType,
            fileSizeBytes: revFile.size,
            storageKey: uploadMeta.storageKey,
            isRedline: revIsRedline,
            notes: revNotes.trim() || undefined,
          }),
        }
      );

      setRevisionsNotice({
        type: 'ok',
        text: `Uploaded ${uploadedRevisionLabel} (${revFile.name}).`,
      });
      setRevisionsHome((prev) =>
        prev ? { ...prev, planRevision: uploadedRevisionLabel } : prev
      );
      setRevLabel('');
      setRevNotes('');
      setRevIsRedline(false);
      setRevFileType('plan_set');
      setRevFile(null);
      setRevFileInputKey((k) => k + 1);
      await Promise.all([loadRevisions(revisionsHome.id), loadHomes()]);
    } catch (err: unknown) {
      setRevisionsNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to upload plan revision.',
      });
    } finally {
      setUploadingRev(false);
    }
  };

  const handleDownloadRevision = async (rev: HomePlanRevisionItem) => {
    if (!revisionsHome) return;
    setDownloadingRevId(rev.id);
    setRevisionsNotice(null);
    try {
      const res = await apiFetch<{
        downloadUrl: string;
        fileName: string;
        contentType: string;
        expiresIn: number;
      }>(`/api/homes/${revisionsHome.id}/revisions/${rev.id}/download`, {
        role,
        subCompanyId,
      });

      if (res.downloadUrl.startsWith('/')) {
        await downloadApiFile(res.downloadUrl, res.fileName || rev.fileName, {
          role,
          subCompanyId,
        });
      } else {
        window.open(res.downloadUrl, '_blank', 'noopener,noreferrer');
      }
    } catch (err: unknown) {
      setRevisionsNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to download revision file.',
      });
    } finally {
      setDownloadingRevId(null);
    }
  };

  const getStagePill = (stage: string) =>
    STAGE_PILLS[stage] ?? {
      label: stage.replaceAll('_', ' '),
      cls: 'bg-[#F4F4F1] text-[#3B3B38]',
    };

  const desktopColCount = 5 + (canViewInternalFinancials ? 1 : 0);

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-display font-bold text-[#111111]">Homes &amp; Plan Intake</h1>
          <p className="text-xs text-[#5F5F5A] mt-0.5">
            Record subdivision, lot, parcel, LK 25 takeoff drivers, and plan/redline revisions.
          </p>
        </div>
        {canIntake ? (
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 w-full sm:w-auto">
            <button
              type="button"
              onClick={() => setShowPlanLibraryModal(true)}
              className="w-full sm:w-auto min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:bg-[#F4F4F1] transition-colors cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              <span>Standard Plans</span>
            </button>
            <button
              type="button"
              onClick={() => {
                if (showIntake) {
                  setShowIntake(false);
                  resetIntakeState();
                } else {
                  setShowIntake(true);
                }
              }}
              className="w-full sm:w-auto min-h-[44px] flex items-center justify-center px-4 py-2 rounded-md bg-[#FCAE1A] text-xs font-display font-bold text-[#111111] hover:bg-[#111111] hover:text-white active:bg-[#111111] active:text-white transition-colors cursor-pointer"
            >
              {showIntake ? 'Close Intake Form' : '+ New Plan Intake'}
            </button>
          </div>
        ) : null}
      </div>

      {feedback ? (
        <div
          role="status"
          className={`rounded-lg px-4 py-3 text-xs border break-words ${
            feedback.type === 'err'
              ? 'bg-[#FEF2F2] border-[#FECACA] text-[#991B1B]'
              : 'bg-[#DCFCE7] border-[#BBF7D0] text-[#166534]'
          }`}
        >
          {feedback.text}
        </div>
      ) : null}

      {loadError ? (
        <div className="bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] px-4 py-3 rounded-lg text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0 break-words">Unable to load homes: {loadError}</div>
          <button
            type="button"
            onClick={() => void loadHomes()}
            className="w-full sm:w-auto shrink-0 min-h-[44px] px-4 py-2 rounded-md border border-[#991B1B] bg-white text-xs font-display font-semibold text-[#991B1B] hover:bg-[#991B1B] hover:text-white transition-colors"
          >
            Retry
          </button>
        </div>
      ) : null}

      {showIntake && canIntake ? (
        <form
          onSubmit={handleSubmit}
          className="bg-white border border-[#E3E3DE] rounded-lg p-4 sm:p-5 grid grid-cols-1 md:grid-cols-3 gap-4"
        >
          <PlanIntakeAssistant
            plans={planLibrary}
            selectedPlanId={selectedPlanLibraryId}
            onSelectStandardPlan={handleSelectStandardPlan}
            onManagePlans={() => setShowPlanLibraryModal(true)}
            onViewMasterPdf={(plan) =>
              setQuickViewTarget({
                title: `${plan.planName} — Master Reference Plan`,
                subtitle: plan.modelName ?? plan.defaultElevation,
                badgeText: 'Master Plan',
                downloadEndpoint: `/api/plan-library/${plan.id}/master-plan/download`,
                fileName: plan.masterPlanFileName || `${plan.planName}.pdf`,
                contentType: plan.masterPlanContentType,
                fileSizeBytes: plan.masterPlanFileSizeBytes,
              })
            }
            initialPlanUpload={initialPlanUpload}
            onChangeInitialPlanUpload={setInitialPlanUpload}
            currentFormValues={{
              planName: form.planName,
              modelName: form.modelName,
              elevation: form.elevation,
              garageHanding: form.garageHanding,
              finishedSqFt: form.finishedSqFt,
              garageSqFt: form.garageSqFt,
              porchSqFt: form.porchSqFt,
              rearPorchSqFt: form.rearPorchSqFt,
              bedrooms: form.bedrooms,
              baths: form.baths,
              stories: form.stories,
              plateHeightFt: form.plateHeightFt,
              roofPitch: form.roofPitch,
              exteriorFinishMix: form.exteriorFinishMix,
              lotAreaSqFt: form.lotAreaSqFt,
              parcelNumber: form.parcelNumber,
              zoning: form.zoning,
              takeoffMetrics: form.takeoffMetrics,
            }}
            onApplyExtractedField={(fieldKey, extracted) =>
              applyExtractedToIntake(extracted, fieldKey)
            }
            onApplyAllExtracted={(extracted) => applyExtractedToIntake(extracted)}
            role={role}
            subCompanyId={subCompanyId}
          />
          <div>
            <label className="block text-xs font-semibold text-[#111111] mb-1">Subdivision</label>
            <select
              value={form.subdivisionCode}
              onChange={(e) => setForm({ ...form, subdivisionCode: e.target.value })}
              className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
            >
              <option value="CH">CH — Cottonwood Hollow</option>
              <option value="LK">LK — Lava Knolls</option>
              <option value="NS">NS — North Slope at Copper Rock</option>
              <option value="PS">PS — Park Side at Grandpa&apos;s Pond</option>
              <option value="ZV">ZV — Zion Vista</option>
              <option value="SH">SH — Sand Hollow</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#111111] mb-1">Lot Number</label>
            <input
              required
              placeholder="e.g. 25"
              value={form.lot}
              onChange={(e) => setForm({ ...form, lot: e.target.value })}
              className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#111111] mb-1">Street Address</label>
            <input
              required
              placeholder="e.g. 512 W Cottonwood Hollow Rd"
              value={form.address}
              onChange={(e) => setForm({ ...form, address: e.target.value })}
              className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#111111] mb-1">Plan Name (Library)</label>
            <input
              required
              value={form.planName}
              onChange={(e) => setForm({ ...form, planName: e.target.value })}
              className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#111111] mb-1">Elevation</label>
            <input
              required
              value={form.elevation}
              onChange={(e) => setForm({ ...form, elevation: e.target.value })}
              className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#111111] mb-1">Garage Handing</label>
            <select
              value={form.garageHanding}
              onChange={(e) =>
                setForm({ ...form, garageHanding: e.target.value as GarageHanding })
              }
              className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
            >
              <option value="Right">Right</option>
              <option value="Left">Left</option>
              <option value="Detached">Detached</option>
              <option value="N/A">N/A</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#111111] mb-1">
              Finished Sq Ft / Garage Sq Ft
            </label>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                min={1}
                required
                aria-label="Finished Sq Ft"
                value={form.finishedSqFt}
                onChange={(e) => setForm({ ...form, finishedSqFt: Number(e.target.value) })}
                className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
              />
              <input
                type="number"
                min={0}
                required
                aria-label="Garage Sq Ft"
                value={form.garageSqFt}
                onChange={(e) => setForm({ ...form, garageSqFt: Number(e.target.value) })}
                className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#111111] mb-1">
              Bedrooms / Baths / Stories
            </label>
            <div className="grid grid-cols-3 gap-2">
              <input
                type="number"
                min={1}
                step={1}
                required
                aria-label="Bedrooms"
                placeholder="Beds"
                value={form.bedrooms}
                onChange={(e) => setForm({ ...form, bedrooms: Number(e.target.value) })}
                className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-2.5 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
              />
              <input
                type="number"
                min={0.5}
                step={0.5}
                required
                aria-label="Baths"
                placeholder="Baths"
                value={form.baths}
                onChange={(e) => setForm({ ...form, baths: Number(e.target.value) })}
                className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-2.5 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
              />
              <input
                type="number"
                min={1}
                step={1}
                required
                aria-label="Stories"
                placeholder="Stories"
                value={form.stories}
                onChange={(e) => setForm({ ...form, stories: Number(e.target.value) })}
                className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-2.5 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#111111] mb-1">
              Plate Height (ft) / Roof Pitch
            </label>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                min={7}
                max={24}
                step={0.5}
                required
                aria-label="Plate Height (ft)"
                placeholder="9"
                value={form.plateHeightFt}
                onChange={(e) => setForm({ ...form, plateHeightFt: Number(e.target.value) })}
                className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
              />
              <input
                required
                aria-label="Roof Pitch"
                placeholder="e.g. 5:12"
                value={form.roofPitch}
                onChange={(e) => setForm({ ...form, roofPitch: e.target.value })}
                className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
              />
            </div>
          </div>
          <div className="md:col-span-3">
            <label className="block text-xs font-semibold text-[#111111] mb-1">
              Exterior Finish Mix
            </label>
            <input
              placeholder="e.g. Stucco + Stone + Board & Batten"
              value={form.exteriorFinishMix}
              onChange={(e) => setForm({ ...form, exteriorFinishMix: e.target.value })}
              className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
            />
          </div>

          <HomeLk25FieldsSection
            form={form}
            setForm={setForm}
            canViewInternalFinancials={canViewInternalFinancials}
            takeoffExpanded={intakeTakeoffExpanded}
            setTakeoffExpanded={setIntakeTakeoffExpanded}
          />

          <div className="md:col-span-3 flex flex-col-reverse sm:flex-row justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => {
                setShowIntake(false);
                resetIntakeState();
              }}
              className="w-full sm:w-auto min-h-[44px] px-4 py-2 rounded-md border border-[#E3E3DE] text-xs font-display font-semibold text-[#3B3B38] hover:bg-[#F4F4F1] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="w-full sm:w-auto min-h-[44px] flex items-center justify-center px-5 py-2.5 rounded-md bg-[#111111] text-white text-xs font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] disabled:opacity-60 transition-colors cursor-pointer"
            >
              {submitting ? 'Saving...' : 'Create Home & Start Estimate'}
            </button>
          </div>
        </form>
      ) : null}

      {loading ? (
        <div className="bg-white border border-[#E3E3DE] rounded-lg px-4 py-10 text-center text-xs text-[#5F5F5A]">
          Loading homes…
        </div>
      ) : (
        <>
          {/* Mobile Stacked Home Cards (<md) */}
          <div className="md:hidden space-y-3">
            {homes.map((h) => {
              const pill = getStagePill(h.stage);
              const takeoffCount = countPopulatedTakeoffMetrics(h.takeoffMetrics);
              return (
                <article
                  key={h.id}
                  className="bg-white border border-[#E3E3DE] rounded-lg p-4 space-y-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-baseline gap-2">
                        <h2 className="font-display font-bold text-base text-[#111111]">
                          {h.homeCode}
                        </h2>
                        <span className="text-xs text-[#5F5F5A]">{h.planRevision}</span>
                      </div>
                    </div>
                    <span
                      className={`shrink-0 inline-block text-[11px] font-semibold px-2.5 py-0.5 rounded-full ${pill.cls}`}
                    >
                      {pill.label}
                    </span>
                  </div>

                  <div className="space-y-1.5 text-xs">
                    <div>
                      <div className="font-semibold text-[#111111]">{h.subdivisionName}</div>
                      <div className="text-[#5F5F5A] break-words">{h.address}</div>
                      {h.parcelNumber || h.zoning || h.lotAreaSqFt ? (
                        <div className="text-[11px] text-[#5F5F5A] mt-0.5 tabular-nums">
                          {[
                            h.parcelNumber ? `Parcel ${h.parcelNumber}` : null,
                            h.zoning ? `Zone ${h.zoning}` : null,
                            h.lotAreaSqFt ? `${h.lotAreaSqFt.toLocaleString()} sf lot` : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                      ) : null}
                    </div>
                    <div className="pt-1 border-t border-[#E3E3DE]/80">
                      <div className="font-medium text-[#111111]">
                        {h.planName}
                        {h.modelName ? ` (${h.modelName})` : ''} · {h.elevation}{' '}
                        <span className="whitespace-nowrap">({h.garageHanding})</span>
                      </div>
                      <div className="text-[#5F5F5A] tabular-nums mt-0.5">
                        {h.finishedSqFt.toLocaleString()} sf + {h.garageSqFt.toLocaleString()} gar ·{' '}
                        {h.bedrooms}bd/{h.baths}ba · {h.stories}-story · {h.roofPitch}
                      </div>
                      {h.porchSqFt || h.rearPorchSqFt || takeoffCount > 0 ? (
                        <div className="text-[11px] text-[#5F5F5A] tabular-nums mt-0.5">
                          {[
                            h.porchSqFt ? `Porch ${h.porchSqFt} sf` : null,
                            h.rearPorchSqFt ? `Rear Porch ${h.rearPorchSqFt} sf` : null,
                            takeoffCount > 0 ? `${takeoffCount}/13 takeoff drivers` : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                      ) : null}
                      {h.exteriorFinishMix ? (
                        <div className="text-[#5F5F5A] mt-0.5">{h.exteriorFinishMix}</div>
                      ) : null}
                    </div>
                    {canViewInternalFinancials &&
                    (h.soldAmountCents !== null || h.lotPriceCents !== null) ? (
                      <div className="space-y-1 pt-1.5 border-t border-[#E3E3DE]/80">
                        {h.soldAmountCents !== null ? (
                          <div className="flex items-center justify-between">
                            <span className="text-[#5F5F5A]">Sold Price (Internal)</span>
                            <span className="font-display font-bold text-[#111111] tabular-nums">
                              {formatCurrency(h.soldAmountCents)}
                            </span>
                          </div>
                        ) : null}
                        {h.lotPriceCents !== null ? (
                          <div className="flex items-center justify-between">
                            <span className="text-[#5F5F5A]">Lot Price (Internal)</span>
                            <span className="font-semibold text-[#3B3B38] tabular-nums">
                              {formatCurrency(h.lotPriceCents)}
                            </span>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  <div className="flex flex-col gap-2 pt-1">
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => openRevisionsDrawer(h)}
                        className="min-h-[44px] flex items-center justify-center px-3 py-2 rounded-md border border-[#E3E3DE] bg-[#F4F4F1] text-xs font-display font-semibold text-[#111111] hover:bg-[#E3E3DE] transition-colors cursor-pointer"
                      >
                        Plans &amp; Redlines
                      </button>
                      {canIntake ? (
                        <button
                          type="button"
                          onClick={() => openEditModal(h)}
                          className="min-h-[44px] flex items-center justify-center px-3 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:bg-[#F4F4F1] transition-colors cursor-pointer"
                        >
                          Edit Specs
                        </button>
                      ) : null}
                    </div>
                    {canIntake ? (
                      <button
                        type="button"
                        onClick={() => setSaveToPlanHome(h)}
                        className="w-full min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:bg-[#F4F4F1] transition-colors cursor-pointer"
                      >
                        <BookmarkPlus className="w-3.5 h-3.5 text-[#8A5A00]" />
                        <span>Save to Plan Library</span>
                      </button>
                    ) : null}
                    {canBuildEstimates ? (
                      <Link
                        href={`/estimates?homeId=${h.id}`}
                        className="w-full min-h-[44px] flex items-center justify-center rounded-md border border-[#111111] bg-[#111111] text-white text-xs font-display font-bold hover:bg-[#FCAE1A] hover:text-[#111111] hover:border-[#FCAE1A] active:bg-[#FCAE1A] active:text-[#111111] transition-colors"
                      >
                        Open Estimate →
                      </Link>
                    ) : null}
                  </div>
                </article>
              );
            })}
            {homes.length === 0 && !loadError ? (
              <div className="bg-white border border-[#E3E3DE] rounded-lg px-4 py-8 text-center text-xs text-[#5F5F5A]">
                No homes recorded yet.
              </div>
            ) : null}
          </div>

          {/* Desktop Table (md+) */}
          <div className="hidden md:block bg-white border border-[#E3E3DE] rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[#E3E3DE] bg-[#F4F4F1] text-[10px] font-display uppercase tracking-wider text-[#5F5F5A]">
                    <th className="py-3 px-2.5 lg:px-3">Home ID</th>
                    <th className="py-3 px-2.5 lg:px-3">Subdivision &amp; Address</th>
                    <th className="py-3 px-2.5 lg:px-3">Plan &amp; Specs</th>
                    <th className="py-3 px-2.5 lg:px-3">Stage</th>
                    {canViewInternalFinancials ? (
                      <th className="py-3 px-2.5 lg:px-3 text-right">Internal Financials</th>
                    ) : null}
                    <th className="py-3 px-2.5 lg:px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E3E3DE] text-[13px]">
                  {homes.map((h) => {
                    const pill = getStagePill(h.stage);
                    const takeoffCount = countPopulatedTakeoffMetrics(h.takeoffMetrics);
                    return (
                      <tr key={h.id} className="hover:bg-[#F4F4F1]/40">
                        <td className="py-3 px-2.5 lg:px-3 font-display font-bold text-[#111111] whitespace-nowrap align-top">
                          {h.homeCode}
                          <div className="text-[11px] font-normal text-[#5F5F5A]">
                            {h.planRevision}
                          </div>
                        </td>
                        <td className="py-3 px-2.5 lg:px-3 align-top min-w-0">
                          <div className="font-semibold text-[#111111]">{h.subdivisionName}</div>
                          <div className="text-xs text-[#5F5F5A] break-words">{h.address}</div>
                          {h.parcelNumber || h.zoning || h.lotAreaSqFt ? (
                            <div className="text-[11px] text-[#5F5F5A] mt-0.5 tabular-nums">
                              {[
                                h.parcelNumber ? `Parcel ${h.parcelNumber}` : null,
                                h.zoning ? `Zone ${h.zoning}` : null,
                                h.lotAreaSqFt ? `${h.lotAreaSqFt.toLocaleString()} sf lot` : null,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </div>
                          ) : null}
                        </td>
                        <td className="py-3 px-2.5 lg:px-3 align-top min-w-0">
                          <div className="font-medium text-[#111111]">
                            {h.planName}
                            {h.modelName ? (
                              <span className="text-xs font-normal text-[#5F5F5A]">
                                {' '}
                                ({h.modelName})
                              </span>
                            ) : null}{' '}
                            · {h.elevation}{' '}
                            <span className="text-xs font-normal text-[#5F5F5A] whitespace-nowrap">
                              ({h.garageHanding})
                            </span>
                          </div>
                          <div className="text-xs text-[#5F5F5A] tabular-nums">
                            {h.finishedSqFt.toLocaleString()} sf + {h.garageSqFt.toLocaleString()}{' '}
                            gar · {h.bedrooms}bd/{h.baths}ba · {h.stories}-story · {h.roofPitch}
                            {h.exteriorFinishMix ? ` · ${h.exteriorFinishMix}` : ''}
                          </div>
                          {h.porchSqFt || h.rearPorchSqFt || takeoffCount > 0 ? (
                            <div className="text-[11px] text-[#5F5F5A] tabular-nums mt-0.5">
                              {[
                                h.porchSqFt ? `Porch ${h.porchSqFt} sf` : null,
                                h.rearPorchSqFt ? `Rear Porch ${h.rearPorchSqFt} sf` : null,
                                takeoffCount > 0 ? `${takeoffCount}/13 takeoff drivers` : null,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </div>
                          ) : null}
                        </td>
                        <td className="py-3 px-2.5 lg:px-3 whitespace-nowrap align-top">
                          <span
                            className={`inline-block text-[11px] font-semibold px-2.5 py-0.5 rounded-full ${pill.cls}`}
                          >
                            {pill.label}
                          </span>
                        </td>
                        {canViewInternalFinancials ? (
                          <td className="py-3 px-2.5 lg:px-3 text-right tabular-nums text-[#3B3B38] align-top whitespace-nowrap">
                            <div>{formatCurrency(h.soldAmountCents)}</div>
                            {h.lotPriceCents !== null ? (
                              <div className="text-[11px] text-[#5F5F5A]">
                                Lot: {formatCurrency(h.lotPriceCents)}
                              </div>
                            ) : null}
                          </td>
                        ) : null}
                        <td className="py-3 px-2.5 lg:px-3 text-right align-top">
                          <div className="flex flex-wrap xl:flex-nowrap items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => openRevisionsDrawer(h)}
                              className="px-2.5 py-1.5 rounded border border-[#E3E3DE] bg-[#F4F4F1] text-xs font-semibold text-[#111111] hover:bg-[#E3E3DE] transition-colors cursor-pointer whitespace-nowrap"
                            >
                              Plans &amp; Redlines
                            </button>
                            {canIntake ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => openEditModal(h)}
                                  className="px-2.5 py-1.5 rounded border border-[#E3E3DE] bg-white text-xs font-semibold text-[#111111] hover:bg-[#F4F4F1] transition-colors cursor-pointer whitespace-nowrap"
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setSaveToPlanHome(h)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[#E3E3DE] bg-white text-xs font-semibold text-[#111111] hover:bg-[#F4F4F1] transition-colors cursor-pointer whitespace-nowrap"
                                >
                                  <BookmarkPlus className="w-3.5 h-3.5 text-[#8A5A00]" />
                                  <span>Save to Plan Library</span>
                                </button>
                              </>
                            ) : null}
                            {canBuildEstimates ? (
                              <Link
                                href={`/estimates?homeId=${h.id}`}
                                className="text-xs font-semibold text-[#8A5A00] hover:underline whitespace-nowrap"
                              >
                                Open Estimate →
                              </Link>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {homes.length === 0 && !loadError ? (
                    <tr>
                      <td
                        colSpan={desktopColCount}
                        className="py-8 px-4 text-center text-xs text-[#5F5F5A]"
                      >
                        No homes recorded yet.
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* Edit Home Specs & Takeoff Drivers Modal */}
      {editingHome && canIntake ? (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center p-3 sm:p-4 bg-black/50"
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-home-title"
        >
          <div className="bg-white border border-[#E3E3DE] rounded-lg w-full max-w-4xl max-h-[90vh] overflow-y-auto shadow-2xl">
            <div className="sticky top-0 z-10 bg-white border-b border-[#E3E3DE] px-4 sm:px-6 py-4 flex items-center justify-between gap-3">
              <div>
                <h2 id="edit-home-title" className="text-base font-display font-bold text-[#111111]">
                  Edit {editingHome.homeCode}: Specs &amp; Takeoff Quantities
                </h2>
                <p className="text-xs text-[#5F5F5A]">
                  {editingHome.subdivisionName} · {editingHome.planRevision}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingHome(null)}
                className="min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-md border border-[#E3E3DE] text-xs font-semibold text-[#3B3B38] hover:bg-[#F4F4F1] cursor-pointer"
              >
                Close
              </button>
            </div>

            <form onSubmit={handleEditSubmit} className="p-4 sm:p-6 grid grid-cols-1 md:grid-cols-3 gap-4">
              {editError ? (
                <div className="md:col-span-3 rounded-md px-3 py-2.5 text-xs bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B]">
                  {editError}
                </div>
              ) : null}

              <div className="md:col-span-2">
                <label className="block text-xs font-semibold text-[#111111] mb-1">
                  Street Address
                </label>
                <input
                  required
                  value={editForm.address}
                  onChange={(e) => setEditForm((prev) => ({ ...prev, address: e.target.value }))}
                  className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-[#111111] mb-1">Plan Name</label>
                <input
                  required
                  value={editForm.planName}
                  onChange={(e) => setEditForm((prev) => ({ ...prev, planName: e.target.value }))}
                  className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-[#111111] mb-1">Elevation</label>
                <input
                  required
                  value={editForm.elevation}
                  onChange={(e) => setEditForm((prev) => ({ ...prev, elevation: e.target.value }))}
                  className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-[#111111] mb-1">
                  Garage Handing
                </label>
                <select
                  value={editForm.garageHanding}
                  onChange={(e) =>
                    setEditForm((prev) => ({
                      ...prev,
                      garageHanding: e.target.value as GarageHanding,
                    }))
                  }
                  className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                >
                  <option value="Right">Right</option>
                  <option value="Left">Left</option>
                  <option value="Detached">Detached</option>
                  <option value="N/A">N/A</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-[#111111] mb-1">
                  Finished Sq Ft / Garage Sq Ft
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="number"
                    min={1}
                    required
                    aria-label="Edit Finished Sq Ft"
                    value={editForm.finishedSqFt}
                    onChange={(e) =>
                      setEditForm((prev) => ({ ...prev, finishedSqFt: Number(e.target.value) }))
                    }
                    className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                  />
                  <input
                    type="number"
                    min={0}
                    required
                    aria-label="Edit Garage Sq Ft"
                    value={editForm.garageSqFt}
                    onChange={(e) =>
                      setEditForm((prev) => ({ ...prev, garageSqFt: Number(e.target.value) }))
                    }
                    className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-[#111111] mb-1">
                  Bedrooms / Baths / Stories
                </label>
                <div className="grid grid-cols-3 gap-2">
                  <input
                    type="number"
                    min={1}
                    step={1}
                    required
                    aria-label="Edit Bedrooms"
                    value={editForm.bedrooms}
                    onChange={(e) =>
                      setEditForm((prev) => ({ ...prev, bedrooms: Number(e.target.value) }))
                    }
                    className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-2.5 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                  />
                  <input
                    type="number"
                    min={0.5}
                    step={0.5}
                    required
                    aria-label="Edit Baths"
                    value={editForm.baths}
                    onChange={(e) =>
                      setEditForm((prev) => ({ ...prev, baths: Number(e.target.value) }))
                    }
                    className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-2.5 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                  />
                  <input
                    type="number"
                    min={1}
                    step={1}
                    required
                    aria-label="Edit Stories"
                    value={editForm.stories}
                    onChange={(e) =>
                      setEditForm((prev) => ({ ...prev, stories: Number(e.target.value) }))
                    }
                    className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-2.5 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-[#111111] mb-1">
                  Plate Height (ft) / Roof Pitch
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="number"
                    min={7}
                    max={24}
                    step={0.5}
                    required
                    aria-label="Edit Plate Height (ft)"
                    value={editForm.plateHeightFt}
                    onChange={(e) =>
                      setEditForm((prev) => ({ ...prev, plateHeightFt: Number(e.target.value) }))
                    }
                    className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                  />
                  <input
                    required
                    aria-label="Edit Roof Pitch"
                    value={editForm.roofPitch}
                    onChange={(e) => setEditForm((prev) => ({ ...prev, roofPitch: e.target.value }))}
                    className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-[#111111] mb-1">
                  Exterior Finish Mix
                </label>
                <input
                  value={editForm.exteriorFinishMix}
                  onChange={(e) =>
                    setEditForm((prev) => ({ ...prev, exteriorFinishMix: e.target.value }))
                  }
                  className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                />
              </div>

              <HomeLk25FieldsSection
                form={editForm}
                setForm={setEditForm}
                canViewInternalFinancials={canViewInternalFinancials}
                takeoffExpanded={editTakeoffExpanded}
                setTakeoffExpanded={setEditTakeoffExpanded}
              />

              <div className="md:col-span-3 flex flex-col-reverse sm:flex-row justify-end gap-2 pt-2 border-t border-[#E3E3DE]">
                <button
                  type="button"
                  onClick={() => setEditingHome(null)}
                  className="w-full sm:w-auto min-h-[44px] px-4 py-2 rounded-md border border-[#E3E3DE] text-xs font-display font-semibold text-[#3B3B38] hover:bg-[#F4F4F1] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={editSubmitting}
                  className="w-full sm:w-auto min-h-[44px] px-5 py-2 rounded-md bg-[#111111] text-white text-xs font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] disabled:opacity-60 transition-colors cursor-pointer"
                >
                  {editSubmitting ? 'Saving Changes...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Plans & Redlines Slide-Over Drawer */}
      {revisionsHome ? (
        <div
          className="fixed inset-0 z-[70] flex justify-end bg-black/50"
          role="dialog"
          aria-modal="true"
          aria-labelledby="plans-drawer-title"
        >
          <div className="bg-white w-full max-w-2xl h-full overflow-y-auto shadow-2xl border-l border-[#E3E3DE] flex flex-col">
            <div className="sticky top-0 z-10 bg-white border-b border-[#E3E3DE] px-4 sm:px-6 py-4 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h2
                  id="plans-drawer-title"
                  className="text-base font-display font-bold text-[#111111]"
                >
                  {revisionsHome.homeCode}: Plans &amp; Redlines
                </h2>
                <p className="text-xs text-[#5F5F5A] mt-0.5 truncate">
                  {revisionsHome.planName}
                  {revisionsHome.modelName ? ` (${revisionsHome.modelName})` : ''} · Latest:{' '}
                  {revisionsHome.planRevision}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setRevisionsHome(null)}
                className="shrink-0 min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-md border border-[#E3E3DE] text-xs font-semibold text-[#3B3B38] hover:bg-[#F4F4F1] cursor-pointer"
              >
                Close
              </button>
            </div>

            <div className="p-4 sm:p-6 space-y-5 flex-1">
              {revisionsNotice ? (
                <div
                  role="status"
                  className={`rounded-md px-3.5 py-2.5 text-xs border break-words ${
                    revisionsNotice.type === 'err'
                      ? 'bg-[#FEF2F2] border-[#FECACA] text-[#991B1B]'
                      : 'bg-[#DCFCE7] border-[#BBF7D0] text-[#166534]'
                  }`}
                >
                  {revisionsNotice.text}
                </div>
              ) : null}

              {canIntake ? (
                <form
                  onSubmit={handleUploadRevision}
                  className="bg-[#F4F4F1]/60 border border-[#E3E3DE] rounded-lg p-4 space-y-3"
                >
                  <div className="text-xs font-display font-bold text-[#111111]">
                    Upload Plan Set or Redline Revision
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Revision Label *
                      </label>
                      <input
                        required
                        placeholder="e.g. Rev 3 or Redline 1"
                        value={revLabel}
                        onChange={(e) => setRevLabel(e.target.value)}
                        className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-1.5 text-base sm:text-sm text-[#111111]"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Document Type *
                      </label>
                      <select
                        value={revFileType}
                        onChange={(e) => {
                          const next = e.target.value as HomePlanRevisionFileType;
                          setRevFileType(next);
                          if (next === 'redlines') setRevIsRedline(true);
                        }}
                        className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-1.5 text-base sm:text-sm text-[#111111]"
                      >
                        {HOME_PLAN_REVISION_FILE_TYPES.map((ft) => (
                          <option key={ft} value={ft}>
                            {HOME_PLAN_REVISION_FILE_TYPE_LABELS[ft]}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 pt-0.5">
                    <input
                      id="rev-is-redline"
                      type="checkbox"
                      checked={revIsRedline}
                      onChange={(e) => setRevIsRedline(e.target.checked)}
                      className="h-4 w-4 rounded border-[#E3E3DE] accent-[#991B1B]"
                    />
                    <label
                      htmlFor="rev-is-redline"
                      className="text-xs font-semibold text-[#111111] cursor-pointer"
                    >
                      Mark as Redline revision
                    </label>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Plan / Redline File (PDF, PNG, JPEG, WebP) *
                    </label>
                    <input
                      key={revFileInputKey}
                      type="file"
                      required
                      accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp"
                      onChange={(e) => handleRevFileChange(e.target.files?.[0] ?? null)}
                      className="w-full text-xs text-[#3B3B38] file:mr-3 file:py-2 file:px-3 file:rounded-md file:border file:border-[#E3E3DE] file:bg-white file:text-xs file:font-semibold file:text-[#111111] hover:file:bg-[#F4F4F1] cursor-pointer"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Revision Notes (Optional)
                    </label>
                    <textarea
                      rows={2}
                      placeholder="Summarize sheet updates, framing changes, or engineering markups..."
                      value={revNotes}
                      onChange={(e) => setRevNotes(e.target.value)}
                      className="w-full border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                    />
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={uploadingRev}
                      className="w-full sm:w-auto min-h-[44px] px-4 py-2 rounded-md bg-[#111111] text-white text-xs font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] disabled:opacity-60 transition-colors cursor-pointer"
                    >
                      {uploadingRev ? 'Uploading...' : 'Upload Revision'}
                    </button>
                  </div>
                </form>
              ) : null}

              <div className="space-y-3">
                <div className="text-xs font-display font-bold uppercase tracking-wider text-[#5F5F5A]">
                  Uploaded Revisions ({revisions.length})
                </div>

                {revisions.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => setRevCategoryFilter('all')}
                      className={`min-h-[36px] px-3 py-1 rounded-full text-[11px] font-semibold border transition-colors cursor-pointer ${
                        revCategoryFilter === 'all'
                          ? 'bg-[#111111] text-white border-[#111111]'
                          : 'bg-white text-[#3B3B38] border-[#E3E3DE] hover:bg-[#F4F4F1]'
                      }`}
                    >
                      All ({revisions.length})
                    </button>
                    {HOME_PLAN_REVISION_FILE_TYPES.map((ft) => {
                      const count = revisions.filter((r) => r.fileType === ft).length;
                      if (count === 0) return null;
                      const active = revCategoryFilter === ft;
                      return (
                        <button
                          key={ft}
                          type="button"
                          onClick={() => setRevCategoryFilter(ft)}
                          className={`min-h-[36px] px-3 py-1 rounded-full text-[11px] font-semibold border transition-colors cursor-pointer ${
                            active
                              ? 'bg-[#111111] text-white border-[#111111]'
                              : 'bg-white text-[#3B3B38] border-[#E3E3DE] hover:bg-[#F4F4F1]'
                          }`}
                        >
                          {HOME_PLAN_REVISION_FILE_TYPE_LABELS[ft]} ({count})
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                {revisionsLoading ? (
                  <div className="border border-[#E3E3DE] rounded-lg px-4 py-8 text-center text-xs text-[#5F5F5A]">
                    Loading plan revisions…
                  </div>
                ) : revisionsError ? (
                  <div className="border border-[#FECACA] bg-[#FEF2F2] text-[#991B1B] rounded-lg px-4 py-3 text-xs">
                    {revisionsError}
                  </div>
                ) : revisions.length === 0 ? (
                  <div className="border border-[#E3E3DE] rounded-lg px-4 py-8 text-center text-xs text-[#5F5F5A]">
                    No plan or redline revisions uploaded for this home yet.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {revisions
                      .filter(
                        (rev) =>
                          revCategoryFilter === 'all' || rev.fileType === revCategoryFilter
                      )
                      .map((rev) => {
                        const openRevQuickView = () =>
                          setQuickViewTarget({
                            title: `${revisionsHome.homeCode} — ${rev.revisionLabel}`,
                            subtitle:
                              HOME_PLAN_REVISION_FILE_TYPE_LABELS[rev.fileType] ?? rev.fileType,
                            badgeText: rev.isRedline ? 'Redline' : undefined,
                            badgeCls: rev.isRedline
                              ? 'bg-[#FEF2F2] text-[#991B1B]'
                              : undefined,
                            downloadEndpoint: `/api/homes/${revisionsHome.id}/revisions/${rev.id}/download`,
                            fileName: rev.fileName,
                            contentType: rev.contentType,
                            fileSizeBytes: rev.fileSizeBytes,
                          });

                        const isEditingThisRev = editingRevId === rev.id;

                        return (
                          <div
                            key={rev.id}
                            className="border border-[#E3E3DE] rounded-lg p-3.5 bg-white space-y-3"
                          >
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                              <div className="min-w-0 space-y-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-display font-bold text-sm text-[#111111]">
                                    {rev.revisionLabel}
                                  </span>
                                  <span className="inline-block text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[#F4F4F1] text-[#3B3B38]">
                                    {HOME_PLAN_REVISION_FILE_TYPE_LABELS[rev.fileType] ?? rev.fileType}
                                  </span>
                                  {rev.isRedline ? (
                                    <span className="inline-block text-[11px] font-bold px-2 py-0.5 rounded-full bg-[#FEF2F2] text-[#991B1B] border border-[#FECACA]">
                                      Redline
                                    </span>
                                  ) : null}
                                </div>
                                <button
                                  type="button"
                                  onClick={openRevQuickView}
                                  className="inline-flex items-center gap-1.5 text-left text-xs font-medium text-[#111111] hover:underline hover:text-[#8A5A00] break-all cursor-pointer max-w-full"
                                  title={`Quick view ${rev.fileName}`}
                                >
                                  <Eye className="w-3.5 h-3.5 shrink-0 text-[#8A5A00]" />
                                  <span className="break-all">{rev.fileName}</span>
                                </button>
                                <div className="text-[11px] text-[#5F5F5A] tabular-nums">
                                  {formatFileSize(rev.fileSizeBytes)} · Uploaded{' '}
                                  {formatTimestamp(rev.uploadedAt)}
                                </div>
                                {rev.notes ? (
                                  <p className="text-xs text-[#5F5F5A] pt-0.5 break-words">
                                    {rev.notes}
                                  </p>
                                ) : null}
                              </div>

                              <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-2 shrink-0">
                                <button
                                  type="button"
                                  onClick={openRevQuickView}
                                  className="min-h-[44px] sm:min-h-[36px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md border border-[#E3E3DE] bg-[#F4F4F1] text-xs font-display font-semibold text-[#111111] hover:bg-[#E3E3DE] transition-colors cursor-pointer"
                                >
                                  <Eye className="w-3.5 h-3.5 text-[#8A5A00]" />
                                  <span>Quick View</span>
                                </button>
                                {canIntake ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      isEditingThisRev
                                        ? setEditingRevId(null)
                                        : startEditRevision(rev)
                                    }
                                    className="min-h-[44px] sm:min-h-[36px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:bg-[#F4F4F1] transition-colors cursor-pointer"
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                    <span>{isEditingThisRev ? 'Cancel Edit' : 'Edit'}</span>
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  disabled={downloadingRevId === rev.id}
                                  onClick={() => void handleDownloadRevision(rev)}
                                  className="min-h-[44px] sm:min-h-[36px] px-3.5 py-2 rounded-md border border-[#111111] bg-white text-xs font-display font-semibold text-[#111111] hover:bg-[#111111] hover:text-white disabled:opacity-60 transition-colors cursor-pointer"
                                >
                                  {downloadingRevId === rev.id ? 'Preparing...' : 'Download'}
                                </button>
                              </div>
                            </div>

                            {isEditingThisRev && canIntake ? (
                              <form
                                onSubmit={(e) => void handleSaveRevisionEdit(e, rev)}
                                className="pt-3 border-t border-[#E3E3DE] space-y-3 bg-[#F4F4F1]/50 -mx-3.5 -mb-3.5 px-3.5 pb-3.5 rounded-b-lg"
                              >
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                  <div>
                                    <label className="block text-[11px] font-semibold text-[#111111] mb-1">
                                      Revision Label *
                                    </label>
                                    <input
                                      required
                                      maxLength={60}
                                      value={editRevLabel}
                                      onChange={(e) => setEditRevLabel(e.target.value)}
                                      className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-1.5 text-base sm:text-xs text-[#111111]"
                                    />
                                  </div>
                                  <div>
                                    <label className="block text-[11px] font-semibold text-[#111111] mb-1">
                                      Document Type *
                                    </label>
                                    <select
                                      value={editRevFileType}
                                      onChange={(e) => {
                                        const next = e.target.value as HomePlanRevisionFileType;
                                        setEditRevFileType(next);
                                        if (next === 'redlines') setEditRevIsRedline(true);
                                      }}
                                      className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-1.5 text-base sm:text-xs text-[#111111]"
                                    >
                                      {HOME_PLAN_REVISION_FILE_TYPES.map((ft) => (
                                        <option key={ft} value={ft}>
                                          {HOME_PLAN_REVISION_FILE_TYPE_LABELS[ft]}
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                </div>

                                <div className="flex items-center gap-2">
                                  <input
                                    id={`edit-rev-redline-${rev.id}`}
                                    type="checkbox"
                                    checked={editRevIsRedline}
                                    onChange={(e) => setEditRevIsRedline(e.target.checked)}
                                    className="h-4 w-4 rounded border-[#E3E3DE] accent-[#991B1B]"
                                  />
                                  <label
                                    htmlFor={`edit-rev-redline-${rev.id}`}
                                    className="text-xs font-semibold text-[#111111] cursor-pointer"
                                  >
                                    Mark as Redline revision
                                  </label>
                                </div>

                                <div>
                                  <label className="block text-[11px] font-semibold text-[#111111] mb-1">
                                    Notes
                                  </label>
                                  <textarea
                                    rows={2}
                                    maxLength={1000}
                                    value={editRevNotes}
                                    onChange={(e) => setEditRevNotes(e.target.value)}
                                    placeholder="Notes about this revision..."
                                    className="w-full border border-[#E3E3DE] bg-white rounded-md px-3 py-1.5 text-base sm:text-xs text-[#111111]"
                                  />
                                </div>

                                <div className="flex flex-col-reverse sm:flex-row justify-end gap-2">
                                  <button
                                    type="button"
                                    disabled={savingRevEdit}
                                    onClick={() => setEditingRevId(null)}
                                    className="w-full sm:w-auto min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-md border border-[#E3E3DE] bg-white text-xs font-semibold text-[#3B3B38] hover:bg-[#F4F4F1] cursor-pointer"
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="submit"
                                    disabled={savingRevEdit}
                                    className="w-full sm:w-auto min-h-[44px] sm:min-h-[36px] px-4 py-1.5 rounded-md bg-[#111111] text-white text-xs font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] disabled:opacity-60 transition-colors cursor-pointer"
                                  >
                                    {savingRevEdit ? 'Saving…' : 'Save'}
                                  </button>
                                </div>
                              </form>
                            ) : null}
                          </div>
                        );
                      })}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      <PlanLibraryModal
        isOpen={showPlanLibraryModal}
        onClose={() => setShowPlanLibraryModal(false)}
        plans={planLibrary}
        loading={planLibraryLoading}
        role={role}
        subCompanyId={subCompanyId}
        onPlansChanged={() => loadPlanLibrary()}
        onSelectPlan={
          canIntake
            ? (plan) => {
                setShowIntake(true);
                applyPlanToIntake(plan);
              }
            : undefined
        }
      />

      <PlanQuickViewModal
        target={quickViewTarget}
        role={role}
        subCompanyId={subCompanyId}
        onClose={() => setQuickViewTarget(null)}
      />

      <SaveToPlanLibraryModal
        open={Boolean(saveToPlanHome)}
        homeId={saveToPlanHome?.id ?? ''}
        homeCode={saveToPlanHome?.homeCode ?? ''}
        defaultPlanName={saveToPlanHome?.planName ?? ''}
        linkedPlanLibraryId={saveToPlanHome?.planLibraryId ?? null}
        onClose={() => setSaveToPlanHome(null)}
        onSaved={(result) => {
          setFeedback({
            type: 'ok',
            text: `Saved "${result.plan.planName}" to Standard Plan Library (${result.quantitiesSavedCount} takeoff quantities).`,
          });
          void Promise.all([loadHomes(), loadPlanLibrary()]);
        }}
      />
    </div>
  );
}
