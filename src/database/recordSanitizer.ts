import {
  SCHEMA_VERSION,
  type EditorTab,
  type UserProfile,
  type WorkspaceCategory,
  type WorkspaceRecord,
  type WorkspaceUIState,
} from '../types/continuum';

const SENSITIVE_KEY_PATTERN =
  /^(password|passcode|secret|accessToken|refreshToken|authToken|apiKey|privateKey|credential)$/i;

const VALID_CATEGORIES = new Set<WorkspaceCategory>([
  'Engineering',
  'Product',
  'Research',
  'Operations',
  'Design',
]);

const VALID_TABS = new Set<EditorTab>([
  'overview',
  'notes',
  'tasks',
  'widgets',
  'workflow',
]);

/**
 * Recursively strips any forbidden credential/secret fields before writing to IndexedDB.
 */
export function stripSensitiveFields<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveFields(item)) as unknown as T;
  }

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      continue;
    }
    output[key] = stripSensitiveFields(entry);
  }
  return output as T;
}

export function sanitizeUserProfileForStorage(profile: UserProfile): UserProfile {
  return {
    id: String(profile.id),
    fullName: String(profile.fullName),
    email: String(profile.email),
    role: String(profile.role),
    organization: String(profile.organization),
    avatarUrl: String(profile.avatarUrl),
    createdAt: String(profile.createdAt),
    isDemoAccount: Boolean(profile.isDemoAccount),
  };
}

/**
 * Upgrades and validates a stored workspace record (including outdated v1 records).
 * Returns null if the record is fundamentally corrupt and cannot be safely recovered.
 */
export function sanitizeWorkspaceRecord(
  raw: unknown,
  fallbackOwnerId: string
): WorkspaceRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<WorkspaceRecord>;

  if (typeof candidate.id !== 'string' || !candidate.id.trim()) return null;
  if (typeof candidate.name !== 'string' || !candidate.name.trim()) return null;

  const nowIso = new Date().toISOString();
  const category: WorkspaceCategory = VALID_CATEGORIES.has(
    candidate.category as WorkspaceCategory
  )
    ? (candidate.category as WorkspaceCategory)
    : 'Engineering';

  const rawUi = (candidate.uiState ?? {}) as Partial<WorkspaceUIState>;
  const activeTab: EditorTab = VALID_TABS.has(rawUi.activeTab as EditorTab)
    ? (rawUi.activeTab as EditorTab)
    : 'overview';

  const notes = Array.isArray(candidate.data?.notes) ? candidate.data.notes : [];
  const tasks = Array.isArray(candidate.data?.tasks) ? candidate.data.tasks : [];
  const widgets = Array.isArray(candidate.data?.widgets) ? candidate.data.widgets : [];

  const steps = Array.isArray(candidate.workflowState?.steps)
    ? candidate.workflowState.steps
    : [];
  const clampedStepIndex =
    steps.length > 0
      ? Math.min(
          Math.max(0, Number(candidate.workflowState?.currentStepIndex ?? 0)),
          steps.length - 1
        )
      : 0;

  const cleaned: WorkspaceRecord = {
    id: candidate.id,
    schemaVersion: SCHEMA_VERSION,
    ownerId:
      typeof candidate.ownerId === 'string' && candidate.ownerId.trim()
        ? candidate.ownerId
        : fallbackOwnerId,
    name: candidate.name.trim(),
    description: typeof candidate.description === 'string' ? candidate.description : '',
    category,
    version:
      typeof candidate.version === 'number' && Number.isFinite(candidate.version)
        ? Math.max(1, Math.floor(candidate.version))
        : 1,
    localRevision:
      typeof candidate.localRevision === 'number' &&
      Number.isFinite(candidate.localRevision)
        ? Math.max(1, Math.floor(candidate.localRevision))
        : typeof candidate.version === 'number' && Number.isFinite(candidate.version)
          ? Math.max(1, Math.floor(candidate.version))
          : 1,
    lastLocalSaveAt:
      typeof candidate.lastLocalSaveAt === 'string'
        ? candidate.lastLocalSaveAt
        : typeof candidate.lastModifiedAt === 'string'
          ? candidate.lastModifiedAt
          : nowIso,
    syncStatus:
      candidate.syncStatus === 'synced' ||
      candidate.syncStatus === 'pending' ||
      candidate.syncStatus === 'conflict' ||
      candidate.syncStatus === 'offline-local'
        ? candidate.syncStatus
        : 'offline-local',
    pendingOperationsCount:
      typeof candidate.pendingOperationsCount === 'number' &&
      Number.isFinite(candidate.pendingOperationsCount)
        ? Math.max(0, Math.floor(candidate.pendingOperationsCount))
        : 0,
    lastModifiedAt:
      typeof candidate.lastModifiedAt === 'string' ? candidate.lastModifiedAt : nowIso,
    lastSyncedAt:
      typeof candidate.lastSyncedAt === 'string' ? candidate.lastSyncedAt : null,
    lastActiveDeviceId:
      typeof candidate.lastActiveDeviceId === 'string'
        ? candidate.lastActiveDeviceId
        : 'dev-macbook-pro-16',
    data: {
      notes,
      tasks,
      widgets,
      ...(candidate.data?.form && typeof candidate.data.form === 'object'
        ? {
            form: {
              title: typeof candidate.data.form.title === 'string' ? candidate.data.form.title : '',
              description:
                typeof candidate.data.form.description === 'string'
                  ? candidate.data.form.description
                  : '',
              notes: typeof candidate.data.form.notes === 'string' ? candidate.data.form.notes : '',
              additionalInfo:
                typeof candidate.data.form.additionalInfo === 'string'
                  ? candidate.data.form.additionalInfo
                  : '',
              status:
                candidate.data.form.status === 'not_started' ||
                candidate.data.form.status === 'in_progress' ||
                candidate.data.form.status === 'in_review' ||
                candidate.data.form.status === 'completed' ||
                candidate.data.form.status === 'on_hold'
                  ? candidate.data.form.status
                  : 'in_progress',
              date:
                typeof candidate.data.form.date === 'string' ? candidate.data.form.date : '',
            },
          }
        : {}),
    },
    uiState: {
      activeTab,
      taskStatusFilter: rawUi.taskStatusFilter ?? 'all',
      taskPriorityFilter: rawUi.taskPriorityFilter ?? 'all',
      searchQuery: typeof rawUi.searchQuery === 'string' ? rawUi.searchQuery : '',
      selectedComponentId:
        typeof rawUi.selectedComponentId === 'string' ? rawUi.selectedComponentId : null,
      selectedNoteId:
        typeof rawUi.selectedNoteId === 'string'
          ? rawUi.selectedNoteId
          : notes[0]?.id ?? null,
      sidebarCollapsed: Boolean(rawUi.sidebarCollapsed),
      scrollPosition:
        typeof rawUi.scrollPosition === 'number' && Number.isFinite(rawUi.scrollPosition)
          ? Math.max(0, Math.round(rawUi.scrollPosition))
          : 0,
    },
    navigationState: {
      route:
        typeof candidate.navigationState?.route === 'string'
          ? candidate.navigationState.route
          : `/workspaces/${candidate.id}`,
      activeSection: VALID_TABS.has(candidate.navigationState?.activeSection as EditorTab)
        ? (candidate.navigationState?.activeSection as EditorTab)
        : activeTab,
      lastVisitedAt:
        typeof candidate.navigationState?.lastVisitedAt === 'string'
          ? candidate.navigationState.lastVisitedAt
          : nowIso,
    },
    workflowState: {
      workflowName:
        typeof candidate.workflowState?.workflowName === 'string'
          ? candidate.workflowState.workflowName
          : `${category} Delivery Flow`,
      currentStepIndex: clampedStepIndex,
      steps,
    },
  };

  return stripSensitiveFields(cleaned);
}
