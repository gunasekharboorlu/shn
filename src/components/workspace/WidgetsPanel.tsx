import React from 'react';
import { Eye, EyeOff, LayoutGrid } from 'lucide-react';
import type { WorkspaceRecord } from '../../types/continuum';
import { calculateTaskCompletionPercent } from '../../utils/workspaceLogic';

interface WidgetsPanelProps {
  workspace: WorkspaceRecord;
  onToggleWidget: (widgetId: string) => void;
  onSelectComponent: (componentId: string | null) => void;
}

export const WidgetsPanel: React.FC<WidgetsPanelProps> = ({
  workspace,
  onToggleWidget,
  onSelectComponent,
}) => {
  const completionPct = calculateTaskCompletionPercent(workspace.data.tasks);
  const activeStep =
    workspace.workflowState.steps[workspace.workflowState.currentStepIndex];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Workspace Dashboard Widgets</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Toggle visibility or focus a widget to register it as the active selected component.
          </p>
        </div>
        <span className="font-mono text-xs text-slate-500 tabular-nums">
          {workspace.data.widgets.filter((w) => w.visible).length} of{' '}
          {workspace.data.widgets.length} visible
        </span>
      </div>

      <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
        {workspace.data.widgets.map((widget) => {
          const isSelected = workspace.uiState.selectedComponentId === widget.id;
          const pinnedNote = widget.pinnedNoteId
            ? workspace.data.notes.find((n) => n.id === widget.pinnedNoteId)
            : null;

          return (
            <section
              key={widget.id}
              className={`flex flex-col justify-between rounded-xl border bg-white p-5 transition-colors ${
                isSelected ? 'border-blue-600 ring-1 ring-blue-600/20' : 'border-slate-200'
              } ${widget.visible ? 'opacity-100' : 'opacity-60'}`}
            >
              <div>
                <div className="flex items-start justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => onSelectComponent(isSelected ? null : widget.id)}
                    className="text-left"
                  >
                    <h3 className="text-sm font-semibold text-slate-900">{widget.title}</h3>
                    <p className="mt-0.5 text-xs text-slate-500">
                      {isSelected ? 'Selected component' : 'Click title to focus'}
                    </p>
                  </button>
                  <button
                    type="button"
                    onClick={() => onToggleWidget(widget.id)}
                    aria-label={`${widget.visible ? 'Hide' : 'Show'} widget ${widget.title}`}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
                  >
                    {widget.visible ? (
                      <Eye className="h-4 w-4" aria-hidden />
                    ) : (
                      <EyeOff className="h-4 w-4" aria-hidden />
                    )}
                  </button>
                </div>

                {widget.visible ? (
                  <div className="mt-5">
                    {widget.type === 'metric' && (
                      <div>
                        <div className="flex items-baseline gap-2">
                          <span className="font-display text-3xl font-bold tracking-tight text-slate-900 tabular-nums">
                            {widget.title === 'Completion Velocity'
                              ? `${completionPct}%`
                              : widget.metricValue}
                          </span>
                          {widget.metricUnit && (
                            <span className="text-xs font-medium text-slate-500">
                              {widget.metricUnit}
                            </span>
                          )}
                        </div>
                        {widget.metricContext && (
                          <p className="mt-2 text-xs text-slate-600">{widget.metricContext}</p>
                        )}
                      </div>
                    )}

                    {widget.type === 'handoff-summary' && (
                      <dl className="space-y-2 text-xs">
                        <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                          <dt className="text-slate-500">Workflow stage</dt>
                          <dd className="font-medium text-slate-900 truncate max-w-[160px]">
                            {activeStep?.title ?? 'Complete'}
                          </dd>
                        </div>
                        <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                          <dt className="text-slate-500">Task completion</dt>
                          <dd className="font-mono font-medium text-slate-900 tabular-nums">
                            {completionPct}%
                          </dd>
                        </div>
                        <div className="flex items-center justify-between">
                          <dt className="text-slate-500">Saved scroll offset</dt>
                          <dd className="font-mono font-medium text-slate-900 tabular-nums">
                            {workspace.uiState.scrollPosition}px
                          </dd>
                        </div>
                      </dl>
                    )}

                    {widget.type === 'notes-pin' && (
                      <div className="text-xs leading-relaxed text-slate-600">
                        <p className="font-semibold text-slate-800">
                          {pinnedNote?.title ?? 'Pinned note unavailable'}
                        </p>
                        <p className="mt-1.5 line-clamp-4">
                          {pinnedNote?.content ?? 'The pinned note was removed from this workspace.'}
                        </p>
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="mt-5 text-xs text-slate-500">
                    Widget hidden from active workspace canvas.
                  </p>
                )}
              </div>

              <div className="mt-5 flex items-center justify-between border-t border-slate-100 pt-3 text-[11px] font-mono text-slate-400">
                <span className="inline-flex items-center gap-1">
                  <LayoutGrid className="h-3 w-3" aria-hidden />
                  {widget.type}
                </span>
                <span>{widget.id}</span>
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
};
