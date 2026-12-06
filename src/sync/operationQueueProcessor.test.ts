import 'fake-indexeddb/auto';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Dexie from 'dexie';
import { ContinuumDexieDB } from '../database/dexieDb';
import { DexieWorkspaceRepository } from '../database/dexieRepository';
import {
  OperationQueueProcessor,
  computeBackoffDelayMs,
  summarizeOperations,
} from './operationQueueProcessor';
import { buildLocalOperation } from './syncContract';
import {
  NotConfiguredSyncTransport,
  type SyncTransport,
  type SyncTransportResult,
} from './syncTransport';
import { authService } from '../services/authService';
import {
  resetContinuumStoreForTest,
  useContinuumStore,
} from '../stores/useContinuumStore';
import type { SyncOperationRecord } from '../types/continuum';

function makeDbName(prefix: string): string {
  return `continuum_m3_${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function makeOp(overrides: Partial<SyncOperationRecord> & { workspaceId: string; localSequence: number }): SyncOperationRecord {
  const base = buildLocalOperation({
    workspaceId: overrides.workspaceId,
    workspaceName: overrides.workspaceName ?? `Workspace ${overrides.workspaceId}`,
    deviceId: 'dev-local-1',
    deviceName: 'MacBook Pro',
    userId: overrides.userId ?? 'usr-m3-test',
    actionType: overrides.actionType ?? 'TASK_UPDATE',
    summary: overrides.summary ?? `Op #${overrides.localSequence}`,
    payload: overrides.payload ?? { seq: overrides.localSequence },
    baseVersion: overrides.baseVersion ?? overrides.localSequence - 1,
    localSequence: overrides.localSequence,
    version: overrides.version ?? overrides.localSequence,
    nowIso: overrides.timestamp ?? new Date(1_760_000_000_000 + overrides.localSequence * 1000).toISOString(),
  });
  return { ...base, ...overrides };
}

describe('Milestone 3 — Durable Operation Outbox, Retry Strategy & Offline Recovery', () => {
  it('computes bounded exponential backoff delays cleanly (2s -> 4s -> 8s -> 16s -> 32s -> 60s max)', () => {
    assert.equal(computeBackoffDelayMs(1), 2_000);
    assert.equal(computeBackoffDelayMs(2), 4_000);
    assert.equal(computeBackoffDelayMs(3), 8_000);
    assert.equal(computeBackoffDelayMs(4), 16_000);
    assert.equal(computeBackoffDelayMs(5), 32_000);
    assert.equal(computeBackoffDelayMs(6), 60_000);
    assert.equal(computeBackoffDelayMs(12), 60_000);
  });

  it('upgrades an existing v2 Dexie database to v3 cleanly while preserving queued operations and adding retry defaults', async () => {
    const dbName = makeDbName('v2_to_v3');

    // Create a legacy v2 database first
    const legacyDb = new Dexie(dbName);
    legacyDb.version(1).stores({
      workspaces: 'id, ownerId, category, syncStatus, lastModifiedAt',
      snapshots: 'id, workspaceId, createdAt',
      devices: 'id, lastActiveAt, revoked',
      operations: 'operationId, workspaceId, status, timestamp',
      metadata: 'key, ownerId, updatedAt',
    });
    legacyDb.version(2).stores({
      workspaces:
        'id, ownerId, [ownerId+category], [ownerId+lastModifiedAt], syncStatus, schemaVersion',
      snapshots: 'id, ownerId, workspaceId, [ownerId+workspaceId], createdAt',
      devices: 'id, ownerId, [ownerId+revoked], lastActiveAt',
      operations:
        'operationId, ownerId, workspaceId, [ownerId+workspaceId], [ownerId+status], [ownerId+localSequence], timestamp',
      conflicts: 'id, ownerId, workspaceId, [ownerId+status]',
      activities: 'id, ownerId, workspaceId, timestamp',
      metadata: 'key, ownerId, updatedAt',
    });
    await legacyDb.open();
    await legacyDb.table('operations').put({
      operationId: 'op-legacy-v2',
      ownerId: 'usr-v2',
      userId: 'usr-v2',
      workspaceId: 'ws-legacy',
      workspaceName: 'Legacy Workspace',
      deviceId: 'dev-1',
      deviceName: 'Laptop',
      actionType: 'NOTE_UPDATE',
      summary: 'Legacy v2 note edit',
      baseVersion: 1,
      localSequence: 1,
      status: 'pending_local',
      version: 2,
      timestamp: '2026-11-20T10:00:00.000Z',
      idempotencyKey: 'idem-legacy-v2',
    });
    legacyDb.close();

    // Re-open using ContinuumDexieDB (v3)
    const upgradedDb = new ContinuumDexieDB(dbName);
    await upgradedDb.open();
    const record = await upgradedDb.operations.get('op-legacy-v2');
    assert.ok(record);
    assert.equal(record.retryCount, 0);
    assert.equal(record.nextRetryAt, null);
    assert.equal(record.lastAttemptAt, null);
    assert.equal(record.lastError, null);
    assert.equal(record.status, 'pending_local');
    upgradedDb.close();
  });

  it('never falsely marks operations acknowledged when cloud backend is not configured', async () => {
    const db = new ContinuumDexieDB(makeDbName('not_configured'));
    const repo = new DexieWorkspaceRepository(db);
    const transport = new NotConfiguredSyncTransport();
    const processor = new OperationQueueProcessor(repo, transport);
    const ownerId = 'usr-honest';

    const op = makeOp({ workspaceId: 'ws-1', localSequence: 1, userId: ownerId });
    await repo.appendOperation(ownerId, op);

    const report = await processor.processOutbox(ownerId, { browserOnline: true });
    assert.equal(report.acknowledged, 0);
    assert.equal(report.skippedReason, 'backend_not_configured');

    const stored = await repo.listOperations(ownerId);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].status, 'queued');
    assert.equal(stored[0].operationId, op.operationId);
    assert.equal(stored[0].acknowledgedAt ?? null, null);

    db.close();
  });

  it('processes operations strictly FIFO per workspace while keeping independent workspaces unblocked', async () => {
    const db = new ContinuumDexieDB(makeDbName('fifo_multi_ws'));
    const repo = new DexieWorkspaceRepository(db);
    const ownerId = 'usr-fifo';

    // Interleave operations across ws-A (seq 1, 3) and ws-B (seq 2, 4)
    const opA1 = makeOp({ workspaceId: 'ws-A', localSequence: 1, userId: ownerId });
    const opB1 = makeOp({ workspaceId: 'ws-B', localSequence: 2, userId: ownerId });
    const opA2 = makeOp({ workspaceId: 'ws-A', localSequence: 3, userId: ownerId });
    const opB2 = makeOp({ workspaceId: 'ws-B', localSequence: 4, userId: ownerId });

    // Enqueue intentionally out of order to verify sorting by localSequence ASC
    await repo.appendOperation(ownerId, opA2);
    await repo.appendOperation(ownerId, opB2);
    await repo.appendOperation(ownerId, opA1);
    await repo.appendOperation(ownerId, opB1);

    const sentOrder: string[] = [];
    const mockTransport: SyncTransport = {
      mode: 'test-mock',
      isConfigured: () => true,
      async sendOperation(op): Promise<SyncTransportResult> {
        sentOrder.push(`${op.workspaceId}#${op.localSequence}`);
        // Fail ws-A's head operation transiently; ws-B must STILL succeed!
        if (op.operationId === opA1.operationId) {
          return { outcome: 'transient_error', reason: 'Temporary 503 on ws-A' };
        }
        return {
          outcome: 'acknowledged',
          serverVersion: op.version,
          acknowledgedAt: new Date().toISOString(),
        };
      },
    };

    const processor = new OperationQueueProcessor(repo, mockTransport);
    const fixedNow = 1_760_000_100_000;
    const report = await processor.processOutbox(ownerId, {
      browserOnline: true,
      nowMs: fixedNow,
    });

    // ws-A stopped after opA1 failed (did NOT jump ahead to opA2); ws-B acknowledged BOTH opB1 then opB2 in order
    assert.ok(sentOrder.includes('ws-A#1'));
    assert.ok(!sentOrder.includes('ws-A#3'), 'FIFO violated: ws-A#3 must not run before ws-A#1 succeeds');
    const b1Idx = sentOrder.indexOf('ws-B#2');
    const b2Idx = sentOrder.indexOf('ws-B#4');
    assert.ok(b1Idx !== -1 && b2Idx !== -1 && b1Idx < b2Idx, 'ws-B must run in strict FIFO order independently of ws-A');

    assert.equal(report.acknowledged, 2);
    assert.equal(report.retried, 1);

    const allOps = await repo.listOperations(ownerId);
    const storedA1 = allOps.find((o) => o.operationId === opA1.operationId)!;
    const storedA2 = allOps.find((o) => o.operationId === opA2.operationId)!;
    const storedB1 = allOps.find((o) => o.operationId === opB1.operationId)!;
    const storedB2 = allOps.find((o) => o.operationId === opB2.operationId)!;

    assert.equal(storedA1.status, 'retry_required');
    assert.equal(storedA1.retryCount, 1);
    assert.equal(storedA1.nextRetryAt, new Date(fixedNow + 2_000).toISOString());
    assert.equal(storedA1.lastError, 'Temporary 503 on ws-A');
    assert.equal(storedA2.status, 'pending_local');
    assert.equal(storedB1.status, 'acknowledged');
    assert.equal(storedB2.status, 'acknowledged');

    db.close();
  });

  it('preserves identical operationId across retries, respects backoff window, and completes when retry succeeds', async () => {
    const db = new ContinuumDexieDB(makeDbName('retry_idempotency'));
    const repo = new DexieWorkspaceRepository(db);
    const ownerId = 'usr-retry';

    const op = makeOp({ workspaceId: 'ws-retry', localSequence: 1, userId: ownerId });
    await repo.appendOperation(ownerId, op);

    const seenOperationIds: string[] = [];
    let attempt = 0;

    const flakyTransport: SyncTransport = {
      mode: 'test-mock',
      isConfigured: () => true,
      async sendOperation(currentOp): Promise<SyncTransportResult> {
        attempt += 1;
        seenOperationIds.push(currentOp.operationId);
        if (attempt < 3) {
          return { outcome: 'transient_error', reason: `Network timeout #${attempt}` };
        }
        return {
          outcome: 'acknowledged',
          serverVersion: currentOp.version,
          acknowledgedAt: new Date(1_760_000_020_000).toISOString(),
        };
      },
    };

    const processor = new OperationQueueProcessor(repo, flakyTransport);
    const t0 = 1_760_000_000_000;

    // Attempt 1 fails -> backoff 2s
    const r1 = await processor.processOutbox(ownerId, { browserOnline: true, nowMs: t0 });
    assert.equal(r1.retried, 1);

    // Calling before backoff expires (t0 + 500ms) must wait without duplicate transmission
    const rWait = await processor.processOutbox(ownerId, {
      browserOnline: true,
      nowMs: t0 + 500,
    });
    assert.equal(rWait.processed, 0);
    assert.equal(rWait.skippedReason, 'backoff_waiting');
    assert.equal(attempt, 1);

    // Attempt 2 at t0 + 2500ms fails -> retryCount becomes 2, backoff 4s
    const r2 = await processor.processOutbox(ownerId, {
      browserOnline: true,
      nowMs: t0 + 2_500,
    });
    assert.equal(r2.retried, 1);

    const afterR2 = (await repo.listOperations(ownerId))[0];
    assert.equal(afterR2.retryCount, 2);
    assert.equal(afterR2.nextRetryAt, new Date(t0 + 2_500 + 4_000).toISOString());

    // Attempt 3 at t0 + 7000ms succeeds -> acknowledged
    const r3 = await processor.processOutbox(ownerId, {
      browserOnline: true,
      nowMs: t0 + 7_000,
    });
    assert.equal(r3.acknowledged, 1);

    // operationId must remain identical across all 3 attempts
    assert.deepEqual(seenOperationIds, [op.operationId, op.operationId, op.operationId]);

    const finalOp = (await repo.listOperations(ownerId))[0];
    assert.equal(finalOp.status, 'acknowledged');
    assert.equal(finalOp.lastError, null);
    assert.equal(finalOp.nextRetryAt, null);

    db.close();
  });

  it('prevents duplicate concurrent processing via single-flight lock and recovers interrupted sending ops on restart', async () => {
    const dbName = makeDbName('single_flight_and_crash');
    const db = new ContinuumDexieDB(dbName);
    const repo = new DexieWorkspaceRepository(db);
    const ownerId = 'usr-lock';

    const op = makeOp({ workspaceId: 'ws-lock', localSequence: 1, userId: ownerId });
    await repo.appendOperation(ownerId, op);

    let sendCalls = 0;
    let releaseTransport!: () => void;
    const blockingTransport: SyncTransport = {
      mode: 'test-mock',
      isConfigured: () => true,
      sendOperation: async (currentOp) => {
        sendCalls += 1;
        await new Promise<void>((resolve) => {
          releaseTransport = resolve;
        });
        return {
          outcome: 'acknowledged',
          serverVersion: currentOp.version,
          acknowledgedAt: new Date().toISOString(),
        };
      },
    };

    const processor = new OperationQueueProcessor(repo, blockingTransport);

    // Start first processing run (pauses inside transport)
    const run1 = processor.processOutbox(ownerId, { browserOnline: true });
    // Yield a microtask so run1 acquires the lock and enters sendOperation
    await new Promise((r) => setTimeout(r, 15));

    // Second concurrent call MUST be skipped immediately
    const run2 = await processor.processOutbox(ownerId, { browserOnline: true });
    assert.equal(run2.skippedReason, 'already_processing');
    assert.equal(sendCalls, 1);

    releaseTransport();
    const res1 = await run1;
    assert.equal(res1.acknowledged, 1);
    assert.equal(sendCalls, 1);

    // Simulate a browser crash mid-flight by inserting a stuck 'sending' operation
    const crashedOp = makeOp({
      workspaceId: 'ws-lock',
      localSequence: 2,
      userId: ownerId,
      status: 'sending',
    });
    await repo.appendOperation(ownerId, crashedOp);

    // Restart with a fresh processor & fresh DB connection
    db.close();
    const restartedDb = new ContinuumDexieDB(dbName);
    const restartedRepo = new DexieWorkspaceRepository(restartedDb);
    const restartedProcessor = new OperationQueueProcessor(
      restartedRepo,
      new NotConfiguredSyncTransport()
    );

    const recoveredCount = await restartedProcessor.recoverInterrupted(ownerId);
    assert.equal(recoveredCount, 1);

    const opsAfterRestart = await restartedRepo.listOperations(ownerId);
    const recoveredOp = opsAfterRestart.find((o) => o.operationId === crashedOp.operationId)!;
    assert.equal(recoveredOp.status, 'queued');
    assert.equal(recoveredOp.operationId, crashedOp.operationId);

    restartedDb.close();
  });

  it('supports full offline editing via Zustand store, restart queue recovery, and honest summary metrics', async () => {
    const dbName = makeDbName('offline_store_e2e');
    const db1 = new ContinuumDexieDB(dbName);
    const repo1 = new DexieWorkspaceRepository(db1);
    resetContinuumStoreForTest(repo1, new NotConfiguredSyncTransport());

    const session = authService.createAutostartDemoSession();
    await useContinuumStore.getState().hydrateForSession(session);

    // Simulate going offline
    useContinuumStore.setState((s) => ({
      connectivity: {
        ...s.connectivity,
        browserOnline: false,
        lastOfflineAt: new Date().toISOString(),
      },
    }));

    // Perform offline workspace creation, note edit, task creation & completion, and workflow update
    const ws = useContinuumStore.getState().createWorkspace({
      name: 'Offline Field Incident',
      description: 'Created completely offline during flight',
      category: 'Operations',
    });
    useContinuumStore.getState().addNote(ws.id, 'Offline Diagnostics', 'Captured while disconnected');
    const task = useContinuumStore.getState().addTask(ws.id, {
      title: 'Verify offline outbox durability',
      priority: 'high',
      assignee: 'Alex Chen',
      dueDate: '2026-12-10',
    });
    assert.ok(task);
    useContinuumStore.getState().updateTaskStatus(ws.id, task.id, 'done');
    const firstStep = useContinuumStore
      .getState()
      .workspaces.find((w) => w.id === ws.id)!.workflowState.steps[0];
    useContinuumStore.getState().updateWorkflowStepStatus(ws.id, firstStep.id, 'completed');

    await useContinuumStore.getState().flushPendingWrites();

    // Processing queue while offline skips cleanly and preserves all ops
    const offlineReport = await useContinuumStore.getState().processSyncQueue();
    assert.equal(offlineReport.skippedReason, 'offline');
    assert.equal(offlineReport.acknowledged, 0);

    const offlineSummary = summarizeOperations(useContinuumStore.getState().syncOperations, {
      isProcessing: false,
      backendConfigured: false,
      lastAttemptAt: null,
      lastMessage: null,
    });
    assert.ok(offlineSummary.pendingCount >= 5, 'All 5 offline mutations must be queued');

    // Simulate full browser restart (close DB, reset store, open fresh DB instance)
    db1.close();
    const db2 = new ContinuumDexieDB(dbName);
    const repo2 = new DexieWorkspaceRepository(db2);
    resetContinuumStoreForTest(repo2, new NotConfiguredSyncTransport());

    await useContinuumStore.getState().hydrateForSession(session);

    const restoredWs = useContinuumStore
      .getState()
      .workspaces.find((w) => w.id === ws.id);
    assert.ok(restoredWs, 'Offline-created workspace must survive restart');
    assert.equal(restoredWs.data.notes[0].title, 'Offline Diagnostics');
    assert.equal(restoredWs.data.tasks[0].status, 'done');
    assert.equal(restoredWs.workflowState.steps[0].status, 'completed');

    // Return online and trigger queue processing -> promotes pending_local to queued, ZERO false acks
    useContinuumStore.setState((s) => ({
      connectivity: {
        ...s.connectivity,
        browserOnline: true,
        lastOnlineAt: new Date().toISOString(),
      },
    }));
    const onlineReport = await useContinuumStore.getState().processSyncQueue();
    assert.equal(onlineReport.skippedReason, 'backend_not_configured');
    assert.equal(onlineReport.acknowledged, 0);

    const restoredOpsForWs = useContinuumStore
      .getState()
      .syncOperations.filter((o) => o.workspaceId === ws.id);
    assert.equal(restoredOpsForWs.length, 5);
    for (const op of restoredOpsForWs) {
      assert.equal(op.status, 'queued');
    }

    db2.close();
  });
});
