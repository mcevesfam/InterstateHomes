'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Eye,
  FileCheck2,
  FolderCog,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  HOME_PLAN_REVISION_FILE_TYPES,
  HOME_PLAN_REVISION_FILE_TYPE_LABELS,
  type ExtractedPlanSpecs,
  type HomePlanRevisionFileType,
  type HomeTakeoffMetrics,
  type PlanLibraryItemDTO,
  type UserRole,
} from '@interstate/shared';
import { apiFetch, uploadFileToPresignedUrl } from '@/lib/api';
import {
  formatPlanFileSize,
  MAX_PLAN_EXTRACT_BYTES,
  resolvePlanMimeType,
} from '@/components/PlanLibraryModal';

export interface InitialPlanUploadState {
  fileName: string;
  contentType: string;
  fileSizeBytes: number;
  storageKey: string;
  fileType: HomePlanRevisionFileType;
  revisionLabel: string;
}

export interface IntakeComparisonFormValues {
  planName: string;
  modelName: string;
  elevation: string;
  garageHanding: string;
  finishedSqFt: number;
  garageSqFt: number;
  porchSqFt: string;
  rearPorchSqFt: string;
  bedrooms: number;
  baths: number;
  stories: number;
  plateHeightFt: number;
  roofPitch: string;
  exteriorFinishMix: string;
  lotAreaSqFt: string;
  parcelNumber: string;
  zoning: string;
  takeoffMetrics: Record<keyof HomeTakeoffMetrics, string>;
}

export type ExtractedFieldApplyKey =
  | 'planName'
  | 'modelName'
  | 'elevation'
  | 'garageHanding'
  | 'finishedSqFt'
  | 'garageSqFt'
  | 'porchSqFt'
  | 'rearPorchSqFt'
  | 'bedrooms'
  | 'baths'
  | 'stories'
  | 'plateHeightFt'
  | 'roofPitch'
  | 'exteriorFinishMix'
  | 'lotAreaSqFt'
  | 'parcelNumber'
  | 'zoning'
  | 'takeoffMetrics';

interface ComparisonItem {
  key: ExtractedFieldApplyKey;
  label: string;
  extractedDisplay: string;
  currentDisplay: string;
  matches: boolean;
}

const TAKEOFF_METRIC_LABELS: Array<{ key: keyof HomeTakeoffMetrics; label: string; unit: string }> = [
  { key: 'plumbingFixtures', label: 'Plumbing Fixtures', unit: 'ea' },
  { key: 'carpetSqFt', label: 'Carpet', unit: 'sf' },
  { key: 'lvpSqFt', label: 'LVP', unit: 'sf' },
  { key: 'floorTileSqFt', label: 'Floor Tile', unit: 'sf' },
  { key: 'kitchenCtopSqFt', label: 'Kitchen Ctop', unit: 'sf' },
  { key: 'kitchenSplashSqFt', label: 'Kitchen Splash', unit: 'sf' },
  { key: 'bathCtopSqFt', label: 'Bath Ctop', unit: 'sf' },
  { key: 'bathSplashSqFt', label: 'Bath Splash', unit: 'sf' },
  { key: 'concreteFlatworkSqFt', label: 'Flatwork', unit: 'sf' },
  { key: 'wallTileLf', label: 'Wall Tile', unit: 'lf' },
  { key: 'exteriorStoneSqFt', label: 'Ext Stone', unit: 'sf' },
  { key: 'exteriorLf', label: 'Ext LF', unit: 'lf' },
  { key: 'cabinetCount', label: 'Cabinets', unit: 'ea' },
];

function stringsMatch(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function numbersMatch(extractedVal: number, currentVal: number | string): boolean {
  if (typeof currentVal === 'string') {
    const trimmed = currentVal.trim();
    if (!trimmed) return false;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && Math.abs(extractedVal - parsed) < 0.001;
  }
  return Number.isFinite(currentVal) && Math.abs(extractedVal - currentVal) < 0.001;
}

function buildComparisonItems(
  extracted: ExtractedPlanSpecs,
  current: IntakeComparisonFormValues
): ComparisonItem[] {
  const items: ComparisonItem[] = [];

  const pushString = (
    key: ExtractedFieldApplyKey,
    label: string,
    extractedVal: string | null | undefined,
    currentVal: string
  ) => {
    if (!extractedVal || !extractedVal.trim()) return;
    items.push({
      key,
      label,
      extractedDisplay: extractedVal.trim(),
      currentDisplay: currentVal.trim() || '—',
      matches: stringsMatch(extractedVal, currentVal),
    });
  };

  const pushNumber = (
    key: ExtractedFieldApplyKey,
    label: string,
    extractedVal: number | null | undefined,
    currentVal: number | string,
    suffix = ''
  ) => {
    if (extractedVal === null || extractedVal === undefined || !Number.isFinite(extractedVal)) {
      return;
    }
    const currStr =
      typeof currentVal === 'string'
        ? currentVal.trim()
          ? `${Number(currentVal).toLocaleString()}${suffix}`
          : '—'
        : `${currentVal.toLocaleString()}${suffix}`;
    items.push({
      key,
      label,
      extractedDisplay: `${extractedVal.toLocaleString()}${suffix}`,
      currentDisplay: currStr,
      matches: numbersMatch(extractedVal, currentVal),
    });
  };

  pushString('planName', 'Plan Name', extracted.planName, current.planName);
  pushString('modelName', 'Model Name', extracted.modelName, current.modelName);
  pushString('elevation', 'Elevation', extracted.elevation, current.elevation);
  pushString('garageHanding', 'Garage Handing', extracted.garageHanding, current.garageHanding);
  pushNumber('finishedSqFt', 'Finished Sq Ft', extracted.finishedSqFt, current.finishedSqFt, ' sf');
  pushNumber('garageSqFt', 'Garage Sq Ft', extracted.garageSqFt, current.garageSqFt, ' sf');
  pushNumber('porchSqFt', 'Front Porch', extracted.porchSqFt, current.porchSqFt, ' sf');
  pushNumber('rearPorchSqFt', 'Rear Porch', extracted.rearPorchSqFt, current.rearPorchSqFt, ' sf');
  pushNumber('bedrooms', 'Bedrooms', extracted.bedrooms, current.bedrooms);
  pushNumber('baths', 'Baths', extracted.baths, current.baths);
  pushNumber('stories', 'Stories', extracted.stories, current.stories);
  pushNumber('plateHeightFt', 'Plate Height', extracted.plateHeightFt, current.plateHeightFt, ' ft');
  pushString('roofPitch', 'Roof Pitch', extracted.roofPitch, current.roofPitch);
  pushString(
    'exteriorFinishMix',
    'Exterior Finish',
    extracted.exteriorFinishMix,
    current.exteriorFinishMix
  );
  pushNumber('lotAreaSqFt', 'Lot Area', extracted.lotAreaSqFt, current.lotAreaSqFt, ' sf');
  pushString('parcelNumber', 'Parcel #', extracted.parcelNumber, current.parcelNumber);
  pushString('zoning', 'Zoning', extracted.zoning, current.zoning);

  if (extracted.takeoffMetrics) {
    const extractedEntries: string[] = [];
    let allTakeoffsMatch = true;
    for (const metric of TAKEOFF_METRIC_LABELS) {
      const val = extracted.takeoffMetrics[metric.key];
      if (val !== undefined && val !== null && Number.isFinite(val)) {
        extractedEntries.push(`${metric.label}: ${val} ${metric.unit}`);
        if (!numbersMatch(val, current.takeoffMetrics[metric.key] ?? '')) {
          allTakeoffsMatch = false;
        }
      }
    }
    if (extractedEntries.length > 0) {
      const currentPopulated = TAKEOFF_METRIC_LABELS.filter(
        (m) => (current.takeoffMetrics[m.key] ?? '').trim() !== ''
      ).length;
      items.push({
        key: 'takeoffMetrics',
        label: `Takeoff Drivers (${extractedEntries.length})`,
        extractedDisplay: extractedEntries.slice(0, 3).join(', ') + (extractedEntries.length > 3 ? ` +${extractedEntries.length - 3} more` : ''),
        currentDisplay: currentPopulated > 0 ? `${currentPopulated}/13 set` : 'None set',
        matches: allTakeoffsMatch,
      });
    }
  }

  return items;
}

export function PlanIntakeAssistant({
  plans,
  selectedPlanId,
  onSelectStandardPlan,
  onManagePlans,
  onViewMasterPdf,
  initialPlanUpload,
  onChangeInitialPlanUpload,
  currentFormValues,
  onApplyExtractedField,
  onApplyAllExtracted,
  role,
  subCompanyId,
}: {
  plans: PlanLibraryItemDTO[];
  selectedPlanId: string;
  onSelectStandardPlan: (planId: string) => void;
  onManagePlans: () => void;
  onViewMasterPdf: (plan: PlanLibraryItemDTO) => void;
  initialPlanUpload: InitialPlanUploadState | null;
  onChangeInitialPlanUpload: (upload: InitialPlanUploadState | null) => void;
  currentFormValues: IntakeComparisonFormValues;
  onApplyExtractedField: (fieldKey: ExtractedFieldApplyKey, extracted: ExtractedPlanSpecs) => void;
  onApplyAllExtracted: (extracted: ExtractedPlanSpecs) => void;
  role: UserRole;
  subCompanyId: string;
}) {
  const [uploadStage, setUploadStage] = useState<'idle' | 'uploading' | 'extracting'>('idle');
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [extracted, setExtracted] = useState<ExtractedPlanSpecs | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!initialPlanUpload) {
      setExtracted(null);
      setUploadError(null);
      setUploadNotice(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }, [initialPlanUpload]);

  const selectedPlan =
    selectedPlanId && selectedPlanId !== 'custom'
      ? plans.find((p) => p.id === selectedPlanId) ?? null
      : null;

  const handleLotPlanUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const contentType = resolvePlanMimeType(file);
    if (!['application/pdf', 'image/png', 'image/jpeg', 'image/webp'].includes(contentType)) {
      setUploadError('Only PDF, PNG, JPEG, and WebP plan files are supported.');
      e.target.value = '';
      return;
    }
    if (file.size <= 0) {
      setUploadError('Selected file is empty.');
      e.target.value = '';
      return;
    }

    setUploadError(null);
    setUploadNotice(null);
    setUploadStage('uploading');
    try {
      const uploadMeta = await apiFetch<{
        uploadUrl: string;
        storageKey: string;
        expiresIn: number;
      }>('/api/plan-library/upload-url', {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify({
          fileName: file.name,
          contentType,
          fileSizeBytes: file.size,
          purpose: 'intake',
        }),
      });

      await uploadFileToPresignedUrl(uploadMeta.uploadUrl, file, {
        contentType,
        role,
        subCompanyId,
      });

      onChangeInitialPlanUpload({
        fileName: file.name,
        contentType,
        fileSizeBytes: file.size,
        storageKey: uploadMeta.storageKey,
        fileType: 'plan_set',
        revisionLabel: 'Initial Plan Set',
      });

      if (file.size > MAX_PLAN_EXTRACT_BYTES) {
        setExtracted(null);
        setUploadNotice(
          `Staged "${file.name}" (${formatPlanFileSize(file.size)}). Files over 20 MB are attached without automatic sheet extraction.`
        );
        return;
      }

      setUploadStage('extracting');
      const extractRes = await apiFetch<{ extracted: ExtractedPlanSpecs }>(
        '/api/plan-library/extract',
        {
          method: 'POST',
          role,
          subCompanyId,
          body: JSON.stringify({
            storageKey: uploadMeta.storageKey,
            fileName: file.name,
            contentType,
          }),
        }
      );
      setExtracted(extractRes.extracted);
    } catch (err: unknown) {
      setUploadError(
        err instanceof Error ? err.message : 'Failed to upload or extract lot plan.'
      );
    } finally {
      setUploadStage('idle');
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const comparisonItems = extracted
    ? buildComparisonItems(extracted, currentFormValues)
    : [];
  const differingCount = comparisonItems.filter((item) => !item.matches).length;

  return (
    <div className="md:col-span-3 bg-[#F4F4F1]/75 border border-[#E3E3DE] rounded-lg p-3.5 sm:p-4 space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-xs font-display font-bold uppercase tracking-wider text-[#111111]">
            Plan Intake Assistant
          </h2>
          <p className="text-[11px] text-[#5F5F5A]">
            Pick a standard house plan to auto-populate specs, or upload the actual lot plan PDF to
            attach &amp; verify against the form.
          </p>
        </div>
      </div>

      {/* Row 1: Standard House Plan Library Picker */}
      <div className="flex flex-col md:flex-row md:items-end gap-2.5">
        <div className="flex-1 min-w-0">
          <label
            htmlFor="intake-standard-plan"
            className="block text-xs font-semibold text-[#111111] mb-1"
          >
            Standard House Plan
          </label>
          <select
            id="intake-standard-plan"
            value={selectedPlanId}
            onChange={(e) => onSelectStandardPlan(e.target.value)}
            className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
          >
            <option value="">Select a Standard Plan to auto-populate...</option>
            {plans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.planName} · {p.baseFinishedSqFt.toLocaleString()} sq ft · {p.bedrooms}bd/
                {p.baths}ba
              </option>
            ))}
            <option value="custom">Custom / One-Off Plan</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onManagePlans}
            className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:bg-[#E3E3DE]/60 cursor-pointer"
          >
            <FolderCog className="w-3.5 h-3.5" />
            <span>Manage Plans</span>
          </button>

          {selectedPlan?.hasMasterPlanFile ? (
            <button
              type="button"
              onClick={() => onViewMasterPdf(selectedPlan)}
              className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-md border border-[#111111] bg-white text-xs font-display font-semibold text-[#111111] hover:bg-[#111111] hover:text-white transition-colors cursor-pointer"
            >
              <Eye className="w-3.5 h-3.5" />
              <span>View Master PDF</span>
            </button>
          ) : null}
        </div>
      </div>

      {/* Row 2: Upload Actual Lot Plan PDF (Auto-Populate & Check) */}
      <div className="pt-2.5 border-t border-[#E3E3DE] space-y-2.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-[#111111]">
              Upload Actual Lot Plan PDF (Auto-Populate &amp; Check)
            </div>
            <p className="text-[11px] text-[#5F5F5A]">
              PDF, PNG, JPEG, or WebP. Attaches automatically on creation and checks specs against
              the form.
            </p>
          </div>
          <label className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-md bg-[#111111] text-white text-xs font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] transition-colors cursor-pointer shrink-0">
            <Upload className="w-3.5 h-3.5" />
            <span>
              {uploadStage === 'uploading'
                ? 'Uploading Plan…'
                : uploadStage === 'extracting'
                  ? 'Checking Specs…'
                  : initialPlanUpload
                    ? 'Replace Lot Plan File'
                    : 'Upload Lot Plan PDF'}
            </span>
            <input
              ref={fileInputRef}
              type="file"
              disabled={uploadStage !== 'idle'}
              accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp"
              onChange={(e) => void handleLotPlanUpload(e)}
              className="sr-only"
            />
          </label>
        </div>

        {uploadError ? (
          <div
            role="alert"
            className="rounded-md bg-[#FEF2F2] border border-[#FECACA] px-3 py-2 text-xs text-[#991B1B] break-words"
          >
            {uploadError}
          </div>
        ) : null}

        {uploadNotice ? (
          <div
            role="status"
            className="rounded-md bg-[#FEF3C7]/70 border border-[#F59E0B]/50 px-3 py-2 text-xs text-[#8A5A00] break-words"
          >
            {uploadNotice}
          </div>
        ) : null}

        {initialPlanUpload ? (
          <div className="bg-white border border-[#E3E3DE] rounded-md p-3 space-y-2.5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-start gap-2 min-w-0">
                <FileCheck2 className="w-4 h-4 text-[#166534] shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[#111111] break-all">
                    Staged: {initialPlanUpload.fileName}
                  </div>
                  <div className="text-[11px] text-[#5F5F5A] tabular-nums">
                    {formatPlanFileSize(initialPlanUpload.fileSizeBytes)} · Will attach as initial
                    revision when home is created
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  onChangeInitialPlanUpload(null);
                  setExtracted(null);
                }}
                className="w-full sm:w-auto min-h-[44px] sm:min-h-[34px] inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-md border border-[#FECACA] bg-[#FEF2F2] text-xs font-semibold text-[#991B1B] hover:bg-[#FEE2E2] cursor-pointer shrink-0"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Remove</span>
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label
                  htmlFor="staged-plan-file-type"
                  className="block text-[11px] font-semibold text-[#3B3B38] mb-1"
                >
                  Document Category
                </label>
                <select
                  id="staged-plan-file-type"
                  value={initialPlanUpload.fileType}
                  onChange={(e) =>
                    onChangeInitialPlanUpload({
                      ...initialPlanUpload,
                      fileType: e.target.value as HomePlanRevisionFileType,
                    })
                  }
                  className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-2.5 py-1.5 text-base sm:text-xs text-[#111111]"
                >
                  {HOME_PLAN_REVISION_FILE_TYPES.map((ft) => (
                    <option key={ft} value={ft}>
                      {HOME_PLAN_REVISION_FILE_TYPE_LABELS[ft]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label
                  htmlFor="staged-plan-rev-label"
                  className="block text-[11px] font-semibold text-[#3B3B38] mb-1"
                >
                  Initial Revision Label
                </label>
                <input
                  id="staged-plan-rev-label"
                  maxLength={60}
                  value={initialPlanUpload.revisionLabel}
                  onChange={(e) =>
                    onChangeInitialPlanUpload({
                      ...initialPlanUpload,
                      revisionLabel: e.target.value,
                    })
                  }
                  placeholder="Initial Plan Set"
                  className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-2.5 py-1.5 text-base sm:text-xs text-[#111111]"
                />
              </div>
            </div>
          </div>
        ) : null}

        {/* Verification / Comparison Panel */}
        {extracted ? (
          <div className="bg-white border border-[#E3E3DE] rounded-md p-3 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-display font-bold text-[#111111]">
                    Lot Plan Verification &amp; Comparison
                  </span>
                  <span
                    className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${
                      extracted.extractionSource === 'gemini'
                        ? 'bg-[#DBEAFE] text-[#1E40AF]'
                        : 'bg-[#FEF3C7] text-[#8A5A00]'
                    }`}
                  >
                    {extracted.extractionSource === 'gemini'
                      ? 'Gemini Plan Extraction'
                      : 'Filename Fallback'}
                  </span>
                  {comparisonItems.length > 0 ? (
                    <span
                      className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${
                        differingCount > 0
                          ? 'bg-[#FEF3C7] text-[#8A5A00]'
                          : 'bg-[#DCFCE7] text-[#166534]'
                      }`}
                    >
                      {differingCount > 0
                        ? `${differingCount} field${differingCount === 1 ? '' : 's'} differ from form`
                        : 'All extracted fields match form'}
                    </span>
                  ) : null}
                </div>
              </div>

              {comparisonItems.length > 0 ? (
                <button
                  type="button"
                  onClick={() => onApplyAllExtracted(extracted)}
                  className="w-full sm:w-auto min-h-[44px] sm:min-h-[34px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md bg-[#FCAE1A] text-[#111111] text-xs font-display font-bold hover:bg-[#E59C12] cursor-pointer shrink-0"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Apply Extracted Values</span>
                </button>
              ) : null}
            </div>

            {extracted.notes && extracted.notes.length > 0 ? (
              <div className="rounded bg-[#F4F4F1] border border-[#E3E3DE] px-3 py-2 text-[11px] text-[#3B3B38] space-y-0.5 break-words">
                {extracted.notes.map((note, idx) => (
                  <div key={idx}>• {note}</div>
                ))}
              </div>
            ) : null}

            {comparisonItems.length === 0 ? (
              <div className="text-xs text-[#5F5F5A]">
                No structured plan dimensions were detected automatically. Enter or verify specs
                below; your uploaded PDF will still attach to this home.
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                {comparisonItems.map((item) =>
                  item.matches ? (
                    <div
                      key={item.key}
                      className="rounded-md border border-[#86EFAC] bg-[#DCFCE7]/60 px-2.5 py-2 text-xs text-[#166534] flex items-start justify-between gap-2 min-w-0"
                    >
                      <div className="min-w-0">
                        <div className="text-[11px] font-semibold uppercase tracking-wide">
                          {item.label}
                        </div>
                        <div className="font-medium break-words">{item.extractedDisplay}</div>
                      </div>
                      <Check className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    </div>
                  ) : (
                    <div
                      key={item.key}
                      className="rounded-md border border-[#F59E0B]/70 bg-[#FEF3C7]/75 px-2.5 py-2 text-xs text-[#8A5A00] flex flex-col justify-between gap-1.5 min-w-0"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1 text-[11px] font-bold uppercase tracking-wide">
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                          <span>{item.label}</span>
                        </div>
                        <div className="text-[11px] mt-0.5 break-words">
                          Form: <span className="font-medium">{item.currentDisplay}</span>
                        </div>
                        <div className="text-xs font-bold text-[#111111] break-words">
                          PDF: {item.extractedDisplay}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onApplyExtractedField(item.key, extracted)}
                        className="self-start min-h-[32px] px-2.5 py-1 rounded bg-white border border-[#F59E0B]/60 text-[11px] font-display font-bold text-[#111111] hover:bg-[#FCAE1A] cursor-pointer"
                      >
                        Apply {item.label}
                      </button>
                    </div>
                  )
                )}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
