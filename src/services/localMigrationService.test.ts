import 'fake-indexeddb/auto';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ContinuumDexieDB } from '../database/dexieDb';
import { DexieWorkspaceRepository } from '../database/dexieRepository';
import type { SupabaseWorkspaceRepository } from '../database/supabaseRepository';
import { buildLocalOperation } from '../sync/syncContract';
import { createWorkspaceRecord } from '../utils/workspaceLogic';
import { generateUuid, isValidUuid } from './deviceIdentityService';
import { localMigrationService } from './localMigrationService';

function uniqueDbName(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

describe('localMigrationService (explicit local-to-cloud identity migration)', () => {
  it('detects local-only identities, refuses merging another Supabase UUID, preserves operationIds, and prevents duplicate imports', async () => {
    const db = new ContinuumDexieDB(uniqueDbName('continuum_migration'));
    const localRepo = new DexieWorkspaceRepository(db);

    const localOwnerId = 'usr-local-offline-builder';
    const otherSupabaseUserId = generateUuid();
    const targetSupabaseUserId = generateUuid();
    const activeDeviceId = generateUuid();

    const nowIso = new Date().toISOString();
    // Seed local-only workspace + operation + snapshot
    const localWs = createWorkspaceRecord({
      id: 'ws-local-draft-1',
      ownerId: localOwnerId,
      deviceId: 'dev-local-1',
      name: 'Offline Research Draft',
      description: 'Created before signing into Supabase',
      category: 'Research',
      nowIso,
    });

    const localOp = buildLocalOperation({
      workspaceId: localWs.id,
      workspaceName: localWs.name,
      deviceId: 'dev-local-1',
      deviceName: 'Local Laptop',
      userId: localOwnerId,
      actionType: 'WORKSPACE_CREATE',
      summary: 'Created local workspace',
      payload: { name: localWs.name },
      baseVersion: 0,
      localSequence: 7,
      version: 1,
      nowIso,
    });

    await localRepo.saveWorkspaceWithOperation(localOwnerId, localWs, localOp);
    await localRepo.saveSnapshot(localOwnerId, {
      id: 'snap-local-1',
      ownerId: localOwnerId,
      schemaVersion: 2,
      storageOrigin: 'local',
      workspaceId: localWs.id,
      workspaceName: localWs.name,
      version: 1,
      label: 'Local Checkpoint 1',
      trigger: 'manual',
      createdAt: new Date().toISOString(),
      deviceId: 'dev-local-1',
      deviceName: 'Local Laptop',
      summary: 'Before cloud migration',
      statePayload: {
        name: localWs.name,
        description: localWs.description,
        category: localWs.category,
        data: localWs.data,
        uiState: localWs.uiState,
        navigationState: localWs.navigationState,
        workflowState: localWs.workflowState,
      },
    });

    // Seed another real Supabase user's workspace in the same browser IndexedDB
    const otherCloudWs = createWorkspaceRecord({
      id: generateUuid(),
      ownerId: otherSupabaseUserId,
      deviceId: generateUuid(),
      name: 'Another User Private Workspace',
      description: 'Must NEVER be offered for migration',
      category: 'Engineering',
      nowIso,
    });
    await localRepo.saveWorkspace(otherSupabaseUserId, otherCloudWs);

    // 1. Detection must ONLY return non-UUID local owner, never another Supabase user's UUID
    const candidates = await localMigrationService.detectLocalMigrationCandidates(
      targetSupabaseUserId,
      db
    );
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].sourceOwnerId, localOwnerId);
    assert.equal(candidates[0].workspaceCount, 1);
    assert.equal(candidates[0].operationCount, 1);
    assert.equal(candidates[0].snapshotCount, 1);

    // Stub cloud repository capturing cloud writes
    const cloudSavedWorkspaces: string[] = [];
    const cloudSavedOpIds: string[] = [];
    const cloudSavedSnaps: string[] = [];
    const mockCloudRepo = {
      saveWorkspace: async (ws: typeof localWs) => {
        cloudSavedWorkspaces.push(ws.id);
        return ws;
      },
      insertOperation: async (op: typeof localOp) => {
        cloudSavedOpIds.push(op.operationId);
        return { inserted: true, duplicate: false, serverReceivedAt: new Date().toISOString(), error: null };
      },
      createSnapshot: async (snap: { id: string }) => {
        cloudSavedSnaps.push(snap.id);
        return { ...snap, storageOrigin: 'cloud' };
      },
    } as unknown as SupabaseWorkspaceRepository;

    // 2. Refuses merging two real Supabase UUID accounts
    const rejected = await localMigrationService.importLocalIdentityToCloud({
      targetSupabaseUserId,
      sourceOwnerId: otherSupabaseUserId,
      activeDeviceId,
      dbOverride: db,
      localRepoOverride: localRepo,
      cloudRepoOverride: mockCloudRepo,
    });
    assert.equal(rejected.ok, false);

    // 3. Explicit user-confirmed import succeeds, generates PostgreSQL UUIDs, preserves original operationId & localSequence
    const result = await localMigrationService.importLocalIdentityToCloud({
      targetSupabaseUserId,
      sourceOwnerId: localOwnerId,
      activeDeviceId,
      deleteLocalSourceAfterImport: false,
      dbOverride: db,
      localRepoOverride: localRepo,
      cloudRepoOverride: mockCloudRepo,
    });

    assert.equal(result.ok, true);
    assert.equal(result.alreadyImported, false);
    assert.equal(result.importedWorkspaces.length, 1);
    assert.equal(isValidUuid(result.importedWorkspaces[0].id), true);
    assert.equal(result.importedWorkspaces[0].ownerId, targetSupabaseUserId);
    assert.equal(result.importedOperations.length, 1);
    assert.equal(result.importedOperations[0].operationId, localOp.operationId);
    assert.equal(result.importedOperations[0].localSequence, 7);
    assert.equal(cloudSavedWorkspaces.length, 1);
    assert.equal(cloudSavedOpIds[0], localOp.operationId);
    assert.equal(cloudSavedSnaps.length, 1);

    // Original local workspace remains untouched when deleteLocalSourceAfterImport is false
    const originalStillPresent = await localRepo.getWorkspaceById(localOwnerId, localWs.id);
    assert.ok(originalStillPresent);

    // 4. Duplicate import attempt is blocked cleanly
    const secondRun = await localMigrationService.importLocalIdentityToCloud({
      targetSupabaseUserId,
      sourceOwnerId: localOwnerId,
      activeDeviceId,
      dbOverride: db,
      localRepoOverride: localRepo,
      cloudRepoOverride: mockCloudRepo,
    });
    assert.equal(secondRun.ok, true);
    assert.equal(secondRun.alreadyImported, true);
    assert.equal(cloudSavedWorkspaces.length, 1);

    // No longer shows up as pending candidate
    const afterCandidates = await localMigrationService.detectLocalMigrationCandidates(
      targetSupabaseUserId,
      db
    );
    assert.equal(afterCandidates.length, 0);

    await db.delete();
  });
});
