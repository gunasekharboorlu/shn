import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  CheckSquare,
  FileText,
  FolderKanban,
  GitBranch,
  LayoutDashboard,
  LayoutGrid,
  Pencil,
} from 'lucide-react';
import { AutosaveIndicator } from '../components/common/AutosaveIndicator';
import { EmptyState } from '../components/common/EmptyState';
import { StatusIndicator } from '../components/common/StatusIndicator';
import { ContextInspectorPanel } from '../components/workspace/ContextInspectorPanel';
import { NotesPanel } from '../components/workspace/NotesPanel';
import { TasksPanel } from '../components/workspace/TasksPanel';
import { WidgetsPanel } from '../components/workspace/WidgetsPanel';
import { WorkflowPanel } from '../components/workspace/WorkflowPanel';
import { WorkspaceFormModal } from '../components/workspace/WorkspaceFormModal';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useContinuum } from '../stores/ContinuumContext';
import type { EditorTab } from '../types/continuum';
import {
  calculateTaskCompletionPercent,
  formatRelativeTimestamp,
} from '../utils/workspaceLogic';

const EDITOR_TABS: Array<{
  id: EditorTab;
  label: string;
  icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
}> = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'notes', label: 'Notes', icon: FileText },
  { id: 'tasks', label: 'Tasks', icon: CheckSquare },
  { id: 'widgets', label: 'Widgets', icon: LayoutGrid },
  { id: 'workflow', label: 'Workflow', icon: GitBranch },
];

export const WorkspaceEditorPage: React.FC = () => {
  const { workspaceId } = useParams<{ workspaceId: string }>();
  const navigate = useNavigate();
  const {
    workspaces,
    devices,
    setActiveWorkspaceId,
    editWorkspace,
    updateWorkspaceUIState,
    addNote,
    updateNote,
    deleteNote,
    addTask,
    updateTaskStatus,
    deleteTask,
    toggleWidgetVisibility,
    updateWorkflowStepStatus,
    createManualSnapshot,
    handoffWorkspaceToDevice,
    flushPendingWrites,
  } = useContinuum();

  const workspace = workspaces.find((w) => w.id === workspaceId) ?? null;
  const [editModalOpen, setEditModalOpen] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const restoredForIdRef = useRef<string | null>(null);

  useDocumentTitle(workspace ? workspace.name : 'Workspace Not Found');

  useEffect(() => {
    if (workspace) {
      setActiveWorkspaceId(workspace.id);
    }
    return () => {
      void flushPendingWrites();
    };
  }, [workspace?.id, setActiveWorkspaceId, flushPendingWrites]);

  // Restore saved scroll position when opening a workspace
  useEffect(() => {
    if (!workspace || !scrollContainerRef.current) return;
    if (restoredForIdRef.current !== workspace.id) {
      scrollContainerRef.current.scrollTop = workspace.uiState.scrollPosition;
      restoredForIdRef.current = workspace.id;
    }
  }, [workspace]);

  if (!workspace) {
    return (
      <div className="space-y-6">
        <Link
          to="/workspaces"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden />
          <span>Back to workspaces</span>
        </Link>
        <EmptyState
          icon={<FolderKanban className="h-5 w-5" aria-hidden />}
          title="Workspace not found"
          description="This workspace may have been deleted or does not exist in the current Milestone 1 demo session."
          actionLabel="View all workspaces"
          onAction={() => navigate('/workspaces')}
        />
      </div>
    );
  }

  const activeTab = workspace.uiState.activeTab;
  const completionPct = calculateTaskCompletionPercent(workspace.data.tasks);
  const activeStep =
    workspace.workflowState.steps[workspace.workflowState.currentStepIndex];

  return (
    <div className="space-y-6">
      {/* Workspace Header */}
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 lg:flex-row lg:items-end lg:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
            <Link to="/workspaces" className="font-medium text-blue-600 hover:underline">
              Workspaces
            </Link>
            <span aria-hidden>/</span>
            <span>{workspace.category}</span>
            <span aria-hidden>·</span>
            <span className="font-mono tabular-nums">v{workspace.version}</span>
            <span aria-hidden>·</span>
            <StatusIndicator
              status={workspace.syncStatus}
              pendingCount={workspace.pendingOperationsCount}
            />
            <span aria-hidden>·</span>
            <AutosaveIndicator />
          </div>
          <h1 className="mt-1.5 text-2xl font-bold tracking-tight text-slate-900">
            {workspace.name}
          </h1>
          <p className="mt-1 max-w-3xl text-sm text-slate-600">{workspace.description}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => setEditModalOpen(true)}
            className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 text-sm font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
          >
            <Pencil className="h-4 w-4" aria-hidden />
            <span>Edit details</span>
          </button>
          <Link
            to="/recovery"
            className="inline-flex h-10 items-center rounded-lg border border-slate-300 bg-white px-3.5 text-sm font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
          >
            Version history
          </Link>
        </div>
      </div>

      {/* Editor Tabs Bar */}
      <div
        role="tablist"
        aria-label="Workspace editor sections"
        className="flex items-center gap-1 overflow-x-auto border-b border-slate-200 pb-px"
      >
        {EDITOR_TABS.map((tab) => {
          const Icon = tab.icon;
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => updateWorkspaceUIState(workspace.id, { activeTab: tab.id })}
              className={`inline-flex h-11 items-center gap-2 border-b-2 px-4 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                selected
                  ? 'border-blue-600 text-blue-700'
                  : 'border-transparent text-slate-600 hover:border-slate-300 hover:text-slate-900'
              }`}
            >
              <Icon className="h-4 w-4" aria-hidden />
              <span>{tab.label}</span>
              {tab.id === 'notes' && (
                <span className="font-mono text-xs text-slate-400 tabular-nums">
                  {workspace.data.notes.length}
                </span>
              )}
              {tab.id === 'tasks' && (
                <span className="font-mono text-xs text-slate-400 tabular-nums">
                  {workspace.data.tasks.length}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Main Editor Grid + Captured Context Inspector */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <div
          ref={scrollContainerRef}
          onScroll={(e) => {
            const top = Math.round(e.currentTarget.scrollTop);
            if (Math.abs(top - workspace.uiState.scrollPosition) >= 24) {
              updateWorkspaceUIState(workspace.id, { scrollPosition: top });
            }
          }}
          className="max-h-[760px] overflow-y-auto pr-1 xl:col-span-9"
        >
          {activeTab === 'overview' && (
            <div className="space-y-6">
              {/* Overview Metrics */}
              <dl className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 sm:grid-cols-3">
                <div className="bg-white p-5">
                  <dt className="text-xs font-medium text-slate-500">Task Progress</dt>
                  <dd className="mt-1.5 font-display text-2xl font-bold text-slate-900 tabular-nums">
                    {completionPct}%
                  </dd>
                  <p className="mt-1 text-xs text-slate-500">
                    {workspace.data.tasks.filter((t) => t.status === 'done').length} of{' '}
                    {workspace.data.tasks.length} tasks done
                  </p>
                </div>
                <div className="bg-white p-5">
                  <dt className="text-xs font-medium text-slate-500">Active Workflow Step</dt>
                  <dd className="mt-1.5 truncate text-base font-bold text-slate-900">
                    {activeStep ? `0${activeStep.order}. ${activeStep.title}` : 'Complete'}
                  </dd>
                  <p className="mt-1 truncate text-xs text-slate-500">
                    {activeStep?.pendingAction ?? 'All workflow stages complete'}
                  </p>
                </div>
                <div className="bg-white p-5">
                  <dt className="text-xs font-medium text-slate-500">Last Updated</dt>
                  <dd className="mt-1.5 font-mono text-base font-semibold text-slate-900 tabular-nums">
                    {formatRelativeTimestamp(workspace.lastModifiedAt)}
                  </dd>
                  <p className="mt-1 text-xs text-slate-500">
                    {workspace.data.notes.length} notes · {workspace.data.widgets.length} widgets
                  </p>
                </div>
              </dl>

              {/* Quick Preview of Primary Note & Open Tasks */}
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                <section className="rounded-xl border border-slate-200 bg-white p-5">
                  <div className="flex items-center justify-between">
                    <h2 className="text-sm font-semibold text-slate-900">Primary Note</h2>
                    <button
                      type="button"
                      onClick={() => updateWorkspaceUIState(workspace.id, { activeTab: 'notes' })}
                      className="text-xs font-semibold text-blue-600 hover:underline"
                    >
                      Edit notes
                    </button>
                  </div>
                  {workspace.data.notes[0] ? (
                    <div className="mt-3">
                      <h3 className="text-sm font-semibold text-slate-800">
                        {workspace.data.notes[0].title}
                      </h3>
                      <p className="mt-2 whitespace-pre-line text-sm leading-relaxed text-slate-600">
                        {workspace.data.notes[0].content}
                      </p>
                    </div>
                  ) : (
                    <p className="mt-3 text-xs text-slate-500">No notes added yet.</p>
                  )}
                </section>

                <section className="rounded-xl border border-slate-200 bg-white p-5">
                  <div className="flex items-center justify-between">
                    <h2 className="text-sm font-semibold text-slate-900">Active Tasks</h2>
                    <button
                      type="button"
                      onClick={() => updateWorkspaceUIState(workspace.id, { activeTab: 'tasks' })}
                      className="text-xs font-semibold text-blue-600 hover:underline"
                    >
                      Manage tasks
                    </button>
                  </div>
                  <ul className="mt-3 divide-y divide-slate-100">
                    {workspace.data.tasks.slice(0, 4).map((task) => (
                      <li key={task.id} className="flex items-center justify-between gap-3 py-2.5">
                        <span
                          className={`truncate text-sm ${
                            task.status === 'done'
                              ? 'text-slate-400 line-through'
                              : 'text-slate-800'
                          }`}
                        >
                          {task.title}
                        </span>
                        <span className="shrink-0 font-mono text-xs text-slate-500 tabular-nums">
                          {task.dueDate}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              </div>
            </div>
          )}

          {activeTab === 'notes' && (
            <NotesPanel
              workspace={workspace}
              onSelectNote={(noteId) =>
                updateWorkspaceUIState(workspace.id, {
                  selectedNoteId: noteId,
                  selectedComponentId: noteId,
                })
              }
              onAddNote={(title, content) => addNote(workspace.id, title, content)}
              onUpdateNote={(noteId, patch) => updateNote(workspace.id, noteId, patch)}
              onDeleteNote={(noteId) => deleteNote(workspace.id, noteId)}
            />
          )}

          {activeTab === 'tasks' && (
            <TasksPanel
              workspace={workspace}
              onUpdateFilters={(patch) => updateWorkspaceUIState(workspace.id, patch)}
              onAddTask={(input) => addTask(workspace.id, input)}
              onUpdateTaskStatus={(taskId, status) =>
                updateTaskStatus(workspace.id, taskId, status)
              }
              onDeleteTask={(taskId) => deleteTask(workspace.id, taskId)}
            />
          )}

          {activeTab === 'widgets' && (
            <WidgetsPanel
              workspace={workspace}
              onToggleWidget={(widgetId) => toggleWidgetVisibility(workspace.id, widgetId)}
              onSelectComponent={(componentId) =>
                updateWorkspaceUIState(workspace.id, { selectedComponentId: componentId })
              }
            />
          )}

          {activeTab === 'workflow' && (
            <WorkflowPanel
              workspace={workspace}
              onUpdateStepStatus={(stepId, status) =>
                updateWorkflowStepStatus(workspace.id, stepId, status)
              }
            />
          )}
        </div>

        <div className="xl:col-span-3">
          <ContextInspectorPanel
            workspace={workspace}
            devices={devices}
            onCreateSnapshot={(label) => createManualSnapshot(workspace.id, label)}
            onHandoff={(deviceId) => handoffWorkspaceToDevice(workspace.id, deviceId)}
            onSimulateScrollCapture={(offset) => {
              updateWorkspaceUIState(workspace.id, { scrollPosition: offset });
              if (scrollContainerRef.current) {
                scrollContainerRef.current.scrollTop = offset;
              }
            }}
          />
        </div>
      </div>

      <WorkspaceFormModal
        open={editModalOpen}
        mode="edit"
        initialValues={{
          name: workspace.name,
          description: workspace.description,
          category: workspace.category,
        }}
        onClose={() => setEditModalOpen(false)}
        onSubmit={(values) => {
          editWorkspace(workspace.id, values);
          setEditModalOpen(false);
        }}
      />
    </div>
  );
};
