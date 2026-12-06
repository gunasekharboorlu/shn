import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, ChevronDown, Loader2, RefreshCw, WifiOff } from 'lucide-react';
import { SimpleHeader } from '../components/layout/SimpleHeader';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useContinuum } from '../stores/ContinuumContext';
import type { WorkspaceFormData, WorkspaceFormStatus } from '../types/continuum';
import {
  WORKSPACE_FORM_STATUS_OPTIONS,
  areWorkspaceFormsEqual,
  createEmptyWorkspaceForm,
  deriveSimpleSaveIndicator,
  extractFormFromWorkspace,
} from '../utils/workspaceForm';

const AUTOSAVE_DELAY_MS = 650;

function formatSavedTime(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export const WorkspaceFormPage: React.FC = () => {
  const {
    session,
    workspaces,
    activeWorkspaceId,
    conflicts,
    persistence,
    connectivity,
    syncState,
    saveWorkspaceForm,
    chooseConflictFieldResolution,
    finalizeConflict,
    syncNow,
  } = useContinuum();

  useDocumentTitle('Workspace');

  const activeWorkspace = useMemo(
    () =>
      workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0] ?? null,
    [workspaces, activeWorkspaceId]
  );

  const openConflict = useMemo(
    () =>
      activeWorkspace
        ? conflicts.find(
            (c) => c.workspaceId === activeWorkspace.id && c.status === 'open'
          ) ?? null
        : null,
    [conflicts, activeWorkspace]
  );

  const [form, setForm] = useState<WorkspaceFormData>(() =>
    extractFormFromWorkspace(activeWorkspace)
  );
  const [hasUnsavedDraft, setHasUnsavedDraft] = useState(false);
  const [isManualSaving, setIsManualSaving] = useState(false);
  const [manualSaveError, setManualSaveError] = useState<string | null>(null);
  const [justSavedFeedback, setJustSavedFeedback] = useState(false);

  const formRef = useRef<WorkspaceFormData>(form);
  const dirtyRef = useRef<boolean>(false);
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hydratedWorkspaceKeyRef = useRef<string | null>(null);
  const scrollRestoredRef = useRef<boolean>(false);

  formRef.current = form;

  // Hydrate or apply remote synced changes when not actively typing an unsaved local draft
  useEffect(() => {
    if (!persistence.isHydrated) return;

    const remoteForm = extractFormFromWorkspace(activeWorkspace);
    const workspaceSignature = activeWorkspace
      ? `${activeWorkspace.id}::${activeWorkspace.version}::${activeWorkspace.lastModifiedAt}`
      : 'empty';

    if (hydratedWorkspaceKeyRef.current === null) {
      hydratedWorkspaceKeyRef.current = workspaceSignature;
      setForm(activeWorkspace ? remoteForm : createEmptyWorkspaceForm());
      setHasUnsavedDraft(false);
      dirtyRef.current = false;

      // Restore last saved scroll position once on initial load for form-saved workspaces
      if (
        !scrollRestoredRef.current &&
        activeWorkspace?.data?.form &&
        activeWorkspace.uiState?.scrollPosition
      ) {
        scrollRestoredRef.current = true;
        const targetY = activeWorkspace.uiState.scrollPosition;
        requestAnimationFrame(() => {
          window.scrollTo({ top: targetY, behavior: 'auto' });
        });
      }
      return;
    }

    if (workspaceSignature !== hydratedWorkspaceKeyRef.current && !dirtyRef.current) {
      hydratedWorkspaceKeyRef.current = workspaceSignature;
      if (!areWorkspaceFormsEqual(formRef.current, remoteForm)) {
        setForm(remoteForm);
      }
    }
  }, [persistence.isHydrated, activeWorkspace]);

  const clearAutosaveTimer = useCallback(() => {
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
  }, []);

  const persistCurrentForm = useCallback(
    async (immediate: boolean): Promise<boolean> => {
      clearAutosaveTimer();
      const snapshot = formRef.current;
      const scrollY = typeof window !== 'undefined' ? window.scrollY : 0;

      if (immediate) {
        setIsManualSaving(true);
      }
      setManualSaveError(null);

      try {
        const ok = await saveWorkspaceForm(snapshot, {
          immediate,
          scrollPosition: scrollY,
        });
        dirtyRef.current = false;
        setHasUnsavedDraft(false);

        if (!ok) {
          setManualSaveError(
            'Could not finish saving changes. Please click Save Changes to try again.'
          );
          return false;
        }

        if (immediate) {
          setJustSavedFeedback(true);
          setTimeout(() => setJustSavedFeedback(false), 2000);
        }
        return true;
      } catch {
        setManualSaveError('Unable to save right now. Please try again.');
        return false;
      } finally {
        if (immediate) {
          setIsManualSaving(false);
        }
      }
    },
    [clearAutosaveTimer, saveWorkspaceForm]
  );

  // Schedule debounced autosave whenever any field changes
  const updateField = useCallback(
    <K extends keyof WorkspaceFormData>(field: K, value: WorkspaceFormData[K]) => {
      setManualSaveError(null);
      setJustSavedFeedback(false);
      setForm((prev) => {
        const next = { ...prev, [field]: value };
        formRef.current = next;
        return next;
      });
      dirtyRef.current = true;
      setHasUnsavedDraft(true);

      clearAutosaveTimer();
      autosaveTimerRef.current = setTimeout(() => {
        autosaveTimerRef.current = null;
        void persistCurrentForm(false);
      }, AUTOSAVE_DELAY_MS);
    },
    [clearAutosaveTimer, persistCurrentForm]
  );

  // Flush any unsaved draft immediately on tab hide, pagehide, or unmount so refresh/close never loses typing
  useEffect(() => {
    const flushIfDirty = () => {
      if (dirtyRef.current) {
        void persistCurrentForm(false);
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flushIfDirty();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void persistCurrentForm(true);
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', flushIfDirty);
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', flushIfDirty);
      window.removeEventListener('keydown', handleKeyDown);
      clearAutosaveTimer();
    };
  }, [clearAutosaveTimer, persistCurrentForm]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    await persistCurrentForm(true);
  };

  const handleResolveConflict = (choice: 'keep_local' | 'keep_remote') => {
    if (!openConflict) return;
    for (const field of openConflict.fields) {
      chooseConflictFieldResolution(openConflict.id, field.fieldPath, choice);
    }
    const resolved = finalizeConflict(openConflict.id);
    if (resolved) {
      dirtyRef.current = false;
      setHasUnsavedDraft(false);
      if (choice === 'keep_remote' && openConflict.remoteWorkspaceSnapshot) {
        setForm(extractFormFromWorkspace(openConflict.remoteWorkspaceSnapshot));
      }
      if (session?.mode === 'supabase' && connectivity.browserOnline) {
        void syncNow({ ignoreBackoff: true });
      }
    }
  };

  const baseIndicator = deriveSimpleSaveIndicator({
    persistence,
    syncState,
    browserOnline: connectivity.browserOnline,
    isSupabaseSession: session?.mode === 'supabase',
    hasUnsavedDraft: hasUnsavedDraft || isManualSaving,
  });

  const saveIndicator = manualSaveError
    ? { status: 'failed' as const, label: 'Save Failed', detail: manualSaveError }
    : baseIndicator;

  const lastSavedTime = formatSavedTime(
    activeWorkspace?.lastLocalSaveAt ?? persistence.lastSavedAt
  );

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <SimpleHeader saveIndicator={saveIndicator} />

      <main className="mx-auto max-w-3xl px-4 py-8 sm:px-6 sm:py-10">
        {/* Clean page heading */}
        <div className="mb-6">
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Workspace
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Edit your details below. Changes save automatically and stay ready whenever you return.
          </p>
        </div>

        {/* Offline notice — shown only when offline */}
        {!connectivity.browserOnline && (
          <div
            role="status"
            className="mb-5 flex items-center gap-2.5 rounded-xl border border-amber-200 bg-amber-50/90 px-4 py-3 text-sm text-amber-900"
          >
            <WifiOff className="h-4 w-4 shrink-0 text-amber-600" aria-hidden />
            <span>
              You are currently offline. Your changes are saved on this device and will sync automatically when you reconnect.
            </span>
          </div>
        )}

        {/* Save failed alert — shown only if a real save error occurs */}
        {saveIndicator.status === 'failed' && (
          <div
            role="alert"
            className="mb-5 flex flex-col gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3.5 text-sm text-red-800 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" aria-hidden />
              <span>
                {saveIndicator.detail ?? 'Save failed. Please try saving your changes again.'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void persistCurrentForm(true)}
              className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-red-300 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden />
              <span>Try again</span>
            </button>
          </div>
        )}

        {/* Simple cross-device conflict banner — shown only if two devices edited simultaneously */}
        {openConflict && (
          <div
            role="alert"
            className="mb-5 flex flex-col gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3.5 text-sm text-amber-950 sm:flex-row sm:items-center sm:justify-between"
          >
            <span>
              This workspace was also updated on another device. Choose which version to keep.
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => handleResolveConflict('keep_local')}
                className="rounded-lg bg-navy-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-navy-800"
              >
                Keep mine
              </button>
              <button
                type="button"
                onClick={() => handleResolveConflict('keep_remote')}
                className="rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100"
              >
                Use synced version
              </button>
            </div>
          </div>
        )}

        {/* Main scrollable form */}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="rounded-2xl border border-slate-200/90 bg-white p-6 shadow-xs sm:p-8"
        >
          <div className="space-y-6">
            {/* 1. Title */}
            <div>
              <label
                htmlFor="ws-title"
                className="block text-sm font-medium text-slate-800"
              >
                Title
              </label>
              <input
                id="ws-title"
                name="title"
                type="text"
                value={form.title}
                onChange={(e) => updateField('title', e.target.value)}
                placeholder="Enter a title"
                className="mt-2 h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
            </div>

            {/* 2. Description */}
            <div>
              <label
                htmlFor="ws-description"
                className="block text-sm font-medium text-slate-800"
              >
                Description
              </label>
              <textarea
                id="ws-description"
                name="description"
                rows={3}
                value={form.description}
                onChange={(e) => updateField('description', e.target.value)}
                placeholder="Write a brief description"
                className="mt-2 w-full resize-y rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
            </div>

            {/* 3. Notes */}
            <div>
              <label
                htmlFor="ws-notes"
                className="block text-sm font-medium text-slate-800"
              >
                Notes
              </label>
              <textarea
                id="ws-notes"
                name="notes"
                rows={6}
                value={form.notes}
                onChange={(e) => updateField('notes', e.target.value)}
                placeholder="Capture your notes, ideas, or draft content..."
                className="mt-2 w-full resize-y rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
            </div>

            {/* 4. Additional information */}
            <div>
              <label
                htmlFor="ws-additional-info"
                className="block text-sm font-medium text-slate-800"
              >
                Additional information
              </label>
              <textarea
                id="ws-additional-info"
                name="additionalInfo"
                rows={4}
                value={form.additionalInfo}
                onChange={(e) => updateField('additionalInfo', e.target.value)}
                placeholder="Add references, links, or any extra details"
                className="mt-2 w-full resize-y rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
            </div>

            {/* 5. Status & 6. Date */}
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="ws-status"
                  className="block text-sm font-medium text-slate-800"
                >
                  Status
                </label>
                <div className="relative mt-2">
                  <select
                    id="ws-status"
                    name="status"
                    value={form.status}
                    onChange={(e) =>
                      updateField('status', e.target.value as WorkspaceFormStatus)
                    }
                    className="h-11 w-full appearance-none rounded-lg border border-slate-300 bg-white pl-3.5 pr-10 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                  >
                    {WORKSPACE_FORM_STATUS_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <ChevronDown
                    className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                    aria-hidden
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="ws-date"
                  className="block text-sm font-medium text-slate-800"
                >
                  Date
                </label>
                <input
                  id="ws-date"
                  name="date"
                  type="date"
                  value={form.date}
                  onChange={(e) => updateField('date', e.target.value)}
                  className="mt-2 h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>
            </div>
          </div>

          {/* Save bar */}
          <div className="mt-8 flex flex-col gap-3 border-t border-slate-100 pt-6 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-xs text-slate-500">
              {saveIndicator.status === 'saving'
                ? 'Saving your changes...'
                : lastSavedTime
                  ? `Last saved at ${lastSavedTime}`
                  : 'Changes are saved automatically as you type.'}
            </p>

            <button
              type="submit"
              disabled={isManualSaving}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-blue-600 px-6 text-sm font-semibold text-white shadow-xs hover:bg-blue-700 disabled:opacity-60"
            >
              {isManualSaving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                  <span>Saving...</span>
                </>
              ) : justSavedFeedback ? (
                <>
                  <Check className="h-4 w-4" aria-hidden />
                  <span>Saved</span>
                </>
              ) : (
                <span>Save Changes</span>
              )}
            </button>
          </div>
        </form>
      </main>
    </div>
  );
};
