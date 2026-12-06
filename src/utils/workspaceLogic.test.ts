import test from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_CONFLICTS, DEMO_SNAPSHOTS, DEMO_WORKSPACES } from '../data/demoSeed';
import {
  applySnapshotToWorkspace,
  calculateTaskCompletionPercent,
  computeSnapshotDiff,
  createPreRestoreSnapshot,
  createWorkspaceRecord,
  filterTasks,
  filterWorkspaces,
  isConflictReadyToFinalize,
  resolveConflictField,
  updateWorkspaceMetadata,
} from './workspaceLogic';

test('filterWorkspaces filters by category, syncStatus, and query', () => {
  const engineering = filterWorkspaces(DEMO_WORKSPACES, {
    query: '',
    category: 'Engineering',
    syncStatus: 'all',
  });
  assert.equal(engineering.length, 1);
  assert.equal(engineering[0].id, 'ws-q4-migration');

  const conflicts = filterWorkspaces(DEMO_WORKSPACES, {
    query: '',
    category: 'All',
    syncStatus: 'conflict',
  });
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].id, 'ws-design-audit');

  const queryMatch = filterWorkspaces(DEMO_WORKSPACES, {
    query: 'failover',
    category: 'All',
    syncStatus: 'all',
  });
  assert.equal(queryMatch.length, 1);
  assert.equal(queryMatch[0].id, 'ws-incident-playbook');
});

test('createWorkspaceRecord and updateWorkspaceMetadata increment version and set pending state', () => {
  const created = createWorkspaceRecord({
    id: 'ws-test-1',
    ownerId: 'usr-1',
    deviceId: 'dev-1',
    name: '  API Gateway Cutover  ',
    description: '  Staged traffic shift plan  ',
    category: 'Operations',
    nowIso: '2026-11-28T21:00:00Z',
  });
  assert.equal(created.name, 'API Gateway Cutover');
  assert.equal(created.version, 1);
  assert.equal(created.syncStatus, 'pending');
  assert.equal(created.pendingOperationsCount, 1);
  assert.equal(created.data.notes.length, 1);

  const updated = updateWorkspaceMetadata(
    created,
    {
      name: 'API Gateway Cutover v2',
      description: 'Updated plan with canary steps',
      category: 'Engineering',
    },
    'dev-2',
    '2026-11-28T21:05:00Z'
  );
  assert.equal(updated.version, 2);
  assert.equal(updated.pendingOperationsCount, 2);
  assert.equal(updated.category, 'Engineering');
  assert.equal(updated.lastActiveDeviceId, 'dev-2');
});

test('pre-restore safeguard and snapshot application preserve non-destructive history', () => {
  const current = DEMO_WORKSPACES[0];
  const olderSnapshot = DEMO_SNAPSHOTS[1];

  const diff = computeSnapshotDiff(current, olderSnapshot);
  assert.ok(diff.some((d) => d.area === 'Workflow Step' && d.changed));
  assert.ok(diff.some((d) => d.area === 'Active UI Tab' && d.changed));

  const safetySnap = createPreRestoreSnapshot(
    current,
    'snap-safety-1',
    'dev-macbook-pro-16',
    'MacBook Pro 16" (Desk)',
    '2026-11-28T21:10:00Z'
  );
  assert.equal(safetySnap.trigger, 'pre-restore');
  assert.equal(safetySnap.version, current.version);

  const restored = applySnapshotToWorkspace(
    current,
    olderSnapshot,
    'dev-macbook-pro-16',
    '2026-11-28T21:10:00Z'
  );
  assert.equal(restored.version, current.version + 1);
  assert.equal(restored.uiState.activeTab, olderSnapshot.statePayload.uiState.activeTab);
  assert.equal(restored.uiState.scrollPosition, olderSnapshot.statePayload.uiState.scrollPosition);
});

test('conflict field resolution tracks readiness before finalizing', () => {
  let conflict = structuredClone(DEMO_CONFLICTS[0]);
  assert.equal(isConflictReadyToFinalize(conflict), false);

  conflict = resolveConflictField(conflict, 'notes.contrast-summary.content', 'keep_local');
  assert.equal(isConflictReadyToFinalize(conflict), false);

  conflict = resolveConflictField(
    conflict,
    'tasks.touch-targets.dueDate',
    'merged',
    '2026-11-30'
  );
  assert.equal(isConflictReadyToFinalize(conflict), true);
  const dateField = conflict.fields.find((f) => f.fieldPath === 'tasks.touch-targets.dueDate');
  assert.equal(dateField?.mergedValue, '2026-11-30');
});

test('filterTasks and calculateTaskCompletionPercent compute accurate results', () => {
  const tasks = DEMO_WORKSPACES[0].data.tasks;
  assert.equal(calculateTaskCompletionPercent(tasks), 25);
  assert.equal(calculateTaskCompletionPercent([]), 0);

  const highTasks = filterTasks(tasks, 'all', 'high', '');
  assert.equal(highTasks.length, 2);

  const doneTasks = filterTasks(tasks, 'done', 'all', 'staging');
  assert.equal(doneTasks.length, 1);
});
