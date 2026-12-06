import React from 'react';
import { Cloud, CloudAlert, Wifi, WifiOff } from 'lucide-react';
import {
  useCloudStatus,
  useConnectivity,
  useSession,
  useSyncState,
} from '../../stores/useContinuumStore';

interface ConnectivityStatusProps {
  compact?: boolean;
}

/**
 * Clean inline connectivity & cloud status indicator driven by ConnectivityService,
 * Supabase CloudStatusState, and Realtime subscription status.
 * Strictly separates browser network status from Supabase PostgreSQL readiness and Demo Mode.
 * Zero-pill discipline: inline typography + icon, no pulsing dots.
 */
export const ConnectivityStatus: React.FC<ConnectivityStatusProps> = ({ compact = false }) => {
  const connectivity = useConnectivity();
  const session = useSession();
  const cloudStatus = useCloudStatus();
  const syncState = useSyncState();

  if (!connectivity.browserOnline) {
    return (
      <span
        role="status"
        aria-live="polite"
        title="Browser is offline. All edits are saved locally in IndexedDB and queued for synchronization."
        className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-800 whitespace-nowrap"
      >
        <WifiOff className="h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden />
        <span>Offline</span>
      </span>
    );
  }

  if (session?.mode === 'supabase') {
    if (cloudStatus.currentDeviceRevoked) {
      return (
        <span
          role="status"
          aria-live="polite"
          title="This device has been revoked in Supabase. Local edits are preserved, cloud synchronization is blocked."
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-700 whitespace-nowrap"
        >
          <CloudAlert className="h-3.5 w-3.5 shrink-0 text-red-600" aria-hidden />
          <span>Device revoked</span>
        </span>
      );
    }

    if (cloudStatus.connected && cloudStatus.schemaReady && cloudStatus.rpcReady) {
      return (
        <span
          role="status"
          aria-live="polite"
          title={
            syncState.realtimeConnected
              ? 'Browser online · Supabase PostgreSQL & Realtime bidirectional sync active.'
              : 'Browser online · Supabase PostgreSQL bidirectional sync ready.'
          }
          className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 whitespace-nowrap"
        >
          <Cloud className="h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden />
          <span>Online</span>
          {!compact && (
            <span className="hidden xl:inline text-[11px] font-normal text-emerald-700">
              {syncState.realtimeConnected ? '· Supabase Live' : '· Supabase Cloud'}
            </span>
          )}
        </span>
      );
    }

    if (cloudStatus.connected && cloudStatus.schemaReady && !cloudStatus.rpcReady) {
      return (
        <span
          role="status"
          aria-live="polite"
          title="Connected to Supabase, waiting for Milestone 5 sync RPC SQL migration to be applied."
          className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-800 whitespace-nowrap"
        >
          <CloudAlert className="h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden />
          <span>Online</span>
          {!compact && (
            <span className="hidden xl:inline text-[11px] font-normal text-amber-700">
              · Sync RPC pending
            </span>
          )}
        </span>
      );
    }

    if (cloudStatus.connected && !cloudStatus.schemaReady) {
      return (
        <span
          role="status"
          aria-live="polite"
          title={
            cloudStatus.errorMessage ??
            'Connected to Supabase, waiting for SQL migrations to be applied.'
          }
          className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-800 whitespace-nowrap"
        >
          <CloudAlert className="h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden />
          <span>Online</span>
          {!compact && (
            <span className="hidden xl:inline text-[11px] font-normal text-amber-700">
              · SQL setup pending
            </span>
          )}
        </span>
      );
    }

    return (
      <span
        role="status"
        aria-live="polite"
        title={cloudStatus.errorMessage ?? 'Browser online · Checking Supabase connection.'}
        className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 whitespace-nowrap"
      >
        <Wifi className="h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden />
        <span>Online</span>
        {!compact && (
          <span className="hidden xl:inline text-[11px] font-normal text-slate-500">
            · Local cache
          </span>
        )}
      </span>
    );
  }

  return (
    <span
      role="status"
      aria-live="polite"
      title="Browser online · Running in isolated Local Demo mode (never writes to Supabase cloud)."
      className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 whitespace-nowrap"
    >
      <Wifi className="h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden />
      <span>Online</span>
      {!compact && (
        <span className="hidden xl:inline text-[11px] font-normal text-slate-500">
          · Demo local
        </span>
      )}
    </span>
  );
};
