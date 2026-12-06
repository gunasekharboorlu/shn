import Dexie, { type EntityTable } from 'dexie';
import {
  SCHEMA_VERSION,
  type ActivityLogEntry,
  type DeviceRecord,
  type LocalMetadataRecord,
  type RecoverySnapshot,
  type SyncConflict,
  type SyncOperationRecord,
  type WorkspaceRecord,
} from '../types/continuum';
import { sanitizeWorkspaceRecord } from './recordSanitizer';

export const DEFAULT_DEXIE_DB_NAME = 'continuum_local';
export const DEXIE_SCHEMA_VERSION = 3;

export interface ScopedDeviceRecord extends DeviceRecord {
  ownerId: string;
}

export interface ScopedRecoverySnapshot extends RecoverySnapshot {
  ownerId: string;
  schemaVersion: number;
}

export interface ScopedSyncConflict extends SyncConflict {
  ownerId: string;
}

export interface ScopedSyncOperationRecord extends SyncOperationRecord {
  ownerId: string;
}

export interface ScopedActivityLogEntry extends ActivityLogEntry {
  ownerId: string;
}

/**
 * CONTINUUM Local IndexedDB Schema (`continuum_local`) via Dexie.js
 *
 * Core Stores:
 *   1. workspaces
 *   2. snapshots
 *   3. devices
 *   4. operations (durable offline outbox)
 *   5. metadata
 *   (+ conflicts & activities to preserve full local history across restarts)
 *
 * Version 1: Initial core stores (workspaces, snapshots, devices, operations, metadata).
 * Version 2: Adds conflicts & activities stores, compound ownerId + localSequence indexes
 *            for strict multi-user local isolation, and upgrades legacy v1 records to
 *            SCHEMA_VERSION 2 without losing user data.
 * Version 3: Adds durable outbox retry indexes (`[ownerId+workspaceId+localSequence]`,
 *            `[ownerId+nextRetryAt]`) and initializes `retryCount`, `nextRetryAt`,
 *            `lastAttemptAt`, and `lastError` on existing operations safely.
 */
export class ContinuumDexieDB extends Dexie {
  workspaces!: EntityTable<WorkspaceRecord, 'id'>;
  snapshots!: EntityTable<ScopedRecoverySnapshot, 'id'>;
  devices!: EntityTable<ScopedDeviceRecord, 'id'>;
  operations!: EntityTable<ScopedSyncOperationRecord, 'operationId'>;
  conflicts!: EntityTable<ScopedSyncConflict, 'id'>;
  activities!: EntityTable<ScopedActivityLogEntry, 'id'>;
  metadata!: EntityTable<LocalMetadataRecord, 'key'>;

  constructor(databaseName: string = DEFAULT_DEXIE_DB_NAME) {
    super(databaseName);

    this.version(1).stores({
      workspaces: 'id, ownerId, category, syncStatus, lastModifiedAt',
      snapshots: 'id, workspaceId, createdAt',
      devices: 'id, lastActiveAt, revoked',
      operations: 'operationId, workspaceId, status, timestamp',
      metadata: 'key, ownerId, updatedAt',
    });

    this.version(2)
      .stores({
        workspaces:
          'id, ownerId, [ownerId+category], [ownerId+lastModifiedAt], syncStatus, schemaVersion',
        snapshots: 'id, ownerId, workspaceId, [ownerId+workspaceId], createdAt',
        devices: 'id, ownerId, [ownerId+revoked], lastActiveAt',
        operations:
          'operationId, ownerId, workspaceId, [ownerId+workspaceId], [ownerId+status], [ownerId+localSequence], timestamp',
        conflicts: 'id, ownerId, workspaceId, [ownerId+status]',
        activities: 'id, ownerId, workspaceId, timestamp',
        metadata: 'key, ownerId, updatedAt',
      })
      .upgrade(async (tx) => {
        const wsTable = tx.table('workspaces');
        await wsTable.toCollection().modify((record: Partial<WorkspaceRecord>) => {
          const fallbackOwner =
            typeof record.ownerId === 'string' && record.ownerId.trim()
              ? record.ownerId
              : 'usr-demo-alex-01';
          const upgraded = sanitizeWorkspaceRecord(record, fallbackOwner);
          if (upgraded) {
            Object.assign(record, upgraded, { schemaVersion: SCHEMA_VERSION });
          }
        });

        const snapTable = tx.table('snapshots');
        await snapTable
          .toCollection()
          .modify((snap: Partial<ScopedRecoverySnapshot>) => {
            if (!snap.ownerId) {
              snap.ownerId = 'usr-demo-alex-01';
            }
            if (typeof snap.schemaVersion !== 'number') {
              snap.schemaVersion = SCHEMA_VERSION;
            }
          });

        const devTable = tx.table('devices');
        await devTable.toCollection().modify((dev: Partial<ScopedDeviceRecord>) => {
          if (!dev.ownerId) {
            dev.ownerId = 'usr-demo-alex-01';
          }
        });

        const opTable = tx.table('operations');
        let seqCounter = 1;
        await opTable
          .toCollection()
          .modify((op: Partial<ScopedSyncOperationRecord>) => {
            if (!op.ownerId) {
              op.ownerId = 'usr-demo-alex-01';
            }
            if (!op.userId) {
              op.userId = op.ownerId;
            }
            if (typeof op.baseVersion !== 'number') {
              op.baseVersion = Math.max(0, (op.version ?? 1) - 1);
            }
            if (typeof op.localSequence !== 'number') {
              op.localSequence = seqCounter++;
            }
            if (!op.createdAt && op.timestamp) {
              op.createdAt = op.timestamp;
            }
            if (!op.payload) {
              op.payload = {};
            }
          });
      });

    this.version(DEXIE_SCHEMA_VERSION)
      .stores({
        workspaces:
          'id, ownerId, [ownerId+category], [ownerId+lastModifiedAt], syncStatus, schemaVersion',
        snapshots: 'id, ownerId, workspaceId, [ownerId+workspaceId], createdAt',
        devices: 'id, ownerId, [ownerId+revoked], lastActiveAt',
        operations:
          'operationId, ownerId, workspaceId, [ownerId+workspaceId], [ownerId+workspaceId+localSequence], [ownerId+status], [ownerId+localSequence], [ownerId+nextRetryAt], timestamp',
        conflicts: 'id, ownerId, workspaceId, [ownerId+status]',
        activities: 'id, ownerId, workspaceId, timestamp',
        metadata: 'key, ownerId, updatedAt',
      })
      .upgrade(async (tx) => {
        const opTable = tx.table('operations');
        await opTable
          .toCollection()
          .modify((op: Partial<ScopedSyncOperationRecord>) => {
            if (typeof op.retryCount !== 'number') {
              op.retryCount = 0;
            }
            if (op.nextRetryAt === undefined) {
              op.nextRetryAt = null;
            }
            if (op.lastAttemptAt === undefined) {
              op.lastAttemptAt = null;
            }
            if (op.lastError === undefined) {
              op.lastError = null;
            }
          });
      });
  }
}

let sharedDbInstance: ContinuumDexieDB | null = null;

export function getContinuumDb(): ContinuumDexieDB {
  if (!sharedDbInstance) {
    sharedDbInstance = new ContinuumDexieDB(DEFAULT_DEXIE_DB_NAME);
  }
  return sharedDbInstance;
}
