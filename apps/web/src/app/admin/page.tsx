'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Copy,
  KeyRound,
  MailPlus,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  ROLE_LABELS,
  canAccess,
  type SystemSettingsConfig,
  type UserRole,
} from '@interstate/shared';
import { apiFetch, formatCurrency } from '@/lib/api';
import { usePageContext } from '@/lib/page-context';
import { useRole } from '@/lib/role-context';

interface AuditRow {
  id: string;
  actorEmail: string;
  action: string;
  entityType: string;
  entityId: string;
  ipAddress: string;
  createdAt: string;
}

interface UserEmailAliasRow {
  id: string;
  email: string;
  createdAt: string;
}

interface AdminUserRow {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  subCompanyId: string | null;
  status: string;
  mfaEnabled: boolean;
  approvalLimitCents: number | null;
  lastLoginAt: string | null;
  failedLoginAttempts?: number;
  googleSsoEnabled?: boolean;
  googleLinked?: boolean;
  mustChangePassword?: boolean;
  hasLocalPassword?: boolean;
  emailAliases?: UserEmailAliasRow[];
}

interface GoogleAccessRequestRow {
  id: string;
  email: string;
  googleSub?: string | null;
  fullName: string | null;
  status: string;
  attemptCount: number;
  lastAttemptAt: string | number;
  reviewedByUserId?: string | null;
  reviewedAt?: string | number | null;
  createdAt?: string | number;
}

interface BulkAllowlistSkippedItem {
  email: string;
  reason: string;
}

interface BulkAllowlistResult {
  enabledCount: number;
  createdCount: number;
  alreadyEnabledCount: number;
  skipped: Array<string | BulkAllowlistSkippedItem> | number;
}

interface TempPasswordModalState {
  email: string;
  fullName?: string;
  temporaryPassword: string;
  source: 'invite' | 'reset';
}

interface SubOption {
  id: string;
  legalName: string;
}

interface WarehouseRefreshResult {
  ok: boolean;
  runId: string;
  rowsWritten: number;
  tables: Record<string, number>;
  finishedAt: string;
}

const STATUS_BADGES: Record<string, string> = {
  active: 'bg-[#DCFCE7] text-[#166534]',
  locked: 'bg-[#FEE2E2] text-[#991B1B]',
  disabled: 'bg-[#F4F4F1] text-[#5F5F5A]',
};

const REQUEST_STATUS_BADGES: Record<string, string> = {
  pending: 'bg-[#FEF3C7] text-[#92400E]',
  approved: 'bg-[#DCFCE7] text-[#166534]',
  dismissed: 'bg-[#F4F4F1] text-[#5F5F5A]',
  rejected: 'bg-[#F4F4F1] text-[#5F5F5A]',
};

function parseBulkEmails(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of raw.split(/[\s,;]+/)) {
    const normalized = token.trim().toLowerCase();
    if (!normalized) continue;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function formatTimestamp(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return 'Never';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

export default function AdminPage() {
  const { role, subCompanyId, authMode } = useRole();
  const isAdmin = canAccess(role, 'users:manage') && canAccess(role, 'settings:manage');

  const [settings, setSettings] = useState<SystemSettingsConfig | null>(null);
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [googleRequests, setGoogleRequests] = useState<GoogleAccessRequestRow[]>([]);
  const [subs, setSubs] = useState<SubOption[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditRow[]>([]);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Warehouse refresh
  const [refreshingWarehouse, setRefreshingWarehouse] = useState(false);

  // Invite user form
  const [showInviteForm, setShowInviteForm] = useState(false);
  const [inviteFullName, setInviteFullName] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<UserRole>('estimator_approver');
  const [invitePassword, setInvitePassword] = useState('');
  const [inviteGoogleSsoEnabled, setInviteGoogleSsoEnabled] = useState(false);
  const [inviteSubCompanyId, setInviteSubCompanyId] = useState('');
  const [inviteApprovalLimitDollars, setInviteApprovalLimitDollars] = useState('');
  const [invitingUser, setInvitingUser] = useState(false);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  // Google access requests queue
  const [showAllGoogleRequests, setShowAllGoogleRequests] = useState(false);
  const [requestRoleDrafts, setRequestRoleDrafts] = useState<Record<string, UserRole>>({});
  const [requestSubDrafts, setRequestSubDrafts] = useState<Record<string, string>>({});
  const [busyRequestId, setBusyRequestId] = useState<string | null>(null);

  // Bulk Google allowlist
  const [allowlistEmailsInput, setAllowlistEmailsInput] = useState('');
  const [allowlistDefaultRole, setAllowlistDefaultRole] = useState<UserRole>('project_manager');
  const [allowlistSubCompanyId, setAllowlistSubCompanyId] = useState('');
  const [allowlistCreateMissing, setAllowlistCreateMissing] = useState(false);
  const [savingAllowlist, setSavingAllowlist] = useState(false);
  const [allowlistResult, setAllowlistResult] = useState<BulkAllowlistResult | null>(null);

  // Password reset confirmation & one-time temporary password modal
  const [confirmResetUser, setConfirmResetUser] = useState<AdminUserRow | null>(null);
  const [resettingPassword, setResettingPassword] = useState(false);
  const [tempPasswordModal, setTempPasswordModal] = useState<TempPasswordModalState | null>(null);
  const [copiedTempPassword, setCopiedTempPassword] = useState(false);

  // Per-user login email alias editor
  const [aliasEditUserId, setAliasEditUserId] = useState<string | null>(null);
  const [aliasDraftEmail, setAliasDraftEmail] = useState('');
  const [savingAlias, setSavingAlias] = useState(false);

  // Editable settings form
  const [editingSettings, setEditingSettings] = useState(false);
  const [draftSettings, setDraftSettings] = useState<SystemSettingsConfig | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);

  const pendingGoogleRequests = googleRequests.filter((r) => r.status === 'pending');

  usePageContext({
    section: 'Admin Console',
    entityType: 'system_settings',
    entityLabel: isAdmin
      ? `${users.length} Users · ${pendingGoogleRequests.length} Google Requests · ${auditLogs.length} Audit Events`
      : 'Admin Restricted',
    summary: {
      userCount: users.length,
      pendingGoogleRequestCount: pendingGoogleRequests.length,
      auditCount: auditLogs.length,
    },
  });

  const loadAll = useCallback(async () => {
    if (!isAdmin) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const [settingsRes, usersRes, auditRes, subsRes, requestsRes] = await Promise.all([
        apiFetch<{ settings: SystemSettingsConfig }>('/api/admin/settings', { role, subCompanyId }),
        apiFetch<{ users: AdminUserRow[] }>('/api/admin/users', { role, subCompanyId }),
        apiFetch<{ auditLogs: AuditRow[] }>('/api/admin/audit-logs', { role, subCompanyId }),
        apiFetch<{ subcontractors: SubOption[] }>('/api/subcontractors', { role, subCompanyId }).catch(
          () => ({ subcontractors: [] })
        ),
        apiFetch<{ requests: GoogleAccessRequestRow[] }>('/api/admin/google-access-requests', {
          role,
          subCompanyId,
        }).catch(() => ({ requests: [] })),
      ]);
      setSettings(settingsRes.settings);
      setDraftSettings(settingsRes.settings);
      setUsers(usersRes.users);
      setAuditLogs(auditRes.auditLogs);
      setSubs(subsRes.subcontractors);
      setGoogleRequests(requestsRes.requests ?? []);
    } catch (err: unknown) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load admin console data.');
    } finally {
      setLoading(false);
    }
  }, [isAdmin, role, subCompanyId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!confirmResetUser && !tempPasswordModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (confirmResetUser && !resettingPassword) {
        setConfirmResetUser(null);
      } else if (tempPasswordModal) {
        setTempPasswordModal(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmResetUser, resettingPassword, tempPasswordModal]);

  const handleRefreshWarehouse = async () => {
    setRefreshingWarehouse(true);
    setNotice(null);
    try {
      const res = await apiFetch<WarehouseRefreshResult>('/api/admin/warehouse/refresh', {
        method: 'POST',
        role,
        subCompanyId,
      });
      setNotice({
        type: 'ok',
        text: `Warehouse refreshed (${res.rowsWritten} rows written across 6 tables · Run ${res.runId}).`,
      });
      await loadAll();
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Warehouse refresh failed.',
      });
    } finally {
      setRefreshingWarehouse(false);
    }
  };

  const handleInviteUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setInvitingUser(true);
    setNotice(null);
    try {
      const payload: Record<string, unknown> = {
        fullName: inviteFullName.trim(),
        email: inviteEmail.trim().toLowerCase(),
        role: inviteRole,
        googleSsoEnabled: inviteGoogleSsoEnabled,
      };
      if (invitePassword.trim()) payload.password = invitePassword.trim();
      if (inviteRole === 'subcontractor' && inviteSubCompanyId) {
        payload.subCompanyId = inviteSubCompanyId;
      }
      if (
        (inviteRole === 'admin' || inviteRole === 'estimator_approver') &&
        inviteApprovalLimitDollars.trim() !== ''
      ) {
        const limitVal = Number(inviteApprovalLimitDollars);
        if (Number.isFinite(limitVal) && limitVal >= 0) {
          payload.approvalLimitCents = Math.round(limitVal * 100);
        }
      }

      const res = await apiFetch<{ user: AdminUserRow; temporaryPassword?: string }>(
        '/api/admin/users',
        {
          method: 'POST',
          role,
          subCompanyId,
          body: JSON.stringify(payload),
        }
      );

      if (res.temporaryPassword) {
        setCopiedTempPassword(false);
        setTempPasswordModal({
          email: res.user.email,
          fullName: res.user.fullName,
          temporaryPassword: res.temporaryPassword,
          source: 'invite',
        });
      }

      setNotice({
        type: 'ok',
        text: res.temporaryPassword
          ? `Invited ${res.user.email}. Copy the one-time temporary password from the modal.`
          : inviteGoogleSsoEnabled && !invitePassword.trim()
            ? `Created Google-only account for ${res.user.email} (${ROLE_LABELS[res.user.role] ?? res.user.role}).`
            : `Created user ${res.user.email} (${ROLE_LABELS[res.user.role] ?? res.user.role}).`,
      });
      setInviteFullName('');
      setInviteEmail('');
      setInvitePassword('');
      setInviteGoogleSsoEnabled(false);
      setInviteSubCompanyId('');
      setInviteApprovalLimitDollars('');
      setShowInviteForm(false);
      await loadAll();
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to invite user.',
      });
    } finally {
      setInvitingUser(false);
    }
  };

  const handleConfirmResetPassword = async () => {
    if (!confirmResetUser) return;
    setResettingPassword(true);
    setNotice(null);
    try {
      const res = await apiFetch<{
        userId: string;
        temporaryPassword: string;
        mustChangePassword: boolean;
      }>(`/api/admin/users/${confirmResetUser.id}/reset-password`, {
        method: 'POST',
        role,
        subCompanyId,
      });

      const target = confirmResetUser;
      setConfirmResetUser(null);
      setCopiedTempPassword(false);
      setTempPasswordModal({
        email: target.email,
        fullName: target.fullName,
        temporaryPassword: res.temporaryPassword,
        source: 'reset',
      });
      setNotice({
        type: 'ok',
        text: `Generated one-time temporary password for ${target.email}. Active sessions were revoked.`,
      });
      await loadAll();
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to reset user password.',
      });
      setConfirmResetUser(null);
    } finally {
      setResettingPassword(false);
    }
  };

  const handleCopyTempPassword = async () => {
    if (!tempPasswordModal) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(tempPasswordModal.temporaryPassword);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = tempPasswordModal.temporaryPassword;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setCopiedTempPassword(true);
      window.setTimeout(() => setCopiedTempPassword(false), 2500);
    } catch {
      setNotice({
        type: 'err',
        text: 'Could not copy automatically. Please select and copy the temporary password manually.',
      });
    }
  };

  const handleBulkAllowlistSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const emails = parseBulkEmails(allowlistEmailsInput);
    if (emails.length === 0) {
      setNotice({
        type: 'err',
        text: 'Paste one or more comma-separated or line-by-line email addresses first.',
      });
      return;
    }
    if (allowlistCreateMissing && allowlistDefaultRole === 'subcontractor' && !allowlistSubCompanyId) {
      setNotice({
        type: 'err',
        text: 'Select a subcontractor company when creating missing Subcontractor Portal accounts.',
      });
      return;
    }

    setSavingAllowlist(true);
    setNotice(null);
    try {
      const payload: Record<string, unknown> = {
        emails,
        defaultRole: allowlistDefaultRole,
        createMissing: allowlistCreateMissing,
      };
      if (allowlistDefaultRole === 'subcontractor' && allowlistSubCompanyId) {
        payload.subCompanyId = allowlistSubCompanyId;
      }

      const res = await apiFetch<BulkAllowlistResult>('/api/admin/users/google-allowlist', {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify(payload),
      });

      setAllowlistResult(res);
      setAllowlistEmailsInput('');
      setNotice({
        type: 'ok',
        text: `Google allowlist updated: ${res.enabledCount} enabled, ${res.createdCount} created, ${res.alreadyEnabledCount} already enabled.`,
      });
      await loadAll();
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to update Google allowlist.',
      });
    } finally {
      setSavingAllowlist(false);
    }
  };

  const handleApproveGoogleRequest = async (
    req: GoogleAccessRequestRow,
    existingUserMatch?: AdminUserRow
  ) => {
    const draftRole = requestRoleDrafts[req.id];
    const selectedRole = draftRole ?? existingUserMatch?.role ?? 'project_manager';
    const selectedSubId = requestSubDrafts[req.id] ?? '';
    if (!existingUserMatch && selectedRole === 'subcontractor' && !selectedSubId) {
      setNotice({
        type: 'err',
        text: `Select a subcontractor company before approving ${req.email} as Subcontractor Portal.`,
      });
      return;
    }
    if (
      existingUserMatch &&
      draftRole === 'subcontractor' &&
      !selectedSubId &&
      !existingUserMatch.subCompanyId
    ) {
      setNotice({
        type: 'err',
        text: `Select a subcontractor company before approving ${req.email} as Subcontractor Portal.`,
      });
      return;
    }

    setBusyRequestId(req.id);
    setNotice(null);
    try {
      const payload: Record<string, unknown> = {};
      if (!existingUserMatch || draftRole) {
        payload.role = selectedRole;
        if (selectedRole === 'subcontractor' && selectedSubId) {
          payload.subCompanyId = selectedSubId;
        }
      }
      await apiFetch(`/api/admin/google-access-requests/${req.id}/approve`, {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify(payload),
      });
      setNotice({
        type: 'ok',
        text: existingUserMatch
          ? `Approved Google Sign-In for ${existingUserMatch.fullName} (${ROLE_LABELS[selectedRole] ?? selectedRole}).`
          : `Approved Google Sign-In for ${req.email} (${ROLE_LABELS[selectedRole] ?? selectedRole}).`,
      });
      await loadAll();
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to approve Google sign-in request.',
      });
    } finally {
      setBusyRequestId(null);
    }
  };

  const handleDismissGoogleRequest = async (req: GoogleAccessRequestRow) => {
    setBusyRequestId(req.id);
    setNotice(null);
    try {
      await apiFetch(`/api/admin/google-access-requests/${req.id}/dismiss`, {
        method: 'POST',
        role,
        subCompanyId,
      });
      setNotice({
        type: 'ok',
        text: `Dismissed Google sign-in request from ${req.email}.`,
      });
      await loadAll();
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to dismiss Google sign-in request.',
      });
    } finally {
      setBusyRequestId(null);
    }
  };

  const handlePatchUser = async (
    userId: string,
    patch: Record<string, unknown>,
    successMsg: string
  ) => {
    setBusyUserId(userId);
    setNotice(null);
    try {
      await apiFetch(`/api/admin/users/${userId}`, {
        method: 'PATCH',
        role,
        subCompanyId,
        body: JSON.stringify(patch),
      });
      setNotice({ type: 'ok', text: successMsg });
      await loadAll();
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to update user.',
      });
    } finally {
      setBusyUserId(null);
    }
  };

  const handleAddAlias = async (u: AdminUserRow) => {
    const emailClean = aliasDraftEmail.trim().toLowerCase();
    if (!emailClean) return;
    setSavingAlias(true);
    setBusyUserId(u.id);
    setNotice(null);
    try {
      await apiFetch<{ alias: UserEmailAliasRow }>(`/api/admin/users/${u.id}/aliases`, {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify({ email: emailClean }),
      });
      setAliasEditUserId(null);
      setAliasDraftEmail('');
      setNotice({
        type: 'ok',
        text: `Added login alias ${emailClean} for ${u.fullName}.`,
      });
      await loadAll();
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to add login alias.',
      });
    } finally {
      setSavingAlias(false);
      setBusyUserId(null);
    }
  };

  const handleRemoveAlias = async (u: AdminUserRow, alias: UserEmailAliasRow) => {
    setBusyUserId(u.id);
    setNotice(null);
    try {
      await apiFetch(`/api/admin/users/${u.id}/aliases/${alias.id}`, {
        method: 'DELETE',
        role,
        subCompanyId,
      });
      setNotice({
        type: 'ok',
        text: `Removed login alias ${alias.email} from ${u.fullName}.`,
      });
      await loadAll();
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to remove login alias.',
      });
    } finally {
      setBusyUserId(null);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draftSettings) return;
    setSavingSettings(true);
    setNotice(null);
    try {
      const res = await apiFetch<{ settings: SystemSettingsConfig }>('/api/admin/settings', {
        method: 'PATCH',
        role,
        subCompanyId,
        body: JSON.stringify({
          minPasswordLength: draftSettings.minPasswordLength,
          sessionTimeoutMinutes: draftSettings.sessionTimeoutMinutes,
          inactiveDisableDays: draftSettings.inactiveDisableDays,
          auditRetentionYears: draftSettings.auditRetentionYears,
          maxPlanUploadMb: draftSettings.maxPlanUploadMb,
          currentMasterAgreementVersion: draftSettings.currentMasterAgreementVersion,
          poNumberFormat: draftSettings.poNumberFormat,
          warehouseRefreshSchedule: draftSettings.warehouseRefreshSchedule,
          requireMasterAgreement: draftSettings.requireMasterAgreement,
          defaultGlMinLimitCents: draftSettings.defaultGlMinLimitCents,
          defaultAutoMinLimitCents: draftSettings.defaultAutoMinLimitCents,
        }),
      });
      setSettings(res.settings);
      setDraftSettings(res.settings);
      setEditingSettings(false);
      setNotice({ type: 'ok', text: 'Updated security & system settings.' });
      await loadAll();
    } catch (err: unknown) {
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to update settings.',
      });
    } finally {
      setSavingSettings(false);
    }
  };

  if (!isAdmin) {
    return (
      <div className="space-y-4 min-w-0">
        <div>
          <h1 className="text-xl sm:text-2xl font-display font-bold text-[#111111]">
            Admin Console, Security Settings &amp; Audit Log
          </h1>
        </div>
        <div className="bg-white border border-[#E3E3DE] rounded-lg p-6 text-xs space-y-1.5">
          <div className="font-display font-bold text-sm text-[#111111]">
            Administrator Access Required
          </div>
          <p className="text-[#5F5F5A]">
            {authMode === 'demo'
              ? 'User management, security settings, and the immutable audit log require the Admin role.'
              : 'User management, security defaults, warehouse controls, and the immutable audit log are restricted to Interstate Homes administrators.'}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5 min-w-0">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-display font-bold text-[#111111]">
            Admin Console, Security Settings &amp; Audit Log
          </h1>
          <p className="text-xs text-[#5F5F5A] mt-0.5">
            User provisioning, configurable security defaults, warehouse refresh, and immutable audit log.
          </p>
        </div>
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={refreshingWarehouse}
            onClick={() => void handleRefreshWarehouse()}
            className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-3.5 py-2 rounded-md border border-[#E3E3DE] bg-white hover:bg-[#F4F4F1] text-xs font-display font-semibold text-[#111111] disabled:opacity-50 cursor-pointer"
          >
            {refreshingWarehouse ? 'Refreshing Warehouse…' : 'Refresh Warehouse Now'}
          </button>
          <button
            type="button"
            onClick={() => setShowInviteForm((v) => !v)}
            className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-4 py-2 rounded-md bg-[#111111] text-white text-xs font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] transition-colors cursor-pointer"
          >
            {showInviteForm ? 'Close Invite Form' : '+ Invite User'}
          </button>
        </div>
      </div>

      {notice ? (
        <div
          role="alert"
          className={`px-4 py-3 rounded-md text-xs border flex items-start justify-between gap-2 break-words ${
            notice.type === 'ok'
              ? 'bg-[#DCFCE7] border-[#86EFAC] text-[#166534]'
              : 'bg-[#FEF2F2] border-[#FECACA] text-[#991B1B]'
          }`}
        >
          <span className="font-semibold">{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} className="underline shrink-0 cursor-pointer">
            Dismiss
          </button>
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
            onClick={() => void loadAll()}
            className="min-h-[44px] sm:min-h-[34px] px-3 py-1.5 rounded bg-[#991B1B] text-white font-semibold cursor-pointer shrink-0"
          >
            Retry
          </button>
        </div>
      ) : null}

      {/* Invite User Form */}
      {showInviteForm ? (
        <form
          onSubmit={handleInviteUser}
          className="bg-white border border-[#E3E3DE] rounded-lg p-4 space-y-4 text-xs"
        >
          <div className="font-display font-bold text-sm text-[#111111]">
            Invite / Provision User Account
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <label className="space-y-1 block">
              <span className="font-semibold text-[#3B3B38]">Full Name *</span>
              <input
                type="text"
                required
                minLength={2}
                placeholder="e.g. Morgan Taylor"
                value={inviteFullName}
                onChange={(e) => setInviteFullName(e.target.value)}
                className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2"
              />
            </label>
            <label className="space-y-1 block">
              <span className="font-semibold text-[#3B3B38]">Email *</span>
              <input
                type="email"
                required
                placeholder="name@interstatehomes.com"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2"
              />
            </label>
            <label className="space-y-1 block">
              <span className="font-semibold text-[#3B3B38]">Role *</span>
              <select
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as UserRole)}
                className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2"
              >
                <option value="admin">Admin</option>
                <option value="estimator_approver">Estimator / Approver</option>
                <option value="project_manager">Project Manager / Field</option>
                <option value="subcontractor">Subcontractor Portal</option>
              </select>
            </label>
            <label className="space-y-1 block">
              <span className="font-semibold text-[#3B3B38]">
                {inviteGoogleSsoEnabled
                  ? 'Initial Password (optional — blank for Google-only)'
                  : 'Initial Password (optional — auto-generated if blank)'}
              </span>
              <input
                type="password"
                autoComplete="new-password"
                minLength={settings?.minPasswordLength ?? 12}
                placeholder={
                  inviteGoogleSsoEnabled
                    ? 'Leave blank for Google-only account'
                    : `Min ${settings?.minPasswordLength ?? 12} chars`
                }
                value={invitePassword}
                onChange={(e) => setInvitePassword(e.target.value)}
                className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2"
              />
            </label>
            <div className="sm:col-span-2 lg:col-span-3 pt-1">
              <label className="min-h-[44px] sm:min-h-0 inline-flex items-start sm:items-center gap-2.5 text-xs text-[#111111] cursor-pointer">
                <input
                  type="checkbox"
                  checked={inviteGoogleSsoEnabled}
                  onChange={(e) => setInviteGoogleSsoEnabled(e.target.checked)}
                  className="w-4 h-4 mt-0.5 sm:mt-0 accent-[#111111]"
                />
                <span>
                  <span className="font-semibold">Allow Sign in with Google</span>{' '}
                  <span className="text-[#5F5F5A]">
                    — If Initial Password is left blank, creates a Google-only account without a local password.
                  </span>
                </span>
              </label>
            </div>
            {inviteRole === 'subcontractor' ? (
              <label className="space-y-1 block">
                <span className="font-semibold text-[#3B3B38]">Linked Subcontractor Company *</span>
                <select
                  required
                  value={inviteSubCompanyId}
                  onChange={(e) => setInviteSubCompanyId(e.target.value)}
                  className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2"
                >
                  <option value="">Select company…</option>
                  {subs.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.legalName}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {(inviteRole === 'admin' || inviteRole === 'estimator_approver') ? (
              <label className="space-y-1 block">
                <span className="font-semibold text-[#3B3B38]">PO Approval Limit (USD, optional)</span>
                <input
                  type="number"
                  min={0}
                  step="100"
                  placeholder="Blank = unlimited"
                  value={inviteApprovalLimitDollars}
                  onChange={(e) => setInviteApprovalLimitDollars(e.target.value)}
                  className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2 tabular-nums"
                />
              </label>
            ) : null}
          </div>
          <div className="flex flex-col sm:flex-row sm:justify-end gap-2 pt-2 border-t border-[#E3E3DE]">
            <button
              type="button"
              onClick={() => setShowInviteForm(false)}
              className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-4 py-2 rounded-md border border-[#E3E3DE] bg-white font-semibold text-[#3B3B38] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={invitingUser}
              className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-4 py-2 rounded-md bg-[#FCAE1A] text-[#111111] font-display font-bold hover:bg-[#E59C12] disabled:opacity-50 cursor-pointer"
            >
              {invitingUser ? 'Creating…' : 'Create User'}
            </button>
          </div>
        </form>
      ) : null}

      {/* Pending Google Sign-In Requests Queue (Option B1) */}
      <div className="bg-white border border-[#E3E3DE] rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-[#E3E3DE] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-[#92400E]" />
            <h2 className="text-sm font-display font-bold">Pending Google Sign-In Requests</h2>
            <span
              className={`text-[10px] font-semibold px-2 py-0.5 rounded-full tabular-nums ${
                pendingGoogleRequests.length > 0
                  ? 'bg-[#FEF3C7] text-[#92400E]'
                  : 'bg-[#F4F4F1] text-[#5F5F5A]'
              }`}
            >
              {pendingGoogleRequests.length} pending
            </span>
          </div>
          {googleRequests.length > pendingGoogleRequests.length ? (
            <button
              type="button"
              onClick={() => setShowAllGoogleRequests((prev) => !prev)}
              className="min-h-[36px] px-3 py-1 rounded-md border border-[#E3E3DE] bg-white hover:bg-[#F4F4F1] text-xs font-semibold text-[#111111] cursor-pointer"
            >
              {showAllGoogleRequests
                ? 'Pending Only'
                : `Show All Recent (${googleRequests.length})`}
            </button>
          ) : null}
        </div>

        {(() => {
          const visibleRequests = showAllGoogleRequests ? googleRequests : pendingGoogleRequests;
          if (loading) {
            return (
              <div className="p-4 text-xs text-[#5F5F5A] text-center">
                Loading Google sign-in requests…
              </div>
            );
          }
          if (visibleRequests.length === 0) {
            return (
              <div className="p-4 text-xs text-[#5F5F5A]">
                {googleRequests.length > 0
                  ? 'No pending Google sign-in requests. Click "Show All Recent" to inspect reviewed attempts.'
                  : 'No unapproved Google sign-in attempts recorded.'}
              </div>
            );
          }
          return (
            <div className="divide-y divide-[#E3E3DE]">
              {visibleRequests.map((req) => {
                const isPending = req.status === 'pending';
                const isBusy = busyRequestId === req.id;
                const reqEmailLower = req.email.trim().toLowerCase();
                const existingMatch = users.find(
                  (u) =>
                    u.email.toLowerCase() === reqEmailLower ||
                    (u.emailAliases ?? []).some((a) => a.email.toLowerCase() === reqEmailLower)
                );
                const selectedRole =
                  requestRoleDrafts[req.id] ?? existingMatch?.role ?? 'project_manager';
                const selectedSubId = requestSubDrafts[req.id] ?? '';
                return (
                  <div
                    key={req.id}
                    className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 text-xs"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-display font-bold text-[#111111] break-all">
                          {req.email}
                        </span>
                        {existingMatch ? (
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[#DBEAFE] text-[#1E40AF]">
                            Matches {existingMatch.fullName} (
                            {ROLE_LABELS[existingMatch.role] ?? existingMatch.role})
                          </span>
                        ) : null}
                        <span
                          className={`text-[10px] font-semibold px-2 py-0.5 rounded-full capitalize ${
                            REQUEST_STATUS_BADGES[req.status] ?? 'bg-[#F4F4F1] text-[#5F5F5A]'
                          }`}
                        >
                          {req.status}
                        </span>
                        <span className="text-[11px] px-2 py-0.5 rounded bg-[#F4F4F1] text-[#3B3B38] tabular-nums">
                          {req.attemptCount} {req.attemptCount === 1 ? 'attempt' : 'attempts'}
                        </span>
                      </div>
                      <div className="text-[#5F5F5A] flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span>Name: {req.fullName || 'Not provided'}</span>
                        <span className="tabular-nums">
                          Last attempt: {formatTimestamp(req.lastAttemptAt)}
                        </span>
                      </div>
                    </div>

                    {isPending ? (
                      <div className="flex flex-col sm:flex-row sm:items-center gap-2 shrink-0">
                        <select
                          aria-label={`Role for ${req.email}`}
                          value={selectedRole}
                          disabled={isBusy}
                          onChange={(e) =>
                            setRequestRoleDrafts((prev) => ({
                              ...prev,
                              [req.id]: e.target.value as UserRole,
                            }))
                          }
                          className="min-h-[44px] sm:min-h-[36px] border border-[#E3E3DE] bg-white rounded-md px-2.5 py-1.5 text-xs"
                        >
                          <option value="admin">Admin</option>
                          <option value="estimator_approver">Estimator / Approver</option>
                          <option value="project_manager">Project Manager / Field</option>
                          <option value="subcontractor">Subcontractor Portal</option>
                        </select>

                        {selectedRole === 'subcontractor' ? (
                          <select
                            aria-label={`Subcontractor company for ${req.email}`}
                            value={selectedSubId}
                            disabled={isBusy}
                            onChange={(e) =>
                              setRequestSubDrafts((prev) => ({
                                ...prev,
                                [req.id]: e.target.value,
                              }))
                            }
                            className="min-h-[44px] sm:min-h-[36px] border border-[#E3E3DE] bg-white rounded-md px-2.5 py-1.5 text-xs"
                          >
                            <option value="">Select company…</option>
                            {subs.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.legalName}
                              </option>
                            ))}
                          </select>
                        ) : null}

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleApproveGoogleRequest(req, existingMatch)}
                            className="flex-1 sm:flex-none min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-md bg-[#111111] text-white font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] transition-colors disabled:opacity-50 cursor-pointer"
                          >
                            {isBusy ? 'Processing…' : 'Approve & Allow Google'}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleDismissGoogleRequest(req)}
                            className="min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-md border border-[#E3E3DE] bg-white hover:bg-[#F4F4F1] text-[#3B3B38] font-semibold disabled:opacity-50 cursor-pointer"
                          >
                            Dismiss
                          </button>
                        </div>
                      </div>
                    ) : req.reviewedAt ? (
                      <div className="text-[11px] text-[#5F5F5A] tabular-nums shrink-0">
                        Reviewed {formatTimestamp(req.reviewedAt)}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          );
        })()}
      </div>

      {/* Users Management */}
      <div className="bg-white border border-[#E3E3DE] rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-[#E3E3DE] flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-display font-bold">Users &amp; Access Control</h2>
          <span className="text-xs text-[#5F5F5A] tabular-nums">{users.length} users</span>
        </div>

        {/* Mobile Users List */}
        <div className="md:hidden divide-y divide-[#E3E3DE]">
          {loading ? (
            <div className="p-4 text-xs text-[#5F5F5A] text-center">Loading users…</div>
          ) : users.length === 0 ? (
            <div className="p-4 text-xs text-[#5F5F5A] text-center">No users found.</div>
          ) : (
            users.map((u) => {
              const isBusy = busyUserId === u.id;
              const needsUnlock = u.status === 'locked' || (u.failedLoginAttempts ?? 0) > 0;
              const googleEnabled = Boolean(u.googleSsoEnabled);
              return (
                <div key={u.id} className="p-4 space-y-2.5 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-display font-bold text-sm text-[#111111] break-words">
                        {u.fullName}
                      </div>
                      <div className="text-[#5F5F5A] break-all">{u.email}</div>
                      {(u.emailAliases?.length ?? 0) > 0 || aliasEditUserId === u.id ? (
                        <div className="mt-1.5 flex flex-wrap items-center gap-1">
                          {(u.emailAliases ?? []).map((alias) => (
                            <span
                              key={alias.id}
                              className="inline-flex items-center gap-1 rounded bg-[#F4F4F1] border border-[#E3E3DE] px-1.5 py-0.5 text-[10px] text-[#3B3B38]"
                            >
                              <span className="break-all">{alias.email}</span>
                              <button
                                type="button"
                                disabled={isBusy}
                                aria-label={`Remove alias ${alias.email}`}
                                onClick={() => void handleRemoveAlias(u, alias)}
                                className="text-[#5F5F5A] hover:text-[#991B1B] cursor-pointer disabled:opacity-50"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            </span>
                          ))}
                        </div>
                      ) : null}
                      {aliasEditUserId === u.id ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleAddAlias(u);
                          }}
                          className="mt-2 flex items-center gap-1.5"
                        >
                          <input
                            type="email"
                            required
                            value={aliasDraftEmail}
                            onChange={(e) => setAliasDraftEmail(e.target.value)}
                            placeholder="alias@domain.com"
                            className="flex-1 min-w-0 px-2 py-1 text-xs rounded border border-[#E3E3DE] bg-white"
                          />
                          <button
                            type="submit"
                            disabled={savingAlias}
                            className="px-2.5 py-1 text-xs rounded bg-[#111111] text-white font-semibold disabled:opacity-50"
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            disabled={savingAlias}
                            onClick={() => {
                              setAliasEditUserId(null);
                              setAliasDraftEmail('');
                            }}
                            className="px-2 py-1 text-xs rounded border border-[#E3E3DE] text-[#5F5F5A] disabled:opacity-50"
                          >
                            Cancel
                          </button>
                        </form>
                      ) : (
                        <button
                          type="button"
                          disabled={savingAlias || isBusy}
                          onClick={() => {
                            setAliasEditUserId(u.id);
                            setAliasDraftEmail('');
                          }}
                          className="mt-1 text-[11px] font-semibold text-[#8A5A00] hover:underline cursor-pointer disabled:opacity-50"
                        >
                          + Add Login Alias
                        </button>
                      )}
                    </div>
                    <span
                      className={`shrink-0 text-[10px] font-semibold px-2 py-0.5 rounded-full capitalize ${
                        STATUS_BADGES[u.status] ?? STATUS_BADGES.active
                      }`}
                    >
                      {u.status}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#5F5F5A]">
                    <span className="px-2 py-0.5 rounded bg-[#F4F4F1] text-[#111111] font-semibold">
                      {ROLE_LABELS[u.role] ?? u.role}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full font-semibold ${
                        googleEnabled
                          ? u.googleLinked
                            ? 'bg-[#DCFCE7] text-[#166534]'
                            : 'bg-[#DBEAFE] text-[#1E40AF]'
                          : 'bg-[#F4F4F1] text-[#5F5F5A]'
                      }`}
                    >
                      Google: {googleEnabled ? (u.googleLinked ? 'Linked' : 'Allowed') : 'Disabled'}
                    </span>
                    {u.mustChangePassword ? (
                      <span className="px-2 py-0.5 rounded-full bg-[#FEF3C7] text-[#92400E] font-semibold">
                        Temp Password Pending
                      </span>
                    ) : null}
                    {u.hasLocalPassword === false ? (
                      <span className="px-2 py-0.5 rounded-full bg-[#F4F4F1] text-[#3B3B38] font-semibold">
                        Google-only
                      </span>
                    ) : null}
                    <span>MFA: {u.mfaEnabled ? 'Enabled' : 'Not set'}</span>
                    {u.approvalLimitCents !== null ? (
                      <span className="tabular-nums">Limit: {formatCurrency(u.approvalLimitCents)}</span>
                    ) : null}
                    {(u.failedLoginAttempts ?? 0) > 0 ? (
                      <span className="text-[#991B1B] font-semibold">
                        Failed logins: {u.failedLoginAttempts}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-2 pt-1">
                    {needsUnlock ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          void handlePatchUser(
                            u.id,
                            { unlock: true, status: 'active' },
                            `Unlocked ${u.email}.`
                          )
                        }
                        className="flex-1 min-h-[44px] px-3 py-2 rounded-md bg-[#FCAE1A] text-[#111111] font-display font-bold disabled:opacity-50 cursor-pointer"
                      >
                        Unlock
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={isBusy}
                      aria-pressed={googleEnabled}
                      onClick={() =>
                        void handlePatchUser(
                          u.id,
                          { googleSsoEnabled: !googleEnabled },
                          `${googleEnabled ? 'Disabled' : 'Allowed'} Google Sign-In for ${u.email}.`
                        )
                      }
                      className="flex-1 min-h-[44px] px-3 py-2 rounded-md border border-[#E3E3DE] bg-white text-[#111111] font-semibold disabled:opacity-50 cursor-pointer"
                    >
                      {googleEnabled ? 'Disable Google' : 'Allow Google'}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setConfirmResetUser(u)}
                      className="flex-1 min-h-[44px] px-3 py-2 rounded-md border border-[#E3E3DE] bg-white text-[#111111] font-semibold disabled:opacity-50 cursor-pointer"
                    >
                      Reset Password
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() =>
                        void handlePatchUser(
                          u.id,
                          { status: u.status === 'active' ? 'disabled' : 'active' },
                          `${u.status === 'active' ? 'Disabled' : 'Activated'} ${u.email}.`
                        )
                      }
                      className="flex-1 min-h-[44px] px-3 py-2 rounded-md border border-[#E3E3DE] bg-white text-[#111111] font-semibold disabled:opacity-50 cursor-pointer"
                    >
                      {u.status === 'active' ? 'Disable' : 'Activate'}
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Desktop Users Table */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#E3E3DE] bg-[#F4F4F1] text-[10px] font-display uppercase text-[#5F5F5A]">
                <th className="py-2.5 px-2.5">User</th>
                <th className="py-2.5 px-2">Role</th>
                <th className="py-2.5 px-2">Status</th>
                <th className="py-2.5 px-2 whitespace-nowrap">Google SSO</th>
                <th className="py-2.5 px-2">MFA</th>
                <th className="py-2.5 px-2 whitespace-nowrap">Last Login</th>
                <th className="py-2.5 px-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E3E3DE]">
              {loading ? (
                <tr>
                  <td colSpan={7} className="py-6 px-4 text-center text-[#5F5F5A]">
                    Loading users…
                  </td>
                </tr>
              ) : users.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-6 px-4 text-center text-[#5F5F5A]">
                    No users found.
                  </td>
                </tr>
              ) : (
                users.map((u) => {
                  const isBusy = busyUserId === u.id;
                  const needsUnlock = u.status === 'locked' || (u.failedLoginAttempts ?? 0) > 0;
                  const googleEnabled = Boolean(u.googleSsoEnabled);
                  return (
                    <tr key={u.id} className="hover:bg-[#F4F4F1]/40">
                      <td className="py-2.5 px-2.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-[#111111]">{u.fullName}</span>
                          {u.mustChangePassword ? (
                            <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-[#FEF3C7] text-[#92400E] whitespace-nowrap">
                              Temp Password
                            </span>
                          ) : null}
                          {u.hasLocalPassword === false ? (
                            <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-[#F4F4F1] text-[#3B3B38] whitespace-nowrap">
                              Google-only
                            </span>
                          ) : null}
                        </div>
                        <div className="text-[11px] text-[#5F5F5A] break-all">{u.email}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          {(u.emailAliases ?? []).map((alias) => (
                            <span
                              key={alias.id}
                              title="Login alias"
                              className="inline-flex items-center gap-1 rounded bg-[#F4F4F1] border border-[#E3E3DE] px-1.5 py-0.5 text-[10px] text-[#3B3B38]"
                            >
                              <span className="break-all">{alias.email}</span>
                              <button
                                type="button"
                                disabled={isBusy}
                                aria-label={`Remove alias ${alias.email}`}
                                onClick={() => void handleRemoveAlias(u, alias)}
                                className="text-[#5F5F5A] hover:text-[#991B1B] cursor-pointer disabled:opacity-50"
                              >
                                <X className="w-2.5 h-2.5" />
                              </button>
                            </span>
                          ))}
                          {aliasEditUserId === u.id ? (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                void handleAddAlias(u);
                              }}
                              className="inline-flex items-center gap-1 mt-0.5"
                            >
                              <input
                                type="email"
                                required
                                value={aliasDraftEmail}
                                onChange={(e) => setAliasDraftEmail(e.target.value)}
                                placeholder="alias@domain.com"
                                className="w-40 px-1.5 py-0.5 text-[11px] rounded border border-[#E3E3DE] bg-white"
                              />
                              <button
                                type="submit"
                                disabled={savingAlias}
                                className="px-1.5 py-0.5 text-[10px] rounded bg-[#111111] text-white font-semibold cursor-pointer disabled:opacity-50"
                              >
                                Add
                              </button>
                              <button
                                type="button"
                                disabled={savingAlias}
                                onClick={() => {
                                  setAliasEditUserId(null);
                                  setAliasDraftEmail('');
                                }}
                                className="px-1.5 py-0.5 text-[10px] rounded border border-[#E3E3DE] text-[#5F5F5A] cursor-pointer disabled:opacity-50"
                              >
                                Cancel
                              </button>
                            </form>
                          ) : (
                            <button
                              type="button"
                              disabled={savingAlias || isBusy}
                              onClick={() => {
                                setAliasEditUserId(u.id);
                                setAliasDraftEmail('');
                              }}
                              className="text-[10px] font-semibold text-[#8A5A00] hover:underline cursor-pointer whitespace-nowrap disabled:opacity-50"
                            >
                              + Alias
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-2">
                        <div>{ROLE_LABELS[u.role] ?? u.role}</div>
                        {u.approvalLimitCents !== null ? (
                          <div className="text-[11px] text-[#5F5F5A] tabular-nums whitespace-nowrap">
                            Limit {formatCurrency(u.approvalLimitCents)}
                          </div>
                        ) : null}
                      </td>
                      <td className="py-2.5 px-2 whitespace-nowrap">
                        <span
                          className={`text-[10px] font-semibold px-2 py-0.5 rounded-full capitalize ${
                            STATUS_BADGES[u.status] ?? STATUS_BADGES.active
                          }`}
                        >
                          {u.status}
                        </span>
                        {(u.failedLoginAttempts ?? 0) > 0 ? (
                          <div className="text-[10px] text-[#991B1B] mt-0.5">
                            {u.failedLoginAttempts} failed
                          </div>
                        ) : null}
                      </td>
                      <td className="py-2.5 px-2 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${
                              googleEnabled
                                ? u.googleLinked
                                  ? 'bg-[#DCFCE7] text-[#166534]'
                                  : 'bg-[#DBEAFE] text-[#1E40AF]'
                                : 'bg-[#F4F4F1] text-[#5F5F5A]'
                            }`}
                          >
                            {googleEnabled ? (u.googleLinked ? 'Linked' : 'Allowed') : 'Disabled'}
                          </span>
                          <button
                            type="button"
                            disabled={isBusy}
                            aria-pressed={googleEnabled}
                            aria-label={`Toggle Google SSO for ${u.email}`}
                            onClick={() =>
                              void handlePatchUser(
                                u.id,
                                { googleSsoEnabled: !googleEnabled },
                                `${googleEnabled ? 'Disabled' : 'Allowed'} Google Sign-In for ${u.email}.`
                              )
                            }
                            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 ${
                              googleEnabled
                                ? 'bg-[#111111] border-[#111111]'
                                : 'bg-[#E3E3DE] border-[#D4D4CE]'
                            }`}
                            title={googleEnabled ? 'Click to disable Google SSO' : 'Click to allow Google SSO'}
                          >
                            <span
                              className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                                googleEnabled ? 'translate-x-4' : 'translate-x-0.5'
                              }`}
                            />
                          </button>
                        </div>
                      </td>
                      <td className="py-2.5 px-2 text-[#5F5F5A] whitespace-nowrap">
                        {u.mfaEnabled ? 'Enabled' : 'Not set'}
                      </td>
                      <td
                        className="py-2.5 px-2 text-[#5F5F5A] tabular-nums whitespace-nowrap"
                        title={u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : undefined}
                      >
                        {u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleDateString() : 'Never'}
                      </td>
                      <td className="py-2.5 px-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1">
                          {needsUnlock ? (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() =>
                                void handlePatchUser(
                                  u.id,
                                  { unlock: true, status: 'active' },
                                  `Unlocked ${u.email}.`
                                )
                              }
                              className="px-2 py-1 text-[11px] rounded bg-[#FCAE1A] text-[#111111] font-semibold disabled:opacity-50 cursor-pointer whitespace-nowrap"
                            >
                              Unlock
                            </button>
                          ) : null}
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmResetUser(u)}
                            className="px-2 py-1 text-[11px] rounded border border-[#E3E3DE] bg-white hover:bg-[#F4F4F1] text-[#111111] font-semibold disabled:opacity-50 cursor-pointer whitespace-nowrap"
                          >
                            Reset Password
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void handlePatchUser(
                                u.id,
                                { status: u.status === 'active' ? 'disabled' : 'active' },
                                `${u.status === 'active' ? 'Disabled' : 'Activated'} ${u.email}.`
                              )
                            }
                            className="px-2 py-1 text-[11px] rounded border border-[#E3E3DE] bg-white hover:bg-[#F4F4F1] text-[#111111] font-semibold disabled:opacity-50 cursor-pointer whitespace-nowrap"
                          >
                            {u.status === 'active' ? 'Disable' : 'Activate'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Approved Google Emails (Bulk Allowlist) Section (Option A1) */}
      <div className="bg-white border border-[#E3E3DE] rounded-lg p-4 sm:p-5 space-y-4 text-xs">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <MailPlus className="w-4 h-4 text-[#111111]" />
              <h2 className="text-sm font-display font-bold text-[#111111]">
                Approved Google Emails (Bulk Allowlist)
              </h2>
            </div>
            <p className="text-xs text-[#5F5F5A] mt-0.5">
              Paste comma-separated or line-by-line email addresses to allow Sign in with Google for existing users or pre-provision Google-only accounts.
            </p>
          </div>
        </div>

        <form onSubmit={handleBulkAllowlistSubmit} className="space-y-3">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
            <label className="space-y-1 block lg:col-span-2">
              <span className="font-semibold text-[#3B3B38]">Email Addresses *</span>
              <textarea
                rows={3}
                placeholder={'estimating@interstatehomes.com\npm@interstatehomes.com, sub@redcliffsdrywall.com'}
                value={allowlistEmailsInput}
                onChange={(e) => setAllowlistEmailsInput(e.target.value)}
                className="w-full border border-[#E3E3DE] bg-white rounded-md px-3 py-2 font-mono text-xs"
              />
            </label>
            <div className="space-y-3">
              <label className="space-y-1 block">
                <span className="font-semibold text-[#3B3B38]">Default Role (for new accounts)</span>
                <select
                  value={allowlistDefaultRole}
                  onChange={(e) => setAllowlistDefaultRole(e.target.value as UserRole)}
                  className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2"
                >
                  <option value="admin">Admin</option>
                  <option value="estimator_approver">Estimator / Approver</option>
                  <option value="project_manager">Project Manager / Field</option>
                  <option value="subcontractor">Subcontractor Portal</option>
                </select>
              </label>
              {allowlistDefaultRole === 'subcontractor' ? (
                <label className="space-y-1 block">
                  <span className="font-semibold text-[#3B3B38]">Subcontractor Company</span>
                  <select
                    value={allowlistSubCompanyId}
                    onChange={(e) => setAllowlistSubCompanyId(e.target.value)}
                    className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] bg-white rounded-md px-3 py-2"
                  >
                    <option value="">Select company…</option>
                    {subs.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.legalName}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
            <label className="min-h-[44px] sm:min-h-0 inline-flex items-center gap-2 text-xs text-[#111111] cursor-pointer">
              <input
                type="checkbox"
                checked={allowlistCreateMissing}
                onChange={(e) => setAllowlistCreateMissing(e.target.checked)}
                className="w-4 h-4 accent-[#111111]"
              />
              <span>Create accounts for emails not yet in directory</span>
            </label>
            <button
              type="submit"
              disabled={savingAllowlist}
              className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-4 py-2 rounded-md bg-[#111111] text-white font-display font-semibold hover:bg-[#FCAE1A] hover:text-[#111111] transition-colors disabled:opacity-50 cursor-pointer"
            >
              {savingAllowlist ? 'Applying Allowlist…' : 'Approve Google Emails'}
            </button>
          </div>
        </form>

        {allowlistResult ? (
          <div className="border border-[#E3E3DE] bg-[#F4F4F1] rounded-md p-3 space-y-2">
            <div className="flex items-center gap-1.5 font-display font-bold text-[#111111]">
              <ShieldCheck className="w-4 h-4 text-[#166534]" />
              <span>Allowlist Update Summary</span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 tabular-nums">
              <div className="bg-white border border-[#E3E3DE] rounded px-3 py-2">
                <div className="text-[#5F5F5A]">Enabled Existing</div>
                <div className="font-display font-bold text-sm text-[#166534]">
                  {allowlistResult.enabledCount}
                </div>
              </div>
              <div className="bg-white border border-[#E3E3DE] rounded px-3 py-2">
                <div className="text-[#5F5F5A]">Created Accounts</div>
                <div className="font-display font-bold text-sm text-[#1E40AF]">
                  {allowlistResult.createdCount}
                </div>
              </div>
              <div className="bg-white border border-[#E3E3DE] rounded px-3 py-2">
                <div className="text-[#5F5F5A]">Already Enabled</div>
                <div className="font-display font-bold text-sm text-[#111111]">
                  {allowlistResult.alreadyEnabledCount}
                </div>
              </div>
              <div className="bg-white border border-[#E3E3DE] rounded px-3 py-2">
                <div className="text-[#5F5F5A]">Skipped</div>
                <div className="font-display font-bold text-sm text-[#92400E]">
                  {Array.isArray(allowlistResult.skipped)
                    ? allowlistResult.skipped.length
                    : allowlistResult.skipped}
                </div>
              </div>
            </div>
            {Array.isArray(allowlistResult.skipped) && allowlistResult.skipped.length > 0 ? (
              <div className="text-[11px] text-[#5F5F5A]">
                Skipped:{' '}
                {allowlistResult.skipped
                  .map((item) =>
                    typeof item === 'string' ? item : `${item.email} (${item.reason})`
                  )
                  .join(', ')}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Security & System Settings */}
      {settings ? (
        <div className="bg-white border border-[#E3E3DE] rounded-lg p-4 sm:p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-display font-bold">
              Confirmed Security &amp; System Defaults
            </h2>
            <button
              type="button"
              onClick={() => {
                setDraftSettings(settings);
                setEditingSettings((v) => !v);
              }}
              className="min-h-[44px] sm:min-h-[34px] px-3 py-1.5 rounded-md border border-[#E3E3DE] bg-white hover:bg-[#F4F4F1] text-xs font-semibold text-[#111111] cursor-pointer"
            >
              {editingSettings ? 'Cancel Edit' : 'Edit Settings'}
            </button>
          </div>

          {editingSettings && draftSettings ? (
            <form onSubmit={handleSaveSettings} className="space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
                <label className="space-y-1 block">
                  <span className="font-semibold text-[#3B3B38]">Min Password Length</span>
                  <input
                    type="number"
                    min={8}
                    max={64}
                    required
                    value={draftSettings.minPasswordLength}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        minPasswordLength: Number(e.target.value),
                      })
                    }
                    className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] rounded-md px-3 py-2 tabular-nums"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="font-semibold text-[#3B3B38]">Session Timeout (min)</span>
                  <input
                    type="number"
                    min={5}
                    max={480}
                    required
                    value={draftSettings.sessionTimeoutMinutes}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        sessionTimeoutMinutes: Number(e.target.value),
                      })
                    }
                    className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] rounded-md px-3 py-2 tabular-nums"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="font-semibold text-[#3B3B38]">Inactive Disable (days)</span>
                  <input
                    type="number"
                    min={7}
                    max={365}
                    required
                    value={draftSettings.inactiveDisableDays}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        inactiveDisableDays: Number(e.target.value),
                      })
                    }
                    className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] rounded-md px-3 py-2 tabular-nums"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="font-semibold text-[#3B3B38]">Audit Retention (years)</span>
                  <input
                    type="number"
                    min={1}
                    max={25}
                    required
                    value={draftSettings.auditRetentionYears}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        auditRetentionYears: Number(e.target.value),
                      })
                    }
                    className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] rounded-md px-3 py-2 tabular-nums"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="font-semibold text-[#3B3B38]">Max Plan Upload (MB)</span>
                  <input
                    type="number"
                    min={10}
                    max={2048}
                    required
                    value={draftSettings.maxPlanUploadMb}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        maxPlanUploadMb: Number(e.target.value),
                      })
                    }
                    className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] rounded-md px-3 py-2 tabular-nums"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="font-semibold text-[#3B3B38]">Master Agreement Ver</span>
                  <input
                    type="text"
                    required
                    value={draftSettings.currentMasterAgreementVersion}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        currentMasterAgreementVersion: e.target.value,
                      })
                    }
                    className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] rounded-md px-3 py-2 font-mono"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="font-semibold text-[#3B3B38]">PO Number Format</span>
                  <input
                    type="text"
                    required
                    value={draftSettings.poNumberFormat}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        poNumberFormat: e.target.value,
                      })
                    }
                    className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] rounded-md px-3 py-2 font-mono"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="font-semibold text-[#3B3B38]">Warehouse Schedule (Cron)</span>
                  <input
                    type="text"
                    required
                    value={draftSettings.warehouseRefreshSchedule}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        warehouseRefreshSchedule: e.target.value,
                      })
                    }
                    className="w-full min-h-[44px] sm:min-h-[38px] border border-[#E3E3DE] rounded-md px-3 py-2 font-mono"
                  />
                </label>
              </div>
              <label className="min-h-[44px] sm:min-h-0 inline-flex items-center gap-2 text-xs text-[#3B3B38] cursor-pointer">
                <input
                  type="checkbox"
                  checked={draftSettings.requireMasterAgreement}
                  onChange={(e) =>
                    setDraftSettings({
                      ...draftSettings,
                      requireMasterAgreement: e.target.checked,
                    })
                  }
                  className="w-4 h-4"
                />
                <span>Require signed Master Subcontract Agreement before issuing POs</span>
              </label>
              <div className="flex flex-col sm:flex-row sm:justify-end gap-2 pt-2 border-t border-[#E3E3DE]">
                <button
                  type="button"
                  onClick={() => setEditingSettings(false)}
                  className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-4 py-2 rounded-md border border-[#E3E3DE] bg-white font-semibold text-[#3B3B38] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingSettings}
                  className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-4 py-2 rounded-md bg-[#FCAE1A] text-[#111111] font-display font-bold hover:bg-[#E59C12] disabled:opacity-50 cursor-pointer"
                >
                  {savingSettings ? 'Saving…' : 'Save Settings'}
                </button>
              </div>
            </form>
          ) : (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
              <div className="border border-[#E3E3DE] rounded p-3 min-w-0">
                <div className="text-[#5F5F5A]">Min Password Length</div>
                <div className="font-display font-bold text-base mt-0.5 tabular-nums">
                  {settings.minPasswordLength} chars
                </div>
              </div>
              <div className="border border-[#E3E3DE] rounded p-3 min-w-0">
                <div className="text-[#5F5F5A]">Session Timeout</div>
                <div className="font-display font-bold text-base mt-0.5 tabular-nums">
                  {settings.sessionTimeoutMinutes} min
                </div>
              </div>
              <div className="border border-[#E3E3DE] rounded p-3 min-w-0">
                <div className="text-[#5F5F5A]">Inactive Auto-Disable</div>
                <div className="font-display font-bold text-base mt-0.5 tabular-nums">
                  {settings.inactiveDisableDays} days
                </div>
              </div>
              <div className="border border-[#E3E3DE] rounded p-3 min-w-0">
                <div className="text-[#5F5F5A]">Audit Retention</div>
                <div className="font-display font-bold text-base mt-0.5 tabular-nums">
                  {settings.auditRetentionYears} years
                </div>
              </div>
              <div className="border border-[#E3E3DE] rounded p-3 min-w-0">
                <div className="text-[#5F5F5A]">Max Plan Upload</div>
                <div className="font-display font-bold text-base mt-0.5 tabular-nums">
                  {settings.maxPlanUploadMb} MB
                </div>
              </div>
              <div className="border border-[#E3E3DE] rounded p-3 min-w-0">
                <div className="text-[#5F5F5A]">Master Subcontract Ver</div>
                <div className="font-display font-bold text-base mt-0.5 tabular-nums">
                  v{settings.currentMasterAgreementVersion}
                </div>
              </div>
              <div className="border border-[#E3E3DE] rounded p-3 min-w-0">
                <div className="text-[#5F5F5A]">PO Number Format</div>
                <div className="font-mono font-bold text-xs mt-1 break-words">
                  {settings.poNumberFormat}
                </div>
              </div>
              <div className="border border-[#E3E3DE] rounded p-3 min-w-0">
                <div className="text-[#5F5F5A]">Warehouse Refresh</div>
                <div className="font-mono font-bold text-xs mt-1 break-words">
                  {settings.warehouseRefreshSchedule}
                </div>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {/* Immutable Audit Log */}
      <div className="bg-white border border-[#E3E3DE] rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-[#E3E3DE] flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
          <h2 className="text-sm font-display font-bold">Immutable Audit Log (Read-Only)</h2>
          <span className="text-xs text-[#5F5F5A] tabular-nums">{auditLogs.length} events</span>
        </div>

        {/* Mobile Stacked Audit Log Cards */}
        <div className="md:hidden divide-y divide-[#E3E3DE]">
          {loading ? (
            <div className="p-4 text-xs text-[#5F5F5A] text-center">Loading audit log…</div>
          ) : auditLogs.length === 0 ? (
            <div className="p-4 text-xs text-[#5F5F5A] text-center">
              No audit events recorded yet.
            </div>
          ) : (
            auditLogs.map((row) => (
              <div key={row.id} className="p-4 space-y-1.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-mono font-semibold text-[11px] px-2 py-0.5 rounded bg-[#F4F4F1] text-[#111111] break-all">
                    {row.action}
                  </span>
                  <span className="text-[11px] tabular-nums text-[#5F5F5A]">
                    {new Date(row.createdAt).toLocaleString()}
                  </span>
                </div>
                <div className="font-medium text-[#111111] break-all">{row.actorEmail}</div>
                <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-[#5F5F5A]">
                  <span className="break-all">
                    {row.entityType}: {row.entityId}
                  </span>
                  <span className="font-mono shrink-0">{row.ipAddress}</span>
                </div>
              </div>
            ))
          )}
        </div>

        {/* Desktop Audit Log Table */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#E3E3DE] bg-[#F4F4F1] text-[10px] font-display uppercase text-[#5F5F5A]">
                <th className="py-2.5 px-4">Timestamp</th>
                <th className="py-2.5 px-3">Actor</th>
                <th className="py-2.5 px-3">Action</th>
                <th className="py-2.5 px-3">Entity</th>
                <th className="py-2.5 px-4">IP</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E3E3DE]">
              {loading ? (
                <tr>
                  <td colSpan={5} className="py-6 px-4 text-center text-[#5F5F5A]">
                    Loading audit log…
                  </td>
                </tr>
              ) : auditLogs.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-6 px-4 text-center text-[#5F5F5A]">
                    No audit events recorded yet.
                  </td>
                </tr>
              ) : (
                auditLogs.map((row) => (
                  <tr key={row.id}>
                    <td className="py-2.5 px-4 tabular-nums text-[#5F5F5A]">
                      {new Date(row.createdAt).toLocaleString()}
                    </td>
                    <td className="py-2.5 px-3 font-medium">{row.actorEmail}</td>
                    <td className="py-2.5 px-3 font-mono font-semibold">{row.action}</td>
                    <td className="py-2.5 px-3">
                      {row.entityType}: {row.entityId}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[#5F5F5A]">{row.ipAddress}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Confirm Password Reset Modal */}
      {confirmResetUser ? (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-black/60 backdrop-blur-[1px]"
          onClick={(e) => {
            if (e.target === e.currentTarget && !resettingPassword) {
              setConfirmResetUser(null);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="reset-password-confirm-title"
            className="w-full max-w-md bg-white border border-[#E3E3DE] rounded-xl shadow-2xl overflow-hidden"
          >
            <div className="bg-[#111111] text-white px-5 py-4 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="w-8 h-8 rounded-md bg-[#FCAE1A] text-[#111111] flex items-center justify-center shrink-0">
                  <KeyRound className="w-4 h-4" />
                </span>
                <h2
                  id="reset-password-confirm-title"
                  className="font-display text-sm font-bold text-white truncate"
                >
                  Reset User Password
                </h2>
              </div>
              <button
                type="button"
                disabled={resettingPassword}
                onClick={() => setConfirmResetUser(null)}
                aria-label="Close password reset confirmation"
                className="p-1.5 rounded text-[#C9CED8] hover:text-white hover:bg-[#262624] cursor-pointer disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs text-[#3B3B38]">
              <p className="leading-relaxed">
                Generate a one-time temporary password for{' '}
                <span className="font-semibold text-[#111111]">{confirmResetUser.fullName}</span> (
                <span className="font-mono text-[#111111]">{confirmResetUser.email}</span>)?
              </p>
              <div className="bg-[#F4F4F1] border border-[#E3E3DE] rounded-md p-3 space-y-1">
                <div>• Replaces the user&apos;s current password immediately</div>
                <div>• Revokes all active sessions for this user</div>
                <div>• Requires the user to set a new password on next sign-in</div>
              </div>
              <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={resettingPassword}
                  onClick={() => setConfirmResetUser(null)}
                  className="min-h-[44px] sm:min-h-[38px] px-4 py-2 rounded-md border border-[#E3E3DE] bg-white hover:bg-[#F4F4F1] font-semibold text-[#111111] cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={resettingPassword}
                  onClick={() => void handleConfirmResetPassword()}
                  className="min-h-[44px] sm:min-h-[38px] px-4 py-2 rounded-md bg-[#FCAE1A] hover:bg-[#E59C12] text-[#111111] font-display font-bold cursor-pointer disabled:opacity-50"
                >
                  {resettingPassword ? 'Resetting…' : 'Confirm Reset Password'}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* One-Time Temporary Password Modal */}
      {tempPasswordModal ? (
        <div className="fixed inset-0 z-[75] flex items-center justify-center p-4 bg-black/60 backdrop-blur-[1px]">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="temp-password-modal-title"
            className="w-full max-w-md bg-white border border-[#E3E3DE] rounded-xl shadow-2xl overflow-hidden"
          >
            <div className="bg-[#111111] text-white px-5 py-4 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="w-8 h-8 rounded-md bg-[#FCAE1A] text-[#111111] flex items-center justify-center shrink-0">
                  <KeyRound className="w-4 h-4" />
                </span>
                <h2
                  id="temp-password-modal-title"
                  className="font-display text-sm font-bold text-white truncate"
                >
                  {tempPasswordModal.source === 'invite'
                    ? 'User Invited: Temporary Password'
                    : 'One-Time Temporary Password'}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setTempPasswordModal(null)}
                aria-label="Close temporary password modal"
                className="p-1.5 rounded text-[#C9CED8] hover:text-white hover:bg-[#262624] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs text-[#3B3B38]">
              <div>
                Account:{' '}
                <span className="font-semibold text-[#111111]">
                  {tempPasswordModal.fullName ? `${tempPasswordModal.fullName} · ` : ''}
                  {tempPasswordModal.email}
                </span>
              </div>

              <div className="space-y-1.5">
                <div className="font-display font-semibold uppercase tracking-[0.06em] text-[10px] text-[#5F5F5A]">
                  Temporary Password (shown once)
                </div>
                <div className="flex items-center gap-2 bg-[#F4F4F1] border border-[#E3E3DE] rounded-md p-2.5">
                  <code className="flex-1 font-mono text-sm font-bold text-[#111111] select-all break-all">
                    {tempPasswordModal.temporaryPassword}
                  </code>
                  <button
                    type="button"
                    onClick={() => void handleCopyTempPassword()}
                    className="min-h-[38px] px-3 py-1.5 rounded-md bg-[#111111] hover:bg-[#262624] text-white font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
                  >
                    {copiedTempPassword ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-[#FCAE1A]" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              <div className="rounded-md border border-[#FCD34D] bg-[#FFFBEB] px-3 py-2.5 text-[#92400E] leading-relaxed">
                <strong>Important:</strong> Copy and share this temporary password securely now. It cannot be retrieved again, and the user will be required to change it on their next sign-in.
              </div>

              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  onClick={() => setTempPasswordModal(null)}
                  className="min-h-[44px] sm:min-h-[38px] px-4 py-2 rounded-md bg-[#111111] hover:bg-[#262624] text-white font-display font-semibold cursor-pointer"
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
