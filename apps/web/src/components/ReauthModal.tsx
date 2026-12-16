'use client';

import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Eye, EyeOff, Lock, X } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { useRole } from '@/lib/role-context';

export interface ReauthModalProps {
  open: boolean;
  onClose: () => void;
  onVerified: () => void | Promise<void>;
  title?: string;
  description?: string;
}

interface AuthProvidersState {
  googleEnabled: boolean;
  demoMode: boolean;
}

function resolveApiUrl(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  const apiPath =
    normalized.startsWith('/api/') || normalized === '/api' ? normalized : `/api${normalized}`;
  if (typeof window === 'undefined') {
    const origin = (
      process.env.API_INTERNAL_URL ||
      process.env.NEXT_PUBLIC_API_URL ||
      'http://localhost:4000'
    ).replace(/\/+$/, '');
    return `${origin}${apiPath}`;
  }
  return apiPath;
}

function GoogleMark() {
  return (
    <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
      />
    </svg>
  );
}

export function ReauthModal({
  open,
  onClose,
  onVerified,
  title = 'Confirm Your Identity',
  description = 'For security, re-verify your identity before signing a purchase order or approving a live job cost budget.',
}: ReauthModalProps) {
  const { role, subCompanyId, user, refreshSession } = useRole();
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [googleSubmitting, setGoogleSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<AuthProvidersState | null>(null);
  const [googleOkBanner, setGoogleOkBanner] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const handledGoogleOkRef = useRef(false);

  const hasLocalPassword = user?.hasLocalPassword !== false;
  const canUseGoogle = Boolean(providers?.googleEnabled && user?.googleSsoEnabled);
  const isBusy = submitting || googleSubmitting;

  // Handle safe return from live Google reauth (`?reauth=google_ok`) without breaking callers
  useEffect(() => {
    if (typeof window === 'undefined' || handledGoogleOkRef.current) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('reauth') !== 'google_ok') return;

    handledGoogleOkRef.current = true;
    params.delete('reauth');
    const nextSearch = params.toString();
    const cleanedUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
    window.history.replaceState({}, '', cleanedUrl);

    void refreshSession();
    if (open) {
      onClose();
      void onVerified();
      return;
    }

    setGoogleOkBanner(true);
    const timer = window.setTimeout(() => setGoogleOkBanner(false), 5000);
    return () => window.clearTimeout(timer);
  }, [open, onClose, onVerified, refreshSession]);

  useEffect(() => {
    if (!open || providers) return;
    let cancelled = false;
    fetch(resolveApiUrl('/api/auth/providers'), {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
    })
      .then(async (res) => (res.ok ? ((await res.json()) as AuthProvidersState) : null))
      .then((data) => {
        if (!cancelled && data) {
          setProviders({
            googleEnabled: Boolean(data.googleEnabled),
            demoMode: Boolean(data.demoMode),
          });
        }
      })
      .catch(() => {
        // Password verification remains available if providers endpoint is unreachable
      });
    return () => {
      cancelled = true;
    };
  }, [open, providers]);

  useEffect(() => {
    if (!open) {
      setPassword('');
      setShowPassword(false);
      setError(null);
      setGoogleSubmitting(false);
      return;
    }

    const timer = hasLocalPassword
      ? window.setTimeout(() => inputRef.current?.focus(), 30)
      : undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isBusy) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, isBusy, hasLocalPassword, onClose]);

  async function handlePasswordSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);

    if (!password) {
      setError('Enter your current password to continue.');
      return;
    }

    setSubmitting(true);
    try {
      await apiFetch<{ ok: boolean }>('/api/auth/reauth', {
        method: 'POST',
        role,
        subCompanyId,
        body: JSON.stringify({ password }),
      });

      setPassword('');
      onClose();
      await onVerified();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Password verification failed. Please check your password and try again.'
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleGoogleReauth() {
    if (!canUseGoogle || !user?.email) return;
    setError(null);

    if (!providers?.demoMode) {
      const url = new URL(window.location.href);
      url.searchParams.delete('reauth');
      const returnTo = `${url.pathname}${url.search}`;
      window.location.assign(
        resolveApiUrl(
          `/api/auth/google/start?mode=reauth&returnTo=${encodeURIComponent(returnTo)}`
        )
      );
      return;
    }

    setGoogleSubmitting(true);
    try {
      const res = await fetch(resolveApiUrl('/api/auth/google/demo-login'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: user.email, mode: 'reauth' }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        authorized?: boolean;
        message?: string;
        reason?: string;
      };

      if (!res.ok || data.authorized === false) {
        setError(
          data.message ??
            (data.reason
              ? `Google verification denied (${data.reason.replaceAll('_', ' ')}).`
              : 'Google re-authentication failed.')
        );
        return;
      }

      await refreshSession();
      setPassword('');
      onClose();
      await onVerified();
    } catch {
      setError('Unable to reach the Google re-authentication service. Please try again.');
    } finally {
      setGoogleSubmitting(false);
    }
  }

  if (!open) {
    if (!googleOkBanner) return null;
    return (
      <div
        data-print-hide="true"
        role="status"
        className="fixed bottom-4 right-4 z-[70] max-w-sm rounded-lg border border-[#86EFAC] bg-[#DCFCE7] px-4 py-3 text-xs text-[#166534] shadow-lg flex items-start gap-2.5"
      >
        <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
        <span className="flex-1 font-medium">
          Google re-authentication verified. You may now complete your approval or signature.
        </span>
        <button
          type="button"
          onClick={() => setGoogleOkBanner(false)}
          aria-label="Dismiss verification notice"
          className="text-[#166534] hover:text-[#111111] cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  return (
    <div
      data-print-hide="true"
      className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-black/60 backdrop-blur-[1px]"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isBusy) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="reauth-modal-title"
        className="w-full max-w-md bg-white border border-[#E3E3DE] rounded-xl shadow-2xl overflow-hidden"
      >
        <div className="bg-[#111111] text-white px-5 py-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-8 h-8 rounded-md bg-[#FCAE1A] text-[#111111] flex items-center justify-center shrink-0">
              <Lock className="w-4 h-4" />
            </span>
            <h2
              id="reauth-modal-title"
              className="font-display text-sm font-bold text-white leading-snug"
            >
              {title}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isBusy}
            aria-label="Close identity confirmation"
            className="min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 inline-flex items-center justify-center p-1.5 rounded text-[#C9CED8] hover:text-white hover:bg-[#262624] cursor-pointer disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <p className="text-xs text-[#3B3B38] leading-relaxed">{description}</p>

          {user?.email ? (
            <div className="text-xs bg-[#F4F4F1] border border-[#E3E3DE] rounded-md px-3 py-2 text-[#3B3B38]">
              Signed in as <span className="font-semibold text-[#111111]">{user.email}</span>
            </div>
          ) : null}

          {error ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-[#FCA5A5] bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#991B1B]"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          ) : null}

          {canUseGoogle ? (
            <button
              type="button"
              onClick={() => void handleGoogleReauth()}
              disabled={isBusy}
              className={`w-full min-h-[44px] px-4 py-2.5 rounded-lg font-display text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 flex items-center justify-center gap-2.5 ${
                hasLocalPassword
                  ? 'border border-[#D4D4CE] bg-white hover:bg-[#F4F4F1] text-[#111111]'
                  : 'bg-[#111111] hover:bg-[#262624] text-white'
              }`}
            >
              <GoogleMark />
              <span>{googleSubmitting ? 'Verifying with Google…' : 'Verify with Google'}</span>
            </button>
          ) : null}

          {canUseGoogle && hasLocalPassword ? (
            <div className="relative flex items-center justify-center">
              <div className="w-full border-t border-[#E3E3DE]" />
              <span className="px-3 bg-white text-[10px] font-display font-semibold uppercase tracking-[0.1em] text-[#5F5F5A] shrink-0">
                Or verify with password
              </span>
              <div className="w-full border-t border-[#E3E3DE]" />
            </div>
          ) : null}

          {hasLocalPassword ? (
            <form onSubmit={handlePasswordSubmit} className="space-y-4" noValidate>
              <div>
                <label
                  htmlFor="reauth-password"
                  className="block text-xs font-display font-semibold uppercase tracking-[0.08em] text-[#3B3B38] mb-1.5"
                >
                  Current Password
                </label>
                <div className="relative">
                  <input
                    ref={inputRef}
                    id="reauth-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter your password"
                    disabled={isBusy}
                    className="w-full min-h-[44px] rounded-lg border border-[#D4D4CE] bg-white pl-3.5 pr-12 py-2.5 text-sm text-[#111111] placeholder:text-[#767670] focus:outline-none focus:border-[#111111] focus:ring-2 focus:ring-[#FCAE1A]/40 disabled:opacity-60"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute inset-y-0 right-0 min-w-[44px] min-h-[44px] flex items-center justify-center text-[#5F5F5A] hover:text-[#111111] cursor-pointer"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isBusy}
                  className="min-h-[44px] px-4 py-2 rounded-lg border border-[#D4D4CE] bg-white hover:bg-[#F4F4F1] text-xs font-display font-semibold text-[#111111] transition-colors cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isBusy || !password}
                  className="min-h-[44px] px-4 py-2 rounded-lg bg-[#111111] hover:bg-[#262624] text-white text-xs font-display font-semibold transition-colors cursor-pointer disabled:opacity-50"
                >
                  {submitting ? 'Verifying…' : 'Verify & Continue'}
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-3">
              {!canUseGoogle ? (
                <div className="rounded-lg border border-[#FCAE1A]/60 bg-[#FFF9EB] px-3.5 py-3 text-xs text-[#5F4200]">
                  Your account does not have a local password configured and Google Sign-In is not
                  currently enabled. Contact an administrator to enable Google SSO or set a
                  password.
                </div>
              ) : null}
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isBusy}
                  className="min-h-[44px] px-4 py-2 rounded-lg border border-[#D4D4CE] bg-white hover:bg-[#F4F4F1] text-xs font-display font-semibold text-[#111111] transition-colors cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
