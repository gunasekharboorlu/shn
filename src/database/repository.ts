import type {
  ActivityLogEntry,
  DeviceRecord,
  LocalSyncCursorState,
  PersistedUserMetadata,
  RecoverySnapshot,
  SyncConflict,
  SyncOperationRecord,
  UserProfile,
  WorkspaceRecord,
} from '../types/continuum';

export interface UserLocalBundle {
  workspaces: WorkspaceRecord[];
  snapshots: RecoverySnapshot[];
  devices: DeviceRecord[];
  conflicts: SyncConflict[];
  syncOperations: SyncOperationRecord[];
  activities: ActivityLogEntry[];
  metadata: PersistedUserMetadata | null;
  initialized: boolean;
}

export interface LocalSessionSummary {
  user: UserProfile;
  activeDeviceId: string;
  authenticatedAt: string;
}

export interface RemoteSyncBatchInput {
  deviceId: string;
  workspaces: Array<{
    record: WorkspaceRecord;
    deleted: boolean;
  }>;
  operations: SyncOperationRecord[];
  conflicts: SyncConflict[];
  devices?: DeviceRecord[];
  nextCursor: number;
  syncedAt: string;
}

export interface RemoteSyncBatchResult {
  appliedWorkspaces: number;
  deletedWorkspaces: number;
  skippedWorkspacesWithPendingLocal: string[];
  appliedOperations: number;
  appliedConflicts: number;
  cursor: LocalSyncCursorState;
}

/**
 * Persistence Repository Contract
 *
 * Milestone 1: Temporary in-memory demo state.
 * Milestone 2: Backed by DexieWorkspaceRepository (IndexedDB via Dexie.js).
 * Milestone 4: Extended with SupabaseWorkspaceRepository (PostgreSQL + RLS).
 * Milestone 5: Atomic bidirectional push acknowledgement, conflict persistence,
 *              and transactional remote batch pull + cursor commit.
 */
export interface WorkspaceRepository {
  readonly mode: 'memory-demo' | 'indexeddb-dexie' | 'cloud-synced';

  // User-scoped hydration & safe initialization
  loadUserBundle(ownerId: string): Promise<UserLocalBundle>;
  seedUserBundleIfEmpty(
    ownerId: string,
    seed: {
      workspaces: WorkspaceRecord[];
      snapshots: RecoverySnapshot[];
      devices: DeviceRecord[];
      conflicts: SyncConflict[];
      syncOperations: SyncOperationRecord[];
      activities: ActivityLogEntry[];
      metadata: PersistedUserMetadata;
    }
  ): Promise<UserLocalBundle>;

  // Core Workspace CRUD & atomic transactions
  listWorkspaces(ownerId: string): Promise<WorkspaceRecord[]>;
  getWorkspaceById(ownerId: string, id: string): Promise<WorkspaceRecord | null>;
  saveWorkspace(ownerId: string, workspace: WorkspaceRecord): Promise<void>;
  saveWorkspaceWithOperation(
    ownerId: string,
    workspace: WorkspaceRecord,
    operation?: SyncOperationRecord,
    activity?: ActivityLogEntry
  ): Promise<void>;
  deleteWorkspace(
    ownerId: string,
    workspaceId: string,
    activity?: ActivityLogEntry,
    operation?: SyncOperationRecord
  ): Promise<void>;

  // Snapshots & safe restoration
  listSnapshots(ownerId: string, workspaceId?: string): Promise<RecoverySnapshot[]>;
  saveSnapshot(
    ownerId: string,
    snapshot: RecoverySnapshot,
    activity?: ActivityLogEntry
  ): Promise<void>;
  restoreWorkspaceAtomic(
    ownerId: string,
    restoredWorkspace: WorkspaceRecord,
    preRestoreSnapshot: RecoverySnapshot | null,
    operation: SyncOperationRecord,
    activity: ActivityLogEntry
  ): Promise<void>;

  // Devices, Conflicts, Operations & Metadata
  listDevices(ownerId: string): Promise<DeviceRecord[]>;
  saveDevice(
    ownerId: string,
    device: DeviceRecord,
    snapshot?: RecoverySnapshot,
    activity?: ActivityLogEntry
  ): Promise<void>;
  listConflicts(ownerId: string): Promise<SyncConflict[]>;
  saveConflict(ownerId: string, conflict: SyncConflict): Promise<void>;
  finalizeConflictAtomic(
    ownerId: string,
    conflict: SyncConflict,
    updatedWorkspace: WorkspaceRecord | null,
    operation: SyncOperationRecord | null,
    activity: ActivityLogEntry
  ): Promise<void>;
  listOperations(ownerId: string, workspaceId?: string): Promise<SyncOperationRecord[]>;
  listPendingOperations(ownerId: string): Promise<SyncOperationRecord[]>;
  listProcessableOperations(ownerId: string): Promise<SyncOperationRecord[]>;
  appendOperation(ownerId: string, operation: SyncOperationRecord): Promise<void>;
  updateOperation(ownerId: string, operation: SyncOperationRecord): Promise<void>;
  recoverInterruptedOperations(ownerId: string): Promise<number>;

  // Milestone 5: Transactional bidirectional sync persistence
  getLocalSyncCursor(ownerId: string, deviceId: string): Promise<LocalSyncCursorState | null>;
  saveLocalSyncCursor(ownerId: string, cursor: LocalSyncCursorState): Promise<void>;
  acknowledgeOperationAtomic(
    ownerId: string,
    operation: SyncOperationRecord,
    serverWorkspace?: WorkspaceRecord | null,
    isDeleted?: boolean
  ): Promise<{
    workspace: WorkspaceRecord | null;
    remainingPendingForWorkspace: number;
  }>;
  recordConflictAtomic(
    ownerId: string,
    operation: SyncOperationRecord,
    conflict: SyncConflict
  ): Promise<void>;
  applyRemoteSyncBatch(
    ownerId: string,
    batch: RemoteSyncBatchInput
  ): Promise<RemoteSyncBatchResult>;

  // Metadata & non-secret local session profile
  saveUserMetadata(ownerId: string, metadata: PersistedUserMetadata): Promise<void>;
  getUserMetadata(ownerId: string): Promise<PersistedUserMetadata | null>;
  saveLastActiveSession(session: LocalSessionSummary): Promise<void>;
  getLastActiveSession(): Promise<LocalSessionSummary | null>;
  clearLastActiveSession(): Promise<void>;
}

export const REPOSITORY_STATUS = {
  currentMilestone: 5,
  storageEngine:
    'IndexedDB (Dexie.js · continuum_local v3) + Supabase PostgreSQL (RLS & Bidirectional RPCs)',
  offlineIndexedDbReady: true,
  pwaOfflineShellReady: true,
  supabaseAuthReady: true,
  supabaseAdapterReady: true,
  bidirectionalSyncReady: true,
  cloudDatabaseConnected: true,
} as const;
