'use client';

import React, { useEffect, useState } from 'react';
import { BookmarkPlus, Check, X } from 'lucide-react';
import type { PlanLibraryItemDTO } from '@interstate/shared';
import { apiFetch } from '@/lib/api';
import { useRole } from '@/lib/role-context';

export interface SaveToPlanLibraryModalProps {
  open: boolean;
  homeId: string;
  homeCode: string;
  defaultPlanName: string;
  linkedPlanLibraryId?: string | null;
  onClose: () => void;
  onSaved?: (result: {
    plan: PlanLibraryItemDTO;
    quantitiesSavedCount: number;
    homePlanLibraryId: string;
  }) => void;
}

export function SaveToPlanLibraryModal({
  open,
  homeId,
  homeCode,
  defaultPlanName,
  linkedPlanLibraryId,
  onClose,
  onSaved,
}: SaveToPlanLibraryModalProps) {
  const { role, subCompanyId } = useRole();

  const [plans, setPlans] = useState<PlanLibraryItemDTO[]>([]);
  const [loadingPlans, setLoadingPlans] = useState(false);
  const [mode, setMode] = useState<'create' | 'update'>('create');
  const [targetPlanId, setTargetPlanId] = useState('');
  const [planName, setPlanName] = useState(defaultPlanName);
  const [includeQuantities, setIncludeQuantities] = useState(true);
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;

    let cancelled = false;
    setError(null);
    setPlanName(defaultPlanName);
    setIncludeQuantities(true);
    setNotes('');
    setLoadingPlans(true);

    const loadPlans = async () => {
      try {
        const res = await apiFetch<{ plans: PlanLibraryItemDTO[] }>('/api/plan-library', {
          role,
          subCompanyId,
        });
        if (cancelled) return;
        const activePlans = res.plans ?? [];
        setPlans(activePlans);

        const matchedById = linkedPlanLibraryId
          ? activePlans.find((p) => p.id === linkedPlanLibraryId)
          : undefined;
        const normalizedDefault = defaultPlanName.trim().toLowerCase();
        const matchedByName =
          !matchedById && normalizedDefault
            ? activePlans.find((p) => p.planName.trim().toLowerCase() === normalizedDefault)
            : undefined;

        const preselected = matchedById ?? matchedByName;
        if (preselected) {
          setMode('update');
          setTargetPlanId(preselected.id);
        } else {
          setMode('create');
          setTargetPlanId(activePlans[0]?.id ?? '');
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setPlans([]);
          setMode('create');
          setTargetPlanId('');
          setError(err instanceof Error ? err.message : 'Unable to load standard plans.');
        }
      } finally {
        if (!cancelled) setLoadingPlans(false);
      }
    };

    void loadPlans();
    return () => {
      cancelled = true;
    };
  }, [open, linkedPlanLibraryId, defaultPlanName, role, subCompanyId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const hasExistingPlans = plans.length > 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === 'update' && !targetPlanId.trim()) {
      setError('Select an existing standard plan to update.');
      return;
    }
    if (mode === 'create' && !planName.trim()) {
      setError('Enter a plan name for the new standard plan.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const trimmedNotes = notes.trim();
      const payload =
        mode === 'update'
          ? {
              mode: 'update' as const,
              targetPlanId: targetPlanId.trim(),
              ...(trimmedNotes ? { notes: trimmedNotes } : {}),
              includeQuantities,
            }
          : {
              mode: 'create' as const,
              planName: planName.trim(),
              notes: trimmedNotes || null,
              includeQuantities,
            };

      const res = await apiFetch<{
        plan: PlanLibraryItemDTO;
        quantitiesSavedCount: number;
        homePlanLibraryId: string;
      }>(`/api/homes/${homeId}/save-to-plan-library`, {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify(payload),
      });

      onSaved?.(res);
      onClose();
    } catch (err: unknown) {
      setError(
        err instanceof Error ? err.message : 'Failed to save home specs to plan library.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center p-3 sm:p-4 bg-black/55"
      role="dialog"
      aria-modal="true"
      aria-labelledby="save-to-plan-library-title"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-white border border-[#E3E3DE] rounded-xl w-full max-w-xl max-h-[92vh] flex flex-col overflow-hidden shadow-2xl"
      >
        <div className="bg-[#0E1320] text-white px-4 sm:px-6 py-4 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <BookmarkPlus className="w-4 h-4 text-[#FCAE1A] shrink-0" />
              <h2
                id="save-to-plan-library-title"
                className="text-base font-display font-bold leading-snug"
              >
                Save {homeCode} to Plan Library
              </h2>
            </div>
            <p className="text-xs text-[#C8C8C4] mt-0.5 break-words">
              Promote this home&apos;s specs and takeoff quantities into a reusable standard plan.
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close Save to Plan Library modal"
            className="min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] inline-flex items-center justify-center rounded-md text-[#C8C8C4] hover:text-white hover:bg-white/10 disabled:opacity-50 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="p-4 sm:p-6 overflow-y-auto overflow-x-hidden flex-1 space-y-4"
        >
          {error ? (
            <div
              role="alert"
              className="rounded-md bg-[#FEF2F2] border border-[#FECACA] px-3.5 py-2.5 text-xs text-[#991B1B] break-words"
            >
              {error}
            </div>
          ) : null}

          <div className="space-y-3">
            {/* Option 1: Update Existing Standard Plan */}
            <div
              className={`rounded-lg border p-3.5 space-y-2.5 transition-colors ${
                mode === 'update'
                  ? 'border-[#111111] bg-[#F4F4F1]/60'
                  : 'border-[#E3E3DE] bg-white'
              } ${!hasExistingPlans && !loadingPlans ? 'opacity-60' : ''}`}
            >
              <label className="flex items-start gap-2.5 cursor-pointer min-h-[24px]">
                <input
                  type="radio"
                  name="save-plan-mode"
                  value="update"
                  disabled={!hasExistingPlans}
                  checked={mode === 'update'}
                  onChange={() => setMode('update')}
                  className="mt-0.5 h-4 w-4 accent-[#111111]"
                />
                <div className="min-w-0">
                  <div className="text-xs font-display font-bold text-[#111111]">
                    Update Existing Standard Plan
                  </div>
                  <p className="text-[11px] text-[#5F5F5A]">
                    {loadingPlans
                      ? 'Loading standard plans…'
                      : hasExistingPlans
                        ? 'Overwrite specs and optionally replace saved takeoff quantities on an existing library plan.'
                        : 'No active standard plans exist in the library yet.'}
                  </p>
                </div>
              </label>

              {hasExistingPlans ? (
                <div className="pl-6">
                  <select
                    aria-label="Target Standard Plan"
                    disabled={mode !== 'update'}
                    value={targetPlanId}
                    onChange={(e) => setTargetPlanId(e.target.value)}
                    className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] disabled:opacity-50"
                  >
                    {plans.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.planName} · {p.baseFinishedSqFt.toLocaleString()} sq ft (
                        {p.quantityCount} saved takeoffs)
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
            </div>

            {/* Option 2: Create New Standard Plan */}
            <div
              className={`rounded-lg border p-3.5 space-y-2.5 transition-colors ${
                mode === 'create'
                  ? 'border-[#111111] bg-[#F4F4F1]/60'
                  : 'border-[#E3E3DE] bg-white'
              }`}
            >
              <label className="flex items-start gap-2.5 cursor-pointer min-h-[24px]">
                <input
                  type="radio"
                  name="save-plan-mode"
                  value="create"
                  checked={mode === 'create'}
                  onChange={() => setMode('create')}
                  className="mt-0.5 h-4 w-4 accent-[#111111]"
                />
                <div className="min-w-0">
                  <div className="text-xs font-display font-bold text-[#111111]">
                    Create New Standard Plan
                  </div>
                  <p className="text-[11px] text-[#5F5F5A]">
                    Add a new reusable floor plan template to Interstate&apos;s plan library.
                  </p>
                </div>
              </label>

              <div className="pl-6">
                <label
                  htmlFor="save-new-plan-name"
                  className="block text-[11px] font-semibold text-[#3B3B38] mb-1"
                >
                  New Standard Plan Name *
                </label>
                <input
                  id="save-new-plan-name"
                  required={mode === 'create'}
                  disabled={mode !== 'create'}
                  maxLength={120}
                  value={planName}
                  onChange={(e) => setPlanName(e.target.value)}
                  placeholder="e.g. Zion 2450"
                  className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] disabled:opacity-50"
                />
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-[#E3E3DE] bg-[#F4F4F1]/50 p-3.5">
            <label className="flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={includeQuantities}
                onChange={(e) => setIncludeQuantities(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-[#E3E3DE] accent-[#111111]"
              />
              <div className="min-w-0">
                <div className="text-xs font-semibold text-[#111111]">
                  Capture estimate takeoff quantities &amp; units (<code>quantity &gt; 0</code>)
                </div>
                <p className="text-[11px] text-[#5F5F5A] mt-0.5">
                  Saves home specs, takeoff metrics, and per-cost-code quantities &amp; units only
                  — subcontractor pricing stays fresh per job.
                </p>
              </div>
            </label>
          </div>

          <div>
            <label
              htmlFor="save-plan-notes"
              className="block text-xs font-semibold text-[#111111] mb-1"
            >
              Notes (Optional)
            </label>
            <textarea
              id="save-plan-notes"
              rows={2}
              maxLength={2000}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Optional template notes or plan configuration summary..."
              className="w-full border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
            />
          </div>

          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2 pt-3 border-t border-[#E3E3DE]">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="w-full sm:w-auto min-h-[44px] px-4 py-2 rounded-md border border-[#E3E3DE] text-xs font-display font-semibold text-[#3B3B38] hover:bg-[#F4F4F1] disabled:opacity-50 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || loadingPlans}
              className="w-full sm:w-auto min-h-[44px] inline-flex items-center justify-center gap-1.5 px-5 py-2 rounded-md bg-[#FCAE1A] text-[#111111] text-xs font-display font-bold hover:bg-[#111111] hover:text-white disabled:opacity-60 transition-colors cursor-pointer"
            >
              <Check className="w-3.5 h-3.5" />
              <span>{submitting ? 'Saving…' : 'Save to Plan Library'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
