import React from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { Layers, Loader2 } from 'lucide-react';
import { useIsBootstrapping, useSession } from '../stores/useContinuumStore';

export const ProtectedRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const session = useSession();
  const isBootstrapping = useIsBootstrapping();
  const location = useLocation();

  if (isBootstrapping) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-slate-50 px-6 text-center">
        <div className="flex items-center gap-2.5 text-lg font-bold tracking-tight text-navy-900">
          <Layers className="h-5 w-5 text-blue-600" aria-hidden />
          <span>CONTINUUM</span>
        </div>
        <div
          role="status"
          aria-live="polite"
          className="mt-4 inline-flex items-center gap-2 text-sm font-medium text-slate-600"
        >
          <Loader2 className="h-4 w-4 animate-spin text-blue-600" aria-hidden />
          <span>Loading saved workspace...</span>
        </div>
      </div>
    );
  }

  if (!session) {
    return <Navigate to="/login" state={{ from: location.pathname }} replace />;
  }

  return <>{children}</>;
};
