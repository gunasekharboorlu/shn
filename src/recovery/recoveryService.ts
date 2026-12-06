import { SCHEMA_VERSION, type RecoverySnapshot, type WorkspaceRecord } from '../types/continuum';
import {
  applySnapshotToWorkspace,
  computeSnapshotDiff,
  createPreRestoreSnapshot,
  type SnapshotDiffItem,
} from '../utils/workspaceLogic';

export interface RestoreExecutionResult {
  restoredWorkspace: WorkspaceRecord;
  preRestoreSnapshot: RecoverySnapshot;
}

/**
 * Recovery Service Facade
 * Enforces non-destructive restoration by always creating a pre-restore snapshot
 * before applying a selected historical version.
 */
export const recoveryService = {
  compareWithCurrent(
    current: WorkspaceRecord,
    snapshot: RecoverySnapshot
  ): SnapshotDiffItem[] {
    return computeSnapshotDiff(current, snapshot);
  },

  createManualSnapshot(
    workspace: WorkspaceRecord,
    label: string,
    deviceId: string,
    deviceName: string,
    nowIso: string
  ): RecoverySnapshot {
    const cleanLabel = label.trim() || `Checkpoint v${workspace.version}`;
    return {
      id: `snap-${Date.now().toString(36)}`,
      schemaVersion: SCHEMA_VERSION,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      version: workspace.version,
      label: cleanLabel,
      trigger: 'manual',
      createdAt: nowIso,
      deviceId,
      deviceName,
      summary: `Manual recovery point captured on ${deviceName} (${workspace.data.notes.length} notes, ${workspace.data.tasks.length} tasks).`,
      statePayload: {
        name: workspace.name,
        description: workspace.description,
        category: workspace.category,
        data: structuredClone(workspace.data),
        uiState: { ...workspace.uiState },
        navigationState: { ...workspace.navigationState },
        workflowState: {
          ...workspace.workflowState,
          steps: workspace.workflowState.steps.map((s) => ({ ...s })),
        },
      },
    };
  },

  executeSafeRestore(
    current: WorkspaceRecord,
    targetSnapshot: RecoverySnapshot,
    deviceId: string,
    deviceName: string,
    nowIso: string
  ): RestoreExecutionResult {
    const preRestoreSnapshot = createPreRestoreSnapshot(
      current,
      `snap-pre-${Date.now().toString(36)}`,
      deviceId,
      deviceName,
      nowIso
    );
    const restoredWorkspace = applySnapshotToWorkspace(
      current,
      targetSnapshot,
      deviceId,
      nowIso
    );
    return { restoredWorkspace, preRestoreSnapshot };
  },
};
