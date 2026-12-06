import React from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  CheckCircle2,
  Layers,
  Loader2,
  LogOut,
} from 'lucide-react';
import type { SimpleSaveIndicatorState } from '../../utils/workspaceForm';
import { useContinuum } from '../../stores/ContinuumContext';

interface SimpleHeaderProps {
  saveIndicator: SimpleSaveIndicatorState;
}

export const SimpleHeader: React.FC<SimpleHeaderProps> = ({ saveIndicator }) => {
  const { session, connectivity, logout } = useContinuum();
  const navigate = useNavigate();

  const handleSignOut = async () => {
    await logout();
    navigate('/login', { replace: true });
  };

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/95 backdrop-blur-sm">
      <div className="mx-auto flex h-16 max-w-3xl items-center justify-between gap-3 px-4 sm:px-6">
        {/* Brand */}
        <div className="flex items-center gap-2.5">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-navy-900 text-white">
            <Layers className="h-4 w-4" aria-hidden />
          </span>
          <span className="font-display text-base font-bold tracking-tight text-slate-900">
            CONTINUUM
          </span>
        </div>

        {/* Status indicators & Sign out */}
        <div className="flex items-center gap-2 sm:gap-4">
          {/* Autosave status */}
          <div
            role="status"
            aria-live="polite"
            aria-label={`Save status: ${saveIndicator.label}`}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-medium sm:text-sm ${
              saveIndicator.status === 'failed'
                ? 'text-red-600'
                : saveIndicator.status === 'saving'
                  ? 'text-blue-600'
                  : 'text-slate-600'
            }`}
          >
            {saveIndicator.status === 'saving' && (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-600" aria-hidden />
            )}
            {saveIndicator.status === 'saved' && (
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" aria-hidden />
            )}
            {saveIndicator.status === 'failed' && (
              <AlertCircle className="h-3.5 w-3.5 text-red-600" aria-hidden />
            )}
            <span>{saveIndicator.label}</span>
          </div>

          <span className="h-4 w-px shrink-0 bg-slate-200" aria-hidden />

          {/* Connection status */}
          <div
            role="status"
            aria-live="polite"
            aria-label={`Connection status: ${connectivity.browserOnline ? 'Online' : 'Offline'}`}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-medium text-slate-600 sm:text-sm"
          >
            <span
              className={`h-2 w-2 rounded-full ${
                connectivity.browserOnline ? 'bg-emerald-500' : 'bg-amber-500'
              }`}
              aria-hidden
            />
            <span>{connectivity.browserOnline ? 'Online' : 'Offline'}</span>
          </div>

          {session && (
            <>
              <span className="hidden h-4 w-px shrink-0 bg-slate-200 sm:block" aria-hidden />

              <span className="hidden max-w-[150px] truncate text-xs text-slate-500 md:inline">
                {session.user.email}
              </span>

              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 sm:px-2.5 sm:text-sm"
              >
                <LogOut className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>Sign out</span>
              </button>
            </>
          )}
        </div>
      </div>
    </header>
  );
};
