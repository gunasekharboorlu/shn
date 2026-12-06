import type {
  BidirectionalSyncState,
  PersistenceState,
  WorkspaceFormData,
  WorkspaceFormStatus,
  WorkspaceRecord,
} from '../types/continuum';

export const WORKSPACE_FORM_STATUS_OPTIONS: ReadonlyArray<{
  value: WorkspaceFormStatus;
  label: string;
}> = [
  { value: 'not_started', label: 'Not Started' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'in_review', label: 'In Review' },
  { value: 'completed', label: 'Completed' },
  { value: 'on_hold', label: 'On Hold' },
];

const VALID_STATUS_SET = new Set<string>(
  WORKSPACE_FORM_STATUS_OPTIONS.map((option) => option.value)
);

export function getTodayIsoDate(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function createEmptyWorkspaceForm(defaultDate: string = getTodayIsoDate()): WorkspaceFormData {
  return {
    title: '',
    description: '',
    notes: '',
    additionalInfo: '',
    status: 'in_progress',
    date: defaultDate,
  };
}

export function sanitizeWorkspaceFormData(
  raw: unknown,
  fallbackDate: string = getTodayIsoDate()
): WorkspaceFormData {
  if (!raw || typeof raw !== 'object') {
    return createEmptyWorkspaceForm(fallbackDate);
  }
  const candidate = raw as Partial<WorkspaceFormData>;
  const rawStatus = typeof candidate.status === 'string' ? candidate.status : '';
  const status: WorkspaceFormStatus = VALID_STATUS_SET.has(rawStatus)
    ? (rawStatus as WorkspaceFormStatus)
    : 'in_progress';

  const rawDate = typeof candidate.date === 'string' ? candidate.date.trim() : '';
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : fallbackDate;

  return {
    title: typeof candidate.title === 'string' ? candidate.title : '',
    description: typeof candidate.description === 'string' ? candidate.description : '',
    notes: typeof candidate.notes === 'string' ? candidate.notes : '',
    additionalInfo: typeof candidate.additionalInfo === 'string' ? candidate.additionalInfo : '',
    status,
    date: safeDate,
  };
}

/**
 * Extracts editable form values from a WorkspaceRecord.
 * Supports both native `data.form` records and legacy Milestone 1-5 workspaces seamlessly.
 */
export function extractFormFromWorkspace(
  workspace: WorkspaceRecord | null | undefined,
  fallbackDate: string = getTodayIsoDate()
): WorkspaceFormData {
  if (!workspace) {
    return createEmptyWorkspaceForm(fallbackDate);
  }

  if (workspace.data?.form) {
    return sanitizeWorkspaceFormData(workspace.data.form, fallbackDate);
  }

  const primaryNote = workspace.data?.notes?.[0];
  const secondaryNotes = (workspace.data?.notes ?? [])
    .slice(1)
    .map((n) => (n.title ? `${n.title}: ${n.content}` : n.content))
    .filter(Boolean)
    .join('\n\n');

  const isoDateFromModified =
    typeof workspace.lastModifiedAt === 'string' && workspace.lastModifiedAt.length >= 10
      ? workspace.lastModifiedAt.slice(0, 10)
      : fallbackDate;

  return sanitizeWorkspaceFormData(
    {
      title: workspace.name === 'Untitled Workspace' ? '' : workspace.name ?? '',
      description: workspace.description ?? '',
      notes: primaryNote?.content ?? '',
      additionalInfo: secondaryNotes,
      status: 'in_progress',
      date: isoDateFromModified,
    },
    fallbackDate
  );
}

/**
 * Derives a PostgreSQL-safe workspace title (always >= 2 trimmed chars per DB CHECK constraint)
 * while preserving the user's exact typed title inside `data.form.title`.
 */
export function deriveDatabaseSafeTitle(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  if (trimmed.length >= 2) {
    return trimmed.slice(0, 120);
  }
  if (trimmed.length === 1) {
    return `${trimmed} — Workspace`;
  }
  return 'Untitled Workspace';
}

/**
 * Produces an updated WorkspaceRecord carrying the user's form state while keeping
 * existing notes/tasks/widgets and PostgreSQL CHECK constraints completely valid.
 */
export function applyFormToWorkspace(
  workspace: WorkspaceRecord,
  form: WorkspaceFormData,
  deviceId: string,
  nowIso: string,
  options?: { incrementVersion?: boolean; scrollPosition?: number }
): WorkspaceRecord {
  const cleanForm = sanitizeWorkspaceFormData(form, form.date || getTodayIsoDate());
  const dbTitle = deriveDatabaseSafeTitle(cleanForm.title);
  const existingNotes = Array.isArray(workspace.data?.notes) ? workspace.data.notes : [];
  const primaryNoteId = existingNotes[0]?.id ?? `note-${workspace.id}-1`;

  const updatedPrimaryNote = {
    id: primaryNoteId,
    title: cleanForm.title.trim() || 'Workspace Notes',
    content: cleanForm.notes,
    updatedAt: nowIso,
    updatedByDeviceId: deviceId,
  };

  const nextNotes =
    existingNotes.length > 0
      ? [updatedPrimaryNote, ...existingNotes.slice(1)]
      : [updatedPrimaryNote];

  const shouldBump = options?.incrementVersion !== false;

  return {
    ...workspace,
    name: dbTitle,
    description: cleanForm.description,
    version: shouldBump ? workspace.version + 1 : workspace.version,
    localRevision: (workspace.localRevision ?? workspace.version) + 1,
    lastLocalSaveAt: nowIso,
    lastModifiedAt: nowIso,
    lastActiveDeviceId: deviceId,
    syncStatus: workspace.syncStatus === 'conflict' ? 'conflict' : 'pending',
    pendingOperationsCount: shouldBump
      ? workspace.pendingOperationsCount + 1
      : workspace.pendingOperationsCount,
    data: {
      ...workspace.data,
      notes: nextNotes,
      form: cleanForm,
    },
    uiState: {
      ...workspace.uiState,
      scrollPosition:
        typeof options?.scrollPosition === 'number' && Number.isFinite(options.scrollPosition)
          ? Math.max(0, Math.round(options.scrollPosition))
          : workspace.uiState.scrollPosition,
    },
  };
}

export function areWorkspaceFormsEqual(a: WorkspaceFormData, b: WorkspaceFormData): boolean {
  return (
    a.title === b.title &&
    a.description === b.description &&
    a.notes === b.notes &&
    a.additionalInfo === b.additionalInfo &&
    a.status === b.status &&
    a.date === b.date
  );
}

export type SimpleSaveStatus = 'idle' | 'saving' | 'saved' | 'failed';

export interface SimpleSaveIndicatorState {
  status: SimpleSaveStatus;
  label: string;
  detail: string | null;
}

/**
 * Maps internal local IndexedDB persistence + cloud bidirectional sync state
 * into clear, human-friendly Saving / Saved / Save Failed indicators.
 */
export function deriveSimpleSaveIndicator(input: {
  persistence: Pick<PersistenceState, 'status' | 'lastSavedAt' | 'errorMessage'>;
  syncState: Pick<BidirectionalSyncState, 'status' | 'isPushing' | 'isPulling' | 'lastSyncedAt' | 'lastError'>;
  browserOnline: boolean;
  isSupabaseSession: boolean;
  hasUnsavedDraft: boolean;
}): SimpleSaveIndicatorState {
  // 1. Local persistence failure is always Save Failed
  if (input.persistence.status === 'error') {
    return {
      status: 'failed',
      label: 'Save Failed',
      detail: input.persistence.errorMessage || 'Could not save changes locally. Please try again.',
    };
  }

  // 2. Actively typing/debouncing, writing to IndexedDB, or pushing to cloud
  if (
    input.hasUnsavedDraft ||
    input.persistence.status === 'pending' ||
    input.persistence.status === 'saving' ||
    input.persistence.status === 'hydrating' ||
    (input.isSupabaseSession && input.browserOnline && input.syncState.isPushing)
  ) {
    return {
      status: 'saving',
      label: 'Saving...',
      detail: null,
    };
  }

  // 3. Cloud sync failure when online (local save succeeded, cloud push failed)
  if (
    input.isSupabaseSession &&
    input.browserOnline &&
    input.syncState.status === 'sync_failed'
  ) {
    return {
      status: 'failed',
      label: 'Save Failed',
      detail: 'Saved on this device, but cloud sync could not complete. Click Save Changes to retry.',
    };
  }

  // 4. Offline with local save succeeded
  if (!input.browserOnline && input.persistence.status === 'saved') {
    return {
      status: 'saved',
      label: 'Saved',
      detail: input.isSupabaseSession
        ? 'Saved offline — will sync automatically when you reconnect.'
        : 'Saved on this device.',
    };
  }

  // 5. Normal saved state
  if (
    input.persistence.status === 'saved' ||
    input.syncState.status === 'synced' ||
    Boolean(input.persistence.lastSavedAt)
  ) {
    return {
      status: 'saved',
      label: 'Saved',
      detail: null,
    };
  }

  return {
    status: 'idle',
    label: 'Ready',
    detail: null,
  };
}
