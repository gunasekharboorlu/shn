import {
  SCHEMA_VERSION,
  type ActivityLogEntry,
  type DeviceRecord,
  type LocalSyncCursorState,
  type PersistedUserMetadata,
  type RecoverySnapshot,
  type SyncConflict,
  type SyncOperationRecord,
  type WorkspaceRecord,
} from '../types/continuum';
import {
  ContinuumDexieDB,
  getContinuumDb,
  type ScopedActivityLogEntry,
  type ScopedDeviceRecord,
  type ScopedRecoverySnapshot,
  type ScopedSyncConflict,
  type ScopedSyncOperationRecord,
} from './dexieDb';
import {
  sanitizeUserProfileForStorage,
  sanitizeWorkspaceRecord,
  stripSensitiveFields,
} from './recordSanitizer';
import type {
  LocalSessionSummary,
  RemoteSyncBatchInput,
  RemoteSyncBatchResult,
  UserLocalBundle,
  WorkspaceRepository,
} from './repository';

const GLOBAL_SESSION_KEY = 'app::lastActiveSession';

function userMetaKey(ownerId: string, name: string): string {
  return `${ownerId}::${name}`;
}

function sortByIsoDesc<T>(items: T[], selector: (item: T) => string): T[] {
  return [...items].sort((a, b) => selector(b).localeCompare(selector(a)));
}

function normalizeOperationForStorage(
  ownerId: string,
  operation: SyncOperationRecord,
  fallbackSequence = 1
): ScopedSyncOperationRecord {
  return stripSensitiveFields({
    ...operation,
    ownerId,
    userId: operation.userId ?? ownerId,
    baseVersion:
      typeof operation.baseVersion === 'number'
        ? operation.baseVersion
        : Math.max(0, operation.version - 1),
    localSequence:
      typeof operation.localSequence === 'number'
        ? operation.localSequence
        : fallbackSequence,
    createdAt: operation.createdAt ?? operation.timestamp,
    retryCount:
      typeof operation.retryCount === 'number' && Number.isFinite(operation.retryCount)
        ? Math.max(0, Math.floor(operation.retryCount))
        : 0,
    nextRetryAt: operation.nextRetryAt ?? null,
    lastAttemptAt: operation.lastAttemptAt ?? null,
    lastError: operation.lastError ?? null,
    acknowledgedAt: operation.acknowledgedAt ?? null,
    serverSequence:
      typeof operation.serverSequence === 'number' ? operation.serverSequence : null,
    conflictId: operation.conflictId ?? null,
    payload: operation.payload ?? {},
  });
}

function normalizeSnapshotForStorage(
  ownerId: string,
  snapshot: RecoverySnapshot
): ScopedRecoverySnapshot {
  return stripSensitiveFields({
    ...snapshot,
    ownerId,
    schemaVersion: snapshot.schemaVersion ?? SCHEMA_VERSION,
  });
}

/**
 * DexieWorkspaceRepository
 *
 * Implements the WorkspaceRepository contract on top of IndexedDB (`continuum_local`) via Dexie.js.
 * - Isolates all records strictly by `ownerId`.
 * - Uses atomic Dexie transactions for multi-table writes.
 * - Strips any forbidden credential/secret fields before writing.
 * - Sanitizes/upgrades outdated records safely on read.
 * - Preserves durable local operations in `continuum_local.operations` for future Supabase sync.
 */
export class DexieWorkspaceRepository implements WorkspaceRepository {
  readonly mode = 'indexeddb-dexie' as const;
  private readonly db: ContinuumDexieDB;

  constructor(db?: ContinuumDexieDB) {
    this.db = db ?? getContinuumDb();
  }

  private async ensureOpen(): Promise<void> {
    if (!this.db.isOpen()) {
      await this.db.open();
    }
  }

  async loadUserBundle(ownerId: string): Promise<UserLocalBundle> {
    await this.ensureOpen();

    const [
      rawWorkspaces,
      rawSnapshots,
      rawDevices,
      rawConflicts,
      rawOperations,
      rawActivities,
      metaRecord,
      initRecord,
    ] = await this.db.transaction(
      'r',
      [
        this.db.workspaces,
        this.db.snapshots,
        this.db.devices,
        this.db.conflicts,
        this.db.operations,
        this.db.activities,
        this.db.metadata,
      ],
      async () => {
        return Promise.all([
          this.db.workspaces.where('ownerId').equals(ownerId).toArray(),
          this.db.snapshots.where('ownerId').equals(ownerId).toArray(),
          this.db.devices.where('ownerId').equals(ownerId).toArray(),
          this.db.conflicts.where('ownerId').equals(ownerId).toArray(),
          this.db.operations.where('ownerId').equals(ownerId).toArray(),
          this.db.activities.where('ownerId').equals(ownerId).toArray(),
          this.db.metadata.get(userMetaKey(ownerId, 'userState')),
          this.db.metadata.get(userMetaKey(ownerId, 'initialized')),
        ]);
      }
    );

    const workspaces: WorkspaceRecord[] = [];
    for (const item of rawWorkspaces) {
      const sanitized = sanitizeWorkspaceRecord(item, ownerId);
      if (sanitized) {
        workspaces.push(sanitized);
      }
    }

    const metadata = (metaRecord?.value as PersistedUserMetadata | undefined) ?? null;
    const initialized = Boolean(initRecord?.value) || workspaces.length > 0;

    return {
      workspaces: sortByIsoDesc(workspaces, (w) => w.lastModifiedAt),
      snapshots: sortByIsoDesc(rawSnapshots, (s) => s.createdAt),
      devices: rawDevices,
      conflicts: sortByIsoDesc(rawConflicts, (c) => c.detectedAt),
      syncOperations: sortByIsoDesc(rawOperations, (op) => op.timestamp),
      activities: sortByIsoDesc(rawActivities, (act) => act.timestamp),
      metadata,
      initialized,
    };
  }

  async seedUserBundleIfEmpty(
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
  ): Promise<UserLocalBundle> {
    await this.ensureOpen();

    await this.db.transaction(
      'rw',
      [
        this.db.workspaces,
        this.db.snapshots,
        this.db.devices,
        this.db.conflicts,
        this.db.operations,
        this.db.activities,
        this.db.metadata,
      ],
      async () => {
        const existingInit = await this.db.metadata.get(
          userMetaKey(ownerId, 'initialized')
        );
        const existingCount = await this.db.workspaces
          .where('ownerId')
          .equals(ownerId)
          .count();

        // Safety invariant: NEVER overwrite an initialized user or saved workspaces
        if (existingInit?.value || existingCount > 0) {
          return;
        }

        const nowIso = new Date().toISOString();

        const scopedWorkspaces = seed.workspaces
          .map((ws) => sanitizeWorkspaceRecord({ ...ws, ownerId }, ownerId))
          .filter((ws): ws is WorkspaceRecord => ws !== null);

        const scopedSnapshots: ScopedRecoverySnapshot[] = seed.snapshots.map((s) =>
          normalizeSnapshotForStorage(ownerId, s)
        );
        const scopedDevices: ScopedDeviceRecord[] = seed.devices.map((d) =>
          stripSensitiveFields({ ...d, ownerId })
        );
        const scopedConflicts: ScopedSyncConflict[] = seed.conflicts.map((c) =>
          stripSensitiveFields({ ...c, ownerId })
        );
        const scopedOps: ScopedSyncOperationRecord[] = seed.syncOperations.map((o, idx) =>
          normalizeOperationForStorage(ownerId, o, idx + 1)
        );
        const scopedActivities: ScopedActivityLogEntry[] = seed.activities.map((a) =>
          stripSensitiveFields({ ...a, ownerId })
        );

        if (scopedWorkspaces.length > 0) {
          await this.db.workspaces.bulkPut(scopedWorkspaces);
        }
        if (scopedSnapshots.length > 0) {
          await this.db.snapshots.bulkPut(scopedSnapshots);
        }
        if (scopedDevices.length > 0) {
          await this.db.devices.bulkPut(scopedDevices);
        }
        if (scopedConflicts.length > 0) {
          await this.db.conflicts.bulkPut(scopedConflicts);
        }
        if (scopedOps.length > 0) {
          await this.db.operations.bulkPut(scopedOps);
        }
        if (scopedActivities.length > 0) {
          await this.db.activities.bulkPut(scopedActivities);
        }

        await this.db.metadata.bulkPut([
          {
            key: userMetaKey(ownerId, 'userState'),
            ownerId,
            updatedAt: nowIso,
            value: stripSensitiveFields({
              ...seed.metadata,
              nextLocalSequence: seed.metadata.nextLocalSequence ?? scopedOps.length + 1,
            }),
          },
          {
            key: userMetaKey(ownerId, 'initialized'),
            ownerId,
            updatedAt: nowIso,
            value: true,
          },
        ]);
      }
    );

    return this.loadUserBundle(ownerId);
  }

  async listWorkspaces(ownerId: string): Promise<WorkspaceRecord[]> {
    await this.ensureOpen();
    const records = await this.db.workspaces.where('ownerId').equals(ownerId).toArray();
    const cleaned: WorkspaceRecord[] = [];
    for (const rec of records) {
      const safe = sanitizeWorkspaceRecord(rec, ownerId);
      if (safe) cleaned.push(safe);
    }
    return sortByIsoDesc(cleaned, (w) => w.lastModifiedAt);
  }

  async getWorkspaceById(
    ownerId: string,
    id: string
  ): Promise<WorkspaceRecord | null> {
    await this.ensureOpen();
    const found = await this.db.workspaces.get(id);
    if (!found || found.ownerId !== ownerId) return null;
    return sanitizeWorkspaceRecord(found, ownerId);
  }

  async saveWorkspace(ownerId: string, workspace: WorkspaceRecord): Promise<void> {
    await this.ensureOpen();
    const sanitized = sanitizeWorkspaceRecord(
      { ...workspace, ownerId, lastLocalSaveAt: new Date().toISOString() },
      ownerId
    );
    if (!sanitized) {
      throw new Error('Cannot persist invalid workspace record.');
    }
    await this.db.workspaces.put(sanitized);
  }

  async saveWorkspaceWithOperation(
    ownerId: string,
    workspace: WorkspaceRecord,
    operation?: SyncOperationRecord,
    activity?: ActivityLogEntry
  ): Promise<void> {
    await this.ensureOpen();
    const sanitized = sanitizeWorkspaceRecord(
      { ...workspace, ownerId, lastLocalSaveAt: new Date().toISOString() },
      ownerId
    );
    if (!sanitized) {
      throw new Error('Cannot persist invalid workspace record.');
    }

    await this.db.transaction(
      'rw',
      [this.db.workspaces, this.db.operations, this.db.activities],
      async () => {
        await this.db.workspaces.put(sanitized);
        if (operation) {
          await this.db.operations.put(normalizeOperationForStorage(ownerId, operation));
        }
        if (activity) {
          await this.db.activities.put(stripSensitiveFields({ ...activity, ownerId }));
        }
      }
    );
  }

  async deleteWorkspace(
    ownerId: string,
    workspaceId: string,
    activity?: ActivityLogEntry,
    operation?: SyncOperationRecord
  ): Promise<void> {
    await this.ensureOpen();

    await this.db.transaction(
      'rw',
      [
        this.db.workspaces,
        this.db.snapshots,
        this.db.conflicts,
        this.db.operations,
        this.db.activities,
      ],
      async () => {
        const existing = await this.db.workspaces.get(workspaceId);
        if (existing && existing.ownerId !== ownerId) {
          throw new Error('Unauthorized delete attempt across user boundaries.');
        }

        await this.db.workspaces.delete(workspaceId);
        await this.db.snapshots
          .where('[ownerId+workspaceId]')
          .equals([ownerId, workspaceId])
          .delete();

        const relatedConflicts = await this.db.conflicts
          .where('ownerId')
          .equals(ownerId)
          .and((c) => c.workspaceId === workspaceId)
          .primaryKeys();
        if (relatedConflicts.length > 0) {
          await this.db.conflicts.bulkDelete(relatedConflicts);
        }

        if (operation) {
          await this.db.operations.put(normalizeOperationForStorage(ownerId, operation));
        }

        if (activity) {
          await this.db.activities.put(stripSensitiveFields({ ...activity, ownerId }));
        }
      }
    );
  }

  async listSnapshots(
    ownerId: string,
    workspaceId?: string
  ): Promise<RecoverySnapshot[]> {
    await this.ensureOpen();
    const list = workspaceId
      ? await this.db.snapshots
          .where('[ownerId+workspaceId]')
          .equals([ownerId, workspaceId])
          .toArray()
      : await this.db.snapshots.where('ownerId').equals(ownerId).toArray();
    return sortByIsoDesc(list, (s) => s.createdAt);
  }

  async saveSnapshot(
    ownerId: string,
    snapshot: RecoverySnapshot,
    activity?: ActivityLogEntry
  ): Promise<void> {
    await this.ensureOpen();
    await this.db.transaction('rw', [this.db.snapshots, this.db.activities], async () => {
      await this.db.snapshots.put(normalizeSnapshotForStorage(ownerId, snapshot));
      if (activity) {
        await this.db.activities.put(stripSensitiveFields({ ...activity, ownerId }));
      }
    });
  }

  async restoreWorkspaceAtomic(
    ownerId: string,
    restoredWorkspace: WorkspaceRecord,
    preRestoreSnapshot: RecoverySnapshot | null,
    operation: SyncOperationRecord,
    activity: ActivityLogEntry
  ): Promise<void> {
    await this.ensureOpen();
    const sanitized = sanitizeWorkspaceRecord(
      { ...restoredWorkspace, ownerId, lastLocalSaveAt: new Date().toISOString() },
      ownerId
    );
    if (!sanitized) {
      throw new Error('Cannot restore invalid workspace snapshot.');
    }

    await this.db.transaction(
      'rw',
      [this.db.workspaces, this.db.snapshots, this.db.operations, this.db.activities],
      async () => {
        await this.db.workspaces.put(sanitized);
        if (preRestoreSnapshot) {
          await this.db.snapshots.put(
            normalizeSnapshotForStorage(ownerId, preRestoreSnapshot)
          );
        }
        await this.db.operations.put(normalizeOperationForStorage(ownerId, operation));
        await this.db.activities.put(stripSensitiveFields({ ...activity, ownerId }));
      }
    );
  }

  async listDevices(ownerId: string): Promise<DeviceRecord[]> {
    await this.ensureOpen();
    return this.db.devices.where('ownerId').equals(ownerId).toArray();
  }

  async saveDevice(
    ownerId: string,
    device: DeviceRecord,
    snapshot?: RecoverySnapshot,
    activity?: ActivityLogEntry
  ): Promise<void> {
    await this.ensureOpen();
    await this.db.transaction(
      'rw',
      [this.db.devices, this.db.snapshots, this.db.activities],
      async () => {
        await this.db.devices.put(stripSensitiveFields({ ...device, ownerId }));
        if (snapshot) {
          await this.db.snapshots.put(normalizeSnapshotForStorage(ownerId, snapshot));
        }
        if (activity) {
          await this.db.activities.put(stripSensitiveFields({ ...activity, ownerId }));
        }
      }
    );
  }

  async listConflicts(ownerId: string): Promise<SyncConflict[]> {
    await this.ensureOpen();
    const list = await this.db.conflicts.where('ownerId').equals(ownerId).toArray();
    return sortByIsoDesc(list, (c) => c.detectedAt);
  }

  async saveConflict(ownerId: string, conflict: SyncConflict): Promise<void> {
    await this.ensureOpen();
    await this.db.conflicts.put(stripSensitiveFields({ ...conflict, ownerId }));
  }

  async finalizeConflictAtomic(
    ownerId: string,
    conflict: SyncConflict,
    updatedWorkspace: WorkspaceRecord | null,
    operation: SyncOperationRecord | null,
    activity: ActivityLogEntry
  ): Promise<void> {
    await this.ensureOpen();
    await this.db.transaction(
      'rw',
      [this.db.conflicts, this.db.workspaces, this.db.operations, this.db.activities],
      async () => {
        await this.db.conflicts.put(stripSensitiveFields({ ...conflict, ownerId }));
        if (updatedWorkspace) {
          const sanitized = sanitizeWorkspaceRecord(
            { ...updatedWorkspace, ownerId, lastLocalSaveAt: new Date().toISOString() },
            ownerId
          );
          if (sanitized) {
            await this.db.workspaces.put(sanitized);
          }
        }
        if (operation) {
          await this.db.operations.put(normalizeOperationForStorage(ownerId, operation));
        }
        await this.db.activities.put(stripSensitiveFields({ ...activity, ownerId }));
      }
    );
  }

  async listOperations(
    ownerId: string,
    workspaceId?: string
  ): Promise<SyncOperationRecord[]> {
    await this.ensureOpen();
    const list = workspaceId
      ? await this.db.operations
          .where('[ownerId+workspaceId]')
          .equals([ownerId, workspaceId])
          .toArray()
      : await this.db.operations.where('ownerId').equals(ownerId).toArray();
    return sortByIsoDesc(list, (op) => op.timestamp);
  }

  async listPendingOperations(ownerId: string): Promise<SyncOperationRecord[]> {
    await this.ensureOpen();
    const list = await this.db.operations
      .where('ownerId')
      .equals(ownerId)
      .and(
        (op) =>
          op.status === 'pending_local' ||
          op.status === 'queued' ||
          op.status === 'sending' ||
          op.status === 'retry_required' ||
          op.status === 'failed'
      )
      .toArray();
    return sortByIsoDesc(list, (op) => op.timestamp);
  }

  async listProcessableOperations(ownerId: string): Promise<SyncOperationRecord[]> {
    await this.ensureOpen();
    const list = await this.db.operations
      .where('ownerId')
      .equals(ownerId)
      .and((op) => op.status !== 'acknowledged' && op.status !== 'conflict')
      .toArray();
    return list.sort((a, b) => (a.localSequence ?? 0) - (b.localSequence ?? 0));
  }

  async appendOperation(
    ownerId: string,
    operation: SyncOperationRecord
  ): Promise<void> {
    await this.ensureOpen();
    await this.db.operations.put(normalizeOperationForStorage(ownerId, operation));
  }

  async updateOperation(
    ownerId: string,
    operation: SyncOperationRecord
  ): Promise<void> {
    await this.ensureOpen();
    const existing = await this.db.operations.get(operation.operationId);
    if (existing && existing.ownerId !== ownerId) {
      throw new Error('Unauthorized operation update across user boundaries.');
    }
    await this.db.operations.put(normalizeOperationForStorage(ownerId, operation));
  }

  async recoverInterruptedOperations(ownerId: string): Promise<number> {
    await this.ensureOpen();
    let recovered = 0;
    await this.db.transaction('rw', [this.db.operations], async () => {
      const stuck = await this.db.operations
        .where('[ownerId+status]')
        .equals([ownerId, 'sending'])
        .toArray();
      for (const op of stuck) {
        await this.db.operations.put({
          ...op,
          status: 'queued',
          lastError: 'Previous attempt interrupted; safely re-queued.',
        });
        recovered += 1;
      }
    });
    return recovered;
  }

  async getLocalSyncCursor(
    ownerId: string,
    deviceId: string
  ): Promise<LocalSyncCursorState | null> {
    await this.ensureOpen();
    const rec = await this.db.metadata.get(userMetaKey(ownerId, `syncCursor::${deviceId}`));
    if (!rec?.value || typeof rec.value !== 'object') return null;
    const raw = rec.value as Partial<LocalSyncCursorState>;
    return {
      deviceId: raw.deviceId ?? deviceId,
      lastServerSequence:
        typeof raw.lastServerSequence === 'number' && Number.isFinite(raw.lastServerSequence)
          ? Math.max(0, Math.floor(raw.lastServerSequence))
          : 0,
      lastSyncedAt: typeof raw.lastSyncedAt === 'string' ? raw.lastSyncedAt : null,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : rec.updatedAt,
    };
  }

  async saveLocalSyncCursor(
    ownerId: string,
    cursor: LocalSyncCursorState
  ): Promise<void> {
    await this.ensureOpen();
    const nowIso = new Date().toISOString();
    await this.db.metadata.put({
      key: userMetaKey(ownerId, `syncCursor::${cursor.deviceId}`),
      ownerId,
      updatedAt: nowIso,
      value: stripSensitiveFields({
        deviceId: cursor.deviceId,
        lastServerSequence: Math.max(0, Math.floor(cursor.lastServerSequence)),
        lastSyncedAt: cursor.lastSyncedAt,
        updatedAt: cursor.updatedAt || nowIso,
      }),
    });
  }

  async acknowledgeOperationAtomic(
    ownerId: string,
    operation: SyncOperationRecord,
    serverWorkspace: WorkspaceRecord | null = null,
    isDeleted = false
  ): Promise<{
    workspace: WorkspaceRecord | null;
    remainingPendingForWorkspace: number;
  }> {
    await this.ensureOpen();
    let resultingWorkspace: WorkspaceRecord | null = null;
    let remainingPending = 0;

    await this.db.transaction(
      'rw',
      [this.db.operations, this.db.workspaces, this.db.conflicts],
      async () => {
        const existingOp = await this.db.operations.get(operation.operationId);
        if (existingOp && existingOp.ownerId !== ownerId) {
          throw new Error('Unauthorized operation acknowledgement across user boundaries.');
        }

        await this.db.operations.put(
          normalizeOperationForStorage(ownerId, {
            ...operation,
            status: 'acknowledged',
            nextRetryAt: null,
            lastError: null,
          })
        );

        const wsOps = await this.db.operations
          .where('[ownerId+workspaceId]')
          .equals([ownerId, operation.workspaceId])
          .toArray();

        remainingPending = wsOps.filter(
          (op) => op.status !== 'acknowledged' && op.status !== 'conflict'
        ).length;

        const openConflictCount = await this.db.conflicts
          .where('ownerId')
          .equals(ownerId)
          .and((c) => c.workspaceId === operation.workspaceId && c.status === 'open')
          .count();

        const ackTime = operation.acknowledgedAt ?? new Date().toISOString();

        if (isDeleted && remainingPending === 0) {
          await this.db.workspaces.delete(operation.workspaceId);
          resultingWorkspace = null;
          return;
        }

        const existingWs = await this.db.workspaces.get(operation.workspaceId);
        if (existingWs && existingWs.ownerId !== ownerId) {
          throw new Error('Unauthorized workspace update across user boundaries.');
        }

        if (remainingPending === 0 && serverWorkspace) {
          const sanitized = sanitizeWorkspaceRecord(
            {
              ...serverWorkspace,
              ownerId,
              syncStatus: openConflictCount > 0 ? 'conflict' : 'synced',
              pendingOperationsCount: 0,
              lastSyncedAt: ackTime,
            },
            ownerId
          );
          if (sanitized) {
            await this.db.workspaces.put(sanitized);
            resultingWorkspace = sanitized;
          }
        } else if (existingWs) {
          const updatedLocal = sanitizeWorkspaceRecord(
            {
              ...existingWs,
              ownerId,
              version:
                remainingPending === 0 && typeof operation.version === 'number'
                  ? Math.max(existingWs.version, operation.version)
                  : existingWs.version,
              pendingOperationsCount: remainingPending,
              syncStatus:
                openConflictCount > 0
                  ? 'conflict'
                  : remainingPending === 0
                    ? 'synced'
                    : 'pending',
              lastSyncedAt: ackTime,
            },
            ownerId
          );
          if (updatedLocal) {
            await this.db.workspaces.put(updatedLocal);
            resultingWorkspace = updatedLocal;
          }
        }
      }
    );

    return {
      workspace: resultingWorkspace,
      remainingPendingForWorkspace: remainingPending,
    };
  }

  async recordConflictAtomic(
    ownerId: string,
    operation: SyncOperationRecord,
    conflict: SyncConflict
  ): Promise<void> {
    await this.ensureOpen();

    await this.db.transaction(
      'rw',
      [this.db.operations, this.db.conflicts, this.db.workspaces],
      async () => {
        const existingOp = await this.db.operations.get(operation.operationId);
        if (existingOp && existingOp.ownerId !== ownerId) {
          throw new Error('Unauthorized conflict update across user boundaries.');
        }

        await this.db.operations.put(
          normalizeOperationForStorage(ownerId, {
            ...operation,
            status: 'conflict',
            conflictId: conflict.id,
            nextRetryAt: null,
          })
        );

        await this.db.conflicts.put(
          stripSensitiveFields({
            ...conflict,
            ownerId,
            operationId: operation.operationId,
          })
        );

        // Preserve local workspace content untouched; only flag syncStatus = 'conflict'
        const existingWs = await this.db.workspaces.get(operation.workspaceId);
        if (existingWs && existingWs.ownerId === ownerId) {
          const flagged = sanitizeWorkspaceRecord(
            {
              ...existingWs,
              syncStatus: 'conflict',
            },
            ownerId
          );
          if (flagged) {
            await this.db.workspaces.put(flagged);
          }
        }
      }
    );
  }

  async applyRemoteSyncBatch(
    ownerId: string,
    batch: RemoteSyncBatchInput
  ): Promise<RemoteSyncBatchResult> {
    await this.ensureOpen();

    let appliedWorkspaces = 0;
    let deletedWorkspaces = 0;
    const skippedWorkspacesWithPendingLocal: string[] = [];
    let appliedOperations = 0;
    let appliedConflicts = 0;
    let savedCursor: LocalSyncCursorState = {
      deviceId: batch.deviceId,
      lastServerSequence: Math.max(0, Math.floor(batch.nextCursor)),
      lastSyncedAt: batch.syncedAt,
      updatedAt: batch.syncedAt,
    };

    await this.db.transaction(
      'rw',
      [
        this.db.workspaces,
        this.db.operations,
        this.db.conflicts,
        this.db.devices,
        this.db.metadata,
      ],
      async () => {
        // Identify workspaces that currently hold unacknowledged local changes or open conflicts
        const ownerOps = await this.db.operations.where('ownerId').equals(ownerId).toArray();
        const blockedWorkspaceIds = new Set<string>();
        const existingOpsById = new Map<string, ScopedSyncOperationRecord>();

        for (const op of ownerOps) {
          existingOpsById.set(op.operationId, op);
          if (op.status !== 'acknowledged') {
            blockedWorkspaceIds.add(op.workspaceId);
          }
        }

        // Open conflicts returned by server also protect local workspace state
        const openConflictWorkspaceIds = new Set<string>();
        for (const conflict of batch.conflicts) {
          if (conflict.status === 'open') {
            openConflictWorkspaceIds.add(conflict.workspaceId);
          }
        }

        // 1. Apply remote workspace mutations without overwriting workspaces that have unpushed local edits
        for (const item of batch.workspaces) {
          const wsId = item.record.id;
          if (blockedWorkspaceIds.has(wsId)) {
            skippedWorkspacesWithPendingLocal.push(wsId);
            continue;
          }

          const existingWs = await this.db.workspaces.get(wsId);
          if (existingWs && existingWs.ownerId !== ownerId) {
            continue;
          }

          if (item.deleted) {
            if (existingWs) {
              await this.db.workspaces.delete(wsId);
              deletedWorkspaces += 1;
            }
            continue;
          }

          const sanitized = sanitizeWorkspaceRecord(
            {
              ...item.record,
              ownerId,
              syncStatus: openConflictWorkspaceIds.has(wsId) ? 'conflict' : 'synced',
              pendingOperationsCount: 0,
              lastSyncedAt: batch.syncedAt,
            },
            ownerId
          );
          if (sanitized) {
            await this.db.workspaces.put(sanitized);
            appliedWorkspaces += 1;
          }
        }

        // 2. Store pulled operations directly as acknowledged (NEVER creating new pending local ops)
        for (const remoteOp of batch.operations) {
          const existing = existingOpsById.get(remoteOp.operationId);
          if (existing) {
            if (existing.status === 'acknowledged') {
              await this.db.operations.put(
                normalizeOperationForStorage(ownerId, {
                  ...existing,
                  serverSequence: remoteOp.serverSequence ?? existing.serverSequence ?? null,
                  acknowledgedAt: remoteOp.acknowledgedAt ?? existing.acknowledgedAt ?? batch.syncedAt,
                })
              );
            }
            continue;
          }
          await this.db.operations.put(
            normalizeOperationForStorage(ownerId, {
              ...remoteOp,
              ownerId,
              userId: ownerId,
              status: 'acknowledged',
              acknowledgedAt: remoteOp.acknowledgedAt ?? batch.syncedAt,
            })
          );
          appliedOperations += 1;
        }

        // 3. Persist server-recorded conflicts & flag affected workspaces
        for (const conflict of batch.conflicts) {
          await this.db.conflicts.put(
            stripSensitiveFields({
              ...conflict,
              ownerId,
            })
          );
          appliedConflicts += 1;

          if (conflict.status === 'open') {
            const ws = await this.db.workspaces.get(conflict.workspaceId);
            if (ws && ws.ownerId === ownerId && ws.syncStatus !== 'conflict') {
              await this.db.workspaces.put({
                ...ws,
                syncStatus: 'conflict',
              });
            }
          }
        }

        // 4. Refresh device directory if provided
        if (batch.devices && batch.devices.length > 0) {
          for (const dev of batch.devices) {
            await this.db.devices.put(stripSensitiveFields({ ...dev, ownerId }));
          }
        }

        // 5. Advance local sync cursor ONLY inside this same atomic transaction
        const cursorKey = userMetaKey(ownerId, `syncCursor::${batch.deviceId}`);
        const existingCursorRec = await this.db.metadata.get(cursorKey);
        const prevSeq =
          typeof (existingCursorRec?.value as LocalSyncCursorState | undefined)
            ?.lastServerSequence === 'number'
            ? (existingCursorRec!.value as LocalSyncCursorState).lastServerSequence
            : 0;

        savedCursor = {
          deviceId: batch.deviceId,
          lastServerSequence: Math.max(prevSeq, Math.max(0, Math.floor(batch.nextCursor))),
          lastSyncedAt: batch.syncedAt,
          updatedAt: batch.syncedAt,
        };

        await this.db.metadata.put({
          key: cursorKey,
          ownerId,
          updatedAt: batch.syncedAt,
          value: stripSensitiveFields(savedCursor),
        });
      }
    );

    return {
      appliedWorkspaces,
      deletedWorkspaces,
      skippedWorkspacesWithPendingLocal,
      appliedOperations,
      appliedConflicts,
      cursor: savedCursor,
    };
  }

  async saveUserMetadata(
    ownerId: string,
    metadata: PersistedUserMetadata
  ): Promise<void> {
    await this.ensureOpen();
    await this.db.metadata.put({
      key: userMetaKey(ownerId, 'userState'),
      ownerId,
      updatedAt: new Date().toISOString(),
      value: stripSensitiveFields(metadata),
    });
  }

  async getUserMetadata(ownerId: string): Promise<PersistedUserMetadata | null> {
    await this.ensureOpen();
    const rec = await this.db.metadata.get(userMetaKey(ownerId, 'userState'));
    return (rec?.value as PersistedUserMetadata | undefined) ?? null;
  }

  async saveLastActiveSession(session: LocalSessionSummary): Promise<void> {
    await this.ensureOpen();
    const safeSession: LocalSessionSummary = {
      user: sanitizeUserProfileForStorage(session.user),
      activeDeviceId: session.activeDeviceId,
      authenticatedAt: session.authenticatedAt,
    };
    await this.db.metadata.put({
      key: GLOBAL_SESSION_KEY,
      ownerId: safeSession.user.id,
      updatedAt: new Date().toISOString(),
      value: safeSession,
    });
  }

  async getLastActiveSession(): Promise<LocalSessionSummary | null> {
    await this.ensureOpen();
    const rec = await this.db.metadata.get(GLOBAL_SESSION_KEY);
    if (!rec?.value || typeof rec.value !== 'object') return null;
    const candidate = rec.value as Partial<LocalSessionSummary>;
    if (!candidate.user?.id || !candidate.user?.email) return null;
    return {
      user: sanitizeUserProfileForStorage(candidate.user as LocalSessionSummary['user']),
      activeDeviceId: candidate.activeDeviceId ?? 'dev-macbook-pro-16',
      authenticatedAt: candidate.authenticatedAt ?? new Date().toISOString(),
    };
  }

  async clearLastActiveSession(): Promise<void> {
    await this.ensureOpen();
    await this.db.metadata.delete(GLOBAL_SESSION_KEY);
  }
}

export const defaultWorkspaceRepository = new DexieWorkspaceRepository();
