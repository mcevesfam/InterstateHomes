'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowRight,
  Download,
  FileText,
  GitBranch,
  Layers,
  Plus,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  COST_CODES,
  calculateNormalizedQuoteTotalCents,
  canAccess,
  type QuoteAttachmentDTO,
  type QuoteAttachmentType,
  type QuoteCostCodeSplit,
  type QuoteKind,
  type QuoteOptionItem,
} from '@interstate/shared';
import {
  apiFetch,
  downloadApiFile,
  formatCurrencyExact,
  uploadFileToPresignedUrl,
} from '@/lib/api';
import { usePageContext } from '@/lib/page-context';
import { useRole } from '@/lib/role-context';

interface QuoteItem {
  id: string;
  homeId?: string;
  homeCode: string;
  planName?: string;
  subdivisionName?: string;
  subCompanyId?: string;
  subName: string;
  costCode: string;
  costCodeName: string;
  status: string;
  responseDeadline: string;
  quotedTotalCents: number;
  quoteKind?: QuoteKind;
  revisionNumber?: number;
  parentQuoteId?: string | null;
  vendorQuoteNumber?: string | null;
  vendorQuoteDate?: string | null;
  validUntil?: string | null;
  baseAmountCents?: number;
  taxCents?: number;
  deliveryCents?: number;
  allowanceCents?: number;
  paymentTerms?: string | null;
  exclusions?: string | null;
  options?: QuoteOptionItem[];
  costCodeSplits?: QuoteCostCodeSplit[];
  normalizedTotalCents?: number;
  attachments?: QuoteAttachmentDTO[];
  rounds: Array<{
    roundNumber: number;
    actorType: string;
    proposedTotalCents: number;
    proposedQuantity?: number;
    comment: string;
    createdAt: string;
  }>;
}

interface HomeOption {
  id: string;
  homeCode: string;
  planName: string;
}

interface SubOption {
  id: string;
  legalName: string;
  companyType: string;
}

interface DraftOptionRow {
  id: string;
  label: string;
  amountDollars: string;
  kind: QuoteOptionItem['kind'];
  selected: boolean;
  notes: string;
}

interface DraftSplitRow {
  costCode: string;
  amountDollars: string;
  label: string;
}

interface QuoteModalFormState {
  homeId: string;
  subCompanyId: string;
  costCode: string;
  quoteKind: QuoteKind;
  responseDeadline: string;
  vendorQuoteNumber: string;
  vendorQuoteDate: string;
  validUntil: string;
  paymentTerms: string;
  baseAmountDollars: string;
  taxDollars: string;
  deliveryDollars: string;
  allowanceDollars: string;
  exclusions: string;
  proposedQuantity: string;
  comment: string;
  options: DraftOptionRow[];
  costCodeSplits: DraftSplitRow[];
}

function defaultDeadlineDate(): string {
  const d = new Date();
  d.setDate(d.getDate() + 7);
  return d.toISOString().slice(0, 10);
}

function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function centsToInputDollars(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return '0.00';
  return (cents / 100).toFixed(2);
}

function parseDollarsToCents(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100);
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function inferAttachmentMimeType(file: File): string {
  if (file.type && file.type.trim().length > 0) return file.type;
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'application/pdf';
}

function makeOptionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `opt-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `opt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function normalizeOptionAmountCents(kind: QuoteOptionItem['kind'], cents: number): number {
  if (kind === 'deduct') return -Math.abs(cents);
  if (kind === 'upgrade') return Math.abs(cents);
  return cents;
}

function AttachmentUploadButton({
  compact,
  isUploading,
  onSelectFile,
}: {
  compact: boolean;
  isUploading: boolean;
  onSelectFile: (file: File | null) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        disabled={isUploading}
        accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0] ?? null;
          e.target.value = '';
          onSelectFile(file);
        }}
      />
      <button
        type="button"
        disabled={isUploading}
        onClick={() => inputRef.current?.click()}
        className={`${
          compact ? 'w-full' : ''
        } min-h-[38px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded border border-[#111111] bg-white text-xs font-display font-semibold text-[#111111] hover:bg-[#111111] hover:text-white disabled:opacity-60 cursor-pointer transition-colors`}
      >
        <Upload className="w-3.5 h-3.5" />
        <span>{isUploading ? 'Uploading…' : 'Attach File'}</span>
      </button>
    </>
  );
}

const QUOTABLE_COST_CODES = COST_CODES.filter(
  (c) => !c.isInternalOnly && c.code !== '00' && c.isEstimateable
);

const QUOTE_KIND_LABELS: Record<QuoteKind, string> = {
  base_bid: 'Base Bid',
  revision: 'Revision',
  supplemental_extra: 'Supplemental / Extra',
};

const ATTACHMENT_TYPE_LABELS: Record<QuoteAttachmentType, string> = {
  bid_pdf: 'Bid PDF',
  layout: 'Layout',
  spec_sheet: 'Spec Sheet',
  addendum: 'Addendum',
};

function createEmptyModalForm(): QuoteModalFormState {
  return {
    homeId: '',
    subCompanyId: '',
    costCode: QUOTABLE_COST_CODES[0]?.code ?? '31',
    quoteKind: 'base_bid',
    responseDeadline: defaultDeadlineDate(),
    vendorQuoteNumber: '',
    vendorQuoteDate: '',
    validUntil: '',
    paymentTerms: 'Net 30',
    baseAmountDollars: '',
    taxDollars: '0.00',
    deliveryDollars: '0.00',
    allowanceDollars: '0.00',
    exclusions: '',
    proposedQuantity: '',
    comment: 'Initial quote sent from estimate.',
    options: [],
    costCodeSplits: [],
  };
}

export default function QuotesPage() {
  const { role, subCompanyId } = useRole();
  const isProjectManager = role === 'project_manager';
  const canIssueQuotes = canAccess(role, 'quotes:issue');
  const canDecideQuotes = canAccess(role, 'quotes:decide');
  const canRespondOwn = canAccess(role, 'quotes:respond_own');
  const canIssuePos = canAccess(role, 'pos:issue');
  const canToggleOptions = canIssueQuotes || canDecideQuotes;

  const [quotes, setQuotes] = useState<QuoteItem[]>([]);
  const [loading, setLoading] = useState(!isProjectManager);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [busyQuoteId, setBusyQuoteId] = useState<string | null>(null);

  // View mode & filters
  const [viewMode, setViewMode] = useState<'leveling' | 'queue'>(
    role === 'subcontractor' ? 'queue' : 'leveling'
  );
  const [homeFilter, setHomeFilter] = useState<string>('ALL');

  useEffect(() => {
    if (role === 'subcontractor') {
      setViewMode('queue');
    }
  }, [role]);

  // Subcontractor counter-offer form state
  const [counterOpenId, setCounterOpenId] = useState<string | null>(null);
  const [counterTotalDollars, setCounterTotalDollars] = useState('');
  const [counterQty, setCounterQty] = useState('');
  const [counterComment, setCounterComment] = useState('');

  // Estimator renegotiate inline note state
  const [renegotiateOpenId, setRenegotiateOpenId] = useState<string | null>(null);
  const [renegotiateNote, setRenegotiateNote] = useState('');

  // Attachment uploader state per quote
  const [attachmentTypeByQuote, setAttachmentTypeByQuote] = useState<
    Record<string, QuoteAttachmentType>
  >({});
  const [attachmentRevByQuote, setAttachmentRevByQuote] = useState<Record<string, string>>({});
  const [uploadingQuoteId, setUploadingQuoteId] = useState<string | null>(null);
  const [downloadingAttId, setDownloadingAttId] = useState<string | null>(null);
  const [expandedSupersededGroups, setExpandedSupersededGroups] = useState<Record<string, boolean>>(
    {}
  );

  // Create / Revise Quote modal state
  const [quoteModalMode, setQuoteModalMode] = useState<'create' | 'revise' | null>(null);
  const [reviseTargetQuote, setReviseTargetQuote] = useState<QuoteItem | null>(null);
  const [homes, setHomes] = useState<HomeOption[]>([]);
  const [subs, setSubs] = useState<SubOption[]>([]);
  const [loadingRefs, setLoadingRefs] = useState(false);
  const [submittingModal, setSubmittingModal] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [modalForm, setModalForm] = useState<QuoteModalFormState>(createEmptyModalForm);

  usePageContext({
    section: 'Quotes & Review',
    entityType: 'quote_queue',
    entityLabel: isProjectManager ? 'Restricted' : `${quotes.length} Quotes`,
    summary: {
      quoteCount: quotes.length,
      adjustedCount: quotes.filter((q) => q.status === 'sub_adjusted').length,
    },
  });

  const loadQuotes = useCallback(
    async (isCancelled?: () => boolean) => {
      if (isProjectManager) {
        setQuotes([]);
        setLoading(false);
        setLoadError(null);
        return;
      }
      setLoading(true);
      setLoadError(null);
      try {
        const res = await apiFetch<{ quotes: QuoteItem[] }>('/api/quotes', { role, subCompanyId });
        if (!isCancelled?.()) {
          setQuotes(res.quotes ?? []);
        }
      } catch (err: unknown) {
        if (!isCancelled?.()) {
          setLoadError(err instanceof Error ? err.message : 'Unable to load quotes.');
        }
      } finally {
        if (!isCancelled?.()) setLoading(false);
      }
    },
    [isProjectManager, role, subCompanyId]
  );

  useEffect(() => {
    let cancelled = false;
    void loadQuotes(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [loadQuotes]);

  useEffect(() => {
    if (!quoteModalMode) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setQuoteModalMode(null);
        setReviseTargetQuote(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [quoteModalMode]);

  const openCreateQuoteModal = async () => {
    setQuoteModalMode('create');
    setReviseTargetQuote(null);
    setModalError(null);
    setModalForm(createEmptyModalForm());
    setLoadingRefs(true);
    try {
      const [homesRes, subsRes] = await Promise.all([
        apiFetch<{ homes: HomeOption[] }>('/api/homes', { role, subCompanyId }),
        apiFetch<{ subcontractors: SubOption[] }>('/api/subcontractors', { role, subCompanyId }),
      ]);
      const homeList = homesRes.homes ?? [];
      const subList = subsRes.subcontractors ?? [];
      setHomes(homeList);
      setSubs(subList);
      setModalForm((prev) => ({
        ...prev,
        homeId: homeList[0]?.id ?? '',
        subCompanyId: subList[0]?.id ?? '',
      }));
    } catch (err: unknown) {
      setModalError(err instanceof Error ? err.message : 'Failed to load homes and vendors.');
    } finally {
      setLoadingRefs(false);
    }
  };

  const openReviseQuoteModal = (quote: QuoteItem) => {
    setQuoteModalMode('revise');
    setReviseTargetQuote(quote);
    setModalError(null);
    setLoadingRefs(false);
    const nextRev = (quote.revisionNumber ?? 1) + 1;
    const baseCents = quote.baseAmountCents ?? quote.quotedTotalCents;
    setModalForm({
      homeId: quote.homeId ?? '',
      subCompanyId: quote.subCompanyId ?? '',
      costCode: quote.costCode,
      quoteKind: 'revision',
      responseDeadline: quote.responseDeadline || defaultDeadlineDate(),
      vendorQuoteNumber: quote.vendorQuoteNumber ?? '',
      vendorQuoteDate: quote.vendorQuoteDate ?? '',
      validUntil: quote.validUntil ?? '',
      paymentTerms: quote.paymentTerms ?? 'Net 30',
      baseAmountDollars: centsToInputDollars(baseCents),
      taxDollars: centsToInputDollars(quote.taxCents ?? 0),
      deliveryDollars: centsToInputDollars(quote.deliveryCents ?? 0),
      allowanceDollars: centsToInputDollars(quote.allowanceCents ?? 0),
      exclusions: quote.exclusions ?? '',
      proposedQuantity: '',
      comment: `Revision ${nextRev} scope/pricing update.`,
      options: (quote.options ?? []).map((opt) => ({
        id: opt.id,
        label: opt.label,
        amountDollars: (opt.amountCents / 100).toFixed(2),
        kind: opt.kind,
        selected: opt.selected,
        notes: opt.notes ?? '',
      })),
      costCodeSplits: (quote.costCodeSplits ?? []).map((split) => ({
        costCode: split.costCode,
        amountDollars: (split.amountCents / 100).toFixed(2),
        label: split.label ?? '',
      })),
    });
  };

  const liveModalNormalizedCents = useMemo(() => {
    const baseCents = parseDollarsToCents(modalForm.baseAmountDollars);
    const taxCents = parseDollarsToCents(modalForm.taxDollars);
    const deliveryCents = parseDollarsToCents(modalForm.deliveryDollars);
    const allowanceCents = parseDollarsToCents(modalForm.allowanceDollars);
    if (
      baseCents === null ||
      taxCents === null ||
      deliveryCents === null ||
      allowanceCents === null
    ) {
      return null;
    }
    const parsedOptions: Array<{ amountCents: number; selected: boolean }> = [];
    for (const opt of modalForm.options) {
      const amt = parseDollarsToCents(opt.amountDollars);
      if (amt === null) return null;
      parsedOptions.push({
        amountCents: normalizeOptionAmountCents(opt.kind, amt),
        selected: opt.selected,
      });
    }
    return calculateNormalizedQuoteTotalCents({
      baseAmountCents: baseCents,
      taxCents,
      deliveryCents,
      allowanceCents,
      options: parsedOptions,
    });
  }, [modalForm]);

  const handleModalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quoteModalMode) return;

    const baseAmountCents = parseDollarsToCents(modalForm.baseAmountDollars);
    const taxCents = parseDollarsToCents(modalForm.taxDollars);
    const deliveryCents = parseDollarsToCents(modalForm.deliveryDollars);
    const allowanceCents = parseDollarsToCents(modalForm.allowanceDollars);

    if (baseAmountCents === null || baseAmountCents < 0 || !modalForm.baseAmountDollars.trim()) {
      setModalError('Enter a valid non-negative Base Amount ($).');
      return;
    }
    if (taxCents === null || taxCents < 0) {
      setModalError('Tax ($) must be non-negative.');
      return;
    }
    if (deliveryCents === null || deliveryCents < 0) {
      setModalError('Delivery ($) must be non-negative.');
      return;
    }
    if (allowanceCents === null || allowanceCents < 0) {
      setModalError('Allowance ($) must be non-negative.');
      return;
    }

    const qtyTrimmed = modalForm.proposedQuantity.trim();
    const qtyNum = qtyTrimmed ? Number(qtyTrimmed) : undefined;
    if (qtyTrimmed && (qtyNum === undefined || !Number.isFinite(qtyNum) || qtyNum < 0)) {
      setModalError('Quantity must be a non-negative number.');
      return;
    }

    const optionsPayload: QuoteOptionItem[] = [];
    for (const opt of modalForm.options) {
      if (!opt.label.trim()) {
        setModalError('Each option/alternate must have a label.');
        return;
      }
      const amt = parseDollarsToCents(opt.amountDollars);
      if (amt === null) {
        setModalError(`Option "${opt.label}" has an invalid dollar amount.`);
        return;
      }
      optionsPayload.push({
        id: opt.id || makeOptionId(),
        label: opt.label.trim(),
        amountCents: normalizeOptionAmountCents(opt.kind, amt),
        kind: opt.kind,
        selected: opt.selected,
        ...(opt.notes.trim() ? { notes: opt.notes.trim() } : {}),
      });
    }

    const splitsPayload: QuoteCostCodeSplit[] = [];
    for (const split of modalForm.costCodeSplits) {
      const amt = parseDollarsToCents(split.amountDollars);
      if (amt === null) {
        setModalError(`Cost code split ${split.costCode} has an invalid dollar amount.`);
        return;
      }
      splitsPayload.push({
        costCode: split.costCode,
        amountCents: amt,
        ...(split.label.trim() ? { label: split.label.trim() } : {}),
      });
    }

    if (quoteModalMode === 'create' && (!modalForm.homeId || !modalForm.subCompanyId)) {
      setModalError('Select both a home and a subcontractor or supplier.');
      return;
    }

    setSubmittingModal(true);
    setModalError(null);
    setFeedback(null);

    const sharedFields = {
      quoteKind: modalForm.quoteKind,
      responseDeadline: modalForm.responseDeadline || undefined,
      vendorQuoteNumber: modalForm.vendorQuoteNumber.trim() || undefined,
      vendorQuoteDate: modalForm.vendorQuoteDate.trim() || undefined,
      validUntil: modalForm.validUntil.trim() || undefined,
      paymentTerms: modalForm.paymentTerms.trim() || undefined,
      exclusions: modalForm.exclusions.trim() || undefined,
      baseAmountCents,
      taxCents,
      deliveryCents,
      allowanceCents,
      options: optionsPayload,
      costCodeSplits: splitsPayload,
      ...(qtyNum !== undefined ? { proposedQuantity: qtyNum } : {}),
      comment: modalForm.comment.trim() || undefined,
    };

    try {
      if (quoteModalMode === 'create') {
        const res = await apiFetch<{ quote: QuoteItem }>('/api/quotes', {
          method: 'POST',
          role,
          subCompanyId,
          body: JSON.stringify({
            ...sharedFields,
            homeId: modalForm.homeId,
            subCompanyId: modalForm.subCompanyId,
            costCode: modalForm.costCode,
            responseDeadline: modalForm.responseDeadline,
            comment: modalForm.comment.trim() || 'Initial quote sent from estimate.',
          }),
        });
        setFeedback({
          type: 'ok',
          text: `Issued quote for ${res.quote.homeCode} · ${res.quote.costCode} to ${res.quote.subName}.`,
        });
      } else if (reviseTargetQuote) {
        const res = await apiFetch<{ quote: QuoteItem }>(
          `/api/quotes/${reviseTargetQuote.id}/revise`,
          {
            method: 'POST',
            role,
            subCompanyId,
            body: JSON.stringify(sharedFields),
          }
        );
        setFeedback({
          type: 'ok',
          text: `Created Rev ${res.quote.revisionNumber ?? 2} for ${res.quote.homeCode} · ${res.quote.costCode} (${res.quote.subName}).`,
        });
      }
      setQuoteModalMode(null);
      setReviseTargetQuote(null);
      await loadQuotes();
    } catch (err: unknown) {
      setModalError(err instanceof Error ? err.message : 'Failed to save quote.');
    } finally {
      setSubmittingModal(false);
    }
  };

  const handleToggleQuoteOption = async (quote: QuoteItem, optionId: string) => {
    if (!canToggleOptions) return;
    if (quote.status !== 'sent' && quote.status !== 'sub_adjusted') return;

    const currentOptions = quote.options ?? [];
    const updatedOptions = currentOptions.map((o) =>
      o.id === optionId ? { ...o, selected: !o.selected } : o
    );

    setBusyQuoteId(quote.id);
    setFeedback(null);
    try {
      const res = await apiFetch<{ quote: QuoteItem }>(`/api/quotes/${quote.id}/options`, {
        method: 'PATCH',
        role,
        subCompanyId,
        body: JSON.stringify({
          options: updatedOptions,
        }),
      });
      setQuotes((prev) => prev.map((q) => (q.id === quote.id ? res.quote : q)));
      setFeedback({
        type: 'ok',
        text: `Updated leveling options for ${quote.homeCode} · ${quote.costCode} (${quote.subName}) — Normalized total ${formatCurrencyExact(
          res.quote.normalizedTotalCents ?? res.quote.quotedTotalCents
        )}.`,
      });
    } catch (err: unknown) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to update quote option.',
      });
    } finally {
      setBusyQuoteId(null);
    }
  };

  const handleDecision = async (
    quote: QuoteItem,
    decision: 'accept' | 'reject' | 'renegotiate',
    note?: string
  ) => {
    setBusyQuoteId(quote.id);
    setFeedback(null);
    try {
      await apiFetch(`/api/quotes/${quote.id}/decision`, {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify({
          decision,
          ...(note && note.trim() ? { note: note.trim() } : {}),
        }),
      });
      const verb =
        decision === 'accept'
          ? 'accepted and synced to estimate'
          : decision === 'reject'
            ? 'rejected'
            : 'returned for renegotiation';
      setFeedback({
        type: 'ok',
        text: `Quote ${quote.homeCode} · ${quote.costCode} (${quote.subName}) ${verb}.`,
      });
      setRenegotiateOpenId(null);
      setRenegotiateNote('');
      await loadQuotes();
    } catch (err: unknown) {
      setFeedback({
        type: 'err',
        text:
          err instanceof Error
            ? err.message
            : `Failed to update quote ${quote.homeCode} · ${quote.costCode}.`,
      });
    } finally {
      setBusyQuoteId(null);
    }
  };

  const openCounterForm = (quote: QuoteItem) => {
    setCounterOpenId(quote.id);
    setCounterTotalDollars((quote.quotedTotalCents / 100).toFixed(2));
    setCounterQty('');
    setCounterComment('');
  };

  const handleSubCounterSubmit = async (e: React.FormEvent, quote: QuoteItem) => {
    e.preventDefault();
    const totalNum = Number(counterTotalDollars);
    if (!Number.isFinite(totalNum) || totalNum < 0) {
      setFeedback({ type: 'err', text: 'Enter a valid proposed total dollar amount.' });
      return;
    }
    if (counterComment.trim().length < 2) {
      setFeedback({
        type: 'err',
        text: 'Provide a brief reason for your price or quantity adjustment.',
      });
      return;
    }
    const qtyTrimmed = counterQty.trim();
    const qtyNum = qtyTrimmed ? Number(qtyTrimmed) : undefined;
    if (qtyTrimmed && (qtyNum === undefined || !Number.isFinite(qtyNum) || qtyNum < 0)) {
      setFeedback({ type: 'err', text: 'Proposed quantity must be a non-negative number.' });
      return;
    }

    setBusyQuoteId(quote.id);
    setFeedback(null);
    try {
      await apiFetch(`/api/quotes/${quote.id}/counter`, {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify({
          proposedTotalCents: Math.round(totalNum * 100),
          ...(qtyNum !== undefined ? { proposedQuantity: qtyNum } : {}),
          comment: counterComment.trim(),
        }),
      });
      setCounterOpenId(null);
      setFeedback({
        type: 'ok',
        text: `Counter-offer submitted on ${quote.homeCode} · ${quote.costCode}.`,
      });
      await loadQuotes();
    } catch (err: unknown) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to submit counter-offer.',
      });
    } finally {
      setBusyQuoteId(null);
    }
  };

  const handleSubAccept = async (quote: QuoteItem) => {
    setBusyQuoteId(quote.id);
    setFeedback(null);
    try {
      await apiFetch(`/api/quotes/${quote.id}/accept`, {
        method: 'POST',
        role,
        subCompanyId,
      });
      setCounterOpenId(null);
      setFeedback({
        type: 'ok',
        text: `Accepted quote ${quote.homeCode} · ${quote.costCode} at ${formatCurrencyExact(
          quote.quotedTotalCents
        )}.`,
      });
      await loadQuotes();
    } catch (err: unknown) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to accept quote.',
      });
    } finally {
      setBusyQuoteId(null);
    }
  };

  const handleAttachmentUpload = async (quote: QuoteItem, file: File | null) => {
    if (!file) return;
    const attachmentType = attachmentTypeByQuote[quote.id] ?? 'bid_pdf';
    const revisionLabel =
      attachmentRevByQuote[quote.id]?.trim() || `Rev ${quote.revisionNumber ?? 1}`;
    const contentType = inferAttachmentMimeType(file);

    setUploadingQuoteId(quote.id);
    setFeedback(null);
    try {
      const presigned = await apiFetch<{
        uploadUrl: string;
        storageKey: string;
        expiresIn: number;
      }>(`/api/quotes/${quote.id}/attachments/upload-url`, {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify({
          fileName: file.name,
          contentType,
          fileSizeBytes: file.size,
        }),
      });

      await uploadFileToPresignedUrl(presigned.uploadUrl, file, {
        contentType,
        role,
        subCompanyId,
      });

      await apiFetch<{ attachment: QuoteAttachmentDTO }>(`/api/quotes/${quote.id}/attachments`, {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify({
          attachmentType,
          fileName: file.name,
          contentType,
          fileSizeBytes: file.size,
          storageKey: presigned.storageKey,
          revisionLabel,
        }),
      });

      setFeedback({
        type: 'ok',
        text: `Uploaded ${file.name} (${ATTACHMENT_TYPE_LABELS[attachmentType]}) to ${quote.homeCode} · ${quote.costCode}.`,
      });
      await loadQuotes();
    } catch (err: unknown) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : `Failed to upload ${file.name}.`,
      });
    } finally {
      setUploadingQuoteId(null);
    }
  };

  const handleAttachmentDownload = async (quote: QuoteItem, att: QuoteAttachmentDTO) => {
    setDownloadingAttId(att.id);
    setFeedback(null);
    try {
      const res = await apiFetch<{
        downloadUrl: string;
        fileName: string;
        contentType: string;
      }>(`/api/quotes/${quote.id}/attachments/${att.id}/download`, {
        role,
        subCompanyId,
      });
      if (res.downloadUrl.startsWith('/api/')) {
        await downloadApiFile(res.downloadUrl, res.fileName || att.fileName, {
          role,
          subCompanyId,
        });
      } else {
        window.open(res.downloadUrl, '_blank', 'noopener,noreferrer');
      }
    } catch (err: unknown) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : `Failed to download ${att.fileName}.`,
      });
    } finally {
      setDownloadingAttId(null);
    }
  };

  const statusBadgeClass = useMemo(
    () => (status: string) => {
      if (status === 'accepted') return 'bg-[#DCFCE7] text-[#166534]';
      if (status === 'rejected') return 'bg-[#FEE2E2] text-[#991B1B]';
      if (status === 'sub_adjusted') return 'bg-[#FFEDD5] text-[#9A3412]';
      if (status === 'superseded') return 'bg-[#F1F5F9] text-[#475569]';
      return 'bg-[#FEF3C7] text-[#8A5A00]';
    },
    []
  );

  const uniqueHomeCodes = useMemo(() => {
    const set = new Set<string>();
    for (const q of quotes) {
      if (q.homeCode) set.add(q.homeCode);
    }
    return Array.from(set).sort();
  }, [quotes]);

  const filteredQuotes = useMemo(
    () => (homeFilter === 'ALL' ? quotes : quotes.filter((q) => q.homeCode === homeFilter)),
    [quotes, homeFilter]
  );

  const levelingGroups = useMemo(() => {
    const groups = new Map<
      string,
      {
        key: string;
        homeCode: string;
        planName?: string;
        subdivisionName?: string;
        costCode: string;
        costCodeName: string;
        quotes: QuoteItem[];
        activeQuotes: QuoteItem[];
        supersededQuotes: QuoteItem[];
        hasAccepted: boolean;
        lowestCents: number | null;
      }
    >();

    for (const q of filteredQuotes) {
      const key = `${q.homeCode}::${q.costCode}`;
      let grp = groups.get(key);
      if (!grp) {
        grp = {
          key,
          homeCode: q.homeCode,
          planName: q.planName,
          subdivisionName: q.subdivisionName,
          costCode: q.costCode,
          costCodeName: q.costCodeName,
          quotes: [],
          activeQuotes: [],
          supersededQuotes: [],
          hasAccepted: false,
          lowestCents: null,
        };
        groups.set(key, grp);
      }
      if (!grp.planName && q.planName) grp.planName = q.planName;
      if (!grp.subdivisionName && q.subdivisionName) grp.subdivisionName = q.subdivisionName;
      grp.quotes.push(q);
    }

    for (const grp of groups.values()) {
      grp.quotes.sort((a, b) => {
        const aNorm = a.normalizedTotalCents ?? a.quotedTotalCents;
        const bNorm = b.normalizedTotalCents ?? b.quotedTotalCents;
        return aNorm - bNorm;
      });
      grp.activeQuotes = grp.quotes.filter((q) => q.status !== 'superseded');
      grp.supersededQuotes = grp.quotes.filter((q) => q.status === 'superseded');
      grp.hasAccepted = grp.quotes.some((q) => q.status === 'accepted');
      const activeTotals = grp.activeQuotes
        .filter((q) => q.status !== 'rejected')
        .map((q) => q.normalizedTotalCents ?? q.quotedTotalCents);
      grp.lowestCents = activeTotals.length > 0 ? Math.min(...activeTotals) : null;
    }

    return Array.from(groups.values()).sort((a, b) =>
      `${a.homeCode}-${a.costCode}`.localeCompare(`${b.homeCode}-${b.costCode}`)
    );
  }, [filteredQuotes]);

  const renderAttachmentsPanel = (q: QuoteItem, compact = false) => {
    const attachments = q.attachments ?? [];
    const canUploadAtt =
      canIssueQuotes || canDecideQuotes || (canRespondOwn && q.subCompanyId === subCompanyId);
    const isUploading = uploadingQuoteId === q.id;
    const selectedType = attachmentTypeByQuote[q.id] ?? 'bid_pdf';
    const revLabel = attachmentRevByQuote[q.id] ?? `Rev ${q.revisionNumber ?? 1}`;

    return (
      <div
        className={`border border-[#E3E3DE] rounded-md bg-[#F4F4F1]/30 ${
          compact ? 'p-3 space-y-2.5' : 'p-3.5 space-y-3'
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-display font-bold text-[#111111]">
            <FileText className="w-3.5 h-3.5 text-[#5F5F5A]" />
            <span>Attachments ({attachments.length})</span>
          </div>
        </div>

        {attachments.length > 0 ? (
          <div className="divide-y divide-[#E3E3DE] border border-[#E3E3DE] rounded bg-white">
            {attachments.map((att) => (
              <div
                key={att.id}
                className={`px-3 py-2 flex flex-col ${
                  compact ? '' : 'sm:flex-row sm:items-center'
                } justify-between gap-2 text-xs min-w-0`}
              >
                <div className="min-w-0 flex flex-wrap items-center gap-1.5">
                  <span className="shrink-0 px-2 py-0.5 rounded bg-[#F4F4F1] text-[10px] font-display font-bold uppercase text-[#111111]">
                    {ATTACHMENT_TYPE_LABELS[att.attachmentType] ?? att.attachmentType}
                  </span>
                  <span className="font-medium text-[#111111] truncate max-w-full">
                    {att.fileName}
                  </span>
                  <span className="text-[11px] text-[#5F5F5A] shrink-0">
                    {att.revisionLabel} · {formatFileSize(att.fileSizeBytes)}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={downloadingAttId === att.id}
                  onClick={() => void handleAttachmentDownload(q, att)}
                  className={`shrink-0 min-h-[36px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded border border-[#E3E3DE] bg-white text-[11px] font-display font-semibold text-[#111111] hover:border-[#111111] disabled:opacity-60 ${
                    compact ? 'w-full' : ''
                  }`}
                >
                  <Download className="w-3.5 h-3.5" />
                  {downloadingAttId === att.id ? 'Loading…' : 'Download'}
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-[11px] text-[#5F5F5A]">No bid PDFs or spec attachments yet.</div>
        )}

        {canUploadAtt ? (
          <div
            className={`flex flex-col ${
              compact ? '' : 'sm:flex-row sm:items-center'
            } gap-2 pt-1 min-w-0`}
          >
            <select
              aria-label={`Attachment type for ${q.homeCode} ${q.costCode}`}
              value={selectedType}
              onChange={(e) =>
                setAttachmentTypeByQuote((prev) => ({
                  ...prev,
                  [q.id]: e.target.value as QuoteAttachmentType,
                }))
              }
              className={`${
                compact ? 'w-full' : ''
              } min-h-[38px] border border-[#E3E3DE] bg-white rounded px-2.5 py-1 text-xs text-[#111111]`}
            >
              <option value="bid_pdf">Bid PDF</option>
              <option value="layout">Layout</option>
              <option value="spec_sheet">Spec Sheet</option>
              <option value="addendum">Addendum</option>
            </select>
            <input
              type="text"
              aria-label="Attachment revision label"
              value={revLabel}
              onChange={(e) =>
                setAttachmentRevByQuote((prev) => ({ ...prev, [q.id]: e.target.value }))
              }
              placeholder="Rev 1"
              className={`${
                compact ? 'w-full' : 'w-full sm:w-24'
              } min-h-[38px] border border-[#E3E3DE] bg-white rounded px-2.5 py-1 text-xs text-[#111111]`}
            />
            <AttachmentUploadButton
              compact={compact}
              isUploading={isUploading}
              onSelectFile={(file) => void handleAttachmentUpload(q, file)}
            />
          </div>
        ) : null}
      </div>
    );
  };

  if (isProjectManager) {
    return (
      <div className="space-y-5">
        <div>
          <h1 className="text-2xl font-display font-bold text-[#111111]">
            Quotes &amp; Sub Approval
          </h1>
          <p className="text-xs text-[#5F5F5A] mt-0.5">
            Subcontractor approvals, counter-offers, and round history.
          </p>
        </div>
        <div className="bg-white border border-[#E3E3DE] rounded-lg px-5 py-8 text-center space-y-4">
          <div className="space-y-1.5 max-w-md mx-auto">
            <h2 className="text-base font-display font-bold text-[#111111]">
              Access Restricted — Estimating &amp; Subcontractor Workflow
            </h2>
            <p className="text-xs text-[#5F5F5A]">
              Quote issuance and price negotiations are managed by Estimators, Approvers, and
              Subcontractors. Field teams can review signed scopes on Purchase Orders and Budgets or
              log scope questions in Clarifications.
            </p>
          </div>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-2.5">
            <Link
              href="/purchase-orders"
              className="w-full sm:w-auto min-h-[44px] inline-flex items-center justify-center px-5 py-2.5 rounded-md bg-[#FCAE1A] text-xs font-display font-bold text-[#111111] hover:bg-[#111111] hover:text-white transition-colors"
            >
              View Purchase Orders
            </Link>
            <Link
              href="/clarifications"
              className="w-full sm:w-auto min-h-[44px] inline-flex items-center justify-center px-5 py-2.5 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:border-[#111111] transition-colors"
            >
              Open Clarifications
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const today = todayIsoDate();

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-display font-bold text-[#111111]">
            Quotes &amp; Bid Leveling
          </h1>
          <p className="text-xs text-[#5F5F5A] mt-0.5">
            Side-by-side bid leveling, options and alternates, revisions, attachments, and PO handoff.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
          {uniqueHomeCodes.length > 1 ? (
            <select
              aria-label="Filter quotes by home"
              value={homeFilter}
              onChange={(e) => setHomeFilter(e.target.value)}
              className="min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-xs font-display font-semibold text-[#111111]"
            >
              <option value="ALL">All Homes ({quotes.length})</option>
              {uniqueHomeCodes.map((hc) => (
                <option key={hc} value={hc}>
                  {hc}
                </option>
              ))}
            </select>
          ) : null}

          <div className="inline-flex rounded-md border border-[#E3E3DE] bg-white p-1">
            <button
              type="button"
              onClick={() => setViewMode('leveling')}
              className={`min-h-[36px] px-3 py-1.5 rounded text-xs font-display font-bold inline-flex items-center gap-1.5 transition-colors ${
                viewMode === 'leveling'
                  ? 'bg-[#111111] text-white'
                  : 'text-[#5F5F5A] hover:text-[#111111]'
              }`}
            >
              <Layers className="w-3.5 h-3.5" />
              Bid Leveling
            </button>
            <button
              type="button"
              onClick={() => setViewMode('queue')}
              className={`min-h-[36px] px-3 py-1.5 rounded text-xs font-display font-bold transition-colors ${
                viewMode === 'queue'
                  ? 'bg-[#111111] text-white'
                  : 'text-[#5F5F5A] hover:text-[#111111]'
              }`}
            >
              Quote Queue
            </button>
          </div>

          {canIssueQuotes ? (
            <button
              type="button"
              onClick={() => void openCreateQuoteModal()}
              className="w-full sm:w-auto min-h-[44px] flex items-center justify-center px-4 py-2 rounded-md bg-[#FCAE1A] text-xs font-display font-bold text-[#111111] hover:bg-[#111111] hover:text-white active:bg-[#111111] active:text-white transition-colors"
            >
              + Issue Quote
            </button>
          ) : null}
        </div>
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
          <div className="min-w-0 break-words">Unable to load quotes: {loadError}</div>
          <button
            type="button"
            onClick={() => void loadQuotes()}
            className="w-full sm:w-auto shrink-0 min-h-[44px] px-4 py-2 rounded-md border border-[#991B1B] bg-white text-xs font-display font-semibold text-[#991B1B] hover:bg-[#991B1B] hover:text-white transition-colors"
          >
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className="bg-white border border-[#E3E3DE] rounded-lg px-4 py-10 text-center text-xs text-[#5F5F5A]">
          Loading quotes…
        </div>
      ) : filteredQuotes.length === 0 && !loadError ? (
        <div className="bg-white border border-[#E3E3DE] rounded-lg px-4 py-8 text-center text-xs text-[#5F5F5A]">
          No quotes in queue.
        </div>
      ) : viewMode === 'leveling' ? (
        <div className="space-y-6">
          {levelingGroups.map((group) => {
            const showSuperseded = Boolean(expandedSupersededGroups[group.key]);
            const visibleGroupQuotes = showSuperseded
              ? [...group.activeQuotes, ...group.supersededQuotes]
              : group.activeQuotes;

            return (
              <section
                key={group.key}
                className="bg-white border border-[#E3E3DE] rounded-lg overflow-hidden"
              >
                <div className="px-4 sm:px-5 py-3.5 bg-[#F4F4F1]/70 border-b border-[#E3E3DE] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="font-display font-bold text-sm sm:text-base text-[#111111]">
                      {group.homeCode}
                      {group.planName ? ` (${group.planName})` : ''} · {group.costCode}{' '}
                      {group.costCodeName}
                    </h2>
                    {group.subdivisionName ? (
                      <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-white border border-[#E3E3DE] text-[#5F5F5A]">
                        {group.subdivisionName}
                      </span>
                    ) : null}
                    <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-white border border-[#E3E3DE] text-[#5F5F5A]">
                      {group.activeQuotes.length}{' '}
                      {group.activeQuotes.length === 1 ? 'quote' : 'quotes'}
                    </span>
                  </div>
                  {group.lowestCents !== null ? (
                    <div className="text-xs text-[#5F5F5A]">
                      Lowest normalized:{' '}
                      <span className="font-display font-bold text-[#111111] tabular-nums">
                        {formatCurrencyExact(group.lowestCents)}
                      </span>
                    </div>
                  ) : null}
                </div>

                {visibleGroupQuotes.length > 0 ? (
                  <div className="p-4 sm:p-5 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                    {visibleGroupQuotes.map((q) => {
                      const isBusy = busyQuoteId === q.id;
                      const baseCents = q.baseAmountCents ?? q.quotedTotalCents;
                      const taxCents = q.taxCents ?? 0;
                      const deliveryCents = q.deliveryCents ?? 0;
                      const allowanceCents = q.allowanceCents ?? 0;
                      const normalizedCents = q.normalizedTotalCents ?? q.quotedTotalCents;
                      const options = q.options ?? [];
                      const splits = q.costCodeSplits ?? [];
                      const isLowest =
                        !group.hasAccepted &&
                        group.activeQuotes.length > 1 &&
                        q.status !== 'rejected' &&
                        q.status !== 'superseded' &&
                        group.lowestCents !== null &&
                        normalizedCents === group.lowestCents;
                      const showTradeAwarded =
                        group.hasAccepted && q.status !== 'accepted' && q.status !== 'superseded';
                      const isExpired = Boolean(q.validUntil && q.validUntil < today);
                      const isFinalized =
                        q.status === 'accepted' ||
                        q.status === 'rejected' ||
                        q.status === 'superseded';
                      const canEditThisQuoteOptions = canToggleOptions && !isFinalized;
                      const latestRound = q.rounds[q.rounds.length - 1];
                      const counterProposedCents =
                        q.status === 'sub_adjusted' && latestRound?.actorType === 'subcontractor'
                          ? latestRound.proposedTotalCents
                          : null;

                      return (
                        <article
                          key={q.id}
                          className={`border rounded-lg p-4 flex flex-col justify-between gap-4 overflow-hidden min-w-0 ${
                            q.status === 'accepted'
                              ? 'border-[#86EFAC] bg-[#F0FDF4]/40'
                              : q.status === 'superseded'
                                ? 'border-[#E3E3DE] bg-[#F8FAFC]/70 opacity-85'
                                : isLowest
                                  ? 'border-[#FCAE1A] bg-white'
                                  : 'border-[#E3E3DE] bg-white'
                          }`}
                        >
                          <div className="space-y-3 min-w-0">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="font-display font-bold text-sm text-[#111111] break-words">
                                  {q.subName}
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5 mt-1">
                                  <span
                                    className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${statusBadgeClass(
                                      q.status
                                    )}`}
                                  >
                                    {q.status.replaceAll('_', ' ')}
                                  </span>
                                  {counterProposedCents !== null ? (
                                    <span className="text-[10px] font-display font-bold px-2 py-0.5 rounded-full bg-[#FFEDD5] text-[#9A3412] tabular-nums">
                                      Counter Proposed {formatCurrencyExact(counterProposedCents)}
                                    </span>
                                  ) : null}
                                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[#F4F4F1] text-[#111111]">
                                    {QUOTE_KIND_LABELS[q.quoteKind ?? 'base_bid']}
                                  </span>
                                  <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[#F4F4F1] text-[#5F5F5A]">
                                    <GitBranch className="w-3 h-3" />
                                    Rev {q.revisionNumber ?? 1}
                                    {q.parentQuoteId ? ' (linked)' : ''}
                                  </span>
                                  {isLowest ? (
                                    <span className="text-[10px] font-display font-bold px-2 py-0.5 rounded-full bg-[#FEF3C7] text-[#8A5A00]">
                                      Lowest
                                    </span>
                                  ) : showTradeAwarded ? (
                                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[#F4F4F1] text-[#5F5F5A]">
                                      Trade Awarded
                                    </span>
                                  ) : null}
                                </div>
                              </div>
                            </div>

                            {/* Metadata & Expiration */}
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[#5F5F5A]">
                              {q.vendorQuoteNumber ? <span>#{q.vendorQuoteNumber}</span> : null}
                              {q.paymentTerms ? <span>{q.paymentTerms}</span> : null}
                              {q.validUntil ? (
                                <span
                                  className={`px-1.5 py-0.5 rounded font-semibold ${
                                    isExpired
                                      ? 'bg-[#FEE2E2] text-[#991B1B]'
                                      : 'bg-[#F4F4F1] text-[#5F5F5A]'
                                  }`}
                                >
                                  {isExpired
                                    ? `Expired ${q.validUntil}`
                                    : `Valid until ${q.validUntil}`}
                                </span>
                              ) : (
                                <span>Due {q.responseDeadline}</span>
                              )}
                            </div>

                            {/* Pricing Breakdown */}
                            <div className="border border-[#E3E3DE] rounded-md p-3 bg-[#F4F4F1]/30 space-y-2 text-xs">
                              <div className="flex items-center justify-between">
                                <span className="text-[#5F5F5A]">Base Amount</span>
                                <span className="font-semibold tabular-nums text-[#111111]">
                                  {formatCurrencyExact(baseCents)}
                                </span>
                              </div>

                              {options.length > 0 ? (
                                <div className="pt-1.5 border-t border-[#E3E3DE] space-y-1.5">
                                  <div className="text-[10px] font-display font-bold uppercase text-[#5F5F5A]">
                                    Options / Alternates
                                  </div>
                                  {options.map((opt) => {
                                    const displayAmt = normalizeOptionAmountCents(
                                      opt.kind,
                                      opt.amountCents
                                    );
                                    return (
                                      <label
                                        key={opt.id}
                                        className={`flex items-start justify-between gap-2 text-xs ${
                                          canEditThisQuoteOptions
                                            ? 'cursor-pointer'
                                            : 'cursor-default'
                                        }`}
                                      >
                                        <span className="flex items-start gap-2 min-w-0">
                                          {q.status !== 'superseded' ? (
                                            <input
                                              type="checkbox"
                                              checked={opt.selected}
                                              disabled={!canEditThisQuoteOptions || isBusy}
                                              onChange={() =>
                                                void handleToggleQuoteOption(q, opt.id)
                                              }
                                              className="mt-0.5 h-4 w-4 rounded border-[#E3E3DE] text-[#111111]"
                                            />
                                          ) : null}
                                          <span className="min-w-0">
                                            <span className="text-[#111111] break-words">
                                              {opt.label}
                                            </span>
                                            <span className="ml-1.5 text-[10px] uppercase text-[#5F5F5A]">
                                              ({opt.kind})
                                            </span>
                                          </span>
                                        </span>
                                        <span
                                          className={`shrink-0 font-semibold tabular-nums ${
                                            displayAmt < 0 ? 'text-[#166534]' : 'text-[#111111]'
                                          }`}
                                        >
                                          {displayAmt >= 0 ? '+' : ''}
                                          {formatCurrencyExact(displayAmt)}
                                        </span>
                                      </label>
                                    );
                                  })}
                                </div>
                              ) : null}

                              <div className="flex items-center justify-between pt-1.5 border-t border-[#E3E3DE]">
                                <span className="text-[#5F5F5A]">Tax + Delivery</span>
                                <span className="tabular-nums text-[#111111]">
                                  {formatCurrencyExact(taxCents + deliveryCents)}
                                </span>
                              </div>

                              {allowanceCents > 0 ? (
                                <div className="flex items-center justify-between text-[11px] text-[#5F5F5A]">
                                  <span>Allowance (incl. in base)</span>
                                  <span className="tabular-nums">
                                    {formatCurrencyExact(allowanceCents)}
                                  </span>
                                </div>
                              ) : null}

                              <div className="flex items-center justify-between pt-2 border-t border-[#111111]/15">
                                <span className="font-display font-bold text-[#111111]">
                                  Normalized Total
                                </span>
                                <span className="text-base font-display font-bold tabular-nums text-[#111111]">
                                  {formatCurrencyExact(normalizedCents)}
                                </span>
                              </div>
                            </div>

                            {q.exclusions ? (
                              <div className="flex items-start gap-1.5 rounded bg-[#FEF3C7]/70 border border-[#FDE68A] px-2.5 py-2 text-[11px] text-[#8A5A00]">
                                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                <span className="break-words">
                                  <strong>Exclusions:</strong> {q.exclusions}
                                </span>
                              </div>
                            ) : null}

                            {splits.length > 0 ? (
                              <div className="text-[11px] text-[#5F5F5A] space-y-1">
                                <div className="font-semibold text-[#111111]">
                                  Cost Code Splits:
                                </div>
                                <div className="flex flex-wrap gap-1.5">
                                  {splits.map((s, idx) => (
                                    <span
                                      key={`${s.costCode}-${idx}`}
                                      className="px-2 py-0.5 rounded bg-[#F4F4F1] text-[#111111] tabular-nums"
                                    >
                                      {s.costCode}: {formatCurrencyExact(s.amountCents)}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            ) : null}

                            {renderAttachmentsPanel(q, true)}
                          </div>

                          {/* Card Footer Actions */}
                          <div className="pt-2 border-t border-[#E3E3DE] flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[11px] text-[#5F5F5A]">
                              {q.rounds.length} {q.rounds.length === 1 ? 'round' : 'rounds'}
                            </span>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {(q.status === 'sent' || q.status === 'sub_adjusted') &&
                                (canIssueQuotes ||
                                  (canRespondOwn && q.subCompanyId === subCompanyId)) && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => openReviseQuoteModal(q)}
                                    className="min-h-[36px] px-2.5 py-1 rounded border border-[#E3E3DE] bg-white text-[11px] font-display font-semibold text-[#111111] hover:border-[#111111] disabled:opacity-60"
                                  >
                                    Revise
                                  </button>
                                )}

                              {canDecideQuotes &&
                              (q.status === 'sent' || q.status === 'sub_adjusted') ? (
                                <>
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void handleDecision(q, 'reject')}
                                    className="min-h-[36px] px-2.5 py-1 rounded border border-[#E3E3DE] bg-white text-[11px] font-display font-semibold text-[#991B1B] hover:border-[#991B1B] disabled:opacity-60"
                                  >
                                    Reject
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void handleDecision(q, 'accept')}
                                    className="min-h-[36px] px-3 py-1 rounded bg-[#111111] text-white text-[11px] font-display font-bold hover:bg-[#FCAE1A] hover:text-[#111111] disabled:opacity-60 transition-colors"
                                  >
                                    {isBusy
                                      ? 'Saving…'
                                      : q.status === 'sub_adjusted'
                                        ? 'Accept Adjustment'
                                        : 'Accept Bid'}
                                  </button>
                                </>
                              ) : null}

                              {q.status === 'accepted' && canIssuePos ? (
                                <Link
                                  href={`/purchase-orders?fromQuoteId=${q.id}`}
                                  className="min-h-[36px] inline-flex items-center gap-1 px-3 py-1 rounded bg-[#FCAE1A] text-[11px] font-display font-bold text-[#111111] hover:bg-[#111111] hover:text-white transition-colors"
                                >
                                  Draft PO from Quote
                                  <ArrowRight className="w-3 h-3" />
                                </Link>
                              ) : null}
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                ) : null}

                {group.supersededQuotes.length > 0 ? (
                  <div className="px-4 sm:px-5 py-3 border-t border-[#E3E3DE] bg-[#F8FAFC]/60">
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedSupersededGroups((prev) => ({
                          ...prev,
                          [group.key]: !prev[group.key],
                        }))
                      }
                      className="text-xs font-display font-semibold text-[#5F5F5A] hover:text-[#111111] underline underline-offset-2 cursor-pointer"
                    >
                      {showSuperseded
                        ? `Hide superseded revisions (${group.supersededQuotes.length})`
                        : `Show superseded revisions (${group.supersededQuotes.length})`}
                    </button>
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      ) : (
        <div className="space-y-4">
          {filteredQuotes.map((q) => {
            const isBusy = busyQuoteId === q.id;
            const canSubRespond = canRespondOwn && q.status === 'sent';
            const canReviewAdjustment = canDecideQuotes && q.status === 'sub_adjusted';
            const canAcceptSent = canDecideQuotes && q.status === 'sent';
            const isCounterOpen = counterOpenId === q.id;
            const isRenegotiateOpen = renegotiateOpenId === q.id;
            const baseCents = q.baseAmountCents ?? q.quotedTotalCents;
            const taxCents = q.taxCents ?? 0;
            const deliveryCents = q.deliveryCents ?? 0;
            const allowanceCents = q.allowanceCents ?? 0;
            const normalizedCents = q.normalizedTotalCents ?? q.quotedTotalCents;
            const options = q.options ?? [];
            const splits = q.costCodeSplits ?? [];
            const isExpired = Boolean(q.validUntil && q.validUntil < today);
            const isFinalized =
              q.status === 'accepted' || q.status === 'rejected' || q.status === 'superseded';
            const canEditThisQuoteOptions = canToggleOptions && !isFinalized;
            const latestRound = q.rounds[q.rounds.length - 1];
            const counterProposedCents =
              q.status === 'sub_adjusted' && latestRound?.actorType === 'subcontractor'
                ? latestRound.proposedTotalCents
                : null;

            return (
              <article
                key={q.id}
                className="bg-white border border-[#E3E3DE] rounded-lg p-4 sm:p-5 space-y-4 overflow-hidden min-w-0"
              >
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="font-display font-bold text-base text-[#111111] leading-snug break-words">
                        {q.homeCode} · {q.costCode} {q.costCodeName}
                      </h2>
                      <span
                        className={`shrink-0 text-[11px] font-semibold px-2.5 py-0.5 rounded-full ${statusBadgeClass(
                          q.status
                        )}`}
                      >
                        {q.status.replaceAll('_', ' ')}
                      </span>
                      {counterProposedCents !== null ? (
                        <span className="shrink-0 text-[11px] font-display font-bold px-2.5 py-0.5 rounded-full bg-[#FFEDD5] text-[#9A3412] tabular-nums">
                          Counter Proposed {formatCurrencyExact(counterProposedCents)}
                        </span>
                      ) : null}
                      <span className="shrink-0 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[#F4F4F1] text-[#111111]">
                        {QUOTE_KIND_LABELS[q.quoteKind ?? 'base_bid']} · Rev {q.revisionNumber ?? 1}
                      </span>
                      {q.validUntil ? (
                        <span
                          className={`shrink-0 text-[11px] font-semibold px-2 py-0.5 rounded-full ${
                            isExpired
                              ? 'bg-[#FEE2E2] text-[#991B1B]'
                              : 'bg-[#F4F4F1] text-[#5F5F5A]'
                          }`}
                        >
                          {isExpired ? `Expired ${q.validUntil}` : `Valid until ${q.validUntil}`}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[#5F5F5A] mt-1">
                      <span className="font-medium text-[#3B3B38]">{q.subName}</span>
                      <span>Response deadline {q.responseDeadline}</span>
                      {q.vendorQuoteNumber ? <span>Quote #{q.vendorQuoteNumber}</span> : null}
                      {q.paymentTerms ? <span>{q.paymentTerms}</span> : null}
                    </div>
                  </div>
                  <div className="flex items-baseline justify-between gap-3 sm:block sm:text-right border-t sm:border-t-0 border-[#E3E3DE] pt-2.5 sm:pt-0 shrink-0">
                    <div className="text-[11px] text-[#5F5F5A] sm:hidden">Normalized total</div>
                    <div className="text-lg font-display font-bold tabular-nums text-[#111111]">
                      {formatCurrencyExact(normalizedCents)}
                    </div>
                    <div className="hidden sm:block text-[11px] text-[#5F5F5A]">
                      Normalized total (Base {formatCurrencyExact(baseCents)}
                      {taxCents + deliveryCents > 0
                        ? ` + Tax/Del ${formatCurrencyExact(taxCents + deliveryCents)}`
                        : ''}
                      )
                    </div>
                  </div>
                </div>

                {/* Options / Exclusions / Splits */}
                {options.length > 0 || q.exclusions || splits.length > 0 || allowanceCents > 0 ? (
                  <div className="border border-[#E3E3DE] rounded-md p-3.5 bg-[#F4F4F1]/30 space-y-2.5 text-xs">
                    {options.length > 0 ? (
                      <div className="space-y-1.5">
                        <div className="text-[10px] font-display font-bold uppercase text-[#5F5F5A]">
                          Options / Alternates
                        </div>
                        {options.map((opt) => {
                          const displayAmt = normalizeOptionAmountCents(opt.kind, opt.amountCents);
                          return (
                            <label
                              key={opt.id}
                              className={`flex items-center justify-between gap-3 ${
                                canEditThisQuoteOptions ? 'cursor-pointer' : 'cursor-default'
                              }`}
                            >
                              <span className="flex items-center gap-2 min-w-0">
                                {q.status !== 'superseded' ? (
                                  <input
                                    type="checkbox"
                                    checked={opt.selected}
                                    disabled={!canEditThisQuoteOptions || isBusy}
                                    onChange={() => void handleToggleQuoteOption(q, opt.id)}
                                    className="h-4 w-4 rounded border-[#E3E3DE]"
                                  />
                                ) : null}
                                <span className="text-[#111111]">{opt.label}</span>
                                <span className="text-[10px] uppercase text-[#5F5F5A]">
                                  ({opt.kind})
                                </span>
                              </span>
                              <span
                                className={`font-semibold tabular-nums ${
                                  displayAmt < 0 ? 'text-[#166534]' : 'text-[#111111]'
                                }`}
                              >
                                {displayAmt >= 0 ? '+' : ''}
                                {formatCurrencyExact(displayAmt)}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    ) : null}

                    {allowanceCents > 0 ? (
                      <div className="text-[11px] text-[#5F5F5A]">
                        Allowance included in base: {formatCurrencyExact(allowanceCents)}
                      </div>
                    ) : null}

                    {splits.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <span className="font-semibold text-[#111111]">Cost Code Splits:</span>
                        {splits.map((s, idx) => (
                          <span
                            key={`${s.costCode}-${idx}`}
                            className="px-2 py-0.5 rounded bg-white border border-[#E3E3DE] text-[#111111] tabular-nums"
                          >
                            {s.costCode}: {formatCurrencyExact(s.amountCents)}
                            {s.label ? ` (${s.label})` : ''}
                          </span>
                        ))}
                      </div>
                    ) : null}

                    {q.exclusions ? (
                      <div className="flex items-start gap-1.5 rounded bg-[#FEF3C7]/70 border border-[#FDE68A] px-2.5 py-2 text-[11px] text-[#8A5A00]">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>
                          <strong>Exclusions:</strong> {q.exclusions}
                        </span>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <div className="border border-[#E3E3DE] rounded-md divide-y divide-[#E3E3DE] bg-[#F4F4F1]/40">
                  {q.rounds.map((r) => (
                    <div
                      key={r.roundNumber}
                      className="px-3.5 sm:px-4 py-3 flex flex-col sm:flex-row sm:items-start justify-between gap-1.5 sm:gap-4 text-xs"
                    >
                      <div className="min-w-0 space-y-0.5 sm:space-y-0">
                        <span className="inline-block font-display font-bold uppercase text-[10px] mr-2 text-[#111111]">
                          Round {r.roundNumber} ({r.actorType})
                        </span>
                        <span className="text-[#3B3B38] break-words">{r.comment}</span>
                      </div>
                      <div className="font-semibold tabular-nums text-[#111111] shrink-0">
                        {formatCurrencyExact(r.proposedTotalCents)}
                        {r.proposedQuantity ? ` (${r.proposedQuantity.toLocaleString()} qty)` : ''}
                      </div>
                    </div>
                  ))}
                </div>

                {renderAttachmentsPanel(q, false)}

                {/* Inline Subcontractor Counter-Offer Form */}
                {canSubRespond && isCounterOpen ? (
                  <form
                    onSubmit={(e) => void handleSubCounterSubmit(e, q)}
                    className="border border-[#E3E3DE] rounded-md p-3.5 sm:p-4 bg-[#F4F4F1]/50 space-y-3"
                  >
                    <div className="text-xs font-display font-bold text-[#111111]">
                      Submit Counter-Offer ({q.homeCode} · {q.costCode})
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-semibold text-[#111111] mb-1">
                          Proposed Total ($)
                        </label>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          required
                          value={counterTotalDollars}
                          onChange={(e) => setCounterTotalDollars(e.target.value)}
                          className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-[#111111] mb-1">
                          Proposed Quantity{' '}
                          <span className="font-normal text-[#5F5F5A]">(optional)</span>
                        </label>
                        <input
                          type="number"
                          min={0}
                          step="any"
                          placeholder="Leave blank if unchanged"
                          value={counterQty}
                          onChange={(e) => setCounterQty(e.target.value)}
                          className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Adjustment Reason / Scope Note
                      </label>
                      <textarea
                        rows={2}
                        required
                        placeholder="Explain material, labor, or takeoff quantity adjustment…"
                        value={counterComment}
                        onChange={(e) => setCounterComment(e.target.value)}
                        className="w-full border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                      />
                    </div>
                    <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setCounterOpenId(null)}
                        className="w-full sm:w-auto min-h-[44px] px-4 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:border-[#111111]"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={isBusy}
                        className="w-full sm:w-auto min-h-[44px] px-4 py-2 rounded-md bg-[#FCAE1A] text-xs font-display font-bold text-[#111111] hover:bg-[#111111] hover:text-white disabled:opacity-60 transition-colors"
                      >
                        {isBusy ? 'Submitting…' : 'Send Counter-Offer'}
                      </button>
                    </div>
                  </form>
                ) : null}

                {/* Inline Estimator Renegotiate Note Form */}
                {canReviewAdjustment && isRenegotiateOpen ? (
                  <div className="border border-[#E3E3DE] rounded-md p-3.5 sm:p-4 bg-[#F4F4F1]/50 space-y-3">
                    <label className="block text-xs font-display font-bold text-[#111111]">
                      Renegotiation Note to {q.subName}
                    </label>
                    <textarea
                      rows={2}
                      placeholder="Optional guidance or counter-terms to send back to subcontractor…"
                      value={renegotiateNote}
                      onChange={(e) => setRenegotiateNote(e.target.value)}
                      className="w-full border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                    />
                    <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setRenegotiateOpenId(null);
                          setRenegotiateNote('');
                        }}
                        className="w-full sm:w-auto min-h-[44px] px-4 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:border-[#111111]"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDecision(q, 'renegotiate', renegotiateNote)}
                        className="w-full sm:w-auto min-h-[44px] px-4 py-2 rounded-md bg-[#FCAE1A] text-xs font-display font-bold text-[#111111] hover:bg-[#111111] hover:text-white disabled:opacity-60 transition-colors"
                      >
                        {isBusy ? 'Sending…' : 'Return for Renegotiation'}
                      </button>
                    </div>
                  </div>
                ) : null}

                <div className="flex flex-col sm:flex-row sm:flex-wrap sm:justify-end gap-2.5">
                  {(q.status === 'sent' || q.status === 'sub_adjusted') &&
                    (canIssueQuotes || (canRespondOwn && q.subCompanyId === subCompanyId)) && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => openReviseQuoteModal(q)}
                        className="w-full sm:w-auto min-h-[44px] flex items-center justify-center px-4 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:border-[#111111] disabled:opacity-60 transition-colors"
                      >
                        {canIssueQuotes ? 'Revise Quote' : 'Submit Revision'}
                      </button>
                    )}

                  {canSubRespond && !isCounterOpen ? (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => openCounterForm(q)}
                        className="w-full sm:w-auto min-h-[44px] flex items-center justify-center px-4 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:border-[#111111] disabled:opacity-60 transition-colors"
                      >
                        Submit Counter-Offer
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleSubAccept(q)}
                        className="w-full sm:w-auto min-h-[44px] flex items-center justify-center px-4 py-2 rounded-md bg-[#FCAE1A] text-xs font-display font-bold text-[#111111] hover:bg-[#111111] hover:text-white disabled:opacity-60 transition-colors"
                      >
                        {isBusy ? 'Saving…' : 'Accept Quote'}
                      </button>
                    </>
                  ) : null}

                  {canAcceptSent ? (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDecision(q, 'reject')}
                        className="w-full sm:w-auto min-h-[44px] flex items-center justify-center px-4 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:border-[#111111] disabled:opacity-60 transition-colors"
                      >
                        Reject Bid
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDecision(q, 'accept')}
                        className="w-full sm:w-auto min-h-[44px] flex items-center justify-center px-4 py-2 rounded-md bg-[#111111] text-white text-xs font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] disabled:opacity-60 transition-colors"
                      >
                        {isBusy ? 'Saving…' : 'Accept Bid'}
                      </button>
                    </>
                  ) : null}

                  {canReviewAdjustment ? (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDecision(q, 'reject')}
                        className="w-full sm:w-auto min-h-[44px] flex items-center justify-center px-4 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:border-[#111111] active:bg-[#F4F4F1] disabled:opacity-60 transition-colors"
                      >
                        Reject Adjustment
                      </button>
                      {!isRenegotiateOpen ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            setRenegotiateOpenId(q.id);
                            setRenegotiateNote('');
                          }}
                          className="w-full sm:w-auto min-h-[44px] flex items-center justify-center px-4 py-2 rounded-md border border-[#FCAE1A] bg-[#FEF3C7] text-xs font-display font-bold text-[#8A5A00] hover:bg-[#FCAE1A] hover:text-[#111111] disabled:opacity-60 transition-colors"
                        >
                          Renegotiate
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDecision(q, 'accept')}
                        className="w-full sm:w-auto min-h-[44px] flex items-center justify-center px-4 py-2 rounded-md bg-[#111111] text-white text-xs font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] active:bg-[#FCAE1A] active:text-[#111111] disabled:opacity-60 transition-colors"
                      >
                        {isBusy ? 'Saving…' : 'Accept Adjustment'}
                      </button>
                    </>
                  ) : null}

                  {q.status === 'accepted' && canIssuePos ? (
                    <Link
                      href={`/purchase-orders?fromQuoteId=${q.id}`}
                      className="w-full sm:w-auto min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-md bg-[#FCAE1A] text-xs font-display font-bold text-[#111111] hover:bg-[#111111] hover:text-white transition-colors"
                    >
                      Draft PO from Quote
                      <ArrowRight className="w-3.5 h-3.5" />
                    </Link>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Rich Create / Revise Quote Modal */}
      {quoteModalMode ? (
        <div
          className="fixed inset-0 z-[70] bg-black/50 flex items-end sm:items-center justify-center p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="quote-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setQuoteModalMode(null);
              setReviseTargetQuote(null);
            }
          }}
        >
          <div className="bg-white w-full sm:max-w-2xl sm:rounded-xl rounded-t-xl border border-[#E3E3DE] shadow-xl max-h-[92dvh] overflow-y-auto">
            <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-[#E3E3DE] sticky top-0 bg-white z-10">
              <div>
                <h2 id="quote-modal-title" className="text-sm font-display font-bold text-[#111111]">
                  {quoteModalMode === 'revise' && reviseTargetQuote
                    ? `Revise Quote (${reviseTargetQuote.homeCode} · ${reviseTargetQuote.costCode} — ${reviseTargetQuote.subName})`
                    : 'Issue New Quote'}
                </h2>
                {quoteModalMode === 'revise' && reviseTargetQuote ? (
                  <div className="text-[11px] text-[#5F5F5A]">
                    Creating Rev {(reviseTargetQuote.revisionNumber ?? 1) + 1} linked to{' '}
                    {reviseTargetQuote.parentQuoteId ? 'quote family' : 'Rev 1'}
                  </div>
                ) : null}
              </div>
              <button
                type="button"
                aria-label="Close quote modal"
                onClick={() => {
                  setQuoteModalMode(null);
                  setReviseTargetQuote(null);
                }}
                className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-md text-[#5F5F5A] hover:text-[#111111] hover:bg-[#F4F4F1]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleModalSubmit} className="p-4 sm:p-5 space-y-4">
              {modalError ? (
                <div className="bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] px-3.5 py-2.5 rounded-md text-xs break-words">
                  {modalError}
                </div>
              ) : null}

              {loadingRefs ? (
                <div className="py-6 text-center text-xs text-[#5F5F5A]">
                  Loading homes and subcontractors…
                </div>
              ) : (
                <>
                  {quoteModalMode === 'create' ? (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div>
                        <label className="block text-xs font-semibold text-[#111111] mb-1">
                          Home
                        </label>
                        <select
                          required
                          value={modalForm.homeId}
                          onChange={(e) => setModalForm({ ...modalForm, homeId: e.target.value })}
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
                          Subcontractor / Supplier
                        </label>
                        <select
                          required
                          value={modalForm.subCompanyId}
                          onChange={(e) =>
                            setModalForm({ ...modalForm, subCompanyId: e.target.value })
                          }
                          className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                        >
                          {subs.length === 0 ? (
                            <option value="">No vendors available</option>
                          ) : (
                            subs.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.legalName} ({s.companyType})
                              </option>
                            ))
                          )}
                        </select>
                      </div>

                      <div>
                        <label className="block text-xs font-semibold text-[#111111] mb-1">
                          Cost Code
                        </label>
                        <select
                          required
                          value={modalForm.costCode}
                          onChange={(e) => setModalForm({ ...modalForm, costCode: e.target.value })}
                          className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                        >
                          {QUOTABLE_COST_CODES.map((cc) => (
                            <option key={cc.code} value={cc.code}>
                              {cc.code} — {cc.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  ) : null}

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Quote Kind
                      </label>
                      <select
                        value={modalForm.quoteKind}
                        onChange={(e) =>
                          setModalForm({ ...modalForm, quoteKind: e.target.value as QuoteKind })
                        }
                        className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                      >
                        <option value="base_bid">Base Bid</option>
                        <option value="revision">Revision</option>
                        <option value="supplemental_extra">Supplemental / Extra</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Response Deadline
                      </label>
                      <input
                        type="date"
                        required={quoteModalMode === 'create'}
                        value={modalForm.responseDeadline}
                        onChange={(e) =>
                          setModalForm({ ...modalForm, responseDeadline: e.target.value })
                        }
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Valid Until <span className="font-normal text-[#5F5F5A]">(optional)</span>
                      </label>
                      <input
                        type="date"
                        value={modalForm.validUntil}
                        onChange={(e) => setModalForm({ ...modalForm, validUntil: e.target.value })}
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Vendor Quote #
                      </label>
                      <input
                        type="text"
                        placeholder="e.g. ZRE-2026-119"
                        value={modalForm.vendorQuoteNumber}
                        onChange={(e) =>
                          setModalForm({ ...modalForm, vendorQuoteNumber: e.target.value })
                        }
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Vendor Quote Date
                      </label>
                      <input
                        type="date"
                        value={modalForm.vendorQuoteDate}
                        onChange={(e) =>
                          setModalForm({ ...modalForm, vendorQuoteDate: e.target.value })
                        }
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Payment Terms
                      </label>
                      <input
                        type="text"
                        placeholder="e.g. Net 30"
                        value={modalForm.paymentTerms}
                        onChange={(e) =>
                          setModalForm({ ...modalForm, paymentTerms: e.target.value })
                        }
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                      />
                    </div>
                  </div>

                  {/* Commercial Pricing Breakdown */}
                  <div className="border border-[#E3E3DE] rounded-md p-3.5 bg-[#F4F4F1]/40 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-display font-bold text-[#111111]">
                        Pricing Breakdown
                      </span>
                      <span className="text-xs font-display font-bold tabular-nums text-[#111111]">
                        Normalized Total:{' '}
                        {liveModalNormalizedCents !== null
                          ? formatCurrencyExact(liveModalNormalizedCents)
                          : '—'}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      <div>
                        <label className="block text-xs font-semibold text-[#111111] mb-1">
                          Base Amount ($)
                        </label>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          required
                          placeholder="16500.00"
                          value={modalForm.baseAmountDollars}
                          onChange={(e) =>
                            setModalForm({ ...modalForm, baseAmountDollars: e.target.value })
                          }
                          className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-[#111111] mb-1">
                          Tax ($)
                        </label>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={modalForm.taxDollars}
                          onChange={(e) =>
                            setModalForm({ ...modalForm, taxDollars: e.target.value })
                          }
                          className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-[#111111] mb-1">
                          Delivery ($)
                        </label>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={modalForm.deliveryDollars}
                          onChange={(e) =>
                            setModalForm({ ...modalForm, deliveryDollars: e.target.value })
                          }
                          className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-[#111111] mb-1">
                          Allowance ($)
                        </label>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          title="Informational breakout already included in Base Amount"
                          value={modalForm.allowanceDollars}
                          onChange={(e) =>
                            setModalForm({ ...modalForm, allowanceDollars: e.target.value })
                          }
                          className="w-full min-h-[44px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                        />
                      </div>
                    </div>
                    <p className="text-[11px] text-[#5F5F5A]">
                      Normalized total = Base + Tax + Delivery + Selected Options. Allowance is
                      tracked as an informational breakout so it is never double-counted.
                    </p>
                  </div>

                  {/* Dynamic Options / Alternates Builder */}
                  <div className="border border-[#E3E3DE] rounded-md p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-display font-bold text-[#111111]">
                        Options / Alternates ({modalForm.options.length})
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setModalForm((prev) => ({
                            ...prev,
                            options: [
                              ...prev.options,
                              {
                                id: makeOptionId(),
                                label: '',
                                amountDollars: '0.00',
                                kind: 'upgrade',
                                selected: false,
                                notes: '',
                              },
                            ],
                          }))
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[#E3E3DE] bg-white text-[11px] font-display font-semibold text-[#111111] hover:border-[#111111]"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Add Option
                      </button>
                    </div>

                    {modalForm.options.map((opt, idx) => (
                      <div
                        key={opt.id}
                        className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center border border-[#E3E3DE] rounded p-2.5 bg-[#F4F4F1]/30"
                      >
                        <div className="sm:col-span-5">
                          <input
                            type="text"
                            placeholder="Option label (e.g. 50A EV Prewire)"
                            value={opt.label}
                            onChange={(e) =>
                              setModalForm((prev) => ({
                                ...prev,
                                options: prev.options.map((row, i) =>
                                  i === idx ? { ...row, label: e.target.value } : row
                                ),
                              }))
                            }
                            className="w-full min-h-[38px] border border-[#E3E3DE] bg-white rounded px-2.5 py-1 text-xs text-[#111111]"
                          />
                        </div>
                        <div className="sm:col-span-3">
                          <select
                            value={opt.kind}
                            onChange={(e) =>
                              setModalForm((prev) => ({
                                ...prev,
                                options: prev.options.map((row, i) =>
                                  i === idx
                                    ? { ...row, kind: e.target.value as QuoteOptionItem['kind'] }
                                    : row
                                ),
                              }))
                            }
                            className="w-full min-h-[38px] border border-[#E3E3DE] bg-white rounded px-2 py-1 text-xs text-[#111111]"
                          >
                            <option value="upgrade">Upgrade (+)</option>
                            <option value="deduct">Deduct (-)</option>
                            <option value="conditional">Conditional</option>
                            <option value="tier">Tier</option>
                          </select>
                        </div>
                        <div className="sm:col-span-2">
                          <input
                            type="number"
                            step="0.01"
                            placeholder="Amount $"
                            value={opt.amountDollars}
                            onChange={(e) =>
                              setModalForm((prev) => ({
                                ...prev,
                                options: prev.options.map((row, i) =>
                                  i === idx ? { ...row, amountDollars: e.target.value } : row
                                ),
                              }))
                            }
                            className="w-full min-h-[38px] border border-[#E3E3DE] bg-white rounded px-2 py-1 text-xs text-[#111111] tabular-nums"
                          />
                        </div>
                        <div className="sm:col-span-2 flex items-center justify-between sm:justify-end gap-2">
                          <label className="inline-flex items-center gap-1 text-[11px] text-[#111111]">
                            <input
                              type="checkbox"
                              checked={opt.selected}
                              onChange={(e) =>
                                setModalForm((prev) => ({
                                  ...prev,
                                  options: prev.options.map((row, i) =>
                                    i === idx ? { ...row, selected: e.target.checked } : row
                                  ),
                                }))
                              }
                            />
                            Sel
                          </label>
                          <button
                            type="button"
                            aria-label="Remove option"
                            onClick={() =>
                              setModalForm((prev) => ({
                                ...prev,
                                options: prev.options.filter((_, i) => i !== idx),
                              }))
                            }
                            className="p-1.5 text-[#5F5F5A] hover:text-[#991B1B]"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Optional Multi-Cost-Code Splits */}
                  <div className="border border-[#E3E3DE] rounded-md p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-display font-bold text-[#111111]">
                        Multi-Cost-Code Splits ({modalForm.costCodeSplits.length})
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setModalForm((prev) => ({
                            ...prev,
                            costCodeSplits: [
                              ...prev.costCodeSplits,
                              {
                                costCode: prev.costCode || QUOTABLE_COST_CODES[0]?.code || '31',
                                amountDollars: '0.00',
                                label: '',
                              },
                            ],
                          }))
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[#E3E3DE] bg-white text-[11px] font-display font-semibold text-[#111111] hover:border-[#111111]"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Add Split
                      </button>
                    </div>

                    {modalForm.costCodeSplits.map((split, idx) => (
                      <div
                        key={`split-${idx}`}
                        className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center border border-[#E3E3DE] rounded p-2.5 bg-[#F4F4F1]/30"
                      >
                        <div className="sm:col-span-4">
                          <select
                            value={split.costCode}
                            onChange={(e) =>
                              setModalForm((prev) => ({
                                ...prev,
                                costCodeSplits: prev.costCodeSplits.map((row, i) =>
                                  i === idx ? { ...row, costCode: e.target.value } : row
                                ),
                              }))
                            }
                            className="w-full min-h-[38px] border border-[#E3E3DE] bg-white rounded px-2 py-1 text-xs text-[#111111]"
                          >
                            {QUOTABLE_COST_CODES.map((cc) => (
                              <option key={cc.code} value={cc.code}>
                                {cc.code} — {cc.name}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="sm:col-span-3">
                          <input
                            type="number"
                            step="0.01"
                            placeholder="Amount $"
                            value={split.amountDollars}
                            onChange={(e) =>
                              setModalForm((prev) => ({
                                ...prev,
                                costCodeSplits: prev.costCodeSplits.map((row, i) =>
                                  i === idx ? { ...row, amountDollars: e.target.value } : row
                                ),
                              }))
                            }
                            className="w-full min-h-[38px] border border-[#E3E3DE] bg-white rounded px-2 py-1 text-xs text-[#111111] tabular-nums"
                          />
                        </div>
                        <div className="sm:col-span-4">
                          <input
                            type="text"
                            placeholder="Split label (optional)"
                            value={split.label}
                            onChange={(e) =>
                              setModalForm((prev) => ({
                                ...prev,
                                costCodeSplits: prev.costCodeSplits.map((row, i) =>
                                  i === idx ? { ...row, label: e.target.value } : row
                                ),
                              }))
                            }
                            className="w-full min-h-[38px] border border-[#E3E3DE] bg-white rounded px-2.5 py-1 text-xs text-[#111111]"
                          />
                        </div>
                        <div className="sm:col-span-1 flex justify-end">
                          <button
                            type="button"
                            aria-label="Remove split"
                            onClick={() =>
                              setModalForm((prev) => ({
                                ...prev,
                                costCodeSplits: prev.costCodeSplits.filter((_, i) => i !== idx),
                              }))
                            }
                            className="p-1.5 text-[#5F5F5A] hover:text-[#991B1B]"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Exclusions <span className="font-normal text-[#5F5F5A]">(optional)</span>
                      </label>
                      <textarea
                        rows={2}
                        placeholder="e.g. Excludes decorative fixtures & crane rental…"
                        value={modalForm.exclusions}
                        onChange={(e) => setModalForm({ ...modalForm, exclusions: e.target.value })}
                        className="w-full border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-[#111111] mb-1">
                        Takeoff Quantity{' '}
                        <span className="font-normal text-[#5F5F5A]">(optional)</span>
                      </label>
                      <input
                        type="number"
                        min={0}
                        step="any"
                        placeholder="e.g. 2450"
                        value={modalForm.proposedQuantity}
                        onChange={(e) =>
                          setModalForm({ ...modalForm, proposedQuantity: e.target.value })
                        }
                        className="w-full min-h-[44px] border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111] tabular-nums"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-[#111111] mb-1">
                      Scope / Revision Comment
                    </label>
                    <textarea
                      rows={2}
                      value={modalForm.comment}
                      onChange={(e) => setModalForm({ ...modalForm, comment: e.target.value })}
                      className="w-full border border-[#E3E3DE] rounded-md px-3 py-2 text-base sm:text-sm text-[#111111]"
                    />
                  </div>
                </>
              )}

              <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2.5 pt-2 border-t border-[#E3E3DE]">
                <button
                  type="button"
                  onClick={() => {
                    setQuoteModalMode(null);
                    setReviseTargetQuote(null);
                  }}
                  className="w-full sm:w-auto min-h-[44px] px-4 py-2 rounded-md border border-[#E3E3DE] bg-white text-xs font-display font-semibold text-[#111111] hover:border-[#111111]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    submittingModal ||
                    loadingRefs ||
                    (quoteModalMode === 'create' && (homes.length === 0 || subs.length === 0))
                  }
                  className="w-full sm:w-auto min-h-[44px] px-5 py-2 rounded-md bg-[#111111] text-white text-xs font-display font-bold hover:bg-[#FCAE1A] hover:text-[#111111] disabled:opacity-60 transition-colors"
                >
                  {submittingModal
                    ? 'Saving…'
                    : quoteModalMode === 'revise'
                      ? 'Submit Revision'
                      : 'Send Quote'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
