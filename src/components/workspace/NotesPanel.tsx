import React, { useState } from 'react';
import { FileText, Plus, Trash2 } from 'lucide-react';
import type { WorkspaceRecord } from '../../types/continuum';
import { validateNoteInput } from '../../utils/validation';
import { formatRelativeTimestamp } from '../../utils/workspaceLogic';
import { EmptyState } from '../common/EmptyState';

interface NotesPanelProps {
  workspace: WorkspaceRecord;
  onSelectNote: (noteId: string) => void;
  onAddNote: (title: string, content: string) => void;
  onUpdateNote: (noteId: string, patch: { title?: string; content?: string }) => void;
  onDeleteNote: (noteId: string) => void;
}

export const NotesPanel: React.FC<NotesPanelProps> = ({
  workspace,
  onSelectNote,
  onAddNote,
  onUpdateNote,
  onDeleteNote,
}) => {
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newContent, setNewContent] = useState('');
  const [titleError, setTitleError] = useState('');

  const selectedNote =
    workspace.data.notes.find((n) => n.id === workspace.uiState.selectedNoteId) ??
    workspace.data.notes[0] ??
    null;

  const handleCreateNote = (event: React.FormEvent) => {
    event.preventDefault();
    const check = validateNoteInput(newTitle);
    if (!check.valid) {
      setTitleError(check.errors.title ?? 'Enter a note title.');
      return;
    }
    onAddNote(newTitle, newContent);
    setNewTitle('');
    setNewContent('');
    setTitleError('');
    setCreating(false);
  };

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Note index */}
      <div className="lg:col-span-4 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-900">
            Notes ({workspace.data.notes.length})
          </h2>
          <button
            type="button"
            onClick={() => setCreating((prev) => !prev)}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden />
            <span>{creating ? 'Close form' : 'New note'}</span>
          </button>
        </div>

        {creating && (
          <form
            onSubmit={handleCreateNote}
            className="space-y-3 rounded-xl border border-slate-200 bg-white p-4"
          >
            <div>
              <label htmlFor="new-note-title" className="block text-xs font-medium text-slate-700">
                Note title
              </label>
              <input
                id="new-note-title"
                type="text"
                value={newTitle}
                onChange={(e) => {
                  setNewTitle(e.target.value);
                  if (titleError) setTitleError('');
                }}
                placeholder="e.g., Cutover Verification Notes"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              />
              {titleError && (
                <p className="mt-1 text-xs font-medium text-red-600" role="alert">
                  {titleError}
                </p>
              )}
            </div>
            <div>
              <label htmlFor="new-note-body" className="block text-xs font-medium text-slate-700">
                Initial content
              </label>
              <textarea
                id="new-note-body"
                rows={3}
                value={newContent}
                onChange={(e) => setNewContent(e.target.value)}
                placeholder="Capture decisions, commands, or technical context..."
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCreating(false)}
                className="h-9 rounded-lg border border-slate-300 px-3 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="h-9 rounded-lg bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700"
              >
                Add note
              </button>
            </div>
          </form>
        )}

        {workspace.data.notes.length === 0 ? (
          <EmptyState
            icon={<FileText className="h-5 w-5" aria-hidden />}
            title="No notes in this workspace"
            description="Create a structured note to preserve architectural decisions and context."
            actionLabel="Create first note"
            onAction={() => setCreating(true)}
          />
        ) : (
          <ul className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white">
            {workspace.data.notes.map((note) => {
              const isSelected = selectedNote?.id === note.id;
              return (
                <li key={note.id}>
                  <button
                    type="button"
                    onClick={() => onSelectNote(note.id)}
                    className={`w-full px-4 py-3.5 text-left transition-colors ${
                      isSelected ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                    }`}
                  >
                    <p
                      className={`truncate text-sm font-semibold ${
                        isSelected ? 'text-blue-900' : 'text-slate-900'
                      }`}
                    >
                      {note.title}
                    </p>
                    <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-600">
                      {note.content || 'Empty note'}
                    </p>
                    <p className="mt-2 font-mono text-[11px] text-slate-500 tabular-nums">
                      Updated {formatRelativeTimestamp(note.updatedAt)}
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Active Note Editor */}
      <div className="lg:col-span-8">
        {selectedNote ? (
          <div className="rounded-xl border border-slate-200 bg-white p-6">
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-200 pb-4">
              <div className="min-w-0 flex-1">
                <label htmlFor="active-note-title" className="sr-only">
                  Selected note title
                </label>
                <input
                  id="active-note-title"
                  type="text"
                  value={selectedNote.title}
                  onChange={(e) => onUpdateNote(selectedNote.id, { title: e.target.value })}
                  className="w-full bg-transparent font-display text-lg font-bold text-slate-900 focus:outline-none"
                />
                <p className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
                  Last edited {formatRelativeTimestamp(selectedNote.updatedAt)} · Device{' '}
                  {selectedNote.updatedByDeviceId}
                </p>
              </div>
              <button
                type="button"
                onClick={() => onDeleteNote(selectedNote.id)}
                aria-label={`Delete note ${selectedNote.title}`}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 px-3 text-xs font-medium text-slate-600 hover:border-red-200 hover:bg-red-50 hover:text-red-700 whitespace-nowrap"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden />
                <span>Delete</span>
              </button>
            </div>

            <div className="mt-4">
              <label htmlFor="active-note-content" className="sr-only">
                Selected note body
              </label>
              <textarea
                id="active-note-content"
                rows={12}
                value={selectedNote.content}
                onChange={(e) => onUpdateNote(selectedNote.id, { content: e.target.value })}
                placeholder="Write notes, runbook commands, or handoff context..."
                className="w-full resize-y rounded-lg border border-slate-200 bg-slate-50/50 p-4 text-sm leading-relaxed text-slate-800 focus:border-blue-600 focus:bg-white focus:outline-none"
              />
            </div>
            <p className="mt-3 text-xs text-slate-500">
              Changes are debounced and saved automatically to local IndexedDB via Dexie.js.
            </p>
          </div>
        ) : (
          <EmptyState
            icon={<FileText className="h-5 w-5" aria-hidden />}
            title="Select a note to edit"
            description="Choose a note from the left column or create a new one."
          />
        )}
      </div>
    </div>
  );
};
