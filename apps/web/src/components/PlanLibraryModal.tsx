'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Archive,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Layers,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  COST_CODES,
  type ExtractedPlanSpecs,
  type HomeTakeoffMetrics,
  type PlanLibraryItemDTO,
  type PlanLibraryQuantityDTO,
  type UserRole,
} from '@interstate/shared';
import { apiFetch, uploadFileToPresignedUrl } from '@/lib/api';

type GarageHanding = 'Left' | 'Right' | 'Detached' | 'N/A';

export const MAX_PLAN_EXTRACT_BYTES = 20 * 1024 * 1024;

export function resolvePlanMimeType(file: File): string {
  const normalized = file.type.split(';')[0]?.trim().toLowerCase();
  if (normalized) return normalized;
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'application/pdf';
}

export function formatPlanFileSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export interface PlanQuickViewTarget {
  title: string;
  subtitle?: string;
  badgeText?: string;
  badgeCls?: string;
  downloadEndpoint: string;
  fileName: string;
  contentType?: string | null;
  fileSizeBytes?: number | null;
}

export function PlanQuickViewModal({
  target,
  role,
  subCompanyId,
  onClose,
}: {
  target: PlanQuickViewTarget | null;
  role: UserRole;
  subCompanyId: string;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [directUrl, setDirectUrl] = useState<string | null>(null);
  const [resolvedContentType, setResolvedContentType] = useState('application/pdf');
  const [resolvedFileName, setResolvedFileName] = useState('plan.pdf');
  const blobRef = useRef<string | null>(null);
  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const revokeBlob = useCallback(() => {
    if (blobRef.current) {
      URL.revokeObjectURL(blobRef.current);
      blobRef.current = null;
    }
    setBlobUrl(null);
  }, []);

  useEffect(() => {
    if (!target) {
      reqIdRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      setLoading(false);
      setError(null);
      setDirectUrl(null);
      revokeBlob();
      return;
    }

    const reqId = ++reqIdRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    revokeBlob();
    setLoading(true);
    setError(null);
    setDirectUrl(null);
    setResolvedContentType(target.contentType || 'application/pdf');
    setResolvedFileName(target.fileName);

    const loadPreview = async () => {
      try {
        const res = await apiFetch<{
          downloadUrl: string;
          fileName: string;
          contentType: string;
          expiresIn: number;
        }>(target.downloadEndpoint, {
          role,
          subCompanyId,
          signal: controller.signal,
        });
        if (reqId !== reqIdRef.current || controller.signal.aborted) return;

        setDirectUrl(res.downloadUrl);
        setResolvedContentType(res.contentType || target.contentType || 'application/pdf');
        setResolvedFileName(res.fileName || target.fileName);

        try {
          const blobRes = await fetch(res.downloadUrl, {
            credentials: res.downloadUrl.startsWith('/') ? 'include' : 'omit',
            signal: controller.signal,
          });
          if (reqId !== reqIdRef.current || controller.signal.aborted) return;

          if (!blobRes.ok) {
            setDirectUrl(null);
            setError(`Failed to load document file (HTTP ${blobRes.status}).`);
            return;
          }
          const blob = await blobRes.blob();
          const objectUrl = URL.createObjectURL(blob);
          if (reqId !== reqIdRef.current || controller.signal.aborted) {
            URL.revokeObjectURL(objectUrl);
            return;
          }
          blobRef.current = objectUrl;
          setBlobUrl(objectUrl);
        } catch (fetchErr: unknown) {
          if (
            reqId !== reqIdRef.current ||
            controller.signal.aborted ||
            (fetchErr instanceof DOMException && fetchErr.name === 'AbortError')
          ) {
            return;
          }
          // Fallback to direct signed URL if cross-origin blob fetch is restricted
        }
      } catch (err: unknown) {
        if (
          reqId !== reqIdRef.current ||
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return;
        }
        setError(err instanceof Error ? err.message : 'Unable to load plan document preview.');
      } finally {
        if (reqId === reqIdRef.current) {
          setLoading(false);
        }
      }
    };

    void loadPreview();

    return () => {
      controller.abort();
    };
  }, [target, role, subCompanyId, revokeBlob]);

  useEffect(() => {
    return () => {
      reqIdRef.current += 1;
      abortRef.current?.abort();
      if (blobRef.current) {
        URL.revokeObjectURL(blobRef.current);
        blobRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [target, onClose]);

  if (!target) return null;

  const isImage = resolvedContentType.toLowerCase().startsWith('image/');
  const previewSrc = blobUrl ?? directUrl;

  return (
    <div
      className="fixed inset-0 z-[85] bg-black/60 flex items-center justify-center p-3 sm:p-6"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="plan-quick-view-title"
        onClick={(e) => e.stopPropagation()}
        className="bg-white rounded-xl border border-[#E3E3DE] w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden shadow-2xl"
      >
        <div className="bg-[#0E1320] text-white px-4 py-3 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <FileText className="w-4 h-4 text-[#FCAE1A] shrink-0" />
              <h2
                id="plan-quick-view-title"
                className="font-display font-bold text-sm sm:text-base leading-snug break-words"
              >
                {target.title}
              </h2>
              {target.badgeText ? (
                <span
                  className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${
                    target.badgeCls ?? 'bg-[#FCAE1A] text-[#111111]'
                  }`}
                >
                  {target.badgeText}
                </span>
              ) : null}
            </div>
            <p className="text-xs text-[#C8C8C4] mt-0.5 break-all">
              {target.subtitle ? `${target.subtitle} · ` : ''}
              {resolvedFileName}
              {target.fileSizeBytes ? ` (${formatPlanFileSize(target.fileSizeBytes)})` : ''}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {directUrl ? (
              <>
                <a
                  href={directUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-h-[44px] sm:min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-white/25 text-xs font-semibold text-white hover:bg-white/10"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Open Tab</span>
                </a>
                <a
                  href={blobUrl ?? directUrl}
                  download={resolvedFileName}
                  className="min-h-[44px] sm:min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-[#FCAE1A] text-[#111111] text-xs font-display font-bold hover:bg-[#E59C12]"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download</span>
                </a>
              </>
            ) : null}
            <button
              type="button"
              aria-label="Close document preview"
              onClick={onClose}
              className="min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-[34px] inline-flex items-center justify-center rounded text-[#C8C8C4] hover:text-white hover:bg-white/10 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 bg-[#F4F4F1] overflow-auto p-3 flex items-center justify-center min-h-[55vh]">
          {loading ? (
            <div className="text-xs text-[#5F5F5A]">Loading plan preview…</div>
          ) : error ? (
            <div className="bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] rounded-md px-4 py-3 text-xs break-words">
              {error}
            </div>
          ) : previewSrc ? (
            isImage ? (
              <img
                src={previewSrc}
                alt={resolvedFileName}
                className="max-h-[68vh] max-w-full object-contain rounded border border-[#E3E3DE] bg-white"
              />
            ) : (
              <iframe
                src={previewSrc}
                title={resolvedFileName}
                className="w-full h-[68vh] rounded border border-[#E3E3DE] bg-white"
              />
            )
          ) : (
            <div className="text-xs text-[#5F5F5A]">Preview unavailable.</div>
          )}
        </div>
      </div>
    </div>
  );
}

interface PlanLibraryFormState {
  planName: string;
  modelName: string;
  defaultElevation: string;
  defaultGarageHanding: GarageHanding;
  baseFinishedSqFt: number;
  baseGarageSqFt: number;
  porchSqFt: string;
  rearPorchSqFt: string;
  bedrooms: number;
  baths: number;
  stories: number;
  plateHeightFt: number;
  roofPitch: string;
  exteriorFinishMix: string;
  notes: string;
  defaultTakeoffMetrics: HomeTakeoffMetrics | null;
  masterPlanFileName: string | null;
  masterPlanStorageKey: string | null;
  masterPlanContentType: string | null;
  masterPlanFileSizeBytes: number | null;
}

function createEmptyPlanForm(): PlanLibraryFormState {
  return {
    planName: '',
    modelName: '',
    defaultElevation: 'Modern Desert',
    defaultGarageHanding: 'Right',
    baseFinishedSqFt: 2400,
    baseGarageSqFt: 650,
    porchSqFt: '',
    rearPorchSqFt: '',
    bedrooms: 4,
    baths: 2.5,
    stories: 1,
    plateHeightFt: 9,
    roofPitch: '5:12',
    exteriorFinishMix: 'Stucco + Stone',
    notes: '',
    defaultTakeoffMetrics: null,
    masterPlanFileName: null,
    masterPlanStorageKey: null,
    masterPlanContentType: null,
    masterPlanFileSizeBytes: null,
  };
}

function formFromPlanDto(plan: PlanLibraryItemDTO): PlanLibraryFormState {
  const handing: GarageHanding =
    plan.defaultGarageHanding === 'Left' ||
    plan.defaultGarageHanding === 'Right' ||
    plan.defaultGarageHanding === 'Detached' ||
    plan.defaultGarageHanding === 'N/A'
      ? plan.defaultGarageHanding
      : 'Right';
  return {
    planName: plan.planName,
    modelName: plan.modelName ?? '',
    defaultElevation: plan.defaultElevation,
    defaultGarageHanding: handing,
    baseFinishedSqFt: plan.baseFinishedSqFt,
    baseGarageSqFt: plan.baseGarageSqFt,
    porchSqFt: plan.porchSqFt !== null && plan.porchSqFt !== undefined ? String(plan.porchSqFt) : '',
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
    notes: plan.notes ?? '',
    defaultTakeoffMetrics: plan.defaultTakeoffMetrics ?? null,
    masterPlanFileName: plan.masterPlanFileName ?? null,
    masterPlanStorageKey: plan.masterPlanStorageKey ?? null,
    masterPlanContentType: plan.masterPlanContentType ?? null,
    masterPlanFileSizeBytes: plan.masterPlanFileSizeBytes ?? null,
  };
}

function parseOptionalInt(val: string): number | null {
  const trimmed = val.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num);
}

export function PlanLibraryModal({
  isOpen,
  onClose,
  plans,
  loading = false,
  role,
  subCompanyId,
  onPlansChanged,
  onSelectPlan,
}: {
  isOpen: boolean;
  onClose: () => void;
  plans: PlanLibraryItemDTO[];
  loading?: boolean;
  role: UserRole;
  subCompanyId: string;
  onPlansChanged: () => Promise<void> | void;
  onSelectPlan?: (plan: PlanLibraryItemDTO) => void;
}) {
  const [mode, setMode] = useState<'list' | 'form' | 'takeoffs'>('list');
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
  const [takeoffsPlan, setTakeoffsPlan] = useState<PlanLibraryItemDTO | null>(null);
  const [takeoffRows, setTakeoffRows] = useState<
    Array<{
      costCode: string;
      costCodeName: string;
      classificationName: string;
      quantity: string;
      unit: string;
      sourceNote: string;
    }>
  >([]);
  const [takeoffsLoading, setTakeoffsLoading] = useState(false);
  const [takeoffsSaving, setTakeoffsSaving] = useState(false);
  const [addCostCode, setAddCostCode] = useState('');
  const [form, setForm] = useState<PlanLibraryFormState>(createEmptyPlanForm);
  const [saving, setSaving] = useState(false);
  const [uploadingMaster, setUploadingMaster] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [extractNotes, setExtractNotes] = useState<string[]>([]);
  const [extractSource, setExtractSource] = useState<'gemini' | 'filename_fallback' | null>(null);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const [quickViewTarget, setQuickViewTarget] = useState<PlanQuickViewTarget | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setMode('list');
      setEditingPlanId(null);
      setTakeoffsPlan(null);
      setTakeoffRows([]);
      setAddCostCode('');
      setNotice(null);
      setConfirmArchiveId(null);
      setExtractNotes([]);
      setExtractSource(null);
      setQuickViewTarget(null);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !quickViewTarget) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose, quickViewTarget]);

  if (!isOpen) return null;

  const openCreateForm = () => {
    setEditingPlanId(null);
    setTakeoffsPlan(null);
    setForm(createEmptyPlanForm());
    setExtractNotes([]);
    setExtractSource(null);
    setNotice(null);
    setMode('form');
  };

  const openEditForm = (plan: PlanLibraryItemDTO) => {
    setEditingPlanId(plan.id);
    setTakeoffsPlan(plan);
    setForm(formFromPlanDto(plan));
    setExtractNotes([]);
    setExtractSource(null);
    setNotice(null);
    setMode('form');
  };

  const loadTakeoffsForPlan = async (plan: PlanLibraryItemDTO) => {
    setTakeoffsLoading(true);
    setTakeoffRows([]);
    setAddCostCode('');
    try {
      const res = await apiFetch<{ planId: string; quantities: PlanLibraryQuantityDTO[] }>(
        `/api/plan-library/${plan.id}/quantities`,
        { role, subCompanyId }
      );
      setTakeoffRows(
        (res.quantities ?? []).map((q) => ({
          costCode: q.costCode,
          costCodeName: q.costCodeName,
          classificationName: q.classificationName,
          quantity: String(q.quantity),
          unit: q.unit,
          sourceNote: q.sourceNote ?? '',
        }))
      );
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Unable to load saved takeoffs for this plan.',
      });
    } finally {
      setTakeoffsLoading(false);
    }
  };

  const openTakeoffsPanel = (plan: PlanLibraryItemDTO) => {
    setEditingPlanId(plan.id);
    setTakeoffsPlan(plan);
    setForm(formFromPlanDto(plan));
    setNotice(null);
    setMode('takeoffs');
    void loadTakeoffsForPlan(plan);
  };

  const handleAddTakeoffCostCode = () => {
    if (!addCostCode) return;
    const def = COST_CODES.find((c) => c.code === addCostCode);
    if (!def) return;
    if (takeoffRows.some((r) => r.costCode === def.code)) return;
    setTakeoffRows((prev) => [
      ...prev,
      {
        costCode: def.code,
        costCodeName: def.name,
        classificationName: def.classificationName,
        quantity: '1',
        unit: 'LS',
        sourceNote: '',
      },
    ]);
    setAddCostCode('');
  };

  const handleSaveTakeoffs = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!takeoffsPlan) return;

    const payloadQuantities: Array<{
      costCode: string;
      quantity: number;
      unit: string;
      sourceNote: string | null;
    }> = [];

    for (const row of takeoffRows) {
      const qty = Number(row.quantity);
      if (!Number.isFinite(qty) || qty <= 0) {
        setNotice({
          type: 'err',
          text: `Quantity for ${row.costCode} (${row.costCodeName}) must be greater than 0.`,
        });
        return;
      }
      const unit = row.unit.trim() || 'LS';
      payloadQuantities.push({
        costCode: row.costCode,
        quantity: qty,
        unit,
        sourceNote: row.sourceNote.trim() || null,
      });
    }

    setTakeoffsSaving(true);
    setNotice(null);
    try {
      const res = await apiFetch<{
        planId: string;
        quantities: PlanLibraryQuantityDTO[];
        quantityCount: number;
      }>(`/api/plan-library/${takeoffsPlan.id}/quantities`, {
        method: 'PUT',
        role,
        subCompanyId,
        body: JSON.stringify({ quantities: payloadQuantities }),
      });

      setTakeoffRows(
        (res.quantities ?? []).map((q) => ({
          costCode: q.costCode,
          costCodeName: q.costCodeName,
          classificationName: q.classificationName,
          quantity: String(q.quantity),
          unit: q.unit,
          sourceNote: q.sourceNote ?? '',
        }))
      );
      setTakeoffsPlan((prev) =>
        prev ? { ...prev, quantityCount: res.quantityCount ?? payloadQuantities.length } : prev
      );
      setNotice({
        type: 'ok',
        text: `Saved ${res.quantityCount ?? payloadQuantities.length} takeoff quantities for "${takeoffsPlan.planName}".`,
      });
      await onPlansChanged();
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to save plan takeoff quantities.',
      });
    } finally {
      setTakeoffsSaving(false);
    }
  };

  const handleMasterFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const contentType = resolvePlanMimeType(file);
    if (!['application/pdf', 'image/png', 'image/jpeg', 'image/webp'].includes(contentType)) {
      setNotice({
        type: 'err',
        text: 'Only PDF, PNG, JPEG, and WebP master plan files are supported.',
      });
      e.target.value = '';
      return;
    }
    if (file.size <= 0) {
      setNotice({ type: 'err', text: 'Selected file is empty.' });
      e.target.value = '';
      return;
    }

    setUploadingMaster(true);
    setNotice(null);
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
          purpose: 'library',
        }),
      });

      await uploadFileToPresignedUrl(uploadMeta.uploadUrl, file, {
        contentType,
        role,
        subCompanyId,
      });

      setForm((prev) => ({
        ...prev,
        masterPlanFileName: file.name,
        masterPlanStorageKey: uploadMeta.storageKey,
        masterPlanContentType: contentType,
        masterPlanFileSizeBytes: file.size,
      }));
      setNotice({
        type: 'ok',
        text:
          file.size > MAX_PLAN_EXTRACT_BYTES
            ? `Uploaded master plan "${file.name}" (${formatPlanFileSize(file.size)}). Files over 20 MB are staged without automatic sheet extraction.`
            : `Uploaded master plan "${file.name}". You can now click "Auto-Fill Fields from PDF" or save the plan.`,
      });
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to upload master plan file.',
      });
    } finally {
      setUploadingMaster(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleAutoFillFromPdf = async () => {
    if (!form.masterPlanStorageKey || !form.masterPlanFileName || !form.masterPlanContentType) {
      return;
    }
    if (
      form.masterPlanFileSizeBytes !== null &&
      form.masterPlanFileSizeBytes > MAX_PLAN_EXTRACT_BYTES
    ) {
      setNotice({
        type: 'ok',
        text: 'Automatic sheet extraction is skipped for files over 20 MB. Your master plan PDF remains staged.',
      });
      return;
    }
    setExtracting(true);
    setNotice(null);
    try {
      const res = await apiFetch<{ extracted: ExtractedPlanSpecs }>('/api/plan-library/extract', {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify({
          storageKey: form.masterPlanStorageKey,
          fileName: form.masterPlanFileName,
          contentType: form.masterPlanContentType,
        }),
      });
      const ex = res.extracted;
      setForm((prev) => {
        const handing: GarageHanding =
          ex.garageHanding === 'Left' ||
          ex.garageHanding === 'Right' ||
          ex.garageHanding === 'Detached' ||
          ex.garageHanding === 'N/A'
            ? ex.garageHanding
            : prev.defaultGarageHanding;
        return {
          ...prev,
          planName: ex.planName ? ex.planName : prev.planName,
          modelName: ex.modelName ? ex.modelName : prev.modelName,
          defaultElevation: ex.elevation ? ex.elevation : prev.defaultElevation,
          defaultGarageHanding: handing,
          baseFinishedSqFt:
            ex.finishedSqFt && ex.finishedSqFt > 0
              ? Math.round(ex.finishedSqFt)
              : prev.baseFinishedSqFt,
          baseGarageSqFt:
            ex.garageSqFt !== null && ex.garageSqFt !== undefined
              ? Math.round(ex.garageSqFt)
              : prev.baseGarageSqFt,
          porchSqFt:
            ex.porchSqFt !== null && ex.porchSqFt !== undefined
              ? String(Math.round(ex.porchSqFt))
              : prev.porchSqFt,
          rearPorchSqFt:
            ex.rearPorchSqFt !== null && ex.rearPorchSqFt !== undefined
              ? String(Math.round(ex.rearPorchSqFt))
              : prev.rearPorchSqFt,
          bedrooms: ex.bedrooms && ex.bedrooms > 0 ? Math.round(ex.bedrooms) : prev.bedrooms,
          baths: ex.baths && ex.baths > 0 ? ex.baths : prev.baths,
          stories: ex.stories && ex.stories > 0 ? Math.round(ex.stories) : prev.stories,
          plateHeightFt:
            ex.plateHeightFt && ex.plateHeightFt > 0 ? ex.plateHeightFt : prev.plateHeightFt,
          roofPitch: ex.roofPitch ? ex.roofPitch : prev.roofPitch,
          exteriorFinishMix: ex.exteriorFinishMix ? ex.exteriorFinishMix : prev.exteriorFinishMix,
          defaultTakeoffMetrics: ex.takeoffMetrics ?? prev.defaultTakeoffMetrics,
        };
      });
      setExtractSource(ex.extractionSource);
      setExtractNotes(ex.notes ?? []);
      setNotice({
        type: 'ok',
        text:
          ex.extractionSource === 'gemini'
            ? 'Auto-filled fields from master plan PDF via Gemini extraction.'
            : 'Applied filename fallback values (review fields before saving).',
      });
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to extract specs from PDF.',
      });
    } finally {
      setExtracting(false);
    }
  };

  const handleSavePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setNotice(null);
    try {
      const payload = {
        planName: form.planName.trim(),
        modelName: form.modelName.trim() || null,
        defaultElevation: form.defaultElevation.trim() || 'Standard',
        defaultGarageHanding: form.defaultGarageHanding,
        baseFinishedSqFt: Math.round(form.baseFinishedSqFt),
        baseGarageSqFt: Math.round(form.baseGarageSqFt),
        porchSqFt: parseOptionalInt(form.porchSqFt),
        rearPorchSqFt: parseOptionalInt(form.rearPorchSqFt),
        bedrooms: Math.round(form.bedrooms),
        baths: form.baths,
        stories: Math.round(form.stories),
        plateHeightFt: form.plateHeightFt,
        roofPitch: form.roofPitch.trim() || '5:12',
        exteriorFinishMix: form.exteriorFinishMix.trim() || 'Stucco + Stone',
        defaultTakeoffMetrics: form.defaultTakeoffMetrics,
        masterPlanFileName: form.masterPlanFileName,
        masterPlanStorageKey: form.masterPlanStorageKey,
        masterPlanContentType: form.masterPlanContentType,
        masterPlanFileSizeBytes: form.masterPlanFileSizeBytes,
        notes: form.notes.trim() || null,
      };

      if (editingPlanId) {
        await apiFetch<{ plan: PlanLibraryItemDTO }>(`/api/plan-library/${editingPlanId}`, {
          method: 'PATCH',
          role,
          subCompanyId,
          body: JSON.stringify(payload),
        });
        setNotice({ type: 'ok', text: `Updated standard plan "${payload.planName}".` });
      } else {
        await apiFetch<{ plan: PlanLibraryItemDTO }>('/api/plan-library', {
          method: 'POST',
          role,
          subCompanyId,
          body: JSON.stringify(payload),
        });
        setNotice({ type: 'ok', text: `Added standard plan "${payload.planName}" to library.` });
      }

      await onPlansChanged();
      setMode('list');
      setEditingPlanId(null);
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to save standard plan.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleArchivePlan = async (plan: PlanLibraryItemDTO) => {
    setArchivingId(plan.id);
    setNotice(null);
    try {
      await apiFetch<{ ok: boolean; id: string }>(`/api/plan-library/${plan.id}`, {
        method: 'DELETE',
        role,
        subCompanyId,
      });
      setConfirmArchiveId(null);
      setNotice({ type: 'ok', text: `Archived "${plan.planName}" from active library.` });
      await onPlansChanged();
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to archive standard plan.',
      });
    } finally {
      setArchivingId(null);
    }
  };

  return (
    <>
      <div
        className="fixed inset-0 z-[75] flex items-center justify-center p-3 sm:p-4 bg-black/55"
        role="dialog"
        aria-modal="true"
        aria-labelledby="plan-library-modal-title"
        onClick={onClose}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="bg-white border border-[#E3E3DE] rounded-xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden shadow-2xl"
        >
          <div className="bg-[#0E1320] text-white px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <h2
                id="plan-library-modal-title"
                className="text-base sm:text-lg font-display font-bold leading-snug"
              >
                Standard House Plan Library
              </h2>
              <p className="text-xs text-[#C8C8C4] mt-0.5">
                Manage Interstate&apos;s master floor plans, standard specs, and reference PDFs.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {mode === 'list' ? (
                <button
                  type="button"
                  onClick={openCreateForm}
                  className="min-h-[44px] sm:min-h-[36px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-[#FCAE1A] text-[#111111] text-xs font-display font-bold hover:bg-[#E59C12] cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Standard Plan</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setMode('list');
                    setEditingPlanId(null);
                    setTakeoffsPlan(null);
                    setNotice(null);
                  }}
                  className="min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-md border border-white/25 text-xs font-semibold text-white hover:bg-white/10 cursor-pointer"
                >
                  ← Back to Library
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                aria-label="Close Standard Plan Library"
                className="min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] inline-flex items-center justify-center rounded-md text-[#C8C8C4] hover:text-white hover:bg-white/10 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="p-4 sm:p-6 overflow-y-auto overflow-x-hidden flex-1 space-y-4">
            {notice ? (
              <div
                role="status"
                className={`rounded-md px-3.5 py-2.5 text-xs border flex items-start justify-between gap-2 break-words ${
                  notice.type === 'err'
                    ? 'bg-[#FEF2F2] border-[#FECACA] text-[#991B1B]'
                    : 'bg-[#DCFCE7] border-[#BBF7D0] text-[#166534]'
                }`}
              >
                <span>{notice.text}</span>
                <button
                  type="button"
                  onClick={() => setNotice(null)}
                  className="underline shrink-0 cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            ) : null}

            {(mode === 'form' || mode === 'takeoffs') && editingPlanId && takeoffsPlan ? (
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E3E3DE]">
                <div className="text-xs font-display font-bold text-[#111111]">
                  {takeoffsPlan.planName}
                  {takeoffsPlan.modelName ? (
                    <span className="font-sans font-normal text-[#5F5F5A]">
                      {' '}
                      ({takeoffsPlan.modelName})
                    </span>
                  ) : null}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setNotice(null);
                      setMode('form');
                    }}
                    className={`min-h-[44px] sm:min-h-[34px] px-3 py-1.5 rounded-md text-xs font-display font-semibold border transition-colors cursor-pointer ${
                      mode === 'form'
                        ? 'bg-[#111111] text-white border-[#111111]'
                        : 'bg-white text-[#3B3B38] border-[#E3E3DE] hover:bg-[#F4F4F1]'
                    }`}
                  >
                    Plan Specs
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setNotice(null);
                      if (mode !== 'takeoffs') {
                        setMode('takeoffs');
                        void loadTakeoffsForPlan(takeoffsPlan);
                      }
                    }}
                    className={`min-h-[44px] sm:min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-display font-semibold border transition-colors cursor-pointer ${
                      mode === 'takeoffs'
                        ? 'bg-[#111111] text-white border-[#111111]'
                        : 'bg-white text-[#3B3B38] border-[#E3E3DE] hover:bg-[#F4F4F1]'
                    }`}
                  >
                    <Layers className="w-3.5 h-3.5" />
                    <span>
                      Saved Takeoffs ({mode === 'takeoffs' && !takeoffsLoading ? takeoffRows.length : takeoffsPlan.quantityCount})
                    </span>
                  </button>
                </div>
              </div>
            ) : null}

            {mode === 'list' ? (
              loading ? (
                <div className="border border-[#E3E3DE] rounded-lg px-4 py-10 text-center text-xs text-[#5F5F5A]">
                  Loading standard plans…
                </div>
              ) : plans.length === 0 ? (
                <div className="border border-dashed border-[#E3E3DE] rounded-lg px-4 py-10 text-center space-y-3">
                  <p className="text-xs text-[#5F5F5A]">
                    No active standard plans in the library yet.
                  </p>
                  <button
                    type="button"
                    onClick={openCreateForm}
                    className="min-h-[44px] px-4 py-2 rounded-md bg-[#111111] text-white text-xs font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] cursor-pointer"
                  >
                    + Add First Standard Plan
                  </button>
                </div>
              ) : (
                <div className="space-y-3">
                  {plans.map((plan) => {
                    const isConfirming = confirmArchiveId === plan.id;
                    const isArchiving = archivingId === plan.id;
                    return (
                      <article
                        key={plan.id}
                        className="border border-[#E3E3DE] rounded-lg p-4 bg-white space-y-3"
                      >
                        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="font-display font-bold text-sm sm:text-base text-[#111111] break-words">
                                {plan.planName}
                              </h3>
                              {plan.modelName ? (
                                <span className="text-xs text-[#5F5F5A]">({plan.modelName})</span>
                              ) : null}
                              {plan.hasMasterPlanFile ? (
                                <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[#DCFCE7] text-[#166534]">
                                  <FileText className="w-3 h-3" />
                                  Master Plan PDF
                                </span>
                              ) : (
                                <span className="inline-block text-[11px] font-medium px-2 py-0.5 rounded-full bg-[#F4F4F1] text-[#5F5F5A]">
                                  No Master PDF
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-[#3B3B38] tabular-nums">
                              {plan.baseFinishedSqFt.toLocaleString()} sq ft +{' '}
                              {plan.baseGarageSqFt.toLocaleString()} gar · {plan.bedrooms}bd /{' '}
                              {plan.baths}ba · {plan.stories}-story · {plan.plateHeightFt ?? 9}ft
                              plate · {plan.roofPitch} pitch
                            </div>
                            <div className="text-xs text-[#5F5F5A]">
                              Elevation: <strong className="text-[#111111]">{plan.defaultElevation}</strong>{' '}
                              · Garage: {plan.defaultGarageHanding} · Finish:{' '}
                              {plan.exteriorFinishMix}
                              {plan.porchSqFt || plan.rearPorchSqFt
                                ? ` · Porch ${plan.porchSqFt ?? 0} sf / Rear ${plan.rearPorchSqFt ?? 0} sf`
                                : ''}
                            </div>
                            {plan.notes ? (
                              <p className="text-xs text-[#5F5F5A] pt-0.5 break-words">
                                {plan.notes}
                              </p>
                            ) : null}
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            {onSelectPlan ? (
                              <button
                                type="button"
                                onClick={() => {
                                  onSelectPlan(plan);
                                  onClose();
                                }}
                                className="min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-md bg-[#FCAE1A] text-[#111111] text-xs font-display font-bold hover:bg-[#E59C12] cursor-pointer"
                              >
                                Use in Intake
                              </button>
                            ) : null}
                            {plan.hasMasterPlanFile ? (
                              <button
                                type="button"
                                onClick={() =>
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
                                className="min-h-[44px] sm:min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-[#E3E3DE] bg-[#F4F4F1] text-xs font-semibold text-[#111111] hover:bg-[#E3E3DE] cursor-pointer"
                              >
                                <Eye className="w-3.5 h-3.5 text-[#8A5A00]" />
                                <span>View PDF</span>
                              </button>
                            ) : null}
                            <button
                              type="button"
                              onClick={() => openTakeoffsPanel(plan)}
                              className="min-h-[44px] sm:min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-[#E3E3DE] bg-white text-xs font-semibold text-[#111111] hover:bg-[#F4F4F1] cursor-pointer"
                            >
                              <Layers className="w-3.5 h-3.5 text-[#8A5A00]" />
                              <span>Saved Takeoffs ({plan.quantityCount})</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => openEditForm(plan)}
                              className="min-h-[44px] sm:min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-[#E3E3DE] bg-white text-xs font-semibold text-[#111111] hover:bg-[#F4F4F1] cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                              <span>Edit</span>
                            </button>
                            {isConfirming ? (
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={isArchiving}
                                  onClick={() => void handleArchivePlan(plan)}
                                  className="min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-md bg-[#991B1B] text-white text-xs font-semibold disabled:opacity-60 cursor-pointer"
                                >
                                  {isArchiving ? 'Archiving…' : 'Confirm'}
                                </button>
                                <button
                                  type="button"
                                  disabled={isArchiving}
                                  onClick={() => setConfirmArchiveId(null)}
                                  className="min-h-[44px] sm:min-h-[36px] px-2.5 py-1.5 rounded-md border border-[#E3E3DE] text-xs font-semibold text-[#3B3B38] cursor-pointer"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmArchiveId(plan.id)}
                                className="min-h-[44px] sm:min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-[#FECACA] bg-[#FEF2F2] text-xs font-semibold text-[#991B1B] hover:bg-[#FEE2E2] cursor-pointer"
                              >
                                <Archive className="w-3.5 h-3.5" />
                                <span>Archive</span>
                              </button>
                            )}
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )
            ) : mode === 'takeoffs' && takeoffsPlan ? (
              <form onSubmit={handleSaveTakeoffs} className="space-y-4">
                <div className="bg-[#F4F4F1]/70 border border-[#E3E3DE] rounded-lg p-3.5 space-y-2.5">
                  <div className="text-xs text-[#3B3B38]">
                    Default takeoff quantities &amp; units copied into new estimates when creating a
                    home from <strong className="text-[#111111]">{takeoffsPlan.planName}</strong>.
                    Subcontractor pricing stays fresh per job.
                  </div>
                  <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <select
                      aria-label="Add cost code takeoff"
                      value={addCostCode}
                      onChange={(e) => setAddCostCode(e.target.value)}
                      className="flex-1 min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-1.5 text-base sm:text-xs text-[#111111]"
                    >
                      <option value="">+ Add Cost Code to Saved Takeoffs…</option>
                      {COST_CODES.filter(
                        (cc) => !takeoffRows.some((r) => r.costCode === cc.code)
                      ).map((cc) => (
                        <option key={cc.code} value={cc.code}>
                          {cc.code} — {cc.name} ({cc.classificationName})
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={!addCostCode}
                      onClick={handleAddTakeoffCostCode}
                      className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] inline-flex items-center justify-center gap-1.5 px-4 py-1.5 rounded-md bg-[#111111] text-white text-xs font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] disabled:opacity-45 cursor-pointer shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add</span>
                    </button>
                  </div>
                </div>

                {takeoffsLoading ? (
                  <div className="border border-[#E3E3DE] rounded-lg px-4 py-8 text-center text-xs text-[#5F5F5A]">
                    Loading saved takeoffs…
                  </div>
                ) : takeoffRows.length === 0 ? (
                  <div className="border border-dashed border-[#E3E3DE] rounded-lg px-4 py-8 text-center text-xs text-[#5F5F5A]">
                    No saved takeoff quantities yet. Add a cost code above or use &quot;Save to Plan
                    Library&quot; from an existing home estimate.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {takeoffRows.map((row) => (
                      <div
                        key={row.costCode}
                        className="border border-[#E3E3DE] rounded-lg p-3 bg-white space-y-2.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-xs font-display font-bold text-[#111111] break-words">
                              <span className="font-mono text-[#8A5A00]">{row.costCode}</span> —{' '}
                              {row.costCodeName}
                            </div>
                            <div className="text-[11px] text-[#5F5F5A]">
                              {row.classificationName}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              setTakeoffRows((prev) =>
                                prev.filter((r) => r.costCode !== row.costCode)
                              )
                            }
                            aria-label={`Remove ${row.costCode}`}
                            className="min-h-[44px] sm:min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#FECACA] bg-[#FEF2F2] text-[11px] font-semibold text-[#991B1B] hover:bg-[#FEE2E2] cursor-pointer shrink-0"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Remove</span>
                          </button>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                          <div className="sm:col-span-3">
                            <label className="block text-[11px] font-semibold text-[#3B3B38] mb-1">
                              Quantity *
                            </label>
                            <input
                              type="number"
                              min={0.01}
                              step="any"
                              required
                              aria-label={`${row.costCode} Quantity`}
                              value={row.quantity}
                              onChange={(e) => {
                                const val = e.target.value;
                                setTakeoffRows((prev) =>
                                  prev.map((r) =>
                                    r.costCode === row.costCode ? { ...r, quantity: val } : r
                                  )
                                );
                              }}
                              className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] rounded-md px-3 py-1.5 text-base sm:text-xs text-[#111111] tabular-nums"
                            />
                          </div>
                          <div className="sm:col-span-3">
                            <label className="block text-[11px] font-semibold text-[#3B3B38] mb-1">
                              Unit *
                            </label>
                            <input
                              required
                              maxLength={32}
                              aria-label={`${row.costCode} Unit`}
                              placeholder="LS"
                              value={row.unit}
                              onChange={(e) => {
                                const val = e.target.value;
                                setTakeoffRows((prev) =>
                                  prev.map((r) =>
                                    r.costCode === row.costCode ? { ...r, unit: val } : r
                                  )
                                );
                              }}
                              className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] rounded-md px-3 py-1.5 text-base sm:text-xs text-[#111111]"
                            />
                          </div>
                          <div className="sm:col-span-6">
                            <label className="block text-[11px] font-semibold text-[#3B3B38] mb-1">
                              Source Note
                            </label>
                            <input
                              maxLength={500}
                              aria-label={`${row.costCode} Source Note`}
                              placeholder="e.g. Captured from CH-25"
                              value={row.sourceNote}
                              onChange={(e) => {
                                const val = e.target.value;
                                setTakeoffRows((prev) =>
                                  prev.map((r) =>
                                    r.costCode === row.costCode ? { ...r, sourceNote: val } : r
                                  )
                                );
                              }}
                              className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] rounded-md px-3 py-1.5 text-base sm:text-xs text-[#111111]"
                            />
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="flex flex-col-reverse sm:flex-row justify-end gap-2 pt-3 border-t border-[#E3E3DE]">
                  <button
                    type="button"
                    onClick={() => {
                      setMode('list');
                      setEditingPlanId(null);
                      setTakeoffsPlan(null);
                      setNotice(null);
                    }}
                    className="w-full sm:w-auto min-h-[44px] px-4 py-2 rounded-md border border-[#E3E3DE] text-xs font-display font-semibold text-[#3B3B38] hover:bg-[#F4F4F1] cursor-pointer"
                  >
                    Back to Library
                  </button>
                  <button
                    type="submit"
                    disabled={takeoffsSaving || takeoffsLoading}
                    className="w-full sm:w-auto min-h-[44px] px-5 py-2 rounded-md bg-[#FCAE1A] text-[#111111] text-xs font-display font-bold hover:bg-[#111111] hover:text-white disabled:opacity-60 transition-colors cursor-pointer"
                  >
                    {takeoffsSaving ? 'Saving Takeoffs…' : 'Save Takeoffs'}
                  </button>
                </div>
              </form>
            ) : (
              <form onSubmit={handleSavePlan} className="space-y-4">
                <div className="bg-[#F4F4F1]/70 border border-[#E3E3DE] rounded-lg p-4 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-display font-bold text-[#111111]">
                        Master Reference Plan PDF (Optional)
                      </div>
                      <p className="text-[11px] text-[#5F5F5A]">
                        Upload the standard floor plan PDF/image to store in the library and auto-fill
                        specs below.
                      </p>
                    </div>
                    {form.masterPlanStorageKey ? (
                      <button
                        type="button"
                        disabled={
                          extracting ||
                          uploadingMaster ||
                          (form.masterPlanFileSizeBytes !== null &&
                            form.masterPlanFileSizeBytes > MAX_PLAN_EXTRACT_BYTES)
                        }
                        title={
                          form.masterPlanFileSizeBytes !== null &&
                          form.masterPlanFileSizeBytes > MAX_PLAN_EXTRACT_BYTES
                            ? 'Automatic sheet extraction is limited to files up to 20 MB'
                            : undefined
                        }
                        onClick={() => void handleAutoFillFromPdf()}
                        className="w-full sm:w-auto min-h-[44px] sm:min-h-[36px] inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-md bg-[#111111] text-white text-xs font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] disabled:opacity-60 transition-colors cursor-pointer shrink-0"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        <span>
                          {extracting
                            ? 'Extracting…'
                            : form.masterPlanFileSizeBytes !== null &&
                                form.masterPlanFileSizeBytes > MAX_PLAN_EXTRACT_BYTES
                              ? 'Over 20 MB (Manual Entry)'
                              : 'Auto-Fill Fields from PDF'}
                        </span>
                      </button>
                    ) : null}
                  </div>

                  <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <label className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-semibold text-[#111111] hover:bg-[#F4F4F1] cursor-pointer">
                      <Upload className="w-3.5 h-3.5" />
                      <span>
                        {uploadingMaster
                          ? 'Uploading PDF…'
                          : form.masterPlanFileName
                            ? 'Replace Master Plan File'
                            : 'Choose Master Plan PDF / Image'}
                      </span>
                      <input
                        ref={fileInputRef}
                        type="file"
                        disabled={uploadingMaster}
                        accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp"
                        onChange={(e) => void handleMasterFileChange(e)}
                        className="sr-only"
                      />
                    </label>
                    {form.masterPlanFileName ? (
                      <div className="flex flex-wrap items-center gap-2 text-xs text-[#166534] min-w-0">
                        <span className="font-medium break-all">
                          {form.masterPlanFileName}
                          {form.masterPlanFileSizeBytes
                            ? ` (${formatPlanFileSize(form.masterPlanFileSizeBytes)})`
                            : ''}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setForm((prev) => ({
                              ...prev,
                              masterPlanFileName: null,
                              masterPlanStorageKey: null,
                              masterPlanContentType: null,
                              masterPlanFileSizeBytes: null,
                            }))
                          }
                          className="min-h-[32px] px-2 py-0.5 rounded border border-[#FECACA] bg-white text-[11px] font-semibold text-[#991B1B] cursor-pointer"
                        >
                          Remove
                        </button>
                      </div>
                    ) : null}
                  </div>

                  {extractNotes.length > 0 ? (
                    <div className="rounded-md bg-white border border-[#E3E3DE] px-3 py-2 text-[11px] text-[#3B3B38] space-y-0.5">
                      <div className="font-semibold text-[#111111]">
                        Extraction Notes ({extractSource === 'gemini' ? 'Gemini AI' : 'Filename Fallback'}):
                      </div>
                      {extractNotes.map((n, i) => (
                        <div key={i}>• {n}</div>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Plan Name *
                    </label>
                    <input
                      required
                      placeholder="e.g. Zion 2450"
                      value={form.planName}
                      onChange={(e) => setForm((p) => ({ ...p, planName: e.target.value }))}
                      className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Model Name
                    </label>
                    <input
                      placeholder="e.g. Zion 2450-MD"
                      value={form.modelName}
                      onChange={(e) => setForm((p) => ({ ...p, modelName: e.target.value }))}
                      className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Default Elevation *
                    </label>
                    <input
                      required
                      placeholder="e.g. Modern Desert"
                      value={form.defaultElevation}
                      onChange={(e) => setForm((p) => ({ ...p, defaultElevation: e.target.value }))}
                      className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Default Garage Handing
                    </label>
                    <select
                      value={form.defaultGarageHanding}
                      onChange={(e) =>
                        setForm((p) => ({
                          ...p,
                          defaultGarageHanding: e.target.value as GarageHanding,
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
                      Base Finished / Garage Sq Ft *
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="number"
                        min={1}
                        required
                        aria-label="Base Finished Sq Ft"
                        value={form.baseFinishedSqFt}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, baseFinishedSqFt: Number(e.target.value) }))
                        }
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                      />
                      <input
                        type="number"
                        min={0}
                        required
                        aria-label="Base Garage Sq Ft"
                        value={form.baseGarageSqFt}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, baseGarageSqFt: Number(e.target.value) }))
                        }
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                      />
                    </div>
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
                        onChange={(e) => setForm((p) => ({ ...p, porchSqFt: e.target.value }))}
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                      />
                      <input
                        type="number"
                        min={0}
                        step={1}
                        aria-label="Rear Porch Sq Ft"
                        placeholder="Rear"
                        value={form.rearPorchSqFt}
                        onChange={(e) => setForm((p) => ({ ...p, rearPorchSqFt: e.target.value }))}
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Beds / Baths / Stories *
                    </label>
                    <div className="grid grid-cols-3 gap-2">
                      <input
                        type="number"
                        min={1}
                        step={1}
                        required
                        aria-label="Bedrooms"
                        value={form.bedrooms}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, bedrooms: Number(e.target.value) }))
                        }
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-2.5 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                      />
                      <input
                        type="number"
                        min={0.5}
                        step={0.5}
                        required
                        aria-label="Baths"
                        value={form.baths}
                        onChange={(e) => setForm((p) => ({ ...p, baths: Number(e.target.value) }))}
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-2.5 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                      />
                      <input
                        type="number"
                        min={1}
                        step={1}
                        required
                        aria-label="Stories"
                        value={form.stories}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, stories: Number(e.target.value) }))
                        }
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-2.5 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Plate Height (ft) *
                    </label>
                    <input
                      type="number"
                      min={7}
                      max={24}
                      step={0.5}
                      required
                      value={form.plateHeightFt}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, plateHeightFt: Number(e.target.value) }))
                      }
                      className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Roof Pitch *
                    </label>
                    <input
                      required
                      placeholder="e.g. 5:12"
                      value={form.roofPitch}
                      onChange={(e) => setForm((p) => ({ ...p, roofPitch: e.target.value }))}
                      className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                    />
                  </div>
                  <div className="sm:col-span-2 md:col-span-3">
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Exterior Finish Mix
                    </label>
                    <input
                      placeholder="e.g. Stucco + Stone + Board & Batten"
                      value={form.exteriorFinishMix}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, exteriorFinishMix: e.target.value }))
                      }
                      className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                    />
                  </div>
                  <div className="sm:col-span-2 md:col-span-3">
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Library Notes (Optional)
                    </label>
                    <textarea
                      rows={2}
                      placeholder="Standard plan notes, structural options, or typical lot fit..."
                      value={form.notes}
                      onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))}
                      className="w-full border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                    />
                  </div>
                </div>

                <div className="flex flex-col-reverse sm:flex-row justify-end gap-2 pt-3 border-t border-[#E3E3DE]">
                  <button
                    type="button"
                    onClick={() => {
                      setMode('list');
                      setEditingPlanId(null);
                      setNotice(null);
                    }}
                    className="w-full sm:w-auto min-h-[44px] px-4 py-2 rounded-md border border-[#E3E3DE] text-xs font-display font-semibold text-[#3B3B38] hover:bg-[#F4F4F1] cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving || uploadingMaster}
                    className="w-full sm:w-auto min-h-[44px] px-5 py-2 rounded-md bg-[#111111] text-white text-xs font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] disabled:opacity-60 transition-colors cursor-pointer"
                  >
                    {saving
                      ? 'Saving…'
                      : editingPlanId
                        ? 'Save Standard Plan'
                        : 'Create Standard Plan'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      </div>

      <PlanQuickViewModal
        target={quickViewTarget}
        role={role}
        subCompanyId={subCompanyId}
        onClose={() => setQuickViewTarget(null)}
      />
    </>
  );
}
