import { create } from 'zustand';
import {
  DEFAULT_PREFERENCES,
  DEMO_ACTIVITIES,
  DEMO_CONFLICTS,
  DEMO_DEVICES,
  DEMO_SNAPSHOTS,
  DEMO_SYNC_OPERATIONS,
  DEMO_USER,
  DEMO_WORKSPACES,
} from '../data/demoSeed';
import { conflictService } from '../conflicts/conflictService';
import type { WorkspaceRepository } from '../database/repository';
import {
  defaultCloudWorkspaceRepository,
  type SupabaseWorkspaceRepository,
} from '../database/supabaseRepository';
import { recoveryService } from '../recovery/recoveryService';
import { authService, type AuthActionResult } from '../services/authService';
import { connectivityService } from '../services/connectivityService';
import {
  generateUuid,
  getCurrentLocalDeviceProfile,
  isValidUuid,
} from '../services/deviceIdentityService';
import {
  localMigrationService,
  type LocalImportResult,
} from '../services/localMigrationService';
import { isSupabaseConfigured } from '../services/supabaseClient';
import { stateCaptureManager } from '../services/persistenceManager';
import {
  operationQueueProcessor,
  summarizeOperations,
  type QueueProcessReport,
} from '../sync/operationQueueProcessor';
import {
  BidirectionalSyncCoordinator,
  buildInitialBidirectionalSyncState,
  deriveSyncLifecycleStatus,
  type BidirectionalSyncCycleReport,
} from '../sync/bidirectionalSyncEngine';
import { realtimeSyncService } from '../sync/realtimeSyncService';
import { createSupabaseSyncTransport } from '../sync/supabaseSyncTransport';
import { syncPullService, type PullSyncReport } from '../sync/syncPullService';
import { buildLocalOperation } from '../sync/syncContract';
import { defaultSyncTransport, type SyncTransport } from '../sync/syncTransport';
import { SCHEMA_VERSION } from '../types/continuum';
import type {
  ActivityLogEntry,
  AuthSession,
  BidirectionalSyncState,
  CloudStatusState,
  ConflictFieldDiff,
  ConnectivityState,
  DeviceRecord,
  EditorTab,
  LocalMigrationCandidate,
  PersistedUserMetadata,
  PersistenceState,
  QueueProcessorSummary,
  RecoverySnapshot,
  SyncConflict,
  SyncOperationRecord,
  TaskPriority,
  TaskStatus,
  UserPreferences,
  UserProfile,
  WorkspaceCategory,
  WorkspaceFormData,
  WorkspaceNote,
  WorkspaceRecord,
  WorkspaceTask,
  WorkspaceUIState,
  WorkflowStepStatus,
} from '../types/continuum';
import {
  applyFormToWorkspace,
  deriveDatabaseSafeTitle,
  sanitizeWorkspaceFormData,
} from '../utils/workspaceForm';
import {
  createWorkspaceRecord,
  updateWorkspaceMetadata,
} from '../utils/workspaceLogic';

export interface ContinuumStoreState {
  // Core domain slices
  session: AuthSession | null;
  workspaces: WorkspaceRecord[];
  devices: DeviceRecord[];
  snapshots: RecoverySnapshot[];
  conflicts: SyncConflict[];
  syncOperations: SyncOperationRecord[];
  activities: ActivityLogEntry[];
  preferences: UserPreferences;
  activeWorkspaceId: string | null;
  lastVisitedRoute: string;
  sidebarCollapsed: boolean;
  nextLocalSequence: number;

  // Bootstrap, Persistence, Connectivity, Cloud & Bidirectional Sync lifecycle
  isBootstrapping: boolean;
  persistence: PersistenceState;
  connectivity: ConnectivityState;
  queueSummary: QueueProcessorSummary;
  cloudStatus: CloudStatusState;
  syncState: BidirectionalSyncState;
  migrationCandidates: LocalMigrationCandidate[];
  migrationDismissed: boolean;

  // Lifecycle actions
  initializeApp: () => Promise<void>;
  hydrateForSession: (session: AuthSession) => Promise<void>;
  refreshCloudState: () => Promise<void>;
  syncNow: (options?: {
    ignoreBackoff?: boolean;
    skipPush?: boolean;
    skipPull?: boolean;
  }) => Promise<BidirectionalSyncCycleReport>;
  pullRemoteChanges: () => Promise<PullSyncReport>;
  handleCloudSessionExpired: () => Promise<void>;
  flushPendingWrites: () => Promise<void>;
  retryFailedWrites: () => Promise<boolean>;
  checkConnectivity: () => Promise<ConnectivityState>;
  processSyncQueue: (options?: { ignoreBackoff?: boolean }) => Promise<QueueProcessReport>;
  recordNavigationRoute: (route: string) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;

  // Local-to-Cloud Identity Migration (Step 4 — Explicit user confirmation required)
  importLocalWorkspacesToCloud: (
    sourceOwnerId: string,
    deleteLocalSourceAfterImport?: boolean
  ) => Promise<LocalImportResult>;
  dismissMigrationPrompt: () => void;

  // Auth actions (Real Supabase Auth: Google OAuth + Email/Password)
  login: (email: string, password: string) => Promise<AuthActionResult>;
  signInWithGoogle: () => Promise<{
    ok: boolean;
    url?: string;
    mode?: 'popup' | 'redirect';
    error?: string;
  }>;
  completeOAuthSignIn: () => Promise<AuthActionResult>;
  register: (input: {
    fullName: string;
    email: string;
    organization: string;
    password: string;
    confirmPassword: string;
  }) => Promise<AuthActionResult>;
  requestPasswordReset: (email: string) => Promise<{ ok: boolean; message: string }>;
  loginWithAutostartDemo: () => void;
  logout: () => Promise<void>;
  updateProfile: (
    updates: Partial<Pick<UserProfile, 'fullName' | 'role' | 'organization'>>
  ) => void;

  // Workspace CRUD
  createWorkspace: (input: {
    name: string;
    description: string;
    category: WorkspaceCategory;
  }) => WorkspaceRecord;
  editWorkspace: (
    workspaceId: string,
    updates: { name: string; description: string; category: WorkspaceCategory }
  ) => void;
  deleteWorkspace: (workspaceId: string) => void;
  setActiveWorkspaceId: (workspaceId: string | null) => void;
  saveWorkspaceForm: (
    form: WorkspaceFormData,
    options?: { immediate?: boolean; scrollPosition?: number }
  ) => Promise<boolean>;

  // Workspace Editor & State Capture
  updateWorkspaceUIState: (workspaceId: string, patch: Partial<WorkspaceUIState>) => void;
  addNote: (workspaceId: string, title: string, content: string) => WorkspaceNote | null;
  updateNote: (
    workspaceId: string,
    noteId: string,
    patch: { title?: string; content?: string }
  ) => void;
  deleteNote: (workspaceId: string, noteId: string) => void;
  addTask: (
    workspaceId: string,
    input: { title: string; priority: TaskPriority; assignee: string; dueDate: string }
  ) => WorkspaceTask | null;
  updateTaskStatus: (workspaceId: string, taskId: string, status: TaskStatus) => void;
  deleteTask: (workspaceId: string, taskId: string) => void;
  toggleWidgetVisibility: (workspaceId: string, widgetId: string) => void;
  updateWorkflowStepStatus: (
    workspaceId: string,
    stepId: string,
    status: WorkflowStepStatus
  ) => void;

  // Recovery & Time-Travel
  createManualSnapshot: (workspaceId: string, label: string) => RecoverySnapshot | null;
  restoreSnapshot: (snapshotId: string) => boolean;

  // Conflict Resolution
  chooseConflictFieldResolution: (
    conflictId: string,
    fieldPath: string,
    choice: ConflictFieldDiff['resolution'],
    mergedValue?: string
  ) => void;
  finalizeConflict: (conflictId: string) => boolean;

  // Devices & Smart Handoff
  handoffWorkspaceToDevice: (workspaceId: string, targetDeviceId: string) => void;
  revokeDevice: (deviceId: string) => void;

  // Settings
  updatePreferences: (patch: Partial<UserPreferences>) => void;
}

const INITIAL_PERSISTENCE: PersistenceState = {
  status: 'idle',
  lastSavedAt: null,
  pendingWrites: 0,
  errorMessage: null,
  hydratedForUserId: null,
  isHydrated: false,
};

const INITIAL_QUEUE_SUMMARY: QueueProcessorSummary = summarizeOperations([], {
  isProcessing: false,
  backendConfigured: defaultSyncTransport.isConfigured(),
  lastAttemptAt: null,
  lastMessage: null,
});

function buildInitialCloudStatus(): CloudStatusState {
  return {
    configured: isSupabaseConfigured(),
    connected: false,
    schemaReady: false,
    rpcReady: false,
    currentDeviceRevoked: false,
    lastVerifiedAt: null,
    errorMessage: null,
  };
}

let activeCloudRepository: SupabaseWorkspaceRepository = defaultCloudWorkspaceRepository;
const syncCoordinator = new BidirectionalSyncCoordinator(
  operationQueueProcessor,
  syncPullService
);
let scheduledPushTimer: ReturnType<typeof setTimeout> | null = null;
const pendingNoteBaseVersionByWorkspace = new Map<string, number>();

function buildWorkspaceMutationPayload(
  workspace: WorkspaceRecord,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ...extra,
    workspaceState: {
      name: workspace.name,
      description: workspace.description,
      category: workspace.category,
      schemaVersion: workspace.schemaVersion,
      data: structuredClone(workspace.data),
      uiState: { ...workspace.uiState },
      navigationState: { ...workspace.navigationState },
      workflowState: structuredClone(workspace.workflowState),
    },
  };
}

function getCurrentDevice(devices: DeviceRecord[]): DeviceRecord {
  return (
    devices.find((d) => d.isCurrentDevice) ??
    devices[0] ?? {
      id: 'dev-local-browser',
      name: 'Current Browser Session',
      type: 'laptop',
      os: 'Web Browser',
      browser: 'CONTINUUM Web',
      isCurrentDevice: true,
      syncStatus: 'offline-local',
      lastActiveAt: new Date().toISOString(),
      lastWorkspaceId: null,
      lastWorkspaceName: null,
      lastSection: null,
      pendingOps: 0,
      revoked: false,
    }
  );
}

function buildMetadataPayload(state: ContinuumStoreState): PersistedUserMetadata {
  return {
    activeWorkspaceId: state.activeWorkspaceId,
    lastVisitedRoute: state.lastVisitedRoute,
    sidebarCollapsed: state.sidebarCollapsed,
    preferences: state.preferences,
    initializedAt: new Date().toISOString(),
    nextLocalSequence: state.nextLocalSequence,
  };
}

function buildSeedForUser(user: UserProfile) {
  const nowIso = new Date().toISOString();
  const isPrimaryDemo = user.id === DEMO_USER.id || user.email === DEMO_USER.email;

  if (isPrimaryDemo) {
    return {
      workspaces: structuredClone(DEMO_WORKSPACES).map((ws) => ({
        ...ws,
        ownerId: user.id,
      })),
      snapshots: structuredClone(DEMO_SNAPSHOTS).map((s) => ({
        ...s,
        ownerId: user.id,
      })),
      devices: structuredClone(DEMO_DEVICES).map((d) => ({ ...d, ownerId: user.id })),
      conflicts: structuredClone(DEMO_CONFLICTS).map((c) => ({ ...c, ownerId: user.id })),
      syncOperations: structuredClone(DEMO_SYNC_OPERATIONS).map((op) => ({
        ...op,
        ownerId: user.id,
      })),
      activities: structuredClone(DEMO_ACTIVITIES).map((act) => ({
        ...act,
        ownerId: user.id,
      })),
      metadata: {
        activeWorkspaceId: DEMO_WORKSPACES[0]?.id ?? null,
        lastVisitedRoute: '/dashboard',
        sidebarCollapsed: DEFAULT_PREFERENCES.defaultSidebarCollapsed,
        preferences: { ...DEFAULT_PREFERENCES },
        initializedAt: nowIso,
      },
    };
  }

  // First-time authenticated Supabase or custom local identity: isolated empty slate with current device registered
  const localProfile = getCurrentLocalDeviceProfile();
  const useUuidDevice = !user.isDemoAccount;
  return {
    workspaces: [],
    snapshots: [],
    devices: [
      {
        id: useUuidDevice ? localProfile.id : `dev-${user.id}-primary`,
        ownerId: user.id,
        name: useUuidDevice ? localProfile.name : 'Current Browser Device',
        type: useUuidDevice ? localProfile.type : ('laptop' as const),
        os: useUuidDevice ? localProfile.os : 'Local Browser',
        browser: useUuidDevice ? localProfile.browser : 'CONTINUUM Web',
        isCurrentDevice: true,
        syncStatus: 'offline-local' as const,
        lastActiveAt: nowIso,
        lastWorkspaceId: null,
        lastWorkspaceName: null,
        lastSection: null,
        pendingOps: 0,
        revoked: false,
      },
    ],
    conflicts: [],
    syncOperations: [],
    activities: [
      {
        id: `act-init-${Date.now().toString(36)}`,
        ownerId: user.id,
        type: 'workspace' as const,
        title: user.isDemoAccount
          ? 'Local IndexedDB workspace initialized'
          : 'Authenticated CONTINUUM workspace initialized',
        detail: user.isDemoAccount
          ? `Isolated local storage ready for ${user.fullName}.`
          : `Account ${user.email} ready with local IndexedDB and Supabase cloud persistence.`,
        deviceName: useUuidDevice ? localProfile.name : 'Current Browser Device',
        timestamp: nowIso,
      },
    ],
    metadata: {
      activeWorkspaceId: null,
      lastVisitedRoute: '/dashboard',
      sidebarCollapsed: DEFAULT_PREFERENCES.defaultSidebarCollapsed,
      preferences: { ...DEFAULT_PREFERENCES, preferredHandoffDeviceId: '' },
      initializedAt: nowIso,
    },
  };
}

let bootPromise: Promise<void> | null = null;

export const useContinuumStore = create<ContinuumStoreState>((set, get) => {
  // Wire real persistence lifecycle events from StateCaptureManager directly into Zustand
  stateCaptureManager.subscribe((event) => {
    if (!get()) return;
    set((state) => ({
      persistence: {
        ...state.persistence,
        status: event.status,
        pendingWrites: event.pendingWrites,
        errorMessage: event.errorMessage,
        lastSavedAt: event.lastSavedAt ?? state.persistence.lastSavedAt,
      },
    }));
  });

  // Helper to recompute honest Milestone 5 syncState from live store slices
  const recomputeSyncState = (
    overrides: Partial<BidirectionalSyncState> = {}
  ): BidirectionalSyncState => {
    const s = get();
    const openConflictsCount = s.conflicts.filter((c) => c.status === 'open').length;
    const isPushing = overrides.isPushing ?? s.syncState.isPushing;
    const isPulling = overrides.isPulling ?? s.syncState.isPulling;
    const lastSyncedAt =
      overrides.lastSyncedAt !== undefined
        ? overrides.lastSyncedAt
        : s.syncState.lastSyncedAt;
    const lastError =
      overrides.lastError !== undefined ? overrides.lastError : s.syncState.lastError;
    const status = deriveSyncLifecycleStatus({
      sessionMode: s.session?.mode ?? null,
      browserOnline: s.connectivity.browserOnline,
      isPushing,
      isPulling,
      rpcReady: s.cloudStatus.rpcReady,
      currentDeviceRevoked: s.cloudStatus.currentDeviceRevoked,
      queueSummary: s.queueSummary,
      openConflictsCount,
      lastSyncedAt,
      lastError,
    });
    return {
      ...s.syncState,
      ...overrides,
      status,
      isPushing,
      isPulling,
      lastSyncedAt,
      lastError,
      pendingOperationsCount: s.queueSummary.pendingCount,
      openConflictsCount,
    };
  };

  const scheduleCloudPush = () => {
    const state = get();
    if (!state.session || state.session.mode !== 'supabase') return;
    if (!state.connectivity.browserOnline) {
      set({ syncState: recomputeSyncState() });
      return;
    }
    if (state.cloudStatus.currentDeviceRevoked) {
      set({ syncState: recomputeSyncState() });
      return;
    }
    if (scheduledPushTimer) {
      clearTimeout(scheduledPushTimer);
    }
    scheduledPushTimer = setTimeout(() => {
      scheduledPushTimer = null;
      const latest = get();
      if (
        latest.session?.mode === 'supabase' &&
        latest.connectivity.browserOnline &&
        !latest.cloudStatus.currentDeviceRevoked
      ) {
        void latest.syncNow({ skipPull: true });
      }
    }, 150);
  };

  // Wire centralized ConnectivityService into Zustand & auto-sync when browser returns online
  connectivityService.subscribe((nextConnectivity) => {
    const current = get();
    if (!current) return;
    const prevOnline = current.connectivity?.browserOnline ?? true;
    set({ connectivity: nextConnectivity });
    set({ syncState: recomputeSyncState() });
    if (!prevOnline && nextConnectivity.browserOnline) {
      const activeSession = get().session;
      if (activeSession && get().persistence.isHydrated) {
        if (activeSession.mode === 'supabase') {
          void get().syncNow({ ignoreBackoff: true });
        } else {
          void get().processSyncQueue();
        }
      }
    }
  });

  // Wire OperationQueueProcessor updates directly into Zustand for the active owner
  operationQueueProcessor.subscribe(({ ownerId, operations, summary }) => {
    const current = get();
    if (!current) return;
    const activeOwner = current.session?.user.id;
    if (activeOwner && activeOwner === ownerId) {
      set({
        syncOperations: operations,
        queueSummary: summary,
      });
      set({ syncState: recomputeSyncState() });
    }
  });

  // Wire real server acknowledgement, conflict, and rejection hooks from OperationQueueProcessor
  operationQueueProcessor.setHooks({
    onOperationAcknowledged: ({ ownerId, operation, workspace }) => {
      const current = get();
      if (!current.session || current.session.user.id !== ownerId) return;
      const ackTime = operation.acknowledgedAt ?? new Date().toISOString();
      set((s) => {
        const nextWorkspaces =
          operation.actionType === 'WORKSPACE_DELETE'
            ? s.workspaces.filter((w) => w.id !== operation.workspaceId)
            : workspace
              ? s.workspaces.map((w) => (w.id === workspace.id ? workspace : w))
              : s.workspaces;
        return {
          workspaces: nextWorkspaces,
          cloudStatus: {
            ...s.cloudStatus,
            connected: true,
            schemaReady: true,
            rpcReady: true,
            lastVerifiedAt: ackTime,
            errorMessage: null,
          },
        };
      });
      set({
        syncState: recomputeSyncState({
          lastSyncedAt: ackTime,
          lastError: null,
        }),
      });
    },
    onOperationConflict: ({ ownerId, operation, conflict }) => {
      const current = get();
      if (!current.session || current.session.user.id !== ownerId) return;
      set((s) => {
        const nextConflicts = conflict
          ? [conflict, ...s.conflicts.filter((c) => c.id !== conflict.id)]
          : s.conflicts;
        const nextWorkspaces = s.workspaces.map((w) =>
          w.id === operation.workspaceId ? { ...w, syncStatus: 'conflict' as const } : w
        );
        return {
          conflicts: nextConflicts,
          workspaces: nextWorkspaces,
        };
      });
      set({
        syncState: recomputeSyncState({
          lastError: operation.lastError ?? 'Conflict detected during synchronization.',
        }),
      });
    },
    onOperationRejected: ({ ownerId, code, reason }) => {
      const current = get();
      if (!current.session || current.session.user.id !== ownerId) return;
      set((s) => ({
        cloudStatus: {
          ...s.cloudStatus,
          currentDeviceRevoked:
            code === 'DEVICE_REVOKED' ? true : s.cloudStatus.currentDeviceRevoked,
          rpcReady: code === 'RPC_NOT_DEPLOYED' ? false : s.cloudStatus.rpcReady,
          errorMessage: reason,
        },
      }));
      set({
        syncState: recomputeSyncState({
          lastError: reason,
        }),
      });
    },
  });

  const persistMetadata = (debounced: boolean) => {
    const state = get();
    if (!state.session) return;
    const ownerId = state.session.user.id;
    const key = `${ownerId}::metadata`;
    const run = async () => {
      const latest = get();
      if (!latest.session || latest.session.user.id !== ownerId) return;
      await stateCaptureManager
        .getRepository()
        .saveUserMetadata(ownerId, buildMetadataPayload(latest));
    };

    if (debounced) {
      stateCaptureManager.scheduleDebouncedWrite(
        key,
        state.preferences.autoCaptureDebounceMs,
        run
      );
    } else {
      void stateCaptureManager.executeImmediateWrite(key, run).catch(() => {
        // Error state already surfaced by StateCaptureManager
      });
    }
  };

  const allocateSequence = (): number => {
    const currentSeq = get().nextLocalSequence;
    set({ nextLocalSequence: currentSeq + 1 });
    return currentSeq;
  };

  const recomputeQueueSummary = (ops: SyncOperationRecord[]): QueueProcessorSummary => {
    const currentSummary = get().queueSummary;
    return summarizeOperations(ops, {
      isProcessing: currentSummary.isProcessing,
      backendConfigured: operationQueueProcessor.getTransport().isConfigured(),
      lastAttemptAt: currentSummary.lastAttemptAt,
      lastMessage: currentSummary.lastMessage,
    });
  };

  /**
   * Non-blocking cloud mirror helper for authenticated Supabase sessions.
   * Local IndexedDB write ALWAYS completes first; any cloud failure is surfaced
   * in `cloudStatus` without ever rolling back or destroying local changes.
   */
  const mirrorToCloud = (
    taskLabel: string,
    fn: (activeDeviceId: string) => Promise<void>
  ): void => {
    const current = get();
    if (!current.session || current.session.mode !== 'supabase') return;
    if (!current.connectivity.browserOnline) return;
    if (current.cloudStatus.currentDeviceRevoked) {
      set((s) => ({
        cloudStatus: {
          ...s.cloudStatus,
          errorMessage:
            'This device has been revoked. Local edits are preserved in IndexedDB, but cloud writes are blocked.',
        },
      }));
      return;
    }

    const activeDeviceId = current.session.activeDeviceId;
    void fn(activeDeviceId)
      .then(() => {
        set((s) => ({
          cloudStatus: {
            ...s.cloudStatus,
            configured: true,
            connected: true,
            schemaReady: true,
            lastVerifiedAt: new Date().toISOString(),
            errorMessage: null,
          },
        }));
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : `${taskLabel} failed.`;
        const isRevoked = msg.toLowerCase().includes('revoked');
        const isMissingTable =
          msg.includes('PGRST205') || msg.toLowerCase().includes('schema cache');
        set((s) => ({
          cloudStatus: {
            ...s.cloudStatus,
            connected: !msg.toLowerCase().includes('fetch'),
            schemaReady: isMissingTable ? false : s.cloudStatus.schemaReady,
            currentDeviceRevoked: isRevoked ? true : s.cloudStatus.currentDeviceRevoked,
            errorMessage: isMissingTable
              ? 'Supabase tables not migrated yet — your changes remain safely saved locally in IndexedDB.'
              : `${taskLabel}: ${msg} (Local IndexedDB state preserved.)`,
          },
        }));
      });
  };

  return {
    session: null,
    workspaces: [],
    devices: [],
    snapshots: [],
    conflicts: [],
    syncOperations: [],
    activities: [],
    preferences: { ...DEFAULT_PREFERENCES },
    activeWorkspaceId: null,
    lastVisitedRoute: '/dashboard',
    sidebarCollapsed: DEFAULT_PREFERENCES.defaultSidebarCollapsed,
    nextLocalSequence: 1,
    isBootstrapping: true,
    persistence: { ...INITIAL_PERSISTENCE },
    connectivity: connectivityService.getState(),
    queueSummary: { ...INITIAL_QUEUE_SUMMARY },
    cloudStatus: buildInitialCloudStatus(),
    syncState: buildInitialBidirectionalSyncState(),
    migrationCandidates: [],
    migrationDismissed: false,

    initializeApp: async () => {
      if (bootPromise) return bootPromise;
      bootPromise = (async () => {
        const repo = stateCaptureManager.getRepository();
        try {
          // Restore ONLY real authenticated Supabase Auth sessions (Demo Mode removed)
          if (authService.isCloudAuthConfigured()) {
            const supabaseSession = await authService.restoreSupabaseSession();
            if (supabaseSession) {
              await get().hydrateForSession(supabaseSession);
              return;
            }
          }

          // In browsers, Demo Mode is completely disabled — clear any legacy demo session pointer.
          // Headless Node.js unit tests (typeof window === 'undefined') may restore local test fixtures.
          const storedSession = await repo.getLastActiveSession();
          if (storedSession?.user.isDemoAccount) {
            if (typeof window === 'undefined') {
              const restoredSession: AuthSession = {
                user: storedSession.user,
                sessionId: `sess-restored-${Date.now().toString(36)}`,
                activeDeviceId: storedSession.activeDeviceId,
                authenticatedAt: storedSession.authenticatedAt,
                mode: 'demo-local',
              };
              await get().hydrateForSession(restoredSession);
              return;
            }
            await repo.clearLastActiveSession().catch(() => {});
          }

          set({
            isBootstrapping: false,
            persistence: { ...INITIAL_PERSISTENCE, status: 'idle' },
          });
        } catch (err) {
          set({
            isBootstrapping: false,
            persistence: {
              ...INITIAL_PERSISTENCE,
              status: 'error',
              errorMessage:
                err instanceof Error
                  ? err.message
                  : 'Unable to initialize local storage.',
            },
          });
        }
      })();
      return bootPromise;
    },

    hydrateForSession: async (session: AuthSession) => {
      const repo = stateCaptureManager.getRepository();
      const ownerId = session.user.id;

      set({
        session,
        isBootstrapping: false,
        persistence: {
          status: 'hydrating',
          lastSavedAt: null,
          pendingWrites: 0,
          errorMessage: null,
          hydratedForUserId: null,
          isHydrated: false,
        },
      });

      try {
        let bundle = await repo.loadUserBundle(ownerId);

        if (!bundle.initialized) {
          bundle = await repo.seedUserBundleIfEmpty(ownerId, buildSeedForUser(session.user));
        }

        const loadedPrefs = bundle.metadata?.preferences
          ? { ...DEFAULT_PREFERENCES, ...bundle.metadata.preferences }
          : { ...DEFAULT_PREFERENCES };

        const savedActiveId = bundle.metadata?.activeWorkspaceId ?? null;
        const validActiveId =
          savedActiveId && bundle.workspaces.some((w) => w.id === savedActiveId)
            ? savedActiveId
            : bundle.workspaces[0]?.id ?? null;

        const savedSidebarCollapsed =
          bundle.metadata?.sidebarCollapsed ?? loadedPrefs.defaultSidebarCollapsed;

        const maxOpSeq = bundle.syncOperations.reduce(
          (max, op) => Math.max(max, op.localSequence ?? 0),
          0
        );
        const restoredNextSeq = Math.max(
          bundle.metadata?.nextLocalSequence ?? 1,
          maxOpSeq + 1
        );

        // Configure transport strictly by session mode:
        // - Supabase sessions use real transactional Push RPC transport
        // - Demo Mode remains strictly local with NotConfiguredSyncTransport
        if (session.mode === 'supabase') {
          operationQueueProcessor.setTransport(
            createSupabaseSyncTransport(
              () => get().session?.activeDeviceId ?? session.activeDeviceId,
              activeCloudRepository
            )
          );
          syncPullService.setRepository(repo);
          syncPullService.setPullAdapter(activeCloudRepository);
        } else {
          realtimeSyncService.stop();
          operationQueueProcessor.setTransport(defaultSyncTransport);
        }

        // Recover any operations left in 'sending' from a prior abrupt reload/crash
        await operationQueueProcessor.recoverInterrupted(ownerId);
        const refreshedOps = await repo.listOperations(ownerId);
        const initialQueueSummary = summarizeOperations(refreshedOps, {
          isProcessing: false,
          backendConfigured: operationQueueProcessor.getTransport().isConfigured(),
          lastAttemptAt: null,
          lastMessage: null,
        });
        const localCursor = await repo.getLocalSyncCursor(ownerId, session.activeDeviceId);

        const nowIso = new Date().toISOString();

        set({
          session,
          workspaces: bundle.workspaces,
          snapshots: bundle.snapshots.map((s) => ({
            ...s,
            storageOrigin: s.storageOrigin ?? 'local',
          })),
          devices: bundle.devices,
          conflicts: bundle.conflicts,
          syncOperations: refreshedOps,
          activities: bundle.activities,
          preferences: loadedPrefs,
          activeWorkspaceId: validActiveId,
          lastVisitedRoute: bundle.metadata?.lastVisitedRoute ?? '/dashboard',
          sidebarCollapsed: savedSidebarCollapsed,
          nextLocalSequence: restoredNextSeq,
          queueSummary: initialQueueSummary,
          syncState: {
            ...buildInitialBidirectionalSyncState(),
            lastSyncedAt: localCursor?.lastSyncedAt ?? null,
            lastServerCursor: localCursor?.lastServerSequence ?? 0,
            pendingOperationsCount: initialQueueSummary.pendingCount,
            openConflictsCount: bundle.conflicts.filter((c) => c.status === 'open').length,
          },
          isBootstrapping: false,
          persistence: {
            status: 'saved',
            lastSavedAt: bundle.metadata?.initializedAt ?? nowIso,
            pendingWrites: 0,
            errorMessage: null,
            hydratedForUserId: ownerId,
            isHydrated: true,
          },
        });
        set({ syncState: recomputeSyncState() });

        // For real Supabase sessions, wire honest backend reachability probe, register device,
        // start Realtime listener, run initial push/pull sync, and detect optional migration candidates.
        if (session.mode === 'supabase') {
          connectivityService.setBackendProbe(async () => {
            const health = await activeCloudRepository.checkCloudHealth();
            return health.connected && health.schemaReady ? 'reachable' : 'unreachable';
          });
          await get().refreshCloudState();

          realtimeSyncService.start({
            userId: ownerId,
            deviceId: session.activeDeviceId,
            onRemoteChangeSignal: () => {
              const latest = get();
              if (
                latest.session?.mode === 'supabase' &&
                latest.connectivity.browserOnline &&
                !latest.cloudStatus.currentDeviceRevoked
              ) {
                void latest.syncNow({ skipPush: true });
              }
            },
            onConnectionChange: (connected) => {
              set((s) => ({
                syncState: { ...s.syncState, realtimeConnected: connected },
              }));
            },
          });

          try {
            const candidates = await localMigrationService.detectLocalMigrationCandidates(ownerId);
            set({ migrationCandidates: candidates });
          } catch {
            // Non-fatal if migration scan fails
          }
        } else {
          // Demo accounts never probe or connect to Supabase cloud
          connectivityService.setBackendProbe(null);
          set({
            cloudStatus: buildInitialCloudStatus(),
            migrationCandidates: [],
          });
          set({ syncState: recomputeSyncState() });
        }
      } catch (err) {
        set({
          session,
          isBootstrapping: false,
          persistence: {
            status: 'error',
            lastSavedAt: null,
            pendingWrites: 0,
            errorMessage:
              err instanceof Error
                ? err.message
                : 'Failed to load saved workspaces from IndexedDB.',
            hydratedForUserId: null,
            isHydrated: true,
          },
        });
      }
    },

    refreshCloudState: async () => {
      const state = get();
      if (!state.session || state.session.mode !== 'supabase') return;

      const ownerId = state.session.user.id;
      const health = await activeCloudRepository.checkCloudHealth();
      const nowIso = new Date().toISOString();

      if (!health.connected || !health.schemaReady) {
        set({
          cloudStatus: {
            configured: health.configured,
            connected: health.connected,
            schemaReady: health.schemaReady,
            rpcReady: false,
            currentDeviceRevoked: false,
            lastVerifiedAt: nowIso,
            errorMessage: health.error,
          },
        });
        set({ syncState: recomputeSyncState({ lastError: health.error }) });
        return;
      }

      try {
        // 1. Register / touch current browser device in PostgreSQL `devices`
        const localDevice = getCurrentLocalDeviceProfile();
        const registeredDevice = await activeCloudRepository.registerOrTouchDevice(localDevice, {
          workspaceId: state.activeWorkspaceId,
          workspaceName:
            state.workspaces.find((w) => w.id === state.activeWorkspaceId)?.name ?? null,
        });

        const isRevoked = Boolean(registeredDevice.revoked);

        set({
          cloudStatus: {
            configured: true,
            connected: true,
            schemaReady: true,
            rpcReady: health.rpcReady,
            currentDeviceRevoked: isRevoked,
            lastVerifiedAt: nowIso,
            errorMessage: isRevoked
              ? 'This device has been revoked. Cloud synchronization is disabled for this browser.'
              : health.error,
          },
        });

        // 2. If Milestone 5 bidirectional sync RPCs are deployed & device is active,
        //    run the real Push + Cursor Pull cycle (authoritative source of truth).
        if (health.rpcReady && !isRevoked) {
          await get().syncNow({ ignoreBackoff: false });
        } else {
          // Safe read-only fallback when M5 migration 0003 is not yet applied
          const cloudDevices = await activeCloudRepository.listDevices(localDevice.id);
          const cloudWorkspaces = await activeCloudRepository.listWorkspaces(ownerId);
          const repo = stateCaptureManager.getRepository();

          const mergedMap = new Map<string, WorkspaceRecord>();
          for (const localWs of get().workspaces) {
            mergedMap.set(localWs.id, localWs);
          }
          for (const cloudWs of cloudWorkspaces) {
            const existingLocal = mergedMap.get(cloudWs.id);
            if (!existingLocal || existingLocal.pendingOperationsCount === 0) {
              mergedMap.set(cloudWs.id, cloudWs);
              await repo.saveWorkspace(ownerId, cloudWs);
            }
          }
          const mergedWorkspaces = Array.from(mergedMap.values()).sort((a, b) =>
            b.lastModifiedAt.localeCompare(a.lastModifiedAt)
          );
          for (const dev of cloudDevices) {
            await repo.saveDevice(ownerId, dev);
          }

          const nextActiveId =
            get().activeWorkspaceId &&
            mergedWorkspaces.some((w) => w.id === get().activeWorkspaceId)
              ? get().activeWorkspaceId
              : mergedWorkspaces[0]?.id ?? null;

          set({
            workspaces: mergedWorkspaces,
            devices: cloudDevices.length > 0 ? cloudDevices : get().devices,
            activeWorkspaceId: nextActiveId,
          });
        }

        // 3. Also load cloud recovery snapshots alongside local snapshots
        const wsNameMap = new Map(get().workspaces.map((w) => [w.id, w.name]));
        const cloudSnapshots = await activeCloudRepository.listSnapshots(wsNameMap);
        const snapMap = new Map<string, RecoverySnapshot>();
        for (const localSnap of get().snapshots) {
          snapMap.set(localSnap.id, {
            ...localSnap,
            storageOrigin: localSnap.storageOrigin ?? 'local',
          });
        }
        for (const cloudSnap of cloudSnapshots) {
          snapMap.set(cloudSnap.id, { ...cloudSnap, storageOrigin: 'cloud' });
        }
        const mergedSnapshots = Array.from(snapMap.values()).sort((a, b) =>
          b.createdAt.localeCompare(a.createdAt)
        );
        set({ snapshots: mergedSnapshots });
        set({
          syncState: recomputeSyncState({
            lastError: isRevoked
              ? 'This device has been revoked. Cloud synchronization is disabled for this browser.'
              : health.rpcReady
                ? get().syncState.lastError
                : health.error,
          }),
        });
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : 'Unable to reach Supabase cloud backend. Local IndexedDB state preserved.';
        set((s) => ({
          cloudStatus: {
            ...s.cloudStatus,
            configured: true,
            connected: false,
            lastVerifiedAt: nowIso,
            errorMessage: msg,
          },
        }));
        set({ syncState: recomputeSyncState({ lastError: msg }) });
      }
    },

    syncNow: async (options = {}) => {
      const state = get();
      if (!state.session || state.session.mode !== 'supabase') {
        const queueReport = await get().processSyncQueue({
          ignoreBackoff: options.ignoreBackoff,
        });
        return {
          push: queueReport,
          pull: null,
          syncedAt: null,
          hadError: false,
          errorMessage: null,
        };
      }

      const ownerId = state.session.user.id;
      const deviceId = state.session.activeDeviceId;
      const repo = stateCaptureManager.getRepository();
      syncPullService.setRepository(repo);
      syncPullService.setPullAdapter(activeCloudRepository);

      // Guarantee the active browser device is registered in `public.devices` before
      // pushing or pulling so `continuum_push_operation` never rejects with DEVICE_NOT_REGISTERED.
      if (state.connectivity.browserOnline && !state.cloudStatus.connected && !state.cloudStatus.currentDeviceRevoked) {
        try {
          const localDevice = getCurrentLocalDeviceProfile();
          const activeWs = state.workspaces.find((w) => w.id === state.activeWorkspaceId);
          const reg = await activeCloudRepository.registerOrTouchDevice(
            { ...localDevice, id: deviceId },
            {
              workspaceId: activeWs?.id ?? null,
              workspaceName: activeWs?.name ?? null,
            }
          );
          set((s) => ({
            cloudStatus: {
              ...s.cloudStatus,
              connected: true,
              schemaReady: true,
              currentDeviceRevoked: Boolean(reg.revoked),
              lastVerifiedAt: new Date().toISOString(),
            },
          }));
        } catch {
          // Non-fatal: sync cycle below will surface any real connectivity/auth status
        }
      }

      return syncCoordinator.runSyncCycle({
        ownerId,
        deviceId,
        browserOnline: state.connectivity.browserOnline,
        ignoreBackoff: options.ignoreBackoff,
        skipPush: options.skipPush,
        skipPull: options.skipPull,
        onStateChange: (patch) => {
          set({ syncState: recomputeSyncState(patch) });
        },
        onCycleComplete: async (report) => {
          const latestSession = get().session;
          if (!latestSession || latestSession.user.id !== ownerId) return;

          // Reload authoritative Dexie state into Zustand WITHOUT generating any local operations
          const [freshBundle, freshCursor] = await Promise.all([
            repo.loadUserBundle(ownerId),
            repo.getLocalSyncCursor(ownerId, deviceId),
          ]);

          const freshQueueSummary = summarizeOperations(freshBundle.syncOperations, {
            isProcessing: false,
            backendConfigured: operationQueueProcessor.getTransport().isConfigured(),
            lastAttemptAt: get().queueSummary.lastAttemptAt ?? new Date().toISOString(),
            lastMessage: get().queueSummary.lastMessage,
          });

          const nextActiveId =
            get().activeWorkspaceId &&
            freshBundle.workspaces.some((w) => w.id === get().activeWorkspaceId)
              ? get().activeWorkspaceId
              : freshBundle.workspaces[0]?.id ?? null;

          const rejectionCode =
            report.push?.rejectionCode ?? report.pull?.rejectionCode ?? null;

          const currentDeviceRow = freshBundle.devices.find((d) => d.id === deviceId);
          const isRevoked =
            rejectionCode === 'DEVICE_REVOKED' || Boolean(currentDeviceRow?.revoked);

          const rpcReady =
            rejectionCode === 'RPC_NOT_DEPLOYED'
              ? false
              : report.pull?.ok || (report.push && report.push.acknowledged > 0)
                ? true
                : get().cloudStatus.rpcReady;

          set((s) => ({
            workspaces: freshBundle.workspaces,
            conflicts: freshBundle.conflicts,
            devices:
              freshBundle.devices.length > 0 ? freshBundle.devices : s.devices,
            syncOperations: freshBundle.syncOperations,
            queueSummary: freshQueueSummary,
            activeWorkspaceId: nextActiveId,
            cloudStatus: {
              ...s.cloudStatus,
              connected: !report.hadError || Boolean(rejectionCode),
              rpcReady,
              currentDeviceRevoked: isRevoked || s.cloudStatus.currentDeviceRevoked,
              lastVerifiedAt: report.syncedAt ?? s.cloudStatus.lastVerifiedAt,
              errorMessage: report.errorMessage,
            },
          }));

          const committedSyncedAt =
            report.syncedAt ?? freshCursor?.lastSyncedAt ?? get().syncState.lastSyncedAt;

          set({
            syncState: recomputeSyncState({
              isPushing: false,
              isPulling: false,
              lastSyncedAt: committedSyncedAt,
              lastPullAt: report.pull?.ok ? report.pull.syncedAt : get().syncState.lastPullAt,
              lastServerCursor:
                freshCursor?.lastServerSequence ?? get().syncState.lastServerCursor,
              lastError: report.errorMessage,
            }),
          });
        },
      });
    },

    pullRemoteChanges: async () => {
      const report = await get().syncNow({ skipPush: true });
      if (report.pull) return report.pull;
      return {
        ok: false,
        batchesProcessed: 0,
        appliedWorkspaces: 0,
        deletedWorkspaces: 0,
        appliedOperations: 0,
        appliedConflicts: 0,
        skippedWorkspacesWithPendingLocal: [],
        previousCursor: get().syncState.lastServerCursor,
        newCursor: get().syncState.lastServerCursor,
        syncedAt: get().syncState.lastSyncedAt,
        error: report.errorMessage,
        rejectionCode: null,
        skippedReason: null,
      };
    },

    handleCloudSessionExpired: async () => {
      if (scheduledPushTimer) {
        clearTimeout(scheduledPushTimer);
        scheduledPushTimer = null;
      }
      pendingNoteBaseVersionByWorkspace.clear();
      realtimeSyncService.stop();
      operationQueueProcessor.setTransport(defaultSyncTransport);
      await stateCaptureManager.flushAll();
      connectivityService.setBackendProbe(null);
      set({
        session: null,
        workspaces: [],
        devices: [],
        snapshots: [],
        conflicts: [],
        syncOperations: [],
        activities: [],
        activeWorkspaceId: null,
        lastVisitedRoute: '/dashboard',
        persistence: { ...INITIAL_PERSISTENCE },
        syncState: buildInitialBidirectionalSyncState(),
        cloudStatus: {
          ...buildInitialCloudStatus(),
          errorMessage: 'Your cloud session expired. Sign in again to resume cloud persistence.',
        },
        migrationCandidates: [],
      });
    },

    importLocalWorkspacesToCloud: async (
      sourceOwnerId: string,
      deleteLocalSourceAfterImport = false
    ) => {
      const current = get();
      if (!current.session || current.session.mode !== 'supabase') {
        return {
          ok: false,
          alreadyImported: false,
          record: null,
          importedWorkspaces: [],
          importedSnapshots: [],
          importedOperations: [],
          cloudErrors: ['Sign in with a real Supabase account before importing local workspaces.'],
        };
      }

      const result = await localMigrationService.importLocalIdentityToCloud({
        targetSupabaseUserId: current.session.user.id,
        sourceOwnerId,
        activeDeviceId: current.session.activeDeviceId,
        deleteLocalSourceAfterImport,
        cloudRepoOverride: activeCloudRepository,
      });

      if (result.ok) {
        // Re-hydrate local + cloud state cleanly
        const remainingCandidates = await localMigrationService.detectLocalMigrationCandidates(
          current.session.user.id
        );
        set({ migrationCandidates: remainingCandidates });
        await get().hydrateForSession(current.session);
      }

      return result;
    },

    dismissMigrationPrompt: () => {
      set({ migrationDismissed: true });
    },

    flushPendingWrites: async () => {
      await stateCaptureManager.flushAll();
    },

    retryFailedWrites: async () => {
      return stateCaptureManager.retryFailedWrites();
    },

    checkConnectivity: async () => {
      const next = await connectivityService.recheckConnectivity();
      set({ connectivity: next });
      set({ syncState: recomputeSyncState() });
      const activeSession = get().session;
      if (next.browserOnline && activeSession && get().persistence.isHydrated) {
        if (activeSession.mode === 'supabase') {
          void get().syncNow({ ignoreBackoff: false });
        } else {
          void get().processSyncQueue();
        }
      }
      return next;
    },

    processSyncQueue: async (options) => {
      const state = get();
      if (!state.session) {
        return {
          processed: 0,
          acknowledged: 0,
          retried: 0,
          conflicts: 0,
          rejected: 0,
          lastAcknowledgedAt: null,
          lastError: null,
          rejectionCode: null,
          skippedReason: 'empty_queue',
        };
      }
      return operationQueueProcessor.processOutbox(state.session.user.id, {
        browserOnline: state.connectivity.browserOnline,
        ignoreBackoff: options?.ignoreBackoff,
      });
    },

    recordNavigationRoute: (route: string) => {
      const state = get();
      if (!state.session || !state.persistence.isHydrated) return;
      if (state.lastVisitedRoute === route) return;
      set({ lastVisitedRoute: route });
      persistMetadata(true);
    },

    setSidebarCollapsed: (collapsed: boolean) => {
      const state = get();
      if (state.sidebarCollapsed === collapsed) return;
      set({ sidebarCollapsed: collapsed });
      persistMetadata(false);
    },

    login: async (email: string, password: string) => {
      const result = await authService.loginWithSupabase(email, password);
      if (result.ok && result.session) {
        const nextSession = result.session;
        set({
          session: nextSession,
          isBootstrapping: false,
          migrationDismissed: false,
          persistence: {
            ...INITIAL_PERSISTENCE,
            status: 'hydrating',
            isHydrated: false,
          },
        });
        await get().hydrateForSession(nextSession);
      }
      return result;
    },

    signInWithGoogle: async () => {
      return authService.signInWithGoogle();
    },

    completeOAuthSignIn: async () => {
      const result = await authService.completeOAuthCallback();
      if (result.ok && result.session) {
        const current = get();
        if (
          current.session?.mode === 'supabase' &&
          current.session.user.id === result.session.user.id &&
          current.persistence.isHydrated
        ) {
          return result;
        }
        const nextSession = result.session;
        set({
          session: nextSession,
          isBootstrapping: false,
          migrationDismissed: false,
          persistence: {
            ...INITIAL_PERSISTENCE,
            status: 'hydrating',
            isHydrated: false,
          },
        });
        await get().hydrateForSession(nextSession);
      }
      return result;
    },

    register: async (input) => {
      const result = await authService.registerWithSupabase(input);
      if (result.ok && result.session) {
        const nextSession = result.session;
        set({
          session: nextSession,
          isBootstrapping: false,
          migrationDismissed: false,
          persistence: {
            ...INITIAL_PERSISTENCE,
            status: 'hydrating',
            isHydrated: false,
          },
        });
        await get().hydrateForSession(nextSession);
      }
      return result;
    },

    requestPasswordReset: async (email: string) => {
      return authService.requestPasswordReset(email);
    },

    loginWithAutostartDemo: () => {
      const demoSession = authService.createAutostartDemoSession();
      realtimeSyncService.stop();
      operationQueueProcessor.setTransport(defaultSyncTransport);
      connectivityService.setBackendProbe(null);
      void (async () => {
        await stateCaptureManager.getRepository().saveLastActiveSession({
          user: demoSession.user,
          activeDeviceId: demoSession.activeDeviceId,
          authenticatedAt: demoSession.authenticatedAt,
        });
        await get().hydrateForSession(demoSession);
      })();
      set({
        session: demoSession,
        isBootstrapping: false,
        cloudStatus: buildInitialCloudStatus(),
        syncState: buildInitialBidirectionalSyncState(),
        migrationCandidates: [],
        persistence: {
          ...INITIAL_PERSISTENCE,
          status: 'hydrating',
          isHydrated: false,
        },
      });
    },

    logout: async () => {
      const wasSupabase = get().session?.mode === 'supabase';
      if (scheduledPushTimer) {
        clearTimeout(scheduledPushTimer);
        scheduledPushTimer = null;
      }
      pendingNoteBaseVersionByWorkspace.clear();
      realtimeSyncService.stop();
      operationQueueProcessor.setTransport(defaultSyncTransport);
      await stateCaptureManager.flushAll();
      if (wasSupabase) {
        await authService.logoutSupabase();
      }
      await stateCaptureManager.getRepository().clearLastActiveSession();
      connectivityService.setBackendProbe(null);
      set({
        session: null,
        workspaces: [],
        devices: [],
        snapshots: [],
        conflicts: [],
        syncOperations: [],
        activities: [],
        activeWorkspaceId: null,
        lastVisitedRoute: '/dashboard',
        persistence: { ...INITIAL_PERSISTENCE },
        cloudStatus: buildInitialCloudStatus(),
        syncState: buildInitialBidirectionalSyncState(),
        migrationCandidates: [],
        migrationDismissed: false,
        queueSummary: summarizeOperations([], {
          isProcessing: false,
          backendConfigured: operationQueueProcessor.getTransport().isConfigured(),
          lastAttemptAt: null,
          lastMessage: null,
        }),
      });
    },

    updateProfile: (updates) => {
      const prevSession = get().session;
      if (!prevSession) return;
      const nextSession: AuthSession = {
        ...prevSession,
        user: { ...prevSession.user, ...updates },
      };
      set({ session: nextSession });
      void stateCaptureManager
        .executeImmediateWrite(`${nextSession.user.id}::profile`, async () => {
          if (nextSession.mode === 'demo-local') {
            await stateCaptureManager.getRepository().saveLastActiveSession({
              user: nextSession.user,
              activeDeviceId: nextSession.activeDeviceId,
              authenticatedAt: nextSession.authenticatedAt,
            });
          } else {
            const res = await authService.updateCloudProfile(nextSession.user.id, updates);
            if (!res.ok && res.error) {
              set((s) => ({
                cloudStatus: { ...s.cloudStatus, errorMessage: res.error },
              }));
            }
          }
        })
        .catch(() => {
          set({ session: prevSession });
        });
    },

    createWorkspace: (input) => {
      const prev = get();
      const ownerId = prev.session?.user.id ?? DEMO_USER.id;
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();

      const isSupabase = prev.session?.mode === 'supabase';
      const newWorkspace = createWorkspaceRecord({
        id: isSupabase
          ? generateUuid()
          : `ws-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        ownerId,
        deviceId: device.id,
        name: input.name,
        description: input.description,
        category: input.category,
        nowIso,
      });

      const operation = buildLocalOperation({
        workspaceId: newWorkspace.id,
        workspaceName: newWorkspace.name,
        deviceId: device.id,
        deviceName: device.name,
        userId: ownerId,
        actionType: 'WORKSPACE_CREATE',
        summary: `Created workspace "${newWorkspace.name}" (${newWorkspace.category})`,
        payload: buildWorkspaceMutationPayload(newWorkspace, {
          name: newWorkspace.name,
          category: newWorkspace.category,
          description: newWorkspace.description,
        }),
        baseVersion: 0,
        localSequence: allocateSequence(),
        version: newWorkspace.version,
        nowIso,
      });

      const activity: ActivityLogEntry = {
        id: `act-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        ownerId,
        type: 'workspace',
        title: `Created "${newWorkspace.name}"`,
        detail: isSupabase
          ? 'Saved to local IndexedDB and queued for bidirectional Supabase sync.'
          : 'Saved new workspace and initial workflow to local IndexedDB.',
        workspaceId: newWorkspace.id,
        deviceName: device.name,
        timestamp: nowIso,
      };

      const prevWorkspaces = prev.workspaces;
      const prevOps = prev.syncOperations;
      const prevActivities = prev.activities;
      const prevActiveId = prev.activeWorkspaceId;

      const nextOps = [operation, ...prevOps];
      set({
        workspaces: [newWorkspace, ...prevWorkspaces],
        activeWorkspaceId: newWorkspace.id,
        syncOperations: nextOps,
        queueSummary: recomputeQueueSummary(nextOps),
        activities: [activity, ...prevActivities],
      });
      set({ syncState: recomputeSyncState() });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::workspace::${newWorkspace.id}`, async () => {
          await stateCaptureManager
            .getRepository()
            .saveWorkspaceWithOperation(ownerId, newWorkspace, operation, activity);
          await stateCaptureManager
            .getRepository()
            .saveUserMetadata(ownerId, buildMetadataPayload(get()));
        })
        .then(() => {
          if (isSupabase) {
            scheduleCloudPush();
          }
        })
        .catch(() => {
          // Preserve previous state if local transaction fails
          set({
            workspaces: prevWorkspaces,
            activeWorkspaceId: prevActiveId,
            syncOperations: prevOps,
            activities: prevActivities,
          });
        });

      return newWorkspace;
    },

    editWorkspace: (workspaceId, updates) => {
      const prev = get();
      const target = prev.workspaces.find((w) => w.id === workspaceId);
      if (!target || !prev.session) return;

      const ownerId = prev.session.user.id;
      const isSupabase = prev.session.mode === 'supabase';
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();
      const updated = updateWorkspaceMetadata(target, updates, device.id, nowIso);

      const operation = buildLocalOperation({
        workspaceId: updated.id,
        workspaceName: updated.name,
        deviceId: device.id,
        deviceName: device.name,
        userId: ownerId,
        actionType: 'WORKSPACE_UPDATE',
        summary: `Updated workspace metadata for "${updated.name}"`,
        payload: buildWorkspaceMutationPayload(updated, {
          name: updated.name,
          category: updated.category,
          description: updated.description,
        }),
        baseVersion: target.version,
        localSequence: allocateSequence(),
        version: updated.version,
        nowIso,
      });

      const activity: ActivityLogEntry = {
        id: `act-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        ownerId,
        type: 'workspace',
        title: `Updated "${updated.name}"`,
        detail: `Category set to ${updated.category}. Persisted to local IndexedDB.`,
        workspaceId,
        deviceName: device.name,
        timestamp: nowIso,
      };

      const prevWorkspaces = prev.workspaces;
      const prevOps = prev.syncOperations;
      const prevActivities = prev.activities;

      const nextOps = [operation, ...prevOps];
      set({
        workspaces: prevWorkspaces.map((ws) => (ws.id === workspaceId ? updated : ws)),
        syncOperations: nextOps,
        queueSummary: recomputeQueueSummary(nextOps),
        activities: [activity, ...prevActivities],
      });
      set({ syncState: recomputeSyncState() });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::workspace::${workspaceId}`, async () => {
          await stateCaptureManager
            .getRepository()
            .saveWorkspaceWithOperation(ownerId, updated, operation, activity);
        })
        .then(() => {
          if (isSupabase) {
            scheduleCloudPush();
          }
        })
        .catch(() => {
          set({
            workspaces: prevWorkspaces,
            syncOperations: prevOps,
            activities: prevActivities,
          });
        });
    },

    deleteWorkspace: (workspaceId) => {
      const prev = get();
      const target = prev.workspaces.find((w) => w.id === workspaceId);
      if (!target || !prev.session) return;

      const ownerId = prev.session.user.id;
      const isSupabase = prev.session.mode === 'supabase';
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();

      const deleteOp =
        isSupabase && isValidUuid(workspaceId)
          ? buildLocalOperation({
              workspaceId: target.id,
              workspaceName: target.name,
              deviceId: device.id,
              deviceName: device.name,
              userId: ownerId,
              actionType: 'WORKSPACE_DELETE',
              summary: `Deleted workspace "${target.name}"`,
              payload: { deleted: true, workspaceId: target.id },
              baseVersion: target.version,
              localSequence: allocateSequence(),
              version: target.version + 1,
              nowIso,
            })
          : undefined;

      const activity: ActivityLogEntry = {
        id: `act-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        ownerId,
        type: 'workspace',
        title: `Deleted "${target.name}"`,
        detail: isSupabase
          ? 'Removed workspace locally and queued deletion for cross-device sync.'
          : 'Removed workspace and associated local snapshots from IndexedDB.',
        deviceName: device.name,
        timestamp: nowIso,
      };

      const prevWorkspaces = prev.workspaces;
      const prevSnapshots = prev.snapshots;
      const prevConflicts = prev.conflicts;
      const prevOps = prev.syncOperations;
      const prevActivities = prev.activities;
      const prevActiveId = prev.activeWorkspaceId;

      const remainingWorkspaces = prevWorkspaces.filter((w) => w.id !== workspaceId);
      const nextActiveId =
        prevActiveId === workspaceId ? remainingWorkspaces[0]?.id ?? null : prevActiveId;
      const nextOps = deleteOp ? [deleteOp, ...prevOps] : prevOps;

      set({
        workspaces: remainingWorkspaces,
        snapshots: prevSnapshots.filter((s) => s.workspaceId !== workspaceId),
        conflicts: prevConflicts.filter((c) => c.workspaceId !== workspaceId),
        syncOperations: nextOps,
        queueSummary: recomputeQueueSummary(nextOps),
        activeWorkspaceId: nextActiveId,
        activities: [activity, ...prevActivities],
      });
      set({ syncState: recomputeSyncState() });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::workspace::${workspaceId}`, async () => {
          await stateCaptureManager
            .getRepository()
            .deleteWorkspace(ownerId, workspaceId, activity, deleteOp);
          await stateCaptureManager
            .getRepository()
            .saveUserMetadata(ownerId, buildMetadataPayload(get()));
        })
        .then(() => {
          if (deleteOp) {
            scheduleCloudPush();
          }
        })
        .catch(() => {
          set({
            workspaces: prevWorkspaces,
            snapshots: prevSnapshots,
            conflicts: prevConflicts,
            syncOperations: prevOps,
            activeWorkspaceId: prevActiveId,
            activities: prevActivities,
          });
        });
    },

    setActiveWorkspaceId: (workspaceId) => {
      const state = get();
      if (state.activeWorkspaceId === workspaceId) return;
      set({ activeWorkspaceId: workspaceId });
      persistMetadata(false);
    },

    saveWorkspaceForm: async (form, options = {}) => {
      const prev = get();
      if (!prev.session) return false;

      const ownerId = prev.session.user.id;
      const isSupabase = prev.session.mode === 'supabase';
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();
      const cleanForm = sanitizeWorkspaceFormData(form);
      const existing =
        prev.workspaces.find((w) => w.id === prev.activeWorkspaceId) ??
        prev.workspaces[0] ??
        null;

      const prevWorkspaces = prev.workspaces;
      const prevOps = prev.syncOperations;
      const prevActiveId = prev.activeWorkspaceId;

      if (!existing) {
        const baseRecord = createWorkspaceRecord({
          id: isSupabase
            ? generateUuid()
            : `ws-primary-${ownerId.slice(0, 8)}`,
          ownerId,
          deviceId: device.id,
          name: deriveDatabaseSafeTitle(cleanForm.title),
          description: cleanForm.description,
          category: 'Operations',
          nowIso,
        });

        const newWorkspace = applyFormToWorkspace(baseRecord, cleanForm, device.id, nowIso, {
          incrementVersion: false,
          scrollPosition: options.scrollPosition,
        });

        const operation = buildLocalOperation({
          workspaceId: newWorkspace.id,
          workspaceName: newWorkspace.name,
          deviceId: device.id,
          deviceName: device.name,
          userId: ownerId,
          actionType: 'WORKSPACE_CREATE',
          summary: `Saved workspace "${newWorkspace.name}"`,
          payload: buildWorkspaceMutationPayload(newWorkspace, {
            form: newWorkspace.data.form,
          }),
          baseVersion: 0,
          localSequence: allocateSequence(),
          version: newWorkspace.version,
          nowIso,
        });

        const nextOps = [operation, ...prevOps];
        set({
          workspaces: [newWorkspace, ...prevWorkspaces],
          activeWorkspaceId: newWorkspace.id,
          syncOperations: nextOps,
          queueSummary: recomputeQueueSummary(nextOps),
        });
        set({ syncState: recomputeSyncState() });

        try {
          await stateCaptureManager.executeImmediateWrite(
            `${ownerId}::workspace::${newWorkspace.id}`,
            async () => {
              await stateCaptureManager
                .getRepository()
                .saveWorkspaceWithOperation(ownerId, newWorkspace, operation);
              await stateCaptureManager
                .getRepository()
                .saveUserMetadata(ownerId, buildMetadataPayload(get()));
            }
          );
          if (isSupabase && get().connectivity.browserOnline && !get().cloudStatus.currentDeviceRevoked) {
            const report = await get().syncNow({ ignoreBackoff: true, skipPull: true });
            if (report.push?.rejectionCode === 'RPC_NOT_DEPLOYED') {
              await activeCloudRepository.saveWorkspace(newWorkspace, get().session?.activeDeviceId);
              return true;
            }
            return !report.hadError;
          }
          return true;
        } catch {
          set({
            workspaces: prevWorkspaces,
            activeWorkspaceId: prevActiveId,
            syncOperations: prevOps,
          });
          return false;
        }
      }

      const updated = applyFormToWorkspace(existing, cleanForm, device.id, nowIso, {
        incrementVersion: true,
        scrollPosition: options.scrollPosition,
      });

      const operation = buildLocalOperation({
        workspaceId: updated.id,
        workspaceName: updated.name,
        deviceId: device.id,
        deviceName: device.name,
        userId: ownerId,
        actionType: 'WORKSPACE_UPDATE',
        summary: `Updated "${updated.name}"`,
        payload: buildWorkspaceMutationPayload(updated, {
          form: updated.data.form,
        }),
        baseVersion: existing.version,
        localSequence: allocateSequence(),
        version: updated.version,
        nowIso,
      });

      const nextOps = [operation, ...prevOps];
      set({
        workspaces: prevWorkspaces.map((ws) => (ws.id === existing.id ? updated : ws)),
        activeWorkspaceId: existing.id,
        syncOperations: nextOps,
        queueSummary: recomputeQueueSummary(nextOps),
      });
      set({ syncState: recomputeSyncState() });

      try {
        await stateCaptureManager.executeImmediateWrite(
          `${ownerId}::workspace::${updated.id}`,
          async () => {
            await stateCaptureManager
              .getRepository()
              .saveWorkspaceWithOperation(ownerId, updated, operation);
            await stateCaptureManager
              .getRepository()
              .saveUserMetadata(ownerId, buildMetadataPayload(get()));
          }
        );

        if (isSupabase && get().connectivity.browserOnline && !get().cloudStatus.currentDeviceRevoked) {
          const report = await get().syncNow({ ignoreBackoff: true, skipPull: true });

          // If the row was removed directly in Supabase Table Editor, automatically re-create it
          if (report.push?.rejectionCode === 'WORKSPACE_NOT_FOUND') {
            const recreated: WorkspaceRecord = {
              ...updated,
              version: 1,
              localRevision: 1,
              syncStatus: 'pending',
              pendingOperationsCount: 1,
            };
            const createOp = buildLocalOperation({
              workspaceId: recreated.id,
              workspaceName: recreated.name,
              deviceId: device.id,
              deviceName: device.name,
              userId: ownerId,
              actionType: 'WORKSPACE_CREATE',
              summary: `Created workspace "${recreated.name}"`,
              payload: buildWorkspaceMutationPayload(recreated, {
                form: recreated.data.form,
              }),
              baseVersion: 0,
              localSequence: allocateSequence(),
              version: 1,
              nowIso: new Date().toISOString(),
            });
            await stateCaptureManager
              .getRepository()
              .saveWorkspaceWithOperation(ownerId, recreated, createOp);
            const retryReport = await get().syncNow({ ignoreBackoff: true, skipPull: true });
            return !retryReport.hadError;
          }

          if (report.push?.rejectionCode === 'RPC_NOT_DEPLOYED') {
            await activeCloudRepository.saveWorkspace(updated, get().session?.activeDeviceId);
            return true;
          }

          return !report.hadError;
        }
        return true;
      } catch {
        set({
          workspaces: prevWorkspaces,
          syncOperations: prevOps,
        });
        return false;
      }
    },

    updateWorkspaceUIState: (workspaceId, patch) => {
      const prev = get();
      const target = prev.workspaces.find((w) => w.id === workspaceId);
      if (!target || !prev.session) return;

      const ownerId = prev.session.user.id;
      const nowIso = new Date().toISOString();
      const nextUi: WorkspaceUIState = { ...target.uiState, ...patch };
      const nextSection: EditorTab = patch.activeTab ?? target.navigationState.activeSection;

      const updated: WorkspaceRecord = {
        ...target,
        uiState: nextUi,
        navigationState: {
          route: `/workspaces/${target.id}`,
          activeSection: nextSection,
          lastVisitedAt: nowIso,
        },
      };

      set({
        workspaces: prev.workspaces.map((ws) => (ws.id === workspaceId ? updated : ws)),
      });

      // Debounce high-frequency scroll/search changes; save discrete tab/filter/selection immediately
      const isHighFrequencyOnly =
        (patch.scrollPosition !== undefined || patch.searchQuery !== undefined) &&
        patch.activeTab === undefined &&
        patch.taskStatusFilter === undefined &&
        patch.taskPriorityFilter === undefined &&
        patch.selectedComponentId === undefined &&
        patch.selectedNoteId === undefined;

      const key = `${ownerId}::workspace::${workspaceId}`;
      const isSupabase = prev.session.mode === 'supabase';
      const device = getCurrentDevice(prev.devices);
      const run = async () => {
        const latestState = get();
        const latestWs = latestState.workspaces.find((w) => w.id === workspaceId);
        if (!latestWs) return;
        if (isSupabase && latestWs.syncStatus !== 'conflict' && isValidUuid(workspaceId)) {
          const flushIso = new Date().toISOString();
          const baseVer = latestWs.version;
          const bumpedWs: WorkspaceRecord = {
            ...latestWs,
            version: baseVer + 1,
            localRevision: (latestWs.localRevision ?? baseVer) + 1,
            lastLocalSaveAt: flushIso,
            lastModifiedAt: flushIso,
            lastActiveDeviceId: device.id,
            syncStatus: 'pending',
            pendingOperationsCount: latestWs.pendingOperationsCount + 1,
          };
          const op = buildLocalOperation({
            workspaceId: bumpedWs.id,
            workspaceName: bumpedWs.name,
            deviceId: device.id,
            deviceName: device.name,
            userId: ownerId,
            actionType: 'UI_CONTEXT_CAPTURE',
            summary: `Captured UI context (${bumpedWs.uiState.activeTab} tab)`,
            payload: buildWorkspaceMutationPayload(bumpedWs, {
              activeTab: bumpedWs.uiState.activeTab,
              scrollPosition: bumpedWs.uiState.scrollPosition,
            }),
            baseVersion: baseVer,
            localSequence: allocateSequence(),
            version: bumpedWs.version,
            nowIso: flushIso,
          });
          set((s) => {
            const nextOps = [op, ...s.syncOperations];
            return {
              workspaces: s.workspaces.map((w) => (w.id === workspaceId ? bumpedWs : w)),
              syncOperations: nextOps,
              queueSummary: recomputeQueueSummary(nextOps),
            };
          });
          await stateCaptureManager
            .getRepository()
            .saveWorkspaceWithOperation(ownerId, bumpedWs, op);
          scheduleCloudPush();
        } else {
          await stateCaptureManager.getRepository().saveWorkspace(ownerId, latestWs);
        }
      };

      if (isHighFrequencyOnly) {
        stateCaptureManager.scheduleDebouncedWrite(
          key,
          prev.preferences.autoCaptureDebounceMs,
          run
        );
      } else {
        void stateCaptureManager.executeImmediateWrite(key, run).catch(() => {
          // Error status emitted by manager
        });
      }
    },

    addNote: (workspaceId, title, content) => {
      const prev = get();
      const target = prev.workspaces.find((w) => w.id === workspaceId);
      if (!target || !prev.session) return null;

      const ownerId = prev.session.user.id;
      const isSupabase = prev.session.mode === 'supabase';
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();

      const newNote: WorkspaceNote = {
        id: `note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 4)}`,
        title: title.trim(),
        content: content.trim(),
        updatedAt: nowIso,
        updatedByDeviceId: device.id,
      };

      const updated: WorkspaceRecord = {
        ...target,
        version: target.version + 1,
        localRevision: (target.localRevision ?? target.version) + 1,
        lastLocalSaveAt: nowIso,
        syncStatus: target.syncStatus === 'conflict' ? 'conflict' : 'pending',
        pendingOperationsCount: target.pendingOperationsCount + 1,
        lastModifiedAt: nowIso,
        lastActiveDeviceId: device.id,
        data: { ...target.data, notes: [newNote, ...target.data.notes] },
        uiState: {
          ...target.uiState,
          selectedNoteId: newNote.id,
          selectedComponentId: newNote.id,
        },
      };

      const operation = buildLocalOperation({
        workspaceId: updated.id,
        workspaceName: updated.name,
        deviceId: device.id,
        deviceName: device.name,
        userId: ownerId,
        actionType: 'NOTE_UPDATE',
        summary: `Added note "${newNote.title}"`,
        payload: buildWorkspaceMutationPayload(updated, {
          noteId: newNote.id,
          title: newNote.title,
        }),
        baseVersion: target.version,
        localSequence: allocateSequence(),
        version: updated.version,
        nowIso,
      });

      const prevWorkspaces = prev.workspaces;
      const prevOps = prev.syncOperations;

      const nextOps = [operation, ...prevOps];
      set({
        workspaces: prevWorkspaces.map((ws) => (ws.id === workspaceId ? updated : ws)),
        syncOperations: nextOps,
        queueSummary: recomputeQueueSummary(nextOps),
      });
      set({ syncState: recomputeSyncState() });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::workspace::${workspaceId}`, async () => {
          await stateCaptureManager
            .getRepository()
            .saveWorkspaceWithOperation(ownerId, updated, operation);
        })
        .then(() => {
          if (isSupabase) {
            scheduleCloudPush();
          }
        })
        .catch(() => {
          set({ workspaces: prevWorkspaces, syncOperations: prevOps });
        });

      return newNote;
    },

    updateNote: (workspaceId, noteId, patch) => {
      const prev = get();
      const target = prev.workspaces.find((w) => w.id === workspaceId);
      if (!target || !prev.session) return;

      const ownerId = prev.session.user.id;
      const isSupabase = prev.session.mode === 'supabase';
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();

      // Preserve the pre-edit baseVersion across rapid typing so the coalesced
      // operation advances version strictly by +1 (matching server optimistic lock).
      if (!pendingNoteBaseVersionByWorkspace.has(workspaceId)) {
        pendingNoteBaseVersionByWorkspace.set(workspaceId, target.version);
      }

      const updated: WorkspaceRecord = {
        ...target,
        localRevision: (target.localRevision ?? target.version) + 1,
        lastLocalSaveAt: nowIso,
        syncStatus: target.syncStatus === 'conflict' ? 'conflict' : 'pending',
        lastModifiedAt: nowIso,
        lastActiveDeviceId: device.id,
        data: {
          ...target.data,
          notes: target.data.notes.map((n) =>
            n.id === noteId
              ? {
                  ...n,
                  title: patch.title !== undefined ? patch.title : n.title,
                  content: patch.content !== undefined ? patch.content : n.content,
                  updatedAt: nowIso,
                  updatedByDeviceId: device.id,
                }
              : n
          ),
        },
      };

      set({
        workspaces: prev.workspaces.map((ws) => (ws.id === workspaceId ? updated : ws)),
      });

      // Debounced persistence + single coalesced durable operation record on flush
      stateCaptureManager.scheduleDebouncedWrite(
        `${ownerId}::workspace::${workspaceId}`,
        prev.preferences.autoCaptureDebounceMs,
        async () => {
          const latestState = get();
          const latestWs = latestState.workspaces.find((w) => w.id === workspaceId);
          if (!latestWs) {
            pendingNoteBaseVersionByWorkspace.delete(workspaceId);
            return;
          }
          const baseVer =
            pendingNoteBaseVersionByWorkspace.get(workspaceId) ?? latestWs.version;
          pendingNoteBaseVersionByWorkspace.delete(workspaceId);
          const nextVer = baseVer + 1;
          const flushIso = new Date().toISOString();
          const committedWs: WorkspaceRecord = {
            ...latestWs,
            version: nextVer,
            pendingOperationsCount: latestWs.pendingOperationsCount + 1,
            lastModifiedAt: flushIso,
            lastLocalSaveAt: flushIso,
          };
          const latestNote = committedWs.data.notes.find((n) => n.id === noteId);
          const operation = buildLocalOperation({
            workspaceId: committedWs.id,
            workspaceName: committedWs.name,
            deviceId: device.id,
            deviceName: device.name,
            userId: ownerId,
            actionType: 'NOTE_UPDATE',
            summary: `Updated note "${latestNote?.title ?? noteId}"`,
            payload: buildWorkspaceMutationPayload(committedWs, {
              noteId,
              title: latestNote?.title ?? '',
            }),
            baseVersion: baseVer,
            localSequence: allocateSequence(),
            version: nextVer,
            nowIso: flushIso,
          });
          set((s) => {
            const nextOps = [operation, ...s.syncOperations];
            return {
              workspaces: s.workspaces.map((w) =>
                w.id === workspaceId ? committedWs : w
              ),
              syncOperations: nextOps,
              queueSummary: recomputeQueueSummary(nextOps),
            };
          });
          set({ syncState: recomputeSyncState() });
          await stateCaptureManager
            .getRepository()
            .saveWorkspaceWithOperation(ownerId, committedWs, operation);
          if (isSupabase) {
            scheduleCloudPush();
          }
        }
      );
    },

    deleteNote: (workspaceId, noteId) => {
      const prev = get();
      const target = prev.workspaces.find((w) => w.id === workspaceId);
      if (!target || !prev.session) return;

      const ownerId = prev.session.user.id;
      const isSupabase = prev.session.mode === 'supabase';
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();
      const remaining = target.data.notes.filter((n) => n.id !== noteId);

      const updated: WorkspaceRecord = {
        ...target,
        version: target.version + 1,
        localRevision: (target.localRevision ?? target.version) + 1,
        lastLocalSaveAt: nowIso,
        syncStatus: target.syncStatus === 'conflict' ? 'conflict' : 'pending',
        pendingOperationsCount: target.pendingOperationsCount + 1,
        lastModifiedAt: nowIso,
        lastActiveDeviceId: device.id,
        data: { ...target.data, notes: remaining },
        uiState: {
          ...target.uiState,
          selectedNoteId:
            target.uiState.selectedNoteId === noteId
              ? remaining[0]?.id ?? null
              : target.uiState.selectedNoteId,
        },
      };

      const operation = buildLocalOperation({
        workspaceId: updated.id,
        workspaceName: updated.name,
        deviceId: device.id,
        deviceName: device.name,
        userId: ownerId,
        actionType: 'NOTE_UPDATE',
        summary: `Deleted note from "${updated.name}"`,
        payload: buildWorkspaceMutationPayload(updated, { noteId, deleted: true }),
        baseVersion: target.version,
        localSequence: allocateSequence(),
        version: updated.version,
        nowIso,
      });

      const prevWorkspaces = prev.workspaces;
      const prevOps = prev.syncOperations;
      const nextOps = [operation, ...prevOps];
      set({
        workspaces: prevWorkspaces.map((ws) => (ws.id === workspaceId ? updated : ws)),
        syncOperations: nextOps,
        queueSummary: recomputeQueueSummary(nextOps),
      });
      set({ syncState: recomputeSyncState() });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::workspace::${workspaceId}`, async () => {
          await stateCaptureManager
            .getRepository()
            .saveWorkspaceWithOperation(ownerId, updated, operation);
        })
        .then(() => {
          if (isSupabase) {
            scheduleCloudPush();
          }
        })
        .catch(() => {
          set({ workspaces: prevWorkspaces, syncOperations: prevOps });
        });
    },

    addTask: (workspaceId, input) => {
      const prev = get();
      const target = prev.workspaces.find((w) => w.id === workspaceId);
      if (!target || !prev.session) return null;

      const ownerId = prev.session.user.id;
      const isSupabase = prev.session.mode === 'supabase';
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();

      const newTask: WorkspaceTask = {
        id: `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 4)}`,
        title: input.title.trim(),
        status: 'todo',
        priority: input.priority,
        assignee: input.assignee.trim() || prev.session.user.fullName || 'Alex Chen',
        dueDate: input.dueDate || '2026-12-07',
        updatedAt: nowIso,
      };

      const updated: WorkspaceRecord = {
        ...target,
        version: target.version + 1,
        localRevision: (target.localRevision ?? target.version) + 1,
        lastLocalSaveAt: nowIso,
        syncStatus: target.syncStatus === 'conflict' ? 'conflict' : 'pending',
        pendingOperationsCount: target.pendingOperationsCount + 1,
        lastModifiedAt: nowIso,
        lastActiveDeviceId: device.id,
        data: { ...target.data, tasks: [newTask, ...target.data.tasks] },
        uiState: { ...target.uiState, selectedComponentId: newTask.id },
      };

      const operation = buildLocalOperation({
        workspaceId: updated.id,
        workspaceName: updated.name,
        deviceId: device.id,
        deviceName: device.name,
        userId: ownerId,
        actionType: 'TASK_UPDATE',
        summary: `Added task "${newTask.title}"`,
        payload: buildWorkspaceMutationPayload(updated, {
          taskId: newTask.id,
          title: newTask.title,
          status: newTask.status,
        }),
        baseVersion: target.version,
        localSequence: allocateSequence(),
        version: updated.version,
        nowIso,
      });

      const prevWorkspaces = prev.workspaces;
      const prevOps = prev.syncOperations;

      const nextOps = [operation, ...prevOps];
      set({
        workspaces: prevWorkspaces.map((ws) => (ws.id === workspaceId ? updated : ws)),
        syncOperations: nextOps,
        queueSummary: recomputeQueueSummary(nextOps),
      });
      set({ syncState: recomputeSyncState() });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::workspace::${workspaceId}`, async () => {
          await stateCaptureManager
            .getRepository()
            .saveWorkspaceWithOperation(ownerId, updated, operation);
        })
        .then(() => {
          if (isSupabase) {
            scheduleCloudPush();
          }
        })
        .catch(() => {
          set({ workspaces: prevWorkspaces, syncOperations: prevOps });
        });

      return newTask;
    },

    updateTaskStatus: (workspaceId, taskId, status) => {
      const prev = get();
      const target = prev.workspaces.find((w) => w.id === workspaceId);
      const taskObj = target?.data.tasks.find((t) => t.id === taskId);
      if (!target || !taskObj || !prev.session) return;

      const ownerId = prev.session.user.id;
      const isSupabase = prev.session.mode === 'supabase';
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();

      const updated: WorkspaceRecord = {
        ...target,
        version: target.version + 1,
        localRevision: (target.localRevision ?? target.version) + 1,
        lastLocalSaveAt: nowIso,
        syncStatus: target.syncStatus === 'conflict' ? 'conflict' : 'pending',
        pendingOperationsCount: target.pendingOperationsCount + 1,
        lastModifiedAt: nowIso,
        lastActiveDeviceId: device.id,
        data: {
          ...target.data,
          tasks: target.data.tasks.map((t) =>
            t.id === taskId ? { ...t, status, updatedAt: nowIso } : t
          ),
        },
      };

      const operation = buildLocalOperation({
        workspaceId: updated.id,
        workspaceName: updated.name,
        deviceId: device.id,
        deviceName: device.name,
        userId: ownerId,
        actionType: 'TASK_UPDATE',
        summary: `Moved "${taskObj.title}" to ${status.replace('_', ' ')}`,
        payload: buildWorkspaceMutationPayload(updated, { taskId, status }),
        baseVersion: target.version,
        localSequence: allocateSequence(),
        version: updated.version,
        nowIso,
      });

      const prevWorkspaces = prev.workspaces;
      const prevOps = prev.syncOperations;

      const nextOps = [operation, ...prevOps];
      set({
        workspaces: prevWorkspaces.map((ws) => (ws.id === workspaceId ? updated : ws)),
        syncOperations: nextOps,
        queueSummary: recomputeQueueSummary(nextOps),
      });
      set({ syncState: recomputeSyncState() });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::workspace::${workspaceId}`, async () => {
          await stateCaptureManager
            .getRepository()
            .saveWorkspaceWithOperation(ownerId, updated, operation);
        })
        .then(() => {
          if (isSupabase) {
            scheduleCloudPush();
          }
        })
        .catch(() => {
          set({ workspaces: prevWorkspaces, syncOperations: prevOps });
        });
    },

    deleteTask: (workspaceId, taskId) => {
      const prev = get();
      const target = prev.workspaces.find((w) => w.id === workspaceId);
      if (!target || !prev.session) return;

      const ownerId = prev.session.user.id;
      const isSupabase = prev.session.mode === 'supabase';
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();

      const updated: WorkspaceRecord = {
        ...target,
        version: target.version + 1,
        localRevision: (target.localRevision ?? target.version) + 1,
        lastLocalSaveAt: nowIso,
        syncStatus: target.syncStatus === 'conflict' ? 'conflict' : 'pending',
        pendingOperationsCount: target.pendingOperationsCount + 1,
        lastModifiedAt: nowIso,
        data: {
          ...target.data,
          tasks: target.data.tasks.filter((t) => t.id !== taskId),
        },
      };

      const operation = buildLocalOperation({
        workspaceId: updated.id,
        workspaceName: updated.name,
        deviceId: device.id,
        deviceName: device.name,
        userId: ownerId,
        actionType: 'TASK_UPDATE',
        summary: `Removed task from "${updated.name}"`,
        payload: buildWorkspaceMutationPayload(updated, { taskId, deleted: true }),
        baseVersion: target.version,
        localSequence: allocateSequence(),
        version: updated.version,
        nowIso,
      });

      const prevWorkspaces = prev.workspaces;
      const prevOps = prev.syncOperations;
      const nextOps = [operation, ...prevOps];
      set({
        workspaces: prevWorkspaces.map((ws) => (ws.id === workspaceId ? updated : ws)),
        syncOperations: nextOps,
        queueSummary: recomputeQueueSummary(nextOps),
      });
      set({ syncState: recomputeSyncState() });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::workspace::${workspaceId}`, async () => {
          await stateCaptureManager
            .getRepository()
            .saveWorkspaceWithOperation(ownerId, updated, operation);
        })
        .then(() => {
          if (isSupabase) {
            scheduleCloudPush();
          }
        })
        .catch(() => {
          set({ workspaces: prevWorkspaces, syncOperations: prevOps });
        });
    },

    toggleWidgetVisibility: (workspaceId, widgetId) => {
      const prev = get();
      const target = prev.workspaces.find((w) => w.id === workspaceId);
      if (!target || !prev.session) return;

      const ownerId = prev.session.user.id;
      const isSupabase = prev.session.mode === 'supabase';
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();
      const targetWidget = target.data.widgets.find((w) => w.id === widgetId);
      const nextVisible = targetWidget ? !targetWidget.visible : true;

      const updated: WorkspaceRecord = {
        ...target,
        version: target.version + 1,
        localRevision: (target.localRevision ?? target.version) + 1,
        lastLocalSaveAt: nowIso,
        syncStatus: target.syncStatus === 'conflict' ? 'conflict' : 'pending',
        pendingOperationsCount: target.pendingOperationsCount + 1,
        lastModifiedAt: nowIso,
        lastActiveDeviceId: device.id,
        data: {
          ...target.data,
          widgets: target.data.widgets.map((w) =>
            w.id === widgetId ? { ...w, visible: !w.visible } : w
          ),
        },
      };

      const operation = buildLocalOperation({
        workspaceId: updated.id,
        workspaceName: updated.name,
        deviceId: device.id,
        deviceName: device.name,
        userId: ownerId,
        actionType: 'WIDGET_UPDATE',
        summary: `${nextVisible ? 'Shown' : 'Hidden'} widget "${targetWidget?.title ?? widgetId}"`,
        payload: buildWorkspaceMutationPayload(updated, {
          widgetId,
          visible: nextVisible,
        }),
        baseVersion: target.version,
        localSequence: allocateSequence(),
        version: updated.version,
        nowIso,
      });

      const prevWorkspaces = prev.workspaces;
      const prevOps = prev.syncOperations;
      const nextOps = [operation, ...prevOps];
      set({
        workspaces: prevWorkspaces.map((ws) => (ws.id === workspaceId ? updated : ws)),
        syncOperations: nextOps,
        queueSummary: recomputeQueueSummary(nextOps),
      });
      set({ syncState: recomputeSyncState() });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::workspace::${workspaceId}`, async () => {
          await stateCaptureManager
            .getRepository()
            .saveWorkspaceWithOperation(ownerId, updated, operation);
        })
        .then(() => {
          if (isSupabase) {
            scheduleCloudPush();
          }
        })
        .catch(() => {
          set({ workspaces: prevWorkspaces, syncOperations: prevOps });
        });
    },

    updateWorkflowStepStatus: (workspaceId, stepId, status) => {
      const prev = get();
      const target = prev.workspaces.find((w) => w.id === workspaceId);
      if (!target || !prev.session) return;

      const ownerId = prev.session.user.id;
      const isSupabase = prev.session.mode === 'supabase';
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();

      const updatedSteps = target.workflowState.steps.map((s) =>
        s.id === stepId
          ? {
              ...s,
              status,
              completedAt: status === 'completed' ? nowIso : undefined,
            }
          : s
      );

      const activeIdx = updatedSteps.findIndex((s) => s.status === 'active');
      const fallbackIdx = updatedSteps.findIndex((s) => s.status === 'pending');
      const nextIndex =
        activeIdx !== -1
          ? activeIdx
          : fallbackIdx !== -1
            ? fallbackIdx
            : Math.max(0, updatedSteps.length - 1);

      const updated: WorkspaceRecord = {
        ...target,
        version: target.version + 1,
        localRevision: (target.localRevision ?? target.version) + 1,
        lastLocalSaveAt: nowIso,
        syncStatus: target.syncStatus === 'conflict' ? 'conflict' : 'pending',
        pendingOperationsCount: target.pendingOperationsCount + 1,
        lastModifiedAt: nowIso,
        lastActiveDeviceId: device.id,
        workflowState: {
          ...target.workflowState,
          currentStepIndex: nextIndex,
          steps: updatedSteps,
        },
      };

      const stepTitle =
        target.workflowState.steps.find((s) => s.id === stepId)?.title ?? 'step';

      const operation = buildLocalOperation({
        workspaceId: updated.id,
        workspaceName: updated.name,
        deviceId: device.id,
        deviceName: device.name,
        userId: ownerId,
        actionType: 'WORKFLOW_STEP',
        summary: `Marked workflow step "${stepTitle}" as ${status}`,
        payload: buildWorkspaceMutationPayload(updated, {
          stepId,
          status,
          currentStepIndex: nextIndex,
        }),
        baseVersion: target.version,
        localSequence: allocateSequence(),
        version: updated.version,
        nowIso,
      });

      const prevWorkspaces = prev.workspaces;
      const prevOps = prev.syncOperations;

      const nextOps = [operation, ...prevOps];
      set({
        workspaces: prevWorkspaces.map((ws) => (ws.id === workspaceId ? updated : ws)),
        syncOperations: nextOps,
        queueSummary: recomputeQueueSummary(nextOps),
      });
      set({ syncState: recomputeSyncState() });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::workspace::${workspaceId}`, async () => {
          await stateCaptureManager
            .getRepository()
            .saveWorkspaceWithOperation(ownerId, updated, operation);
        })
        .then(() => {
          if (isSupabase) {
            scheduleCloudPush();
          }
        })
        .catch(() => {
          set({ workspaces: prevWorkspaces, syncOperations: prevOps });
        });
    },

    createManualSnapshot: (workspaceId, label) => {
      const prev = get();
      const ws = prev.workspaces.find((w) => w.id === workspaceId);
      if (!ws || !prev.session) return null;

      const ownerId = prev.session.user.id;
      const isSupabase = prev.session.mode === 'supabase';
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();

      const snap = recoveryService.createManualSnapshot(
        ws,
        label,
        device.id,
        device.name,
        nowIso
      );
      const scopedSnap: RecoverySnapshot = {
        ...snap,
        id: isSupabase ? generateUuid() : snap.id,
        ownerId,
        storageOrigin: 'local',
      };

      const activity: ActivityLogEntry = {
        id: `act-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        ownerId,
        type: 'recovery',
        title: `Captured snapshot "${scopedSnap.label}"`,
        detail: isSupabase
          ? `Saved recovery point for ${ws.name} at v${ws.version} locally and queued for Supabase cloud snapshots.`
          : `Saved recovery point for ${ws.name} at v${ws.version} to IndexedDB.`,
        workspaceId: ws.id,
        deviceName: device.name,
        timestamp: nowIso,
      };

      const prevSnaps = prev.snapshots;
      const prevActivities = prev.activities;

      set({
        snapshots: [scopedSnap, ...prevSnaps],
        activities: [activity, ...prevActivities],
      });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::snapshot::${scopedSnap.id}`, async () => {
          await stateCaptureManager.getRepository().saveSnapshot(ownerId, scopedSnap, activity);
        })
        .catch(() => {
          set({ snapshots: prevSnaps, activities: prevActivities });
        });

      if (isSupabase) {
        mirrorToCloud('Cloud snapshot creation', async (activeDeviceId) => {
          const savedCloudSnap = await activeCloudRepository.createSnapshot(
            scopedSnap,
            activeDeviceId
          );
          set((s) => ({
            snapshots: s.snapshots.map((item) =>
              item.id === scopedSnap.id ? { ...savedCloudSnap, storageOrigin: 'cloud' } : item
            ),
          }));
        });
      }

      return scopedSnap;
    },

    restoreSnapshot: (snapshotId) => {
      const prev = get();
      const targetSnap = prev.snapshots.find((s) => s.id === snapshotId);
      if (!targetSnap || !prev.session) return false;
      const currentWs = prev.workspaces.find((w) => w.id === targetSnap.workspaceId);
      if (!currentWs) return false;

      const ownerId = prev.session.user.id;
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();

      const { restoredWorkspace, preRestoreSnapshot } = recoveryService.executeSafeRestore(
        currentWs,
        targetSnap,
        device.id,
        device.name,
        nowIso
      );

      const isSupabase = prev.session.mode === 'supabase';
      const safetySnap: RecoverySnapshot | null = prev.preferences.autoSnapshotOnRestore
        ? {
            ...preRestoreSnapshot,
            id: isSupabase ? generateUuid() : preRestoreSnapshot.id,
            ownerId,
            storageOrigin: 'local',
          }
        : null;

      const operation = buildLocalOperation({
        workspaceId: restoredWorkspace.id,
        workspaceName: restoredWorkspace.name,
        deviceId: device.id,
        deviceName: device.name,
        userId: ownerId,
        actionType: 'SNAPSHOT_RESTORE',
        summary: `Restored "${restoredWorkspace.name}" to "${targetSnap.label}" (preserved pre-restore snapshot)`,
        payload: buildWorkspaceMutationPayload(restoredWorkspace, {
          snapshotId: targetSnap.id,
          targetVersion: targetSnap.version,
        }),
        baseVersion: currentWs.version,
        localSequence: allocateSequence(),
        version: restoredWorkspace.version,
        nowIso,
      });

      const activity: ActivityLogEntry = {
        id: `act-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        ownerId,
        type: 'recovery',
        title: `Restored "${restoredWorkspace.name}"`,
        detail: `Applied snapshot "${targetSnap.label}" and saved pre-restore safety snapshot v${currentWs.version}.`,
        workspaceId: currentWs.id,
        deviceName: device.name,
        timestamp: nowIso,
      };

      const prevWorkspaces = prev.workspaces;
      const prevSnaps = prev.snapshots;
      const prevOps = prev.syncOperations;
      const prevActivities = prev.activities;

      const nextOps = [operation, ...prevOps];
      set({
        workspaces: prevWorkspaces.map((w) =>
          w.id === currentWs.id ? restoredWorkspace : w
        ),
        snapshots: safetySnap ? [safetySnap, ...prevSnaps] : prevSnaps,
        syncOperations: nextOps,
        queueSummary: recomputeQueueSummary(nextOps),
        activities: [activity, ...prevActivities],
      });
      set({ syncState: recomputeSyncState() });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::restore::${currentWs.id}`, async () => {
          await stateCaptureManager
            .getRepository()
            .restoreWorkspaceAtomic(
              ownerId,
              restoredWorkspace,
              safetySnap,
              operation,
              activity
            );
        })
        .then(() => {
          if (isSupabase) {
            scheduleCloudPush();
          }
        })
        .catch(() => {
          set({
            workspaces: prevWorkspaces,
            snapshots: prevSnaps,
            syncOperations: prevOps,
            activities: prevActivities,
          });
        });

      if (isSupabase) {
        mirrorToCloud('Cloud snapshot restore metadata', async (activeDeviceId) => {
          if (safetySnap) {
            const savedCloudSafety = await activeCloudRepository.createSnapshot(
              safetySnap,
              activeDeviceId
            );
            set((s) => ({
              snapshots: s.snapshots.map((item) =>
                item.id === safetySnap.id ? { ...savedCloudSafety, storageOrigin: 'cloud' } : item
              ),
            }));
          }
          await activeCloudRepository.recordRecoveryEvent({
            workspaceId: restoredWorkspace.id,
            snapshotId: isValidUuid(targetSnap.id) ? targetSnap.id : null,
            deviceId: activeDeviceId,
            metadata: {
              event: 'snapshot_restore',
              restoredFromVersion: targetSnap.version,
              restoredToVersion: restoredWorkspace.version,
              label: targetSnap.label,
            },
          });
        });
      }

      return true;
    },

    chooseConflictFieldResolution: (conflictId, fieldPath, choice, mergedValue) => {
      const prev = get();
      if (!prev.session) return;
      const ownerId = prev.session.user.id;
      const updatedList = prev.conflicts.map((c) =>
        c.id === conflictId
          ? conflictService.selectFieldResolution(c, fieldPath, choice, mergedValue)
          : c
      );
      const updatedConflict = updatedList.find((c) => c.id === conflictId);
      set({ conflicts: updatedList });

      if (updatedConflict) {
        stateCaptureManager.scheduleDebouncedWrite(
          `${ownerId}::conflict::${conflictId}`,
          prev.preferences.autoCaptureDebounceMs,
          async () => {
            const latest = get().conflicts.find((c) => c.id === conflictId);
            if (!latest) return;
            await stateCaptureManager.getRepository().saveConflict(ownerId, latest);
          }
        );
      }
    },

    finalizeConflict: (conflictId) => {
      const prev = get();
      const target = prev.conflicts.find((c) => c.id === conflictId);
      if (!target || !prev.session || !conflictService.canFinalize(target)) return false;

      const ownerId = prev.session.user.id;
      const device = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();

      const resolvedConflict: SyncConflict = {
        ...target,
        ownerId,
        status: 'resolved',
        resolvedAt: nowIso,
      };

      const isSupabase = prev.session.mode === 'supabase';
      const targetWs = prev.workspaces.find((w) => w.id === target.workspaceId) ?? null;

      let updatedWs: WorkspaceRecord | null = null;
      const effectiveBaseVersion = targetWs
        ? Math.max(targetWs.version, target.remoteVersion)
        : target.remoteVersion;

      if (targetWs) {
        const allKeepRemote =
          Boolean(target.remoteWorkspaceSnapshot) &&
          target.fields.length > 0 &&
          target.fields.every((f) => f.resolution === 'keep_remote');

        let baseWorkspace: WorkspaceRecord = allKeepRemote && target.remoteWorkspaceSnapshot
          ? {
              ...target.remoteWorkspaceSnapshot,
              id: targetWs.id,
              ownerId,
            }
          : { ...targetWs };

        for (const field of target.fields) {
          const chosenValue =
            field.resolution === 'keep_local'
              ? field.localValue
              : field.resolution === 'keep_remote'
                ? field.remoteValue
                : field.mergedValue ?? field.localValue;

          if (field.fieldPath === 'workspace.name' && chosenValue.trim()) {
            baseWorkspace = { ...baseWorkspace, name: chosenValue.trim() };
          } else if (field.fieldPath === 'workspace.description') {
            baseWorkspace = { ...baseWorkspace, description: chosenValue };
          }
        }

        updatedWs = {
          ...baseWorkspace,
          version: effectiveBaseVersion + 1,
          syncStatus: 'pending',
          pendingOperationsCount: targetWs.pendingOperationsCount + 1,
          lastModifiedAt: nowIso,
          lastActiveDeviceId: device.id,
        };
      }

      const operation = updatedWs
        ? buildLocalOperation({
            workspaceId: updatedWs.id,
            workspaceName: updatedWs.name,
            deviceId: device.id,
            deviceName: device.name,
            userId: ownerId,
            actionType: 'CONFLICT_RESOLVE',
            summary: `Resolved ${target.fields.length} divergent fields in "${updatedWs.name}"`,
            payload: buildWorkspaceMutationPayload(updatedWs, {
              conflictId,
              resolvedFieldsCount: target.fields.length,
            }),
            baseVersion: effectiveBaseVersion,
            localSequence: allocateSequence(),
            version: updatedWs.version,
            nowIso,
          })
        : null;

      const activity: ActivityLogEntry = {
        id: `act-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        ownerId,
        type: 'conflict',
        title: `Resolved conflict in "${target.workspaceName}"`,
        detail: `All ${target.fields.length} conflicting fields reconciled without overwriting history.`,
        workspaceId: target.workspaceId,
        deviceName: device.name,
        timestamp: nowIso,
      };

      const prevConflicts = prev.conflicts;
      const prevWorkspaces = prev.workspaces;
      const prevOps = prev.syncOperations;
      const prevActivities = prev.activities;

      const nextOps = operation ? [operation, ...prevOps] : prevOps;
      set({
        conflicts: prevConflicts.map((c) => (c.id === conflictId ? resolvedConflict : c)),
        workspaces: updatedWs
          ? prevWorkspaces.map((w) => (w.id === updatedWs.id ? updatedWs : w))
          : prevWorkspaces,
        syncOperations: nextOps,
        queueSummary: recomputeQueueSummary(nextOps),
        activities: [activity, ...prevActivities],
      });
      set({ syncState: recomputeSyncState() });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::conflict::${conflictId}`, async () => {
          await stateCaptureManager
            .getRepository()
            .finalizeConflictAtomic(
              ownerId,
              resolvedConflict,
              updatedWs,
              operation,
              activity
            );
        })
        .then(() => {
          if (isSupabase) {
            scheduleCloudPush();
          }
        })
        .catch(() => {
          set({
            conflicts: prevConflicts,
            workspaces: prevWorkspaces,
            syncOperations: prevOps,
            activities: prevActivities,
          });
          set({ syncState: recomputeSyncState() });
        });

      return true;
    },

    handoffWorkspaceToDevice: (workspaceId, targetDeviceId) => {
      const prev = get();
      const ws = prev.workspaces.find((w) => w.id === workspaceId);
      const targetDev = prev.devices.find((d) => d.id === targetDeviceId && !d.revoked);
      if (!ws || !targetDev || !prev.session) return;

      const ownerId = prev.session.user.id;
      const currentDevice = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();

      const isSupabase = prev.session.mode === 'supabase';
      const handoffSnap: RecoverySnapshot = {
        id: isSupabase ? generateUuid() : `snap-handoff-${Date.now().toString(36)}`,
        ownerId,
        schemaVersion: SCHEMA_VERSION,
        storageOrigin: 'local',
        workspaceId: ws.id,
        workspaceName: ws.name,
        version: ws.version,
        label: `Handoff to ${targetDev.name}`,
        trigger: 'device-handoff',
        createdAt: nowIso,
        deviceId: currentDevice.id,
        deviceName: currentDevice.name,
        summary: `Prepared Smart Device Handoff context (${ws.uiState.activeTab} tab, scroll ${ws.uiState.scrollPosition}px) for ${targetDev.name}.`,
        statePayload: {
          name: ws.name,
          description: ws.description,
          category: ws.category,
          data: structuredClone(ws.data),
          uiState: { ...ws.uiState },
          navigationState: { ...ws.navigationState },
          workflowState: structuredClone(ws.workflowState),
        },
      };

      const updatedDevice: DeviceRecord = {
        ...targetDev,
        ownerId,
        lastWorkspaceId: ws.id,
        lastWorkspaceName: ws.name,
        lastSection: ws.uiState.activeTab,
        lastActiveAt: nowIso,
      };

      const activity: ActivityLogEntry = {
        id: `act-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        ownerId,
        type: 'device',
        title: `Smart handoff prepared for ${targetDev.name}`,
        detail: isSupabase
          ? `Packaged "${ws.name}" (${ws.uiState.activeTab} tab, v${ws.version}) locally and queued cloud snapshot.`
          : `Packaged "${ws.name}" (${ws.uiState.activeTab} tab, v${ws.version}) in local storage.`,
        workspaceId: ws.id,
        deviceName: currentDevice.name,
        timestamp: nowIso,
      };

      const prevSnaps = prev.snapshots;
      const prevDevices = prev.devices;
      const prevActivities = prev.activities;

      set({
        snapshots: [handoffSnap, ...prevSnaps],
        devices: prevDevices.map((d) => (d.id === targetDeviceId ? updatedDevice : d)),
        activities: [activity, ...prevActivities],
      });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::device::${targetDeviceId}`, async () => {
          await stateCaptureManager
            .getRepository()
            .saveDevice(ownerId, updatedDevice, handoffSnap, activity);
        })
        .catch(() => {
          set({
            snapshots: prevSnaps,
            devices: prevDevices,
            activities: prevActivities,
          });
        });

      if (isSupabase) {
        mirrorToCloud('Cloud device handoff snapshot', async (activeDeviceId) => {
          const savedCloudSnap = await activeCloudRepository.createSnapshot(
            handoffSnap,
            activeDeviceId
          );
          set((s) => ({
            snapshots: s.snapshots.map((item) =>
              item.id === handoffSnap.id ? { ...savedCloudSnap, storageOrigin: 'cloud' } : item
            ),
          }));
          await activeCloudRepository.recordRecoveryEvent({
            workspaceId: ws.id,
            snapshotId: savedCloudSnap.id,
            deviceId: activeDeviceId,
            metadata: {
              event: 'device_handoff',
              targetDeviceId: targetDev.id,
              targetDeviceName: targetDev.name,
              activeTab: ws.uiState.activeTab,
            },
          });
        });
      }
    },

    revokeDevice: (deviceId) => {
      const prev = get();
      const target = prev.devices.find((d) => d.id === deviceId);
      if (!target || target.isCurrentDevice || !prev.session) return;

      const ownerId = prev.session.user.id;
      const isSupabase = prev.session.mode === 'supabase';
      const currentDevice = getCurrentDevice(prev.devices);
      const nowIso = new Date().toISOString();

      const updatedDevice: DeviceRecord = {
        ...target,
        ownerId,
        revoked: true,
        revokedAt: nowIso,
      };
      const activity: ActivityLogEntry = {
        id: `act-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        ownerId,
        type: 'device',
        title: `Revoked device "${target.name}"`,
        detail: isSupabase
          ? 'Device revoked in Supabase PostgreSQL and blocked from future cloud operations.'
          : 'Device marked revoked in local IndexedDB records.',
        deviceName: currentDevice.name,
        timestamp: nowIso,
      };

      const prevDevices = prev.devices;
      const prevActivities = prev.activities;

      set({
        devices: prevDevices.map((d) => (d.id === deviceId ? updatedDevice : d)),
        activities: [activity, ...prevActivities],
      });

      void stateCaptureManager
        .executeImmediateWrite(`${ownerId}::device::${deviceId}`, async () => {
          await stateCaptureManager
            .getRepository()
            .saveDevice(ownerId, updatedDevice, undefined, activity);
        })
        .catch(() => {
          set({ devices: prevDevices, activities: prevActivities });
        });

      if (isSupabase && isValidUuid(deviceId)) {
        mirrorToCloud('Cloud device revocation', async () => {
          await activeCloudRepository.revokeDevice(deviceId);
        });
      }
    },

    updatePreferences: (patch) => {
      const prev = get();
      const nextPrefs = { ...prev.preferences, ...patch };
      const nextSidebar =
        patch.defaultSidebarCollapsed !== undefined
          ? patch.defaultSidebarCollapsed
          : prev.sidebarCollapsed;
      set({ preferences: nextPrefs, sidebarCollapsed: nextSidebar });
      persistMetadata(false);
    },
  };
});

/**
 * Helper for tests to inject an isolated local repository, optional sync transport,
 * and optional Supabase cloud repository, resetting state cleanly.
 */
export function resetContinuumStoreForTest(
  repository: WorkspaceRepository,
  transport: SyncTransport = defaultSyncTransport,
  cloudRepository: SupabaseWorkspaceRepository = defaultCloudWorkspaceRepository
): void {
  bootPromise = null;
  if (scheduledPushTimer) {
    clearTimeout(scheduledPushTimer);
    scheduledPushTimer = null;
  }
  pendingNoteBaseVersionByWorkspace.clear();
  realtimeSyncService.stop();
  activeCloudRepository = cloudRepository;
  connectivityService.setBackendProbe(null);
  stateCaptureManager.setRepository(repository);
  syncPullService.setRepository(repository);
  syncPullService.setPullAdapter(cloudRepository);
  operationQueueProcessor.resetForTest(repository, transport);
  useContinuumStore.setState({
    session: null,
    workspaces: [],
    devices: [],
    snapshots: [],
    conflicts: [],
    syncOperations: [],
    activities: [],
    preferences: { ...DEFAULT_PREFERENCES },
    activeWorkspaceId: null,
    lastVisitedRoute: '/dashboard',
    sidebarCollapsed: DEFAULT_PREFERENCES.defaultSidebarCollapsed,
    nextLocalSequence: 1,
    isBootstrapping: true,
    persistence: { ...INITIAL_PERSISTENCE },
    connectivity: connectivityService.getState(),
    cloudStatus: buildInitialCloudStatus(),
    syncState: buildInitialBidirectionalSyncState(),
    migrationCandidates: [],
    migrationDismissed: false,
    queueSummary: summarizeOperations([], {
      isProcessing: false,
      backendConfigured: transport.isConfigured(),
      lastAttemptAt: null,
      lastMessage: null,
    }),
  });
}

// Granular Zustand selectors to avoid unnecessary component re-renders
export const useSession = () => useContinuumStore((s) => s.session);
export const usePersistence = () => useContinuumStore((s) => s.persistence);
export const useConnectivity = () => useContinuumStore((s) => s.connectivity);
export const useCloudStatus = () => useContinuumStore((s) => s.cloudStatus);
export const useSyncState = () => useContinuumStore((s) => s.syncState);
export const useQueueSummary = () => useContinuumStore((s) => s.queueSummary);
export const useIsBootstrapping = () => useContinuumStore((s) => s.isBootstrapping);
export const useWorkspacesList = () => useContinuumStore((s) => s.workspaces);
export const useWorkspaceById = (workspaceId: string | undefined) =>
  useContinuumStore((s) =>
    workspaceId ? s.workspaces.find((w) => w.id === workspaceId) ?? null : null
  );
