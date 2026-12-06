import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { Laptop, Monitor, RefreshCw, Send, ShieldOff, Smartphone, Tablet } from 'lucide-react';
import { DemoNotice } from '../components/common/DemoNotice';
import { PageHeader } from '../components/common/PageHeader';
import { StatusIndicator } from '../components/common/StatusIndicator';
import { DeleteConfirmModal } from '../components/workspace/DeleteConfirmModal';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useContinuum } from '../stores/ContinuumContext';
import type { DeviceRecord, DeviceType } from '../types/continuum';
import { formatRelativeTimestamp } from '../utils/workspaceLogic';

const DEVICE_ICON: Record<
  DeviceType,
  React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>
> = {
  laptop: Laptop,
  desktop: Monitor,
  tablet: Tablet,
  mobile: Smartphone,
};

export const DevicesPage: React.FC = () => {
  const {
    session,
    cloudStatus,
    devices,
    workspaces,
    handoffWorkspaceToDevice,
    revokeDevice,
    refreshCloudState,
  } = useContinuum();
  useDocumentTitle('Device Management');

  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState(workspaces[0]?.id ?? '');
  const [handoffNotice, setHandoffNotice] = useState<string | null>(null);
  const [revokingDevice, setRevokingDevice] = useState<DeviceRecord | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const isSupabaseSession = session?.mode === 'supabase';
  const activeDevices = devices.filter((d) => !d.revoked);
  const revokedDevices = devices.filter((d) => d.revoked);

  const handleRefreshDevices = async () => {
    setRefreshing(true);
    try {
      await refreshCloudState();
    } finally {
      setRefreshing(false);
    }
  };

  const handleHandoff = (device: DeviceRecord) => {
    if (!selectedWorkspaceId) return;
    const ws = workspaces.find((w) => w.id === selectedWorkspaceId);
    handoffWorkspaceToDevice(selectedWorkspaceId, device.id);
    setHandoffNotice(
      `Prepared Smart Device Handoff for "${ws?.name ?? 'workspace'}" → ${device.name}. A handoff checkpoint was added to Recovery Center.`
    );
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Device Management"
        subtitle="Inspect registered devices, prepare Smart Device Handoff sessions, and revoke untrusted sessions."
        actions={
          isSupabaseSession ? (
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void handleRefreshDevices()}
              className="inline-flex h-10 items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap"
            >
              <RefreshCw
                className={`h-4 w-4 text-slate-500 ${refreshing ? 'animate-spin' : ''}`}
                aria-hidden
              />
              <span>Refresh devices</span>
            </button>
          ) : undefined
        }
      />

      <DemoNotice
        title={
          isSupabaseSession
            ? cloudStatus.connected && cloudStatus.schemaReady
              ? 'Supabase Cloud Device Registry Active'
              : 'Device Registry Waiting for SQL Migrations'
            : 'Local Demo Device Registry'
        }
        message={
          isSupabaseSession
            ? 'Each browser installation (laptop, phone, tablet) receives a stable UUID registered in Supabase PostgreSQL public.devices. Revoking a device sets revoked_at and blocks future cloud writes via Row Level Security.'
            : 'Demo Mode displays pre-populated local devices in IndexedDB. Sign in with a Supabase account on your laptop and mobile phone to register real cross-device entries.'
        }
        milestoneHint={isSupabaseSession ? 'M4 Cloud Registry' : 'Demo Local'}
      />

      {/* Smart Device Handoff Selector */}
      <section className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Smart Device Handoff</h2>
            <p className="mt-1 text-xs leading-relaxed text-slate-600">
              Select a workspace below, then trigger handoff on any active target device to package
              its current tab, filters, workflow step, and scroll offset.
            </p>
          </div>
          <div className="flex flex-col gap-1.5 sm:min-w-[280px]">
            <label htmlFor="handoff-workspace-select" className="text-xs font-medium text-slate-700">
              Workspace to hand off
            </label>
            <select
              id="handoff-workspace-select"
              value={selectedWorkspaceId}
              onChange={(e) => setSelectedWorkspaceId(e.target.value)}
              className="h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            >
              {workspaces.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name} ({ws.uiState.activeTab} tab)
                </option>
              ))}
            </select>
          </div>
        </div>
        {handoffNotice && (
          <p
            role="status"
            className="mt-4 rounded-lg bg-blue-50 px-3.5 py-2.5 text-xs font-medium text-blue-800"
          >
            {handoffNotice}
          </p>
        )}
      </section>

      {/* Active Devices Table / List */}
      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-slate-900">
          Active Registered Devices ({activeDevices.length})
        </h2>

        <div className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white">
          {activeDevices.map((device) => {
            const Icon = DEVICE_ICON[device.type];
            return (
              <div
                key={device.id}
                className="flex flex-col gap-4 p-5 lg:flex-row lg:items-center lg:justify-between"
              >
                <div className="flex items-start gap-3.5 min-w-0">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
                    <Icon className="h-5 w-5" aria-hidden />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-slate-900">{device.name}</h3>
                      {device.isCurrentDevice && (
                        <>
                          <span className="text-slate-300" aria-hidden>
                            ·
                          </span>
                          <span className="text-xs font-semibold text-blue-700">
                            Current session
                          </span>
                        </>
                      )}
                      <span className="text-slate-300" aria-hidden>
                        ·
                      </span>
                      <StatusIndicator
                        status={device.syncStatus}
                        pendingCount={device.pendingOps}
                      />
                    </div>
                    <p className="mt-1 text-xs text-slate-600">
                      <span className="capitalize">{device.type}</span> · {device.os} ·{' '}
                      {device.browser} ·{' '}
                      <span className="font-mono text-[11px] text-slate-400">
                        {device.id.slice(0, 8)}
                      </span>
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      Last context:{' '}
                      {device.lastWorkspaceId ? (
                        <Link
                          to={`/workspaces/${device.lastWorkspaceId}`}
                          className="font-medium text-blue-600 hover:underline"
                        >
                          {device.lastWorkspaceName}
                        </Link>
                      ) : (
                        'None'
                      )}
                      {device.lastSection && ` (${device.lastSection} tab)`} ·{' '}
                      <span className="font-mono tabular-nums">
                        {formatRelativeTimestamp(device.lastActiveAt)}
                      </span>
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {!device.isCurrentDevice && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleHandoff(device)}
                        disabled={!selectedWorkspaceId}
                        className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
                      >
                        <Send className="h-3.5 w-3.5" aria-hidden />
                        <span>Hand off workspace</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setRevokingDevice(device)}
                        aria-label={`Revoke ${device.name}`}
                        className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:border-red-200 hover:bg-red-50 hover:text-red-700 whitespace-nowrap"
                      >
                        <ShieldOff className="h-3.5 w-3.5" aria-hidden />
                        <span>Revoke</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {revokedDevices.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-slate-700">
            Revoked Devices ({revokedDevices.length})
          </h2>
          <ul className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white">
            {revokedDevices.map((device) => (
              <li
                key={device.id}
                className="flex items-center justify-between gap-4 px-5 py-3.5 text-xs text-slate-500"
              >
                <div>
                  <span className="font-medium text-slate-700">{device.name}</span> · {device.os}
                </div>
                <span className="font-medium text-red-700">Revoked</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <DeleteConfirmModal
        open={Boolean(revokingDevice)}
        title={`Revoke "${revokingDevice?.name ?? ''}"?`}
        message={
          isSupabaseSession
            ? 'Revoking this device records revoked_at in Supabase PostgreSQL and blocks that device from writing workspaces, operations, or snapshots via Row Level Security.'
            : 'Revoking this device prevents future local demo handoffs to it.'
        }
        confirmLabel="Revoke device"
        onCancel={() => setRevokingDevice(null)}
        onConfirm={() => {
          if (revokingDevice) revokeDevice(revokingDevice.id);
          setRevokingDevice(null);
        }}
      />
    </div>
  );
};
