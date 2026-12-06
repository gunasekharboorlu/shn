import React, { useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { GoogleSignInButton } from '../components/auth/GoogleSignInButton';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { AuthLayout } from '../layouts/AuthLayout';
import { authService } from '../services/authService';
import { useContinuum } from '../stores/ContinuumContext';

export const LoginPage: React.FC = () => {
  const {
    session,
    isBootstrapping,
    login,
    requestPasswordReset,
  } = useContinuum();
  const navigate = useNavigate();
  useDocumentTitle('Sign In');

  const cloudConfigured = authService.isCloudAuthConfigured();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  const [showReset, setShowReset] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [resetFeedback, setResetFeedback] = useState<{ ok: boolean; message: string } | null>(
    null
  );

  if (!isBootstrapping && session) {
    return <Navigate to="/workspace" replace />;
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setErrors({});
    setResetFeedback(null);
    try {
      const res = await login(email, password);
      if (!res.ok) {
        setErrors(res.errors ?? { email: 'Please check your email and password.' });
        return;
      }
      navigate('/workspace', { replace: true });
    } finally {
      setSubmitting(false);
    }
  };

  const handlePasswordReset = async () => {
    setResetBusy(true);
    setResetFeedback(null);
    try {
      const res = await requestPasswordReset(email);
      setResetFeedback(res);
    } finally {
      setResetBusy(false);
    }
  };

  return (
    <AuthLayout
      title="Sign in"
      subtitle="Sign in to access your CONTINUUM workspace and save directly to your account."
      footerLinkText="Don't have an account?"
      footerLinkLabel="Create one"
      footerLinkTo="/register"
    >
      <GoogleSignInButton label="Continue with Google" />

      <div className="my-5 flex items-center gap-3">
        <span className="h-px flex-1 bg-slate-200" aria-hidden />
        <span className="text-xs font-medium text-slate-400">or sign in with email</span>
        <span className="h-px flex-1 bg-slate-200" aria-hidden />
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
        <div>
          <label htmlFor="login-email" className="block text-sm font-medium text-slate-800">
            Email
          </label>
          <input
            id="login-email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (errors.email) setErrors((prev) => ({ ...prev, email: '' }));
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
          <div className="flex items-center justify-between">
            <label htmlFor="login-password" className="block text-sm font-medium text-slate-800">
              Password
            </label>
            {cloudConfigured && (
              <button
                type="button"
                onClick={() => {
                  setShowReset((prev) => !prev);
                  setResetFeedback(null);
                }}
                className="text-xs font-medium text-blue-600 hover:text-blue-700 hover:underline"
              >
                Forgot password?
              </button>
            )}
          </div>
          <input
            id="login-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (errors.password) setErrors((prev) => ({ ...prev, password: '' }));
            }}
            placeholder="Enter your password"
            className="mt-1.5 h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
          />
          {errors.password && (
            <p className="mt-1 text-xs font-medium text-red-600" role="alert">
              {errors.password}
            </p>
          )}
        </div>

        {showReset && (
          <div className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50 p-3.5">
            <p className="text-xs text-slate-600">
              Enter your email address above and we will send a password reset link.
            </p>
            <button
              type="button"
              disabled={resetBusy}
              onClick={() => void handlePasswordReset()}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-60"
            >
              {resetBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
              <span>Send reset email</span>
            </button>
            {resetFeedback && (
              <p
                role="status"
                className={`flex items-start gap-1.5 text-xs font-medium ${
                  resetFeedback.ok ? 'text-emerald-700' : 'text-red-600'
                }`}
              >
                {resetFeedback.ok && (
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                )}
                <span>{resetFeedback.message}</span>
              </p>
            )}
          </div>
        )}

        <button
          type="submit"
          disabled={submitting}
          className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-60"
        >
          {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          <span>{submitting ? 'Signing in...' : 'Sign in'}</span>
        </button>
      </form>
    </AuthLayout>
  );
};
