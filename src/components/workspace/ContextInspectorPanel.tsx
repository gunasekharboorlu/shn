import React, { useState } from 'react';
import { Camera, Laptop, RotateCcw } from 'lucide-react';
import { usePersistence } from '../../stores/useContinuumStore';
import type { DeviceRecord, WorkspaceRecord } from '../../types/continuum';
import { formatRelativeTimestamp } from '../../utils/workspaceLogic';

interface ContextInspectorPanelProps {
  workspace: WorkspaceRecord;
  devices: DeviceRecord[];
  onCreateSnapshot: (label: string) => void;
  onHandoff: (deviceId: string) => void;
  onSimulateScrollCapture: (offset: number) => void;
}

export const ContextInspectorPanel: React.FC<ContextInspectorPanelProps> = ({
  workspace,
  devices,
  onCreateSnapshot,
  onHandoff,
  onSimulateScrollCapture,
}) => {
  const [snapshotLabel, setSnapshotLabel] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);
  const persistence = usePersistence();

  const handoffTargets = devices.filter((d) => !d.isCurrentDevice && !d.revoked);
  const [selectedDeviceId, setSelectedDeviceId] = useState(
    handoffTargets[0]?.id ?? ''
  );

  const activeStep =
    workspace.workflowState.steps[workspace.workflowState.currentStepIndex];

  const handleSaveSnapshot = (event: React.FormEvent) => {
    event.preventDefault();
    const label = snapshotLabel.trim() || `Checkpoint v${workspace.version}`;
    onCreateSnapshot(label);
    setSnapshotLabel('');
    setFeedback(`Saved recovery point "${label}" in local demo history.`);
  };

  const handleHandoff = () => {
    if (!selectedDeviceId) return;
    const target = handoffTargets.find((d) => d.id === selectedDeviceId);
    onHandoff(selectedDeviceId);
    setFeedback(`Prepared Smart Handoff context for ${target?.name ?? 'target device'}.`);
  };

  return (
    <aside className="space-y-5 rounded-xl border border-slate-200 bg-white p-5">
      <div>
        <h2 className="text-sm font-semibold text-slate-900">Captured Working Context</h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Live UI, navigation, and workflow state automatically persisted to IndexedDB via Dexie.js
          and restored across refreshes.
        </p>
      </div>

      <dl className="divide-y divide-slate-100 text-xs">
        <div className="flex items-center justify-between py-2.5">
          <dt className="text-slate-500">Active tab</dt>
          <dd className="font-mono font-medium capitalize text-slate-900">
            {workspace.uiState.activeTab}
          </dd>
        </div>
        <div className="flex items-center justify-between py-2.5">
          <dt className="text-slate-500">Task filters</dt>
          <dd className="font-mono text-slate-900">
            {workspace.uiState.taskStatusFilter} / {workspace.uiState.taskPriorityFilter}
          </dd>
        </div>
        <div className="flex items-center justify-between py-2.5">
          <dt className="text-slate-500">Selected component</dt>
          <dd className="font-mono text-slate-900 truncate max-w-[140px]">
            {workspace.uiState.selectedComponentId ?? 'None'}
          </dd>
        </div>
        <div className="flex items-center justify-between py-2.5">
          <dt className="text-slate-500">Scroll offset</dt>
          <dd className="flex items-center gap-2 font-mono text-slate-900 tabular-nums">
            <span>{workspace.uiState.scrollPosition}px</span>
            <button
              type="button"
              onClick={() =>
                onSimulateScrollCapture(
                  workspace.uiState.scrollPosition > 0 ? 0 : 240
                )
              }
              aria-label="Toggle recorded scroll offset"
              className="text-blue-600 hover:underline"
            >
              <RotateCcw className="h-3 w-3" aria-hidden />
            </button>
          </dd>
        </div>
        <div className="flex items-center justify-between py-2.5">
          <dt className="text-slate-500">Workflow step</dt>
          <dd className="font-medium text-slate-900 truncate max-w-[155px]">
            {activeStep ? `${activeStep.order}. ${activeStep.title}` : 'None'}
          </dd>
        </div>
        <div className="flex items-center justify-between py-2.5">
          <dt className="text-slate-500">Version · Modified</dt>
          <dd className="font-mono text-slate-700 tabular-nums">
            v{workspace.version} · {formatRelativeTimestamp(workspace.lastModifiedAt)}
          </dd>
        </div>
        <div className="flex items-center justify-between py-2.5">
          <dt className="text-slate-500">Local IndexedDB</dt>
          <dd className="font-mono text-slate-700 tabular-nums">
            {persistence.lastSavedAt
              ? formatRelativeTimestamp(persistence.lastSavedAt)
              : 'Pending'}
          </dd>
        </div>
      </dl>

      {/* Manual Checkpoint Capture */}
      <form onSubmit={handleSaveSnapshot} className="space-y-2.5 border-t border-slate-200 pt-4">
        <label htmlFor="checkpoint-label-input" className="block text-xs font-semibold text-slate-800">
          Create recovery checkpoint
        </label>
        <input
          id="checkpoint-label-input"
          type="text"
          value={snapshotLabel}
          onChange={(e) => setSnapshotLabel(e.target.value)}
          placeholder={`Checkpoint v${workspace.version}`}
          className="h-9 w-full rounded-lg border border-slate-300 px-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
        />
        <button
          type="submit"
          className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 text-xs font-medium text-white hover:bg-slate-800"
        >
          <Camera className="h-3.5 w-3.5" aria-hidden />
          <span>Save recovery point</span>
        </button>
      </form>

      {/* Smart Device Handoff */}
      {handoffTargets.length > 0 && (
        <div className="space-y-2.5 border-t border-slate-200 pt-4">
          <label htmlFor="handoff-device-select" className="block text-xs font-semibold text-slate-800">
            Smart Device Handoff (demo)
          </label>
          <select
            id="handoff-device-select"
            value={selectedDeviceId}
            onChange={(e) => setSelectedDeviceId(e.target.value)}
            className="h-9 w-full rounded-lg border border-slate-300 bg-white px-3 text-xs text-slate-800 focus:border-blue-600 focus:outline-none"
          >
            {handoffTargets.map((dev) => (
              <option key={dev.id} value={dev.id}>
                {dev.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={handleHandoff}
            className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-50"
          >
            <Laptop className="h-3.5 w-3.5" aria-hidden />
            <span>Prepare device handoff</span>
          </button>
        </div>
      )}

      {feedback && (
        <p
          role="status"
          className="rounded-lg bg-blue-50 px-3 py-2 text-xs font-medium text-blue-800"
        >
          {feedback}
        </p>
      )}
    </aside>
  );
};
