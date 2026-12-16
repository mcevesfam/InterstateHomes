'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, FileSpreadsheet } from 'lucide-react';
import { COST_CODES, canAccess, type HomeTakeoffMetrics } from '@interstate/shared';
import { ReauthModal } from '@/components/ReauthModal';
import { apiFetch, downloadApiFile, formatCurrencyExact } from '@/lib/api';
import { usePageContext } from '@/lib/page-context';
import { useRole } from '@/lib/role-context';

interface BudgetLineItem {
  costCode: string;
  costCodeName: string;
  baseBudgetCents: number;
  estimatedCents: number;
  estimatedFinalCents: number;
  signedPoCents: number;
  fixedCents: number;
  billsAndPosCents: number;
  finalBudgetCents: number;
  varianceCents: number;
  varianceVsBaseCents: number;
}

interface HomeTakeoffSummary {
  modelName?: string | null;
  parcelNumber?: string | null;
  zoning?: string | null;
  lotAreaSqFt?: number | null;
  lotPriceCents?: number | null;
  takeoffMetrics?: HomeTakeoffMetrics | null;
}

interface HomeBudgetSummary {
  homeId: string;
  homeCode: string;
  subdivisionName?: string;
  lot?: string;
  address?: string;
  planName: string;
  stage: string;
  estimateVersion: number;
  homeTakeoff?: HomeTakeoffSummary | null;
  canApprove: boolean;
  blockingCostCodes: Array<{ costCode: string; reason: string }>;
  lines: BudgetLineItem[];
  totalBaseBudgetCents: number;
  totalEstimatedCents: number;
  totalEstimatedFinalCents: number;
  totalSignedPoCents: number;
  totalFixedCents: number;
  totalBillsAndPosCents: number;
  totalFinalBudgetCents: number;
  totalVarianceCents: number;
  totalVarianceVsBaseCents: number;
}

interface BudgetResponse {
  budgets: HomeBudgetSummary[];
  liveJobCostRows: Array<{
    homeId?: string;
    homeCode: string;
    costCode: string;
    costCodeName: string;
    budgetCents: number;
    source: string;
    loadedAt: string;
  }>;
}

interface ActionNotice {
  type: 'ok' | 'err';
  text: string;
  details?: string[];
}

const TAKEOFF_KPI_DEFS: Array<{ key: keyof HomeTakeoffMetrics; label: string; unit: string }> = [
  { key: 'plumbingFixtures', label: 'Plumbing Fixtures', unit: 'EA' },
  { key: 'carpetSqFt', label: 'Carpet', unit: 'sq ft' },
  { key: 'lvpSqFt', label: 'LVP', unit: 'sq ft' },
  { key: 'floorTileSqFt', label: 'Floor Tile', unit: 'sq ft' },
  { key: 'kitchenCtopSqFt', label: 'Kitchen C-Top', unit: 'sq ft' },
  { key: 'kitchenSplashSqFt', label: 'Kitchen Splash', unit: 'sq ft' },
  { key: 'bathCtopSqFt', label: 'Bath C-Top', unit: 'sq ft' },
  { key: 'bathSplashSqFt', label: 'Bath Splash', unit: 'sq ft' },
  { key: 'concreteFlatworkSqFt', label: 'Concrete Flatwork', unit: 'sq ft' },
  { key: 'wallTileLf', label: 'Wall Tile', unit: 'LF' },
  { key: 'exteriorStoneSqFt', label: 'Exterior Stone', unit: 'sq ft' },
  { key: 'exteriorLf', label: 'Exterior', unit: 'LF' },
  { key: 'cabinetCount', label: 'Cabinets', unit: 'EA' },
];

function varianceTextClass(cents: number): string {
  if (cents > 0) return 'text-[#991B1B]';
  if (cents < 0) return 'text-[#166534]';
  return 'text-[#111111]';
}

export default function BudgetsPage() {
  const { role, subCompanyId } = useRole();
  const canView = canAccess(role, 'budgets:view');
  const canApproveRole = canAccess(role, 'budgets:approve');
  const canAddFixed = canAccess(role, 'estimates:build');
  const canSeeInternal = canAccess(role, 'financials:view_internal');

  const [data, setData] = useState<BudgetResponse | null>(null);
  const [selectedHomeId, setSelectedHomeId] = useState('');
  const [activeOnly, setActiveOnly] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<ActionNotice | null>(null);
  const [exportingType, setExportingType] = useState<'pdf' | 'csv' | null>(null);

  const [approvingHomeId, setApprovingHomeId] = useState<string | null>(null);
  const [reauthOpen, setReauthOpen] = useState(false);
  const pendingApproveHomeIdRef = useRef<string | null>(null);

  const [showFixedForm, setShowFixedForm] = useState(false);
  const [fixedHomeId, setFixedHomeId] = useState('');
  const [fixedCostCode, setFixedCostCode] = useState('01');
  const [fixedAmountDollars, setFixedAmountDollars] = useState('');
  const [fixedNote, setFixedNote] = useState('');
  const [savingFixed, setSavingFixed] = useState(false);

  const budgets = useMemo(() => data?.budgets ?? [], [data]);
  const selectedBudget = useMemo(
    () => budgets.find((b) => b.homeId === selectedHomeId) ?? budgets[0] ?? null,
    [budgets, selectedHomeId]
  );
  const visibleSheetLines = useMemo(() => {
    const lines = selectedBudget?.lines ?? [];
    if (!activeOnly) return lines;
    return lines.filter(
      (l) =>
        l.estimatedFinalCents > 0 ||
        l.baseBudgetCents > 0 ||
        l.billsAndPosCents > 0 ||
        l.varianceVsBaseCents !== 0
    );
  }, [selectedBudget, activeOnly]);

  usePageContext({
    section: 'Budgets',
    entityType: selectedBudget ? 'home' : 'budget_list',
    entityId: selectedBudget?.homeId,
    entityLabel: selectedBudget
      ? `${selectedBudget.homeCode} Budget Sheet`
      : data
        ? `${data.budgets.length} Homes · ${data.liveJobCostRows.length} Live Rows`
        : 'Budgets',
    summary: data
      ? {
          budgetCount: data.budgets.length,
          liveRowCount: data.liveJobCostRows.length,
          selectedHomeCode: selectedBudget?.homeCode ?? null,
        }
      : undefined,
  });

  const load = useCallback(
    async (isCancelled?: () => boolean) => {
      if (!canView) {
        if (!isCancelled?.()) {
          setData(null);
          setLoadError(null);
          setLoading(false);
        }
        return;
      }
      setLoading(true);
      setLoadError(null);
      try {
        const res = await apiFetch<BudgetResponse>('/api/budgets', { role, subCompanyId });
        if (isCancelled?.()) return;
        setData(res);
        const paramHomeId =
          typeof window !== 'undefined'
            ? new URLSearchParams(window.location.search).get('homeId')
            : null;
        const list = res.budgets ?? [];
        setSelectedHomeId((prev) => {
          if (prev && list.some((b) => b.homeId === prev)) return prev;
          if (paramHomeId && list.some((b) => b.homeId === paramHomeId)) return paramHomeId;
          return list[0]?.homeId ?? '';
        });
        setFixedHomeId((prev) => {
          if (prev && list.some((b) => b.homeId === prev)) return prev;
          if (paramHomeId && list.some((b) => b.homeId === paramHomeId)) return paramHomeId;
          return list[0]?.homeId ?? '';
        });
      } catch (err: unknown) {
        if (isCancelled?.()) return;
        setLoadError(err instanceof Error ? err.message : 'Failed to load budgets.');
      } finally {
        if (!isCancelled?.()) setLoading(false);
      }
    },
    [canView, role, subCompanyId]
  );

  useEffect(() => {
    let cancelled = false;
    void load(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [load]);

  const handleExport = async (type: 'pdf' | 'csv') => {
    if (!selectedBudget) return;
    setExportingType(type);
    setNotice(null);
    try {
      const path =
        type === 'pdf'
          ? `/api/budgets/${selectedBudget.homeId}/export.pdf`
          : `/api/budgets/${selectedBudget.homeId}/export.csv`;
      const fallback = `${selectedBudget.homeCode}-Budget-Sheet.${type}`;
      await downloadApiFile(path, fallback, { role, subCompanyId });
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : `Failed to export ${type.toUpperCase()}.`,
      });
    } finally {
      setExportingType(null);
    }
  };

  const handleApprove = async (homeId: string) => {
    setNotice(null);
    setApprovingHomeId(homeId);
    try {
      const res = await apiFetch<{ rowsWritten: number }>(`/api/budgets/${homeId}/approve`, {
        method: 'POST',
        role,
        subCompanyId,
      });
      setNotice({
        type: 'ok',
        text: `Approved budget and wrote ${res.rowsWritten} live job cost rows.`,
      });
      await load();
    } catch (err: unknown) {
      const e = err as Error & {
        status?: number;
        data?: { error?: string; blockingCostCodes?: Array<{ costCode?: string; reason: string }> };
      };
      if (e.status === 401 && e.data?.error === 'ReauthRequired') {
        pendingApproveHomeIdRef.current = homeId;
        setReauthOpen(true);
        return;
      }
      const blockers = (e.data?.blockingCostCodes ?? []).map((b) => b.reason).filter(Boolean);
      setNotice({
        type: 'err',
        text: e.message || 'Budget approval failed.',
        details: blockers.length > 0 ? blockers : undefined,
      });
    } finally {
      setApprovingHomeId(null);
    }
  };

  const handleSaveFixedLine = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fixedHomeId) return;
    const dollars = Number(fixedAmountDollars);
    if (!Number.isFinite(dollars) || dollars < 0) {
      setNotice({ type: 'err', text: 'Enter a valid non-negative dollar amount.' });
      return;
    }
    setSavingFixed(true);
    setNotice(null);
    try {
      const amountCents = Math.round(dollars * 100);
      await apiFetch(`/api/budgets/${fixedHomeId}/fixed-lines`, {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify({
          costCode: fixedCostCode,
          amountCents,
          note: fixedNote.trim(),
        }),
      });
      setNotice({
        type: 'ok',
        text: `Saved fixed/allowance line for cost code ${fixedCostCode} (${formatCurrencyExact(amountCents)}).`,
      });
      setFixedAmountDollars('');
      setFixedNote('');
      setShowFixedForm(false);
      await load();
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to save fixed/allowance line.',
      });
    } finally {
      setSavingFixed(false);
    }
  };

  if (!canView) {
    return (
      <div className="space-y-4 min-w-0">
        <div>
          <h1 className="text-xl sm:text-2xl font-display font-bold text-[#111111]">
            Budget Build &amp; Live Job Cost Handoff
          </h1>
        </div>
        <div className="bg-white border border-[#E3E3DE] rounded-lg p-6 text-xs space-y-1.5">
          <div className="font-display font-bold text-sm text-[#111111]">Access Restricted</div>
          <p className="text-[#5F5F5A]">
            Home budgets and live job cost handoff tables are restricted to internal Interstate Homes staff.
          </p>
        </div>
      </div>
    );
  }

  const liveRows = data?.liveJobCostRows ?? [];
  const selectableCostCodes = COST_CODES.filter(
    (cc) => cc.code !== '00' && (canSeeInternal || !cc.isInternalOnly)
  );

  return (
    <div className="space-y-5 min-w-0">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-display font-bold text-[#111111]">
            LK 25 Budget Sheet &amp; Live Job Cost Handoff
          </h1>
          <p className="text-xs text-[#5F5F5A] mt-0.5">
            Final budget = Signed POs + Fixed amounts. Approval locks one live job cost budget row
            per cost code.
          </p>
        </div>
        <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-2 shrink-0">
          {budgets.length > 0 ? (
            <select
              aria-label="Select home budget"
              value={selectedBudget?.homeId ?? ''}
              onChange={(e) => {
                setSelectedHomeId(e.target.value);
                setFixedHomeId(e.target.value);
              }}
              className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-xs font-semibold text-[#111111]"
            >
              {budgets.map((b) => (
                <option key={b.homeId} value={b.homeId}>
                  {b.homeCode} — {b.planName}
                </option>
              ))}
            </select>
          ) : null}
          {selectedBudget ? (
            <>
              <button
                type="button"
                disabled={exportingType !== null}
                onClick={() => void handleExport('pdf')}
                className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:border-[#111111] disabled:opacity-50 transition-colors cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                {exportingType === 'pdf' ? 'Exporting PDF…' : 'Export Budget PDF'}
              </button>
              <button
                type="button"
                disabled={exportingType !== null}
                onClick={() => void handleExport('csv')}
                className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:border-[#111111] disabled:opacity-50 transition-colors cursor-pointer"
              >
                <FileSpreadsheet className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                {exportingType === 'csv' ? 'Exporting CSV…' : 'Export CSV'}
              </button>
            </>
          ) : null}
          {canAddFixed ? (
            <button
              type="button"
              onClick={() => setShowFixedForm((v) => !v)}
              className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-4 py-2 rounded-md bg-[#111111] text-white text-xs font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] transition-colors cursor-pointer shrink-0"
            >
              {showFixedForm ? 'Close Fixed Line Form' : '+ Add Fixed / Allowance Line'}
            </button>
          ) : null}
        </div>
      </div>

      {notice ? (
        <div
          role="alert"
          className={`px-4 py-3 rounded-md text-xs border space-y-1.5 break-words ${
            notice.type === 'ok'
              ? 'bg-[#DCFCE7] border-[#86EFAC] text-[#166534]'
              : 'bg-[#FEF2F2] border-[#FECACA] text-[#991B1B]'
          }`}
        >
          <div className="flex items-start justify-between gap-2">
            <span className="font-semibold">{notice.text}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="underline shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
          {notice.details && notice.details.length > 0 ? (
            <ul className="list-disc pl-5 space-y-0.5">
              {notice.details.map((reason, idx) => (
                <li key={idx}>{reason}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {loadError ? (
        <div
          role="alert"
          className="bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] px-4 py-3 rounded-md text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2"
        >
          <span className="break-words">{loadError}</span>
          <button
            type="button"
            onClick={() => void load()}
            className="min-h-[44px] sm:min-h-[34px] px-3 py-1.5 rounded bg-[#991B1B] text-white font-semibold cursor-pointer shrink-0"
          >
            Retry
          </button>
        </div>
      ) : null}

      {canAddFixed && showFixedForm ? (
        <form
          onSubmit={handleSaveFixedLine}
          className="bg-white border border-[#E3E3DE] rounded-lg p-4 space-y-3"
        >
          <div className="font-display font-bold text-sm text-[#111111]">
            Add / Update Fixed or Allowance Budget Line
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <label className="space-y-1 block">
              <span className="font-semibold text-[#3B3B38]">Home</span>
              <select
                required
                value={fixedHomeId}
                onChange={(e) => setFixedHomeId(e.target.value)}
                className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2"
              >
                <option value="">Select home…</option>
                {budgets.map((b) => (
                  <option key={b.homeId} value={b.homeId}>
                    {b.homeCode} — {b.planName}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 block">
              <span className="font-semibold text-[#3B3B38]">Cost Code</span>
              <select
                required
                value={fixedCostCode}
                onChange={(e) => setFixedCostCode(e.target.value)}
                className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2"
              >
                {selectableCostCodes.map((cc) => (
                  <option key={cc.code} value={cc.code}>
                    {cc.code} — {cc.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 block">
              <span className="font-semibold text-[#3B3B38]">Amount (USD)</span>
              <input
                type="number"
                step="0.01"
                min="0"
                required
                placeholder="2500.00"
                value={fixedAmountDollars}
                onChange={(e) => setFixedAmountDollars(e.target.value)}
                className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 tabular-nums"
              />
            </label>
            <label className="space-y-1 block">
              <span className="font-semibold text-[#3B3B38]">Note</span>
              <input
                type="text"
                maxLength={500}
                placeholder="Permit / utility fee / allowance note"
                value={fixedNote}
                onChange={(e) => setFixedNote(e.target.value)}
                className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2"
              />
            </label>
          </div>
          <div className="flex flex-col sm:flex-row sm:justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowFixedForm(false)}
              className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-4 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-semibold text-[#3B3B38] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingFixed || !fixedHomeId}
              className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-4 py-2 rounded-md bg-[#FCAE1A] text-[#111111] text-xs font-display font-bold hover:bg-[#E59C12] disabled:opacity-50 cursor-pointer"
            >
              {savingFixed ? 'Saving…' : 'Save Fixed / Allowance Line'}
            </button>
          </div>
        </form>
      ) : null}

      {/* Selected Home LK 25 Budget Sheet */}
      {loading ? (
        <div className="bg-white border border-[#E3E3DE] rounded-lg p-6 text-xs text-[#5F5F5A] text-center">
          Loading LK 25 budget sheet…
        </div>
      ) : !selectedBudget ? (
        <div className="bg-white border border-[#E3E3DE] rounded-lg p-6 text-xs text-[#5F5F5A] text-center">
          No home budgets available yet. Intake a home to initialize its estimate and budget.
        </div>
      ) : (
        <div className="space-y-4">
          {/* Top Takeoff KPIs & Model Card */}
          <div className="bg-white border border-[#E3E3DE] rounded-lg overflow-hidden">
            <div className="px-4 py-3 bg-[#111111] text-white flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-base font-display font-bold">
                    {selectedBudget.homeCode}
                  </span>
                  <span className="text-xs text-[#E3E3DE]">
                    {selectedBudget.subdivisionName
                      ? `${selectedBudget.subdivisionName} · `
                      : ''}
                    {selectedBudget.planName} · v{selectedBudget.estimateVersion}
                  </span>
                  {selectedBudget.stage === 'live_budget' ? (
                    <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-[#DCFCE7] text-[#166534] font-semibold">
                      Live in Job Cost
                    </span>
                  ) : (
                    <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-[#FEF3C7] text-[#8A5A00] font-semibold">
                      {selectedBudget.canApprove ? 'Ready for Approval' : 'POs Pending'}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[#E3E3DE] mt-1">
                  <span>
                    Model:{' '}
                    <strong className="text-white">
                      {selectedBudget.homeTakeoff?.modelName || selectedBudget.planName}
                    </strong>
                  </span>
                  {selectedBudget.homeTakeoff?.parcelNumber ? (
                    <span>
                      Parcel:{' '}
                      <strong className="text-white">
                        {selectedBudget.homeTakeoff.parcelNumber}
                      </strong>
                    </span>
                  ) : null}
                  {selectedBudget.homeTakeoff?.zoning ? (
                    <span>
                      Zoning:{' '}
                      <strong className="text-white">{selectedBudget.homeTakeoff.zoning}</strong>
                    </span>
                  ) : null}
                  {selectedBudget.homeTakeoff?.lotAreaSqFt != null ? (
                    <span>
                      Lot Area:{' '}
                      <strong className="text-white tabular-nums">
                        {Number(selectedBudget.homeTakeoff.lotAreaSqFt).toLocaleString()} sq ft
                      </strong>
                    </span>
                  ) : null}
                  {canSeeInternal && selectedBudget.homeTakeoff?.lotPriceCents != null ? (
                    <span className="text-[#FCAE1A] font-semibold tabular-nums">
                      Lot Price: {formatCurrencyExact(selectedBudget.homeTakeoff.lotPriceCents)}
                    </span>
                  ) : null}
                </div>
              </div>
              {selectedBudget.stage !== 'live_budget' && canApproveRole ? (
                <button
                  type="button"
                  disabled={approvingHomeId === selectedBudget.homeId}
                  onClick={() => void handleApprove(selectedBudget.homeId)}
                  className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-4 py-2 rounded-md bg-[#FCAE1A] text-[#111111] text-xs font-display font-bold hover:bg-white disabled:opacity-50 transition-colors whitespace-nowrap cursor-pointer shrink-0"
                >
                  {approvingHomeId === selectedBudget.homeId
                    ? 'Approving…'
                    : 'Approve & Load Job Cost Budget'}
                </button>
              ) : null}
            </div>

            {/* 13 LK 25 Takeoff Drivers Grid */}
            <div className="p-3.5 sm:p-4 bg-[#FEF3C7]/20 border-b border-[#E3E3DE]">
              <div className="text-[10px] font-display uppercase tracking-wider text-[#5F5F5A] mb-2">
                LK 25 Takeoff Drivers (13 KPIs)
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
                {TAKEOFF_KPI_DEFS.map((kpi) => {
                  const val = selectedBudget.homeTakeoff?.takeoffMetrics?.[kpi.key];
                  return (
                    <div
                      key={kpi.key}
                      className="bg-white border border-[#E3E3DE] rounded px-2.5 py-1.5"
                    >
                      <div className="text-[10px] font-display uppercase text-[#5F5F5A] truncate">
                        {kpi.label}
                      </div>
                      <div className="text-xs font-semibold text-[#111111] tabular-nums mt-0.5">
                        {val !== undefined && val !== null
                          ? `${val.toLocaleString()} ${kpi.unit}`
                          : '—'}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Budget KPI Totals Strip */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 p-3.5 sm:p-4 bg-[#F4F4F1]/40">
              <div className="bg-white border border-[#E3E3DE] rounded-md px-3 py-2.5">
                <div className="text-[10px] font-display uppercase text-[#5F5F5A]">
                  Estimated Final Cost
                </div>
                <div className="text-sm sm:text-base font-display font-bold text-[#111111] tabular-nums mt-0.5">
                  {formatCurrencyExact(selectedBudget.totalEstimatedFinalCents)}
                </div>
              </div>
              <div className="bg-white border border-[#E3E3DE] rounded-md px-3 py-2.5">
                <div className="text-[10px] font-display uppercase text-[#5F5F5A]">
                  Base Budget
                </div>
                <div className="text-sm sm:text-base font-display font-bold text-[#111111] tabular-nums mt-0.5">
                  {formatCurrencyExact(selectedBudget.totalBaseBudgetCents)}
                </div>
              </div>
              <div className="bg-[#FEF3C7]/45 border border-[#FCAE1A]/50 rounded-md px-3 py-2.5">
                <div className="text-[10px] font-display uppercase text-[#8A5A00]">
                  Base Bills / POs (Signed + Fixed)
                </div>
                <div className="text-sm sm:text-base font-display font-bold text-[#111111] tabular-nums mt-0.5">
                  {formatCurrencyExact(selectedBudget.totalBillsAndPosCents)}
                </div>
              </div>
              <div className="bg-white border border-[#E3E3DE] rounded-md px-3 py-2.5">
                <div className="text-[10px] font-display uppercase text-[#5F5F5A]">
                  Variance vs Base
                </div>
                <div
                  className={`text-sm sm:text-base font-display font-bold tabular-nums mt-0.5 ${varianceTextClass(
                    selectedBudget.totalVarianceVsBaseCents
                  )}`}
                >
                  {formatCurrencyExact(selectedBudget.totalVarianceVsBaseCents)}
                </div>
              </div>
            </div>
          </div>

          {/* Blocking-PO Warnings */}
          {selectedBudget.stage !== 'live_budget' &&
          !selectedBudget.canApprove &&
          selectedBudget.blockingCostCodes.length > 0 ? (
            <div
              role="status"
              className="bg-[#FEF3C7]/60 border border-[#FCAE1A] text-[#78350F] rounded-lg px-4 py-3 text-xs space-y-1.5"
            >
              <div className="font-display font-bold">
                Blocking POs ({selectedBudget.blockingCostCodes.length}): Signed PO or Fixed/Allowance Entry Required Before Live Handoff
              </div>
              <ul className="list-disc pl-5 space-y-0.5">
                {selectedBudget.blockingCostCodes.slice(0, 8).map((b) => (
                  <li key={b.costCode}>{b.reason}</li>
                ))}
                {selectedBudget.blockingCostCodes.length > 8 ? (
                  <li>
                    …and {selectedBudget.blockingCostCodes.length - 8} more cost codes without a
                    fully signed PO.
                  </li>
                ) : null}
              </ul>
            </div>
          ) : null}

          {/* LK 25 Budget Sheet Line Table */}
          <div className="bg-white border border-[#E3E3DE] rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-[#E3E3DE] flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-display font-bold text-[#111111]">
                  {selectedBudget.homeCode} Budget Sheet ({visibleSheetLines.length} lines)
                </h2>
                <p className="text-[11px] text-[#5F5F5A]">
                  Selection-release ($0.00) POs are excluded from Base Bills/POs totals.
                </p>
              </div>
              <div
                role="group"
                aria-label="Budget sheet line filter"
                className="inline-flex rounded-md border border-[#E3E3DE] bg-[#F4F4F1] p-0.5 gap-0.5"
              >
                <button
                  type="button"
                  onClick={() => setActiveOnly(false)}
                  className={`min-h-[36px] px-3 py-1 rounded text-xs font-display font-semibold transition-colors ${
                    !activeOnly
                      ? 'bg-[#111111] text-white'
                      : 'text-[#3B3B38] hover:text-[#111111]'
                  }`}
                >
                  All codes ({selectedBudget.lines.length})
                </button>
                <button
                  type="button"
                  onClick={() => setActiveOnly(true)}
                  className={`min-h-[36px] px-3 py-1 rounded text-xs font-display font-semibold transition-colors ${
                    activeOnly
                      ? 'bg-[#111111] text-white'
                      : 'text-[#3B3B38] hover:text-[#111111]'
                  }`}
                >
                  Active lines
                </button>
              </div>
            </div>

            {/* Mobile LK 25 Line Cards */}
            <div className="md:hidden divide-y divide-[#E3E3DE]">
              {visibleSheetLines.map((line) => (
                <div key={line.costCode} className="p-3.5 space-y-2 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className="font-mono font-bold text-[#111111] mr-1.5">
                        {line.costCode}
                      </span>
                      <span className="font-semibold text-[#111111]">{line.costCodeName}</span>
                    </div>
                    <span
                      className={`shrink-0 font-bold tabular-nums ${varianceTextClass(
                        line.varianceVsBaseCents
                      )}`}
                    >
                      {formatCurrencyExact(line.varianceVsBaseCents)}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-[11px]">
                    <div className="bg-[#F4F4F1]/60 rounded px-2 py-1.5">
                      <div className="text-[10px] text-[#5F5F5A]">Est. Final</div>
                      <div className="font-semibold tabular-nums text-[#111111]">
                        {formatCurrencyExact(line.estimatedFinalCents)}
                      </div>
                    </div>
                    <div className="bg-[#F4F4F1]/60 rounded px-2 py-1.5">
                      <div className="text-[10px] text-[#5F5F5A]">Base Budget</div>
                      <div className="font-semibold tabular-nums text-[#111111]">
                        {formatCurrencyExact(line.baseBudgetCents)}
                      </div>
                    </div>
                    <div className="bg-[#FEF3C7]/40 rounded px-2 py-1.5">
                      <div className="text-[10px] text-[#8A5A00]">Bills/POs</div>
                      <div className="font-semibold tabular-nums text-[#111111]">
                        {formatCurrencyExact(line.billsAndPosCents)}
                      </div>
                    </div>
                  </div>
                </div>
              ))}
              <div className="p-3.5 bg-[#F4F4F1] text-xs space-y-1.5">
                <div className="font-display font-bold text-[#111111]">Total</div>
                <div className="grid grid-cols-2 gap-2 tabular-nums">
                  <div>
                    Est. Final:{' '}
                    <strong>{formatCurrencyExact(selectedBudget.totalEstimatedFinalCents)}</strong>
                  </div>
                  <div>
                    Base Budget:{' '}
                    <strong>{formatCurrencyExact(selectedBudget.totalBaseBudgetCents)}</strong>
                  </div>
                  <div>
                    Bills/POs:{' '}
                    <strong>{formatCurrencyExact(selectedBudget.totalBillsAndPosCents)}</strong>
                  </div>
                  <div className={varianceTextClass(selectedBudget.totalVarianceVsBaseCents)}>
                    Variance:{' '}
                    <strong>{formatCurrencyExact(selectedBudget.totalVarianceVsBaseCents)}</strong>
                  </div>
                </div>
              </div>
            </div>

            {/* Desktop LK 25 Budget Sheet Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#E3E3DE] bg-[#F4F4F1] text-[10px] font-display uppercase text-[#5F5F5A]">
                    <th className="py-2.5 px-4">Cost Code</th>
                    <th className="py-2.5 px-3 text-right">Estimated Final Cost</th>
                    <th className="py-2.5 px-3 text-right">Base Budget</th>
                    <th className="py-2.5 px-3 text-right">Base Bills/POs</th>
                    <th className="py-2.5 px-4 text-right">Variance vs Base</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E3E3DE]">
                  {visibleSheetLines.map((line) => (
                    <tr key={line.costCode} className="hover:bg-[#F4F4F1]/40">
                      <td className="py-2 px-4">
                        <span className="font-mono font-bold text-[#111111] mr-2">
                          {line.costCode}
                        </span>
                        <span className="text-[#111111]">{line.costCodeName}</span>
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums font-medium text-[#111111]">
                        {formatCurrencyExact(line.estimatedFinalCents)}
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums text-[#3B3B38]">
                        {formatCurrencyExact(line.baseBudgetCents)}
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums font-medium text-[#111111]">
                        {formatCurrencyExact(line.billsAndPosCents)}
                      </td>
                      <td
                        className={`py-2 px-4 text-right tabular-nums font-semibold ${varianceTextClass(
                          line.varianceVsBaseCents
                        )}`}
                      >
                        {formatCurrencyExact(line.varianceVsBaseCents)}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-[#111111] bg-[#F4F4F1] font-display font-bold text-xs text-[#111111]">
                    <td className="py-3 px-4">Total</td>
                    <td className="py-3 px-3 text-right tabular-nums">
                      {formatCurrencyExact(selectedBudget.totalEstimatedFinalCents)}
                    </td>
                    <td className="py-3 px-3 text-right tabular-nums">
                      {formatCurrencyExact(selectedBudget.totalBaseBudgetCents)}
                    </td>
                    <td className="py-3 px-3 text-right tabular-nums">
                      {formatCurrencyExact(selectedBudget.totalBillsAndPosCents)}
                    </td>
                    <td
                      className={`py-3 px-4 text-right tabular-nums ${varianceTextClass(
                        selectedBudget.totalVarianceVsBaseCents
                      )}`}
                    >
                      {formatCurrencyExact(selectedBudget.totalVarianceVsBaseCents)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>

          {/* All Homes Budget Summary Comparison */}
          {budgets.length > 1 ? (
            <div className="bg-white border border-[#E3E3DE] rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-[#E3E3DE] flex items-center justify-between gap-2">
                <h2 className="text-sm font-display font-bold text-[#111111]">
                  All Homes Budget Summary
                </h2>
                <span className="text-xs text-[#5F5F5A] tabular-nums">
                  {budgets.length} homes
                </span>
              </div>
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#E3E3DE] bg-[#F4F4F1] text-[10px] font-display uppercase text-[#5F5F5A]">
                      <th className="py-2.5 px-2.5 lg:px-3">Home</th>
                      <th className="py-2.5 px-2 lg:px-3 text-right">Est. Final</th>
                      <th className="py-2.5 px-2 lg:px-3 text-right">Base Budget</th>
                      <th className="py-2.5 px-2 lg:px-3 text-right">Bills / POs</th>
                      <th className="py-2.5 px-2 lg:px-3 text-right">Var. vs Base</th>
                      <th className="py-2.5 px-2.5 lg:px-3 text-right">Status / Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E3E3DE]">
                    {budgets.map((b) => (
                      <tr
                        key={b.homeId}
                        className={`hover:bg-[#F4F4F1]/40 ${
                          b.homeId === selectedBudget.homeId ? 'bg-[#FEF3C7]/20' : ''
                        }`}
                      >
                        <td className="py-2.5 px-2.5 lg:px-3 min-w-0">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedHomeId(b.homeId);
                              setFixedHomeId(b.homeId);
                            }}
                            className="text-left cursor-pointer hover:underline"
                          >
                            <div className="font-display font-bold text-[#111111]">{b.homeCode}</div>
                            <div className="text-[#5F5F5A]">
                              {b.planName} · v{b.estimateVersion}
                            </div>
                          </button>
                        </td>
                        <td className="py-2.5 px-2 lg:px-3 text-right tabular-nums">
                          {formatCurrencyExact(b.totalEstimatedFinalCents)}
                        </td>
                        <td className="py-2.5 px-2 lg:px-3 text-right tabular-nums">
                          {formatCurrencyExact(b.totalBaseBudgetCents)}
                        </td>
                        <td className="py-2.5 px-2 lg:px-3 text-right tabular-nums font-bold">
                          {formatCurrencyExact(b.totalBillsAndPosCents)}
                        </td>
                        <td
                          className={`py-2.5 px-2 lg:px-3 text-right tabular-nums font-semibold ${varianceTextClass(
                            b.totalVarianceVsBaseCents
                          )}`}
                        >
                          {formatCurrencyExact(b.totalVarianceVsBaseCents)}
                        </td>
                        <td className="py-2.5 px-2.5 lg:px-3 text-right">
                          {b.stage === 'live_budget' ? (
                            <span className="inline-block px-2 py-0.5 rounded-full bg-[#DCFCE7] text-[#166534] font-semibold">
                              Live in Job Cost
                            </span>
                          ) : canApproveRole ? (
                            <button
                              type="button"
                              disabled={approvingHomeId === b.homeId}
                              onClick={() => void handleApprove(b.homeId)}
                              className="px-2.5 py-1.5 rounded bg-[#111111] text-white font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] disabled:opacity-50 leading-tight cursor-pointer"
                            >
                              {approvingHomeId === b.homeId ? (
                                'Approving…'
                              ) : (
                                <>
                                  <span className="xl:hidden">Approve Budget</span>
                                  <span className="hidden xl:inline">Approve &amp; Load Job Cost Budget</span>
                                </>
                              )}
                            </button>
                          ) : (
                            <span className="text-[#5F5F5A]">Pending Approver</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="md:hidden divide-y divide-[#E3E3DE]">
                {budgets.map((b) => (
                  <div
                    key={b.homeId}
                    className={`p-3.5 space-y-2.5 text-xs ${
                      b.homeId === selectedBudget.homeId ? 'bg-[#FEF3C7]/20' : ''
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedHomeId(b.homeId);
                          setFixedHomeId(b.homeId);
                        }}
                        className="text-left min-w-0 cursor-pointer"
                      >
                        <div className="font-display font-bold text-[#111111] underline">
                          {b.homeCode}
                        </div>
                        <div className="text-[11px] text-[#5F5F5A]">
                          {b.planName} · v{b.estimateVersion}
                        </div>
                      </button>
                      {b.stage === 'live_budget' ? (
                        <span className="shrink-0 text-[10px] px-2 py-0.5 rounded-full bg-[#DCFCE7] text-[#166534] font-semibold">
                          Live in Job Cost
                        </span>
                      ) : (
                        <span className="shrink-0 text-[10px] px-2 py-0.5 rounded-full bg-[#F4F4F1] text-[#5F5F5A] font-semibold">
                          {b.canApprove ? 'Ready' : 'Pending'}
                        </span>
                      )}
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-[11px] tabular-nums">
                      <div className="bg-[#F4F4F1]/60 rounded px-2 py-1.5">
                        <div className="text-[10px] text-[#5F5F5A]">Est. Final</div>
                        <div className="font-semibold text-[#111111]">
                          {formatCurrencyExact(b.totalEstimatedFinalCents)}
                        </div>
                      </div>
                      <div className="bg-[#F4F4F1]/60 rounded px-2 py-1.5">
                        <div className="text-[10px] text-[#5F5F5A]">Base Budget</div>
                        <div className="font-semibold text-[#111111]">
                          {formatCurrencyExact(b.totalBaseBudgetCents)}
                        </div>
                      </div>
                      <div className="bg-[#FEF3C7]/40 rounded px-2 py-1.5">
                        <div className="text-[10px] text-[#8A5A00]">Bills / POs</div>
                        <div className="font-semibold text-[#111111]">
                          {formatCurrencyExact(b.totalBillsAndPosCents)}
                        </div>
                      </div>
                      <div className="bg-[#F4F4F1]/60 rounded px-2 py-1.5">
                        <div className="text-[10px] text-[#5F5F5A]">Var. vs Base</div>
                        <div className={`font-semibold ${varianceTextClass(b.totalVarianceVsBaseCents)}`}>
                          {formatCurrencyExact(b.totalVarianceVsBaseCents)}
                        </div>
                      </div>
                    </div>
                    {b.stage !== 'live_budget' && canApproveRole ? (
                      <button
                        type="button"
                        disabled={approvingHomeId === b.homeId}
                        onClick={() => void handleApprove(b.homeId)}
                        className="w-full min-h-[44px] px-3 py-2 rounded-md bg-[#111111] text-white text-xs font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] disabled:opacity-50 cursor-pointer"
                      >
                        {approvingHomeId === b.homeId
                          ? 'Approving…'
                          : 'Approve & Load Job Cost Budget'}
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}

      {/* Live Job Cost Budget Table Preview */}
      <div className="bg-white border border-[#E3E3DE] rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-[#E3E3DE] flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-display font-bold text-[#111111] min-w-0">
            Live Job Cost Budgets
          </h2>
          <span className="text-xs text-[#5F5F5A] shrink-0 tabular-nums">
            {liveRows.length} rows
          </span>
        </div>

        {/* Mobile Job Cost Cards */}
        <div className="md:hidden space-y-3 p-3 bg-[#F4F4F1]/40">
          {loading ? (
            <div className="bg-white border border-[#E3E3DE] rounded-md p-4 text-xs text-[#5F5F5A] text-center">
              Loading live job cost rows…
            </div>
          ) : liveRows.length === 0 ? (
            <div className="bg-white border border-[#E3E3DE] rounded-md p-4 text-xs text-[#5F5F5A] text-center">
              No live job cost rows written yet. Approve a home budget to write live rows.
            </div>
          ) : (
            liveRows.map((row, idx) => (
              <div
                key={`${row.homeCode}-${row.costCode}-${idx}`}
                className="bg-white border border-[#E3E3DE] rounded-md p-3 space-y-2 text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span className="font-mono font-bold px-1.5 py-0.5 rounded bg-[#F4F4F1] text-[#111111] shrink-0">
                      {row.costCode}
                    </span>
                    <span className="font-semibold text-[#111111] break-words">
                      {row.costCodeName}
                    </span>
                  </div>
                  <span className="font-bold tabular-nums text-[#111111] shrink-0">
                    {formatCurrencyExact(row.budgetCents)}
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-[#5F5F5A]">
                  <span className="font-medium text-[#3B3B38]">
                    {row.homeCode} · {row.source}
                  </span>
                  <span className="tabular-nums">
                    {new Date(row.loadedAt).toLocaleString()}
                  </span>
                </div>
              </div>
            ))
          )}
        </div>

        {/* Desktop Job Cost Table */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#E3E3DE] bg-[#F4F4F1] text-[10px] font-display uppercase text-[#5F5F5A]">
                <th className="py-2.5 px-4">Home</th>
                <th className="py-2.5 px-3">Code (Text)</th>
                <th className="py-2.5 px-3">Name</th>
                <th className="py-2.5 px-3 text-right">Budget</th>
                <th className="py-2.5 px-3">Source</th>
                <th className="py-2.5 px-4">Loaded</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E3E3DE]">
              {loading ? (
                <tr>
                  <td colSpan={6} className="py-6 px-4 text-center text-[#5F5F5A]">
                    Loading live job cost rows…
                  </td>
                </tr>
              ) : liveRows.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 px-4 text-center text-[#5F5F5A]">
                    No live job cost rows written yet. Approve a home budget to write live rows.
                  </td>
                </tr>
              ) : (
                liveRows.map((row, idx) => (
                  <tr key={`${row.homeCode}-${row.costCode}-${idx}`}>
                    <td className="py-2.5 px-4 font-semibold">{row.homeCode}</td>
                    <td className="py-2.5 px-3 font-mono font-bold">{row.costCode}</td>
                    <td className="py-2.5 px-3">{row.costCodeName}</td>
                    <td className="py-2.5 px-3 text-right tabular-nums font-semibold">
                      {formatCurrencyExact(row.budgetCents)}
                    </td>
                    <td className="py-2.5 px-3">{row.source}</td>
                    <td className="py-2.5 px-4 text-[#5F5F5A] tabular-nums">
                      {new Date(row.loadedAt).toLocaleString()}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <ReauthModal
        open={reauthOpen}
        title="Verify Password to Approve Live Budget"
        onClose={() => {
          setReauthOpen(false);
        }}
        onVerified={() => {
          const homeIdToRetry = pendingApproveHomeIdRef.current;
          pendingApproveHomeIdRef.current = null;
          setReauthOpen(false);
          if (homeIdToRetry) {
            void handleApprove(homeIdToRetry);
          }
        }}
      />
    </div>
  );
}
