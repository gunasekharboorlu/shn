import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_USER } from '../data/demoSeed';
import { ContinuumDexieDB } from '../database/dexieDb';
import { DexieWorkspaceRepository } from '../database/dexieRepository';
import type { WorkspaceRepository } from '../database/repository';
import { authService } from '../services/authService';
import {
  resetContinuumStoreForTest,
  useContinuumStore,
} from './useContinuumStore';

function uniqueDbName(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

async function waitForWrites(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

test('full lifecycle: create, edit, notes, tasks, UI state, workflow progress, and restart restoration', async () => {
  const dbName = uniqueDbName('continuum_store_e2e');
  const db1 = new ContinuumDexieDB(dbName);
  const repo1 = new DexieWorkspaceRepository(db1);
  resetContinuumStoreForTest(repo1);

  const session = authService.createAutostartDemoSession();
  await repo1.saveLastActiveSession({
    user: session.user,
    activeDeviceId: session.activeDeviceId,
    authenticatedAt: session.authenticatedAt,
  });
  await useContinuumStore.getState().hydrateForSession(session);
  // Shorten debounce for deterministic fast testing
  useContinuumStore.getState().updatePreferences({ autoCaptureDebounceMs: 60 });
  await waitForWrites();

  // 1. Workspace creation and persistence
  const created = useContinuumStore.getState().createWorkspace({
    name: 'StateSync Core Rollout',
    description: 'Initial rollout plan for Milestone 2 validation.',
    category: 'Engineering',
  });
  await waitForWrites();

  // 2. Workspace editing and persistence
  useContinuumStore.getState().editWorkspace(created.id, {
    name: 'StateSync Core Rollout — Revised',
    description: 'Updated rollout brief persisted in Dexie.',
    category: 'Operations',
  });
  await waitForWrites();

  // 3. Note changes (add + debounced edit + flush)
  const note = useContinuumStore
    .getState()
    .addNote(created.id, 'Dexie Durability Checklist', 'Initial draft text');
  assert.ok(note);
  await waitForWrites();

  useContinuumStore.getState().updateNote(created.id, note.id, {
    content: 'Verified atomic Dexie transactions and debounced flush on pagehide.',
  });
  // Before debounce fires, status should indicate pending local changes
  assert.equal(useContinuumStore.getState().persistence.status, 'pending');
  await useContinuumStore.getState().flushPendingWrites();
  assert.equal(useContinuumStore.getState().persistence.status, 'saved');

  // 4. Task updates (add + status update)
  const task = useContinuumStore.getState().addTask(created.id, {
    title: 'Verify reload restores workflow progress',
    priority: 'high',
    assignee: 'Alex Chen',
    dueDate: '2026-12-10',
  });
  assert.ok(task);
  await waitForWrites();
  useContinuumStore.getState().updateTaskStatus(created.id, task.id, 'done');
  await waitForWrites();

  // 5. UI state persistence (tab, filters, selected component, scroll, sidebar)
  useContinuumStore.getState().updateWorkspaceUIState(created.id, {
    activeTab: 'workflow',
    taskStatusFilter: 'done',
    taskPriorityFilter: 'high',
    selectedComponentId: task.id,
  });
  useContinuumStore.getState().updateWorkspaceUIState(created.id, {
    scrollPosition: 312,
  });
  useContinuumStore.getState().setSidebarCollapsed(true);
  await useContinuumStore.getState().flushPendingWrites();
  await waitForWrites();

  // 6. Workflow progress persistence
  const createdBeforeWf = useContinuumStore
    .getState()
    .workspaces.find((w) => w.id === created.id)!;
  const firstStepId = createdBeforeWf.workflowState.steps[0].id;
  const secondStepId = createdBeforeWf.workflowState.steps[1].id;
  useContinuumStore
    .getState()
    .updateWorkflowStepStatus(created.id, firstStepId, 'completed');
  useContinuumStore
    .getState()
    .updateWorkflowStepStatus(created.id, secondStepId, 'active');
  await useContinuumStore.getState().flushPendingWrites();
  await waitForWrites();

  // 7. Simulate full application restart (close DB, reset Zustand store, reopen fresh DB + Repo)
  db1.close();
  const db2 = new ContinuumDexieDB(dbName);
  const repo2 = new DexieWorkspaceRepository(db2);
  resetContinuumStoreForTest(repo2);

  // Confirm store is blank before boot
  assert.equal(useContinuumStore.getState().workspaces.length, 0);
  await useContinuumStore.getState().initializeApp();

  const restoredState = useContinuumStore.getState();
  assert.equal(restoredState.persistence.isHydrated, true);
  assert.equal(restoredState.persistence.status, 'saved');
  assert.equal(restoredState.session?.user.id, DEMO_USER.id);
  assert.equal(restoredState.activeWorkspaceId, created.id);
  assert.equal(restoredState.sidebarCollapsed, true);

  const restoredWs = restoredState.workspaces.find((w) => w.id === created.id);
  assert.ok(restoredWs, 'Created workspace must be restored after restart');
  assert.equal(restoredWs.name, 'StateSync Core Rollout — Revised');
  assert.equal(restoredWs.category, 'Operations');

  const restoredNote = restoredWs.data.notes.find((n) => n.id === note.id);
  assert.equal(
    restoredNote?.content,
    'Verified atomic Dexie transactions and debounced flush on pagehide.'
  );

  const restoredTask = restoredWs.data.tasks.find((t) => t.id === task.id);
  assert.equal(restoredTask?.status, 'done');

  assert.equal(restoredWs.uiState.activeTab, 'workflow');
  assert.equal(restoredWs.uiState.taskStatusFilter, 'done');
  assert.equal(restoredWs.uiState.taskPriorityFilter, 'high');
  assert.equal(restoredWs.uiState.selectedComponentId, task.id);
  assert.equal(restoredWs.uiState.scrollPosition, 312);

  assert.equal(restoredWs.workflowState.steps[0].status, 'completed');
  assert.equal(restoredWs.workflowState.steps[1].status, 'active');
  assert.equal(restoredWs.workflowState.currentStepIndex, 1);

  await db2.delete();
});

test('multiple workspaces remain independent across edits and persistence', async () => {
  const db = new ContinuumDexieDB(uniqueDbName('continuum_multi_ws'));
  const repo = new DexieWorkspaceRepository(db);
  resetContinuumStoreForTest(repo);

  const session = authService.createAutostartDemoSession();
  await useContinuumStore.getState().hydrateForSession(session);

  const wsA = useContinuumStore.getState().createWorkspace({
    name: 'Workspace Alpha',
    description: 'First independent workspace',
    category: 'Product',
  });
  const wsB = useContinuumStore.getState().createWorkspace({
    name: 'Workspace Beta',
    description: 'Second independent workspace',
    category: 'Design',
  });
  await waitForWrites();

  useContinuumStore.getState().updateWorkspaceUIState(wsA.id, { activeTab: 'notes' });
  useContinuumStore.getState().updateWorkspaceUIState(wsB.id, { activeTab: 'tasks' });
  useContinuumStore.getState().addTask(wsB.id, {
    title: 'Only belongs in Beta',
    priority: 'low',
    assignee: 'Alex Chen',
    dueDate: '2026-12-12',
  });
  await useContinuumStore.getState().flushPendingWrites();
  await waitForWrites();

  const persistedA = await repo.getWorkspaceById(session.user.id, wsA.id);
  const persistedB = await repo.getWorkspaceById(session.user.id, wsB.id);

  assert.equal(persistedA?.uiState.activeTab, 'notes');
  assert.equal(persistedB?.uiState.activeTab, 'tasks');
  assert.equal(
    persistedA?.data.tasks.some((t) => t.title === 'Only belongs in Beta'),
    false
  );
  assert.equal(
    persistedB?.data.tasks.some((t) => t.title === 'Only belongs in Beta'),
    true
  );

  await db.delete();
});

test('failed persistence transaction preserves previous state and surfaces error status', async () => {
  const db = new ContinuumDexieDB(uniqueDbName('continuum_fail_tx'));
  const realRepo = new DexieWorkspaceRepository(db);

  // Wrap realRepo with a fault-injecting proxy that fails workspace saves on demand
  let shouldFailWrites = false;
  const flakyRepo: WorkspaceRepository = new Proxy(realRepo, {
    get(target, prop, receiver) {
      if (
        (prop === 'saveWorkspaceWithOperation' || prop === 'saveWorkspace') &&
        shouldFailWrites
      ) {
        return async () => {
          throw new Error('QuotaExceededError: Simulated IndexedDB write failure');
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  resetContinuumStoreForTest(flakyRepo);
  const session = authService.createAutostartDemoSession();
  await useContinuumStore.getState().hydrateForSession(session);

  const targetWs = useContinuumStore.getState().workspaces[0];
  const originalName = targetWs.name;

  // Trigger simulated persistence failure
  shouldFailWrites = true;
  useContinuumStore.getState().editWorkspace(targetWs.id, {
    name: 'Should Roll Back On Failure',
    description: targetWs.description,
    category: targetWs.category,
  });
  await waitForWrites(50);

  const afterFailure = useContinuumStore.getState();
  assert.equal(afterFailure.persistence.status, 'error');
  assert.match(afterFailure.persistence.errorMessage ?? '', /Simulated IndexedDB write failure/);
  // Previous state must be preserved on transaction failure
  assert.equal(
    afterFailure.workspaces.find((w) => w.id === targetWs.id)?.name,
    originalName
  );
  // Real IndexedDB copy must still hold the original valid record
  const persisted = await realRepo.getWorkspaceById(session.user.id, targetWs.id);
  assert.equal(persisted?.name, originalName);

  await db.delete();
});

test('widget selection, widget visibility, and navigation state persist across restart', async () => {
  const dbName = uniqueDbName('continuum_widgets_nav');
  const db1 = new ContinuumDexieDB(dbName);
  const repo1 = new DexieWorkspaceRepository(db1);
  resetContinuumStoreForTest(repo1);

  const session = authService.createAutostartDemoSession();
  await repo1.saveLastActiveSession({
    user: session.user,
    activeDeviceId: session.activeDeviceId,
    authenticatedAt: session.authenticatedAt,
  });
  await useContinuumStore.getState().hydrateForSession(session);
  useContinuumStore.getState().updatePreferences({ autoCaptureDebounceMs: 40 });
  await waitForWrites();

  const ws = useContinuumStore.getState().createWorkspace({
    name: 'Widget & Nav Audit',
    description: 'Verifies widget selection and route capture.',
    category: 'Product',
  });
  await waitForWrites();

  const targetWidget = ws.data.widgets[0];
  assert.ok(targetWidget);
  const initialVisibility = targetWidget.visible;

  // Toggle widget visibility, select widget component, switch to widgets tab, record route
  useContinuumStore.getState().toggleWidgetVisibility(ws.id, targetWidget.id);
  useContinuumStore.getState().updateWorkspaceUIState(ws.id, {
    activeTab: 'widgets',
    selectedComponentId: targetWidget.id,
  });
  useContinuumStore.getState().recordNavigationRoute(`/workspaces/${ws.id}`);
  await useContinuumStore.getState().flushPendingWrites();
  await waitForWrites(50);

  // Restart app
  db1.close();
  const db2 = new ContinuumDexieDB(dbName);
  const repo2 = new DexieWorkspaceRepository(db2);
  resetContinuumStoreForTest(repo2);
  await useContinuumStore.getState().initializeApp();

  const restored = useContinuumStore.getState();
  const restoredWs = restored.workspaces.find((w) => w.id === ws.id);
  assert.ok(restoredWs);
  assert.equal(restored.lastVisitedRoute, `/workspaces/${ws.id}`);
  assert.equal(restored.activeWorkspaceId, ws.id);
  assert.equal(restoredWs.navigationState.activeSection, 'widgets');
  assert.equal(restoredWs.uiState.activeTab, 'widgets');
  assert.equal(restoredWs.uiState.selectedComponentId, targetWidget.id);
  const restoredWidget = restoredWs.data.widgets.find((w) => w.id === targetWidget.id);
  assert.equal(restoredWidget?.visible, !initialVisibility);

  await db2.delete();
});

test('recovery snapshots capture full context with schemaVersion and restore safely across restart', async () => {
  const dbName = uniqueDbName('continuum_snapshots');
  const db1 = new ContinuumDexieDB(dbName);
  const repo1 = new DexieWorkspaceRepository(db1);
  resetContinuumStoreForTest(repo1);

  const session = authService.createAutostartDemoSession();
  await repo1.saveLastActiveSession({
    user: session.user,
    activeDeviceId: session.activeDeviceId,
    authenticatedAt: session.authenticatedAt,
  });
  await useContinuumStore.getState().hydrateForSession(session);

  const ws = useContinuumStore.getState().createWorkspace({
    name: 'Snapshot Baseline v1',
    description: 'Baseline state before edits.',
    category: 'Research',
  });
  await waitForWrites();

  useContinuumStore.getState().updateWorkspaceUIState(ws.id, {
    activeTab: 'notes',
    scrollPosition: 180,
  });
  await useContinuumStore.getState().flushPendingWrites();
  await waitForWrites();

  // Capture manual recovery checkpoint
  const snap = useContinuumStore
    .getState()
    .createManualSnapshot(ws.id, 'Verified Baseline Checkpoint');
  assert.ok(snap);
  assert.equal(snap.schemaVersion, 2);
  assert.equal(snap.statePayload.uiState.activeTab, 'notes');
  assert.equal(snap.statePayload.navigationState?.activeSection, 'notes');
  await waitForWrites();

  // Mutate workspace after snapshot
  useContinuumStore.getState().editWorkspace(ws.id, {
    name: 'Mutated After Snapshot',
    description: 'Later edits to be rolled back.',
    category: 'Operations',
  });
  await waitForWrites();

  // Restore snapshot — must create a pre-restore safety snapshot and revert workspace name/tab
  const ok = useContinuumStore.getState().restoreSnapshot(snap.id);
  assert.equal(ok, true);
  await waitForWrites(50);

  // Restart and verify both snapshots + restored workspace persisted in IndexedDB
  db1.close();
  const db2 = new ContinuumDexieDB(dbName);
  const repo2 = new DexieWorkspaceRepository(db2);
  resetContinuumStoreForTest(repo2);
  await useContinuumStore.getState().initializeApp();

  const persistedSnaps = await repo2.listSnapshots(session.user.id, ws.id);
  assert.ok(persistedSnaps.length >= 2, 'Manual + pre-restore snapshots must persist');
  assert.ok(persistedSnaps.some((s) => s.id === snap.id && s.schemaVersion === 2));
  assert.ok(persistedSnaps.some((s) => s.trigger === 'pre-restore'));

  const restoredWs = useContinuumStore.getState().workspaces.find((w) => w.id === ws.id);
  assert.equal(restoredWs?.name, 'Snapshot Baseline v1');
  assert.equal(restoredWs?.uiState.activeTab, 'notes');

  await db2.delete();
});

test('operation queue persists durable sequenced operations without discarding across restart', async () => {
  const dbName = uniqueDbName('continuum_oplog');
  const db1 = new ContinuumDexieDB(dbName);
  const repo1 = new DexieWorkspaceRepository(db1);
  resetContinuumStoreForTest(repo1);

  const session = authService.createAutostartDemoSession();
  await repo1.saveLastActiveSession({
    user: session.user,
    activeDeviceId: session.activeDeviceId,
    authenticatedAt: session.authenticatedAt,
  });
  await useContinuumStore.getState().hydrateForSession(session);

  const ws = useContinuumStore.getState().createWorkspace({
    name: 'OpLog Verification Workspace',
    description: 'Tests durable operation queue.',
    category: 'Engineering',
  });
  await waitForWrites();

  useContinuumStore.getState().addTask(ws.id, {
    title: 'Queued task op',
    priority: 'high',
    assignee: 'Alex Chen',
    dueDate: '2026-12-15',
  });
  await waitForWrites();

  useContinuumStore.getState().editWorkspace(ws.id, {
    name: 'OpLog Verification Workspace v2',
    description: 'Updated description',
    category: 'Engineering',
  });
  await useContinuumStore.getState().flushPendingWrites();
  await waitForWrites(50);

  // Restart and inspect persisted operations in continuum_local.operations
  db1.close();
  const db2 = new ContinuumDexieDB(dbName);
  const repo2 = new DexieWorkspaceRepository(db2);
  resetContinuumStoreForTest(repo2);
  await useContinuumStore.getState().initializeApp();

  const ops = await repo2.listOperations(session.user.id, ws.id);
  assert.equal(ops.length, 3, 'All 3 mutations must be durably stored in operations');
  const bySeq = [...ops].sort(
    (a, b) => (a.localSequence ?? 0) - (b.localSequence ?? 0)
  );
  assert.ok(bySeq[0].localSequence! < bySeq[1].localSequence!);
  assert.ok(bySeq[1].localSequence! < bySeq[2].localSequence!);

  for (const op of bySeq) {
    assert.ok(op.operationId);
    assert.equal(op.workspaceId, ws.id);
    assert.ok(op.deviceId);
    assert.equal(op.userId, session.user.id);
    assert.equal(op.status, 'pending_local');
    assert.equal(typeof op.baseVersion, 'number');
    assert.ok(op.payload && typeof op.payload === 'object');
    assert.ok(op.createdAt || op.timestamp);
  }

  // Creating another mutation after restart must continue monotonic sequence without collision
  useContinuumStore.getState().addNote(ws.id, 'Post-restart note', 'Continues sequence');
  await waitForWrites(50);
  const opsAfter = await repo2.listOperations(session.user.id, ws.id);
  assert.equal(opsAfter.length, 4);
  const maxBefore = bySeq[bySeq.length - 1].localSequence!;
  const maxAfter = Math.max(...opsAfter.map((o) => o.localSequence ?? 0));
  assert.ok(maxAfter > maxBefore, 'localSequence must remain strictly monotonic after restart');

  await db2.delete();
});

test('separate local identities remain isolated across full store hydration', async () => {
  const dbName = uniqueDbName('continuum_identities');
  const db = new ContinuumDexieDB(dbName);
  const repo = new DexieWorkspaceRepository(db);
  resetContinuumStoreForTest(repo);

  const regA = authService.registerDemo({
    fullName: 'Maya Lin',
    email: 'maya@example.com',
    organization: 'Northstar',
    password: 'Password123!',
    confirmPassword: 'Password123!',
  });
  const regB = authService.registerDemo({
    fullName: 'Devon Ortiz',
    email: 'devon@example.com',
    organization: 'Orbital',
    password: 'Password123!',
    confirmPassword: 'Password123!',
  });
  assert.ok(regA.ok && regA.session && regB.ok && regB.session);

  await useContinuumStore.getState().hydrateForSession(regA.session);
  useContinuumStore.getState().createWorkspace({
    name: 'Maya Confidential Plan',
    description: 'Only for Maya',
    category: 'Product',
  });
  await waitForWrites(40);
  await useContinuumStore.getState().logout();

  await useContinuumStore.getState().hydrateForSession(regB.session);
  assert.equal(useContinuumStore.getState().workspaces.length, 0);
  useContinuumStore.getState().createWorkspace({
    name: 'Devon Architecture Spec',
    description: 'Only for Devon',
    category: 'Engineering',
  });
  await waitForWrites(40);
  await useContinuumStore.getState().logout();

  // Switch back to Maya and confirm only Maya's workspace loads
  await useContinuumStore.getState().hydrateForSession(regA.session);
  const mayaWs = useContinuumStore.getState().workspaces;
  assert.equal(mayaWs.length, 1);
  assert.equal(mayaWs[0].name, 'Maya Confidential Plan');

  await db.delete();
});
