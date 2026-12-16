'use client';

import React, { Suspense, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  ShieldCheck,
} from 'lucide-react';
import { InterstateLogo } from '@/components/InterstateLogo';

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

function BrandPanel() {
  return (
    <aside
      className="shrink-0 bg-[#0E1320] text-white pt-[calc(1.5rem+env(safe-area-inset-top))] pb-6 px-5 sm:px-8 sm:pb-8 lg:p-10 flex flex-col justify-between border-b lg:border-b-0 lg:border-r border-[#1F273B] relative overflow-hidden"
      style={{
        backgroundImage: "url('/brand/exterior-entry-dusk.jpg')",
        backgroundSize: 'cover',
        backgroundPosition: 'center',
      }}
    >
      <div
        aria-hidden="true"
        className="absolute inset-0 pointer-events-none"
        style={{
          background:
            'linear-gradient(180deg, rgba(14,19,32,0.30) 0%, rgba(14,19,32,0.55) 45%, rgba(14,19,32,0.94) 78%)',
        }}
      />
      <div className="absolute inset-x-0 top-[env(safe-area-inset-top)] lg:top-0 h-1 bg-[#FCAE1A] z-20" />

      <div className="relative z-10 pt-2">
        <InterstateLogo variant="dark" width={196} />
      </div>

      <div className="relative z-10 mt-8 sm:mt-10 lg:mt-16 space-y-6">
        <div>
          <p className="font-display text-[11px] font-bold uppercase tracking-[0.18em] text-[#FCAE1A]">
            ACCOUNT RECOVERY
          </p>
          <h1 className="font-display text-xl sm:text-2xl lg:text-[26px] font-extrabold tracking-[-0.02em] leading-snug text-white mt-2">
            Reset your Interstate Homes password
          </h1>
          <div className="w-[46px] h-1 bg-[#FCAE1A] mt-3" />
          <p className="text-sm text-[#C9CED8] leading-relaxed mt-3.5">
            Reset links are single-use and expire after 30 minutes. Completing a password reset
            revokes all existing sessions across devices.
          </p>
        </div>

        <div className="hidden lg:block pt-5 border-t border-white/15 space-y-3 text-xs text-[#C9CED8]">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="w-4 h-4 text-[#FCAE1A] shrink-0" />
            <span>Single-use cryptographic tokens with automatic session revocation</span>
          </div>
          <div className="flex items-center gap-2.5">
            <Lock className="w-4 h-4 text-[#FCAE1A] shrink-0" />
            <span>Strong password enforcement per Interstate Homes security policy</span>
          </div>
          <div className="pt-2 text-[11px] text-[#C9CED8]/80">
            &copy; {new Date().getFullYear()} Interstate Homes &middot; 52 S 850 W, Suite 202A,
            Hurricane, UT 84737 &middot; 435-635-2944 &middot; myinterstatehome.com
          </div>
        </div>
      </div>
    </aside>
  );
}

function ResetPasswordContent() {
  const searchParams = useSearchParams();
  const token = (searchParams.get('token') ?? '').trim();

  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPasswords, setShowPasswords] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [completed, setCompleted] = useState(false);

  const lengthMeetsMinimum = newPassword.length >= 10;
  const lengthRecommended = newPassword.length >= 12;

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);

    if (!token) {
      setError('This password reset link is missing a token. Request a new reset link.');
      return;
    }

    if (newPassword.length < 10) {
      setError('Password must be at least 10 characters long (12+ characters recommended).');
      return;
    }

    if (newPassword !== confirmPassword) {
      setError('New password and confirmation do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch(resolveApiUrl('/api/auth/reset-password'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, newPassword }),
      });

      const data = (await res.json().catch(() => ({}))) as { message?: string; reset?: boolean };
      if (!res.ok) {
        setError(
          data.message ??
            'This password reset link is invalid, expired, or has already been used. Request a new reset link from Sign In.'
        );
        return;
      }

      setCompleted(true);
    } catch {
      setError('Unable to reach the authentication service. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="h-[100dvh] overflow-y-auto overscroll-y-contain lg:h-auto lg:min-h-[100dvh] lg:overflow-visible flex flex-col lg:grid lg:grid-cols-[440px_1fr] bg-[#F4F4F1] text-[#111111]">
      <BrandPanel />

      <main className="grow shrink-0 flex items-start lg:items-center justify-center px-4 py-6 sm:p-10 safe-bottom">
        <div className="w-full max-w-md space-y-5">
          <div className="bg-white border border-[#E3E3DE] rounded-xl shadow-sm p-5 sm:p-8">
            {!token ? (
              <div className="space-y-4">
                <div className="inline-flex items-center justify-center w-10 h-10 rounded-lg bg-[#FEF2F2] text-[#991B1B]">
                  <AlertCircle className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="font-display text-xl font-bold text-[#111111]">
                    Invalid Password Reset Link
                  </h2>
                  <p className="text-sm text-[#5F5F5A] mt-1 leading-relaxed">
                    This link is missing a valid password reset token. Return to the sign-in page
                    and choose <span className="font-semibold text-[#111111]">Forgot password?</span>{' '}
                    to request a new link.
                  </p>
                </div>
                <Link
                  href="/login"
                  className="w-full min-h-[44px] rounded-lg bg-[#111111] hover:bg-[#262624] text-white font-display text-xs font-semibold py-2.5 px-4 transition-colors flex items-center justify-center gap-2"
                >
                  <ArrowLeft className="w-4 h-4 text-[#FCAE1A]" />
                  <span>Return to Sign In</span>
                </Link>
              </div>
            ) : completed ? (
              <div className="space-y-4">
                <div className="inline-flex items-center justify-center w-10 h-10 rounded-lg bg-[#DCFCE7] text-[#166534]">
                  <CheckCircle2 className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="font-display text-xl font-bold text-[#111111]">
                    Password Reset Complete
                  </h2>
                  <p className="text-sm text-[#5F5F5A] mt-1 leading-relaxed">
                    Your Interstate Homes password has been updated and all previous sessions have
                    been signed out. You can now sign in with your new password.
                  </p>
                </div>
                <Link
                  href="/login"
                  className="w-full min-h-[44px] rounded-lg bg-[#111111] hover:bg-[#262624] text-white font-display text-sm font-semibold py-2.5 px-4 transition-colors flex items-center justify-center gap-2"
                >
                  <span className="inline-block w-2 h-2 rounded-full bg-[#FCAE1A]" />
                  <span>Return to Sign In</span>
                </Link>
              </div>
            ) : (
              <>
                <div className="mb-6">
                  <div className="inline-flex items-center justify-center w-10 h-10 rounded-lg bg-[#111111] text-[#FCAE1A] mb-3">
                    <KeyRound className="w-5 h-5" />
                  </div>
                  <h2 className="font-display text-xl font-bold text-[#111111]">
                    Create a new password
                  </h2>
                  <p className="text-sm text-[#5F5F5A] mt-1">
                    Choose a strong password for your Interstate Homes account.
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

                <form onSubmit={handleSubmit} className="space-y-4" noValidate>
                  <div>
                    <label
                      htmlFor="reset-new-password"
                      className="block text-xs font-display font-semibold uppercase tracking-[0.08em] text-[#3B3B38] mb-1.5"
                    >
                      New Password
                    </label>
                    <div className="relative">
                      <input
                        id="reset-new-password"
                        type={showPasswords ? 'text' : 'password'}
                        autoComplete="new-password"
                        required
                        minLength={10}
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        placeholder="Minimum 12 characters recommended"
                        disabled={submitting}
                        className="w-full min-h-[44px] rounded-lg border border-[#D4D4CE] bg-white pl-3.5 pr-12 py-2.5 text-sm text-[#111111] placeholder:text-[#767670] focus:outline-none focus:border-[#111111] focus:ring-2 focus:ring-[#FCAE1A]/40 disabled:opacity-60"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPasswords((prev) => !prev)}
                        aria-label={showPasswords ? 'Hide passwords' : 'Show passwords'}
                        className="absolute inset-y-0 right-0 min-w-[44px] min-h-[44px] flex items-center justify-center text-[#5F5F5A] hover:text-[#111111] cursor-pointer"
                      >
                        {showPasswords ? (
                          <EyeOff className="w-4 h-4" />
                        ) : (
                          <Eye className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                    <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px]">
                      <span
                        className={
                          lengthRecommended
                            ? 'text-[#166534] font-semibold'
                            : lengthMeetsMinimum
                            ? 'text-[#8A5A00]'
                            : 'text-[#5F5F5A]'
                        }
                      >
                        {lengthRecommended
                          ? 'Strong length (12+ characters)'
                          : 'At least 10–12 characters required by security policy'}
                      </span>
                      <span className="tabular-nums text-[#5F5F5A]">{newPassword.length} chars</span>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="reset-confirm-password"
                      className="block text-xs font-display font-semibold uppercase tracking-[0.08em] text-[#3B3B38] mb-1.5"
                    >
                      Confirm Password
                    </label>
                    <input
                      id="reset-confirm-password"
                      type={showPasswords ? 'text' : 'password'}
                      autoComplete="new-password"
                      required
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="Re-enter your new password"
                      disabled={submitting}
                      className="w-full min-h-[44px] rounded-lg border border-[#D4D4CE] bg-white px-3.5 py-2.5 text-sm text-[#111111] placeholder:text-[#767670] focus:outline-none focus:border-[#111111] focus:ring-2 focus:ring-[#FCAE1A]/40 disabled:opacity-60"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={submitting}
                    className="w-full min-h-[44px] mt-2 rounded-lg bg-[#111111] hover:bg-[#262624] text-white font-display text-sm font-semibold py-2.5 px-4 transition-colors focus:outline-none focus:ring-2 focus:ring-[#FCAE1A] focus:ring-offset-2 disabled:opacity-60 cursor-pointer flex items-center justify-center gap-2"
                  >
                    <span className="inline-block w-2 h-2 rounded-full bg-[#FCAE1A]" />
                    <span>{submitting ? 'Resetting Password…' : 'Reset Password'}</span>
                  </button>

                  <Link
                    href="/login"
                    className="w-full min-h-[44px] flex items-center justify-center gap-1.5 py-2 text-xs font-semibold text-[#5F5F5A] hover:text-[#111111] transition-colors"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Back to Sign In</span>
                  </Link>
                </form>
              </>
            )}
          </div>

          <p className="lg:hidden text-center text-[11px] text-[#5F5F5A]">
            &copy; {new Date().getFullYear()} Interstate Homes &middot; 52 S 850 W, Suite 202A,
            Hurricane, UT 84737 &middot; 435-635-2944 &middot; myinterstatehome.com
          </p>
        </div>
      </main>
    </div>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-[100dvh] flex flex-col items-center justify-center bg-[#F4F4F1] text-[#111111] gap-4 p-6">
          <InterstateLogo variant="light" />
          <div className="text-xs font-display uppercase tracking-[0.14em] text-[#5F5F5A]">
            Loading password reset…
          </div>
        </div>
      }
    >
      <ResetPasswordContent />
    </Suspense>
  );
}
