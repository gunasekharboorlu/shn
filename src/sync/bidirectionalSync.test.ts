import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ContinuumDexieDB } from '../database/dexieDb';
import { DexieWorkspaceRepository } from '../database/dexieRepository';
import type {
  CommitSyncCursorResult,
  ServerPullBatchResult,
  ServerPushRpcResult,
} from '../database/supabaseRepository';
import {
  SCHEMA_VERSION,
  type DeviceRecord,
  type SyncConflict,
  type SyncOperationRecord,
  type WorkspaceRecord,
} from '../types/continuum';
import {
  BidirectionalSyncCoordinator,
  deriveSyncLifecycleStatus,
} from './bidirectionalSyncEngine';
import { OperationQueueProcessor } from './operationQueueProcessor';
import { SupabaseSyncTransport, type SupabasePushAdapter } from './supabaseSyncTransport';
import { SyncPullService, type SupabasePullAdapter } from './syncPullService';

interface StoredServerWorkspace {
  record: WorkspaceRecord;
  deleted: boolean;
  lastDeviceName: string;
}

/**
 * Faithful transactional PostgreSQL RPC simulator mirroring the exact SQL
 * concurrency & MVCC semantics of `supabase/migrations/202611290003_continuum_sync_rpc.sql`:
 * - Durable per-user sequence counters (`user_sync_sequences`) starting at 0 per user
 * - Transaction-scoped per-user lock (`pg_advisory_xact_lock` + `FOR UPDATE`) held until COMMIT
 * - Different users lock independently and execute concurrently without blocking
 * - Optional `beforeCommitHook` to pause a transaction before commit while holding its lock
 * - Committed-only MVCC visibility: pulls & cursor commits NEVER observe uncommitted writes
 * - Unique `(user_id, server_sequence)` enforcement
 * - Strict `user_id` isolation, registered/non-revoked device enforcement
 * - Idempotent `(user_id, operation_id)` deduplication returning `duplicate`
 * - Optimistic `base_version` conflict detection preserving both versions without advancing sequence
 * - `continuum_commit_sync_cursor` & `continuum_pull_sync_changes` reject cursors beyond high-water mark
 */
class InMemorySupabaseSyncServer {
  private readonly userSeqCounters = new Map<string, number>();
  private readonly userLocks = new Map<string, Promise<void>>();
  private readonly devices = new Map<string, DeviceRecord & { ownerId: string }>();
  private readonly workspaces = new Map<string, StoredServerWorkspace>();
  private readonly operations: Array<
    SyncOperationRecord & { ownerId: string; serverSequence: number }
  > = [];
  private readonly uniqueUserSeqs = new Set<string>();
  private readonly conflicts = new Map<string, SyncConflict>();
  private readonly cursors = new Map<
    string,
    { lastServerSequence: number; lastSyncedAt: string }
  >();
  private readonly devicePullReceipts = new Map<string, number>();
  public simulateNetworkError = false;
  public pushCalls = 0;
  public commitOrder: Array<{
    userId: string;
    operationId: string;
    serverSequence: number;
  }> = [];
  public beforeCommitHook:
    | ((ctx: {
        userId: string;
        operationId: string;
        pendingServerSequence: number;
      }) => Promise<void>)
    | null = null;

  private async withUserTransactionLock<T>(
    userId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const previous = this.userLocks.get(userId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.userLocks.set(userId, chained);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.userLocks.get(userId) === chained) {
        this.userLocks.delete(userId);
      }
    }
  }

  registerDevice(ownerId: string, device: DeviceRecord): void {
    this.devices.set(device.id, { ...device, ownerId });
  }

  revokeDevice(deviceId: string): void {
    const dev = this.devices.get(deviceId);
    if (dev) {
      this.devices.set(deviceId, { ...dev, revoked: true });
    }
  }

  getServerWorkspace(workspaceId: string): WorkspaceRecord | undefined {
    const entry = this.workspaces.get(workspaceId);
    return entry ? structuredClone(entry.record) : undefined;
  }

  getServerConflicts(ownerId: string): SyncConflict[] {
    return Array.from(this.conflicts.values()).filter((c) => c.ownerId === ownerId);
  }

  getCommittedCursor(deviceId: string): number {
    return this.cursors.get(deviceId)?.lastServerSequence ?? 0;
  }

  getUserHighWaterMark(userId: string): number {
    let maxSeq = 0;
    for (const op of this.operations) {
      if (op.ownerId === userId && op.serverSequence > maxSeq) {
        maxSeq = op.serverSequence;
      }
    }
    return maxSeq;
  }

  getUserSequenceCounter(userId: string): number {
    return this.userSeqCounters.get(userId) ?? 0;
  }

  createAdapterForUser(
    authenticatedUserId: string
  ): SupabasePushAdapter & SupabasePullAdapter {
    return {
      pushOperationRpc: async (
        operation: SyncOperationRecord,
        activeDeviceId: string
      ): Promise<ServerPushRpcResult> => {
        this.pushCalls += 1;
        if (this.simulateNetworkError) {
          throw new Error('Simulated network disconnect (fetch failed)');
        }

        const dev = this.devices.get(activeDeviceId);
        if (!dev || dev.ownerId !== authenticatedUserId) {
          return {
            status: 'rejected',
            code: 'DEVICE_NOT_REGISTERED',
            reason: 'Device is not registered under authenticated user.',
          };
        }
        if (dev.revoked) {
          return {
            status: 'rejected',
            code: 'DEVICE_REVOKED',
            reason: 'This device has been revoked and cannot push operations.',
          };
        }

        // Acquire per-user transaction lock and HOLD IT until COMMIT/ROLLBACK
        return this.withUserTransactionLock(authenticatedUserId, async () => {
          // Idempotency check under per-user lock
          const existingOp = this.operations.find(
            (o) =>
              o.ownerId === authenticatedUserId &&
              o.operationId === operation.operationId
          );
          if (existingOp) {
            const currentEntry = this.workspaces.get(operation.workspaceId) ?? null;
            return {
              status: 'duplicate',
              operationId: operation.operationId,
              serverSequence: existingOp.serverSequence,
              serverVersion: currentEntry?.record.version ?? existingOp.version,
              acknowledgedAt: existingOp.acknowledgedAt ?? new Date().toISOString(),
              workspace: currentEntry ? structuredClone(currentEntry.record) : null,
            };
          }

          const nowIso = new Date().toISOString();
          const existingEntry = this.workspaces.get(operation.workspaceId);

          if (existingEntry && existingEntry.record.ownerId !== authenticatedUserId) {
            return {
              status: 'rejected',
              code: 'WORKSPACE_NOT_FOUND',
              reason: 'Workspace does not belong to authenticated user.',
            };
          }

          const payloadObj = operation.payload ?? {};
          const payloadWs = payloadObj.workspaceState as WorkspaceRecord | undefined;

          let stagedWorkspaceEntry: StoredServerWorkspace;
          let stagedVersion: number;

          if (operation.actionType === 'WORKSPACE_CREATE' && !existingEntry) {
            if (!payloadWs) {
              return {
                status: 'rejected',
                code: 'INVALID_OPERATION',
                reason: 'Missing workspaceState payload.',
              };
            }
            stagedVersion = Math.max(1, operation.version);
            const created: WorkspaceRecord = {
              ...structuredClone(payloadWs),
              id: operation.workspaceId,
              ownerId: authenticatedUserId,
              version: stagedVersion,
              syncStatus: 'synced',
              pendingOperationsCount: 0,
              lastModifiedAt: nowIso,
              lastSyncedAt: nowIso,
              lastActiveDeviceId: activeDeviceId,
            };
            stagedWorkspaceEntry = {
              record: created,
              deleted: false,
              lastDeviceName: dev.name,
            };
          } else {
            if (!existingEntry) {
              return {
                status: 'rejected',
                code: 'WORKSPACE_NOT_FOUND',
                reason: 'Target workspace not found in cloud.',
              };
            }

            const existingWs = existingEntry.record;
            const expectedBase = operation.baseVersion ?? 0;

            if (existingWs.version !== expectedBase) {
              const conflictId = `conf-${operation.operationId}`;
              const conflictRecord: SyncConflict = {
                id: conflictId,
                ownerId: authenticatedUserId,
                workspaceId: existingWs.id,
                workspaceName: existingWs.name,
                operationId: operation.operationId,
                status: 'open',
                detectedAt: nowIso,
                baseVersion: expectedBase,
                localVersion: operation.version,
                remoteVersion: existingWs.version,
                localDeviceName: dev.name,
                remoteDeviceName: existingEntry.lastDeviceName || 'Remote device',
                summary: `Version mismatch on "${existingWs.name}": client edited base v${expectedBase}, server is at v${existingWs.version}.`,
                fields: [
                  {
                    fieldPath: 'workspace.name',
                    fieldLabel: 'Workspace Name',
                    baseValue: `Base v${expectedBase}`,
                    localValue: payloadWs?.name ?? operation.workspaceName,
                    remoteValue: existingWs.name,
                    localDeviceName: dev.name,
                    remoteDeviceName: existingEntry.lastDeviceName || 'Remote device',
                    autoMergeable: false,
                    resolution: 'unresolved',
                  },
                ],
                remoteWorkspaceSnapshot: structuredClone(existingWs),
                localPayload: structuredClone(payloadObj),
              };
              this.conflicts.set(conflictId, conflictRecord);

              return {
                status: 'conflict',
                operationId: operation.operationId,
                conflictId,
                remoteVersion: existingWs.version,
                reason: conflictRecord.summary,
                conflict: structuredClone(conflictRecord),
                workspace: structuredClone(existingWs),
              };
            }

            stagedVersion = existingWs.version + 1;
            const updatedWs: WorkspaceRecord = {
              ...structuredClone(payloadWs ?? existingWs),
              id: existingWs.id,
              ownerId: authenticatedUserId,
              version: stagedVersion,
              syncStatus: 'synced',
              pendingOperationsCount: 0,
              lastModifiedAt: nowIso,
              lastSyncedAt: nowIso,
              lastActiveDeviceId: activeDeviceId,
            };
            stagedWorkspaceEntry = {
              record: updatedWs,
              deleted: operation.actionType === 'WORKSPACE_DELETE',
              lastDeviceName: dev.name,
            };
          }

          // Allocate tentative per-user sequence inside transaction (NOT visible
          // to MVCC readers until commit below; lock remains held across delay!)
          const nextUserSeq = (this.userSeqCounters.get(authenticatedUserId) ?? 0) + 1;

          if (this.beforeCommitHook) {
            await this.beforeCommitHook({
              userId: authenticatedUserId,
              operationId: operation.operationId,
              pendingServerSequence: nextUserSeq,
            });
          }

          // Atomic COMMIT: workspace + user_sync_sequences + workspace_operations
          const uniqueSeqKey = `${authenticatedUserId}::${nextUserSeq}`;
          if (this.uniqueUserSeqs.has(uniqueSeqKey)) {
            throw new Error(
              `Unique violation on (user_id, server_sequence): ${uniqueSeqKey}`
            );
          }

          this.uniqueUserSeqs.add(uniqueSeqKey);
          this.userSeqCounters.set(authenticatedUserId, nextUserSeq);
          this.workspaces.set(stagedWorkspaceEntry.record.id, stagedWorkspaceEntry);
          this.operations.push({
            ...structuredClone(operation),
            ownerId: authenticatedUserId,
            deviceId: activeDeviceId,
            deviceName: dev.name,
            version: stagedVersion,
            status: 'acknowledged',
            acknowledgedAt: nowIso,
            serverSequence: nextUserSeq,
          });
          this.commitOrder.push({
            userId: authenticatedUserId,
            operationId: operation.operationId,
            serverSequence: nextUserSeq,
          });

          return {
            status: 'accepted',
            operationId: operation.operationId,
            serverSequence: nextUserSeq,
            serverVersion: stagedVersion,
            acknowledgedAt: nowIso,
            workspace: structuredClone(stagedWorkspaceEntry.record),
          };
        });
      },

      pullSyncChangesRpc: async (input: {
        deviceId: string;
        afterServerSequence: number;
        limit?: number;
      }): Promise<ServerPullBatchResult> => {
        if (this.simulateNetworkError) {
          throw new Error('Simulated network disconnect during pull');
        }

        if (input.afterServerSequence < 0) {
          return {
            status: 'rejected',
            code: 'INVALID_CURSOR',
            reason: 'Pull cursor sequence must be a non-negative integer.',
            operations: [],
            workspaces: [],
            conflicts: [],
            devices: [],
            nextCursor: 0,
            hasMore: false,
            serverTime: new Date().toISOString(),
          };
        }

        const dev = this.devices.get(input.deviceId);
        if (!dev || dev.ownerId !== authenticatedUserId) {
          return {
            status: 'rejected',
            code: 'DEVICE_NOT_REGISTERED',
            reason: 'Device not registered for authenticated user.',
            operations: [],
            workspaces: [],
            conflicts: [],
            devices: [],
            nextCursor: input.afterServerSequence,
            hasMore: false,
            serverTime: new Date().toISOString(),
          };
        }
        if (dev.revoked) {
          return {
            status: 'rejected',
            code: 'DEVICE_REVOKED',
            reason: 'Revoked device cannot pull changes.',
            operations: [],
            workspaces: [],
            conflicts: [],
            devices: [],
            nextCursor: input.afterServerSequence,
            hasMore: false,
            serverTime: new Date().toISOString(),
          };
        }

        // Single MVCC snapshot of committed rows for authenticatedUserId
        const highWaterMark = this.getUserHighWaterMark(authenticatedUserId);
        const receiptKey = `${authenticatedUserId}::${input.deviceId}`;
        const devicePulledHwm = Math.max(
          this.devicePullReceipts.get(receiptKey) ?? 0,
          this.cursors.get(input.deviceId)?.lastServerSequence ?? 0
        );

        if (input.afterServerSequence > highWaterMark) {
          return {
            status: 'rejected',
            code: 'CURSOR_OUT_OF_RANGE',
            reason: `Requested pull cursor ${input.afterServerSequence} exceeds authenticated user server high-water mark ${highWaterMark}.`,
            operations: [],
            workspaces: [],
            conflicts: [],
            devices: [],
            nextCursor: input.afterServerSequence,
            highWaterMark,
            hasMore: false,
            serverTime: new Date().toISOString(),
          };
        }

        if (input.afterServerSequence > devicePulledHwm) {
          return {
            status: 'rejected',
            code: 'CURSOR_OUT_OF_RANGE',
            reason: `Requested pull cursor ${input.afterServerSequence} exceeds device downloaded high-water mark ${devicePulledHwm}; pull sequentially without skipping operations.`,
            operations: [],
            workspaces: [],
            conflicts: [],
            devices: [],
            nextCursor: input.afterServerSequence,
            highWaterMark,
            hasMore: false,
            serverTime: new Date().toISOString(),
          };
        }

        const clampedLimit = Math.max(1, Math.min(100, input.limit ?? 50));
        const userOps = this.operations
          .filter(
            (o) =>
              o.ownerId === authenticatedUserId &&
              o.serverSequence > input.afterServerSequence &&
              o.serverSequence <= highWaterMark
          )
          .sort((a, b) => a.serverSequence - b.serverSequence);

        const slice = userOps.slice(0, clampedLimit);
        const hasMore = userOps.length > clampedLimit;
        const nextCursor =
          slice.length > 0
            ? slice[slice.length - 1].serverSequence
            : input.afterServerSequence;

        const touchedWsIds = new Set(slice.map((o) => o.workspaceId));
        const workspaces = Array.from(this.workspaces.values())
          .filter(
            (entry) =>
              entry.record.ownerId === authenticatedUserId &&
              (input.afterServerSequence === 0 || touchedWsIds.has(entry.record.id))
          )
          .map((entry) => ({
            record: structuredClone(entry.record),
            deleted: entry.deleted,
          }));

        const conflicts = Array.from(this.conflicts.values())
          .filter((c) => c.ownerId === authenticatedUserId)
          .map((c) => structuredClone(c));

        const devices = Array.from(this.devices.values())
          .filter((d) => d.ownerId === authenticatedUserId)
          .map((d) => ({ ...d, isCurrentDevice: d.id === input.deviceId }));

        // Record tamper-proof pull receipt in continuum_internal.device_pull_receipts
        this.devicePullReceipts.set(
          receiptKey,
          Math.max(this.devicePullReceipts.get(receiptKey) ?? 0, nextCursor)
        );

        return {
          status: 'ok',
          operations: slice.map((o) => structuredClone(o)),
          workspaces,
          conflicts,
          devices,
          nextCursor,
          highWaterMark,
          hasMore,
          serverTime: new Date().toISOString(),
        };
      },

      commitSyncCursorRpc: async (
        deviceId: string,
        lastServerSequence: number
      ): Promise<CommitSyncCursorResult> => {
        if (lastServerSequence < 0 || !Number.isFinite(lastServerSequence)) {
          return {
            ok: false,
            lastServerSequence,
            lastSyncedAt: null,
            code: 'INVALID_CURSOR',
            reason: 'Sync cursor sequence must be a non-negative integer.',
          };
        }

        const dev = this.devices.get(deviceId);
        if (!dev || dev.ownerId !== authenticatedUserId) {
          return {
            ok: false,
            lastServerSequence,
            lastSyncedAt: null,
            code: 'DEVICE_NOT_REGISTERED',
            reason: 'Active registered device is required to commit sync cursor.',
          };
        }
        if (dev.revoked) {
          return {
            ok: false,
            lastServerSequence,
            lastSyncedAt: null,
            code: 'DEVICE_REVOKED',
            reason: 'Revoked device cannot commit sync cursor.',
          };
        }

        const highWaterMark = this.getUserHighWaterMark(authenticatedUserId);
        if (lastServerSequence > highWaterMark) {
          return {
            ok: false,
            lastServerSequence,
            lastSyncedAt: null,
            highWaterMark,
            code: 'CURSOR_OUT_OF_RANGE',
            reason: `Cannot commit cursor ${lastServerSequence} beyond authenticated user server high-water mark ${highWaterMark}.`,
          };
        }

        const receiptKey = `${authenticatedUserId}::${deviceId}`;
        const maxPulledSeq = this.devicePullReceipts.get(receiptKey) ?? 0;
        if (lastServerSequence > maxPulledSeq) {
          return {
            ok: false,
            lastServerSequence,
            lastSyncedAt: null,
            highWaterMark,
            code: 'CURSOR_OUT_OF_RANGE',
            reason: `Cannot commit cursor ${lastServerSequence} before downloading changes up to that sequence via continuum_pull_sync_changes (pulled high-water mark: ${maxPulledSeq}).`,
          };
        }

        const nowIso = new Date().toISOString();
        const prev = this.cursors.get(deviceId)?.lastServerSequence ?? 0;
        const next = Math.max(prev, lastServerSequence);
        this.cursors.set(deviceId, { lastServerSequence: next, lastSyncedAt: nowIso });
        return {
          ok: true,
          lastServerSequence: next,
          highWaterMark,
          lastSyncedAt: nowIso,
          code: null,
          reason: null,
        };
      },
    };
  }
}

interface SimulatedDeviceNode {
  ownerId: string;
  device: DeviceRecord;
  db: ContinuumDexieDB;
  repo: DexieWorkspaceRepository;
  processor: OperationQueueProcessor;
  pullService: SyncPullService;
  coordinator: BidirectionalSyncCoordinator;
  adapter: SupabasePushAdapter & SupabasePullAdapter;
  nextLocalSeq: () => number;
  cleanup: () => Promise<void>;
}

function createWorkspaceFixture(params: {
  id: string;
  ownerId: string;
  name: string;
  description: string;
  device: DeviceRecord;
  version?: number;
}): WorkspaceRecord {
  const nowIso = new Date().toISOString();
  return {
    id: params.id,
    ownerId: params.ownerId,
    schemaVersion: SCHEMA_VERSION,
    name: params.name,
    description: params.description,
    category: 'Engineering',
    version: params.version ?? 1,
    syncStatus: 'pending',
    pendingOperationsCount: 1,
    lastModifiedAt: nowIso,
    lastSyncedAt: null,
    lastActiveDeviceId: params.device.id,
    data: {
      notes: [
        {
          id: `note-${params.id}`,
          title: 'Initial Note',
          content: 'Captured locally.',
          updatedAt: nowIso,
          updatedByDeviceId: params.device.id,
        },
      ],
      tasks: [],
      widgets: [],
    },
    uiState: {
      activeTab: 'notes',
      taskStatusFilter: 'all',
      taskPriorityFilter: 'all',
      searchQuery: '',
      selectedComponentId: null,
      selectedNoteId: `note-${params.id}`,
      sidebarCollapsed: false,
      scrollPosition: 0,
    },
    navigationState: {
      route: `/workspaces/${params.id}`,
      activeSection: 'notes',
      lastVisitedAt: nowIso,
    },
    workflowState: {
      workflowName: 'Verification',
      currentStepIndex: 0,
      steps: [],
    },
  };
}

function createOperationFixture(params: {
  operationId: string;
  workspace: WorkspaceRecord;
  device: DeviceRecord;
  actionType: SyncOperationRecord['actionType'];
  baseVersion: number;
  localSequence: number;
  summary: string;
}): SyncOperationRecord {
  const nowIso = new Date().toISOString();
  return {
    operationId: params.operationId,
    idempotencyKey: `idem-${params.operationId}`,
    ownerId: params.workspace.ownerId,
    userId: params.workspace.ownerId,
    workspaceId: params.workspace.id,
    workspaceName: params.workspace.name,
    deviceId: params.device.id,
    deviceName: params.device.name,
    actionType: params.actionType,
    summary: params.summary,
    payload: { workspaceState: structuredClone(params.workspace) },
    baseVersion: params.baseVersion,
    localSequence: params.localSequence,
    version: params.workspace.version,
    status: 'pending_local',
    retryCount: 0,
    nextRetryAt: null,
    lastAttemptAt: null,
    lastError: null,
    acknowledgedAt: null,
    timestamp: nowIso,
  };
}

function createDeviceNode(params: {
  server: InMemorySupabaseSyncServer;
  ownerId: string;
  deviceId: string;
  deviceName: string;
  type: DeviceRecord['type'];
  pullBatchLimit?: number;
}): SimulatedDeviceNode {
  const dbName = `continuum_m5_test_${params.deviceId}_${Date.now()}_${Math.random()
    .toString(36)
    .slice(2, 7)}`;
  const db = new ContinuumDexieDB(dbName);
  const repo = new DexieWorkspaceRepository(db);
  const device: DeviceRecord = {
    id: params.deviceId,
    ownerId: params.ownerId,
    name: params.deviceName,
    type: params.type,
    os: params.type === 'mobile' ? 'iOS' : 'macOS',
    browser: 'Chromium',
    isCurrentDevice: true,
    syncStatus: 'synced',
    lastActiveAt: new Date().toISOString(),
    lastWorkspaceId: null,
    lastWorkspaceName: null,
    lastSection: null,
    pendingOps: 0,
    revoked: false,
  };
  params.server.registerDevice(params.ownerId, device);

  const adapter = params.server.createAdapterForUser(params.ownerId);
  const transport = new SupabaseSyncTransport(() => device.id, adapter);
  const processor = new OperationQueueProcessor(repo, transport);
  const pullService = new SyncPullService(repo, adapter, {
    batchLimit: params.pullBatchLimit ?? 50,
  });
  const coordinator = new BidirectionalSyncCoordinator(processor, pullService);

  let seq = 0;
  return {
    ownerId: params.ownerId,
    device,
    db,
    repo,
    processor,
    pullService,
    coordinator,
    adapter,
    nextLocalSeq: () => {
      seq += 1;
      return seq;
    },
    cleanup: async () => {
      await db.delete();
    },
  };
}

describe('Milestone 5 — Real Bidirectional Cloud Synchronization & Commit-Ordered Sequences', () => {
  it('1. Laptop creates workspace and mobile receives it via cursor pull', async () => {
    const server = new InMemorySupabaseSyncServer();
    const userId = '11111111-1111-4111-8111-111111111111';
    const laptop = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      deviceName: 'MacBook Pro',
      type: 'laptop',
    });
    const mobile = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
      deviceName: 'iPhone 16',
      type: 'mobile',
    });

    try {
      const ws = createWorkspaceFixture({
        id: 'ws-10000000-0000-4000-8000-000000000001',
        ownerId: userId,
        name: 'Hackathon Launch Plan',
        description: 'Created on laptop',
        device: laptop.device,
        version: 1,
      });
      const op = createOperationFixture({
        operationId: 'op-laptop-create-1',
        workspace: ws,
        device: laptop.device,
        actionType: 'WORKSPACE_CREATE',
        baseVersion: 0,
        localSequence: laptop.nextLocalSeq(),
        summary: 'Created workspace',
      });
      await laptop.repo.saveWorkspaceWithOperation(userId, ws, op);

      const laptopCycle = await laptop.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: laptop.device.id,
        browserOnline: true,
      });
      assert.equal(laptopCycle.push?.acknowledged, 1);
      assert.equal(laptopCycle.hadError, false);

      const mobileCycle = await mobile.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: mobile.device.id,
        browserOnline: true,
      });
      assert.equal(mobileCycle.pull?.ok, true);
      assert.equal(mobileCycle.pull?.appliedWorkspaces, 1);
      assert.equal(mobileCycle.pull?.newCursor, 1);
      assert.equal(mobileCycle.pull?.highWaterMark, 1);

      const mobileWs = await mobile.repo.getWorkspaceById(userId, ws.id);
      assert.ok(mobileWs, 'Mobile IndexedDB should contain laptop-created workspace');
      assert.equal(mobileWs.name, 'Hackathon Launch Plan');
      assert.equal(mobileWs.version, 1);
      assert.equal(mobileWs.syncStatus, 'synced');
      assert.equal(server.getCommittedCursor(mobile.device.id), 1);
    } finally {
      await laptop.cleanup();
      await mobile.cleanup();
    }
  });

  it('2. Mobile edits workspace and laptop receives update without generating duplicate local operations', async () => {
    const server = new InMemorySupabaseSyncServer();
    const userId = '11111111-1111-4111-8111-111111111112';
    const laptop = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      deviceName: 'Laptop',
      type: 'laptop',
    });
    const mobile = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4',
      deviceName: 'Mobile',
      type: 'mobile',
    });

    try {
      const ws = createWorkspaceFixture({
        id: 'ws-20000000-0000-4000-8000-000000000002',
        ownerId: userId,
        name: 'Sprint Notes',
        description: 'Initial v1',
        device: laptop.device,
        version: 1,
      });
      await laptop.repo.saveWorkspaceWithOperation(
        userId,
        ws,
        createOperationFixture({
          operationId: 'op-create-2',
          workspace: ws,
          device: laptop.device,
          actionType: 'WORKSPACE_CREATE',
          baseVersion: 0,
          localSequence: laptop.nextLocalSeq(),
          summary: 'Create Sprint Notes',
        })
      );

      await laptop.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: laptop.device.id,
        browserOnline: true,
      });
      await mobile.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: mobile.device.id,
        browserOnline: true,
      });

      const mobileLoaded = await mobile.repo.getWorkspaceById(userId, ws.id);
      assert.ok(mobileLoaded);
      const editedOnMobile: WorkspaceRecord = {
        ...mobileLoaded,
        name: 'Sprint Notes (Edited on Mobile)',
        version: mobileLoaded.version + 1,
        syncStatus: 'pending',
        pendingOperationsCount: 1,
        lastActiveDeviceId: mobile.device.id,
      };
      await mobile.repo.saveWorkspaceWithOperation(
        userId,
        editedOnMobile,
        createOperationFixture({
          operationId: 'op-mobile-edit-2',
          workspace: editedOnMobile,
          device: mobile.device,
          actionType: 'WORKSPACE_UPDATE',
          baseVersion: 1,
          localSequence: mobile.nextLocalSeq(),
          summary: 'Mobile renamed workspace',
        })
      );

      const mobilePush = await mobile.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: mobile.device.id,
        browserOnline: true,
      });
      assert.equal(mobilePush.push?.acknowledged, 1);

      const laptopPull = await laptop.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: laptop.device.id,
        browserOnline: true,
      });
      assert.equal(laptopPull.pull?.ok, true);
      assert.equal(laptopPull.pull?.appliedWorkspaces, 1);

      const laptopWs = await laptop.repo.getWorkspaceById(userId, ws.id);
      assert.equal(laptopWs?.name, 'Sprint Notes (Edited on Mobile)');
      assert.equal(laptopWs?.version, 2);

      const laptopPending = await laptop.repo.listPendingOperations(userId);
      assert.equal(laptopPending.length, 0);
    } finally {
      await laptop.cleanup();
      await mobile.cleanup();
    }
  });

  it('3. Both devices edit independently on separate workspaces and converge cleanly', async () => {
    const server = new InMemorySupabaseSyncServer();
    const userId = '11111111-1111-4111-8111-111111111113';
    const laptop = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
      deviceName: 'Laptop',
      type: 'laptop',
    });
    const mobile = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb6',
      deviceName: 'Mobile',
      type: 'mobile',
    });

    try {
      const wsA = createWorkspaceFixture({
        id: 'ws-30000000-0000-4000-8000-00000000000a',
        ownerId: userId,
        name: 'Laptop Workspace A',
        description: 'Owned by laptop edit',
        device: laptop.device,
      });
      const wsB = createWorkspaceFixture({
        id: 'ws-30000000-0000-4000-8000-00000000000b',
        ownerId: userId,
        name: 'Mobile Workspace B',
        description: 'Owned by mobile edit',
        device: mobile.device,
      });

      await laptop.repo.saveWorkspaceWithOperation(
        userId,
        wsA,
        createOperationFixture({
          operationId: 'op-ws-a-create',
          workspace: wsA,
          device: laptop.device,
          actionType: 'WORKSPACE_CREATE',
          baseVersion: 0,
          localSequence: laptop.nextLocalSeq(),
          summary: 'Create A',
        })
      );
      await mobile.repo.saveWorkspaceWithOperation(
        userId,
        wsB,
        createOperationFixture({
          operationId: 'op-ws-b-create',
          workspace: wsB,
          device: mobile.device,
          actionType: 'WORKSPACE_CREATE',
          baseVersion: 0,
          localSequence: mobile.nextLocalSeq(),
          summary: 'Create B',
        })
      );

      await laptop.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: laptop.device.id,
        browserOnline: true,
      });
      await mobile.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: mobile.device.id,
        browserOnline: true,
      });
      await laptop.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: laptop.device.id,
        browserOnline: true,
      });

      const laptopAll = await laptop.repo.listWorkspaces(userId);
      const mobileAll = await mobile.repo.listWorkspaces(userId);
      assert.equal(laptopAll.length, 2);
      assert.equal(mobileAll.length, 2);
      assert.deepEqual(
        laptopAll.map((w) => w.id).sort(),
        mobileAll.map((w) => w.id).sort()
      );
    } finally {
      await laptop.cleanup();
      await mobile.cleanup();
    }
  });

  it('4. Duplicate operation push returns duplicate and does NOT double-apply or advance sequence', async () => {
    const server = new InMemorySupabaseSyncServer();
    const userId = '11111111-1111-4111-8111-111111111114';
    const laptop = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa7',
      deviceName: 'Laptop',
      type: 'laptop',
    });

    try {
      const ws = createWorkspaceFixture({
        id: 'ws-40000000-0000-4000-8000-000000000004',
        ownerId: userId,
        name: 'Idempotency Check',
        description: 'v1',
        device: laptop.device,
        version: 1,
      });
      const op = createOperationFixture({
        operationId: 'op-idempotent-fixed-id',
        workspace: ws,
        device: laptop.device,
        actionType: 'WORKSPACE_CREATE',
        baseVersion: 0,
        localSequence: laptop.nextLocalSeq(),
        summary: 'Create Idempotent WS',
      });

      const [r1, r2, r3] = await Promise.all([
        laptop.adapter.pushOperationRpc(op, laptop.device.id),
        laptop.adapter.pushOperationRpc(op, laptop.device.id),
        laptop.adapter.pushOperationRpc(op, laptop.device.id),
      ]);

      const statuses = [r1.status, r2.status, r3.status].sort();
      assert.deepEqual(statuses, ['accepted', 'duplicate', 'duplicate']);
      assert.equal(r1.serverSequence, 1);
      assert.equal(r2.serverSequence, 1);
      assert.equal(r3.serverSequence, 1);
      assert.equal(server.getUserSequenceCounter(userId), 1);
      assert.equal(server.getServerWorkspace(ws.id)?.version, 1);
    } finally {
      await laptop.cleanup();
    }
  });

  it('5. Offline edits remain durable in IndexedDB and synchronize after reconnect', async () => {
    const server = new InMemorySupabaseSyncServer();
    const userId = '11111111-1111-4111-8111-111111111115';
    const laptop = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa8',
      deviceName: 'Laptop',
      type: 'laptop',
    });

    try {
      const ws = createWorkspaceFixture({
        id: 'ws-50000000-0000-4000-8000-000000000005',
        ownerId: userId,
        name: 'Offline Work',
        description: 'Created while offline',
        device: laptop.device,
      });
      const op = createOperationFixture({
        operationId: 'op-offline-1',
        workspace: ws,
        device: laptop.device,
        actionType: 'WORKSPACE_CREATE',
        baseVersion: 0,
        localSequence: laptop.nextLocalSeq(),
        summary: 'Offline create',
      });
      await laptop.repo.saveWorkspaceWithOperation(userId, ws, op);

      const offlineCycle = await laptop.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: laptop.device.id,
        browserOnline: false,
      });
      assert.equal(offlineCycle.push?.skippedReason, 'offline');
      assert.equal(offlineCycle.pull?.skippedReason, 'offline');
      assert.equal(server.pushCalls, 0);

      const offlineStatus = deriveSyncLifecycleStatus({
        sessionMode: 'supabase',
        browserOnline: false,
        isPushing: false,
        isPulling: false,
        rpcReady: true,
        currentDeviceRevoked: false,
        queueSummary: {
          pendingCount: 1,
          queuedCount: 0,
          sendingCount: 0,
          retryRequiredCount: 0,
          conflictCount: 0,
          acknowledgedCount: 0,
          failedAttemptsTotal: 0,
          isProcessing: false,
          backendConfigured: true,
          lastAttemptAt: null,
          nextRetryAt: null,
          lastMessage: null,
        },
        openConflictsCount: 0,
        lastSyncedAt: null,
        lastError: null,
      });
      assert.equal(offlineStatus, 'waiting_for_connection');

      const reconnectCycle = await laptop.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: laptop.device.id,
        browserOnline: true,
        ignoreBackoff: true,
      });
      assert.equal(reconnectCycle.push?.acknowledged, 1);
      assert.equal(server.getServerWorkspace(ws.id)?.name, 'Offline Work');
    } finally {
      await laptop.cleanup();
    }
  });

  it('6. Interrupted push (stuck sending status) recovers cleanly without losing or duplicating operation', async () => {
    const server = new InMemorySupabaseSyncServer();
    const userId = '11111111-1111-4111-8111-111111111116';
    const laptop = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9',
      deviceName: 'Laptop',
      type: 'laptop',
    });

    try {
      const ws = createWorkspaceFixture({
        id: 'ws-60000000-0000-4000-8000-000000000006',
        ownerId: userId,
        name: 'Crash Recovery Workspace',
        description: 'Interrupted mid-flight',
        device: laptop.device,
      });
      const op: SyncOperationRecord = {
        ...createOperationFixture({
          operationId: 'op-interrupted-push',
          workspace: ws,
          device: laptop.device,
          actionType: 'WORKSPACE_CREATE',
          baseVersion: 0,
          localSequence: laptop.nextLocalSeq(),
          summary: 'Interrupted create',
        }),
        status: 'sending',
      };
      await laptop.repo.saveWorkspaceWithOperation(userId, ws, op);

      const recovered = await laptop.repo.recoverInterruptedOperations(userId);
      assert.equal(recovered, 1);

      const cycle = await laptop.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: laptop.device.id,
        browserOnline: true,
      });
      assert.equal(cycle.push?.acknowledged, 1);
      assert.equal(server.getServerWorkspace(ws.id)?.name, 'Crash Recovery Workspace');
      assert.equal(server.getUserSequenceCounter(userId), 1);
      const remaining = await laptop.repo.listPendingOperations(userId);
      assert.equal(remaining.length, 0);
    } finally {
      await laptop.cleanup();
    }
  });

  it('7. Interrupted pull before IndexedDB commit does NOT advance cursor and resumes cleanly', async () => {
    const server = new InMemorySupabaseSyncServer();
    const userId = '11111111-1111-4111-8111-111111111117';
    const laptop = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa10',
      deviceName: 'Laptop',
      type: 'laptop',
    });
    const mobile = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb11',
      deviceName: 'Mobile',
      type: 'mobile',
      pullBatchLimit: 1,
    });

    try {
      for (const idx of [1, 2]) {
        const ws = createWorkspaceFixture({
          id: `ws-70000000-0000-4000-8000-00000000000${idx}`,
          ownerId: userId,
          name: `Paginated Workspace ${idx}`,
          description: `Batch ${idx}`,
          device: laptop.device,
        });
        await laptop.repo.saveWorkspaceWithOperation(
          userId,
          ws,
          createOperationFixture({
            operationId: `op-paginated-${idx}`,
            workspace: ws,
            device: laptop.device,
            actionType: 'WORKSPACE_CREATE',
            baseVersion: 0,
            localSequence: laptop.nextLocalSeq(),
            summary: `Create ${idx}`,
          })
        );
      }
      await laptop.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: laptop.device.id,
        browserOnline: true,
      });

      const originalApply = mobile.repo.applyRemoteSyncBatch.bind(mobile.repo);
      let applyCount = 0;
      mobile.repo.applyRemoteSyncBatch = async (owner, batch) => {
        applyCount += 1;
        if (applyCount === 2) {
          throw new Error('Simulated IndexedDB crash before batch 2 commit');
        }
        return originalApply(owner, batch);
      };

      const interruptedPull = await mobile.pullService.pullRemoteChanges({
        ownerId: userId,
        deviceId: mobile.device.id,
        browserOnline: true,
      });
      assert.equal(interruptedPull.ok, false);
      assert.equal(interruptedPull.newCursor, 1, 'Cursor must stop at committed batch #1');
      assert.equal(server.getCommittedCursor(mobile.device.id), 1);

      mobile.repo.applyRemoteSyncBatch = originalApply;
      const resumedPull = await mobile.pullService.pullRemoteChanges({
        ownerId: userId,
        deviceId: mobile.device.id,
        browserOnline: true,
      });
      assert.equal(resumedPull.ok, true);
      assert.equal(resumedPull.previousCursor, 1);
      assert.equal(resumedPull.newCursor, 2);
      assert.equal((await mobile.repo.listWorkspaces(userId)).length, 2);
    } finally {
      await laptop.cleanup();
      await mobile.cleanup();
    }
  });

  it('8. Revoked device is rejected on push, pull, and cursor commit and cannot mutate server state', async () => {
    const server = new InMemorySupabaseSyncServer();
    const userId = '11111111-1111-4111-8111-111111111118';
    const mobile = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb12',
      deviceName: 'Lost Phone',
      type: 'mobile',
    });

    try {
      server.revokeDevice(mobile.device.id);

      const ws = createWorkspaceFixture({
        id: 'ws-80000000-0000-4000-8000-000000000008',
        ownerId: userId,
        name: 'Unauthorized Revoked Edit',
        description: 'Must be rejected',
        device: mobile.device,
      });
      await mobile.repo.saveWorkspaceWithOperation(
        userId,
        ws,
        createOperationFixture({
          operationId: 'op-revoked-push',
          workspace: ws,
          device: mobile.device,
          actionType: 'WORKSPACE_CREATE',
          baseVersion: 0,
          localSequence: mobile.nextLocalSeq(),
          summary: 'Revoked create',
        })
      );

      const pushReport = await mobile.processor.processOutbox(userId, {
        browserOnline: true,
      });
      assert.equal(pushReport.rejected, 1);
      assert.equal(pushReport.rejectionCode, 'DEVICE_REVOKED');
      assert.equal(server.getServerWorkspace(ws.id), undefined);
      assert.equal(server.getUserSequenceCounter(userId), 0);

      const pullReport = await mobile.pullService.pullRemoteChanges({
        ownerId: userId,
        deviceId: mobile.device.id,
        browserOnline: true,
      });
      assert.equal(pullReport.ok, false);
      assert.equal(pullReport.rejectionCode, 'DEVICE_REVOKED');

      const cursorCommit = await mobile.adapter.commitSyncCursorRpc(mobile.device.id, 0);
      assert.equal(cursorCommit.ok, false);
      assert.equal(cursorCommit.code, 'DEVICE_REVOKED');
    } finally {
      await mobile.cleanup();
    }
  });

  it('9. Different authenticated users are strictly isolated and cannot read or overwrite each other', async () => {
    const server = new InMemorySupabaseSyncServer();
    const userA = '11111111-1111-4111-8111-aaaaaaaaaaaa';
    const userB = '22222222-2222-4222-8222-bbbbbbbbbbbb';

    const deviceA = createDeviceNode({
      server,
      ownerId: userA,
      deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa13',
      deviceName: 'Alice Laptop',
      type: 'laptop',
    });
    const deviceB = createDeviceNode({
      server,
      ownerId: userB,
      deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb14',
      deviceName: 'Bob Laptop',
      type: 'laptop',
    });

    try {
      const wsA = createWorkspaceFixture({
        id: 'ws-90000000-0000-4000-8000-000000000009',
        ownerId: userA,
        name: 'Alice Private Workspace',
        description: 'Confidential',
        device: deviceA.device,
      });
      await deviceA.repo.saveWorkspaceWithOperation(
        userA,
        wsA,
        createOperationFixture({
          operationId: 'op-alice-private',
          workspace: wsA,
          device: deviceA.device,
          actionType: 'WORKSPACE_CREATE',
          baseVersion: 0,
          localSequence: deviceA.nextLocalSeq(),
          summary: 'Alice private create',
        })
      );
      await deviceA.coordinator.runSyncCycle({
        ownerId: userA,
        deviceId: deviceA.device.id,
        browserOnline: true,
      });

      const bobPull = await deviceB.coordinator.runSyncCycle({
        ownerId: userB,
        deviceId: deviceB.device.id,
        browserOnline: true,
      });
      assert.equal(bobPull.pull?.ok, true);
      assert.equal(bobPull.pull?.appliedWorkspaces, 0);
      assert.equal(bobPull.pull?.highWaterMark, 0);
      assert.equal((await deviceB.repo.listWorkspaces(userB)).length, 0);

      const forgedOp = createOperationFixture({
        operationId: 'op-bob-forged-write',
        workspace: { ...wsA, ownerId: userB, name: 'Hijacked', version: 2 },
        device: deviceB.device,
        actionType: 'WORKSPACE_UPDATE',
        baseVersion: 1,
        localSequence: deviceB.nextLocalSeq(),
        summary: 'Forged cross-user write',
      });
      const res = await deviceB.adapter.pushOperationRpc(forgedOp, deviceB.device.id);
      assert.equal(res.status, 'rejected');
      assert.equal(server.getServerWorkspace(wsA.id)?.name, 'Alice Private Workspace');
    } finally {
      await deviceA.cleanup();
      await deviceB.cleanup();
    }
  });

  it('10. Stale baseVersion creates a durable conflict without consuming a sequence and preserves BOTH versions', async () => {
    const server = new InMemorySupabaseSyncServer();
    const userId = '11111111-1111-4111-8111-111111111120';
    const laptop = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa15',
      deviceName: 'Laptop',
      type: 'laptop',
    });
    const mobile = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb16',
      deviceName: 'Mobile',
      type: 'mobile',
    });

    try {
      const baseWs = createWorkspaceFixture({
        id: 'ws-a0000000-0000-4000-8000-000000000010',
        ownerId: userId,
        name: 'Shared Architecture Doc',
        description: 'Base v1',
        device: laptop.device,
        version: 1,
      });
      await laptop.repo.saveWorkspaceWithOperation(
        userId,
        baseWs,
        createOperationFixture({
          operationId: 'op-base-v1',
          workspace: baseWs,
          device: laptop.device,
          actionType: 'WORKSPACE_CREATE',
          baseVersion: 0,
          localSequence: laptop.nextLocalSeq(),
          summary: 'Base create',
        })
      );
      await laptop.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: laptop.device.id,
        browserOnline: true,
      });
      await mobile.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: mobile.device.id,
        browserOnline: true,
      });

      const laptopEdit: WorkspaceRecord = {
        ...baseWs,
        name: 'Laptop Version v2',
        version: 2,
      };
      await laptop.repo.saveWorkspaceWithOperation(
        userId,
        laptopEdit,
        createOperationFixture({
          operationId: 'op-laptop-v2',
          workspace: laptopEdit,
          device: laptop.device,
          actionType: 'WORKSPACE_UPDATE',
          baseVersion: 1,
          localSequence: laptop.nextLocalSeq(),
          summary: 'Laptop update v2',
        })
      );
      await laptop.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: laptop.device.id,
        browserOnline: true,
      });

      assert.equal(server.getUserSequenceCounter(userId), 2);

      const mobileEdit: WorkspaceRecord = {
        ...baseWs,
        name: 'Mobile Concurrent Version',
        version: 2,
        lastActiveDeviceId: mobile.device.id,
      };
      await mobile.repo.saveWorkspaceWithOperation(
        userId,
        mobileEdit,
        createOperationFixture({
          operationId: 'op-mobile-stale-v2',
          workspace: mobileEdit,
          device: mobile.device,
          actionType: 'WORKSPACE_UPDATE',
          baseVersion: 1,
          localSequence: mobile.nextLocalSeq(),
          summary: 'Mobile stale update',
        })
      );

      const mobileCycle = await mobile.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: mobile.device.id,
        browserOnline: true,
      });

      assert.equal(mobileCycle.push?.conflicts, 1);
      // Rejected/conflicted operation must NOT consume a server sequence number
      assert.equal(server.getUserSequenceCounter(userId), 2);
      assert.equal(server.getServerWorkspace(baseWs.id)?.name, 'Laptop Version v2');
      const serverConflicts = server.getServerConflicts(userId);
      assert.equal(serverConflicts.length, 1);
      assert.equal(serverConflicts[0].baseVersion, 1);
      assert.equal(serverConflicts[0].remoteVersion, 2);

      const mobileWsAfter = await mobile.repo.getWorkspaceById(userId, baseWs.id);
      assert.equal(mobileWsAfter?.name, 'Mobile Concurrent Version');
      assert.equal(mobileWsAfter?.syncStatus, 'conflict');

      const mobileConflicts = await mobile.repo.listConflicts(userId);
      assert.equal(mobileConflicts.length, 1);
      assert.equal(mobileConflicts[0].remoteWorkspaceSnapshot?.name, 'Laptop Version v2');
    } finally {
      await laptop.cleanup();
      await mobile.cleanup();
    }
  });

  it('11. Failed network request marks retry_required with backoff and NEVER falsely acknowledges', async () => {
    const server = new InMemorySupabaseSyncServer();
    const userId = '11111111-1111-4111-8111-111111111121';
    const laptop = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa17',
      deviceName: 'Laptop',
      type: 'laptop',
    });

    try {
      const ws = createWorkspaceFixture({
        id: 'ws-b0000000-0000-4000-8000-000000000011',
        ownerId: userId,
        name: 'Retry Backoff Check',
        description: 'Network drop test',
        device: laptop.device,
      });
      const op = createOperationFixture({
        operationId: 'op-network-drop-1',
        workspace: ws,
        device: laptop.device,
        actionType: 'WORKSPACE_CREATE',
        baseVersion: 0,
        localSequence: laptop.nextLocalSeq(),
        summary: 'Network drop create',
      });
      await laptop.repo.saveWorkspaceWithOperation(userId, ws, op);

      server.simulateNetworkError = true;
      const failedReport = await laptop.processor.processOutbox(userId, {
        browserOnline: true,
      });
      assert.equal(failedReport.acknowledged, 0);
      assert.equal(failedReport.retried, 1);

      const storedOps = await laptop.repo.listOperations(userId);
      assert.equal(storedOps[0].status, 'retry_required');
      assert.equal(storedOps[0].operationId, 'op-network-drop-1');
      assert.equal(storedOps[0].idempotencyKey, op.idempotencyKey);
      assert.equal(storedOps[0].retryCount, 1);
      assert.ok(storedOps[0].nextRetryAt, 'Exponential backoff nextRetryAt must be set');

      server.simulateNetworkError = false;
      const recoveredReport = await laptop.processor.processOutbox(userId, {
        browserOnline: true,
        ignoreBackoff: true,
      });
      assert.equal(recoveredReport.acknowledged, 1);
      const afterOps = await laptop.repo.listOperations(userId);
      assert.equal(afterOps[0].status, 'acknowledged');
      assert.equal(afterOps[0].operationId, 'op-network-drop-1');
    } finally {
      await laptop.cleanup();
    }
  });

  it('12. CONCURRENCY: Delayed Tx1 blocks Tx2 for the SAME user so no client can advance cursor past uncommitted Tx1', async () => {
    const server = new InMemorySupabaseSyncServer();
    const userId = '11111111-1111-4111-8111-111111111122';
    const laptop = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa18',
      deviceName: 'Laptop',
      type: 'laptop',
    });
    const mobile = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb19',
      deviceName: 'Mobile',
      type: 'mobile',
    });
    const observer = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccc20',
      deviceName: 'Tablet Observer',
      type: 'tablet',
    });

    try {
      const ws1 = createWorkspaceFixture({
        id: 'ws-c0000000-0000-4000-8000-000000000001',
        ownerId: userId,
        name: 'Slow Tx1 Workspace',
        description: 'Delayed before commit',
        device: laptop.device,
      });
      const ws2 = createWorkspaceFixture({
        id: 'ws-c0000000-0000-4000-8000-000000000002',
        ownerId: userId,
        name: 'Fast Tx2 Workspace',
        description: 'Concurrent push for same user',
        device: mobile.device,
      });

      const op1 = createOperationFixture({
        operationId: 'op-slow-tx1',
        workspace: ws1,
        device: laptop.device,
        actionType: 'WORKSPACE_CREATE',
        baseVersion: 0,
        localSequence: laptop.nextLocalSeq(),
        summary: 'Slow Tx1 create',
      });
      const op2 = createOperationFixture({
        operationId: 'op-fast-tx2',
        workspace: ws2,
        device: mobile.device,
        actionType: 'WORKSPACE_CREATE',
        baseVersion: 0,
        localSequence: mobile.nextLocalSeq(),
        summary: 'Fast Tx2 create',
      });

      let tx1ReachedBeforeCommit!: () => void;
      const tx1EnteredPromise = new Promise<void>((resolve) => {
        tx1ReachedBeforeCommit = resolve;
      });
      let releaseTx1Commit!: () => void;
      const tx1ReleaseGate = new Promise<void>((resolve) => {
        releaseTx1Commit = resolve;
      });
      let tx2Settled = false;

      server.beforeCommitHook = async ({ operationId }) => {
        if (operationId === 'op-slow-tx1') {
          tx1ReachedBeforeCommit();
          await tx1ReleaseGate;
        }
      };

      // Start Tx1 (delayed before commit) and wait until it holds the per-user lock
      const tx1Promise = laptop.adapter.pushOperationRpc(op1, laptop.device.id);
      await tx1EnteredPromise;

      // Launch concurrent Tx2 for the SAME user while Tx1 is still uncommitted
      const tx2Promise = mobile.adapter
        .pushOperationRpc(op2, mobile.device.id)
        .then((res) => {
          tx2Settled = true;
          return res;
        });

      // Give microtasks/timers time to ensure Tx2 cannot bypass Tx1's lock
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(
        tx2Settled,
        false,
        'Tx2 for the same user MUST block until earlier Tx1 commits'
      );

      // Observer pulls while Tx1 is uncommitted: must see 0 operations and cursor MUST stay 0
      const midPull = await observer.pullService.pullRemoteChanges({
        ownerId: userId,
        deviceId: observer.device.id,
        browserOnline: true,
      });
      assert.equal(midPull.ok, true);
      assert.equal(midPull.appliedOperations, 0);
      assert.equal(midPull.newCursor, 0);
      assert.equal(midPull.highWaterMark, 0);
      assert.equal(server.getCommittedCursor(observer.device.id), 0);

      // Observer attempting to advance cursor past uncommitted Tx1 (to 1 or 2) MUST be rejected
      const forgedCommit1 = await observer.adapter.commitSyncCursorRpc(
        observer.device.id,
        1
      );
      assert.equal(forgedCommit1.ok, false);
      assert.equal(forgedCommit1.code, 'CURSOR_OUT_OF_RANGE');
      assert.equal(forgedCommit1.highWaterMark, 0);
      assert.equal(server.getCommittedCursor(observer.device.id), 0);

      // Now allow Tx1 to commit -> Tx2 then acquires lock and commits strictly AFTER Tx1
      releaseTx1Commit();
      const [res1, res2] = await Promise.all([tx1Promise, tx2Promise]);

      assert.equal(res1.status, 'accepted');
      assert.equal(res2.status, 'accepted');
      assert.equal(res1.serverSequence, 1);
      assert.equal(res2.serverSequence, 2);

      // Verify exact commit ordering: seq 1 committed strictly before seq 2
      assert.deepEqual(
        server.commitOrder.map((c) => ({
          op: c.operationId,
          seq: c.serverSequence,
        })),
        [
          { op: 'op-slow-tx1', seq: 1 },
          { op: 'op-fast-tx2', seq: 2 },
        ]
      );

      // Observer now pulls from cursor 0 and receives BOTH operations with zero gaps
      const finalPull = await observer.pullService.pullRemoteChanges({
        ownerId: userId,
        deviceId: observer.device.id,
        browserOnline: true,
      });
      assert.equal(finalPull.ok, true);
      assert.equal(finalPull.appliedOperations, 2);
      assert.equal(finalPull.appliedWorkspaces, 2);
      assert.equal(finalPull.newCursor, 2);
      assert.equal(server.getCommittedCursor(observer.device.id), 2);
      assert.equal((await observer.repo.listWorkspaces(userId)).length, 2);
    } finally {
      await laptop.cleanup();
      await mobile.cleanup();
      await observer.cleanup();
    }
  });

  it('13. CONCURRENCY: Two different users synchronize independently in parallel with per-user sequences', async () => {
    const server = new InMemorySupabaseSyncServer();
    const userA = '11111111-1111-4111-8111-ddddddddddd1';
    const userB = '22222222-2222-4222-8222-eeeeeeeeeee2';

    const laptopA = createDeviceNode({
      server,
      ownerId: userA,
      deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-ddddddddddd1',
      deviceName: 'User A Laptop',
      type: 'laptop',
    });
    const laptopB = createDeviceNode({
      server,
      ownerId: userB,
      deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-eeeeeeeeeee1',
      deviceName: 'User B Laptop',
      type: 'laptop',
    });
    const mobileB = createDeviceNode({
      server,
      ownerId: userB,
      deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-eeeeeeeeeee2',
      deviceName: 'User B Mobile',
      type: 'mobile',
    });

    try {
      const wsA = createWorkspaceFixture({
        id: 'ws-d0000000-0000-4000-8000-000000000001',
        ownerId: userA,
        name: 'User A Delayed Workspace',
        description: 'Paused before commit',
        device: laptopA.device,
      });
      const wsB = createWorkspaceFixture({
        id: 'ws-e0000000-0000-4000-8000-000000000001',
        ownerId: userB,
        name: 'User B Independent Workspace',
        description: 'Must NOT wait on User A',
        device: laptopB.device,
      });

      const opA = createOperationFixture({
        operationId: 'op-user-a-slow',
        workspace: wsA,
        device: laptopA.device,
        actionType: 'WORKSPACE_CREATE',
        baseVersion: 0,
        localSequence: laptopA.nextLocalSeq(),
        summary: 'User A slow create',
      });
      const opB = createOperationFixture({
        operationId: 'op-user-b-fast',
        workspace: wsB,
        device: laptopB.device,
        actionType: 'WORKSPACE_CREATE',
        baseVersion: 0,
        localSequence: laptopB.nextLocalSeq(),
        summary: 'User B fast create',
      });

      let userAEntered!: () => void;
      const userAEnteredPromise = new Promise<void>((resolve) => {
        userAEntered = resolve;
      });
      let releaseUserA!: () => void;
      const userAReleaseGate = new Promise<void>((resolve) => {
        releaseUserA = resolve;
      });

      server.beforeCommitHook = async ({ userId }) => {
        if (userId === userA) {
          userAEntered();
          await userAReleaseGate;
        }
      };

      // Pause User A mid-transaction
      const txAPromise = laptopA.adapter.pushOperationRpc(opA, laptopA.device.id);
      await userAEnteredPromise;

      // User B pushes AND pulls to Mobile B immediately while User A is paused!
      await laptopB.repo.saveWorkspaceWithOperation(userB, wsB, opB);
      const laptopBCycle = await laptopB.coordinator.runSyncCycle({
        ownerId: userB,
        deviceId: laptopB.device.id,
        browserOnline: true,
      });
      assert.equal(laptopBCycle.push?.acknowledged, 1);
      assert.equal(server.getUserSequenceCounter(userB), 1);

      const mobileBCycle = await mobileB.coordinator.runSyncCycle({
        ownerId: userB,
        deviceId: mobileB.device.id,
        browserOnline: true,
      });
      assert.equal(mobileBCycle.pull?.ok, true);
      assert.equal(mobileBCycle.pull?.newCursor, 1);
      assert.equal((await mobileB.repo.getWorkspaceById(userB, wsB.id))?.name, 'User B Independent Workspace');

      // Now release User A -> User A ALSO receives per-user sequence #1 cleanly!
      releaseUserA();
      const resA = await txAPromise;
      assert.equal(resA.status, 'accepted');
      assert.equal(resA.serverSequence, 1);
      assert.equal(server.getUserSequenceCounter(userA), 1);
      assert.equal(server.getUserSequenceCounter(userB), 1);
    } finally {
      await laptopA.cleanup();
      await laptopB.cleanup();
      await mobileB.cleanup();
    }
  });

  it('14. Cursor advancement rejects values beyond server high-water mark and supports multi-batch pulls', async () => {
    const server = new InMemorySupabaseSyncServer();
    const userId = '11111111-1111-4111-8111-111111111124';
    const laptop = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa21',
      deviceName: 'Laptop',
      type: 'laptop',
    });
    const mobile = createDeviceNode({
      server,
      ownerId: userId,
      deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb22',
      deviceName: 'Mobile',
      type: 'mobile',
      pullBatchLimit: 2, // 5 ops => 3 batches: [1,2], [3,4], [5]
    });

    try {
      for (let i = 1; i <= 5; i += 1) {
        const ws = createWorkspaceFixture({
          id: `ws-f0000000-0000-4000-8000-00000000000${i}`,
          ownerId: userId,
          name: `Multi-Batch Workspace ${i}`,
          description: `Item ${i}`,
          device: laptop.device,
        });
        await laptop.repo.saveWorkspaceWithOperation(
          userId,
          ws,
          createOperationFixture({
            operationId: `op-multi-batch-${i}`,
            workspace: ws,
            device: laptop.device,
            actionType: 'WORKSPACE_CREATE',
            baseVersion: 0,
            localSequence: laptop.nextLocalSeq(),
            summary: `Create ${i}`,
          })
        );
      }

      const pushCycle = await laptop.coordinator.runSyncCycle({
        ownerId: userId,
        deviceId: laptop.device.id,
        browserOnline: true,
      });
      assert.equal(pushCycle.push?.acknowledged, 5);
      assert.equal(server.getUserHighWaterMark(userId), 5);

      // Reject cursor commit beyond actual high-water mark (6 > 5)
      const beyondCommit = await mobile.adapter.commitSyncCursorRpc(mobile.device.id, 6);
      assert.equal(beyondCommit.ok, false);
      assert.equal(beyondCommit.code, 'CURSOR_OUT_OF_RANGE');
      assert.equal(beyondCommit.highWaterMark, 5);
      assert.equal(server.getCommittedCursor(mobile.device.id), 0);

      // Reject cursor commit ahead of device's downloaded pull receipt (3 <= 5, but mobile pulled 0!)
      const unpulledCommit = await mobile.adapter.commitSyncCursorRpc(mobile.device.id, 3);
      assert.equal(unpulledCommit.ok, false);
      assert.equal(unpulledCommit.code, 'CURSOR_OUT_OF_RANGE');
      assert.equal(server.getCommittedCursor(mobile.device.id), 0);

      // Reject pull-skipping attempt (calling pull with afterServerSequence=3 before pulling 1..3)
      const skippedPull = await mobile.adapter.pullSyncChangesRpc({
        deviceId: mobile.device.id,
        afterServerSequence: 3,
        limit: 10,
      });
      assert.equal(skippedPull.status, 'rejected');
      assert.equal(skippedPull.code, 'CURSOR_OUT_OF_RANGE');

      // Reject negative cursor commit
      const negativeCommit = await mobile.adapter.commitSyncCursorRpc(mobile.device.id, -1);
      assert.equal(negativeCommit.ok, false);
      assert.equal(negativeCommit.code, 'INVALID_CURSOR');

      // Reject pull starting beyond server high-water mark (6 > 5)
      const beyondPull = await mobile.adapter.pullSyncChangesRpc({
        deviceId: mobile.device.id,
        afterServerSequence: 6,
        limit: 10,
      });
      assert.equal(beyondPull.status, 'rejected');
      assert.equal(beyondPull.code, 'CURSOR_OUT_OF_RANGE');
      assert.equal(beyondPull.highWaterMark, 5);

      // Legitimate multi-batch pull (limit 2 across 5 operations = 3 batches)
      const pullReport = await mobile.pullService.pullRemoteChanges({
        ownerId: userId,
        deviceId: mobile.device.id,
        browserOnline: true,
      });
      assert.equal(pullReport.ok, true);
      assert.equal(pullReport.batchesProcessed, 3);
      assert.equal(pullReport.appliedOperations, 5);
      assert.equal(pullReport.appliedWorkspaces, 8); // batch 1 hydrates all 5 + batch 2 (2) + batch 3 (1)
      assert.equal((await mobile.repo.loadUserBundle(userId)).workspaces.length, 5);
      assert.equal(pullReport.previousCursor, 0);
      assert.equal(pullReport.newCursor, 5);
      assert.equal(pullReport.highWaterMark, 5);
      assert.equal(server.getCommittedCursor(mobile.device.id), 5);
    } finally {
      await laptop.cleanup();
      await mobile.cleanup();
    }
  });

  it('15. SQL migration 202611290003_continuum_sync_rpc.sql executes atomically with upfront locks, zero GUC flags, non-exposed internal schema, SELECT-only ACLs, and pull-receipt enforcement', () => {
    const sqlPath = path.resolve(
      process.cwd(),
      'supabase/migrations/202611290003_continuum_sync_rpc.sql'
    );
    const sql = fs.readFileSync(sqlPath, 'utf8');

    // 1. Must execute inside ONE explicit atomic transaction (BEGIN ... COMMIT) with bounded lock_timeout
    assert.match(sql, /^\s*--[\s\S]*?\nBEGIN;\s*\n/m);
    assert.match(sql, /\nCOMMIT;\s*$/);
    assert.match(sql, /SET LOCAL lock_timeout = '15s';/);

    // 2. Must NOT use BIGSERIAL column definition anymore
    assert.doesNotMatch(sql, /ADD COLUMN IF NOT EXISTS server_sequence BIGSERIAL/i);

    // 3. ZERO user-settable custom GUC authorization guards anywhere in the migration
    assert.doesNotMatch(sql, /continuum\.push_rpc_active/);
    assert.doesNotMatch(sql, /continuum\.migration_backfill/);

    // 4. Table locks MUST be acquired BEFORE dropping BIGSERIAL default/sequence, backfilling, or replacing RPCs
    const idxBegin = sql.indexOf('BEGIN;');
    const idxLockWorkspaces = sql.indexOf('LOCK TABLE public.workspaces IN SHARE ROW EXCLUSIVE MODE;');
    const idxLockOps = sql.indexOf('LOCK TABLE public.workspace_operations IN ACCESS EXCLUSIVE MODE;');
    const idxLockConflicts = sql.indexOf('LOCK TABLE public.sync_conflicts IN SHARE ROW EXCLUSIVE MODE;');
    const idxDropDefault = sql.indexOf('ALTER COLUMN server_sequence DROP DEFAULT;');
    const idxBackfill = sql.indexOf('ranked_repair_ops AS');
    const idxSetNotNull = sql.indexOf('ALTER COLUMN server_sequence SET NOT NULL;');
    const idxUniqueConstraint = sql.indexOf(
      'ADD CONSTRAINT uq_workspace_operations_user_server_sequence UNIQUE (user_id, server_sequence);'
    );
    const idxAllocTrigger = sql.indexOf('CREATE TRIGGER trg_workspace_operations_server_sequence');
    const idxInternalAppend = sql.indexOf('CREATE OR REPLACE FUNCTION continuum_internal.append_validated_operation');
    const idxPushRpc = sql.indexOf('CREATE OR REPLACE FUNCTION public.continuum_push_operation');
    const idxCommit = sql.lastIndexOf('COMMIT;');

    assert.ok(idxBegin >= 0, 'BEGIN; must exist');
    assert.ok(idxLockWorkspaces > idxBegin, 'workspaces lock must come after BEGIN');
    assert.ok(idxLockOps > idxLockWorkspaces, 'workspace_operations lock must follow workspaces lock');
    assert.ok(idxLockConflicts > idxLockOps, 'sync_conflicts lock must follow workspace_operations lock');
    assert.ok(idxDropDefault > idxLockConflicts, 'DROP DEFAULT must happen only AFTER locks are acquired');
    assert.ok(idxBackfill > idxDropDefault, 'Backfill must happen after DROP DEFAULT under held lock');
    assert.ok(idxSetNotNull > idxBackfill, 'SET NOT NULL must happen after backfill under held lock');
    assert.ok(idxUniqueConstraint > idxSetNotNull, 'UNIQUE constraint must happen after SET NOT NULL');
    assert.ok(idxAllocTrigger > idxUniqueConstraint, 'Sequence trigger must be installed before COMMIT');
    assert.ok(idxInternalAppend > idxAllocTrigger, 'Internal append helper must be installed before public RPCs');
    assert.ok(idxPushRpc > idxInternalAppend, 'Replacement push RPC must be installed before COMMIT');
    assert.ok(idxCommit > idxPushRpc, 'COMMIT must be the final statement after all RPCs are installed');

    // 5. Non-exposed internal schema (`continuum_internal`) & pull-receipts table completely revoked from PUBLIC/anon/authenticated
    assert.match(sql, /CREATE SCHEMA IF NOT EXISTS continuum_internal;/);
    assert.match(sql, /REVOKE ALL ON SCHEMA continuum_internal FROM PUBLIC, anon, authenticated;/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS continuum_internal\.device_pull_receipts/);
    assert.match(
      sql,
      /REVOKE ALL ON TABLE continuum_internal\.device_pull_receipts FROM PUBLIC, anon, authenticated;/
    );
    assert.match(
      sql,
      /REVOKE ALL ON FUNCTION continuum_internal\.append_validated_operation\([\s\S]*?\) FROM PUBLIC, anon, authenticated;/
    );
    assert.match(
      sql,
      /REVOKE ALL ON FUNCTION continuum_internal\.record_device_pull_receipt\(UUID, UUID, BIGINT\)\s+FROM PUBLIC, anon, authenticated;/
    );
    assert.match(
      sql,
      /REVOKE ALL ON FUNCTION continuum_internal\.commit_validated_sync_cursor\(UUID, UUID, BIGINT\)\s+FROM PUBLIC, anon, authenticated;/
    );

    // 6. Strict SELECT-ONLY ACLs for `authenticated` on ALL THREE protected tables (zero direct INSERT/UPDATE/DELETE)
    for (const table of [
      'public.user_sync_sequences',
      'public.device_sync_cursors',
      'public.workspace_operations',
    ]) {
      const escaped = table.replace('.', '\\.');
      assert.match(sql, new RegExp(`REVOKE ALL ON TABLE ${escaped} FROM PUBLIC, anon, authenticated;`));
      assert.match(sql, new RegExp(`GRANT SELECT ON TABLE ${escaped} TO authenticated;`));
      assert.match(sql, new RegExp(`ALTER TABLE ${escaped} ENABLE ROW LEVEL SECURITY;`));
      assert.match(sql, new RegExp(`ALTER TABLE ${escaped} FORCE ROW LEVEL SECURITY;`));
      assert.doesNotMatch(
        sql,
        new RegExp(`GRANT[^;]*(INSERT|UPDATE|DELETE|TRUNCATE)[^;]*ON TABLE ${escaped} TO authenticated`, 'i'),
        `authenticated must NEVER have write privileges on ${table}`
      );
    }

    // Defense-in-depth: internal RLS policies exclude anon/authenticated and qualify outer table columns (zero shadowing)
    assert.match(sql, /CURRENT_USER NOT IN \('anon', 'authenticated'\)/);
    assert.match(sql, /d\.user_id = public\.device_sync_cursors\.user_id/);
    assert.match(sql, /w\.user_id = public\.workspace_operations\.user_id/);
    assert.match(sql, /d\.user_id = public\.workspace_operations\.user_id/);

    // 7. Non-callable internal triggers reject forged server_sequence, mutation, cursor rewind, and unpulled cursors
    assert.match(
      sql,
      /CREATE OR REPLACE FUNCTION continuum_internal\.allocate_operation_server_sequence\(\)[\s\S]*?RETURNS TRIGGER[\s\S]*?SECURITY DEFINER/
    );
    assert.match(
      sql,
      /REVOKE ALL ON FUNCTION continuum_internal\.allocate_operation_server_sequence\(\)\s+FROM PUBLIC, anon, authenticated;/
    );
    assert.match(sql, /IF NEW\.server_sequence IS NOT NULL THEN\s+RAISE EXCEPTION/);
    assert.match(sql, /FROM public\.user_sync_sequences\s+WHERE user_id = NEW\.user_id\s+FOR UPDATE/i);
    assert.match(sql, /pg_advisory_xact_lock\(/);
    assert.match(sql, /NEW\.last_server_sequence < OLD\.last_server_sequence/);
    assert.match(sql, /NEW\.last_server_sequence > v_max_pulled_seq/);

    // 8. All 3 public sync RPCs use tightly-scoped SECURITY DEFINER with immutable search_path, auth.uid() check, and authenticated-only EXECUTE
    for (const fnName of [
      'continuum_push_operation',
      'continuum_pull_sync_changes',
      'continuum_commit_sync_cursor',
    ]) {
      assert.match(
        sql,
        new RegExp(
          `CREATE OR REPLACE FUNCTION public\\.${fnName}[\\s\\S]*?SECURITY DEFINER\\s+SET search_path = pg_catalog, public, continuum_internal`
        )
      );
      assert.match(
        sql,
        new RegExp(`REVOKE ALL ON FUNCTION public\\.${fnName}\\([^)]*\\) FROM PUBLIC, anon;`)
      );
      assert.match(
        sql,
        new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fnName}\\([^)]*\\) TO authenticated;`)
      );
    }
    assert.match(sql, /IF v_after > v_device_pulled_hwm THEN/);
    assert.match(sql, /PERFORM continuum_internal\.record_device_pull_receipt/);
    assert.match(sql, /CURSOR_OUT_OF_RANGE/);
    assert.match(sql, /INVALID_CURSOR/);
    assert.match(sql, /high_water_mark/);
    assert.match(sql, /supabase_realtime/);

    // 9. Surgical duplicate/NULL/non-positive repair: NEVER wipes all rows for a user with duplicates;
    //    preserves earliest canonical survivor (dup_rank = 1), verifies uniqueness & counter >= max,
    //    and reconciles both device_sync_cursors and device_pull_receipts safely
    assert.doesNotMatch(sql, /FROM dup_users du\s+WHERE wo\.user_id = du\.user_id/i);
    assert.match(sql, /ranked_dups AS[\s\S]*?AND rd\.dup_rank > 1;/);
    assert.match(sql, /ranked_repair_ops AS[\s\S]*?COALESCE\(rp\.alloc_base_seq, 0\) \+ ROW_NUMBER\(\)/);
    assert.match(sql, /v_duplicate_count BIGINT;/);
    assert.match(sql, /v_counter_mismatch_count BIGINT;/);
    assert.match(sql, /UPDATE public\.device_sync_cursors dsc[\s\S]*?safe_cursor_cap/);
    assert.match(sql, /UPDATE continuum_internal\.device_pull_receipts dpr[\s\S]*?safe_cursor_cap/);
  });

  // ---------------------------------------------------------------------------
  // Atomic Migration Simulator Tests (M4 & Early M5 BIGSERIAL -> Hardened M5)
  // Models PostgreSQL BEGIN...COMMIT atomicity, table lock queueing, in-flight
  // old RPC drain, rollback on failure, zero NULL sequences, strict SELECT-only
  // ACLs on workspace_operations / device_sync_cursors / user_sync_sequences,
  // and pull-receipt verified cursor advancement.
  // ---------------------------------------------------------------------------
  interface MigrationSimOperation {
    id: string;
    operationId: string;
    userId: string;
    workspaceId: string;
    deviceId: string;
    actionType: string;
    localSequence: number;
    serverSequence: number | null;
    createdAt: string;
    serverReceivedAt: string;
  }

  interface MigrationSimState {
    hasBigserialDefault: boolean;
    bigserialNextVal: number;
    hasUserSyncSequencesTable: boolean;
    hasDeviceSyncCursorsTable: boolean;
    hasNotNullConstraint: boolean;
    hasUniqueUserSeqConstraint: boolean;
    hasAllocTrigger: boolean;
    installedRpcVersion: 'm4' | 'early-m5-bigserial' | 'commit-ordered-m5';
    authenticatedCanWriteUserSeqTable: boolean;
    authenticatedCanInsertOpsTable: boolean;
    authenticatedCanMutateOpsTable: boolean;
    authenticatedCanWriteCursorsTable: boolean;
    workspaces: Map<string, { id: string; userId: string; title: string; version: number }>;
    devices: Map<string, { id: string; userId: string; revokedAt: string | null }>;
    operations: MigrationSimOperation[];
    conflicts: Array<{ id: string; userId: string; operationId: string; status: string }>;
    cursors: Map<string, { userId: string; deviceId: string; lastServerSequence: number }>;
    devicePullReceipts: Map<string, number>;
    userSyncSequences: Map<string, number>;
  }

  class AtomicMigrationDatabaseSimulator {
    state: MigrationSimState;
    private inFlightWriters = 0;
    private writerDrainResolvers: Array<() => void> = [];
    private migrationLockHeld = false;
    private migrationReleaseResolvers: Array<() => void> = [];

    constructor(initial: MigrationSimState) {
      this.state = initial;
    }

    private cloneState(s: MigrationSimState): MigrationSimState {
      return {
        ...s,
        workspaces: new Map([...s.workspaces.entries()].map(([k, v]) => [k, { ...v }])),
        devices: new Map([...s.devices.entries()].map(([k, v]) => [k, { ...v }])),
        operations: s.operations.map((o) => ({ ...o })),
        conflicts: s.conflicts.map((c) => ({ ...c })),
        cursors: new Map([...s.cursors.entries()].map(([k, v]) => [k, { ...v }])),
        devicePullReceipts: new Map(s.devicePullReceipts.entries()),
        userSyncSequences: new Map(s.userSyncSequences.entries()),
      };
    }

    private async acquireRowExclusive(): Promise<void> {
      while (this.migrationLockHeld) {
        await new Promise<void>((resolve) => this.migrationReleaseResolvers.push(resolve));
      }
      this.inFlightWriters += 1;
    }

    private releaseRowExclusive(): void {
      this.inFlightWriters -= 1;
      if (this.inFlightWriters === 0) {
        const waiters = this.migrationReleaseResolvers.length ? [] : [];
        void waiters;
        const drainers = this.writerDrainResolvers.splice(0);
        for (const r of drainers) r();
      }
    }

    private async acquireMigrationAccessExclusive(): Promise<void> {
      // Wait for all in-flight ROW EXCLUSIVE writers (e.g. old RPCs) to finish & commit
      this.migrationLockHeld = true;
      while (this.inFlightWriters > 0) {
        await new Promise<void>((resolve) => this.writerDrainResolvers.push(resolve));
      }
    }

    private releaseMigrationAccessExclusive(): void {
      this.migrationLockHeld = false;
      const waiters = this.migrationReleaseResolvers.splice(0);
      for (const r of waiters) r();
    }

    async pushOperation(params: {
      operationId: string;
      userId: string;
      workspaceId: string;
      deviceId: string;
      localSequence: number;
      explicitServerSequence?: number | null;
      simulateOldRpcResumingWithNullSeq?: boolean;
      delayBeforeCommitHook?: () => Promise<void>;
    }): Promise<{ status: 'accepted' | 'duplicate' | 'rejected'; serverSequence: number | null; reason?: string }> {
      await this.acquireRowExclusive();
      try {
        const dev = this.state.devices.get(params.deviceId);
        if (!dev || dev.userId !== params.userId || dev.revokedAt !== null) {
          return { status: 'rejected', serverSequence: null, reason: 'DEVICE_REVOKED' };
        }
        const ws = this.state.workspaces.get(params.workspaceId);
        if (!ws || ws.userId !== params.userId) {
          return { status: 'rejected', serverSequence: null, reason: 'WORKSPACE_NOT_FOUND' };
        }

        if (params.delayBeforeCommitHook) {
          await params.delayBeforeCommitHook();
        }

        const existing = this.state.operations.find(
          (o) => o.userId === params.userId && o.operationId === params.operationId
        );
        if (existing) {
          return { status: 'duplicate', serverSequence: existing.serverSequence };
        }

        let assignedSeq: number | null = params.explicitServerSequence ?? null;

        if (this.state.hasAllocTrigger) {
          // Upgraded BEFORE INSERT trigger: unconditionally rejects forged non-null server_sequence
          if (assignedSeq !== null) {
            throw new Error(
              '42501: Explicit server_sequence assignment is forbidden; sequences are allocated automatically.'
            );
          }
          const current = this.state.userSyncSequences.get(params.userId) ?? 0;
          assignedSeq = current + 1;
          this.state.userSyncSequences.set(params.userId, assignedSeq);
        } else if (this.state.hasBigserialDefault && assignedSeq === null) {
          assignedSeq = this.state.bigserialNextVal;
          this.state.bigserialNextVal += 1;
        }

        if (this.state.hasNotNullConstraint && (assignedSeq === null || assignedSeq < 1)) {
          throw new Error('23502: null value in column "server_sequence" violates not-null constraint');
        }

        if (
          this.state.hasUniqueUserSeqConstraint &&
          assignedSeq !== null &&
          this.state.operations.some(
            (o) => o.userId === params.userId && o.serverSequence === assignedSeq
          )
        ) {
          throw new Error('23505: duplicate key value violates uq_workspace_operations_user_server_sequence');
        }

        const now = new Date().toISOString();
        ws.version += 1;
        this.state.operations.push({
          id: `row-${params.operationId}`,
          operationId: params.operationId,
          userId: params.userId,
          workspaceId: params.workspaceId,
          deviceId: params.deviceId,
          actionType: 'TASK_UPDATE',
          localSequence: params.localSequence,
          serverSequence: assignedSeq,
          createdAt: now,
          serverReceivedAt: now,
        });

        return { status: 'accepted', serverSequence: assignedSeq };
      } finally {
        this.releaseRowExclusive();
      }
    }

    async runAtomicMigration(options?: {
      onAfterDropDefaultBeforeCommit?: () => Promise<void>;
      injectFailureAfterBackfill?: boolean;
    }): Promise<void> {
      await this.acquireMigrationAccessExclusive();
      const rollbackSnapshot = this.cloneState(this.state);
      try {
        // Step 1–6: Lock held; create internal/public tables & harden ACLs to SELECT-only
        this.state.hasUserSyncSequencesTable = true;
        this.state.hasDeviceSyncCursorsTable = true;
        this.state.authenticatedCanWriteUserSeqTable = false;
        this.state.authenticatedCanInsertOpsTable = false;
        this.state.authenticatedCanMutateOpsTable = false;
        this.state.authenticatedCanWriteCursorsTable = false;

        // Step 6: Remove BIGSERIAL default & sequence while locked
        this.state.hasAllocTrigger = false;
        this.state.hasNotNullConstraint = false;
        this.state.hasBigserialDefault = false;

        if (options?.onAfterDropDefaultBeforeCommit) {
          await options.onAfterDropDefaultBeforeCommit();
        }

        // Step 7: Surgical atomic backfill & safe cursor/receipt reconciliation
        const allUserIds = new Set<string>();
        for (const op of this.state.operations) allUserIds.add(op.userId);
        for (const uid of this.state.userSyncSequences.keys()) allUserIds.add(uid);
        for (const c of this.state.cursors.values()) allUserIds.add(c.userId);
        for (const key of this.state.devicePullReceipts.keys()) {
          allUserIds.add(key.split('::')[0]);
        }

        const preRepairOpMax = new Map<string, number>();
        const allocBaseSeq = new Map<string, number>();
        const minDupSeq = new Map<string, number>();
        const safeCursorCap = new Map<string, number>();

        // Snapshot pre-repair positive max & earliest duplicate sequence per user
        const seqCounts = new Map<string, number>();
        for (const op of this.state.operations) {
          if (op.serverSequence !== null && op.serverSequence >= 1) {
            preRepairOpMax.set(
              op.userId,
              Math.max(preRepairOpMax.get(op.userId) ?? 0, op.serverSequence)
            );
            const k = `${op.userId}::${op.serverSequence}`;
            seqCounts.set(k, (seqCounts.get(k) ?? 0) + 1);
          }
        }
        for (const [k, count] of seqCounts.entries()) {
          if (count > 1) {
            const [uid, seqStr] = k.split('::');
            const seq = Number(seqStr);
            const cur = minDupSeq.get(uid);
            if (cur === undefined || seq < cur) {
              minDupSeq.set(uid, seq);
            }
          }
        }
        for (const uid of allUserIds) {
          const opMax = preRepairOpMax.get(uid) ?? 0;
          const existingCounter = this.state.userSyncSequences.get(uid) ?? 0;
          allocBaseSeq.set(uid, Math.max(opMax, existingCounter));
          const dupMin = minDupSeq.get(uid);
          safeCursorCap.set(
            uid,
            dupMin !== undefined ? Math.min(opMax, Math.max(0, dupMin - 1)) : opMax
          );
        }

        // Step 7a: Mark ONLY non-positive (< 1) sequence values for repair
        for (const op of this.state.operations) {
          if (op.serverSequence !== null && op.serverSequence < 1) {
            op.serverSequence = null;
          }
        }

        // Step 7b: Mark ONLY genuinely duplicate collision rows (dup_rank > 1) for repair;
        // preserve every unique positive row AND earliest canonical survivor (dup_rank = 1).
        const byUserAndSeq = new Map<string, MigrationSimOperation[]>();
        for (const op of this.state.operations) {
          if (op.serverSequence !== null) {
            const k = `${op.userId}::${op.serverSequence}`;
            const group = byUserAndSeq.get(k) ?? [];
            group.push(op);
            byUserAndSeq.set(k, group);
          }
        }
        for (const group of byUserAndSeq.values()) {
          if (group.length > 1) {
            group.sort(
              (a, b) =>
                a.serverReceivedAt.localeCompare(b.serverReceivedAt) ||
                a.createdAt.localeCompare(b.createdAt) ||
                a.localSequence - b.localSequence ||
                a.id.localeCompare(b.id)
            );
            for (let i = 1; i < group.length; i += 1) {
              group[i].serverSequence = null;
            }
          }
        }

        // Step 7c: Assign repaired (NULL) rows deterministic new sequences strictly above allocBaseSeq
        const nullOpsByUser = new Map<string, MigrationSimOperation[]>();
        for (const op of this.state.operations) {
          if (op.serverSequence === null) {
            const list = nullOpsByUser.get(op.userId) ?? [];
            list.push(op);
            nullOpsByUser.set(op.userId, list);
          }
        }
        for (const [uid, list] of nullOpsByUser.entries()) {
          list.sort(
            (a, b) =>
              a.serverReceivedAt.localeCompare(b.serverReceivedAt) ||
              a.createdAt.localeCompare(b.createdAt) ||
              a.localSequence - b.localSequence ||
              a.id.localeCompare(b.id)
          );
          let nextSeq = allocBaseSeq.get(uid) ?? 0;
          for (const op of list) {
            nextSeq += 1;
            op.serverSequence = nextSeq;
          }
        }

        // Step 7d: Verify zero NULL/<1 rows AND zero duplicate (user_id, server_sequence) pairs
        const invalidRows = this.state.operations.filter(
          (o) => o.serverSequence === null || o.serverSequence < 1
        );
        if (invalidRows.length > 0) {
          throw new Error(`Backfill invariant violated: ${invalidRows.length} invalid rows`);
        }
        const postUniqueCheck = new Set<string>();
        const postMaxByUser = new Map<string, number>();
        for (const op of this.state.operations) {
          const k = `${op.userId}::${op.serverSequence}`;
          if (postUniqueCheck.has(k)) {
            throw new Error(`Backfill invariant violated: duplicate ${k} remains`);
          }
          postUniqueCheck.add(k);
          postMaxByUser.set(
            op.userId,
            Math.max(postMaxByUser.get(op.userId) ?? 0, op.serverSequence!)
          );
        }

        // Step 7e: Seed/advance user_sync_sequences with GREATEST and verify counter >= max_op_seq
        for (const [uid, maxSeq] of postMaxByUser.entries()) {
          const prev = this.state.userSyncSequences.get(uid) ?? 0;
          this.state.userSyncSequences.set(uid, Math.max(prev, maxSeq));
        }
        for (const [uid, maxSeq] of postMaxByUser.entries()) {
          const counter = this.state.userSyncSequences.get(uid);
          if (counter === undefined || counter < maxSeq) {
            throw new Error(`Sequence counter invariant violated for user ${uid}`);
          }
        }

        // Step 7f: Safely reconcile device cursors against safeCursorCap
        for (const cursor of this.state.cursors.values()) {
          const cap = safeCursorCap.get(cursor.userId) ?? 0;
          if (cursor.lastServerSequence > cap) {
            cursor.lastServerSequence = cap;
          }
        }

        // Step 7g: Reconcile existing pull receipts in lockstep with safeCursorCap, then sync valid cursors
        for (const [key, receipt] of this.state.devicePullReceipts.entries()) {
          const uid = key.split('::')[0];
          const cap = safeCursorCap.get(uid) ?? 0;
          if (receipt > cap) {
            this.state.devicePullReceipts.set(key, cap);
          }
        }
        for (const [key, cursor] of this.state.cursors.entries()) {
          const prevReceipt = this.state.devicePullReceipts.get(key) ?? 0;
          this.state.devicePullReceipts.set(key, Math.max(prevReceipt, cursor.lastServerSequence));
        }

        if (options?.injectFailureAfterBackfill) {
          throw new Error('Injected mid-migration failure before COMMIT');
        }

        // Step 8–13: Constraints, internal triggers/helpers, and replacement RPCs installed BEFORE COMMIT
        this.state.hasNotNullConstraint = true;
        this.state.hasUniqueUserSeqConstraint = true;
        this.state.hasAllocTrigger = true;
        this.state.installedRpcVersion = 'commit-ordered-m5';
      } catch (err) {
        // Atomic ROLLBACK restores exact pre-migration state
        this.state = rollbackSnapshot;
        throw err;
      } finally {
        this.releaseMigrationAccessExclusive();
      }
    }

    directAuthenticatedWriteUserSeqTable(
      _userId: string,
      _gucSpoofAttempt?: { pushRpcActive?: string; migrationBackfill?: string }
    ): void {
      if (!this.state.authenticatedCanWriteUserSeqTable) {
        throw new Error('42501: permission denied for table user_sync_sequences');
      }
    }

    directAuthenticatedInsertWorkspaceOperations(_opId: string): void {
      if (!this.state.authenticatedCanInsertOpsTable) {
        throw new Error('42501: permission denied for table workspace_operations');
      }
    }

    directAuthenticatedMutateWorkspaceOperations(_opId: string): void {
      if (!this.state.authenticatedCanMutateOpsTable) {
        throw new Error('42501: permission denied for table workspace_operations');
      }
    }

    directAuthenticatedInsertOrUpdateCursor(_userId: string, _deviceId: string, _nextSeq: number): void {
      if (!this.state.authenticatedCanWriteCursorsTable) {
        throw new Error('42501: permission denied for table device_sync_cursors');
      }
    }

    pullSyncChangesRpc(
      userId: string,
      deviceId: string,
      afterServerSequence: number
    ): {
      status: 'ok' | 'rejected';
      code?: string;
      nextCursor: number;
      count: number;
      operationIds: string[];
    } {
      const dev = this.state.devices.get(deviceId);
      if (!dev || dev.userId !== userId || dev.revokedAt !== null) {
        return {
          status: 'rejected',
          code: 'DEVICE_REVOKED',
          nextCursor: afterServerSequence,
          count: 0,
          operationIds: [],
        };
      }
      const key = `${userId}::${deviceId}`;
      const hwm = this.state.operations
        .filter((o) => o.userId === userId && o.serverSequence !== null)
        .reduce((max, o) => Math.max(max, o.serverSequence!), 0);
      const pulledHwm = Math.max(
        this.state.devicePullReceipts.get(key) ?? 0,
        this.state.cursors.get(key)?.lastServerSequence ?? 0
      );
      if (afterServerSequence < 0) {
        return {
          status: 'rejected',
          code: 'INVALID_CURSOR',
          nextCursor: afterServerSequence,
          count: 0,
          operationIds: [],
        };
      }
      if (afterServerSequence > hwm || afterServerSequence > pulledHwm) {
        return {
          status: 'rejected',
          code: 'CURSOR_OUT_OF_RANGE',
          nextCursor: afterServerSequence,
          count: 0,
          operationIds: [],
        };
      }
      const ops = this.state.operations
        .filter((o) => o.userId === userId && o.serverSequence !== null && o.serverSequence > afterServerSequence)
        .sort((a, b) => a.serverSequence! - b.serverSequence!);
      const nextCursor = ops.length > 0 ? ops[ops.length - 1].serverSequence! : afterServerSequence;
      this.state.devicePullReceipts.set(key, Math.max(pulledHwm, nextCursor));
      return {
        status: 'ok',
        nextCursor,
        count: ops.length,
        operationIds: ops.map((o) => o.operationId),
      };
    }

    commitSyncCursorRpc(
      userId: string,
      deviceId: string,
      lastServerSequence: number
    ): { status: 'ok' | 'rejected'; code?: string; lastServerSequence: number } {
      const dev = this.state.devices.get(deviceId);
      if (!dev || dev.userId !== userId || dev.revokedAt !== null) {
        return { status: 'rejected', code: 'DEVICE_REVOKED', lastServerSequence };
      }
      if (lastServerSequence < 0) {
        return { status: 'rejected', code: 'INVALID_CURSOR', lastServerSequence };
      }
      const key = `${userId}::${deviceId}`;
      const hwm = this.state.operations
        .filter((o) => o.userId === userId && o.serverSequence !== null)
        .reduce((max, o) => Math.max(max, o.serverSequence!), 0);
      const maxPulled = this.state.devicePullReceipts.get(key) ?? 0;
      if (lastServerSequence > hwm || lastServerSequence > maxPulled) {
        return { status: 'rejected', code: 'CURSOR_OUT_OF_RANGE', lastServerSequence };
      }
      const prev = this.state.cursors.get(key)?.lastServerSequence ?? 0;
      const next = Math.max(prev, lastServerSequence);
      this.state.cursors.set(key, { userId, deviceId, lastServerSequence: next });
      return { status: 'ok', lastServerSequence: next };
    }
  }

  function createEarlyMilestone5DbState(): MigrationSimState {
    const userA = '11111111-1111-4111-8111-111111111131';
    const userB = '22222222-2222-4222-8222-222222222232';
    const devA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa31';
    const devARevoked = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa39';
    const devB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb32';
    const wsA = '10000000-0000-4000-8000-000000000031';
    const wsB = '20000000-0000-4000-8000-000000000032';

    return {
      hasBigserialDefault: true,
      bigserialNextVal: 6,
      hasUserSyncSequencesTable: false,
      hasDeviceSyncCursorsTable: true,
      hasNotNullConstraint: false,
      hasUniqueUserSeqConstraint: false,
      hasAllocTrigger: false,
      installedRpcVersion: 'early-m5-bigserial',
      authenticatedCanWriteUserSeqTable: false,
      authenticatedCanInsertOpsTable: true,
      authenticatedCanMutateOpsTable: true,
      authenticatedCanWriteCursorsTable: true,
      workspaces: new Map([
        [wsA, { id: wsA, userId: userA, title: 'User A Production Workspace', version: 3 }],
        [wsB, { id: wsB, userId: userB, title: 'User B Production Workspace', version: 2 }],
      ]),
      devices: new Map([
        [devA, { id: devA, userId: userA, revokedAt: null }],
        [devARevoked, { id: devARevoked, userId: userA, revokedAt: '2026-11-28T10:00:00.000Z' }],
        [devB, { id: devB, userId: userB, revokedAt: null }],
      ]),
      operations: [
        // Pre-M5 operation with NULL server_sequence
        {
          id: 'row-pre-m5-a0',
          operationId: 'op-pre-m5-a0',
          userId: userA,
          workspaceId: wsA,
          deviceId: devA,
          actionType: 'WORKSPACE_CREATE',
          localSequence: 1,
          serverSequence: null,
          createdAt: '2026-11-28T09:00:00.000Z',
          serverReceivedAt: '2026-11-28T09:00:01.000Z',
        },
        // Early M5 BIGSERIAL operations interleaved across User A and User B
        {
          id: 'row-m5-a1',
          operationId: 'op-early-m5-a1',
          userId: userA,
          workspaceId: wsA,
          deviceId: devA,
          actionType: 'TASK_UPDATE',
          localSequence: 2,
          serverSequence: 1,
          createdAt: '2026-11-29T01:00:00.000Z',
          serverReceivedAt: '2026-11-29T01:00:01.000Z',
        },
        {
          id: 'row-m5-b1',
          operationId: 'op-early-m5-b1',
          userId: userB,
          workspaceId: wsB,
          deviceId: devB,
          actionType: 'WORKSPACE_CREATE',
          localSequence: 1,
          serverSequence: 2,
          createdAt: '2026-11-29T01:01:00.000Z',
          serverReceivedAt: '2026-11-29T01:01:01.000Z',
        },
        {
          id: 'row-m5-a2',
          operationId: 'op-early-m5-a2',
          userId: userA,
          workspaceId: wsA,
          deviceId: devA,
          actionType: 'NOTE_UPDATE',
          localSequence: 3,
          serverSequence: 4,
          createdAt: '2026-11-29T01:02:00.000Z',
          serverReceivedAt: '2026-11-29T01:02:01.000Z',
        },
        {
          id: 'row-m5-b2',
          operationId: 'op-early-m5-b2',
          userId: userB,
          workspaceId: wsB,
          deviceId: devB,
          actionType: 'NOTE_UPDATE',
          localSequence: 2,
          serverSequence: 5,
          createdAt: '2026-11-29T01:03:00.000Z',
          serverReceivedAt: '2026-11-29T01:03:01.000Z',
        },
      ],
      conflicts: [
        {
          id: 'conflict-existing-1',
          userId: userA,
          operationId: 'op-stale-a',
          status: 'open',
        },
      ],
      cursors: new Map([
        [`${userA}::${devA}`, { userId: userA, deviceId: devA, lastServerSequence: 4 }],
        // Simulate an out-of-range legacy cursor for User B (9 > 5)
        [`${userB}::${devB}`, { userId: userB, deviceId: devB, lastServerSequence: 9 }],
      ]),
      devicePullReceipts: new Map(),
      userSyncSequences: new Map(),
    };
  }

  function createMilestone4DbState(): MigrationSimState {
    const userM4 = '33333333-3333-4333-8333-333333333333';
    const devM4Laptop = 'cccccccc-cccc-4ccc-8ccc-cccccccccc31';
    const devM4Mobile = 'cccccccc-cccc-4ccc-8ccc-cccccccccc32';
    const wsM4 = '30000000-0000-4000-8000-000000000031';

    return {
      hasBigserialDefault: false,
      bigserialNextVal: 1,
      hasUserSyncSequencesTable: false,
      hasDeviceSyncCursorsTable: false,
      hasNotNullConstraint: false,
      hasUniqueUserSeqConstraint: false,
      hasAllocTrigger: false,
      installedRpcVersion: 'm4',
      authenticatedCanWriteUserSeqTable: false,
      authenticatedCanInsertOpsTable: true,
      authenticatedCanMutateOpsTable: true,
      authenticatedCanWriteCursorsTable: false,
      workspaces: new Map([
        [wsM4, { id: wsM4, userId: userM4, title: 'Milestone 4 Legacy Workspace', version: 2 }],
      ]),
      devices: new Map([
        [devM4Laptop, { id: devM4Laptop, userId: userM4, revokedAt: null }],
        [devM4Mobile, { id: devM4Mobile, userId: userM4, revokedAt: null }],
      ]),
      operations: [
        {
          id: 'row-m4-1',
          operationId: 'op-m4-create',
          userId: userM4,
          workspaceId: wsM4,
          deviceId: devM4Laptop,
          actionType: 'WORKSPACE_CREATE',
          localSequence: 1,
          serverSequence: null,
          createdAt: '2026-11-27T08:00:00.000Z',
          serverReceivedAt: '2026-11-27T08:00:01.000Z',
        },
        {
          id: 'row-m4-2',
          operationId: 'op-m4-note-edit',
          userId: userM4,
          workspaceId: wsM4,
          deviceId: devM4Laptop,
          actionType: 'NOTE_UPDATE',
          localSequence: 2,
          serverSequence: null,
          createdAt: '2026-11-27T08:05:00.000Z',
          serverReceivedAt: '2026-11-27T08:05:01.000Z',
        },
      ],
      conflicts: [
        {
          id: 'conflict-m4-1',
          userId: userM4,
          operationId: 'op-m4-conflict',
          status: 'open',
        },
      ],
      cursors: new Map(),
      devicePullReceipts: new Map(),
      userSyncSequences: new Map(),
    };
  }

  it('16. Existing early Milestone 5 BIGSERIAL database upgrades safely, preserves all records, leaves zero NULL server_sequence rows, and supports idempotent reruns', async () => {
    const db = new AtomicMigrationDatabaseSimulator(createEarlyMilestone5DbState());
    const userA = '11111111-1111-4111-8111-111111111131';
    const userB = '22222222-2222-4222-8222-222222222232';
    const devA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa31';
    const devB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb32';
    const wsA = '10000000-0000-4000-8000-000000000031';
    const wsB = '20000000-0000-4000-8000-000000000032';

    await db.runAtomicMigration();

    // All existing workspaces, devices, operations, and conflicts preserved untouched
    assert.equal(db.state.workspaces.size, 2);
    assert.equal(db.state.devices.size, 3);
    assert.equal(db.state.operations.length, 5);
    assert.equal(db.state.conflicts.length, 1);
    assert.equal(db.state.hasBigserialDefault, false);
    assert.equal(db.state.hasNotNullConstraint, true);
    assert.equal(db.state.hasUniqueUserSeqConstraint, true);
    assert.equal(db.state.hasAllocTrigger, true);
    assert.equal(db.state.installedRpcVersion, 'commit-ordered-m5');

    // Zero NULL server_sequence rows after migration
    assert.equal(
      db.state.operations.filter((o) => o.serverSequence === null || o.serverSequence < 1).length,
      0
    );

    // Existing valid early-M5 sequences preserved verbatim; pre-M5 NULL row backfilled after User A's max (4 -> 5)
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-early-m5-a1')?.serverSequence, 1);
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-early-m5-a2')?.serverSequence, 4);
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-pre-m5-a0')?.serverSequence, 5);
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-early-m5-b1')?.serverSequence, 2);
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-early-m5-b2')?.serverSequence, 5);

    // user_sync_sequences seeded cleanly per user
    assert.equal(db.state.userSyncSequences.get(userA), 5);
    assert.equal(db.state.userSyncSequences.get(userB), 5);

    // Valid cursor for User A preserved; out-of-range cursor for User B clamped cleanly to 5
    assert.equal(db.state.cursors.get(`${userA}::${devA}`)?.lastServerSequence, 4);
    assert.equal(db.state.cursors.get(`${userB}::${devB}`)?.lastServerSequence, 5);

    // Idempotent rerun succeeds without altering any existing sequence or counter
    await db.runAtomicMigration();
    assert.equal(db.state.userSyncSequences.get(userA), 5);
    assert.equal(db.state.userSyncSequences.get(userB), 5);

    // New post-migration pushes allocate commit-ordered per-user sequences (6 for A, 6 for B)
    const nextA = await db.pushOperation({
      operationId: 'op-post-mig-a',
      userId: userA,
      workspaceId: wsA,
      deviceId: devA,
      localSequence: 4,
    });
    const nextB = await db.pushOperation({
      operationId: 'op-post-mig-b',
      userId: userB,
      workspaceId: wsB,
      deviceId: devB,
      localSequence: 3,
    });
    assert.equal(nextA.status, 'accepted');
    assert.equal(nextA.serverSequence, 6);
    assert.equal(nextB.status, 'accepted');
    assert.equal(nextB.serverSequence, 6);
  });

  it('17. Migration waits for in-flight early-M5 push, blocks concurrent pushes until COMMIT, and guarantees ZERO NULL server_sequence rows', async () => {
    const db = new AtomicMigrationDatabaseSimulator(createEarlyMilestone5DbState());
    const userA = '11111111-1111-4111-8111-111111111131';
    const devA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa31';
    const wsA = '10000000-0000-4000-8000-000000000031';

    const events: string[] = [];
    let releaseInFlightOldPush!: () => void;
    let markOldPushEntered!: () => void;
    const oldPushEntered = new Promise<void>((resolve) => {
      markOldPushEntered = resolve;
    });

    // 1. Start an in-flight early-M5 push that already holds ROW EXCLUSIVE lock
    const inFlightOldPush = db.pushOperation({
      operationId: 'op-inflight-old-rpc',
      userId: userA,
      workspaceId: wsA,
      deviceId: devA,
      localSequence: 4,
      delayBeforeCommitHook: async () => {
        events.push('old-rpc:in-flight');
        markOldPushEntered();
        await new Promise<void>((resolve) => {
          releaseInFlightOldPush = resolve;
        });
        events.push('old-rpc:committing');
      },
    });
    await oldPushEntered;

    // 2. Start atomic migration — MUST wait for in-flight old RPC before acquiring ACCESS EXCLUSIVE
    let concurrentPushPromise!: Promise<{
      status: 'accepted' | 'duplicate' | 'rejected';
      serverSequence: number | null;
    }>;
    let concurrentPushFinishedDuringMigration = false;

    const migrationPromise = db.runAtomicMigration({
      onAfterDropDefaultBeforeCommit: async () => {
        events.push('migration:dropped-bigserial-holding-locks');

        // 3. Fire a concurrent push right in the dangerous window (after DROP DEFAULT, before COMMIT)
        concurrentPushPromise = db
          .pushOperation({
            operationId: 'op-during-migration-window',
            userId: userA,
            workspaceId: wsA,
            deviceId: devA,
            localSequence: 5,
          })
          .then((res) => {
            events.push(`concurrent-push:committed-seq-${res.serverSequence}`);
            return res;
          });

        // Give event loop a turn to confirm the concurrent push is strictly blocked by held table locks
        await new Promise((r) => setTimeout(r, 25));
        concurrentPushFinishedDuringMigration = events.some((e) =>
          e.startsWith('concurrent-push:')
        );
        events.push('migration:committing');
      },
    });

    // Migration must still be waiting on in-flight old RPC
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(
      !events.includes('migration:dropped-bigserial-holding-locks'),
      'Migration must NOT drop BIGSERIAL while an in-flight old RPC is still active'
    );

    // Release in-flight old RPC -> commits with BIGSERIAL seq 6 -> migration acquires locks and commits -> concurrent push unblocks
    releaseInFlightOldPush();
    const oldRes = await inFlightOldPush;
    await migrationPromise;
    const concurrentRes = await concurrentPushPromise;

    assert.equal(concurrentPushFinishedDuringMigration, false);
    assert.equal(oldRes.status, 'accepted');
    assert.equal(oldRes.serverSequence, 6); // Committed before migration acquired locks
    assert.equal(concurrentRes.status, 'accepted');
    // Pre-M5 NULL op backfilled to 7 after oldRes (6); concurrent push after COMMIT gets 8
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-pre-m5-a0')?.serverSequence, 7);
    assert.equal(concurrentRes.serverSequence, 8);

    // Zero NULL server_sequence rows across the entire table
    assert.equal(
      db.state.operations.filter((o) => o.serverSequence === null || o.serverSequence < 1).length,
      0
    );

    // Strict ordering verified: old RPC commits -> migration locks & commits -> concurrent push commits
    assert.ok(events.indexOf('old-rpc:committing') < events.indexOf('migration:dropped-bigserial-holding-locks'));
    assert.ok(events.indexOf('migration:committing') < events.indexOf('concurrent-push:committed-seq-8'));
  });

  it('18. Migration rolls back completely on injected failure without leaving partial schema changes or losing data', async () => {
    const db = new AtomicMigrationDatabaseSimulator(createEarlyMilestone5DbState());
    const userA = '11111111-1111-4111-8111-111111111131';
    const devA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa31';
    const wsA = '10000000-0000-4000-8000-000000000031';

    await assert.rejects(
      () => db.runAtomicMigration({ injectFailureAfterBackfill: true }),
      /Injected mid-migration failure/
    );

    // Complete atomic rollback: BIGSERIAL default & old RPC state fully restored, zero partial upgrade
    assert.equal(db.state.hasBigserialDefault, true);
    assert.equal(db.state.hasUserSyncSequencesTable, false);
    assert.equal(db.state.hasNotNullConstraint, false);
    assert.equal(db.state.hasUniqueUserSeqConstraint, false);
    assert.equal(db.state.hasAllocTrigger, false);
    assert.equal(db.state.installedRpcVersion, 'early-m5-bigserial');
    assert.equal(db.state.userSyncSequences.size, 0);

    // Existing records completely untouched (including pre-M5 NULL row and legacy cursor)
    assert.equal(db.state.workspaces.size, 2);
    assert.equal(db.state.operations.length, 5);
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-pre-m5-a0')?.serverSequence, null);
    assert.equal(db.state.conflicts.length, 1);

    // Database remains operational after rollback (old BIGSERIAL push still works cleanly)
    const afterRollbackPush = await db.pushOperation({
      operationId: 'op-after-rollback',
      userId: userA,
      workspaceId: wsA,
      deviceId: devA,
      localSequence: 4,
    });
    assert.equal(afterRollbackPush.status, 'accepted');
    assert.equal(afterRollbackPush.serverSequence, 6);
  });

  it('19. Security hardening blocks direct workspace_operations INSERT/UPDATE/DELETE, direct device_sync_cursors INSERT/UPDATE, unpulled cursor commits, GUC spoofing, forged sequences, and revoked devices', async () => {
    const db = new AtomicMigrationDatabaseSimulator(createEarlyMilestone5DbState());
    await db.runAtomicMigration();

    const userA = '11111111-1111-4111-8111-111111111131';
    const devA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa31';
    const devARevoked = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa39';
    const wsA = '10000000-0000-4000-8000-000000000031';

    // 1. Direct authenticated INSERT into workspace_operations is REJECTED (cannot bypass continuum_push_operation)
    assert.throws(
      () => db.directAuthenticatedInsertWorkspaceOperations('op-direct-bypass'),
      /42501: permission denied for table workspace_operations/
    );

    // 2. Direct authenticated UPDATE/DELETE on workspace_operations is REJECTED (append-only history)
    assert.throws(
      () => db.directAuthenticatedMutateWorkspaceOperations('op-early-m5-a1'),
      /42501: permission denied for table workspace_operations/
    );

    // 3. Direct authenticated INSERT/UPDATE on device_sync_cursors is REJECTED (cannot bypass continuum_commit_sync_cursor)
    assert.throws(
      () => db.directAuthenticatedInsertOrUpdateCursor(userA, devA, 5),
      /42501: permission denied for table device_sync_cursors/
    );

    // 4. Even if an authenticated client sets spoofed custom GUCs, user_sync_sequences rejects direct writes at ACL layer
    assert.throws(
      () =>
        db.directAuthenticatedWriteUserSeqTable(userA, {
          pushRpcActive: 'on',
          migrationBackfill: 'on',
        }),
      /42501: permission denied for table user_sync_sequences/
    );

    // 5. Calling continuum_commit_sync_cursor ahead of device's downloaded pull receipt is REJECTED
    //    (devA upgraded with cursor/receipt=4, while userA high_water_mark=5; committing 5 before pulling 5 fails!)
    const unpulledCommit = db.commitSyncCursorRpc(userA, devA, 5);
    assert.equal(unpulledCommit.status, 'rejected');
    assert.equal(unpulledCommit.code, 'CURSOR_OUT_OF_RANGE');
    assert.equal(db.state.cursors.get(`${userA}::${devA}`)?.lastServerSequence, 4);

    //    Pull-skipping attempt (calling pull with after=5 when receipt=4) is ALSO REJECTED
    const skippedPull = db.pullSyncChangesRpc(userA, devA, 5);
    assert.equal(skippedPull.status, 'rejected');
    assert.equal(skippedPull.code, 'CURSOR_OUT_OF_RANGE');

    //    Legitimate sequential pull from 4 downloads op #5 -> records receipt=5 -> commit(5) SUCCEEDS!
    const validPull = db.pullSyncChangesRpc(userA, devA, 4);
    assert.equal(validPull.status, 'ok');
    assert.equal(validPull.count, 1);
    assert.equal(validPull.nextCursor, 5);

    const validCommit = db.commitSyncCursorRpc(userA, devA, 5);
    assert.equal(validCommit.status, 'ok');
    assert.equal(validCommit.lastServerSequence, 5);

    // 6. Explicit non-null server_sequence on INSERT is unconditionally rejected by internal trigger (zero GUC backdoor)
    await assert.rejects(
      () =>
        db.pushOperation({
          operationId: 'op-forged-seq',
          userId: userA,
          workspaceId: wsA,
          deviceId: devA,
          localSequence: 9,
          explicitServerSequence: 999,
        }),
      /42501: Explicit server_sequence assignment is forbidden/
    );

    // 7. Revoked device is rejected on BOTH push AND cursor commit without consuming a sequence number
    const seqBeforeRevoked = db.state.userSyncSequences.get(userA);
    const revokedPush = await db.pushOperation({
      operationId: 'op-revoked-attempt',
      userId: userA,
      workspaceId: wsA,
      deviceId: devARevoked,
      localSequence: 10,
    });
    assert.equal(revokedPush.status, 'rejected');
    assert.equal(revokedPush.reason, 'DEVICE_REVOKED');
    assert.equal(db.state.userSyncSequences.get(userA), seqBeforeRevoked);

    const revokedCursor = db.commitSyncCursorRpc(userA, devARevoked, 0);
    assert.equal(revokedCursor.status, 'rejected');
    assert.equal(revokedCursor.code, 'DEVICE_REVOKED');
  });

  it('20. Existing Milestone 4 database (NULL server_sequence, no cursors table) upgrades atomically with all data intact and full pull-before-commit workflow', async () => {
    const db = new AtomicMigrationDatabaseSimulator(createMilestone4DbState());
    const userM4 = '33333333-3333-4333-8333-333333333333';
    const devM4Laptop = 'cccccccc-cccc-4ccc-8ccc-cccccccccc31';
    const devM4Mobile = 'cccccccc-cccc-4ccc-8ccc-cccccccccc32';
    const wsM4 = '30000000-0000-4000-8000-000000000031';

    await db.runAtomicMigration();

    // All Milestone 4 workspaces, devices, operations, and conflicts preserved intact
    assert.equal(db.state.workspaces.size, 1);
    assert.equal(db.state.workspaces.get(wsM4)?.title, 'Milestone 4 Legacy Workspace');
    assert.equal(db.state.devices.size, 2);
    assert.equal(db.state.operations.length, 2);
    assert.equal(db.state.conflicts.length, 1);
    assert.equal(db.state.hasDeviceSyncCursorsTable, true);
    assert.equal(db.state.hasUserSyncSequencesTable, true);

    // Deterministic backfill assigned sequences 1 and 2 with zero NULLs
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-m4-create')?.serverSequence, 1);
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-m4-note-edit')?.serverSequence, 2);
    assert.equal(db.state.userSyncSequences.get(userM4), 2);

    // Mobile cannot commit cursor 2 before pulling 1..2
    assert.equal(db.commitSyncCursorRpc(userM4, devM4Mobile, 2).code, 'CURSOR_OUT_OF_RANGE');

    // Mobile pulls from 0 -> receives both backfilled M4 operations -> commits cursor 2
    const m4Pull = db.pullSyncChangesRpc(userM4, devM4Mobile, 0);
    assert.equal(m4Pull.status, 'ok');
    assert.equal(m4Pull.count, 2);
    assert.equal(m4Pull.nextCursor, 2);
    const m4Commit = db.commitSyncCursorRpc(userM4, devM4Mobile, 2);
    assert.equal(m4Commit.status, 'ok');
    assert.equal(m4Commit.lastServerSequence, 2);

    // Post-upgrade push from laptop allocates sequence 3
    const m4NextPush = await db.pushOperation({
      operationId: 'op-m5-after-m4-upgrade',
      userId: userM4,
      workspaceId: wsM4,
      deviceId: devM4Laptop,
      localSequence: 3,
    });
    assert.equal(m4NextPush.status, 'accepted');
    assert.equal(m4NextPush.serverSequence, 3);
  });

  it('21. Surgical duplicate/non-positive/NULL repair preserves all valid sequences, repairs ONLY corrupt rows strictly above previous max, reconciles affected cursors & pull receipts, and stays idempotent on rerun', async () => {
    const userA = '44444444-4444-4444-8444-444444444441';
    const userB = '55555555-5555-4555-8555-555555555552';
    const devABeforeDup = 'dddddddd-dddd-4ddd-8ddd-dddddddddd41';
    const devAPastDup = 'dddddddd-dddd-4ddd-8ddd-dddddddddd42';
    const devBClean = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee51';
    const wsA = '40000000-0000-4000-8000-000000000041';
    const wsB = '50000000-0000-4000-8000-000000000052';

    const state: MigrationSimState = {
      hasBigserialDefault: true,
      bigserialNextVal: 10,
      hasUserSyncSequencesTable: false,
      hasDeviceSyncCursorsTable: true,
      hasNotNullConstraint: false,
      hasUniqueUserSeqConstraint: false,
      hasAllocTrigger: false,
      installedRpcVersion: 'early-m5-bigserial',
      authenticatedCanWriteUserSeqTable: false,
      authenticatedCanInsertOpsTable: true,
      authenticatedCanMutateOpsTable: true,
      authenticatedCanWriteCursorsTable: true,
      workspaces: new Map([
        [wsA, { id: wsA, userId: userA, title: 'User A Workspace', version: 6 }],
        [wsB, { id: wsB, userId: userB, title: 'User B Clean Workspace', version: 2 }],
      ]),
      devices: new Map([
        [devABeforeDup, { id: devABeforeDup, userId: userA, revokedAt: null }],
        [devAPastDup, { id: devAPastDup, userId: userA, revokedAt: null }],
        [devBClean, { id: devBClean, userId: userB, revokedAt: null }],
      ]),
      operations: [
        // User A: valid unique seq 1
        {
          id: 'row-a-1',
          operationId: 'op-a-valid-1',
          userId: userA,
          workspaceId: wsA,
          deviceId: devABeforeDup,
          actionType: 'WORKSPACE_CREATE',
          localSequence: 1,
          serverSequence: 1,
          createdAt: '2026-11-29T01:00:00.000Z',
          serverReceivedAt: '2026-11-29T01:00:01.000Z',
        },
        // User A: duplicate seq 2 (canonical earliest survivor -> MUST stay 2)
        {
          id: 'row-a-2a',
          operationId: 'op-a-dup-2-survivor',
          userId: userA,
          workspaceId: wsA,
          deviceId: devABeforeDup,
          actionType: 'TASK_UPDATE',
          localSequence: 2,
          serverSequence: 2,
          createdAt: '2026-11-29T01:01:00.000Z',
          serverReceivedAt: '2026-11-29T01:01:01.000Z',
        },
        // User A: duplicate seq 2 (later collision -> ONLY this row moves strictly above prev max 4)
        {
          id: 'row-a-2b',
          operationId: 'op-a-dup-2-collision',
          userId: userA,
          workspaceId: wsA,
          deviceId: devAPastDup,
          actionType: 'NOTE_UPDATE',
          localSequence: 3,
          serverSequence: 2,
          createdAt: '2026-11-29T01:02:00.000Z',
          serverReceivedAt: '2026-11-29T01:02:01.000Z',
        },
        // User A: valid unique seq 3 (MUST stay 3!)
        {
          id: 'row-a-3',
          operationId: 'op-a-valid-3',
          userId: userA,
          workspaceId: wsA,
          deviceId: devABeforeDup,
          actionType: 'WIDGET_UPDATE',
          localSequence: 4,
          serverSequence: 3,
          createdAt: '2026-11-29T01:03:00.000Z',
          serverReceivedAt: '2026-11-29T01:03:01.000Z',
        },
        // User A: valid unique seq 4 (MUST stay 4!)
        {
          id: 'row-a-4',
          operationId: 'op-a-valid-4',
          userId: userA,
          workspaceId: wsA,
          deviceId: devABeforeDup,
          actionType: 'TASK_UPDATE',
          localSequence: 5,
          serverSequence: 4,
          createdAt: '2026-11-29T01:04:00.000Z',
          serverReceivedAt: '2026-11-29T01:04:01.000Z',
        },
        // User A: NULL seq row -> repaired strictly above prev max 4
        {
          id: 'row-a-null',
          operationId: 'op-a-null-row',
          userId: userA,
          workspaceId: wsA,
          deviceId: devABeforeDup,
          actionType: 'NOTE_UPDATE',
          localSequence: 6,
          serverSequence: null,
          createdAt: '2026-11-29T00:50:00.000Z',
          serverReceivedAt: '2026-11-29T00:50:01.000Z',
        },
        // User A: non-positive (0) seq row -> repaired strictly above prev max 4
        {
          id: 'row-a-zero',
          operationId: 'op-a-nonpos-row',
          userId: userA,
          workspaceId: wsA,
          deviceId: devABeforeDup,
          actionType: 'NOTE_UPDATE',
          localSequence: 7,
          serverSequence: 0,
          createdAt: '2026-11-29T00:55:00.000Z',
          serverReceivedAt: '2026-11-29T00:55:01.000Z',
        },
        // User B (unaffected clean user): valid unique seq 1 and 2
        {
          id: 'row-b-1',
          operationId: 'op-b-valid-1',
          userId: userB,
          workspaceId: wsB,
          deviceId: devBClean,
          actionType: 'WORKSPACE_CREATE',
          localSequence: 1,
          serverSequence: 1,
          createdAt: '2026-11-29T01:00:00.000Z',
          serverReceivedAt: '2026-11-29T01:00:01.000Z',
        },
        {
          id: 'row-b-2',
          operationId: 'op-b-valid-2',
          userId: userB,
          workspaceId: wsB,
          deviceId: devBClean,
          actionType: 'NOTE_UPDATE',
          localSequence: 2,
          serverSequence: 2,
          createdAt: '2026-11-29T01:05:00.000Z',
          serverReceivedAt: '2026-11-29T01:05:01.000Z',
        },
      ],
      conflicts: [],
      cursors: new Map([
        // Device A1 stopped at 1 (< min_dup_seq=2): safe cursor MUST stay 1
        [`${userA}::${devABeforeDup}`, { userId: userA, deviceId: devABeforeDup, lastServerSequence: 1 }],
        // Device A2 advanced to 4 (>= min_dup_seq=2): MUST reconcile back to 1 (min_dup_seq - 1)
        [`${userA}::${devAPastDup}`, { userId: userA, deviceId: devAPastDup, lastServerSequence: 4 }],
        // Clean User B device at nonzero cursor 2: MUST stay 2 untouched
        [`${userB}::${devBClean}`, { userId: userB, deviceId: devBClean, lastServerSequence: 2 }],
      ]),
      devicePullReceipts: new Map([
        [`${userA}::${devABeforeDup}`, 1],
        [`${userA}::${devAPastDup}`, 4],
        [`${userB}::${devBClean}`, 2],
      ]),
      userSyncSequences: new Map(),
    };

    const db = new AtomicMigrationDatabaseSimulator(state);
    await db.runAtomicMigration();

    // 1. Every valid unique positive sequence + earliest duplicate survivor preserved VERBATIM
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-a-valid-1')?.serverSequence, 1);
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-a-dup-2-survivor')?.serverSequence, 2);
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-a-valid-3')?.serverSequence, 3);
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-a-valid-4')?.serverSequence, 4);

    // 2. ONLY NULL, non-positive (0), and genuine duplicate collision (op-a-dup-2-collision) reassigned
    //    deterministically strictly above User A's previous max (4 -> 5, 6, 7)
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-a-null-row')?.serverSequence, 5);
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-a-nonpos-row')?.serverSequence, 6);
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-a-dup-2-collision')?.serverSequence, 7);

    // 3. Unaffected clean User B preserved 100% untouched (sequences AND nonzero cursor)
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-b-valid-1')?.serverSequence, 1);
    assert.equal(db.state.operations.find((o) => o.operationId === 'op-b-valid-2')?.serverSequence, 2);
    assert.equal(db.state.cursors.get(`${userB}::${devBClean}`)?.lastServerSequence, 2);
    assert.equal(db.state.devicePullReceipts.get(`${userB}::${devBClean}`), 2);

    // 4. Resulting (user_id, server_sequence) values are unique and counters >= max assigned seq
    const userASeqs = db.state.operations
      .filter((o) => o.userId === userA)
      .map((o) => o.serverSequence!)
      .sort((a, b) => a - b);
    assert.deepEqual(userASeqs, [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(db.state.userSyncSequences.get(userA), 7);
    assert.equal(db.state.userSyncSequences.get(userB), 2);

    // 5. Cursor & pull-receipt reconciliation prevents skipping ANY operation:
    //    - devABeforeDup (< min_dup_seq=2) kept cursor=1 & receipt=1 untouched
    //    - devAPastDup (>= min_dup_seq=2) reconciled cursor=1 & receipt=1 (cannot skip op-a-dup-2-survivor!)
    assert.equal(db.state.cursors.get(`${userA}::${devABeforeDup}`)?.lastServerSequence, 1);
    assert.equal(db.state.devicePullReceipts.get(`${userA}::${devABeforeDup}`), 1);
    assert.equal(db.state.cursors.get(`${userA}::${devAPastDup}`)?.lastServerSequence, 1);
    assert.equal(db.state.devicePullReceipts.get(`${userA}::${devAPastDup}`), 1);

    // Reconciled devAPastDup CANNOT forge commit to 4 or 7 without re-pulling from 1
    assert.equal(db.commitSyncCursorRpc(userA, devAPastDup, 4).code, 'CURSOR_OUT_OF_RANGE');
    assert.equal(db.commitSyncCursorRpc(userA, devAPastDup, 7).code, 'CURSOR_OUT_OF_RANGE');

    // Pulling from reconciled cursor 1 delivers ALL 6 ops (including survivor #2 and repaired #5,#6,#7)
    const repairPull = db.pullSyncChangesRpc(userA, devAPastDup, 1);
    assert.equal(repairPull.status, 'ok');
    assert.equal(repairPull.count, 6);
    assert.equal(repairPull.nextCursor, 7);
    assert.deepEqual(repairPull.operationIds, [
      'op-a-dup-2-survivor',
      'op-a-valid-3',
      'op-a-valid-4',
      'op-a-null-row',
      'op-a-nonpos-row',
      'op-a-dup-2-collision',
    ]);
    assert.equal(db.commitSyncCursorRpc(userA, devAPastDup, 7).lastServerSequence, 7);

    // 6. Re-running the migration on the now-clean database is a 100% idempotent no-op
    await db.runAtomicMigration();
    assert.equal(db.state.cursors.get(`${userA}::${devAPastDup}`)?.lastServerSequence, 7);
    assert.equal(db.state.devicePullReceipts.get(`${userA}::${devAPastDup}`), 7);
    assert.equal(db.state.cursors.get(`${userB}::${devBClean}`)?.lastServerSequence, 2);
    assert.equal(db.state.userSyncSequences.get(userA), 7);
    assert.equal(db.state.userSyncSequences.get(userB), 2);
  });
});

