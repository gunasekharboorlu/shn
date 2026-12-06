import {
  SCHEMA_VERSION,
  type ConflictFieldDiff,
  type RecoverySnapshot,
  type SyncConflict,
  type TaskPriority,
  type TaskStatus,
  type WorkspaceCategory,
  type WorkspaceRecord,
  type WorkspaceTask,
} from '../types/continuum';

export interface WorkspaceFilterCriteria {
  query: string;
  category: 'All' | WorkspaceCategory;
  syncStatus: 'all' | 'synced' | 'pending' | 'conflict' | 'offline-local';
}

export function filterWorkspaces(
  workspaces: WorkspaceRecord[],
  criteria: WorkspaceFilterCriteria
): WorkspaceRecord[] {
  const q = criteria.query.trim().toLowerCase();
  return workspaces.filter((ws) => {
    if (criteria.category !== 'All' && ws.category !== criteria.category) {
      return false;
    }
    if (criteria.syncStatus !== 'all' && ws.syncStatus !== criteria.syncStatus) {
      return false;
    }
    if (!q) return true;
    return (
      ws.name.toLowerCase().includes(q) ||
      ws.description.toLowerCase().includes(q) ||
      ws.category.toLowerCase().includes(q)
    );
  });
}

export function filterTasks(
  tasks: WorkspaceTask[],
  statusFilter: 'all' | TaskStatus,
  priorityFilter: 'all' | TaskPriority,
  query: string
): WorkspaceTask[] {
  const q = query.trim().toLowerCase();
  return tasks.filter((task) => {
    if (statusFilter !== 'all' && task.status !== statusFilter) return false;
    if (priorityFilter !== 'all' && task.priority !== priorityFilter) return false;
    if (!q) return true;
    return (
      task.title.toLowerCase().includes(q) ||
      task.assignee.toLowerCase().includes(q)
    );
  });
}

export function createWorkspaceRecord(params: {
  id: string;
  ownerId: string;
  deviceId: string;
  name: string;
  description: string;
  category: WorkspaceCategory;
  nowIso: string;
}): WorkspaceRecord {
  const initialNoteId = `note-${params.id}-1`;
  return {
    id: params.id,
    schemaVersion: SCHEMA_VERSION,
    ownerId: params.ownerId,
    name: params.name.trim(),
    description: params.description.trim(),
    category: params.category,
    version: 1,
    localRevision: 1,
    lastLocalSaveAt: params.nowIso,
    syncStatus: 'pending',
    pendingOperationsCount: 1,
    lastModifiedAt: params.nowIso,
    lastSyncedAt: null,
    lastActiveDeviceId: params.deviceId,
    data: {
      notes: [
        {
          id: initialNoteId,
          title: 'Workspace Context Brief',
          content: `Working notes for ${params.name.trim()}. Edits made here are captured and persisted locally in IndexedDB.`,
          updatedAt: params.nowIso,
          updatedByDeviceId: params.deviceId,
        },
      ],
      tasks: [
        {
          id: `task-${params.id}-1`,
          title: 'Outline initial deliverables and owners',
          status: 'todo',
          priority: 'medium',
          assignee: 'Alex Chen',
          dueDate: '2026-12-05',
          updatedAt: params.nowIso,
        },
      ],
      widgets: [
        {
          id: `widget-${params.id}-1`,
          title: 'Completion Velocity',
          type: 'metric',
          metricValue: '0%',
          metricUnit: 'tasks done',
          metricContext: 'Updated from active task list',
          visible: true,
        },
        {
          id: `widget-${params.id}-2`,
          title: 'Workflow Stage',
          type: 'handoff-summary',
          visible: true,
        },
      ],
    },
    uiState: {
      activeTab: 'overview',
      taskStatusFilter: 'all',
      taskPriorityFilter: 'all',
      searchQuery: '',
      selectedComponentId: null,
      selectedNoteId: initialNoteId,
      sidebarCollapsed: false,
      scrollPosition: 0,
    },
    navigationState: {
      route: `/workspaces/${params.id}`,
      activeSection: 'overview',
      lastVisitedAt: params.nowIso,
    },
    workflowState: {
      workflowName: `${params.category} Delivery Flow`,
      currentStepIndex: 0,
      steps: [
        {
          id: `step-${params.id}-1`,
          order: 1,
          title: 'Scope & Context Setup',
          description: 'Capture objectives, constraints, and key stakeholders.',
          status: 'active',
          pendingAction: 'Confirm milestone scope',
        },
        {
          id: `step-${params.id}-2`,
          order: 2,
          title: 'Execution & Iteration',
          description: 'Complete primary workspace tasks and review drafts.',
          status: 'pending',
          pendingAction: 'Complete core tasks',
        },
        {
          id: `step-${params.id}-3`,
          order: 3,
          title: 'Verification & Handoff',
          description: 'Create verified snapshot before cross-device handoff.',
          status: 'pending',
          pendingAction: 'Record recovery checkpoint',
        },
      ],
    },
  };
}

export function updateWorkspaceMetadata(
  workspace: WorkspaceRecord,
  updates: {
    name: string;
    description: string;
    category: WorkspaceCategory;
  },
  deviceId: string,
  nowIso: string
): WorkspaceRecord {
  return {
    ...workspace,
    name: updates.name.trim(),
    description: updates.description.trim(),
    category: updates.category,
    version: workspace.version + 1,
    localRevision: (workspace.localRevision ?? workspace.version) + 1,
    lastLocalSaveAt: nowIso,
    syncStatus: workspace.syncStatus === 'conflict' ? 'conflict' : 'pending',
    pendingOperationsCount: workspace.pendingOperationsCount + 1,
    lastModifiedAt: nowIso,
    lastActiveDeviceId: deviceId,
  };
}

export function createPreRestoreSnapshot(
  workspace: WorkspaceRecord,
  snapshotId: string,
  deviceId: string,
  deviceName: string,
  nowIso: string
): RecoverySnapshot {
  return {
    id: snapshotId,
    schemaVersion: SCHEMA_VERSION,
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    version: workspace.version,
    label: `Pre-restore safeguard (v${workspace.version})`,
    trigger: 'pre-restore',
    createdAt: nowIso,
    deviceId,
    deviceName,
    summary: `Automatic safety capture created before restoring ${workspace.name} from an earlier version.`,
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
}

export interface SnapshotDiffItem {
  area: string;
  currentValue: string;
  snapshotValue: string;
  changed: boolean;
}

export function computeSnapshotDiff(
  current: WorkspaceRecord,
  snapshot: RecoverySnapshot
): SnapshotDiffItem[] {
  const currentDone = current.data.tasks.filter((t) => t.status === 'done').length;
  const snapDone = snapshot.statePayload.data.tasks.filter((t) => t.status === 'done').length;
  const currentStep =
    current.workflowState.steps[current.workflowState.currentStepIndex]?.title ?? 'None';
  const snapStep =
    snapshot.statePayload.workflowState.steps[
      snapshot.statePayload.workflowState.currentStepIndex
    ]?.title ?? 'None';

  const items: SnapshotDiffItem[] = [
    {
      area: 'Workspace Title',
      currentValue: current.name,
      snapshotValue: snapshot.statePayload.name,
      changed: current.name !== snapshot.statePayload.name,
    },
    {
      area: 'Category',
      currentValue: current.category,
      snapshotValue: snapshot.statePayload.category,
      changed: current.category !== snapshot.statePayload.category,
    },
    {
      area: 'Notes Count',
      currentValue: `${current.data.notes.length} notes`,
      snapshotValue: `${snapshot.statePayload.data.notes.length} notes`,
      changed:
        current.data.notes.length !== snapshot.statePayload.data.notes.length ||
        current.data.notes[0]?.content !== snapshot.statePayload.data.notes[0]?.content,
    },
    {
      area: 'Tasks Progress',
      currentValue: `${currentDone} of ${current.data.tasks.length} done`,
      snapshotValue: `${snapDone} of ${snapshot.statePayload.data.tasks.length} done`,
      changed:
        currentDone !== snapDone ||
        current.data.tasks.length !== snapshot.statePayload.data.tasks.length,
    },
    {
      area: 'Active UI Tab',
      currentValue: current.uiState.activeTab,
      snapshotValue: snapshot.statePayload.uiState.activeTab,
      changed: current.uiState.activeTab !== snapshot.statePayload.uiState.activeTab,
    },
    {
      area: 'Workflow Step',
      currentValue: currentStep,
      snapshotValue: snapStep,
      changed: currentStep !== snapStep,
    },
    {
      area: 'Scroll Offset',
      currentValue: `${current.uiState.scrollPosition}px`,
      snapshotValue: `${snapshot.statePayload.uiState.scrollPosition}px`,
      changed:
        current.uiState.scrollPosition !== snapshot.statePayload.uiState.scrollPosition,
    },
  ];

  return items;
}

export function applySnapshotToWorkspace(
  current: WorkspaceRecord,
  snapshot: RecoverySnapshot,
  deviceId: string,
  nowIso: string
): WorkspaceRecord {
  return {
    ...current,
    name: snapshot.statePayload.name,
    description: snapshot.statePayload.description,
    category: snapshot.statePayload.category,
    version: current.version + 1,
    localRevision: (current.localRevision ?? current.version) + 1,
    lastLocalSaveAt: nowIso,
    syncStatus: 'pending',
    pendingOperationsCount: current.pendingOperationsCount + 1,
    lastModifiedAt: nowIso,
    lastActiveDeviceId: deviceId,
    data: structuredClone(snapshot.statePayload.data),
    uiState: { ...snapshot.statePayload.uiState },
    navigationState: snapshot.statePayload.navigationState
      ? {
          ...snapshot.statePayload.navigationState,
          route: `/workspaces/${current.id}`,
          lastVisitedAt: nowIso,
        }
      : {
          route: `/workspaces/${current.id}`,
          activeSection: snapshot.statePayload.uiState.activeTab,
          lastVisitedAt: nowIso,
        },
    workflowState: {
      ...snapshot.statePayload.workflowState,
      steps: snapshot.statePayload.workflowState.steps.map((s) => ({ ...s })),
    },
  };
}

export function resolveConflictField(
  conflict: SyncConflict,
  fieldPath: string,
  choice: ConflictFieldDiff['resolution'],
  mergedValue?: string
): SyncConflict {
  const updatedFields = conflict.fields.map((field) =>
    field.fieldPath === fieldPath
      ? {
          ...field,
          resolution: choice,
          mergedValue: choice === 'merged' ? mergedValue ?? field.localValue : undefined,
        }
      : field
  );

  return {
    ...conflict,
    fields: updatedFields,
  };
}

export function isConflictReadyToFinalize(conflict: SyncConflict): boolean {
  return conflict.fields.every((field) => field.resolution !== 'unresolved');
}

export function calculateTaskCompletionPercent(tasks: WorkspaceTask[]): number {
  if (tasks.length === 0) return 0;
  const done = tasks.filter((t) => t.status === 'done').length;
  return Math.round((done / tasks.length) * 100);
}

export function formatRelativeTimestamp(isoString: string | null): string {
  if (!isoString) return 'Not yet synced';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return isoString;
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
