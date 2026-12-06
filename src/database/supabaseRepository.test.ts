import 'fake-indexeddb/auto';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ContinuumDexieDB } from '../database/dexieDb';
import { DexieWorkspaceRepository } from '../database/dexieRepository';
import { generateUuid } from '../services/deviceIdentityService';
import {
  resetContinuumStoreForTest,
  useContinuumStore,
} from '../stores/useContinuumStore';
import { buildLocalOperation } from '../sync/syncContract';
import type { AuthSession, RecoverySnapshot, WorkspaceRecord } from '../types/continuum';
import { createWorkspaceRecord } from '../utils/workspaceLogic';
import { SupabaseWorkspaceRepository } from './supabaseRepository';

interface MockDbState {
  authUserId: string | null;
  missingSchema?: boolean;
  devices: Map<string, Record<string, unknown>>;
  workspaces: Map<string, Record<string, unknown>>;
  workspace_operations: Map<string, Record<string, unknown>>;
  workspace_snapshots: Map<string, Record<string, unknown>>;
  recovery_events: Record<string, unknown>[];
}

function createMockSupabaseClient(state: MockDbState): SupabaseClient {
  const makeQuery = (table: string) => {
    const filters: Array<{ col: string; val: unknown }> = [];
    let pendingAction: 'select' | 'upsert' | 'insert' | 'update' | 'delete' = 'select';
    let payload: Record<string, unknown> | null = null;

    const execute = async () => {
      if (state.missingSchema) {
        return {
          data: null,
          error: { code: 'PGRST205', message: `Could not find the table 'public.${table}' in the schema cache` },
        };
      }

      const storeMap =
        table === 'devices'
          ? state.devices
          : table === 'workspaces'
            ? state.workspaces
            : table === 'workspace_operations'
              ? state.workspace_operations
              : table === 'workspace_snapshots'
                ? state.workspace_snapshots
                : null;

      if (table === 'recovery_events' && pendingAction === 'insert' && payload) {
        state.recovery_events.push({ ...payload, created_at: new Date().toISOString() });
        return { data: payload, error: null };
      }

      if (!storeMap) return { data: [], error: null };

      if (pendingAction === 'upsert' && payload) {
        const now = new Date().toISOString();
        const id = String(payload.id ?? generateUuid());
        const existing = storeMap.get(id) ?? {};
        const merged = {
          ...existing,
          ...payload,
          id,
          created_at: (existing.created_at as string) ?? now,
          updated_at: now,
        };
        storeMap.set(id, merged);
        return { data: merged, error: null };
      }

      if (pendingAction === 'insert' && payload) {
        const now = new Date().toISOString();
        if (table === 'workspace_operations') {
          const uniqueKey = `${payload.user_id}::${payload.operation_id}`;
          if (storeMap.has(uniqueKey)) {
            return {
              data: null,
              error: { code: '23505', message: 'duplicate key value violates unique constraint uq_workspace_operations_user_opid' },
            };
          }
          const rec = { ...payload, id: generateUuid(), server_received_at: now };
          storeMap.set(uniqueKey, rec);
          return { data: rec, error: null };
        }
        const id = String(payload.id ?? generateUuid());
        const rec = { ...payload, id, created_at: now };
        storeMap.set(id, rec);
        return { data: rec, error: null };
      }

      if (pendingAction === 'update' && payload) {
        const rows = Array.from(storeMap.values()).filter((r) =>
          filters.every((f) => r[f.col] === f.val)
        );
        if (rows.length === 0) return { data: null, error: { message: 'Not found' } };
        const updated = { ...rows[0], ...payload };
        storeMap.set(String(updated.id), updated);
        return { data: updated, error: null };
      }

      if (pendingAction === 'delete') {
        for (const [k, v] of storeMap.entries()) {
          if (filters.every((f) => v[f.col] === f.val)) {
            storeMap.delete(k);
          }
        }
        return { data: null, error: null };
      }

      const matched = Array.from(storeMap.values()).filter((r) =>
        filters.every((f) => r[f.col] === f.val)
      );
      return { data: matched, error: null };
    };

    const builder: Record<string, unknown> = {
      select: () => builder,
      upsert: (p: Record<string, unknown>) => {
        pendingAction = 'upsert';
        payload = p;
        return builder;
      },
      insert: (p: Record<string, unknown>) => {
        pendingAction = 'insert';
        payload = p;
        return builder;
      },
      update: (p: Record<string, unknown>) => {
        pendingAction = 'update';
        payload = p;
        return builder;
      },
      delete: () => {
        pendingAction = 'delete';
        return builder;
      },
      eq: (col: string, val: unknown) => {
        filters.push({ col, val });
        return builder;
      },
      order: () => builder,
      limit: () => execute(),
      maybeSingle: async () => {
        const res = await execute();
        if (res.error) return res;
        const arr = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
        return { data: arr[0] ?? null, error: null };
      },
      single: async () => {
        const res = await execute();
        if (res.error) return res;
        const val = Array.isArray(res.data) ? res.data[0] : res.data;
        return { data: val, error: null };
      },
      then: (resolve: (value: unknown) => unknown, reject: (reason?: unknown) => unknown) =>
        execute().then(resolve, reject),
    };
    return builder;
  };

  return {
    auth: {
      getUser: async () =>
        state.authUserId
          ? { data: { user: { id: state.authUserId } }, error: null }
          : { data: { user: null }, error: { message: 'Not authenticated' } },
    },
    from: (table: string) => makeQuery(table),
  } as unknown as SupabaseClient;
}

describe('Milestone 4 SQL Migrations & RLS Verification', () => {
  it('defines all 8 required PostgreSQL tables and strict forced RLS policies', () => {
    const schemaSql = fs.readFileSync(
      path.resolve('supabase/migrations/202611290001_continuum_schema.sql'),
      'utf8'
    );
    const rlsSql = fs.readFileSync(
      path.resolve('supabase/migrations/202611290002_continuum_rls.sql'),
      'utf8'
    );
    const verifySql = fs.readFileSync(
      path.resolve('supabase/tests/rls_verification.sql'),
      'utf8'
    );

    const requiredTables = [
      'public.profiles',
      'public.devices',
      'public.workspaces',
      'public.workspace_operations',
      'public.workspace_snapshots',
      'public.sync_cursors',
      'public.sync_conflicts',
      'public.recovery_events',
    ];

    for (const table of requiredTables) {
      assert.ok(schemaSql.includes(`CREATE TABLE IF NOT EXISTS ${table}`), `Missing table ${table}`);
      assert.ok(rlsSql.includes(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`), `Missing ENABLE RLS on ${table}`);
      assert.ok(rlsSql.includes(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`), `Missing FORCE RLS on ${table}`);
    }

    assert.ok(schemaSql.includes('UNIQUE (user_id, operation_id)'));
    assert.ok(rlsSql.includes('REVOKE ALL ON TABLE'));
    assert.ok(rlsSql.includes('continuum_prevent_owner_change'));
    assert.ok(rlsSql.includes('continuum_is_active_owned_device'));
    assert.ok(rlsSql.includes('auth.uid()'));
    assert.ok(verifySql.includes('ROLLBACK'));
  });
});

describe('SupabaseWorkspaceRepository', () => {
  it('enforces auth ownership, device revocation, secret redaction, idempotent operations, and cloud snapshots', async () => {
    const userId = generateUuid();
    const otherUserId = generateUuid();
    const deviceId = generateUuid();
    const state: MockDbState = {
      authUserId: userId,
      devices: new Map(),
      workspaces: new Map(),
      workspace_operations: new Map(),
      workspace_snapshots: new Map(),
      recovery_events: [],
    };
    const repo = new SupabaseWorkspaceRepository(createMockSupabaseClient(state));

    // 1. Rejects mismatched ownerId spoofing
    await assert.rejects(
      () => repo.listWorkspaces(otherUserId),
      /Ownership violation/i
    );

    // 2. Registers device in public.devices
    const registered = await repo.registerOrTouchDevice({
      id: deviceId,
      name: 'macOS Laptop (Chrome)',
      type: 'laptop',
      os: 'macOS',
      browser: 'Chrome',
    });
    assert.equal(registered.id, deviceId);
    assert.equal(registered.revoked, false);

    // 3. Saves workspace while stripping any accidental secret/token fields
    const wsId = generateUuid();
    const nowIso = new Date().toISOString();
    const ws = createWorkspaceRecord({
      id: wsId,
      ownerId: userId,
      deviceId,
      name: 'Cross-Device StateSync Spec',
      description: 'Persisted in Supabase PostgreSQL',
      category: 'Engineering',
      nowIso,
    });
    // Inject an unexpected sensitive key into payload to confirm redaction
    (ws.uiState as unknown as Record<string, unknown>).accessToken = 'should-be-stripped';

    const savedWs = await repo.saveWorkspace(ws, deviceId);
    assert.equal(savedWs.id, wsId);
    assert.equal(savedWs.ownerId, userId);
    const rawRow = state.workspaces.get(wsId)!;
    assert.equal(
      (rawRow.ui_state as Record<string, unknown>).accessToken,
      undefined
    );

    // 4. Idempotent operation insertion rejects duplicates cleanly via unique constraint
    const op = buildLocalOperation({
      workspaceId: wsId,
      workspaceName: ws.name,
      deviceId,
      deviceName: registered.name,
      userId,
      actionType: 'WORKSPACE_CREATE',
      summary: 'Created workspace',
      payload: { name: ws.name, password: 'must-be-stripped' },
      baseVersion: 0,
      localSequence: 1,
      version: 1,
      nowIso,
    });

    const firstInsert = await repo.insertOperation(op, deviceId);
    assert.equal(firstInsert.inserted, true);
    assert.equal(firstInsert.duplicate, false);

    const dupInsert = await repo.insertOperation(op, deviceId);
    assert.equal(dupInsert.inserted, false);
    assert.equal(dupInsert.duplicate, true);

    const storedOp = state.workspace_operations.get(`${userId}::${op.operationId}`)!;
    assert.equal((storedOp.payload as Record<string, unknown>).password, undefined);

    // 5. Cloud snapshots store and return storageOrigin: 'cloud'
    const snap: RecoverySnapshot = {
      id: generateUuid(),
      ownerId: userId,
      schemaVersion: 2,
      storageOrigin: 'local',
      workspaceId: wsId,
      workspaceName: ws.name,
      version: 1,
      label: 'Pre-Handoff Cloud Checkpoint',
      trigger: 'manual',
      createdAt: new Date().toISOString(),
      deviceId,
      deviceName: registered.name,
      summary: 'Cloud snapshot test',
      statePayload: {
        name: ws.name,
        description: ws.description,
        category: ws.category,
        data: ws.data,
        uiState: ws.uiState,
        navigationState: ws.navigationState,
        workflowState: ws.workflowState,
      },
    };
    const createdSnap = await repo.createSnapshot(snap, deviceId);
    assert.equal(createdSnap.storageOrigin, 'cloud');
    const fetchedSnaps = await repo.listSnapshots(new Map([[wsId, ws.name]]));
    assert.equal(fetchedSnaps.length, 1);
    assert.equal(fetchedSnaps[0].storageOrigin, 'cloud');

    // 6. Revoking device blocks subsequent cloud writes
    await repo.revokeDevice(deviceId);
    await assert.rejects(
      () => repo.saveWorkspace(ws, deviceId),
      /revoked/i
    );
  });

  it('detects missing PostgreSQL migrations gracefully via PGRST205', async () => {
    const state: MockDbState = {
      authUserId: generateUuid(),
      missingSchema: true,
      devices: new Map(),
      workspaces: new Map(),
      workspace_operations: new Map(),
      workspace_snapshots: new Map(),
      recovery_events: [],
    };
    const repo = new SupabaseWorkspaceRepository(createMockSupabaseClient(state));
    const health = await repo.checkCloudHealth();
    assert.equal(health.configured, true);
    assert.equal(health.connected, true);
    assert.equal(health.schemaReady, false);
    assert.match(health.error ?? '', /202611290001_continuum_schema\.sql/);
  });

  it('preserves local IndexedDB writes when Supabase cloud fails in Zustand store', async () => {
    const db = new ContinuumDexieDB(`continuum_cloud_fail_${Date.now()}`);
    const localRepo = new DexieWorkspaceRepository(db);
    const userId = generateUuid();
    const deviceId = generateUuid();

    const failingCloudRepo = new SupabaseWorkspaceRepository(
      createMockSupabaseClient({
        authUserId: userId,
        missingSchema: true,
        devices: new Map(),
        workspaces: new Map(),
        workspace_operations: new Map(),
        workspace_snapshots: new Map(),
        recovery_events: [],
      })
    );

    resetContinuumStoreForTest(localRepo, undefined, failingCloudRepo);

    const supabaseSession: AuthSession = {
      user: {
        id: userId,
        fullName: 'Cloud Builder',
        email: 'builder@continuum.dev',
        role: 'Architect',
        organization: 'Continuum Labs',
        avatarUrl: '/pwa-192x192.png',
        createdAt: new Date().toISOString(),
        isDemoAccount: false,
      },
      sessionId: 'sb-test-1',
      activeDeviceId: deviceId,
      authenticatedAt: new Date().toISOString(),
      mode: 'supabase',
    };

    await useContinuumStore.getState().hydrateForSession(supabaseSession);

    const created: WorkspaceRecord = useContinuumStore.getState().createWorkspace({
      name: 'Local-First Resilient Workspace',
      description: 'Must survive cloud schema failure',
      category: 'Engineering',
    });

    await new Promise((r) => setTimeout(r, 60));

    // Must still exist locally in IndexedDB & Zustand even though cloud schema wasn't ready
    const persistedLocally = await localRepo.getWorkspaceById(userId, created.id);
    assert.ok(persistedLocally);
    assert.equal(persistedLocally.name, 'Local-First Resilient Workspace');
    assert.equal(useContinuumStore.getState().cloudStatus.schemaReady, false);

    await db.delete();
  });
});
