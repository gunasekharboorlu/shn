import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertCircle, Layers, Loader2 } from 'lucide-react';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useContinuum } from '../stores/ContinuumContext';

export const AuthCallbackPage: React.FC = () => {
  const { completeOAuthSignIn } = useContinuum();
  const navigate = useNavigate();
  useDocumentTitle('Signing In');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    void (async () => {
      const result = await completeOAuthSignIn();
      if (!active) return;

      if (!result.ok) {
        setErrorMessage(
          result.errors?.email ??
            'Could not complete Google sign-in. Please return to Sign In and try again.'
        );
        return;
      }

      // If opened in an OAuth popup from an embedded preview, notify the opener on the same origin and close
      if (window.opener && window.opener !== window) {
        try {
          window.opener.postMessage(
            { type: 'CONTINUUM_GOOGLE_AUTH_SUCCESS' },
            window.location.origin
          );
          window.close();
          return;
        } catch {
          // Fall through to in-tab navigation if opener cannot be messaged
        }
      }

      navigate('/workspace', { replace: true });
    })();

    return () => {
      active = false;
    };
  }, [completeOAuthSignIn, navigate]);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-slate-50 px-6 text-center">
      <div className="flex items-center gap-2.5 text-lg font-bold tracking-tight text-slate-900">
        <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-navy-900 text-white">
          <Layers className="h-4 w-4" aria-hidden />
        </span>
        <span className="font-display">CONTINUUM</span>
      </div>

      {errorMessage ? (
        <div
          role="alert"
          className="mt-6 w-full max-w-md rounded-2xl border border-red-200 bg-white p-6 text-left shadow-xs"
        >
          <div className="flex items-start gap-2.5 text-sm text-red-700">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" aria-hidden />
            <p>{errorMessage}</p>
          </div>
          <Link
            to="/login"
            className="mt-4 inline-flex h-10 w-full items-center justify-center rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700"
          >
            Back to Sign In
          </Link>
        </div>
      ) : (
        <div
          role="status"
          aria-live="polite"
          className="mt-4 inline-flex items-center gap-2 text-sm font-medium text-slate-600"
        >
          <Loader2 className="h-4 w-4 animate-spin text-blue-600" aria-hidden />
          <span>Completing sign-in...</span>
        </div>
      )}
    </div>
  );
};
