import React from 'react';
import { Link } from 'react-router-dom';
import { Layers } from 'lucide-react';

interface AuthLayoutProps {
  title: string;
  subtitle: string;
  footerLinkText: string;
  footerLinkLabel: string;
  footerLinkTo: string;
  children: React.ReactNode;
}

export const AuthLayout: React.FC<AuthLayoutProps> = ({
  title,
  subtitle,
  footerLinkText,
  footerLinkLabel,
  footerLinkTo,
  children,
}) => {
  return (
    <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900">
      {/* Clean CONTINUUM header */}
      <header className="border-b border-slate-200/80 bg-white">
        <div className="mx-auto flex h-16 max-w-3xl items-center px-4 sm:px-6">
          <Link to="/login" className="inline-flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-navy-900 text-white">
              <Layers className="h-4 w-4" aria-hidden />
            </span>
            <span className="font-display text-base font-bold tracking-tight text-slate-900">
              CONTINUUM
            </span>
          </Link>
        </div>
      </header>

      {/* Centered auth card */}
      <main className="flex flex-1 items-center justify-center px-4 py-10 sm:px-6">
        <div className="w-full max-w-md rounded-2xl border border-slate-200/90 bg-white p-6 shadow-xs sm:p-8">
          <div className="mb-6">
            <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
              {title}
            </h1>
            <p className="mt-1.5 text-sm leading-relaxed text-slate-500">{subtitle}</p>
          </div>

          {children}

          <p className="mt-6 text-center text-sm text-slate-500">
            {footerLinkText}{' '}
            <Link
              to={footerLinkTo}
              className="font-semibold text-blue-600 hover:text-blue-700 hover:underline"
            >
              {footerLinkLabel}
            </Link>
          </p>
        </div>
      </main>
    </div>
  );
};
