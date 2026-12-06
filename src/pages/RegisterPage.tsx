import React, { useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { GoogleSignInButton } from '../components/auth/GoogleSignInButton';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { AuthLayout } from '../layouts/AuthLayout';
import { useContinuum } from '../stores/ContinuumContext';

export const RegisterPage: React.FC = () => {
  const { session, isBootstrapping, register } = useContinuum();
  const navigate = useNavigate();
  useDocumentTitle('Create Account');

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [confirmationMessage, setConfirmationMessage] = useState<string | null>(null);

  if (!isBootstrapping && session) {
    return <Navigate to="/workspace" replace />;
  }

  const clearError = (field: string) => {
    if (errors[field]) setErrors((prev) => ({ ...prev, [field]: '' }));
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setErrors({});
    setConfirmationMessage(null);
    try {
      const res = await register({
        fullName,
        email,
        organization: 'Personal',
        password,
        confirmPassword,
      });
      if (!res.ok) {
        setErrors(res.errors ?? {});
        return;
      }
      if (res.requiresEmailConfirmation) {
        setConfirmationMessage(
          res.infoMessage ??
            'Account created. Check your inbox to confirm your email address, then sign in.'
        );
        return;
      }
      navigate('/workspace', { replace: true });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthLayout
      title="Create an account"
      subtitle="Save your workspace in the cloud and keep it synced across your devices."
      footerLinkText="Already have an account?"
      footerLinkLabel="Sign in"
      footerLinkTo="/login"
    >
      {confirmationMessage ? (
        <div
          role="status"
          className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50 p-5"
        >
          <div className="flex items-start gap-2.5">
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700" aria-hidden />
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-emerald-950">Check your email</h2>
              <p className="text-xs leading-relaxed text-emerald-900">{confirmationMessage}</p>
            </div>
          </div>
          <Link
            to="/login"
            className="inline-flex h-10 w-full items-center justify-center rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700"
          >
            Go to Sign In
          </Link>
        </div>
      ) : (
        <>
          <GoogleSignInButton label="Continue with Google" />

          <div className="my-5 flex items-center gap-3">
            <span className="h-px flex-1 bg-slate-200" aria-hidden />
            <span className="text-xs font-medium text-slate-400">or create with email</span>
            <span className="h-px flex-1 bg-slate-200" aria-hidden />
          </div>

          <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
            <div>
              <label htmlFor="reg-name" className="block text-sm font-medium text-slate-800">
                Full name
              </label>
              <input
                id="reg-name"
                type="text"
                autoComplete="name"
                value={fullName}
                onChange={(e) => {
                  setFullName(e.target.value);
                  clearError('fullName');
                }}
                placeholder="Your name"
                className="mt-1.5 h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
              {errors.fullName && (
                <p className="mt-1 text-xs font-medium text-red-600" role="alert">
                  {errors.fullName}
                </p>
              )}
            </div>

            <div>
              <label htmlFor="reg-email" className="block text-sm font-medium text-slate-800">
                Email
              </label>
              <input
                id="reg-email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  clearError('email');
                }}
                placeholder="you@example.com"
                className="mt-1.5 h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
              {errors.email && (
                <p className="mt-1 text-xs font-medium text-red-600" role="alert">
                  {errors.email}
                </p>
              )}
            </div>

            <div>
              <label htmlFor="reg-password" className="block text-sm font-medium text-slate-800">
                Password
              </label>
              <input
                id="reg-password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  clearError('password');
                }}
                placeholder="At least 8 characters"
                className="mt-1.5 h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
              {errors.password && (
                <p className="mt-1 text-xs font-medium text-red-600" role="alert">
                  {errors.password}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="reg-confirm-password"
                className="block text-sm font-medium text-slate-800"
              >
                Confirm password
              </label>
              <input
                id="reg-confirm-password"
                type="password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => {
                  setConfirmPassword(e.target.value);
                  clearError('confirmPassword');
                }}
                placeholder="Repeat password"
                className="mt-1.5 h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
              {errors.confirmPassword && (
                <p className="mt-1 text-xs font-medium text-red-600" role="alert">
                  {errors.confirmPassword}
                </p>
              )}
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-60"
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
              <span>{submitting ? 'Creating account...' : 'Create account'}</span>
            </button>
          </form>
        </>
      )}
    </AuthLayout>
  );
};
