import React, { useState } from 'react';
import { CheckCircle2, GitCompareArrows } from 'lucide-react';
import { DemoNotice } from '../components/common/DemoNotice';
import { EmptyState } from '../components/common/EmptyState';
import { PageHeader } from '../components/common/PageHeader';
import { conflictService } from '../conflicts/conflictService';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useContinuum } from '../stores/ContinuumContext';
import { formatRelativeTimestamp } from '../utils/workspaceLogic';

export const ConflictsPage: React.FC = () => {
  const { session, conflicts, chooseConflictFieldResolution, finalizeConflict } = useContinuum();
  useDocumentTitle('Conflict Resolution');
  const isSupabaseSession = session?.mode === 'supabase';

  const [customMergedInputs, setCustomMergedInputs] = useState<Record<string, string>>({});
  const [resolvedBanner, setResolvedBanner] = useState<string | null>(null);

  const openConflicts = conflicts.filter((c) => c.status === 'open');
  const resolvedConflicts = conflicts.filter((c) => c.status === 'resolved');

  return (
    <div className="space-y-6">
      <PageHeader
        title="Conflict Resolution"
        subtitle="Inspect divergent multi-device modifications field by field and choose how to reconcile them without silently overwriting user work."
      />

      <DemoNotice
        title={
          isSupabaseSession
            ? 'Server-Enforced Optimistic Concurrency & Durable Conflict Capture'
            : 'Conflict Resolution Preview · Local Demo Mode'
        }
        message={
          isSupabaseSession
            ? 'When two devices edit the same workspace version concurrently, Supabase rejects the stale base_version transactionally, records a durable sync_conflicts entry, and preserves both local and remote versions here.'
            : 'Demonstrating field-level conflict reconciliation with an isolated Demo Mode scenario. Sign in with Supabase to inspect live server-detected cross-device conflicts.'
        }
        milestoneHint={isSupabaseSession ? 'M5 Conflict Detection' : 'Demo Local'}
      />

      {resolvedBanner && (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900"
        >
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" aria-hidden />
          <span>{resolvedBanner}</span>
        </div>
      )}

      {openConflicts.length === 0 ? (
        <EmptyState
          icon={<CheckCircle2 className="h-5 w-5 text-emerald-600" aria-hidden />}
          title="All conflicts resolved"
          description="Every workspace version has a clean reconciliation path. Concurrent offline edits will appear here with field-level explanations."
        />
      ) : (
        <div className="space-y-6">
          {openConflicts.map((conflict) => {
            const ready = conflictService.canFinalize(conflict);

            return (
              <section
                key={conflict.id}
                className="overflow-hidden rounded-xl border border-slate-200 bg-white"
              >
                <div className="flex flex-col gap-4 border-b border-slate-200 bg-slate-50/70 p-6 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                      <span className="font-semibold text-orange-700">Open conflict</span>
                      <span aria-hidden>·</span>
                      <span className="font-mono tabular-nums">
                        Base v{conflict.baseVersion} → Local v{conflict.localVersion} / Remote v
                        {conflict.remoteVersion}
                      </span>
                      <span aria-hidden>·</span>
                      <span className="font-mono tabular-nums">
                        Detected {formatRelativeTimestamp(conflict.detectedAt)}
                      </span>
                    </div>
                    <h2 className="mt-1.5 text-lg font-bold text-slate-900">
                      {conflict.workspaceName}
                    </h2>
                    <p className="mt-1 text-sm text-slate-600">{conflict.summary}</p>
                  </div>

                  <button
                    type="button"
                    disabled={!ready}
                    onClick={() => {
                      const ok = finalizeConflict(conflict.id);
                      if (ok) {
                        setResolvedBanner(
                          isSupabaseSession
                            ? `Conflict in "${conflict.workspaceName}" reconciled and queued for transactional cloud synchronization.`
                            : `Conflict in "${conflict.workspaceName}" reconciled and recorded in the local IndexedDB operation log.`
                        );
                      }
                    }}
                    className="inline-flex h-10 items-center gap-2 rounded-lg bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300 whitespace-nowrap shrink-0"
                  >
                    <GitCompareArrows className="h-4 w-4" aria-hidden />
                    <span>Apply resolution</span>
                  </button>
                </div>

                <div className="divide-y divide-slate-200">
                  {conflict.fields.map((field) => {
                    const inputKey = `${conflict.id}:${field.fieldPath}`;
                    const customDraft =
                      customMergedInputs[inputKey] ?? field.mergedValue ?? field.localValue;

                    return (
                      <div key={field.fieldPath} className="p-6 space-y-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <h3 className="text-sm font-semibold text-slate-900">
                              {field.fieldLabel}
                            </h3>
                            <p className="font-mono text-xs text-slate-500">{field.fieldPath}</p>
                          </div>
                          <span
                            className={`text-xs font-semibold ${
                              field.resolution === 'unresolved'
                                ? 'text-orange-700'
                                : 'text-emerald-700'
                            }`}
                          >
                            {conflictService.describeFieldResolution(field)}
                          </span>
                        </div>

                        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
                          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
                            <p className="text-xs font-semibold text-slate-500">
                              Original Base (v{conflict.baseVersion})
                            </p>
                            <p className="mt-2 text-xs leading-relaxed text-slate-700">
                              {field.baseValue}
                            </p>
                          </div>

                          <div
                            className={`rounded-lg border p-4 ${
                              field.resolution === 'keep_local'
                                ? 'border-blue-600 bg-blue-50/40'
                                : 'border-slate-200 bg-white'
                            }`}
                          >
                            <p className="text-xs font-semibold text-slate-900">
                              {field.localDeviceName}
                            </p>
                            <p className="mt-2 text-xs leading-relaxed text-slate-700">
                              {field.localValue}
                            </p>
                          </div>

                          <div
                            className={`rounded-lg border p-4 ${
                              field.resolution === 'keep_remote'
                                ? 'border-blue-600 bg-blue-50/40'
                                : 'border-slate-200 bg-white'
                            }`}
                          >
                            <p className="text-xs font-semibold text-slate-900">
                              {field.remoteDeviceName}
                            </p>
                            <p className="mt-2 text-xs leading-relaxed text-slate-700">
                              {field.remoteValue}
                            </p>
                          </div>
                        </div>

                        {/* Resolution Decision Buttons */}
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() =>
                              chooseConflictFieldResolution(
                                conflict.id,
                                field.fieldPath,
                                'keep_local'
                              )
                            }
                            className={`h-9 rounded-lg px-3.5 text-xs font-medium transition-colors whitespace-nowrap ${
                              field.resolution === 'keep_local'
                                ? 'bg-blue-600 text-white'
                                : 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                            }`}
                          >
                            Keep {field.localDeviceName}
                          </button>

                          <button
                            type="button"
                            onClick={() =>
                              chooseConflictFieldResolution(
                                conflict.id,
                                field.fieldPath,
                                'keep_remote'
                              )
                            }
                            className={`h-9 rounded-lg px-3.5 text-xs font-medium transition-colors whitespace-nowrap ${
                              field.resolution === 'keep_remote'
                                ? 'bg-blue-600 text-white'
                                : 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                            }`}
                          >
                            Keep {field.remoteDeviceName}
                          </button>

                          <button
                            type="button"
                            onClick={() =>
                              chooseConflictFieldResolution(
                                conflict.id,
                                field.fieldPath,
                                'merged',
                                customDraft
                              )
                            }
                            className={`h-9 rounded-lg px-3.5 text-xs font-medium transition-colors whitespace-nowrap ${
                              field.resolution === 'merged'
                                ? 'bg-navy-900 text-white'
                                : 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                            }`}
                          >
                            Custom merge
                          </button>
                        </div>

                        {field.resolution === 'merged' && (
                          <div className="pt-2">
                            <label
                              htmlFor={`merge-${inputKey}`}
                              className="block text-xs font-medium text-slate-700"
                            >
                              Combined value
                            </label>
                            <textarea
                              id={`merge-${inputKey}`}
                              rows={2}
                              value={customDraft}
                              onChange={(e) => {
                                const val = e.target.value;
                                setCustomMergedInputs((prev) => ({
                                  ...prev,
                                  [inputKey]: val,
                                }));
                                chooseConflictFieldResolution(
                                  conflict.id,
                                  field.fieldPath,
                                  'merged',
                                  val
                                );
                              }}
                              className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {resolvedConflicts.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-slate-700">
            Resolved Conflicts ({resolvedConflicts.length})
          </h2>
          <ul className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white">
            {resolvedConflicts.map((conf) => (
              <li
                key={conf.id}
                className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 text-xs"
              >
                <div>
                  <span className="font-semibold text-slate-900">{conf.workspaceName}</span>
                  <span className="mx-2 text-slate-300" aria-hidden>
                    ·
                  </span>
                  <span className="text-slate-600">{conf.fields.length} fields reconciled</span>
                </div>
                <span className="font-mono text-emerald-700 tabular-nums">
                  Resolved {formatRelativeTimestamp(conf.resolvedAt ?? null)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
};
