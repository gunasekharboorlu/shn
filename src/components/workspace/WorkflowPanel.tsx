import React from 'react';
import { CheckCircle2, CircleDot, Clock } from 'lucide-react';
import type { WorkflowStepStatus, WorkspaceRecord } from '../../types/continuum';
import { formatRelativeTimestamp } from '../../utils/workspaceLogic';

interface WorkflowPanelProps {
  workspace: WorkspaceRecord;
  onUpdateStepStatus: (stepId: string, status: WorkflowStepStatus) => void;
}

export const WorkflowPanel: React.FC<WorkflowPanelProps> = ({
  workspace,
  onUpdateStepStatus,
}) => {
  const { workflowState } = workspace;
  const completedCount = workflowState.steps.filter((s) => s.status === 'completed').length;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-base font-semibold text-slate-900">{workflowState.workflowName}</h2>
          <p className="text-xs text-slate-500">
            Active step and pending actions are preserved across navigation and prepared for
            cross-device handoff.
          </p>
        </div>
        <span className="font-mono text-xs font-medium text-slate-600 tabular-nums">
          {completedCount} of {workflowState.steps.length} steps completed
        </span>
      </div>

      {/* Progress Bar */}
      <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
        <div
          className="h-full bg-blue-600 transition-transform duration-200"
          style={{
            width: `${
              workflowState.steps.length > 0
                ? Math.round((completedCount / workflowState.steps.length) * 100)
                : 0
            }%`,
          }}
        />
      </div>

      <ol className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white">
        {workflowState.steps.map((step) => {
          const isCompleted = step.status === 'completed';
          const isActive = step.status === 'active';

          return (
            <li
              key={step.id}
              className={`flex flex-col gap-4 p-5 sm:flex-row sm:items-start sm:justify-between ${
                isActive ? 'bg-blue-50/40' : ''
              }`}
            >
              <div className="flex items-start gap-3.5">
                <div className="mt-0.5 shrink-0">
                  {isCompleted ? (
                    <CheckCircle2 className="h-5 w-5 text-emerald-600" aria-hidden />
                  ) : isActive ? (
                    <CircleDot className="h-5 w-5 text-blue-600" aria-hidden />
                  ) : (
                    <Clock className="h-5 w-5 text-slate-400" aria-hidden />
                  )}
                </div>

                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs font-medium text-slate-500 tabular-nums">
                      0{step.order}.
                    </span>
                    <h3 className="text-sm font-semibold text-slate-900">{step.title}</h3>
                    <span aria-hidden className="text-slate-300">
                      ·
                    </span>
                    <span
                      className={`text-xs font-medium capitalize ${
                        isCompleted
                          ? 'text-emerald-700'
                          : isActive
                            ? 'text-blue-700'
                            : 'text-slate-500'
                      }`}
                    >
                      {step.status}
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-slate-600">{step.description}</p>
                  {step.pendingAction && !isCompleted && (
                    <p className="mt-2 text-xs text-amber-800">
                      Pending action: <span className="font-medium">{step.pendingAction}</span>
                    </p>
                  )}
                  {step.completedAt && (
                    <p className="mt-2 font-mono text-xs text-slate-500 tabular-nums">
                      Completed {formatRelativeTimestamp(step.completedAt)}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {!isCompleted && (
                  <button
                    type="button"
                    onClick={() => onUpdateStepStatus(step.id, 'completed')}
                    className="h-9 rounded-lg bg-blue-600 px-3.5 text-xs font-medium text-white hover:bg-blue-700 whitespace-nowrap"
                  >
                    Mark completed
                  </button>
                )}
                {!isActive && (
                  <button
                    type="button"
                    onClick={() => onUpdateStepStatus(step.id, 'active')}
                    className="h-9 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                  >
                    Set active
                  </button>
                )}
                {isCompleted && (
                  <button
                    type="button"
                    onClick={() => onUpdateStepStatus(step.id, 'pending')}
                    className="h-9 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap"
                  >
                    Reopen
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
};
