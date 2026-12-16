'use client';

import React, { Suspense, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Mail,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { ROLE_LABELS, type UserRole } from '@interstate/shared';
import { InterstateLogo } from '@/components/InterstateLogo';
import { useRole } from '@/lib/role-context';

type LoginStep = 'credentials' | 'mfa' | 'changePassword';

interface DemoGoogleAccount {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  googleSsoEnabled: boolean;
}

interface AuthProvidersResponse {
  googleEnabled: boolean;
  demoMode: boolean;
  demoGoogleAccounts?: DemoGoogleAccount[];
}

interface LoginResponse {
  mfaRequired?: boolean;
  mustChangePassword?: boolean;
  error?: string;
  message?: string;
  user?: {
    id?: string;
    userId?: string;
    email?: string;
    fullName?: string;
    role?: string;
    mustChangePassword?: boolean;
  };
}

interface DemoGoogleLoginResponse extends LoginResponse {
  authorized?: boolean;
  email?: string;
  reason?: string;
}

interface NotAuthorizedState {
  email: string;
  reason: string;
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

const GOOGLE_ERROR_BANNERS: Record<string, string> = {
  invalid_state:
    'Your Google sign-in session expired or could not be verified. Please try signing in again.',
  email_unverified:
    'Your Google account email is not verified. Verify your email with Google or sign in with your password.',
  account_mismatch:
    'This Google account does not match the Google identity linked to your Interstate Homes user. Contact an administrator.',
  cancelled: 'Google sign-in was cancelled. You can try again or sign in with your work email and password.',
  not_configured:
    'Google Sign-In is not configured for this environment. Please sign in with your email and password.',
};

const BLOCK_REASON_DETAILS: Record<string, { label: string; summary: string }> = {
  not_on_allowlist: {
    label: 'Email Not on Allowlist',
    summary: 'No approved Interstate Homes account matches this Google email address.',
  },
  sso_disabled: {
    label: 'Google SSO Disabled',
    summary: 'Google Sign-In is currently disabled for this Interstate Homes account.',
  },
  inactive: {
    label: 'Account Inactive or Locked',
    summary: 'This Interstate Homes user account is currently disabled or locked.',
  },
};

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

function LoginPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { role, user, authMode, authenticated, loading, authError, refreshSession, logout } =
    useRole();

  const [step, setStep] = useState<LoginStep>('credentials');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [mfaCode, setMfaCode] = useState('');
  const [pendingEmail, setPendingEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [googleBanner, setGoogleBanner] = useState<string | null>(null);

  const [providers, setProviders] = useState<AuthProvidersResponse | null>(null);
  const [demoModalOpen, setDemoModalOpen] = useState(false);
  const [demoCustomEmail, setDemoCustomEmail] = useState('');
  const [demoSubmitting, setDemoSubmitting] = useState(false);
  const [demoError, setDemoError] = useState<string | null>(null);

  const [notAuthorized, setNotAuthorized] = useState<NotAuthorizedState | null>(null);

  // Forgot password modal state
  const [forgotOpen, setForgotOpen] = useState(false);
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotSubmitting, setForgotSubmitting] = useState(false);
  const [forgotError, setForgotError] = useState<string | null>(null);
  const [forgotSentMessage, setForgotSentMessage] = useState<string | null>(null);

  // Forced password change state
  const [tempCurrentPassword, setTempCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [showChangePasswords, setShowChangePasswords] = useState(false);

  const mfaInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(resolveApiUrl('/api/auth/providers'), {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as AuthProvidersResponse;
      })
      .then((data) => {
        if (!cancelled && data) {
          setProviders(data);
        }
      })
      .catch(() => {
        // Password login remains available if provider discovery fails
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const googleError = searchParams.get('googleError');
    const errorEmail = searchParams.get('email') ?? '';
    const errorReason = searchParams.get('reason') ?? 'not_on_allowlist';
    const mfaParam = searchParams.get('mfa');
    const changePasswordParam = searchParams.get('changePassword');

    if (googleError === 'not_authorized') {
      setNotAuthorized({
        email: errorEmail || 'Unknown Google account',
        reason: errorReason,
      });
      setGoogleBanner(null);
    } else if (googleError) {
      setNotAuthorized(null);
      setGoogleBanner(
        GOOGLE_ERROR_BANNERS[googleError] ??
          'Google sign-in could not be completed. Please try again or use your password.'
      );
    } else {
      setNotAuthorized(null);
      setGoogleBanner(null);
    }

    if (mfaParam === '1') {
      setStep('mfa');
      setError(null);
    } else if (changePasswordParam === '1') {
      setStep('changePassword');
      setError(null);
    }
  }, [searchParams]);

  useEffect(() => {
    if (user?.mustChangePassword) {
      setPendingEmail((prev) => prev || user.email);
      setStep('changePassword');
    }
  }, [user]);

  useEffect(() => {
    const changePasswordParam = searchParams.get('changePassword') === '1';
    if (
      !loading &&
      authMode === 'postgres' &&
      authenticated &&
      !user?.mustChangePassword &&
      !changePasswordParam &&
      step !== 'changePassword'
    ) {
      router.replace(role === 'subcontractor' ? '/portal' : '/');
    }
  }, [loading, authMode, authenticated, user?.mustChangePassword, role, router, searchParams, step]);

  useEffect(() => {
    if (step === 'mfa') {
      mfaInputRef.current?.focus();
    }
  }, [step]);

  useEffect(() => {
    if (!notAuthorized && !demoModalOpen && !forgotOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (notAuthorized) {
        clearNotAuthorizedModal();
      } else if (forgotOpen && !forgotSubmitting) {
        setForgotOpen(false);
      } else if (demoModalOpen && !demoSubmitting) {
        setDemoModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notAuthorized, demoModalOpen, forgotOpen, forgotSubmitting, demoSubmitting]);

  function clearNotAuthorizedModal() {
    setNotAuthorized(null);
    setError(null);
    setGoogleBanner(null);
    router.replace('/login');
  }

  function routeAfterLogin(resolvedRole?: string | null) {
    router.replace(resolvedRole === 'subcontractor' ? '/portal' : '/');
  }

  async function handleCredentialsSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setGoogleBanner(null);

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setError('Please enter your email address and password.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch(resolveApiUrl('/api/auth/login'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: trimmedEmail, password }),
      });

      const data = (await res.json().catch(() => ({}))) as LoginResponse;

      if (!res.ok) {
        if (res.status === 423 || data.error === 'AccountLocked') {
          setError(
            data.message ??
              'This account has been locked after too many failed sign-in attempts. Contact an administrator.'
          );
        } else {
          setError(data.message ?? 'Invalid email address or password.');
        }
        return;
      }

      if (data.mfaRequired) {
        setPendingEmail(data.user?.email ?? trimmedEmail);
        setTempCurrentPassword(password);
        setMfaCode('');
        setStep('mfa');
        return;
      }

      const refreshedUser = await refreshSession();
      const requiresPasswordChange = Boolean(
        data.mustChangePassword || data.user?.mustChangePassword || refreshedUser?.mustChangePassword
      );
      if (requiresPasswordChange) {
        setPendingEmail(refreshedUser?.email ?? data.user?.email ?? trimmedEmail);
        setTempCurrentPassword(password);
        setNewPassword('');
        setConfirmNewPassword('');
        setStep('changePassword');
        return;
      }

      const resolvedRole = refreshedUser?.role ?? data.user?.role;
      routeAfterLogin(resolvedRole);
    } catch {
      setError('Unable to reach the authentication service. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleMfaSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);

    const normalizedCode = mfaCode.replace(/\D/g, '');
    if (normalizedCode.length !== 6) {
      setError('Enter the 6-digit verification code from your authenticator app.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch(resolveApiUrl('/api/auth/mfa/verify'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: normalizedCode, token: normalizedCode }),
      });

      const data = (await res.json().catch(() => ({}))) as LoginResponse;

      if (!res.ok) {
        setError(data.message ?? 'Invalid or expired 6-digit verification code. Please try again.');
        return;
      }

      const refreshedUser = await refreshSession();
      const requiresPasswordChange = Boolean(
        data.mustChangePassword || data.user?.mustChangePassword || refreshedUser?.mustChangePassword
      );
      if (requiresPasswordChange) {
        setPendingEmail(refreshedUser?.email ?? data.user?.email ?? pendingEmail);
        if (password && !tempCurrentPassword) {
          setTempCurrentPassword(password);
        }
        setNewPassword('');
        setConfirmNewPassword('');
        setStep('changePassword');
        return;
      }

      const resolvedRole = refreshedUser?.role ?? data.user?.role;
      routeAfterLogin(resolvedRole);
    } catch {
      setError('Unable to verify MFA code right now. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleChangePasswordSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);

    if (!tempCurrentPassword) {
      setError('Enter your current or temporary password.');
      return;
    }
    if (newPassword.length < 10) {
      setError('New password must be at least 10 characters long (12+ characters recommended).');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setError('New password and confirmation do not match.');
      return;
    }
    if (tempCurrentPassword === newPassword) {
      setError('New password must be different from your temporary password.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch(resolveApiUrl('/api/auth/change-password'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: tempCurrentPassword,
          newPassword,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        setError(data.message ?? 'Unable to update password. Please verify your temporary password.');
        return;
      }

      const refreshedUser = await refreshSession();
      const resolvedRole = refreshedUser?.role ?? role;
      routeAfterLogin(resolvedRole);
    } catch {
      setError('Unable to reach the authentication service. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleGoogleButtonClick() {
    setError(null);
    setGoogleBanner(null);

    if (!providers?.googleEnabled) return;

    if (!providers.demoMode) {
      window.location.assign(resolveApiUrl('/api/auth/google/start?mode=login&returnTo=%2F'));
      return;
    }

    setDemoError(null);
    setDemoCustomEmail('');
    setDemoModalOpen(true);
  }

  async function submitDemoGoogleLogin(targetEmail: string, targetFullName?: string) {
    const trimmed = targetEmail.trim();
    if (!trimmed) {
      setDemoError('Enter an email address to simulate Google sign-in.');
      return;
    }

    setDemoSubmitting(true);
    setDemoError(null);
    setError(null);
    try {
      const res = await fetch(resolveApiUrl('/api/auth/google/demo-login'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: trimmed,
          ...(targetFullName ? { fullName: targetFullName } : {}),
          mode: 'login',
        }),
      });

      const data = (await res.json().catch(() => ({}))) as DemoGoogleLoginResponse;

      if (res.status === 403 && data.authorized === false) {
        setDemoModalOpen(false);
        setNotAuthorized({
          email: data.email ?? trimmed,
          reason: data.reason ?? 'not_on_allowlist',
        });
        return;
      }

      if (!res.ok) {
        setDemoError(data.message ?? 'Demo Google sign-in failed.');
        return;
      }

      setDemoModalOpen(false);

      if (data.mfaRequired) {
        setPendingEmail(data.user?.email ?? trimmed);
        setMfaCode('');
        setStep('mfa');
        return;
      }

      const refreshedUser = await refreshSession();
      const requiresPasswordChange = Boolean(
        data.mustChangePassword || data.user?.mustChangePassword || refreshedUser?.mustChangePassword
      );
      if (requiresPasswordChange) {
        setPendingEmail(refreshedUser?.email ?? data.user?.email ?? trimmed);
        setTempCurrentPassword('');
        setNewPassword('');
        setConfirmNewPassword('');
        setStep('changePassword');
        return;
      }

      const resolvedRole = refreshedUser?.role ?? data.user?.role;
      routeAfterLogin(resolvedRole);
    } catch {
      setDemoError('Unable to reach the demo Google sign-in endpoint.');
    } finally {
      setDemoSubmitting(false);
    }
  }

  function openForgotPasswordModal() {
    setForgotEmail(email.trim());
    setForgotError(null);
    setForgotSentMessage(null);
    setForgotOpen(true);
  }

  async function handleForgotSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setForgotError(null);

    const trimmed = forgotEmail.trim();
    if (!trimmed) {
      setForgotError('Enter your work email address.');
      return;
    }

    setForgotSubmitting(true);
    try {
      const res = await fetch(resolveApiUrl('/api/auth/forgot-password'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: trimmed }),
      });

      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        setForgotError(data.message ?? 'Enter a valid email address.');
        return;
      }

      setForgotSentMessage(
        data.message ??
          'If an active account matches that email, password reset instructions have been sent.'
      );
    } catch {
      setForgotError('Unable to reach the authentication service. Please try again.');
    } finally {
      setForgotSubmitting(false);
    }
  }

  async function handleSignOutFromPasswordChange() {
    await logout();
    setTempCurrentPassword('');
    setNewPassword('');
    setConfirmNewPassword('');
    setError(null);
    setStep('credentials');
    router.replace('/login');
  }

  function handleBackToCredentials() {
    setStep('credentials');
    setMfaCode('');
    setError(null);
    if (searchParams.get('mfa') === '1') {
      router.replace('/login');
    }
  }

  const blockReasonInfo = notAuthorized
    ? BLOCK_REASON_DETAILS[notAuthorized.reason] ?? {
        label: notAuthorized.reason.replaceAll('_', ' '),
        summary: 'Your Google account is not currently permitted to access this workspace.',
      }
    : null;

  return (
    <div className="h-[100dvh] overflow-y-auto overscroll-y-contain lg:h-auto lg:min-h-[100dvh] lg:overflow-visible flex flex-col lg:grid lg:grid-cols-[440px_1fr] bg-[#F4F4F1] text-[#111111]">
      {/* Brand Panel */}
      <aside
        className="shrink-0 bg-[#0E1320] text-white pt-[calc(1.5rem+env(safe-area-inset-top))] pb-6 px-5 sm:px-8 sm:pb-8 lg:p-10 flex flex-col justify-between border-b lg:border-b-0 lg:border-r border-[#1F273B] relative overflow-hidden"
        style={{
          backgroundImage: "url('/brand/exterior-entry-dusk.jpg')",
          backgroundSize: 'cover',
          backgroundPosition: 'center',
        }}
      >
        {/* Official Night gradient overlay */}
        <div
          aria-hidden="true"
          className="absolute inset-0 pointer-events-none"
          style={{
            background:
              'linear-gradient(180deg, rgba(14,19,32,0.30) 0%, rgba(14,19,32,0.55) 45%, rgba(14,19,32,0.94) 78%)',
          }}
        />

        {/* Architectural amber top bar */}
        <div className="absolute inset-x-0 top-[env(safe-area-inset-top)] lg:top-0 h-1 bg-[#FCAE1A] z-20" />

        <div className="relative z-10 pt-2">
          <InterstateLogo variant="dark" width={196} />
        </div>

        <div className="relative z-10 mt-8 sm:mt-10 lg:mt-16 space-y-6">
          <div>
            <p className="font-display text-[11px] font-bold uppercase tracking-[0.18em] text-[#FCAE1A]">
              OPERATIONS PORTAL
            </p>
            <h1 className="font-display text-xl sm:text-2xl lg:text-[26px] font-extrabold tracking-[-0.02em] leading-snug text-white mt-2">
              Estimating, subcontracts, and live job cost budgets
            </h1>
            <div className="w-[46px] h-1 bg-[#FCAE1A] mt-3" />
            <p className="text-sm text-[#C9CED8] leading-relaxed mt-3.5">
              Authorized access for Interstate Homes estimators, project managers, administrators,
              and verified trade partners across Southern Utah.
            </p>
          </div>

          <div className="hidden lg:block pt-5 border-t border-white/15 space-y-3 text-xs text-[#C9CED8]">
            <div className="flex items-center gap-2.5">
              <ShieldCheck className="w-4 h-4 text-[#FCAE1A] shrink-0" />
              <span>Role-based access control &amp; immutable audit logging</span>
            </div>
            <div className="flex items-center gap-2.5">
              <Lock className="w-4 h-4 text-[#FCAE1A] shrink-0" />
              <span>HttpOnly encrypted sessions with TOTP multi-factor verification</span>
            </div>
            <div className="pt-2 text-[11px] text-[#C9CED8]/80">
              &copy; {new Date().getFullYear()} Interstate Homes &middot; 52 S 850 W, Suite 202A,
              Hurricane, UT 84737 &middot; 435-635-2944 &middot; myinterstatehome.com
            </div>
          </div>
        </div>
      </aside>

      {/* Sign-In Form Canvas */}
      <main className="grow shrink-0 flex items-start lg:items-center justify-center px-4 py-6 sm:p-10 safe-bottom">
        <div className="w-full max-w-md space-y-5">
          {authMode === 'demo' && !loading && !authError && step === 'credentials' ? (
            <div className="rounded-lg border border-[#FCAE1A]/40 bg-[#FFF9EB] px-4 py-2 text-xs text-[#5F4200] flex items-center justify-between gap-3">
              <span>Running in local Demo Mode.</span>
              <Link
                href={role === 'subcontractor' ? '/portal' : '/'}
                className="min-h-[44px] inline-flex items-center font-display font-semibold text-[#111111] underline underline-offset-2 hover:text-[#8A5A00] shrink-0"
              >
                {role === 'subcontractor' ? 'Open Portal' : 'Open Dashboard'}
              </Link>
            </div>
          ) : null}

          <div className="bg-white border border-[#E3E3DE] rounded-xl shadow-sm p-5 sm:p-8">
            {step === 'credentials' ? (
              <>
                <div className="mb-6">
                  <h2 className="font-display text-xl font-bold text-[#111111]">
                    Sign in to your account
                  </h2>
                  <p className="text-sm text-[#5F5F5A] mt-1">
                    Enter your Interstate Homes credentials to continue.
                  </p>
                </div>

                {googleBanner ? (
                  <div
                    role="status"
                    className="mb-5 flex items-start gap-2.5 rounded-lg border border-[#FCAE1A]/60 bg-[#FFF9EB] px-3.5 py-3 text-xs text-[#5F4200]"
                  >
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-[#8A5A00]" />
                    <span className="flex-1">{googleBanner}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setGoogleBanner(null);
                        router.replace('/login');
                      }}
                      aria-label="Dismiss notice"
                      className="text-[#8A5A00] hover:text-[#111111] cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ) : null}

                {error ? (
                  <div
                    role="alert"
                    className="mb-5 flex items-start gap-2.5 rounded-lg border border-[#FCA5A5] bg-[#FEF2F2] px-3.5 py-3 text-xs text-[#991B1B]"
                  >
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{error}</span>
                  </div>
                ) : null}

                <form onSubmit={handleCredentialsSubmit} className="space-y-4" noValidate>
                  <div>
                    <label
                      htmlFor="login-email"
                      className="block text-xs font-display font-semibold uppercase tracking-[0.08em] text-[#3B3B38] mb-1.5"
                    >
                      Work Email
                    </label>
                    <input
                      id="login-email"
                      type="email"
                      autoComplete="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="name@interstatehomes.com"
                      disabled={submitting}
                      className="w-full min-h-[44px] rounded-lg border border-[#D4D4CE] bg-white px-3.5 py-2.5 text-sm text-[#111111] placeholder:text-[#767670] focus:outline-none focus:border-[#111111] focus:ring-2 focus:ring-[#FCAE1A]/40 disabled:opacity-60"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <label
                        htmlFor="login-password"
                        className="block text-xs font-display font-semibold uppercase tracking-[0.08em] text-[#3B3B38]"
                      >
                        Password
                      </label>
                      <button
                        type="button"
                        onClick={openForgotPasswordModal}
                        disabled={submitting}
                        className="text-xs font-display font-semibold text-[#3B3B38] hover:text-[#8A5A00] underline underline-offset-2 cursor-pointer"
                      >
                        Forgot password?
                      </button>
                    </div>
                    <div className="relative">
                      <input
                        id="login-password"
                        type={showPassword ? 'text' : 'password'}
                        autoComplete="current-password"
                        required
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Enter your password"
                        disabled={submitting}
                        className="w-full min-h-[44px] rounded-lg border border-[#D4D4CE] bg-white pl-3.5 pr-12 py-2.5 text-sm text-[#111111] placeholder:text-[#767670] focus:outline-none focus:border-[#111111] focus:ring-2 focus:ring-[#FCAE1A]/40 disabled:opacity-60"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((prev) => !prev)}
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                        className="absolute inset-y-0 right-0 min-w-[44px] min-h-[44px] flex items-center justify-center text-[#5F5F5A] hover:text-[#111111] cursor-pointer"
                      >
                        {showPassword ? (
                          <EyeOff className="w-4 h-4" />
                        ) : (
                          <Eye className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={submitting}
                    className="w-full min-h-[44px] mt-2 rounded-lg bg-[#111111] hover:bg-[#262624] text-white font-display text-sm font-semibold py-2.5 px-4 transition-colors focus:outline-none focus:ring-2 focus:ring-[#FCAE1A] focus:ring-offset-2 disabled:opacity-60 cursor-pointer flex items-center justify-center gap-2"
                  >
                    <span className="inline-block w-2 h-2 rounded-full bg-[#FCAE1A]" />
                    <span>{submitting ? 'Signing in…' : 'Sign In'}</span>
                  </button>
                </form>

                {providers?.googleEnabled ? (
                  <div className="mt-5">
                    <div className="relative flex items-center justify-center my-4">
                      <div className="w-full border-t border-[#E3E3DE]" />
                      <span className="px-3 bg-white text-[11px] font-display font-semibold uppercase tracking-[0.1em] text-[#5F5F5A] shrink-0">
                        Or
                      </span>
                      <div className="w-full border-t border-[#E3E3DE]" />
                    </div>

                    <button
                      type="button"
                      onClick={() => void handleGoogleButtonClick()}
                      disabled={submitting}
                      className="w-full min-h-[44px] rounded-lg border border-[#D4D4CE] bg-white hover:bg-[#F4F4F1] text-[#111111] font-display text-sm font-semibold py-2.5 px-4 transition-colors focus:outline-none focus:ring-2 focus:ring-[#FCAE1A] focus:ring-offset-2 disabled:opacity-60 cursor-pointer flex items-center justify-center gap-2.5"
                    >
                      <GoogleMark />
                      <span>Sign in with Google</span>
                      {providers.demoMode ? (
                        <span className="ml-1 rounded bg-[#FFF9EB] border border-[#FCAE1A]/50 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[#8A5A00]">
                          Demo
                        </span>
                      ) : null}
                    </button>
                  </div>
                ) : null}
              </>
            ) : step === 'mfa' ? (
              <>
                <div className="mb-6">
                  <div className="inline-flex items-center justify-center w-10 h-10 rounded-lg bg-[#111111] text-[#FCAE1A] mb-3">
                    <KeyRound className="w-5 h-5" />
                  </div>
                  <h2 className="font-display text-xl font-bold text-[#111111]">
                    Two-factor verification
                  </h2>
                  <p className="text-sm text-[#5F5F5A] mt-1">
                    Enter the 6-digit code from your authenticator app for{' '}
                    <span className="font-semibold text-[#111111] break-all">
                      {pendingEmail || 'your Interstate Homes account'}
                    </span>
                    .
                  </p>
                </div>

                {error ? (
                  <div
                    role="alert"
                    className="mb-5 flex items-start gap-2.5 rounded-lg border border-[#FCA5A5] bg-[#FEF2F2] px-3.5 py-3 text-xs text-[#991B1B]"
                  >
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{error}</span>
                  </div>
                ) : null}

                <form onSubmit={handleMfaSubmit} className="space-y-4" noValidate>
                  <div>
                    <label
                      htmlFor="mfa-code"
                      className="block text-xs font-display font-semibold uppercase tracking-[0.08em] text-[#3B3B38] mb-1.5"
                    >
                      6-Digit Authenticator Code
                    </label>
                    <input
                      ref={mfaInputRef}
                      id="mfa-code"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      pattern="\d{6}"
                      required
                      value={mfaCode}
                      onChange={(e) => setMfaCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      placeholder="000000"
                      disabled={submitting}
                      className="w-full min-h-[48px] rounded-lg border border-[#D4D4CE] bg-white px-4 py-3 text-center font-mono text-xl sm:text-2xl tracking-[0.28em] sm:tracking-[0.4em] tabular-nums text-[#111111] placeholder:text-[#9D9D97] focus:outline-none focus:border-[#111111] focus:ring-2 focus:ring-[#FCAE1A]/40 disabled:opacity-60"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={submitting || mfaCode.length !== 6}
                    className="w-full min-h-[44px] rounded-lg bg-[#FCAE1A] hover:bg-[#E59B0C] text-[#111111] font-display text-sm font-bold py-2.5 px-4 transition-colors focus:outline-none focus:ring-2 focus:ring-[#111111] focus:ring-offset-2 disabled:opacity-50 cursor-pointer"
                  >
                    {submitting ? 'Verifying…' : 'Verify & Continue'}
                  </button>

                  <button
                    type="button"
                    onClick={handleBackToCredentials}
                    disabled={submitting}
                    className="w-full min-h-[44px] flex items-center justify-center gap-1.5 py-2 text-xs font-semibold text-[#5F5F5A] hover:text-[#111111] transition-colors cursor-pointer"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Back to sign in</span>
                  </button>
                </form>
              </>
            ) : (
              <>
                <div className="mb-6">
                  <div className="inline-flex items-center justify-center w-10 h-10 rounded-lg bg-[#0E1320] text-[#FCAE1A] mb-3">
                    <Lock className="w-5 h-5" />
                  </div>
                  <h2 className="font-display text-xl font-bold text-[#111111]">
                    Change Temporary Password
                  </h2>
                  <p className="text-sm text-[#5F5F5A] mt-1">
                    Set a new password for{' '}
                    <span className="font-semibold text-[#111111] break-all">
                      {pendingEmail || user?.email || 'your account'}
                    </span>{' '}
                    before continuing to Interstate Homes.
                  </p>
                </div>

                {error ? (
                  <div
                    role="alert"
                    className="mb-5 flex items-start gap-2.5 rounded-lg border border-[#FCA5A5] bg-[#FEF2F2] px-3.5 py-3 text-xs text-[#991B1B]"
                  >
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{error}</span>
                  </div>
                ) : null}

                <form onSubmit={handleChangePasswordSubmit} className="space-y-4" noValidate>
                  <div>
                    <label
                      htmlFor="change-temp-current"
                      className="block text-xs font-display font-semibold uppercase tracking-[0.08em] text-[#3B3B38] mb-1.5"
                    >
                      Current / Temporary Password
                    </label>
                    <input
                      id="change-temp-current"
                      type={showChangePasswords ? 'text' : 'password'}
                      autoComplete="current-password"
                      required
                      value={tempCurrentPassword}
                      onChange={(e) => setTempCurrentPassword(e.target.value)}
                      placeholder="Enter your temporary password"
                      disabled={submitting}
                      className="w-full min-h-[44px] rounded-lg border border-[#D4D4CE] bg-white px-3.5 py-2.5 text-sm text-[#111111] placeholder:text-[#767670] focus:outline-none focus:border-[#111111] focus:ring-2 focus:ring-[#FCAE1A]/40 disabled:opacity-60"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="change-temp-new"
                      className="block text-xs font-display font-semibold uppercase tracking-[0.08em] text-[#3B3B38] mb-1.5"
                    >
                      New Password
                    </label>
                    <div className="relative">
                      <input
                        id="change-temp-new"
                        type={showChangePasswords ? 'text' : 'password'}
                        autoComplete="new-password"
                        required
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        placeholder="Create a strong new password"
                        disabled={submitting}
                        className="w-full min-h-[44px] rounded-lg border border-[#D4D4CE] bg-white pl-3.5 pr-12 py-2.5 text-sm text-[#111111] placeholder:text-[#767670] focus:outline-none focus:border-[#111111] focus:ring-2 focus:ring-[#FCAE1A]/40 disabled:opacity-60"
                      />
                      <button
                        type="button"
                        onClick={() => setShowChangePasswords((prev) => !prev)}
                        aria-label={showChangePasswords ? 'Hide passwords' : 'Show passwords'}
                        className="absolute inset-y-0 right-0 min-w-[44px] min-h-[44px] flex items-center justify-center text-[#5F5F5A] hover:text-[#111111] cursor-pointer"
                      >
                        {showChangePasswords ? (
                          <EyeOff className="w-4 h-4" />
                        ) : (
                          <Eye className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                    <p className="mt-1.5 text-[11px] text-[#5F5F5A]">
                      Minimum 10–12 characters per Interstate Homes security policy (12+ recommended).
                    </p>
                  </div>

                  <div>
                    <label
                      htmlFor="change-temp-confirm"
                      className="block text-xs font-display font-semibold uppercase tracking-[0.08em] text-[#3B3B38] mb-1.5"
                    >
                      Confirm New Password
                    </label>
                    <input
                      id="change-temp-confirm"
                      type={showChangePasswords ? 'text' : 'password'}
                      autoComplete="new-password"
                      required
                      value={confirmNewPassword}
                      onChange={(e) => setConfirmNewPassword(e.target.value)}
                      placeholder="Re-enter your new password"
                      disabled={submitting}
                      className="w-full min-h-[44px] rounded-lg border border-[#D4D4CE] bg-white px-3.5 py-2.5 text-sm text-[#111111] placeholder:text-[#767670] focus:outline-none focus:border-[#111111] focus:ring-2 focus:ring-[#FCAE1A]/40 disabled:opacity-60"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={submitting}
                    className="w-full min-h-[44px] rounded-lg bg-[#111111] hover:bg-[#262624] text-white font-display text-sm font-semibold py-2.5 px-4 transition-colors focus:outline-none focus:ring-2 focus:ring-[#FCAE1A] focus:ring-offset-2 disabled:opacity-60 cursor-pointer flex items-center justify-center gap-2"
                  >
                    <span className="inline-block w-2 h-2 rounded-full bg-[#FCAE1A]" />
                    <span>{submitting ? 'Updating Password…' : 'Update Password & Continue'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleSignOutFromPasswordChange()}
                    disabled={submitting}
                    className="w-full min-h-[44px] flex items-center justify-center gap-1.5 py-2 text-xs font-semibold text-[#5F5F5A] hover:text-[#111111] transition-colors cursor-pointer"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Sign out and return to Sign In</span>
                  </button>
                </form>
              </>
            )}
          </div>

          <p className="text-center text-xs text-[#5F5F5A]">
            Sessions automatically lock after inactivity per Interstate Homes security policy.
          </p>
          <p className="lg:hidden text-center text-[11px] text-[#5F5F5A]">
            &copy; {new Date().getFullYear()} Interstate Homes &middot; 52 S 850 W, Suite 202A,
            Hurricane, UT 84737 &middot; 435-635-2944 &middot; myinterstatehome.com
          </p>
        </div>
      </main>

      {/* Demo Google Account Picker Modal */}
      {demoModalOpen ? (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-black/60 backdrop-blur-[1px]"
          onClick={(e) => {
            if (e.target === e.currentTarget && !demoSubmitting) {
              setDemoModalOpen(false);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="demo-google-title"
            className="w-full max-w-md bg-white border border-[#E3E3DE] rounded-xl shadow-2xl overflow-hidden"
          >
            <div className="bg-[#0E1320] text-white px-5 py-4 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="w-8 h-8 rounded-md bg-white flex items-center justify-center shrink-0">
                  <GoogleMark />
                </span>
                <div className="min-w-0">
                  <h2 id="demo-google-title" className="font-display text-sm font-bold truncate">
                    Demo Google Sign-In
                  </h2>
                  <p className="text-[11px] text-[#C9CED8] truncate">
                    Choose a demo account or test any custom email
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDemoModalOpen(false)}
                disabled={demoSubmitting}
                aria-label="Close Demo Google Sign-In"
                className="min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 inline-flex items-center justify-center p-1.5 rounded text-[#C9CED8] hover:text-white hover:bg-[#262624] cursor-pointer disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 max-h-[80dvh] overflow-y-auto">
              {demoError ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-[#FCA5A5] bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#991B1B]"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{demoError}</span>
                </div>
              ) : null}

              {providers?.demoGoogleAccounts && providers.demoGoogleAccounts.length > 0 ? (
                <div className="space-y-2">
                  <div className="text-xs font-display font-semibold uppercase tracking-[0.08em] text-[#3B3B38]">
                    Quick-Pick Demo Accounts
                  </div>
                  <div className="space-y-2">
                    {providers.demoGoogleAccounts.map((acct) => (
                      <button
                        key={acct.id}
                        type="button"
                        disabled={demoSubmitting}
                        onClick={() => void submitDemoGoogleLogin(acct.email, acct.fullName)}
                        className="w-full min-h-[44px] text-left rounded-lg border border-[#D4D4CE] bg-[#FAFAF8] hover:bg-[#F4F4F1] hover:border-[#111111] px-3.5 py-2.5 transition-colors cursor-pointer disabled:opacity-50 flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-display font-bold text-[#111111] truncate">
                            {acct.fullName}
                          </div>
                          <div className="text-[11px] text-[#5F5F5A] truncate">{acct.email}</div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="text-[10px] font-display font-semibold uppercase tracking-wider px-2 py-0.5 rounded bg-[#E3E3DE]/60 text-[#3B3B38]">
                            {ROLE_LABELS[acct.role] ?? acct.role}
                          </span>
                          <span
                            className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${
                              acct.googleSsoEnabled
                                ? 'bg-[#DCFCE7] text-[#166534]'
                                : 'bg-[#FEE2E2] text-[#991B1B]'
                            }`}
                          >
                            {acct.googleSsoEnabled ? 'Allowed' : 'Blocked'}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitDemoGoogleLogin(demoCustomEmail);
                }}
                className="pt-3 border-t border-[#E3E3DE] space-y-3"
                noValidate
              >
                <label
                  htmlFor="demo-google-custom-email"
                  className="block text-xs font-display font-semibold uppercase tracking-[0.08em] text-[#3B3B38]"
                >
                  Or Test Any Google Email
                </label>
                <input
                  id="demo-google-custom-email"
                  type="email"
                  value={demoCustomEmail}
                  onChange={(e) => setDemoCustomEmail(e.target.value)}
                  placeholder="contractor@gmail.com"
                  disabled={demoSubmitting}
                  className="w-full min-h-[44px] rounded-lg border border-[#D4D4CE] bg-white px-3.5 py-2.5 text-sm text-[#111111] placeholder:text-[#767670] focus:outline-none focus:border-[#111111] focus:ring-2 focus:ring-[#FCAE1A]/40"
                />
                <button
                  type="submit"
                  disabled={demoSubmitting || !demoCustomEmail.trim()}
                  className="w-full min-h-[44px] rounded-lg bg-[#111111] hover:bg-[#262624] text-white font-display text-xs font-semibold px-4 py-2.5 transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {demoSubmitting ? 'Signing in with Google…' : 'Continue with Custom Email'}
                </button>
              </form>
            </div>
          </div>
        </div>
      ) : null}

      {/* Forgot Password Modal */}
      {forgotOpen ? (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-black/60 backdrop-blur-[1px]"
          onClick={(e) => {
            if (e.target === e.currentTarget && !forgotSubmitting) {
              setForgotOpen(false);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="forgot-password-title"
            className="w-full max-w-md bg-white border border-[#E3E3DE] rounded-xl shadow-2xl overflow-hidden"
          >
            <div className="bg-[#0E1320] text-white px-5 py-4 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="w-8 h-8 rounded-md bg-[#FCAE1A] text-[#111111] flex items-center justify-center shrink-0">
                  <Mail className="w-4 h-4" />
                </span>
                <h2 id="forgot-password-title" className="font-display text-sm font-bold truncate">
                  Reset Your Password
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setForgotOpen(false)}
                disabled={forgotSubmitting}
                aria-label="Close Reset Your Password"
                className="min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 inline-flex items-center justify-center p-1.5 rounded text-[#C9CED8] hover:text-white hover:bg-[#262624] cursor-pointer disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              {forgotSentMessage ? (
                <div className="space-y-4">
                  <div className="flex items-start gap-2.5 rounded-lg border border-[#86EFAC] bg-[#DCFCE7] px-3.5 py-3 text-xs text-[#166534]">
                    <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                    <span className="leading-relaxed">{forgotSentMessage}</span>
                  </div>
                  <p className="text-xs text-[#5F5F5A] leading-relaxed">
                    Check your inbox (and spam folder) for a single-use reset link valid for 30
                    minutes.
                  </p>
                  <button
                    type="button"
                    onClick={() => setForgotOpen(false)}
                    className="w-full min-h-[44px] rounded-lg bg-[#111111] hover:bg-[#262624] text-white font-display text-xs font-semibold px-4 py-2.5 transition-colors cursor-pointer"
                  >
                    Back to Sign In
                  </button>
                </div>
              ) : (
                <form onSubmit={handleForgotSubmit} className="space-y-4" noValidate>
                  <p className="text-xs text-[#3B3B38] leading-relaxed">
                    Enter your Interstate Homes work email address and we&apos;ll send a link to
                    reset your password.
                  </p>

                  {forgotError ? (
                    <div
                      role="alert"
                      className="flex items-start gap-2 rounded-lg border border-[#FCA5A5] bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#991B1B]"
                    >
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>{forgotError}</span>
                    </div>
                  ) : null}

                  <div>
                    <label
                      htmlFor="forgot-email"
                      className="block text-xs font-display font-semibold uppercase tracking-[0.08em] text-[#3B3B38] mb-1.5"
                    >
                      Work Email
                    </label>
                    <input
                      id="forgot-email"
                      type="email"
                      autoComplete="email"
                      required
                      value={forgotEmail}
                      onChange={(e) => setForgotEmail(e.target.value)}
                      placeholder="name@interstatehomes.com"
                      disabled={forgotSubmitting}
                      className="w-full min-h-[44px] rounded-lg border border-[#D4D4CE] bg-white px-3.5 py-2.5 text-sm text-[#111111] placeholder:text-[#767670] focus:outline-none focus:border-[#111111] focus:ring-2 focus:ring-[#FCAE1A]/40"
                    />
                  </div>

                  <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setForgotOpen(false)}
                      disabled={forgotSubmitting}
                      className="min-h-[44px] px-4 py-2 rounded-lg border border-[#D4D4CE] bg-white hover:bg-[#F4F4F1] text-xs font-display font-semibold text-[#111111] cursor-pointer disabled:opacity-50"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={forgotSubmitting || !forgotEmail.trim()}
                      className="min-h-[44px] px-4 py-2 rounded-lg bg-[#111111] hover:bg-[#262624] text-white text-xs font-display font-semibold cursor-pointer disabled:opacity-50"
                    >
                      {forgotSubmitting ? 'Sending…' : 'Send Reset Link'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* Option B1: Prominent Access Not Authorized Modal */}
      {notAuthorized ? (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center p-4 bg-[#0E1320]/75 backdrop-blur-[2px]"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              clearNotAuthorizedModal();
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="not-authorized-title"
            className="w-full max-w-md bg-white border-2 border-[#111111] rounded-xl shadow-2xl overflow-hidden"
          >
            <div className="h-1.5 bg-[#DC2626]" />
            <div className="bg-[#0E1320] text-white px-6 py-5 flex items-center gap-3.5">
              <div className="w-11 h-11 rounded-lg bg-[#DC2626] text-white flex items-center justify-center shrink-0 shadow-sm">
                <ShieldAlert className="w-6 h-6" />
              </div>
              <div className="min-w-0">
                <p className="font-display text-[10px] font-bold uppercase tracking-[0.16em] text-[#FCAE1A]">
                  Google SSO Blocked
                </p>
                <h2 id="not-authorized-title" className="font-display text-lg font-extrabold">
                  Access Not Authorized
                </h2>
              </div>
            </div>

            <div className="p-6 space-y-4">
              <div className="rounded-lg border border-[#E3E3DE] bg-[#F4F4F1] px-4 py-3 space-y-2">
                <div>
                  <div className="text-[10px] font-display font-bold uppercase tracking-[0.1em] text-[#5F5F5A]">
                    Attempted Account
                  </div>
                  <div className="text-sm font-semibold text-[#111111] break-all mt-0.5">
                    {notAuthorized.email}
                  </div>
                </div>
                {blockReasonInfo ? (
                  <div className="pt-2 border-t border-[#E3E3DE]">
                    <span className="inline-flex items-center gap-1.5 text-[11px] font-display font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-[#FEE2E2] text-[#991B1B]">
                      <Lock className="w-3 h-3" />
                      {blockReasonInfo.label}
                    </span>
                    <p className="text-xs text-[#3B3B38] mt-1.5">{blockReasonInfo.summary}</p>
                  </div>
                ) : null}
              </div>

              <p className="text-xs text-[#3B3B38] leading-relaxed">
                Your account does not have permission to sign in with Google for Interstate Homes.
                Contact your Administrator to approve your email — this access attempt has been
                logged for admin review.
              </p>

              <button
                type="button"
                onClick={clearNotAuthorizedModal}
                className="w-full min-h-[44px] rounded-lg bg-[#111111] hover:bg-[#262624] text-white font-display text-xs font-bold py-2.5 px-4 transition-colors cursor-pointer"
              >
                Back to Sign In
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-[100dvh] flex flex-col items-center justify-center bg-[#F4F4F1] text-[#111111] gap-4 p-6">
          <InterstateLogo variant="light" />
          <div className="text-xs font-display uppercase tracking-[0.14em] text-[#5F5F5A]">
            Loading sign-in…
          </div>
        </div>
      }
    >
      <LoginPageContent />
    </Suspense>
  );
}
