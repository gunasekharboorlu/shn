import React, { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, FolderKanban, Pencil, Plus, Search, Trash2 } from 'lucide-react';
import { DemoNotice } from '../components/common/DemoNotice';
import { EmptyState } from '../components/common/EmptyState';
import { PageHeader } from '../components/common/PageHeader';
import { StatusIndicator } from '../components/common/StatusIndicator';
import { DeleteConfirmModal } from '../components/workspace/DeleteConfirmModal';
import { WorkspaceFormModal } from '../components/workspace/WorkspaceFormModal';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useContinuum } from '../stores/ContinuumContext';
import type { SyncStatus, WorkspaceCategory, WorkspaceRecord } from '../types/continuum';
import {
  calculateTaskCompletionPercent,
  filterWorkspaces,
  formatRelativeTimestamp,
} from '../utils/workspaceLogic';

const CATEGORIES: Array<'All' | WorkspaceCategory> = [
  'All',
  'Engineering',
  'Product',
  'Research',
  'Operations',
  'Design',
];

export const WorkspacesPage: React.FC = () => {
  const { workspaces, createWorkspace, editWorkspace, deleteWorkspace } = useContinuum();
  const navigate = useNavigate();
  useDocumentTitle('Workspaces');

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<'All' | WorkspaceCategory>('All');
  const [syncStatus, setSyncStatus] = useState<'all' | SyncStatus>('all');

  const [createOpen, setCreateOpen] = useState(false);
  const [editingWorkspace, setEditingWorkspace] = useState<WorkspaceRecord | null>(null);
  const [deletingWorkspace, setDeletingWorkspace] = useState<WorkspaceRecord | null>(null);

  const filtered = useMemo(
    () => filterWorkspaces(workspaces, { query, category, syncStatus }),
    [workspaces, query, category, syncStatus]
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Workspaces"
        subtitle="Create, filter, edit, and resume CONTINUUM workspaces with full UI and workflow context."
        actions={
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex h-10 items-center gap-2 rounded-lg bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 whitespace-nowrap"
          >
            <Plus className="h-4 w-4" aria-hidden />
            <span>Create workspace</span>
          </button>
        }
      />

      <DemoNotice
        title="Local IndexedDB Persistence"
        message="Workspace creation, editing, and deletion are saved immediately to this browser's IndexedDB database and survive refreshes. Cross-device cloud sync is scheduled for Milestones 4–5."
        milestoneHint="Dexie.js v4"
      />

      {/* Search & Category / Status Filters */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div
          role="group"
          aria-label="Filter workspaces by category"
          className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1"
        >
          {CATEGORIES.map((cat) => {
            const active = category === cat;
            return (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`h-8 rounded-md px-3 text-xs font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {cat}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 sm:flex-initial">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
              aria-hidden
            />
            <label htmlFor="workspace-search-input" className="sr-only">
              Search workspaces
            </label>
            <input
              id="workspace-search-input"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search workspaces..."
              className="h-10 w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none sm:w-64"
            />
          </div>

          <label htmlFor="workspace-sync-filter" className="sr-only">
            Filter by synchronization status
          </label>
          <select
            id="workspace-sync-filter"
            value={syncStatus}
            onChange={(e) => setSyncStatus(e.target.value as 'all' | SyncStatus)}
            className="h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-700 focus:border-blue-600 focus:outline-none"
          >
            <option value="all">All sync states</option>
            <option value="synced">Synced</option>
            <option value="pending">Pending sync</option>
            <option value="conflict">Conflict</option>
          </select>
        </div>
      </div>

      {/* Results Count */}
      <p className="text-xs font-medium text-slate-500 tabular-nums">
        Showing {filtered.length} of {workspaces.length} workspaces
      </p>

      {/* Workspace Directory Grid */}
      {filtered.length === 0 ? (
        <EmptyState
          icon={<FolderKanban className="h-5 w-5" aria-hidden />}
          title="No workspaces match your filters"
          description="Clear your search query or create a new workspace to capture notes, tasks, widgets, and workflow context."
          actionLabel={workspaces.length === 0 ? 'Create workspace' : 'Reset filters'}
          onAction={() => {
            if (workspaces.length === 0) {
              setCreateOpen(true);
            } else {
              setQuery('');
              setCategory('All');
              setSyncStatus('all');
            }
          }}
        />
      ) : (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          {filtered.map((ws) => {
            const completion = calculateTaskCompletionPercent(ws.data.tasks);
            return (
              <article
                key={ws.id}
                className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6"
              >
                <div>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-slate-500">
                        {ws.category} · <span className="font-mono tabular-nums">v{ws.version}</span>
                      </p>
                      <h2 className="mt-1 truncate text-lg font-bold text-slate-900">
                        <Link to={`/workspaces/${ws.id}`} className="hover:text-blue-600">
                          {ws.name}
                        </Link>
                      </h2>
                    </div>
                    <StatusIndicator
                      status={ws.syncStatus}
                      pendingCount={ws.pendingOperationsCount}
                      compact
                    />
                  </div>

                  <p className="mt-2.5 line-clamp-2 text-sm leading-relaxed text-slate-600">
                    {ws.description}
                  </p>

                  <dl className="mt-5 grid grid-cols-3 gap-4 border-t border-slate-100 pt-4 text-xs">
                    <div>
                      <dt className="text-slate-500">Notes</dt>
                      <dd className="mt-0.5 font-mono font-semibold text-slate-900 tabular-nums">
                        {ws.data.notes.length}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">Tasks Done</dt>
                      <dd className="mt-0.5 font-mono font-semibold text-slate-900 tabular-nums">
                        {completion}%
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">Saved Tab</dt>
                      <dd className="mt-0.5 font-medium capitalize text-slate-900">
                        {ws.uiState.activeTab}
                      </dd>
                    </div>
                  </dl>
                </div>

                <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4">
                  <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                    Modified {formatRelativeTimestamp(ws.lastModifiedAt)}
                  </span>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingWorkspace(ws)}
                      aria-label={`Edit workspace ${ws.name}`}
                      className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden />
                      <span>Edit</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeletingWorkspace(ws)}
                      aria-label={`Delete workspace ${ws.name}`}
                      className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:border-red-200 hover:bg-red-50 hover:text-red-700 whitespace-nowrap"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden />
                      <span>Delete</span>
                    </button>
                    <Link
                      to={`/workspaces/${ws.id}`}
                      className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 text-xs font-medium text-white hover:bg-blue-700 whitespace-nowrap"
                    >
                      <span>Open</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden />
                    </Link>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <WorkspaceFormModal
        open={createOpen}
        mode="create"
        onClose={() => setCreateOpen(false)}
        onSubmit={(values) => {
          const created = createWorkspace(values);
          setCreateOpen(false);
          navigate(`/workspaces/${created.id}`);
        }}
      />

      <WorkspaceFormModal
        open={Boolean(editingWorkspace)}
        mode="edit"
        initialValues={
          editingWorkspace
            ? {
                name: editingWorkspace.name,
                description: editingWorkspace.description,
                category: editingWorkspace.category,
              }
            : undefined
        }
        onClose={() => setEditingWorkspace(null)}
        onSubmit={(values) => {
          if (editingWorkspace) {
            editWorkspace(editingWorkspace.id, values);
          }
          setEditingWorkspace(null);
        }}
      />

      <DeleteConfirmModal
        open={Boolean(deletingWorkspace)}
        title={`Delete "${deletingWorkspace?.name ?? ''}"?`}
        message="This removes the workspace, its demo snapshots, and any open demo conflicts from your current Milestone 1 session."
        onCancel={() => setDeletingWorkspace(null)}
        onConfirm={() => {
          if (deletingWorkspace) {
            deleteWorkspace(deletingWorkspace.id);
          }
          setDeletingWorkspace(null);
        }}
      />
    </div>
  );
};
