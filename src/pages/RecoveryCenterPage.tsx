import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, History, RotateCcw } from 'lucide-react';
import { DemoNotice } from '../components/common/DemoNotice';
import { EmptyState } from '../components/common/EmptyState';
import { PageHeader } from '../components/common/PageHeader';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { recoveryService } from '../recovery/recoveryService';
import { useContinuum } from '../stores/ContinuumContext';
import { formatRelativeTimestamp } from '../utils/workspaceLogic';

const TRIGGER_LABELS: Record<string, string> = {
  manual: 'Manual checkpoint',
  'auto-checkpoint': 'Auto checkpoint',
  'pre-restore': 'Pre-restore safeguard',
  'device-handoff': 'Device handoff',
};

export const RecoveryCenterPage: React.FC = () => {
  const { session, cloudStatus, workspaces, snapshots, restoreSnapshot } = useContinuum();
  useDocumentTitle('Recovery Center');
  const isSupabaseSession = session?.mode === 'supabase';

  const [workspaceFilter, setWorkspaceFilter] = useState<string>('all');
  const [selectedSnapshotId, setSelectedSnapshotId] = useState<string>(
    snapshots[1]?.id ?? snapshots[0]?.id ?? ''
  );
  const [restoreFeedback, setRestoreFeedback] = useState<string | null>(null);

  const filteredSnapshots = useMemo(() => {
    if (workspaceFilter === 'all') return snapshots;
    return snapshots.filter((s) => s.workspaceId === workspaceFilter);
  }, [snapshots, workspaceFilter]);

  const selectedSnapshot =
    filteredSnapshots.find((s) => s.id === selectedSnapshotId) ??
    filteredSnapshots[0] ??
    null;

  const targetWorkspace = selectedSnapshot
    ? workspaces.find((w) => w.id === selectedSnapshot.workspaceId) ?? null
    : null;

  const diffRows = useMemo(() => {
    if (!selectedSnapshot || !targetWorkspace) return [];
    return recoveryService.compareWithCurrent(targetWorkspace, selectedSnapshot);
  }, [selectedSnapshot, targetWorkspace]);

  const handleRestore = () => {
    if (!selectedSnapshot) return;
    const ok = restoreSnapshot(selectedSnapshot.id);
    if (ok) {
      setRestoreFeedback(
        `Restored "${selectedSnapshot.workspaceName}" to "${selectedSnapshot.label}". A pre-restore safeguard snapshot of your previous state was automatically preserved in the timeline.`
      );
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Recovery Center"
        subtitle="Time-Travel Workspace: inspect recovery timeline, compare snapshot states against current context, and restore safely with automatic pre-restore backups."
      />

      <DemoNotice
        title={
          isSupabaseSession
            ? cloudStatus.connected && cloudStatus.schemaReady
              ? 'Cloud & Local Recovery Snapshots Active'
              : 'Local Recovery Snapshots Active · Cloud SQL Pending'
            : 'Local Demo Recovery Snapshots (IndexedDB)'
        }
        message={
          isSupabaseSession
            ? 'Manual checkpoints, device handoffs, and pre-restore safeguard snapshots persist locally in IndexedDB and in Supabase public.workspace_snapshots with recovery_events audit logging.'
            : 'Manual checkpoints, device-handoff captures, and pre-restore safeguard snapshots are stored locally in continuum_local.snapshots. Sign in with a Supabase account to persist cloud snapshots.'
        }
        milestoneHint={isSupabaseSession ? 'M4 Cloud Snapshots' : 'Demo Local'}
      />

      {restoreFeedback && (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900"
        >
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" aria-hidden />
          <span>{restoreFeedback}</span>
        </div>
      )}

      {/* Workspace Filter */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <label htmlFor="recovery-workspace-filter" className="text-xs font-medium text-slate-600">
            Filter timeline by workspace
          </label>
          <select
            id="recovery-workspace-filter"
            value={workspaceFilter}
            onChange={(e) => setWorkspaceFilter(e.target.value)}
            className="h-9 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 focus:border-blue-600 focus:outline-none"
          >
            <option value="all">All workspaces ({snapshots.length})</option>
            {workspaces.map((ws) => (
              <option key={ws.id} value={ws.id}>
                {ws.name}
              </option>
            ))}
          </select>
        </div>
        <span className="font-mono text-xs text-slate-500 tabular-nums">
          {filteredSnapshots.length} recovery points available
        </span>
      </div>

      {filteredSnapshots.length === 0 ? (
        <EmptyState
          icon={<History className="h-5 w-5" aria-hidden />}
          title="No snapshots found"
          description="Open any workspace editor and save a recovery checkpoint from the Context Inspector to populate the timeline."
        />
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Recovery Timeline */}
          <section className="space-y-3 lg:col-span-5">
            <h2 className="text-sm font-semibold text-slate-900">Recovery Timeline</h2>
            <ol className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white">
              {filteredSnapshots.map((snap) => {
                const isSelected = selectedSnapshot?.id === snap.id;
                return (
                  <li key={snap.id}>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedSnapshotId(snap.id);
                        setRestoreFeedback(null);
                      }}
                      className={`w-full px-4 py-4 text-left transition-colors ${
                        isSelected ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-xs font-semibold text-blue-700 tabular-nums">
                          v{snap.version}{' '}
                          <span
                            className={`ml-1 font-sans text-[11px] font-medium ${
                              snap.storageOrigin === 'cloud'
                                ? 'text-emerald-700'
                                : 'text-slate-500'
                            }`}
                          >
                            · {snap.storageOrigin === 'cloud' ? 'Cloud' : 'Local'}
                          </span>
                        </span>
                        <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                          {formatRelativeTimestamp(snap.createdAt)}
                        </span>
                      </div>
                      <p className="mt-1 text-sm font-semibold text-slate-900">{snap.label}</p>
                      <p className="mt-0.5 text-xs text-slate-600">{snap.workspaceName}</p>
                      <p className="mt-1.5 text-[11px] text-slate-500">
                        {TRIGGER_LABELS[snap.trigger] ?? snap.trigger} · {snap.deviceName}
                      </p>
                    </button>
                  </li>
                );
              })}
            </ol>
          </section>

          {/* Snapshot Preview & State Comparison */}
          <section className="lg:col-span-7">
            {selectedSnapshot && targetWorkspace ? (
              <div className="rounded-xl border border-slate-200 bg-white p-6 space-y-6">
                <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-start sm:justify-between">
                  <div>
                    <p className="text-xs font-medium text-slate-500">
                      {selectedSnapshot.workspaceName} ·{' '}
                      <span className="font-mono tabular-nums">
                        Snapshot v{selectedSnapshot.version}
                      </span>{' '}
                      ·{' '}
                      <span
                        className={
                          selectedSnapshot.storageOrigin === 'cloud'
                            ? 'font-semibold text-emerald-700'
                            : 'text-slate-600'
                        }
                      >
                        {selectedSnapshot.storageOrigin === 'cloud'
                          ? 'Cloud snapshot (Supabase)'
                          : 'Local snapshot (IndexedDB)'}
                      </span>
                    </p>
                    <h2 className="mt-1 text-lg font-bold text-slate-900">
                      {selectedSnapshot.label}
                    </h2>
                    <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                      {selectedSnapshot.summary}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={handleRestore}
                      className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 whitespace-nowrap"
                    >
                      <RotateCcw className="h-4 w-4" aria-hidden />
                      <span>Restore version</span>
                    </button>
                  </div>
                </div>

                {/* Comparison Table */}
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    Compare Snapshot vs. Current State (v{targetWorkspace.version})
                  </h3>
                  <div className="mt-3 overflow-x-auto rounded-lg border border-slate-200">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                        <tr>
                          <th className="px-4 py-2.5 font-semibold">State Area</th>
                          <th className="px-4 py-2.5 font-semibold">
                            Snapshot (v{selectedSnapshot.version})
                          </th>
                          <th className="px-4 py-2.5 font-semibold">
                            Current (v{targetWorkspace.version})
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {diffRows.map((row) => (
                          <tr
                            key={row.area}
                            className={row.changed ? 'bg-amber-50/40' : 'bg-white'}
                          >
                            <td className="px-4 py-3 font-medium text-slate-900">{row.area}</td>
                            <td className="px-4 py-3 font-mono text-slate-700">
                              {row.snapshotValue}
                            </td>
                            <td className="px-4 py-3 font-mono text-slate-700">
                              {row.currentValue}
                              {row.changed && (
                                <span className="ml-2 font-sans text-[11px] font-medium text-amber-700">
                                  Changed
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4 text-xs text-slate-500">
                  <span>
                    Pre-restore protection active: restoring saves current v
                    {targetWorkspace.version} before applying v{selectedSnapshot.version}.
                  </span>
                  <Link
                    to={`/workspaces/${targetWorkspace.id}`}
                    className="font-semibold text-blue-600 hover:underline"
                  >
                    Open workspace editor
                  </Link>
                </div>
              </div>
            ) : (
              <EmptyState
                icon={<History className="h-5 w-5" aria-hidden />}
                title="Select a snapshot"
                description="Choose a point on the timeline to preview differences and restore."
              />
            )}
          </section>
        </div>
      )}
    </div>
  );
};
