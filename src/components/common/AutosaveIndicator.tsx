import React from 'react';
import { Link } from 'react-router-dom';
import {
  AlertCircle,
  CheckCircle2,
  Clock3,
  CloudCheck,
  GitCompareArrows,
  Loader2,
  RefreshCw,
  RotateCw,
  WifiOff,
} from 'lucide-react';
import {
  useContinuumStore,
  usePersistence,
  useQueueSummary,
  useSession,
  useSyncState,
} from '../../stores/useContinuumStore';

interface AutosaveIndicatorProps {
  compact?: boolean;
}

function formatSavedTime(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Honest IndexedDB persistence & real Milestone 5 bidirectional sync indicator.
 * Renders the 6 required sync states accurately:
 * - Local changes saved
 * - Waiting for connection
 * - Syncing
 * - Synced (only after confirmed server acknowledgement/pull)
 * - Sync failed
 * - Conflict detected
 *
 * Zero-pill discipline: clean inline typography + accessible icon, no pulsing dots.
 */
export const AutosaveIndicator: React.FC<AutosaveIndicatorProps> = ({ compact = false }) => {
  const persistence = usePersistence();
  const queueSummary = useQueueSummary();
  const syncState = useSyncState();
  const session = useSession();
  const retryFailedWrites = useContinuumStore((s) => s.retryFailedWrites);
  const syncNow = useContinuumStore((s) => s.syncNow);

  if (persistence.status === 'idle') return null;

  if (persistence.status === 'hydrating') {
    return (
      <span
        role="status"
        aria-live="polite"
        className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 whitespace-nowrap"
      >
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-600" aria-hidden />
        <span>Loading saved state</span>
      </span>
    );
  }

  if (persistence.status === 'saving') {
    return (
      <span
        role="status"
        aria-live="polite"
        className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 whitespace-nowrap"
      >
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
        <span>Saving locally</span>
      </span>
    );
  }

  if (persistence.status === 'error') {
    return (
      <span
        role="alert"
        className="inline-flex items-center gap-2 text-xs font-medium text-red-700 whitespace-nowrap"
      >
        <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>Local save failed</span>
        <button
          type="button"
          onClick={() => void retryFailedWrites()}
          className="inline-flex items-center gap-1 font-semibold text-red-800 underline hover:text-red-950"
        >
          <RotateCw className="h-3 w-3" aria-hidden />
          <span>Retry</span>
        </button>
      </span>
    );
  }

  if (syncState.status === 'conflict_detected') {
    const count = Math.max(syncState.openConflictsCount, queueSummary.conflictCount);
    return (
      <Link
        to="/conflicts"
        role="status"
        aria-live="polite"
        title="Conflicting remote edits detected. Both versions are preserved safely — open Conflict Resolution to inspect."
        className="inline-flex items-center gap-1.5 text-xs font-semibold text-orange-700 hover:text-orange-900 hover:underline whitespace-nowrap"
      >
        <GitCompareArrows className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>Conflict detected</span>
        {!compact && count > 0 && (
          <span className="font-mono text-[11px] tabular-nums">({count})</span>
        )}
      </Link>
    );
  }

  if (syncState.status === 'syncing') {
    return (
      <span
        role="status"
        aria-live="polite"
        className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 whitespace-nowrap"
      >
        <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
        <span>Syncing</span>
        {!compact && queueSummary.pendingCount > 0 && (
          <span className="font-mono text-[11px] font-normal text-blue-600 tabular-nums">
            · {queueSummary.pendingCount} pending
          </span>
        )}
      </span>
    );
  }

  if (syncState.status === 'waiting_for_connection') {
    return (
      <span
        role="status"
        aria-live="polite"
        title="Browser is offline. Changes are saved in IndexedDB and will sync automatically when online."
        className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-800 whitespace-nowrap"
      >
        <WifiOff className="h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden />
        <span>Waiting for connection</span>
        {!compact && queueSummary.pendingCount > 0 && (
          <span className="font-mono text-[11px] text-amber-700 tabular-nums">
            · {queueSummary.pendingCount} queued
          </span>
        )}
      </span>
    );
  }

  if (syncState.status === 'sync_failed') {
    return (
      <span
        role="alert"
        title={syncState.lastError ?? 'Cloud synchronization failed. Local edits remain safe in IndexedDB.'}
        className="inline-flex items-center gap-2 text-xs font-medium text-red-700 whitespace-nowrap"
      >
        <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>Sync failed</span>
        {!compact && queueSummary.pendingCount > 0 && (
          <span className="font-mono text-[11px] text-red-600 tabular-nums">
            ({queueSummary.pendingCount})
          </span>
        )}
        {session?.mode === 'supabase' && (
          <button
            type="button"
            onClick={() => void syncNow({ ignoreBackoff: true })}
            className="inline-flex items-center gap-1 font-semibold text-red-800 underline hover:text-red-950"
          >
            <RotateCw className="h-3 w-3" aria-hidden />
            <span>Retry</span>
          </button>
        )}
      </span>
    );
  }

  if (persistence.status === 'pending') {
    return (
      <span
        role="status"
        aria-live="polite"
        className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 whitespace-nowrap"
      >
        <Clock3 className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>{compact ? 'Pending save' : 'Pending local save'}</span>
      </span>
    );
  }

  if (syncState.status === 'synced' && session?.mode === 'supabase') {
    const syncedTimeStr = formatSavedTime(syncState.lastSyncedAt);
    return (
      <span
        role="status"
        aria-live="polite"
        title={
          syncState.lastSyncedAt
            ? `Last confirmed cloud sync at ${new Date(syncState.lastSyncedAt).toLocaleString()}`
            : 'Confirmed synchronized with Supabase PostgreSQL.'
        }
        className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 whitespace-nowrap"
      >
        <CloudCheck className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>Synced</span>
        {!compact && syncedTimeStr && (
          <span className="font-mono text-[11px] font-normal text-slate-500 tabular-nums">
            · {syncedTimeStr}
          </span>
        )}
      </span>
    );
  }

  const timeStr = formatSavedTime(persistence.lastSavedAt);
  const hasQueued = queueSummary.pendingCount > 0;

  return (
    <span
      role="status"
      aria-live="polite"
      className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 whitespace-nowrap"
    >
      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span>Local changes saved</span>
      {!compact && hasQueued && (
        <span className="text-[11px] font-medium text-amber-700 tabular-nums">
          · {queueSummary.pendingCount} pending sync
        </span>
      )}
      {!compact && !hasQueued && timeStr && (
        <span className="font-mono text-[11px] font-normal text-slate-500 tabular-nums">
          · {timeStr}
        </span>
      )}
    </span>
  );
};
