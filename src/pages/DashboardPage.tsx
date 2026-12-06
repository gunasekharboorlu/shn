import React from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  FolderKanban,
  GitCompareArrows,
  History,
  Laptop,
  Smartphone,
  Tablet,
} from 'lucide-react';
import { DemoNotice } from '../components/common/DemoNotice';
import { EmptyState } from '../components/common/EmptyState';
import { PageHeader } from '../components/common/PageHeader';
import { StatusIndicator } from '../components/common/StatusIndicator';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useContinuum } from '../stores/ContinuumContext';
import type { DeviceType } from '../types/continuum';
import {
  calculateTaskCompletionPercent,
  formatRelativeTimestamp,
} from '../utils/workspaceLogic';

const DEVICE_ICONS: Record<DeviceType, React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>> = {
  laptop: Laptop,
  desktop: Laptop,
  tablet: Tablet,
  mobile: Smartphone,
};

export const DashboardPage: React.FC = () => {
  const {
    session,
    workspaces,
    devices,
    snapshots,
    conflicts,
    syncOperations,
    activities,
    activeWorkspaceId,
    cloudStatus,
  } = useContinuum();
  useDocumentTitle('Dashboard');

  const activeWorkspace =
    workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0] ?? null;
  const activeDevices = devices.filter((d) => !d.revoked);
  const openConflicts = conflicts.filter((c) => c.status === 'open');
  const pendingOps = syncOperations.filter(
    (op) =>
      op.status === 'pending_local' ||
      op.status === 'queued' ||
      op.status === 'sending' ||
      op.status === 'retry_required' ||
      op.status === 'failed'
  );
  const latestSnapshot = snapshots[0] ?? null;
  const isSupabaseSession = session?.mode === 'supabase';

  return (
    <div className="space-y-8">
      <PageHeader
        title={`Welcome back, ${session?.user.fullName.split(' ')[0] ?? 'Alex'}`}
        subtitle="Recovery intelligence, active workspace context, connected devices, and recent state transitions."
        actions={
          activeWorkspace ? (
            <Link
              to={`/workspaces/${activeWorkspace.id}`}
              className="inline-flex h-10 items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap"
            >
              <span>Resume {activeWorkspace.name}</span>
              <ArrowRight className="h-4 w-4" aria-hidden />
            </Link>
          ) : undefined
        }
      />

      <DemoNotice
        title={
          isSupabaseSession
            ? cloudStatus.connected && cloudStatus.schemaReady && cloudStatus.rpcReady
              ? 'Bidirectional Supabase Cloud Synchronization Active'
              : cloudStatus.connected && cloudStatus.schemaReady
                ? 'Supabase Cloud Database Active · Apply Sync RPC Migration'
                : 'Local IndexedDB Active · Supabase Cloud Setup Pending'
            : 'Local Demo Mode · Isolated IndexedDB Storage'
        }
        message={
          isSupabaseSession
            ? cloudStatus.connected && cloudStatus.schemaReady && cloudStatus.rpcReady
              ? 'Workspaces, registered devices, operation logs, conflicts, and recovery snapshots persist in IndexedDB and synchronize bidirectionally across devices via Supabase PostgreSQL RPCs and Realtime.'
              : cloudStatus.errorMessage ??
                'All workspace edits are saved locally in IndexedDB. Apply the SQL migrations in supabase/migrations/ (including 202611290003_continuum_sync_rpc.sql) to activate bidirectional cross-device sync.'
            : 'Demo Mode runs entirely in local IndexedDB and never writes to Supabase cloud tables. Sign in with a Supabase account to synchronize across laptop and mobile.'
        }
        milestoneHint={isSupabaseSession ? 'M5 Cloud Sync' : 'Demo Local'}
      />

      {/* Recovery Intelligence Summary Strip */}
      <section aria-label="Recovery intelligence metrics">
        <dl className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 sm:grid-cols-2 lg:grid-cols-4">
          <div className="bg-white p-5">
            <dt className="text-xs font-medium text-slate-500">Active Workspaces</dt>
            <dd className="mt-2 font-display text-3xl font-bold text-slate-900 tabular-nums">
              {workspaces.length}
            </dd>
            <p className="mt-1.5 text-xs text-slate-600">
              {workspaces.filter((w) => w.syncStatus === 'synced').length} synced ·{' '}
              {workspaces.filter((w) => w.syncStatus === 'pending').length} pending
            </p>
          </div>

          <div className="bg-white p-5">
            <dt className="text-xs font-medium text-slate-500">Queued Operations</dt>
            <dd className="mt-2 font-display text-3xl font-bold text-slate-900 tabular-nums">
              {pendingOps.length}
            </dd>
            <p className="mt-1.5 text-xs text-amber-700">
              {isSupabaseSession
                ? pendingOps.length === 0
                  ? 'All local edits synchronized to Supabase'
                  : 'Queued in IndexedDB for transactional cloud push'
                : 'Held in local IndexedDB outbox (Demo Mode)'}
            </p>
          </div>

          <div className="bg-white p-5">
            <dt className="text-xs font-medium text-slate-500">Recovery Checkpoints</dt>
            <dd className="mt-2 font-display text-3xl font-bold text-slate-900 tabular-nums">
              {snapshots.length}
            </dd>
            <p className="mt-1.5 text-xs text-slate-600 truncate">
              Latest: {latestSnapshot ? latestSnapshot.label : 'None yet'}
            </p>
          </div>

          <div className="bg-white p-5">
            <dt className="text-xs font-medium text-slate-500">Connected Devices</dt>
            <dd className="mt-2 font-display text-3xl font-bold text-slate-900 tabular-nums">
              {activeDevices.length}
            </dd>
            <p className="mt-1.5 text-xs text-slate-600">
              {openConflicts.length > 0
                ? `${openConflicts.length} conflict awaiting resolution`
                : 'No open conflicts'}
            </p>
          </div>
        </dl>
      </section>

      {/* Main Content Split */}
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
        {/* Recent Workspaces */}
        <section className="space-y-4 lg:col-span-8">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-slate-900">Recent Workspaces</h2>
            <Link
              to="/workspaces"
              className="text-xs font-semibold text-blue-600 hover:text-blue-700 hover:underline"
            >
              View all workspaces
            </Link>
          </div>

          {workspaces.length === 0 ? (
            <EmptyState
              icon={<FolderKanban className="h-5 w-5" aria-hidden />}
              title="No workspaces saved yet"
              description="Your isolated local IndexedDB database is initialized and ready. Create your first workspace to begin capturing notes, tasks, and workflow state."
            />
          ) : (
            <div className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white">
              {workspaces.slice(0, 4).map((ws) => {
              const pct = calculateTaskCompletionPercent(ws.data.tasks);
              const activeStep =
                ws.workflowState.steps[ws.workflowState.currentStepIndex];

              return (
                <div
                  key={ws.id}
                  className="flex flex-col gap-3 p-5 transition-colors hover:bg-slate-50/70 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                      <Link
                        to={`/workspaces/${ws.id}`}
                        className="text-sm font-semibold text-slate-900 hover:text-blue-600"
                      >
                        {ws.name}
                      </Link>
                      <span className="text-slate-300" aria-hidden>
                        ·
                      </span>
                      <StatusIndicator
                        status={ws.syncStatus}
                        pendingCount={ws.pendingOperationsCount}
                        compact
                      />
                    </div>
                    <p className="line-clamp-1 text-xs text-slate-600">{ws.description}</p>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                      <span>{ws.category}</span>
                      <span aria-hidden>·</span>
                      <span className="font-mono tabular-nums">v{ws.version}</span>
                      <span aria-hidden>·</span>
                      <span className="capitalize">Last tab: {ws.uiState.activeTab}</span>
                      <span aria-hidden>·</span>
                      <span className="tabular-nums">{pct}% tasks done</span>
                      {activeStep && (
                        <>
                          <span aria-hidden>·</span>
                          <span className="truncate max-w-[200px]">
                            Step {activeStep.order}: {activeStep.title}
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <Link
                      to={`/workspaces/${ws.id}`}
                      className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 text-xs font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap"
                    >
                      <span>Open</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden />
                    </Link>
                  </div>
                </div>
              );
            })}
            </div>
          )}

          {/* Recent Activity Feed */}
          <div className="pt-2">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-base font-semibold text-slate-900">Recent Activity</h2>
              <Link
                to="/sync"
                className="text-xs font-semibold text-blue-600 hover:text-blue-700 hover:underline"
              >
                Open sync log
              </Link>
            </div>
            <ul className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white">
              {activities.slice(0, 5).map((entry) => (
                <li key={entry.id} className="flex items-start justify-between gap-4 px-5 py-3.5">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-slate-900">{entry.title}</p>
                    <p className="mt-0.5 text-xs text-slate-600">{entry.detail}</p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="font-mono text-xs text-slate-500 tabular-nums">
                      {formatRelativeTimestamp(entry.timestamp)}
                    </p>
                    <p className="mt-0.5 text-[11px] text-slate-400">{entry.deviceName}</p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* Right Rail: Last Recovery Point, Open Conflict Alert, Connected Devices */}
        <aside className="space-y-6 lg:col-span-4">
          {/* Last Recovery Point */}
          <section className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">Last Recovery Point</h2>
              <History className="h-4 w-4 text-slate-400" aria-hidden />
            </div>
            {latestSnapshot ? (
              <div className="mt-3 space-y-2">
                <p className="text-sm font-semibold text-slate-900">{latestSnapshot.label}</p>
                <p className="text-xs leading-relaxed text-slate-600">{latestSnapshot.summary}</p>
                <p className="font-mono text-xs text-slate-500 tabular-nums">
                  {latestSnapshot.workspaceName} · v{latestSnapshot.version} ·{' '}
                  {formatRelativeTimestamp(latestSnapshot.createdAt)}
                </p>
                <div className="pt-2">
                  <Link
                    to="/recovery"
                    className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 text-xs font-medium text-slate-800 hover:bg-slate-50"
                  >
                    <span>Open Time-Travel Recovery</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden />
                  </Link>
                </div>
              </div>
            ) : (
              <p className="mt-2 text-xs text-slate-500">No recovery points captured yet.</p>
            )}
          </section>

          {/* Open Conflicts Summary */}
          {openConflicts.length > 0 && (
            <section className="rounded-xl border border-orange-200 bg-orange-50/50 p-5">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-orange-950">
                  Attention: {openConflicts.length} Open Conflict
                </h2>
                <GitCompareArrows className="h-4 w-4 text-orange-700" aria-hidden />
              </div>
              <p className="mt-2 text-xs leading-relaxed text-orange-900">
                {openConflicts[0].workspaceName} has divergent offline edits from{' '}
                {openConflicts[0].remoteDeviceName}. Review field-level diffs before syncing.
              </p>
              <div className="mt-4">
                <Link
                  to="/conflicts"
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-orange-700 px-3.5 text-xs font-medium text-white hover:bg-orange-800"
                >
                  <span>Inspect &amp; Resolve Conflict</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden />
                </Link>
              </div>
            </section>
          )}

          {/* Connected Devices */}
          <section className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">Connected Devices</h2>
              <Link
                to="/devices"
                className="text-xs font-semibold text-blue-600 hover:text-blue-700 hover:underline"
              >
                Manage
              </Link>
            </div>
            <ul className="mt-4 divide-y divide-slate-100">
              {activeDevices.map((dev) => {
                const DevIcon = DEVICE_ICONS[dev.type];
                return (
                  <li key={dev.id} className="flex items-start justify-between gap-3 py-3 first:pt-0 last:pb-0">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <DevIcon className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden />
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-slate-900">
                          {dev.name}
                          {dev.isCurrentDevice ? ' (This device)' : ''}
                        </p>
                        <p className="mt-0.5 truncate text-[11px] text-slate-500">
                          {dev.lastWorkspaceName ?? 'No workspace'} ·{' '}
                          {formatRelativeTimestamp(dev.lastActiveAt)}
                        </p>
                      </div>
                    </div>
                    <StatusIndicator status={dev.syncStatus} pendingCount={dev.pendingOps} compact />
                  </li>
                );
              })}
            </ul>
          </section>

          {/* Quick Jump to Workspace List */}
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <FolderKanban className="h-4 w-4 text-blue-600" aria-hidden />
              <span>Workspace Directory</span>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-600">
              Search, categorize, edit, or delete workspaces from the centralized directory.
            </p>
            <Link
              to="/workspaces"
              className="mt-3 inline-flex text-xs font-semibold text-blue-600 hover:text-blue-700 hover:underline"
            >
              Go to Workspace List
            </Link>
          </div>
        </aside>
      </div>
    </div>
  );
};
