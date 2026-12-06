/**
 * CONTINUUM Core Domain Data Models
 * Schema Version: 2 (Milestone 2 — Zustand + Dexie/IndexedDB Local Persistence)
 * Designed for seamless local IndexedDB persistence (Milestone 2),
 * offline outbox queuing (Milestone 3), and cloud synchronization (Milestones 4–7).
 */

export const SCHEMA_VERSION = 2;

export type WorkspaceCategory =
  | 'Engineering'
  | 'Product'
  | 'Research'
  | 'Operations'
  | 'Design';

export type SyncStatus = 'synced' | 'pending' | 'conflict' | 'offline-local';

export type DeviceType = 'laptop' | 'desktop' | 'tablet' | 'mobile';

export type EditorTab = 'overview' | 'notes' | 'tasks' | 'widgets' | 'workflow';

export type TaskPriority = 'low' | 'medium' | 'high';
export type TaskStatus = 'todo' | 'in_progress' | 'done';

export type WorkflowStepStatus = 'completed' | 'active' | 'pending';

export type PersistenceStatus =
  | 'idle'
  | 'hydrating'
  | 'pending'
  | 'saving'
  | 'saved'
  | 'error';

export interface PersistenceState {
  status: PersistenceStatus;
  lastSavedAt: string | null;
  pendingWrites: number;
  errorMessage: string | null;
  hydratedForUserId: string | null;
  isHydrated: boolean;
}

export interface UserProfile {
  id: string;
  fullName: string;
  email: string;
  role: string;
  organization: string;
  avatarUrl: string;
  createdAt: string;
  isDemoAccount: boolean;
}

export interface AuthSession {
  user: UserProfile;
  sessionId: string;
  activeDeviceId: string;
  authenticatedAt: string;
  mode: 'demo-local' | 'supabase';
}

export interface WorkspaceNote {
  id: string;
  title: string;
  content: string;
  updatedAt: string;
  updatedByDeviceId: string;
}

export interface WorkspaceTask {
  id: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  assignee: string;
  dueDate: string;
  updatedAt: string;
}

export interface WorkspaceWidget {
  id: string;
  title: string;
  type: 'metric' | 'checklist' | 'handoff-summary' | 'notes-pin';
  metricValue?: string;
  metricUnit?: string;
  metricContext?: string;
  visible: boolean;
  pinnedNoteId?: string;
}

export interface WorkflowStep {
  id: string;
  order: number;
  title: string;
  description: string;
  status: WorkflowStepStatus;
  pendingAction?: string;
  completedAt?: string;
}

export interface WorkspaceUIState {
  activeTab: EditorTab;
  taskStatusFilter: 'all' | TaskStatus;
  taskPriorityFilter: 'all' | TaskPriority;
  searchQuery: string;
  selectedComponentId: string | null;
  selectedNoteId: string | null;
  sidebarCollapsed: boolean;
  scrollPosition: number;
}

export interface WorkspaceNavigationState {
  route: string;
  activeSection: EditorTab;
  lastVisitedAt: string;
}

export interface WorkspaceWorkflowState {
  workflowName: string;
  currentStepIndex: number;
  steps: WorkflowStep[];
}

export type WorkspaceFormStatus =
  | 'not_started'
  | 'in_progress'
  | 'in_review'
  | 'completed'
  | 'on_hold';

export interface WorkspaceFormData {
  title: string;
  description: string;
  notes: string;
  additionalInfo: string;
  status: WorkspaceFormStatus;
  date: string;
}

export interface WorkspaceData {
  notes: WorkspaceNote[];
  tasks: WorkspaceTask[];
  widgets: WorkspaceWidget[];
  form?: WorkspaceFormData;
}

export interface WorkspaceRecord {
  id: string;
  schemaVersion: number;
  ownerId: string;
  name: string;
  description: string;
  category: WorkspaceCategory;
  version: number;
  localRevision?: number;
  lastLocalSaveAt?: string;
  syncStatus: SyncStatus;
  pendingOperationsCount: number;
  lastModifiedAt: string;
  lastSyncedAt: string | null;
  lastActiveDeviceId: string;
  data: WorkspaceData;
  uiState: WorkspaceUIState;
  navigationState: WorkspaceNavigationState;
  workflowState: WorkspaceWorkflowState;
}

export interface DeviceRecord {
  id: string;
  ownerId?: string;
  name: string;
  type: DeviceType;
  os: string;
  browser: string;
  isCurrentDevice: boolean;
  syncStatus: SyncStatus;
  lastActiveAt: string;
  lastWorkspaceId: string | null;
  lastWorkspaceName: string | null;
  lastSection: EditorTab | null;
  pendingOps: number;
  revoked: boolean;
  revokedAt?: string | null;
}

export interface RecoverySnapshot {
  id: string;
  ownerId?: string;
  schemaVersion?: number;
  storageOrigin?: 'local' | 'cloud';
  workspaceId: string;
  workspaceName: string;
  version: number;
  label: string;
  trigger: 'auto-checkpoint' | 'manual' | 'pre-restore' | 'device-handoff';
  createdAt: string;
  deviceId: string;
  deviceName: string;
  summary: string;
  statePayload: {
    name: string;
    description: string;
    category: WorkspaceCategory;
    data: WorkspaceData;
    uiState: WorkspaceUIState;
    navigationState?: WorkspaceNavigationState;
    workflowState: WorkspaceWorkflowState;
  };
}

export interface ConflictFieldDiff {
  fieldPath: string;
  fieldLabel: string;
  baseValue: string;
  localValue: string;
  remoteValue: string;
  localDeviceName: string;
  remoteDeviceName: string;
  autoMergeable: boolean;
  resolution: 'unresolved' | 'keep_local' | 'keep_remote' | 'merged';
  mergedValue?: string;
}

export interface SyncConflict {
  id: string;
  ownerId?: string;
  operationId?: string;
  workspaceId: string;
  workspaceName: string;
  detectedAt: string;
  baseVersion: number;
  localVersion: number;
  remoteVersion: number;
  localDeviceName: string;
  remoteDeviceName: string;
  status: 'open' | 'resolved';
  summary: string;
  fields: ConflictFieldDiff[];
  resolvedAt?: string;
  remoteWorkspaceSnapshot?: WorkspaceRecord | null;
  localPayload?: Record<string, unknown> | null;
}

export type SyncOperationStatus =
  | 'pending_local'
  | 'queued'
  | 'sending'
  | 'acknowledged'
  | 'retry_required'
  | 'conflict'
  | 'failed';

export interface SyncOperationRecord {
  operationId: string;
  ownerId?: string;
  userId?: string;
  workspaceId: string;
  workspaceName: string;
  deviceId: string;
  deviceName: string;
  actionType:
    | 'WORKSPACE_CREATE'
    | 'WORKSPACE_UPDATE'
    | 'WORKSPACE_DELETE'
    | 'NOTE_UPDATE'
    | 'TASK_UPDATE'
    | 'WIDGET_UPDATE'
    | 'WORKFLOW_STEP'
    | 'UI_CONTEXT_CAPTURE'
    | 'SNAPSHOT_RESTORE'
    | 'CONFLICT_RESOLVE';
  summary: string;
  payload?: Record<string, unknown>;
  baseVersion?: number;
  localSequence?: number;
  serverSequence?: number | null;
  conflictId?: string | null;
  status: SyncOperationStatus;
  version: number;
  timestamp: string;
  createdAt?: string;
  retryCount?: number;
  nextRetryAt?: string | null;
  lastAttemptAt?: string | null;
  lastError?: string | null;
  acknowledgedAt?: string | null;
  idempotencyKey: string;
}

export type BackendAvailabilityStatus =
  | 'not_configured'
  | 'checking'
  | 'reachable'
  | 'unreachable';

export interface ConnectivityState {
  browserOnline: boolean;
  backendStatus: BackendAvailabilityStatus;
  lastCheckedAt: string | null;
  lastOnlineAt: string | null;
  lastOfflineAt: string | null;
}

export interface QueueProcessorSummary {
  isProcessing: boolean;
  backendConfigured: boolean;
  pendingCount: number;
  queuedCount: number;
  sendingCount: number;
  retryRequiredCount: number;
  conflictCount: number;
  acknowledgedCount: number;
  failedAttemptsTotal: number;
  lastAttemptAt: string | null;
  nextRetryAt: string | null;
  lastMessage: string | null;
}

export interface CloudStatusState {
  configured: boolean;
  connected: boolean;
  schemaReady: boolean;
  rpcReady: boolean;
  currentDeviceRevoked: boolean;
  lastVerifiedAt: string | null;
  errorMessage: string | null;
}

export type SyncLifecycleStatus =
  | 'idle'
  | 'local_saved'
  | 'waiting_for_connection'
  | 'syncing'
  | 'synced'
  | 'sync_failed'
  | 'conflict_detected';

export interface LocalSyncCursorState {
  deviceId: string;
  lastServerSequence: number;
  lastSyncedAt: string | null;
  updatedAt: string;
}

export interface BidirectionalSyncState {
  status: SyncLifecycleStatus;
  isPushing: boolean;
  isPulling: boolean;
  realtimeConnected: boolean;
  lastSyncedAt: string | null;
  lastPullAt: string | null;
  lastServerCursor: number;
  lastError: string | null;
  pendingOperationsCount: number;
  openConflictsCount: number;
}

export interface LocalMigrationCandidate {
  sourceOwnerId: string;
  workspaceCount: number;
  snapshotCount: number;
  operationCount: number;
  isDemoIdentity: boolean;
  workspaceNames: string[];
}

export interface LocalMigrationRecord {
  targetUserId: string;
  sourceOwnerId: string;
  importedAt: string;
  workspaceIdMap: Record<string, string>;
  importedWorkspaces: number;
  importedOperations: number;
  importedSnapshots: number;
}

export interface ActivityLogEntry {
  id: string;
  ownerId?: string;
  type: 'recovery' | 'sync' | 'workspace' | 'device' | 'conflict';
  title: string;
  detail: string;
  workspaceId?: string;
  deviceName: string;
  timestamp: string;
}

export interface UserPreferences {
  density: 'comfortable' | 'compact';
  defaultSidebarCollapsed: boolean;
  autoCaptureDebounceMs: number;
  autoSnapshotOnRestore: boolean;
  notifyOnConflicts: boolean;
  notifyOnDeviceHandoff: boolean;
  notifyOnPendingSync: boolean;
  telemetryOptIn: boolean;
  redactSensitiveFieldsInSnapshots: boolean;
  preferredHandoffDeviceId: string;
}

/**
 * Non-secret local metadata record persisted in Dexie `metadata` store.
 * Passwords, access tokens, and auth secrets must NEVER be stored here.
 */
export interface LocalMetadataRecord {
  key: string;
  ownerId: string;
  updatedAt: string;
  value: unknown;
}

export interface PersistedUserMetadata {
  activeWorkspaceId: string | null;
  lastVisitedRoute: string;
  sidebarCollapsed: boolean;
  preferences: UserPreferences;
  initializedAt: string;
  nextLocalSequence?: number;
}
