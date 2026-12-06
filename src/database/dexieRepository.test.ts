import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import Dexie from 'dexie';
import { DEFAULT_PREFERENCES, DEMO_DEVICES, DEMO_USER, DEMO_WORKSPACES } from '../data/demoSeed';
import { SCHEMA_VERSION, type WorkspaceRecord } from '../types/continuum';
import { createWorkspaceRecord } from '../utils/workspaceLogic';
import { ContinuumDexieDB } from './dexieDb';
import { DexieWorkspaceRepository } from './dexieRepository';
import { sanitizeWorkspaceRecord, stripSensitiveFields } from './recordSanitizer';

function uniqueDbName(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

test('database migration upgrades legacy v1 records to v2 without losing user data', async () => {
  const dbName = uniqueDbName('continuum_mig');

  // 1. Open database strictly at version 1 and write legacy records missing v2 fields
  const legacyDb = new Dexie(dbName);
  legacyDb.version(1).stores({
    workspaces: 'id, ownerId, category, syncStatus, lastModifiedAt',
    snapshots: 'id, workspaceId, createdAt',
    devices: 'id, lastActiveAt, revoked',
    operations: 'operationId, workspaceId, status, timestamp',
    metadata: 'key, ownerId, updatedAt',
  });
  await legacyDb.open();

  await legacyDb.table('workspaces').put({
    id: 'ws-legacy-1',
    schemaVersion: 1,
    ownerId: 'usr-legacy-01',
    name: 'Legacy Pre-Upgrade Workspace',
    description: 'Stored under schema v1',
    category: 'Engineering',
    version: 3,
    syncStatus: 'synced',
    pendingOperationsCount: 0,
    lastModifiedAt: '2026-10-01T12:00:00Z',
    lastSyncedAt: '2026-10-01T12:00:00Z',
    lastActiveDeviceId: 'dev-1',
    data: { notes: [], tasks: [], widgets: [] },
    uiState: { activeTab: 'notes' },
    // Intentionally omit navigationState and workflowState to test upgrade normalization
  });

  await legacyDb.table('operations').put({
    operationId: 'op-legacy-1',
    workspaceId: 'ws-legacy-1',
    workspaceName: 'Legacy Pre-Upgrade Workspace',
    deviceId: 'dev-1',
    deviceName: 'Legacy Laptop',
    actionType: 'WORKSPACE_UPDATE',
    summary: 'Legacy v1 edit',
    status: 'pending_local',
    version: 3,
    timestamp: '2026-10-01T12:00:00Z',
    idempotencyKey: 'idem-legacy-1',
  });
  legacyDb.close();

  // 2. Reopen with ContinuumDexieDB (version 2) and verify migration ran cleanly
  const upgradedDb = new ContinuumDexieDB(dbName);
  const repo = new DexieWorkspaceRepository(upgradedDb);

  const migrated = await repo.getWorkspaceById('usr-legacy-01', 'ws-legacy-1');
  assert.ok(migrated, 'Legacy workspace must survive v1 -> v2 upgrade');
  assert.equal(migrated.name, 'Legacy Pre-Upgrade Workspace');
  assert.equal(migrated.schemaVersion, SCHEMA_VERSION);
  assert.equal(migrated.localRevision, 3);
  assert.equal(migrated.uiState.activeTab, 'notes');
  assert.equal(migrated.uiState.scrollPosition, 0);
  assert.equal(migrated.navigationState.route, '/workspaces/ws-legacy-1');

  const migratedOps = await repo.listOperations('usr-demo-alex-01', 'ws-legacy-1');
  assert.equal(migratedOps.length, 1);
  assert.equal(migratedOps[0].baseVersion, 2);
  assert.equal(typeof migratedOps[0].localSequence, 'number');

  await upgradedDb.delete();
});

test('data isolation keeps separate local user identities completely partitioned', async () => {
  const db = new ContinuumDexieDB(uniqueDbName('continuum_iso'));
  const repo = new DexieWorkspaceRepository(db);

  const wsAlice = createWorkspaceRecord({
    id: 'ws-alice-1',
    ownerId: 'usr-alice',
    deviceId: 'dev-alice',
    name: 'Alice Architecture Plan',
    description: 'Private to Alice',
    category: 'Engineering',
    nowIso: '2026-11-28T21:00:00Z',
  });

  const wsBob = createWorkspaceRecord({
    id: 'ws-bob-1',
    ownerId: 'usr-bob',
    deviceId: 'dev-bob',
    name: 'Bob Research Notes',
    description: 'Private to Bob',
    category: 'Research',
    nowIso: '2026-11-28T21:05:00Z',
  });

  await repo.saveWorkspace('usr-alice', wsAlice);
  await repo.saveWorkspace('usr-bob', wsBob);

  const aliceList = await repo.listWorkspaces('usr-alice');
  const bobList = await repo.listWorkspaces('usr-bob');

  assert.equal(aliceList.length, 1);
  assert.equal(aliceList[0].id, 'ws-alice-1');
  assert.equal(bobList.length, 1);
  assert.equal(bobList[0].id, 'ws-bob-1');

  // Bob cannot read or delete Alice's workspace
  assert.equal(await repo.getWorkspaceById('usr-bob', 'ws-alice-1'), null);
  await assert.rejects(
    () => repo.deleteWorkspace('usr-bob', 'ws-alice-1'),
    /Unauthorized delete attempt/
  );

  await db.delete();
});

test('seedUserBundleIfEmpty never overwrites saved user data or deliberately emptied DB', async () => {
  const db = new ContinuumDexieDB(uniqueDbName('continuum_seed_guard'));
  const repo = new DexieWorkspaceRepository(db);

  const seedPayload = {
    workspaces: structuredClone(DEMO_WORKSPACES),
    snapshots: [],
    devices: structuredClone(DEMO_DEVICES),
    conflicts: [],
    syncOperations: [],
    activities: [],
    metadata: {
      activeWorkspaceId: DEMO_WORKSPACES[0].id,
      lastVisitedRoute: '/dashboard',
      sidebarCollapsed: false,
      preferences: { ...DEFAULT_PREFERENCES },
      initializedAt: '2026-11-28T21:00:00Z',
    },
  };

  // First seed initializes user
  const first = await repo.seedUserBundleIfEmpty(DEMO_USER.id, seedPayload);
  assert.equal(first.initialized, true);
  assert.equal(first.workspaces.length, DEMO_WORKSPACES.length);

  // User deletes all workspaces deliberately
  for (const ws of first.workspaces) {
    await repo.deleteWorkspace(DEMO_USER.id, ws.id);
  }
  const afterDelete = await repo.loadUserBundle(DEMO_USER.id);
  assert.equal(afterDelete.workspaces.length, 0);
  assert.equal(afterDelete.initialized, true);

  // Calling seedUserBundleIfEmpty again must NOT resurrect demo workspaces
  const second = await repo.seedUserBundleIfEmpty(DEMO_USER.id, seedPayload);
  assert.equal(second.workspaces.length, 0);

  await db.delete();
});

test('recordSanitizer strips forbidden secrets and safely handles invalid records', () => {
  const dirty = {
    name: 'Workspace',
    password: 'super-secret-password',
    accessToken: 'tok_12345',
    nested: { apiKey: 'sk_live_999', safeField: 'keep-me' },
  };
  const stripped = stripSensitiveFields(dirty) as Record<string, unknown>;
  assert.equal('password' in stripped, false);
  assert.equal('accessToken' in stripped, false);
  assert.deepEqual(stripped.nested, { safeField: 'keep-me' });

  // Fundamentally corrupt record returns null instead of crashing
  assert.equal(sanitizeWorkspaceRecord({ broken: true }, 'usr-1'), null);

  // Partial record with invalid category & missing UI fields upgrades safely
  const upgraded = sanitizeWorkspaceRecord(
    { id: 'ws-partial', name: 'Recovered Partial', category: 'InvalidCat' },
    'usr-1'
  ) as WorkspaceRecord;
  assert.ok(upgraded);
  assert.equal(upgraded.category, 'Engineering');
  assert.equal(upgraded.schemaVersion, SCHEMA_VERSION);
  assert.equal(upgraded.uiState.activeTab, 'overview');
});
