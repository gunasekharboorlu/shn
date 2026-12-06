import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Activity, CloudDownload, RefreshCw, Wifi } from 'lucide-react';
import { DemoNotice } from '../components/common/DemoNotice';
import { EmptyState } from '../components/common/EmptyState';
import { PageHeader } from '../components/common/PageHeader';
import { REPOSITORY_STATUS } from '../database/repository';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useContinuum } from '../stores/ContinuumContext';
import type {
  SyncLifecycleStatus,
  SyncOperationRecord,
  SyncOperationStatus,
} from '../types/continuum';
import { formatRelativeTimestamp } from '../utils/workspaceLogic';

const LIFECYCLE_LABELS: Record<
  SyncLifecycleStatus,
  { label: string; className: string }
> = {
  idle: { label: 'Initializing', className: 'text-slate-600' },
  local_saved: { label: 'Local changes saved', className: 'text-emerald-700' },
  waiting_for_connection: { label: 'Waiting for connection', className: 'text-amber-700' },
  syncing: { label: 'Syncing', className: 'text-blue-700' },
  synced: { label: 'Synced', className: 'text-emerald-700' },
  sync_failed: { label: 'Sync failed', className: 'text-red-700' },
  conflict_detected: { label: 'Conflict detected', className: 'text-orange-700' },
};

function getOperationStatusMeta(
  status: SyncOperationStatus,
  isSupabaseSession: boolean,
  hasServerSequence: boolean
): { label: string; className: string } {
  switch (status) {
    case 'pending_local':
      return { label: 'Pending local', className: 'text-amber-700 font-medium' };
    case 'queued':
      return { label: 'Queued for sync', className: 'text-blue-700 font-medium' };
    case 'sending':
      return { label: 'Syncing', className: 'text-blue-800 font-semibold' };
    case 'acknowledged':
      return {
        label:
          isSupabaseSession || hasServerSequence
            ? 'Acknowledged'
            : 'Acknowledged (demo)',
        className: 'text-emerald-700 font-medium',
      };
    case 'retry_required':
      return { label: 'Retry required', className: 'text-amber-800 font-semibold' };
    case 'conflict':
      return { label: 'Conflict detected', className: 'text-orange-700 font-semibold' };
    case 'failed':
      return { label: 'Sync failed', className: 'text-red-700 font-semibold' };
  }
}

type QueueFilter = 'all' | 'pending' | 'retry_required' | 'acknowledged' | 'conflict';

export const SyncActivityPage: React.FC = () => {
  const {
    session,
    cloudStatus,
    syncState,
    syncOperations,
    connectivity,
    queueSummary,
    checkConnectivity,
    syncNow,
    pullRemoteChanges,
  } = useContinuum();
  useDocumentTitle('Synchronization Activity');
  const isSupabaseSession = session?.mode === 'supabase';

  const [statusFilter, setStatusFilter] = useState<QueueFilter>('all');
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const filtered = useMemo(() => {
    if (statusFilter === 'all') return syncOperations;
    if (statusFilter === 'pending') {
      return syncOperations.filter(
        (op) =>
          op.status === 'pending_local' ||
          op.status === 'queued' ||
          op.status === 'sending'
      );
    }
    return syncOperations.filter((op) => op.status === statusFilter);
  }, [syncOperations, statusFilter]);

  const lifecycleMeta = LIFECYCLE_LABELS[syncState.status];
  const isSyncActive =
    busy || queueSummary.isProcessing || syncState.isPushing || syncState.isPulling;

  const handleSyncNow = async () => {
    setBusy(true);
    setActionNotice(null);
    try {
      const report = await syncNow({ ignoreBackoff: true });
      if (!connectivity.browserOnline || report.push?.skippedReason === 'offline') {
        setActionNotice(
          'Waiting for connection. All local changes remain safely stored in IndexedDB and will sync automatically when connectivity returns.'
        );
      } else if (report.push?.skippedReason === 'backend_not_configured') {
        setActionNotice(
          'Local Demo Mode does not transmit operations to Supabase. Sign in with a Supabase account to synchronize across devices.'
        );
      } else if (report.hadError) {
        setActionNotice(
          `Sync failed: ${report.errorMessage ?? 'Unable to complete cloud synchronization.'}`
        );
      } else {
        const pushed = report.push?.acknowledged ?? 0;
        const conflicts = report.push?.conflicts ?? 0;
        const pulledOps = report.pull?.appliedOperations ?? 0;
        const pulledWs = report.pull?.appliedWorkspaces ?? 0;
        const cursor = report.pull?.newCursor ?? syncState.lastServerCursor;
        setActionNotice(
          `Bidirectional sync completed: ${pushed} pushed, ${pulledOps} remote op(s) & ${pulledWs} workspace(s) pulled, ${conflicts} conflict(s) flagged. Cursor #${cursor}.`
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePullOnly = async () => {
    setBusy(true);
    setActionNotice(null);
    try {
      const pull = await pullRemoteChanges();
      if (!pull) {
        setActionNotice('Cloud pull is available when signed in with Supabase.');
      } else if (pull.skippedReason === 'offline') {
        setActionNotice('Browser is offline. Cannot pull remote changes until connection returns.');
      } else if (!pull.ok) {
        setActionNotice(`Pull failed: ${pull.error ?? 'Unknown error'}`);
      } else {
        setActionNotice(
          `Pulled ${pull.appliedOperations} remote operation(s) and ${pull.appliedWorkspaces} workspace update(s) in ${pull.batchesProcessed} batch(es). Server cursor #${pull.newCursor}.`
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRecheckConnectivity = async () => {
    setBusy(true);
    try {
      const next = await checkConnectivity();
      setActionNotice(
        next.browserOnline
          ? isSupabaseSession
            ? 'Browser network reports online. Bidirectional Supabase synchronization is active.'
            : 'Browser network reports online (isolated Local Demo Mode).'
          : 'Browser network reports offline. Local IndexedDB writes continue uninterrupted.'
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Synchronization Activity"
        subtitle="Inspect durable outbox operations, monotonic server cursors, Realtime status, retry schedules, and cross-device sync history."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRecheckConnectivity()}
              className="inline-flex h-10 items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap"
            >
              <Wifi className="h-4 w-4 text-slate-500" aria-hidden />
              <span>Check Connectivity</span>
            </button>
            {isSupabaseSession && (
              <button
                type="button"
                disabled={isSyncActive}
                onClick={() => void handlePullOnly()}
                className="inline-flex h-10 items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap"
              >
                <CloudDownload className="h-4 w-4 text-slate-500" aria-hidden />
                <span>Pull Cloud Changes</span>
              </button>
            )}
            <button
              type="button"
              disabled={isSyncActive}
              onClick={() => void handleSyncNow()}
              className="inline-flex h-10 items-center gap-2 rounded-lg bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap"
            >
              <RefreshCw
                className={`h-4 w-4 ${isSyncActive ? 'animate-spin' : ''}`}
                aria-hidden
              />
              <span>{isSupabaseSession ? 'Sync Now' : 'Process Outbox'}</span>
            </button>
          </div>
        }
      />

      <DemoNotice
        title={
          isSupabaseSession
            ? cloudStatus.connected && cloudStatus.schemaReady && cloudStatus.rpcReady
              ? 'Bidirectional Supabase Cloud Synchronization Active'
              : cloudStatus.connected && cloudStatus.schemaReady
                ? 'Local Durable Outbox Active · Apply Milestone 5 Sync RPC Migration'
                : 'Local Durable Outbox Active · Supabase SQL Migrations Pending'
            : 'Offline-First PWA & Durable Outbox Active · Local Demo Mode'
        }
        message={
          isSupabaseSession
            ? cloudStatus.rpcReady
              ? `Storage: ${REPOSITORY_STATUS.storageEngine}. Pending operations push transactionally via continuum_push_operation, remote changes pull via server-ordered cursors, and Supabase Realtime triggers immediate refreshes without false acknowledgements.`
              : `Storage: ${REPOSITORY_STATUS.storageEngine}. Run supabase/migrations/202611290003_continuum_sync_rpc.sql in Supabase SQL Editor to enable transactional cross-device push/pull RPCs. Local changes remain safely queued in IndexedDB.`
            : `Storage: ${REPOSITORY_STATUS.storageEngine}. Local Demo Mode stays strictly inside IndexedDB and never writes to Supabase cloud tables.`
        }
        milestoneHint={isSupabaseSession ? 'M5 Cloud Sync' : 'Demo Local'}
      />

      {actionNotice && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-950"
        >
          {actionNotice}
        </div>
      )}

      {/* Sync Queue Summary Readout */}
      <dl className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 sm:grid-cols-2 lg:grid-cols-3">
        <div className="bg-white p-5">
          <dt className="text-xs font-medium text-slate-500">Sync Lifecycle Status</dt>
          <dd className={`mt-1.5 text-sm font-semibold ${lifecycleMeta.className}`}>
            {lifecycleMeta.label}
          </dd>
          <p className="mt-1 truncate text-[11px] text-slate-500">
            {syncState.lastError
              ? syncState.lastError
              : isSupabaseSession
                ? syncState.realtimeConnected
                  ? 'Realtime channel subscribed · Push & pull ready'
                  : 'Transactional RPC push & cursor pull ready'
                : 'Isolated local IndexedDB outbox'}
          </p>
        </div>

        <div className="bg-white p-5">
          <dt className="text-xs font-medium text-slate-500">Connectivity &amp; Realtime</dt>
          <dd
            className={`mt-1.5 text-sm font-semibold ${
              connectivity.browserOnline ? 'text-emerald-700' : 'text-amber-700'
            }`}
          >
            {connectivity.browserOnline
              ? isSupabaseSession
                ? syncState.realtimeConnected
                  ? 'Online · Realtime Live'
                  : 'Online · Supabase Cloud'
                : 'Online · Local Demo'
              : 'Offline · Waiting for connection'}
          </dd>
          <p className="mt-1 font-mono text-[11px] text-slate-500">
            Checked {formatRelativeTimestamp(connectivity.lastCheckedAt)}
          </p>
        </div>

        <div className="bg-white p-5">
          <dt className="text-xs font-medium text-slate-500">Pending Operations</dt>
          <dd className="mt-1.5 font-mono text-lg font-bold text-slate-900 tabular-nums">
            {queueSummary.pendingCount}
          </dd>
          <p className="mt-1 text-[11px] text-slate-500">
            {queueSummary.queuedCount} queued · {queueSummary.sendingCount} in flight ·{' '}
            {queueSummary.retryRequiredCount} awaiting retry
          </p>
        </div>

        <div className="bg-white p-5">
          <dt className="text-xs font-medium text-slate-500">Conflicts &amp; Retries</dt>
          <dd className="mt-1.5 font-mono text-lg font-bold text-slate-900 tabular-nums">
            {syncState.openConflictsCount}{' '}
            <span className="text-xs font-normal text-slate-500">open conflicts</span>
          </dd>
          <p className="mt-1 text-[11px] text-slate-500">
            {queueSummary.failedAttemptsTotal} retry attempt(s) ·{' '}
            {queueSummary.nextRetryAt
              ? `Next retry ${formatRelativeTimestamp(queueSummary.nextRetryAt)}`
              : 'Backoff idle (2s – 60s)'}
          </p>
        </div>

        <div className="bg-white p-5">
          <dt className="text-xs font-medium text-slate-500">Last Successful Cloud Sync</dt>
          <dd className="mt-1.5 text-sm font-semibold text-slate-900">
            {syncState.lastSyncedAt
              ? formatRelativeTimestamp(syncState.lastSyncedAt)
              : 'Not yet synced to cloud'}
          </dd>
          <p className="mt-1 font-mono text-[11px] text-slate-500">
            {syncState.lastSyncedAt
              ? new Date(syncState.lastSyncedAt).toLocaleTimeString('en-US', {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                })
              : 'Requires confirmed server acknowledgement'}
          </p>
        </div>

        <div className="bg-white p-5">
          <dt className="text-xs font-medium text-slate-500">Server Pull Cursor</dt>
          <dd className="mt-1.5 font-mono text-lg font-bold text-slate-900 tabular-nums">
            #{syncState.lastServerCursor}
          </dd>
          <p className="mt-1 text-[11px] text-slate-500">
            {syncState.lastPullAt
              ? `Last pulled ${formatRelativeTimestamp(syncState.lastPullAt)}`
              : 'Cursor advances only after atomic IndexedDB commit'}
          </p>
        </div>
      </dl>

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="group"
          aria-label="Filter operations by status"
          className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1"
        >
          {(
            [
              { value: 'all', label: 'All operations' },
              { value: 'pending', label: 'Pending / Queued' },
              { value: 'retry_required', label: 'Retry required' },
              { value: 'acknowledged', label: 'Acknowledged' },
              { value: 'conflict', label: 'Conflicts' },
            ] as const
          ).map((item) => (
            <button
              key={item.value}
              type="button"
              onClick={() => setStatusFilter(item.value)}
              className={`h-8 rounded-md px-3 text-xs font-medium transition-colors whitespace-nowrap ${
                statusFilter === item.value
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <span className="font-mono text-xs text-slate-500 tabular-nums">
          Showing {filtered.length} of {syncOperations.length} entries
        </span>
      </div>

      {/* Operations Data Table */}
      {filtered.length === 0 ? (
        <EmptyState
          icon={<Activity className="h-5 w-5" aria-hidden />}
          title="No operations match this filter"
          description="Edit a workspace, add a task, or change a workflow step to enqueue a new durable operation."
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="w-full min-w-[820px] text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <tr>
                <th className="px-4 py-3 font-semibold">Operation &amp; Action</th>
                <th className="px-4 py-3 font-semibold">Workspace</th>
                <th className="px-4 py-3 font-semibold">Device</th>
                <th className="px-4 py-3 font-semibold">Version</th>
                <th className="px-4 py-3 font-semibold">Status &amp; Retries</th>
                <th className="px-4 py-3 text-right font-semibold">Timestamp</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {filtered.map((op: SyncOperationRecord) => {
                const statusMeta = getOperationStatusMeta(
                  op.status,
                  isSupabaseSession,
                  typeof op.serverSequence === 'number'
                );
                return (
                  <tr key={op.operationId} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3.5">
                      <p className="font-medium text-slate-900">{op.summary}</p>
                      <p className="mt-0.5 font-mono text-[11px] text-slate-500">
                        {op.operationId} · {op.actionType}
                        {typeof op.localSequence === 'number' ? ` · local #${op.localSequence}` : ''}
                        {typeof op.serverSequence === 'number' ? ` · server #${op.serverSequence}` : ''}
                      </p>
                    </td>
                    <td className="px-4 py-3.5">
                      <Link
                        to={`/workspaces/${op.workspaceId}`}
                        className="font-medium text-blue-600 hover:underline"
                      >
                        {op.workspaceName}
                      </Link>
                    </td>
                    <td className="px-4 py-3.5 text-slate-700">{op.deviceName}</td>
                    <td className="px-4 py-3.5 font-mono text-slate-700 tabular-nums">
                      v{op.version}
                      {typeof op.baseVersion === 'number' && (
                        <span className="ml-1 text-[11px] text-slate-400">
                          (base v{op.baseVersion})
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3.5">
                      <span className={statusMeta.className}>{statusMeta.label}</span>
                      {(op.retryCount ?? 0) > 0 && (
                        <p className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums">
                          Attempts: {op.retryCount}
                          {op.nextRetryAt ? ` · next ${formatRelativeTimestamp(op.nextRetryAt)}` : ''}
                        </p>
                      )}
                      {op.lastError && (
                        <p className="mt-0.5 max-w-[240px] truncate text-[11px] text-slate-500" title={op.lastError}>
                          {op.lastError}
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3.5 text-right font-mono text-slate-500 tabular-nums">
                      {formatRelativeTimestamp(op.timestamp)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
