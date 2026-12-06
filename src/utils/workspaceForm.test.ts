import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ContinuumDexieDB } from '../database/dexieDb';
import { DexieWorkspaceRepository } from '../database/dexieRepository';
import { sanitizeWorkspaceRecord } from '../database/recordSanitizer';
import { stateCaptureManager } from '../services/persistenceManager';
import { useContinuumStore } from '../stores/useContinuumStore';
import type { AuthSession, WorkspaceFormData } from '../types/continuum';
import {
  applyFormToWorkspace,
  areWorkspaceFormsEqual,
  createEmptyWorkspaceForm,
  deriveDatabaseSafeTitle,
  deriveSimpleSaveIndicator,
  extractFormFromWorkspace,
  sanitizeWorkspaceFormData,
} from './workspaceForm';
import { createWorkspaceRecord } from './workspaceLogic';

describe('Simplified Workspace Form — Pure Logic & Persistence', () => {
  it('derives PostgreSQL-safe titles without losing empty or single-character form titles', () => {
    assert.equal(deriveDatabaseSafeTitle(''), 'Untitled Workspace');
    assert.equal(deriveDatabaseSafeTitle('   '), 'Untitled Workspace');
    assert.equal(deriveDatabaseSafeTitle('A'), 'A — Workspace');
    assert.equal(deriveDatabaseSafeTitle('  Q4 Plan  '), 'Q4 Plan');
    assert.equal(deriveDatabaseSafeTitle('x'.repeat(200)).length, 120);
  });

  it('extracts form data cleanly from legacy workspaces and preserves all 6 fields across sanitization', () => {
    const nowIso = '2026-12-05T10:00:00.000Z';
    const legacy = createWorkspaceRecord({
      id: 'ws-legacy-1',
      ownerId: 'usr-1',
      deviceId: 'dev-1',
      name: 'Release Notes',
      description: 'Summary of Q4 changes',
      category: 'Product',
      nowIso,
    });

    const extracted = extractFormFromWorkspace(legacy, '2026-12-05');
    assert.equal(extracted.title, 'Release Notes');
    assert.equal(extracted.description, 'Summary of Q4 changes');
    assert.ok(extracted.notes.includes('Working notes for Release Notes'));
    assert.equal(extracted.status, 'in_progress');
    assert.equal(extracted.date, '2026-12-05');

    const editedForm: WorkspaceFormData = {
      title: 'A', // 1-char title should still pass DB constraint & preserve exact input
      description: 'Updated description',
      notes: 'Line 1\nLine 2',
      additionalInfo: 'Reference link: https://example.com',
      status: 'completed',
      date: '2026-12-20',
    };

    const updated = applyFormToWorkspace(legacy, editedForm, 'dev-1', '2026-12-05T11:00:00.000Z', {
      scrollPosition: 240,
    });

    assert.equal(updated.name, 'A — Workspace');
    assert.equal(updated.uiState.scrollPosition, 240);

    const sanitized = sanitizeWorkspaceRecord(updated, 'usr-1');
    assert.ok(sanitized);
    const restored = extractFormFromWorkspace(sanitized, '2026-12-05');
    assert.equal(areWorkspaceFormsEqual(restored, editedForm), true);
  });

  it('sanitizes invalid status or malformed date values safely', () => {
    const clean = sanitizeWorkspaceFormData(
      {
        title: 'Draft',
        status: 'invalid_status' as WorkspaceFormData['status'],
        date: 'not-a-date',
      },
      '2026-12-05'
    );
    assert.equal(clean.title, 'Draft');
    assert.equal(clean.status, 'in_progress');
    assert.equal(clean.date, '2026-12-05');
    assert.equal(clean.additionalInfo, '');
  });

  it('derives accurate Saving, Saved, and Save Failed statuses across online/offline/error states', () => {
    const baseSync = {
      status: 'synced' as const,
      isPushing: false,
      isPulling: false,
      lastSyncedAt: '2026-12-05T10:00:00.000Z',
      lastError: null,
    };

    // Unsaved draft typing -> Saving...
    assert.equal(
      deriveSimpleSaveIndicator({
        persistence: { status: 'saved', lastSavedAt: '2026-12-05T10:00:00.000Z', errorMessage: null },
        syncState: baseSync,
        browserOnline: true,
        isSupabaseSession: true,
        hasUnsavedDraft: true,
      }).label,
      'Saving...'
    );

    // Local write error -> Save Failed
    assert.equal(
      deriveSimpleSaveIndicator({
        persistence: { status: 'error', lastSavedAt: null, errorMessage: 'Storage full' },
        syncState: baseSync,
        browserOnline: true,
        isSupabaseSession: false,
        hasUnsavedDraft: false,
      }).status,
      'failed'
    );

    // Online cloud sync failed -> Save Failed
    assert.equal(
      deriveSimpleSaveIndicator({
        persistence: { status: 'saved', lastSavedAt: '2026-12-05T10:00:00.000Z', errorMessage: null },
        syncState: { ...baseSync, status: 'sync_failed', lastError: 'Network error' },
        browserOnline: true,
        isSupabaseSession: true,
        hasUnsavedDraft: false,
      }).status,
      'failed'
    );

    // Offline but saved locally -> Saved (with offline detail)
    const offlineSaved = deriveSimpleSaveIndicator({
      persistence: { status: 'saved', lastSavedAt: '2026-12-05T10:00:00.000Z', errorMessage: null },
      syncState: { ...baseSync, status: 'waiting_for_connection' },
      browserOnline: false,
      isSupabaseSession: true,
      hasUnsavedDraft: false,
    });
    assert.equal(offlineSaved.status, 'saved');
    assert.equal(offlineSaved.label, 'Saved');
    assert.ok(offlineSaved.detail?.includes('offline'));
  });

  it('saves all 6 form fields durably to IndexedDB via saveWorkspaceForm and restores them after reload', async () => {
    const db = new ContinuumDexieDB(`continuum-form-test-${Date.now()}`);
    const repo = new DexieWorkspaceRepository(db);
    stateCaptureManager.setRepository(repo);

    const session: AuthSession = {
      user: {
        id: 'usr-form-test',
        fullName: 'Test User',
        email: 'form@example.com',
        role: 'Workspace Owner',
        organization: 'Personal',
        avatarUrl: '',
        createdAt: '2026-12-05T09:00:00.000Z',
        isDemoAccount: true,
      },
      sessionId: 'sess-form-1',
      activeDeviceId: 'dev-form-1',
      authenticatedAt: '2026-12-05T09:00:00.000Z',
      mode: 'demo-local',
    };

    await useContinuumStore.getState().hydrateForSession(session);

    const firstForm: WorkspaceFormData = {
      ...createEmptyWorkspaceForm('2026-12-10'),
      title: 'Hackathon Demo Form',
      description: 'Simple workspace form with automatic saving',
      notes: 'Remember to test refresh and offline behavior.',
      additionalInfo: 'Room 204 · Demo slot at 3:00 PM',
      status: 'in_review',
      date: '2026-12-15',
    };

    const ok = await useContinuumStore.getState().saveWorkspaceForm(firstForm, {
      immediate: true,
      scrollPosition: 180,
    });
    assert.equal(ok, true);

    // Simulate reload by re-hydrating from IndexedDB into a clean in-memory state
    useContinuumStore.setState({ workspaces: [], activeWorkspaceId: null });
    await useContinuumStore.getState().hydrateForSession(session);

    const restoredWorkspace = useContinuumStore.getState().workspaces[0];
    assert.ok(restoredWorkspace, 'Workspace should be restored from IndexedDB');
    const restoredForm = extractFormFromWorkspace(restoredWorkspace);

    assert.deepEqual(restoredForm, firstForm);
    assert.equal(restoredWorkspace.uiState.scrollPosition, 180);

    await db.delete();
  });

  it('starts Google OAuth via Supabase and maps disabled-provider errors clearly', async () => {
    const { authService } = await import('../services/authService');

    const okClient = {
      auth: {
        signInWithOAuth: async ({ provider }: { provider: string }) => {
          assert.equal(provider, 'google');
          return {
            data: { url: 'https://pkrxboagavqcgcbohsqp.supabase.co/auth/v1/authorize?provider=google' },
            error: null,
          };
        },
      },
    } as unknown as Parameters<typeof authService.signInWithGoogle>[0];

    const okRes = await authService.signInWithGoogle(okClient);
    assert.equal(okRes.ok, true);
    assert.ok(okRes.url?.startsWith('https://'));

    const disabledClient = {
      auth: {
        signInWithOAuth: async () => ({
          data: { url: null },
          error: { message: 'Unsupported provider: provider is not enabled' },
        }),
      },
    } as unknown as Parameters<typeof authService.signInWithGoogle>[0];

    const disabledRes = await authService.signInWithGoogle(disabledClient);
    assert.equal(disabledRes.ok, false);
    assert.match(disabledRes.error ?? '', /Enable the Google provider/i);
  });

  it('auto-registers device and writes all 6 form fields to Supabase workspaces table on save', async () => {
    const { resetContinuumStoreForTest } = await import('../stores/useContinuumStore');
    const { SupabaseWorkspaceRepository } = await import('../database/supabaseRepository');
    const { generateUuid } = await import('../services/deviceIdentityService');

    const db = new ContinuumDexieDB(`continuum-cloud-form-test-${Date.now()}`);
    const repo = new DexieWorkspaceRepository(db);

    const userId = generateUuid();
    const deviceId = generateUuid();
    let deviceRegistered = false;
    const savedCloudWorkspaces = new Map<string, Record<string, unknown>>();
    let serverSeq = 0;

    const mockSupabase = {
      auth: {
        getUser: async () => ({ data: { user: { id: userId, email: 'googleuser@gmail.com' } }, error: null }),
        getSession: async () => ({ data: { session: { user: { id: userId } } }, error: null }),
      },
      from: (table: string) => ({
        select: () => ({
          limit: async () => ({ data: [], error: null }),
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: table === 'devices' && deviceRegistered ? { id: deviceId, user_id: userId, revoked_at: null } : null,
                error: null,
              }),
            }),
            order: async () => ({ data: [], error: null }),
          }),
        }),
        upsert: (row: Record<string, unknown>) => ({
          select: () => ({
            single: async () => {
              if (table === 'devices') {
                deviceRegistered = true;
                return {
                  data: {
                    ...row,
                    revoked_at: null,
                    created_at: new Date().toISOString(),
                  },
                  error: null,
                };
              }
              savedCloudWorkspaces.set(String(row.id), row);
              return { data: { ...row, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }, error: null };
            },
          }),
        }),
      }),
      rpc: async (fnName: string, params: Record<string, unknown>) => {
        if (fnName === 'continuum_push_operation') {
          if (!deviceRegistered) {
            return { data: { status: 'rejected', code: 'DEVICE_NOT_REGISTERED', reason: 'Device not registered' }, error: null };
          }
          serverSeq += 1;
          const wsState = (params.p_payload as { workspaceState?: Record<string, unknown> })?.workspaceState ?? {};
          const nowIso = new Date().toISOString();
          const prevRow = savedCloudWorkspaces.get(String(params.p_workspace_id));
          const nextVersion = prevRow ? Number(prevRow.version) + 1 : 1;
          const wsRow = {
            id: String(params.p_workspace_id),
            user_id: userId,
            title: String(wsState.name ?? 'Untitled Workspace'),
            description: String(wsState.description ?? ''),
            category: String(wsState.category ?? 'Operations'),
            data: wsState.data ?? { notes: [], tasks: [], widgets: [] },
            ui_state: wsState.uiState ?? {},
            navigation_state: wsState.navigationState ?? {},
            workflow_state: wsState.workflowState ?? {},
            version: nextVersion,
            schema_version: 2,
            last_active_device_id: deviceId,
            deleted_at: null,
            created_at: nowIso,
            updated_at: nowIso,
          };
          savedCloudWorkspaces.set(wsRow.id, wsRow);
          return {
            data: {
              status: 'accepted',
              operation_id: params.p_operation_id,
              server_version: nextVersion,
              server_sequence: serverSeq,
              acknowledged_at: nowIso,
              workspace: wsRow,
            },
            error: null,
          };
        }
        return {
          data: {
            status: 'ok',
            operations: [],
            workspaces: Array.from(savedCloudWorkspaces.values()),
            conflicts: [],
            devices: [],
            next_cursor: serverSeq,
            high_water_mark: serverSeq,
            has_more: false,
            server_time: new Date().toISOString(),
          },
          error: null,
        };
      },
    } as unknown as ConstructorParameters<typeof SupabaseWorkspaceRepository>[0];

    resetContinuumStoreForTest(repo, undefined, new SupabaseWorkspaceRepository(mockSupabase));

    const googleSession: AuthSession = {
      user: {
        id: userId,
        fullName: 'Google User',
        email: 'googleuser@gmail.com',
        role: 'Workspace Owner',
        organization: 'Personal',
        avatarUrl: '',
        createdAt: new Date().toISOString(),
        isDemoAccount: false,
      },
      sessionId: 'sb-google-1',
      activeDeviceId: deviceId,
      authenticatedAt: new Date().toISOString(),
      mode: 'supabase',
    };

    await useContinuumStore.getState().hydrateForSession(googleSession);

    const formInput: WorkspaceFormData = {
      title: 'Cloud Synced Project',
      description: 'Stored directly in Supabase PostgreSQL',
      notes: 'Verified database persistence',
      additionalInfo: 'Synced across laptop and phone',
      status: 'completed',
      date: '2026-12-25',
    };

    const ok = await useContinuumStore.getState().saveWorkspaceForm(formInput, { immediate: true });
    assert.equal(ok, true);
    assert.equal(deviceRegistered, true);
    assert.equal(savedCloudWorkspaces.size, 1);

    const dbRow = Array.from(savedCloudWorkspaces.values())[0];
    assert.equal(dbRow.title, 'Cloud Synced Project');
    assert.equal(dbRow.description, 'Stored directly in Supabase PostgreSQL');
    assert.deepEqual((dbRow.data as { form?: WorkspaceFormData }).form, formInput);

    await useContinuumStore.getState().logout();
    assert.equal(useContinuumStore.getState().session, null);

    await db.delete();
  });
});
