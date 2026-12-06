import React, { useState } from 'react';
import { CheckCircle2, Circle, Clock, Plus, Search, Trash2 } from 'lucide-react';
import type { TaskPriority, TaskStatus, WorkspaceRecord } from '../../types/continuum';
import { validateTaskInput } from '../../utils/validation';
import { filterTasks } from '../../utils/workspaceLogic';
import { EmptyState } from '../common/EmptyState';

interface TasksPanelProps {
  workspace: WorkspaceRecord;
  onUpdateFilters: (patch: {
    taskStatusFilter?: 'all' | TaskStatus;
    taskPriorityFilter?: 'all' | TaskPriority;
    searchQuery?: string;
    selectedComponentId?: string | null;
  }) => void;
  onAddTask: (input: {
    title: string;
    priority: TaskPriority;
    assignee: string;
    dueDate: string;
  }) => void;
  onUpdateTaskStatus: (taskId: string, status: TaskStatus) => void;
  onDeleteTask: (taskId: string) => void;
}

const STATUS_CYCLE: Record<TaskStatus, TaskStatus> = {
  todo: 'in_progress',
  in_progress: 'done',
  done: 'todo',
};

const STATUS_LABEL: Record<TaskStatus, string> = {
  todo: 'To do',
  in_progress: 'In progress',
  done: 'Done',
};

const PRIORITY_COLOR: Record<TaskPriority, string> = {
  high: 'text-orange-700 font-semibold',
  medium: 'text-slate-700 font-medium',
  low: 'text-slate-500',
};

export const TasksPanel: React.FC<TasksPanelProps> = ({
  workspace,
  onUpdateFilters,
  onAddTask,
  onUpdateTaskStatus,
  onDeleteTask,
}) => {
  const [title, setTitle] = useState('');
  const [priority, setPriority] = useState<TaskPriority>('medium');
  const [assignee, setAssignee] = useState('Alex Chen');
  const [dueDate, setDueDate] = useState('2026-12-05');
  const [error, setError] = useState('');

  const visibleTasks = filterTasks(
    workspace.data.tasks,
    workspace.uiState.taskStatusFilter,
    workspace.uiState.taskPriorityFilter,
    workspace.uiState.searchQuery
  );

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const check = validateTaskInput(title);
    if (!check.valid) {
      setError(check.errors.title ?? 'Enter a valid task title.');
      return;
    }
    onAddTask({ title, priority, assignee, dueDate });
    setTitle('');
    setError('');
  };

  return (
    <div className="space-y-6">
      {/* Add Task Form */}
      <form
        onSubmit={handleSubmit}
        className="rounded-xl border border-slate-200 bg-white p-5 space-y-3"
      >
        <h2 className="text-sm font-semibold text-slate-900">Add task</h2>
        <div className="flex flex-col gap-3 sm:flex-row">
          <div className="flex-1">
            <label htmlFor="new-task-title" className="sr-only">
              Task title
            </label>
            <input
              id="new-task-title"
              type="text"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                if (error) setError('');
              }}
              placeholder="Describe the next deliverable..."
              className="h-10 w-full rounded-lg border border-slate-300 px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            className="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 whitespace-nowrap"
          >
            <Plus className="h-4 w-4" aria-hidden />
            <span>Add</span>
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label htmlFor="new-task-priority" className="block text-xs font-medium text-slate-500">
              Priority
            </label>
            <select
              id="new-task-priority"
              value={priority}
              onChange={(e) => setPriority(e.target.value as TaskPriority)}
              className="mt-1 h-9 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 focus:border-blue-600 focus:outline-none"
            >
              <option value="high">High priority</option>
              <option value="medium">Medium priority</option>
              <option value="low">Low priority</option>
            </select>
          </div>
          <div>
            <label htmlFor="new-task-assignee" className="block text-xs font-medium text-slate-500">
              Owner
            </label>
            <input
              id="new-task-assignee"
              type="text"
              value={assignee}
              onChange={(e) => setAssignee(e.target.value)}
              placeholder="Owner"
              className="mt-1 h-9 w-full rounded-lg border border-slate-300 px-3 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </div>
          <div>
            <label htmlFor="new-task-due" className="block text-xs font-medium text-slate-500">
              Due date
            </label>
            <input
              id="new-task-due"
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              className="mt-1 h-9 w-full rounded-lg border border-slate-300 px-3 text-sm font-mono text-slate-800 focus:border-blue-600 focus:outline-none"
            />
          </div>
        </div>
        {error && (
          <p className="text-xs font-medium text-red-600" role="alert">
            {error}
          </p>
        )}
      </form>

      {/* Persisted UI Filters Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div
          role="group"
          aria-label="Filter tasks by status"
          className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1"
        >
          {(['all', 'todo', 'in_progress', 'done'] as const).map((status) => {
            const active = workspace.uiState.taskStatusFilter === status;
            return (
              <button
                key={status}
                type="button"
                onClick={() => onUpdateFilters({ taskStatusFilter: status })}
                className={`h-8 rounded-md px-3 text-xs font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {status === 'all' ? 'All statuses' : STATUS_LABEL[status]}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
              aria-hidden
            />
            <label htmlFor="task-filter-search" className="sr-only">
              Filter tasks by title or owner
            </label>
            <input
              id="task-filter-search"
              type="search"
              value={workspace.uiState.searchQuery}
              onChange={(e) => onUpdateFilters({ searchQuery: e.target.value })}
              placeholder="Search tasks..."
              className="h-9 w-52 rounded-lg border border-slate-300 bg-white pl-9 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
            />
          </div>

          <label htmlFor="task-priority-filter" className="sr-only">
            Filter by priority
          </label>
          <select
            id="task-priority-filter"
            value={workspace.uiState.taskPriorityFilter}
            onChange={(e) =>
              onUpdateFilters({
                taskPriorityFilter: e.target.value as 'all' | TaskPriority,
              })
            }
            className="h-9 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 focus:border-blue-600 focus:outline-none"
          >
            <option value="all">All priorities</option>
            <option value="high">High only</option>
            <option value="medium">Medium only</option>
            <option value="low">Low only</option>
          </select>
        </div>
      </div>

      {/* Task List */}
      {visibleTasks.length === 0 ? (
        <EmptyState
          icon={<CheckCircle2 className="h-5 w-5" aria-hidden />}
          title="No matching tasks"
          description="Try clearing your active status, priority, or search filters to view all workspace tasks."
          actionLabel="Reset filters"
          onAction={() =>
            onUpdateFilters({
              taskStatusFilter: 'all',
              taskPriorityFilter: 'all',
              searchQuery: '',
            })
          }
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
          <ul className="divide-y divide-slate-200">
            {visibleTasks.map((task) => {
              const selected = workspace.uiState.selectedComponentId === task.id;
              return (
                <li
                  key={task.id}
                  className={`flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between ${
                    selected ? 'bg-blue-50/50' : 'hover:bg-slate-50/80'
                  }`}
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateTaskStatus(task.id, STATUS_CYCLE[task.status])
                      }
                      aria-label={`Change status of ${task.title} (currently ${STATUS_LABEL[task.status]})`}
                      className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100"
                    >
                      {task.status === 'done' ? (
                        <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-hidden />
                      ) : task.status === 'in_progress' ? (
                        <Clock className="h-4 w-4 text-blue-600" aria-hidden />
                      ) : (
                        <Circle className="h-4 w-4 text-slate-400" aria-hidden />
                      )}
                    </button>

                    <div className="min-w-0">
                      <button
                        type="button"
                        onClick={() =>
                          onUpdateFilters({
                            selectedComponentId: selected ? null : task.id,
                          })
                        }
                        className={`text-left text-sm font-medium ${
                          task.status === 'done'
                            ? 'text-slate-500 line-through'
                            : 'text-slate-900'
                        }`}
                      >
                        {task.title}
                      </button>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                        <span>{STATUS_LABEL[task.status]}</span>
                        <span aria-hidden>·</span>
                        <span className={`capitalize ${PRIORITY_COLOR[task.priority]}`}>
                          {task.priority} priority
                        </span>
                        <span aria-hidden>·</span>
                        <span>{task.assignee}</span>
                        <span aria-hidden>·</span>
                        <span className="font-mono tabular-nums">Due {task.dueDate}</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 self-end sm:self-center shrink-0">
                    <label htmlFor={`status-${task.id}`} className="sr-only">
                      Status for {task.title}
                    </label>
                    <select
                      id={`status-${task.id}`}
                      value={task.status}
                      onChange={(e) =>
                        onUpdateTaskStatus(task.id, e.target.value as TaskStatus)
                      }
                      className="h-8 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700"
                    >
                      <option value="todo">To do</option>
                      <option value="in_progress">In progress</option>
                      <option value="done">Done</option>
                    </select>
                    <button
                      type="button"
                      onClick={() => onDeleteTask(task.id)}
                      aria-label={`Delete task ${task.title}`}
                      className="flex h-8 w-8 items-center justify-center rounded-md text-slate-400 hover:bg-red-50 hover:text-red-600"
                    >
                      <Trash2 className="h-4 w-4" aria-hidden />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
};
