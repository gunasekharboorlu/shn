import React, { useState } from 'react';
import { CloudUpload, Loader2, X } from 'lucide-react';
import { useContinuum } from '../../stores/ContinuumContext';

/**
 * Explicit opt-in Local-to-Cloud Identity Migration Banner (Milestone 4 — Step 4).
 * Never silently merges local or demo identities into an authenticated Supabase account.
 */
export const LocalMigrationBanner: React.FC = () => {
  const {
    session,
    migrationCandidates,
    migrationDismissed,
    importLocalWorkspacesToCloud,
    dismissMigrationPrompt,
  } = useContinuum();

  const [busyOwnerId, setBusyOwnerId] = useState<string | null>(null);
  const [deleteLocalCopy, setDeleteLocalCopy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  if (
    session?.mode !== 'supabase' ||
    migrationDismissed ||
    migrationCandidates.length === 0
  ) {
    return null;
  }

  const candidate = migrationCandidates[0];
  const isBusy = busyOwnerId === candidate.sourceOwnerId;

  const handleImport = async () => {
    setBusyOwnerId(candidate.sourceOwnerId);
    setFeedback(null);
    try {
      const res = await importLocalWorkspacesToCloud(
        candidate.sourceOwnerId,
        deleteLocalCopy
      );
      if (res.alreadyImported) {
        setFeedback('These local workspaces were already imported into your cloud account.');
      } else if (res.ok) {
        const errSuffix =
          res.cloudErrors.length > 0
            ? ` (${res.cloudErrors.length} cloud write warning — local copies preserved.)`
            : '';
        setFeedback(
          `Imported ${res.importedWorkspaces.length} workspace(s), ${res.importedSnapshots.length} snapshot(s), and ${res.importedOperations.length} operation(s).${errSuffix}`
        );
      } else {
        setFeedback(res.cloudErrors[0] ?? 'Unable to import local workspaces.');
      }
    } finally {
      setBusyOwnerId(null);
    }
  };

  return (
    <div
      role="region"
      aria-label="Import local workspaces to cloud account"
      className="border-b border-blue-200 bg-blue-50/90 px-4 py-3 text-xs text-blue-950 sm:px-6 lg:px-8"
    >
      <div className="mx-auto flex max-w-[1280px] flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-2.5 min-w-0">
          <CloudUpload className="mt-0.5 h-4 w-4 shrink-0 text-blue-700" aria-hidden />
          <div className="min-w-0 space-y-1">
            <p className="font-semibold text-blue-950">
              {candidate.isDemoIdentity
                ? `Found ${candidate.workspaceCount} local Demo workspace(s) on this device`
                : `Found ${candidate.workspaceCount} prior local workspace(s) on this device`}
            </p>
            <p className="text-blue-900">
              {candidate.workspaceNames.slice(0, 3).join(', ')}
              {candidate.workspaceNames.length > 3
                ? ` +${candidate.workspaceNames.length - 3} more`
                : ''}{' '}
              ({candidate.snapshotCount} snapshot(s), {candidate.operationCount} queued op(s)).
              Confirm to import into your Supabase account with original operation IDs preserved.
            </p>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-blue-900">
              <input
                type="checkbox"
                checked={deleteLocalCopy}
                onChange={(e) => setDeleteLocalCopy(e.target.checked)}
                className="h-3.5 w-3.5 accent-blue-700"
              />
              <span>Remove original local-only copies after successful import</span>
            </label>
            {feedback && (
              <p role="status" className="font-medium text-blue-950">
                {feedback}
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleImport()}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-blue-700 px-3 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-60 whitespace-nowrap"
          >
            {isBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
            <span>{isBusy ? 'Importing...' : 'Import to cloud account'}</span>
          </button>
          <button
            type="button"
            onClick={dismissMigrationPrompt}
            aria-label="Dismiss local workspace import prompt"
            className="inline-flex h-8 items-center gap-1 rounded-lg border border-blue-300 bg-white px-2.5 text-xs font-medium text-blue-900 hover:bg-blue-100 whitespace-nowrap"
          >
            <X className="h-3.5 w-3.5" aria-hidden />
            <span>Keep separate</span>
          </button>
        </div>
      </div>
    </div>
  );
};
