'use client';

import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { FileDown, Plus, Trash2, X } from 'lucide-react';
import {
  COST_CODES,
  canAccess,
  type PoKind,
  type PoLineItem,
  type PoSelectionItem,
} from '@interstate/shared';
import { apiFetch, downloadApiFile, formatCurrencyExact } from '@/lib/api';
import { usePageContext } from '@/lib/page-context';
import { useRole } from '@/lib/role-context';
import { ReauthModal } from '@/components/ReauthModal';

interface POItem {
  id: string;
  poNumber: string;
  homeId: string;
  homeCode: string;
  costCode: string;
  costCodeName: string;
  subCompanyId: string;
  subName: string;
  quoteId?: string | null;
  parentPoId?: string | null;
  poKind?: PoKind;
  poTitle?: string | null;
  scheduledCompletion?: string | null;
  selections?: PoSelectionItem[];
  lineItems?: PoLineItem[];
  poType: 'subcontractor' | 'supplier';
  scopeSummary: string;
  planRevision: string;
  totalCents: number;
  masterAgreementRef: string | null;
  status: string;
  docusealSubmissionId: string;
}

interface HomeOption {
  id: string;
  homeCode: string;
  planName: string;
  planRevision?: string;
}

interface SubOption {
  id: string;
  legalName: string;
  companyType: 'subcontractor' | 'supplier' | 'both';
  complianceStatus?: {
    eligible: boolean;
    blockingReasons?: Array<{ message: string }>;
  };
}

interface QuoteOption {
  id: string;
  homeId: string;
  homeCode: string;
  subCompanyId: string;
  subName: string;
  costCode: string;
  costCodeName: string;
  quotedTotalCents: number;
  normalizedTotalCents?: number;
  taxCents?: number;
  deliveryCents?: number;
  options?: Array<{ label: string; kind: string; amountCents: number; selected: boolean }>;
  vendorQuoteNumber?: string | null;
  exclusions?: string | null;
  rounds?: Array<{
    roundNumber: number;
    actorType: string;
    proposedTotalCents: number;
    comment: string;
  }>;
}

interface SelectionDraft {
  category: string;
  value: string;
  notes: string;
}

interface LineItemDraft {
  costCode: string;
  costType: string;
  description: string;
  quantity: string;
  unit: string;
  unitCostDollars: string;
}

interface ApiErrorLike extends Error {
  status?: number;
  data?: {
    error?: string;
    message?: string;
    blockingReasons?: Array<{ message: string }>;
  };
}

const ISSUABLE_COST_CODES = COST_CODES.filter(
  (c) => !c.isInternalOnly && c.code !== '00' && c.isEstimateable
);

const PO_KIND_LABELS: Record<PoKind, string> = {
  contract: 'Contract PO',
  selection_release: '$0.00 Selection Release PO',
  change_order: 'Change Order / Extra PO',
};

function computeLineItemUnitAndPriceCents(item: LineItemDraft): {
  unitCostCents: number;
  priceCents: number;
} {
  const qty = Number(item.quantity);
  const unitCost = Number(item.unitCostDollars);
  if (!Number.isFinite(qty) || qty < 0 || !Number.isFinite(unitCost)) {
    return { unitCostCents: 0, priceCents: 0 };
  }
  const unitCostCents = Math.round(unitCost * 100);
  const priceCents = Math.round(qty * unitCostCents);
  return { unitCostCents, priceCents };
}

function computeLineItemPriceCents(item: LineItemDraft): number {
  return computeLineItemUnitAndPriceCents(item).priceCents;
}

function renderPoKindBadge(poKind?: PoKind) {
  if (poKind === 'selection_release') {
    return (
      <span className="inline-block text-[10px] font-display font-bold uppercase px-2 py-0.5 rounded bg-[#FEF3C7] text-[#92400E] border border-[#FDE68A]">
        Selection Release ($0.00)
      </span>
    );
  }
  if (poKind === 'change_order') {
    return (
      <span className="inline-block text-[10px] font-display font-bold uppercase px-2 py-0.5 rounded bg-[#DBEAFE] text-[#1D4ED8] border border-[#BFDBFE]">
        Change Order
      </span>
    );
  }
  return null;
}

function PurchaseOrdersContent() {
  const searchParams = useSearchParams();
  const fromQuoteId = searchParams.get('fromQuoteId');
  const consumedQuoteRef = useRef<string | null>(null);

  const { role, subCompanyId, authMode } = useRole();
  const canIssuePo = canAccess(role, 'pos:issue');
  const canSignApprover = canAccess(role, 'pos:sign_approver');

  const [pos, setPos] = useState<POItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [alert, setAlert] = useState<{ type: 'ok' | 'err'; text: string; reasons?: string[] } | null>(
    null
  );
  const [signingPoId, setSigningPoId] = useState<string | null>(null);
  const [downloadingPoId, setDownloadingPoId] = useState<string | null>(null);

  // Reauth modal state for 401 ReauthRequired on signing
  const [reauthOpen, setReauthOpen] = useState(false);
  const [pendingSignPoId, setPendingSignPoId] = useState<string | null>(null);

  // Issue Purchase Order modal state
  const [showIssueModal, setShowIssueModal] = useState(false);
  const [homes, setHomes] = useState<HomeOption[]>([]);
  const [subs, setSubs] = useState<SubOption[]>([]);
  const [loadingRefs, setLoadingRefs] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [issueError, setIssueError] = useState<{ text: string; reasons?: string[] } | null>(null);
  const [selectionsDraft, setSelectionsDraft] = useState<SelectionDraft[]>([]);
  const [lineItemsDraft, setLineItemsDraft] = useState<LineItemDraft[]>([]);
  const [issueForm, setIssueForm] = useState<{
    homeId: string;
    costCode: string;
    subId: string;
    quoteId: string;
    parentPoId: string;
    poKind: PoKind;
    poTitle: string;
    scheduledCompletion: string;
    poType: 'subcontractor' | 'supplier';
    scopeSummary: string;
    totalDollars: string;
    planRevision: string;
    splitScopeOverrideReason: string;
  }>({
    homeId: '',
    costCode: ISSUABLE_COST_CODES[0]?.code ?? '31',
    subId: '',
    quoteId: '',
    parentPoId: '',
    poKind: 'contract',
    poTitle: '',
    scheduledCompletion: '',
    poType: 'subcontractor',
    scopeSummary: '',
    totalDollars: '',
    planRevision: 'Rev 1',
    splitScopeOverrideReason: '',
  });

  usePageContext({
    section: 'Purchase Orders',
    entityType: 'po_queue',
    entityLabel: `${pos.length} Purchase Orders`,
    summary: {
      poCount: pos.length,
      pendingCount: pos.filter((p) => p.status !== 'fully_signed').length,
      hasComplianceAlert: alert?.type === 'err',
    },
  });

  const loadPos = useCallback(
    async (isCancelled?: () => boolean) => {
      setLoading(true);
      setLoadError(null);
      try {
        const res = await apiFetch<{ purchaseOrders: POItem[] }>('/api/purchase-orders', {
          role,
          subCompanyId,
        });
        if (!isCancelled?.()) {
          setPos(res.purchaseOrders ?? []);
        }
      } catch (err: unknown) {
        if (!isCancelled?.()) {
          setLoadError(err instanceof Error ? err.message : 'Unable to load purchase orders.');
        }
      } finally {
        if (!isCancelled?.()) setLoading(false);
      }
    },
    [role, subCompanyId]
  );

  useEffect(() => {
    let cancelled = false;
    void loadPos(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [loadPos]);

  const loadReferenceData = useCallback(async () => {
    const [homesRes, subsRes] = await Promise.all([
      apiFetch<{ homes: HomeOption[] }>('/api/homes', { role, subCompanyId }),
      apiFetch<{ subcontractors: SubOption[] }>('/api/subcontractors', { role, subCompanyId }),
    ]);
    const homeList = homesRes.homes ?? [];
    const subList = subsRes.subcontractors ?? [];
    setHomes(homeList);
    setSubs(subList);
    return { homeList, subList };
  }, [role, subCompanyId]);

  // Prefill from ?fromQuoteId=... on mount
  useEffect(() => {
    if (!fromQuoteId || !canIssuePo || consumedQuoteRef.current === fromQuoteId) {
      return;
    }
    let cancelled = false;

    const prefillFromQuote = async () => {
      setShowIssueModal(true);
      setIssueError(null);
      setLoadingRefs(true);
      try {
        const [{ homeList, subList }, quotesRes] = await Promise.all([
          loadReferenceData(),
          apiFetch<{ quotes: QuoteOption[] }>('/api/quotes', { role, subCompanyId }),
        ]);
        if (cancelled) return;

        consumedQuoteRef.current = fromQuoteId;
        const quote = (quotesRes.quotes ?? []).find((q) => q.id === fromQuoteId);
        if (!quote) {
          setIssueError({
            text: `Quote "${fromQuoteId}" was not found or is not accessible.`,
          });
          return;
        }

        const matchedHome = homeList.find((h) => h.id === quote.homeId);
        const matchedSub = subList.find((s) => s.id === quote.subCompanyId);
        const latestComment = quote.rounds?.[quote.rounds.length - 1]?.comment?.trim();
        const selectedOptions = (quote.options ?? []).filter((opt) => opt.selected);
        const selectedOptionsSummary =
          selectedOptions.length > 0
            ? `Selected Options: ${selectedOptions
                .map((opt) => {
                  const amt =
                    opt.kind === 'deduct'
                      ? -Math.abs(opt.amountCents)
                      : opt.kind === 'upgrade'
                        ? Math.abs(opt.amountCents)
                        : opt.amountCents;
                  return `${opt.label} (${amt >= 0 ? '+' : ''}${formatCurrencyExact(amt)})`;
                })
                .join(', ')}`
            : '';
        const scopeParts = [
          latestComment || `Work per ${quote.costCodeName} quote ${quote.vendorQuoteNumber ?? quote.id}.`,
          selectedOptionsSummary,
          quote.exclusions ? `Exclusions: ${quote.exclusions}` : '',
        ].filter(Boolean);
        const quoteTotalCents = quote.normalizedTotalCents ?? quote.quotedTotalCents;

        setSelectionsDraft([]);
        setLineItemsDraft([]);
        setIssueForm((prev) => ({
          ...prev,
          homeId: quote.homeId,
          costCode: quote.costCode,
          subId: quote.subCompanyId,
          quoteId: quote.id,
          parentPoId: '',
          poKind: 'contract',
          poTitle: quote.vendorQuoteNumber
            ? `${quote.costCodeName} (Quote ${quote.vendorQuoteNumber})`
            : `${quote.costCodeName} Contract PO`,
          scheduledCompletion: '',
          poType: matchedSub?.companyType === 'supplier' ? 'supplier' : 'subcontractor',
          planRevision: matchedHome?.planRevision ?? prev.planRevision ?? 'Rev 1',
          totalDollars: (quoteTotalCents / 100).toFixed(2),
          scopeSummary: scopeParts.join('\n'),
          splitScopeOverrideReason: '',
        }));
      } catch (err: unknown) {
        if (!cancelled) {
          consumedQuoteRef.current = fromQuoteId;
          setIssueError({
            text: err instanceof Error ? err.message : 'Failed to prefill PO from quote.',
          });
        }
      } finally {
        if (!cancelled) setLoadingRefs(false);
      }
    };

    void prefillFromQuote();
    return () => {
      cancelled = true;
    };
  }, [fromQuoteId, canIssuePo, loadReferenceData, role, subCompanyId]);

  const canSignPo = (po: POItem): boolean =>
    (role === 'subcontractor' && po.status === 'pending_sub_signature') ||
    (canSignApprover && po.status === 'pending_approver_signature');

  const lineItemsTotalCents = useMemo(
    () => lineItemsDraft.reduce((sum, item) => sum + computeLineItemPriceCents(item), 0),
    [lineItemsDraft]
  );

  // Keep totalDollars synced automatically when lineItems exist or when poKind === 'selection_release'
  useEffect(() => {
    if (issueForm.poKind === 'selection_release') {
      if (issueForm.totalDollars !== '0.00') {
        setIssueForm((prev) => ({ ...prev, totalDollars: '0.00' }));
      }
      return;
    }
    if (lineItemsDraft.length > 0) {
      const nextStr = (lineItemsTotalCents / 100).toFixed(2);
      if (issueForm.totalDollars !== nextStr) {
        setIssueForm((prev) => ({ ...prev, totalDollars: nextStr }));
      }
    }
  }, [issueForm.poKind, issueForm.totalDollars, lineItemsDraft.length, lineItemsTotalCents]);

  const parentPoOptions = useMemo(() => {
    if (!issueForm.homeId) return pos;
    const forHome = pos.filter((p) => p.homeId === issueForm.homeId);
    return forHome.length > 0 ? forHome : pos;
  }, [pos, issueForm.homeId]);

  const resetIssueDraft = useCallback(() => {
    setIssueError(null);
    setSelectionsDraft([]);
    setLineItemsDraft([]);
    setIssueForm((prev) => ({
      ...prev,
      quoteId: '',
      parentPoId: '',
      poKind: 'contract',
      poTitle: '',
      scheduledCompletion: '',
      scopeSummary: '',
      totalDollars: '',
      splitScopeOverrideReason: '',
    }));
  }, []);

  const closeIssueModal = () => {
    setShowIssueModal(false);
    resetIssueDraft();
  };

  const openIssueModal = async () => {
    resetIssueDraft();
    setShowIssueModal(true);
    setLoadingRefs(true);
    try {
      const { homeList, subList } = await loadReferenceData();
      const firstHome = homeList[0];
      const firstSub = subList[0];
      setIssueForm((prev) => ({
        ...prev,
        homeId: firstHome?.id ?? '',
        costCode: ISSUABLE_COST_CODES[0]?.code ?? '31',
        planRevision: firstHome?.planRevision ?? 'Rev 1',
        subId: firstSub?.id ?? '',
        poType: firstSub?.companyType === 'supplier' ? 'supplier' : 'subcontractor',
      }));
    } catch (err: unknown) {
      setIssueError({
        text: err instanceof Error ? err.message : 'Failed to load homes and vendors.',
      });
    } finally {
      setLoadingRefs(false);
    }
  };

  const handleAddSelection = () => {
    setSelectionsDraft((prev) => [...prev, { category: '', value: '', notes: '' }]);
  };

  const handleRemoveSelection = (index: number) => {
    setSelectionsDraft((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleAddLineItem = () => {
    setLineItemsDraft((prev) => [
      ...prev,
      {
        costCode: issueForm.costCode,
        costType: issueForm.poType === 'supplier' ? 'Materials' : 'Subcontract',
        description: '',
        quantity: '1',
        unit: 'LS',
        unitCostDollars: issueForm.poKind === 'selection_release' ? '0.00' : '',
      },
    ]);
  };

  const handleRemoveLineItem = (index: number) => {
    setLineItemsDraft((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleIssuePoSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const isSelectionRelease = issueForm.poKind === 'selection_release';
    const totalNum = isSelectionRelease ? 0 : Number(issueForm.totalDollars);
    if (!issueForm.homeId || !issueForm.subId) {
      setIssueError({ text: 'Select a home and a vendor.' });
      return;
    }
    if (!Number.isFinite(totalNum) || totalNum < 0) {
      setIssueError({ text: 'Enter a valid non-negative PO dollar amount.' });
      return;
    }
    const hasValidSelection = selectionsDraft.some((s) => s.category.trim() && s.value.trim());
    if (!(isSelectionRelease && hasValidSelection) && issueForm.scopeSummary.trim().length < 3) {
      setIssueError({ text: 'Provide a scope summary (at least 3 characters).' });
      return;
    }

    const hasPartialSelection = selectionsDraft.some((s) => {
      const hasCat = Boolean(s.category.trim());
      const hasVal = Boolean(s.value.trim());
      const hasNotes = Boolean(s.notes.trim());
      return (hasCat || hasVal || hasNotes) && !(hasCat && hasVal);
    });
    if (hasPartialSelection) {
      setIssueError({
        text: 'Complete both Category and Value for each Finish Selection row (or remove incomplete rows).',
      });
      return;
    }

    const validSelections: PoSelectionItem[] = selectionsDraft
      .filter((s) => s.category.trim() && s.value.trim())
      .map((s) => ({
        category: s.category.trim(),
        value: s.value.trim(),
        ...(s.notes.trim() ? { notes: s.notes.trim() } : {}),
      }));

    const hasPartialLineItem = lineItemsDraft.some((item) => {
      const hasDesc = Boolean(item.description.trim());
      const hasCost = Boolean(item.unitCostDollars.trim());
      return !hasDesc && hasCost;
    });
    if (hasPartialLineItem) {
      setIssueError({
        text: 'Enter a Description for each PO Line Item (or remove empty rows).',
      });
      return;
    }

    const validLineItems: PoLineItem[] = lineItemsDraft
      .filter((item) => item.description.trim())
      .map((item) => {
        const qty = Number(item.quantity);
        const safeQty = Number.isFinite(qty) && qty >= 0 ? qty : 0;
        const { unitCostCents, priceCents } = isSelectionRelease
          ? { unitCostCents: 0, priceCents: 0 }
          : computeLineItemUnitAndPriceCents(item);
        return {
          costCode: item.costCode || issueForm.costCode,
          ...(item.costType.trim() ? { costType: item.costType.trim() } : {}),
          description: item.description.trim(),
          quantity: safeQty,
          unit: item.unit.trim() || 'LS',
          unitCostCents,
          priceCents,
        };
      });

    const resolvedTotalCents = isSelectionRelease
      ? 0
      : validLineItems.length > 0
        ? validLineItems.reduce((sum, li) => sum + li.priceCents, 0)
        : Math.round(totalNum * 100);

    setIssuing(true);
    setIssueError(null);
    setAlert(null);

    try {
      const res = await apiFetch<{ purchaseOrder: POItem }>('/api/purchase-orders', {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify({
          homeId: issueForm.homeId,
          costCode: issueForm.costCode,
          subId: issueForm.subId,
          poType: issueForm.poType,
          poKind: issueForm.poKind,
          ...(issueForm.poTitle.trim() ? { poTitle: issueForm.poTitle.trim() } : {}),
          ...(issueForm.scheduledCompletion
            ? { scheduledCompletion: issueForm.scheduledCompletion }
            : {}),
          ...(issueForm.quoteId ? { quoteId: issueForm.quoteId } : {}),
          ...(issueForm.poKind === 'change_order' && issueForm.parentPoId
            ? { parentPoId: issueForm.parentPoId }
            : {}),
          selections: validSelections,
          lineItems: validLineItems,
          scopeSummary: issueForm.scopeSummary.trim(),
          totalCents: resolvedTotalCents,
          planRevision: issueForm.planRevision.trim() || 'Rev 1',
          ...(issueForm.splitScopeOverrideReason.trim()
            ? { splitScopeOverrideReason: issueForm.splitScopeOverrideReason.trim() }
            : {}),
        }),
      });
      closeIssueModal();
      setAlert({
        type: 'ok',
        text: `Issued Purchase Order ${res.purchaseOrder.poNumber} for ${res.purchaseOrder.subName} (${formatCurrencyExact(
          res.purchaseOrder.totalCents
        )}).`,
      });
      await loadPos();
    } catch (err: unknown) {
      const e = err as ApiErrorLike;
      const reasons = e.data?.blockingReasons?.map((r) => r.message);
      setIssueError({
        text: e.message || 'Failed to issue purchase order.',
        reasons,
      });
    } finally {
      setIssuing(false);
    }
  };

  const handleTestComplianceBlock = async () => {
    setAlert(null);
    try {
      await apiFetch('/api/purchase-orders', {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify({
          homeId: 'home-ch-14',
          costCode: '19',
          subId: 'sub-hurricane-plumbing',
          poType: 'subcontractor',
          scopeSummary: 'Plumbing rough-in & finish package',
          totalCents: 2_150_000,
        }),
      });
    } catch (err: unknown) {
      const e = err as ApiErrorLike;
      setAlert({
        type: 'err',
        text: e.message,
        reasons: e.data?.blockingReasons?.map((r) => r.message),
      });
    }
  };

  const handleDownloadPdf = async (po: POItem) => {
    setAlert(null);
    setDownloadingPoId(po.id);
    try {
      await downloadApiFile(`/api/purchase-orders/${po.id}/pdf`, `PO-${po.poNumber}.pdf`, {
        role,
        subCompanyId,
      });
    } catch (err: unknown) {
      setAlert({
        type: 'err',
        text: err instanceof Error ? err.message : `Failed to download PDF for ${po.poNumber}.`,
      });
    } finally {
      setDownloadingPoId(null);
    }
  };

  const handleSign = async (id: string) => {
    setAlert(null);
    setSigningPoId(id);
    try {
      const res = await apiFetch<{ purchaseOrder: POItem }>(`/api/purchase-orders/${id}/sign`, {
        method: 'POST',
        role,
        subCompanyId,
      });
      setAlert({
        type: 'ok',
        text: `Recorded DocuSeal e-signature for ${res.purchaseOrder.poNumber} (${res.purchaseOrder.status.replaceAll(
          '_',
          ' '
        )}).`,
      });
      await loadPos();
    } catch (err: unknown) {
      const e = err as ApiErrorLike;
      if (e.status === 401 && e.data?.error === 'ReauthRequired') {
        setPendingSignPoId(id);
        setReauthOpen(true);
        return;
      }
      setAlert({
        type: 'err',
        text: e.message || 'Sign failed.',
      });
    } finally {
      setSigningPoId(null);
    }
  };

  const handleReauthVerified = () => {
    const targetId = pendingSignPoId;
    setReauthOpen(false);
    setPendingSignPoId(null);
    if (targetId) {
      void handleSign(targetId);
    }
  };

  const renderWaitingLabel = (po: POItem) => {
    if (po.status === 'fully_signed') return 'Certificate Stored';
    if (po.status === 'pending_sub_signature') return 'Awaiting Sub Signature';
    if (po.status === 'pending_approver_signature') return 'Awaiting Approver';
    return po.status.replaceAll('_', ' ');
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-display font-bold text-[#111111]">
            Purchase Orders &amp; Subcontract Agreements
          </h1>
          <p className="text-xs text-[#5F5F5A] mt-0.5">
            Subcontractor POs, $0.00 Selection Releases, Change Orders, and compliance-gated
            DocuSeal e-signature.
          </p>
        </div>
        {canIssuePo ? (
          <div className="flex flex-col sm:flex-row w-full sm:w-auto items-stretch sm:items-center gap-2.5">
            {authMode === 'demo' ? (
              <button
                type="button"
                onClick={handleTestComplianceBlock}
                className="w-full sm:w-auto min-h-[44px] flex items-center justify-center px-3.5 py-2 rounded-md border border-[#991B1B] bg-[#FEF2F2] text-xs font-display font-semibold text-[#991B1B] hover:bg-[#991B1B] hover:text-white active:bg-[#991B1B] active:text-white transition-colors"
              >
                Test Expired-COI PO Block (Demo)
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => void openIssueModal()}
              className="w-full sm:w-auto min-h-[44px] flex items-center justify-center px-4 py-2 rounded-md bg-[#FCAE1A] text-xs font-display font-bold text-[#111111] hover:bg-[#111111] hover:text-white active:bg-[#111111] active:text-white transition-colors"
            >
              + Issue Purchase Order
            </button>
          </div>
        ) : null}
      </div>

      {alert ? (
        <div
          role="status"
          className={`rounded-lg px-4 py-3 text-xs border break-words ${
            alert.type === 'err'
              ? 'bg-[#FEF2F2] border-[#FECACA] text-[#991B1B]'
              : 'bg-[#DCFCE7] border-[#BBF7D0] text-[#166534]'
          }`}
        >
          <div className="font-bold">{alert.text}</div>
          {alert.reasons?.map((r, i) => (
            <div key={i} className="mt-1">
              • {r}
            </div>
          ))}
        </div>
      ) : null}

      {loadError ? (
        <div className="bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] px-4 py-3 rounded-lg text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0 break-words">Unable to load purchase orders: {loadError}</div>
          <button
            type="button"
            onClick={() => void loadPos()}
            className="w-full sm:w-auto shrink-0 min-h-[44px] px-4 py-2 rounded-md border border-[#991B1B] bg-white text-xs font-display font-semibold text-[#991B1B] hover:bg-[#991B1B] hover:text-white transition-colors"
          >
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className="bg-white border border-[#E3E3DE] rounded-lg px-4 py-10 text-center text-xs text-[#5F5F5A]">
          Loading purchase orders…
        </div>
      ) : (
        <>
          {/* Mobile Stacked PO Cards (<md) */}
          <div className="md:hidden space-y-3">
            {pos.map((po) => {
              const eligibleToSign = canSignPo(po);
              const isSigning = signingPoId === po.id;
              const isDownloading = downloadingPoId === po.id;
              return (
                <article
                  key={po.id}
                  className="bg-white border border-[#E3E3DE] rounded-lg p-4 space-y-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="font-mono font-bold text-sm text-[#111111] break-all">
                        {po.poNumber}
                      </div>
                      {renderPoKindBadge(po.poKind)}
                    </div>
                    <span
                      className={`shrink-0 inline-block text-[11px] font-semibold px-2.5 py-0.5 rounded-full ${
                        po.status === 'fully_signed'
                          ? 'bg-[#DCFCE7] text-[#166534]'
                          : 'bg-[#FEF3C7] text-[#8A5A00]'
                      }`}
                    >
                      {po.status.replaceAll('_', ' ')}
                    </span>
                  </div>

                  <div className="space-y-2 text-xs">
                    <div className="font-semibold text-[#111111]">
                      {po.homeCode} · {po.costCode} {po.costCodeName}
                    </div>
                    {po.poTitle ? (
                      <div className="text-[#3B3B38] font-medium">{po.poTitle}</div>
                    ) : null}

                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-[#111111]">{po.subName}</span>
                      <span className="inline-block text-[10px] font-display font-bold uppercase px-2 py-0.5 rounded bg-[#F4F4F1] text-[#3B3B38] border border-[#E3E3DE]">
                        {po.poType}
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-3 pt-2 border-t border-[#E3E3DE]/80">
                      <div className="min-w-0">
                        <div className="text-[10px] font-display uppercase tracking-wider text-[#5F5F5A]">
                          Master Agreement
                        </div>
                        <div className="text-[#3B3B38] truncate">
                          {po.masterAgreementRef ?? 'Supplier Terms'}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="text-[10px] font-display uppercase tracking-wider text-[#5F5F5A]">
                          Amount
                        </div>
                        <div className="text-base font-display font-bold tabular-nums text-[#111111]">
                          {formatCurrencyExact(po.totalCents)}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2">
                    {eligibleToSign ? (
                      <button
                        type="button"
                        disabled={isSigning}
                        onClick={() => void handleSign(po.id)}
                        className="w-full min-h-[44px] flex items-center justify-center rounded-md bg-[#FCAE1A] text-xs text-[#111111] font-display font-bold hover:bg-[#111111] hover:text-white active:bg-[#111111] active:text-white disabled:opacity-60 transition-colors"
                      >
                        {isSigning
                          ? 'Recording Signature…'
                          : `E-Sign (${po.status === 'pending_sub_signature' ? 'Sub' : 'Approver'})`}
                      </button>
                    ) : po.status === 'fully_signed' ? (
                      <div className="min-h-[40px] flex items-center justify-center rounded-md bg-[#DCFCE7] text-[#166534] text-xs font-display font-semibold">
                        Certificate Stored
                      </div>
                    ) : (
                      <div className="min-h-[40px] flex items-center justify-center rounded-md bg-[#F4F4F1] text-[#5F5F5A] text-xs font-medium">
                        {renderWaitingLabel(po)}
                      </div>
                    )}
                    <button
                      type="button"
                      disabled={isDownloading}
                      onClick={() => void handleDownloadPdf(po)}
                      className="w-full min-h-[44px] flex items-center justify-center gap-1.5 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:border-[#111111] disabled:opacity-60 transition-colors"
                    >
                      <FileDown className="w-3.5 h-3.5" />
                      {isDownloading ? 'Generating PDF…' : 'Download PO PDF'}
                    </button>
                  </div>
                </article>
              );
            })}

            {pos.length === 0 && !loadError ? (
              <div className="bg-white border border-[#E3E3DE] rounded-lg px-4 py-8 text-center text-xs text-[#5F5F5A]">
                No purchase orders issued yet.
              </div>
            ) : null}
          </div>

          {/* Desktop 6-Column Table (md+) */}
          <div className="hidden md:block bg-white border border-[#E3E3DE] rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#E3E3DE] bg-[#F4F4F1] text-[10px] font-display uppercase text-[#5F5F5A]">
                    <th className="py-3 px-3 lg:px-4">PO Number</th>
                    <th className="py-3 px-2.5 lg:px-3">Home / Code</th>
                    <th className="py-3 px-2.5 lg:px-3">Vendor &amp; Type</th>
                    <th className="py-3 px-2.5 lg:px-3 text-right">Amount</th>
                    <th className="py-3 px-2.5 lg:px-3">E-Sign Status</th>
                    <th className="py-3 px-3 lg:px-4 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E3E3DE]">
                  {pos.map((po) => {
                    const eligibleToSign = canSignPo(po);
                    const isSigning = signingPoId === po.id;
                    const isDownloading = downloadingPoId === po.id;
                    return (
                      <tr key={po.id} className="hover:bg-[#F4F4F1]/40">
                        <td className="py-3 px-3 lg:px-4 whitespace-nowrap">
                          <div className="font-mono font-bold text-[#111111]">{po.poNumber}</div>
                          {po.poKind && po.poKind !== 'contract' ? (
                            <div className="mt-1">{renderPoKindBadge(po.poKind)}</div>
                          ) : null}
                        </td>
                        <td className="py-3 px-2.5 lg:px-3 min-w-0 break-words">
                          <div className="font-semibold text-[#111111]">{po.homeCode}</div>
                          <div className="text-[#5F5F5A]">
                            {po.costCode} {po.costCodeName}
                          </div>
                          {po.poTitle ? (
                            <div className="text-[11px] text-[#3B3B38] mt-0.5">{po.poTitle}</div>
                          ) : null}
                        </td>
                        <td className="py-3 px-2.5 lg:px-3 min-w-0 break-words">
                          <div className="font-medium text-[#111111]">{po.subName}</div>
                          <div className="text-[11px] text-[#5F5F5A]">
                            {po.poType.toUpperCase()} · {po.masterAgreementRef ?? 'Supplier Terms'}
                          </div>
                        </td>
                        <td className="py-3 px-2.5 lg:px-3 text-right tabular-nums font-semibold text-[#111111] whitespace-nowrap">
                          {formatCurrencyExact(po.totalCents)}
                        </td>
                        <td className="py-3 px-2.5 lg:px-3">
                          <span
                            className={`inline-block text-[11px] font-semibold px-2.5 py-0.5 rounded-full ${
                              po.status === 'fully_signed'
                                ? 'bg-[#DCFCE7] text-[#166534]'
                                : 'bg-[#FEF3C7] text-[#8A5A00]'
                            }`}
                          >
                            {po.status.replaceAll('_', ' ')}
                          </span>
                        </td>
                        <td className="py-3 px-3 lg:px-4 text-right">
                          <div className="flex flex-col xl:flex-row items-end xl:items-center justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={isDownloading}
                              onClick={() => void handleDownloadPdf(po)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[#E3E3DE] bg-white text-[#111111] font-display font-semibold hover:border-[#111111] disabled:opacity-60 transition-colors whitespace-nowrap"
                              title="Download Purchase Order PDF"
                            >
                              <FileDown className="w-3.5 h-3.5 shrink-0" />
                              <span className="xl:hidden">{isDownloading ? 'PDF…' : 'PDF'}</span>
                              <span className="hidden xl:inline">
                                {isDownloading ? 'PDF…' : 'Download PO PDF'}
                              </span>
                            </button>
                            {eligibleToSign ? (
                              <button
                                type="button"
                                disabled={isSigning}
                                onClick={() => void handleSign(po.id)}
                                className="px-2.5 py-1.5 rounded bg-[#FCAE1A] text-[#111111] font-display font-bold hover:bg-[#111111] hover:text-white disabled:opacity-60 transition-colors whitespace-nowrap"
                              >
                                {isSigning
                                  ? 'Signing…'
                                  : `E-Sign (${po.status === 'pending_sub_signature' ? 'Sub' : 'Approver'})`}
                              </button>
                            ) : po.status === 'fully_signed' ? (
                              <span className="text-[#166534] font-semibold text-[11px] whitespace-nowrap">
                                Certificate Stored
                              </span>
                            ) : (
                              <span className="text-[#5F5F5A] text-[11px]">
                                {renderWaitingLabel(po)}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {pos.length === 0 && !loadError ? (
                    <tr>
                      <td colSpan={6} className="py-8 px-4 text-center text-xs text-[#5F5F5A]">
                        No purchase orders issued yet.
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* Issue Purchase Order Modal */}
      {showIssueModal && canIssuePo ? (
        <div
          className="fixed inset-0 z-[70] bg-black/50 flex items-end sm:items-center justify-center p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="issue-po-modal-title"
        >
          <div className="bg-white w-full sm:max-w-2xl sm:rounded-xl rounded-t-xl border border-[#E3E3DE] shadow-xl max-h-[92dvh] overflow-y-auto">
            <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-[#E3E3DE] sticky top-0 bg-white z-10">
              <div>
                <h2
                  id="issue-po-modal-title"
                  className="text-sm font-display font-bold text-[#111111]"
                >
                  Issue Purchase Order
                </h2>
                {issueForm.quoteId ? (
                  <p className="text-[11px] text-[#5F5F5A]" title={issueForm.quoteId}>
                    Prefilled from Quote #
                    <span className="font-mono">{issueForm.quoteId.slice(0, 8)}</span>
                  </p>
                ) : null}
              </div>
              <button
                type="button"
                aria-label="Close issue purchase order modal"
                onClick={closeIssueModal}
                className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-md text-[#5F5F5A] hover:text-[#111111] hover:bg-[#F4F4F1]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleIssuePoSubmit} className="p-4 sm:p-5 space-y-4">
              {issueError ? (
                <div className="bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] px-3.5 py-2.5 rounded-md text-xs break-words space-y-1">
                  <div className="font-bold">{issueError.text}</div>
                  {issueError.reasons?.map((reason, idx) => (
                    <div key={idx}>• {reason}</div>
                  ))}
                </div>
              ) : null}

              {loadingRefs ? (
                <div className="py-6 text-center text-xs text-[#5F5F5A]">
                  Loading homes and vendors…
                </div>
              ) : (
                <>
                  {/* PO Kind & Title */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        PO Kind
                      </label>
                      <select
                        value={issueForm.poKind}
                        onChange={(e) => {
                          const nextKind = e.target.value as PoKind;
                          setIssueForm((prev) => ({
                            ...prev,
                            poKind: nextKind,
                            totalDollars:
                              nextKind === 'selection_release' ? '0.00' : prev.totalDollars,
                          }));
                        }}
                        className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                      >
                        {(Object.keys(PO_KIND_LABELS) as PoKind[]).map((kind) => (
                          <option key={kind} value={kind}>
                            {PO_KIND_LABELS[kind]}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Scheduled Completion
                      </label>
                      <input
                        type="date"
                        value={issueForm.scheduledCompletion}
                        onChange={(e) =>
                          setIssueForm({ ...issueForm, scheduledCompletion: e.target.value })
                        }
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      PO Title
                    </label>
                    <input
                      value={issueForm.poTitle}
                      onChange={(e) => setIssueForm({ ...issueForm, poTitle: e.target.value })}
                      placeholder="e.g. Rough Framing Labor Contract / Interior Trim Selection Release"
                      className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Home
                      </label>
                      <select
                        required
                        value={issueForm.homeId}
                        onChange={(e) => {
                          const picked = homes.find((h) => h.id === e.target.value);
                          setIssueForm({
                            ...issueForm,
                            homeId: e.target.value,
                            parentPoId: '',
                            planRevision: picked?.planRevision ?? issueForm.planRevision,
                          });
                        }}
                        className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                      >
                        {homes.length === 0 ? (
                          <option value="">No homes available</option>
                        ) : (
                          homes.map((h) => (
                            <option key={h.id} value={h.id}>
                              {h.homeCode} — {h.planName}
                            </option>
                          ))
                        )}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Plan Revision
                      </label>
                      <input
                        required
                        value={issueForm.planRevision}
                        onChange={(e) =>
                          setIssueForm({ ...issueForm, planRevision: e.target.value })
                        }
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                      />
                    </div>
                  </div>

                  {issueForm.poKind === 'change_order' ? (
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Parent PO (for Change Order)
                      </label>
                      <select
                        value={issueForm.parentPoId}
                        onChange={(e) => {
                          const selectedParentId = e.target.value;
                          const parent = pos.find((p) => p.id === selectedParentId);
                          setIssueForm((prev) => ({
                            ...prev,
                            parentPoId: selectedParentId,
                            ...(parent
                              ? {
                                  homeId: parent.homeId,
                                  costCode: parent.costCode,
                                  subId: parent.subCompanyId,
                                  poType: parent.poType,
                                }
                              : {}),
                          }));
                        }}
                        className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                      >
                        <option value="">Select parent PO (optional)</option>
                        {parentPoOptions.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.poNumber} — {p.costCode} {p.costCodeName} ({p.subName})
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : null}

                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Cost Code
                    </label>
                    <select
                      required
                      value={issueForm.costCode}
                      onChange={(e) => setIssueForm({ ...issueForm, costCode: e.target.value })}
                      className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                    >
                      {ISSUABLE_COST_CODES.map((cc) => (
                        <option key={cc.code} value={cc.code}>
                          {cc.code} — {cc.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Subcontractor / Supplier
                    </label>
                    <select
                      required
                      value={issueForm.subId}
                      onChange={(e) => {
                        const picked = subs.find((s) => s.id === e.target.value);
                        setIssueForm({
                          ...issueForm,
                          subId: e.target.value,
                          poType:
                            picked?.companyType === 'supplier' ? 'supplier' : 'subcontractor',
                        });
                      }}
                      className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                    >
                      {subs.length === 0 ? (
                        <option value="">No vendors available</option>
                      ) : (
                        subs.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.legalName} ({s.companyType}
                            {s.complianceStatus?.eligible === false ? ' · Compliance Blocked' : ''})
                          </option>
                        ))
                      )}
                    </select>
                    {(() => {
                      const pickedSub = subs.find((s) => s.id === issueForm.subId);
                      const isBlocked =
                        pickedSub?.complianceStatus?.eligible === false ||
                        (pickedSub?.complianceStatus as unknown) === 'blocked';
                      if (!isBlocked) return null;
                      const reasons =
                        pickedSub?.complianceStatus &&
                        typeof pickedSub.complianceStatus === 'object'
                          ? pickedSub.complianceStatus.blockingReasons ?? []
                          : [];
                      return (
                        <div
                          role="alert"
                          className="mt-2 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-3 py-2 text-xs text-[#991B1B] space-y-1"
                        >
                          <div className="font-semibold">
                            Compliance Alert: {pickedSub?.legalName} is currently blocked from PO
                            issuance.
                          </div>
                          {reasons.map((reason, idx) => (
                            <div key={idx}>• {reason.message}</div>
                          ))}
                        </div>
                      );
                    })()}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        PO Type
                      </label>
                      <select
                        value={issueForm.poType}
                        onChange={(e) =>
                          setIssueForm({
                            ...issueForm,
                            poType: e.target.value as 'subcontractor' | 'supplier',
                          })
                        }
                        className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                      >
                        <option value="subcontractor">Subcontractor PO (MSA)</option>
                        <option value="supplier">Supplier PO (Materials)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Total Amount ($){' '}
                        {issueForm.poKind === 'selection_release' ? (
                          <span className="text-[11px] font-normal text-[#92400E]">
                            (Locked at $0.00)
                          </span>
                        ) : lineItemsDraft.length > 0 ? (
                          <span className="text-[11px] font-normal text-[#5F5F5A]">
                            (Auto-summed from line items)
                          </span>
                        ) : null}
                      </label>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        required
                        disabled={
                          issueForm.poKind === 'selection_release' || lineItemsDraft.length > 0
                        }
                        placeholder="e.g. 21500.00"
                        value={
                          issueForm.poKind === 'selection_release' ? '0.00' : issueForm.totalDollars
                        }
                        onChange={(e) =>
                          setIssueForm({ ...issueForm, totalDollars: e.target.value })
                        }
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums disabled:bg-[#F4F4F1] disabled:text-[#5F5F5A]"
                      />
                    </div>
                  </div>

                  {/* Dynamic Finish Selections Builder */}
                  <div className="border border-[#E3E3DE] rounded-lg p-3 space-y-2.5 bg-[#F9F9F7]">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-display font-bold text-[#111111]">
                          Finish Selections
                        </div>
                        <div className="text-[11px] text-[#5F5F5A]">
                          Printed in Scope of Work as &lt;value&gt; : &lt;category&gt;
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={handleAddSelection}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[#E3E3DE] bg-white text-[11px] font-display font-semibold text-[#111111] hover:border-[#111111]"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Add Selection
                      </button>
                    </div>

                    {selectionsDraft.length === 0 ? (
                      <div className="text-[11px] text-[#5F5F5A] italic">
                        No finish selections added.
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {selectionsDraft.map((sel, idx) => (
                          <div
                            key={idx}
                            className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center bg-white border border-[#E3E3DE] rounded-md p-2"
                          >
                            <input
                              placeholder="Category (e.g. Cabinets)"
                              value={sel.category}
                              onChange={(e) =>
                                setSelectionsDraft((prev) =>
                                  prev.map((row, i) =>
                                    i === idx ? { ...row, category: e.target.value } : row
                                  )
                                )
                              }
                              className="sm:col-span-4 border border-[#E3E3DE] rounded px-2 py-1.5 text-xs text-[#111111]"
                            />
                            <input
                              placeholder="Value (e.g. White Oak Shaker)"
                              value={sel.value}
                              onChange={(e) =>
                                setSelectionsDraft((prev) =>
                                  prev.map((row, i) =>
                                    i === idx ? { ...row, value: e.target.value } : row
                                  )
                                )
                              }
                              className="sm:col-span-4 border border-[#E3E3DE] rounded px-2 py-1.5 text-xs text-[#111111]"
                            />
                            <input
                              placeholder="Notes (optional)"
                              value={sel.notes}
                              onChange={(e) =>
                                setSelectionsDraft((prev) =>
                                  prev.map((row, i) =>
                                    i === idx ? { ...row, notes: e.target.value } : row
                                  )
                                )
                              }
                              className="sm:col-span-3 border border-[#E3E3DE] rounded px-2 py-1.5 text-xs text-[#111111]"
                            />
                            <button
                              type="button"
                              aria-label="Remove selection"
                              onClick={() => handleRemoveSelection(idx)}
                              className="sm:col-span-1 flex items-center justify-center p-1.5 text-[#991B1B] hover:bg-[#FEF2F2] rounded"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Dynamic PO Line Items Builder */}
                  <div className="border border-[#E3E3DE] rounded-lg p-3 space-y-2.5 bg-[#F9F9F7]">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-display font-bold text-[#111111]">
                          PO Line Items
                        </div>
                        <div className="text-[11px] text-[#5F5F5A]">
                          Auto-computes line prices and PO total (optional; single summary row
                          synthesized on PDF if empty).
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={handleAddLineItem}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[#E3E3DE] bg-white text-[11px] font-display font-semibold text-[#111111] hover:border-[#111111]"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Add Line Item
                      </button>
                    </div>

                    {lineItemsDraft.length === 0 ? (
                      <div className="text-[11px] text-[#5F5F5A] italic">
                        No itemized rows added; enter Total Amount above directly.
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {lineItemsDraft.map((item, idx) => {
                          const rowPriceCents =
                            issueForm.poKind === 'selection_release'
                              ? 0
                              : computeLineItemPriceCents(item);
                          return (
                            <div
                              key={idx}
                              className="bg-white border border-[#E3E3DE] rounded-md p-2.5 space-y-2"
                            >
                              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                                <input
                                  placeholder="Description"
                                  value={item.description}
                                  onChange={(e) =>
                                    setLineItemsDraft((prev) =>
                                      prev.map((row, i) =>
                                        i === idx ? { ...row, description: e.target.value } : row
                                      )
                                    )
                                  }
                                  className="sm:col-span-8 border border-[#E3E3DE] rounded px-2 py-1.5 text-xs text-[#111111]"
                                />
                                <input
                                  placeholder="Cost Type (e.g. Subcontract)"
                                  value={item.costType}
                                  onChange={(e) =>
                                    setLineItemsDraft((prev) =>
                                      prev.map((row, i) =>
                                        i === idx ? { ...row, costType: e.target.value } : row
                                      )
                                    )
                                  }
                                  className="sm:col-span-3 border border-[#E3E3DE] rounded px-2 py-1.5 text-xs text-[#111111]"
                                />
                                <button
                                  type="button"
                                  aria-label="Remove line item"
                                  onClick={() => handleRemoveLineItem(idx)}
                                  className="sm:col-span-1 flex items-center justify-center p-1.5 text-[#991B1B] hover:bg-[#FEF2F2] rounded"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              <div className="grid grid-cols-2 sm:grid-cols-12 gap-2 items-center">
                                <div className="sm:col-span-3">
                                  <input
                                    type="number"
                                    min={0}
                                    step="0.01"
                                    placeholder="Qty"
                                    value={item.quantity}
                                    onChange={(e) =>
                                      setLineItemsDraft((prev) =>
                                        prev.map((row, i) =>
                                          i === idx ? { ...row, quantity: e.target.value } : row
                                        )
                                      )
                                    }
                                    className="w-full border border-[#E3E3DE] rounded px-2 py-1.5 text-xs text-[#111111] tabular-nums"
                                  />
                                </div>
                                <div className="sm:col-span-3">
                                  <input
                                    placeholder="Unit (LS, sq ft)"
                                    value={item.unit}
                                    onChange={(e) =>
                                      setLineItemsDraft((prev) =>
                                        prev.map((row, i) =>
                                          i === idx ? { ...row, unit: e.target.value } : row
                                        )
                                      )
                                    }
                                    className="w-full border border-[#E3E3DE] rounded px-2 py-1.5 text-xs text-[#111111]"
                                  />
                                </div>
                                <div className="sm:col-span-3">
                                  <input
                                    type="number"
                                    step="0.01"
                                    disabled={issueForm.poKind === 'selection_release'}
                                    placeholder="Unit Cost ($)"
                                    value={
                                      issueForm.poKind === 'selection_release'
                                        ? '0.00'
                                        : item.unitCostDollars
                                    }
                                    onChange={(e) =>
                                      setLineItemsDraft((prev) =>
                                        prev.map((row, i) =>
                                          i === idx
                                            ? { ...row, unitCostDollars: e.target.value }
                                            : row
                                        )
                                      )
                                    }
                                    className="w-full border border-[#E3E3DE] rounded px-2 py-1.5 text-xs text-[#111111] tabular-nums disabled:bg-[#F4F4F1]"
                                  />
                                </div>
                                <div className="sm:col-span-3 text-right text-xs font-semibold tabular-nums text-[#111111]">
                                  {formatCurrencyExact(rowPriceCents)}
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Scope Summary{' '}
                      {issueForm.poKind === 'selection_release' &&
                      selectionsDraft.some((s) => s.category.trim() && s.value.trim()) ? (
                        <span className="font-normal text-[#5F5F5A]">
                          (optional when selections are provided)
                        </span>
                      ) : null}
                    </label>
                    <textarea
                      rows={3}
                      required={
                        !(
                          issueForm.poKind === 'selection_release' &&
                          selectionsDraft.some((s) => s.category.trim() && s.value.trim())
                        )
                      }
                      placeholder="Describe included work, plan sheets, and delivery terms…"
                      value={issueForm.scopeSummary}
                      onChange={(e) =>
                        setIssueForm({ ...issueForm, scopeSummary: e.target.value })
                      }
                      className="w-full border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Split-Scope Override Reason{' '}
                      <span className="font-normal text-[#5F5F5A]">
                        (optional — required only for a second contract PO on the same home &amp;
                        code)
                      </span>
                    </label>
                    <input
                      value={issueForm.splitScopeOverrideReason}
                      onChange={(e) =>
                        setIssueForm({ ...issueForm, splitScopeOverrideReason: e.target.value })
                      }
                      placeholder="e.g. Separate basement finish package"
                      className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                    />
                  </div>
                </>
              )}

              <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2.5 pt-2 border-t border-[#E3E3DE]">
                <button
                  type="button"
                  onClick={closeIssueModal}
                  className="w-full sm:w-auto min-h-[44px] px-4 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:border-[#111111]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={issuing || loadingRefs || homes.length === 0 || subs.length === 0}
                  className="w-full sm:w-auto min-h-[44px] px-5 py-2 rounded-md bg-[#111111] text-white text-xs font-display font-bold hover:bg-[#FCAE1A] hover:text-[#111111] disabled:opacity-60 transition-colors"
                >
                  {issuing ? 'Issuing…' : 'Issue Purchase Order'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Re-authentication Modal for 401 ReauthRequired on PO E-Sign */}
      <ReauthModal
        open={reauthOpen}
        onClose={() => {
          setReauthOpen(false);
          setPendingSignPoId(null);
        }}
        onVerified={handleReauthVerified}
        title="Re-verify Password to E-Sign"
      />
    </div>
  );
}

export default function PurchaseOrdersPage() {
  return (
    <Suspense
      fallback={
        <div className="bg-white border border-[#E3E3DE] rounded-lg px-4 py-10 text-center text-xs text-[#5F5F5A]">
          Loading purchase orders…
        </div>
      }
    >
      <PurchaseOrdersContent />
    </Suspense>
  );
}
