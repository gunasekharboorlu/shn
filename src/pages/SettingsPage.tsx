import React, { useEffect, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { PageHeader } from '../components/common/PageHeader';
import { PWAInstallButton } from '../components/common/PWAInstallButton';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { getPwaRegistrationState, subscribePwaRegistration } from '../pwa/registerPwa';
import { useContinuum } from '../stores/ContinuumContext';

type SettingsTab = 'profile' | 'appearance' | 'notifications' | 'privacy' | 'devices';

const TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: 'profile', label: 'Profile' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'privacy', label: 'Data & Privacy' },
  { id: 'devices', label: 'Device Preferences' },
];

export const SettingsPage: React.FC = () => {
  const {
    session,
    devices,
    preferences,
    migrationCandidates,
    importLocalWorkspacesToCloud,
    updateProfile,
    updatePreferences,
  } = useContinuum();
  useDocumentTitle('Settings');

  const isSupabaseSession = session?.mode === 'supabase';
  const [activeTab, setActiveTab] = useState<SettingsTab>('profile');
  const [fullName, setFullName] = useState(session?.user.fullName ?? '');
  const [role, setRole] = useState(session?.user.role ?? '');
  const [organization, setOrganization] = useState(session?.user.organization ?? '');
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [pwaState, setPwaState] = useState(() => getPwaRegistrationState());

  useEffect(() => subscribePwaRegistration(setPwaState), []);

  const handleSaveProfile = (event: React.FormEvent) => {
    event.preventDefault();
    if (!fullName.trim()) return;
    updateProfile({
      fullName: fullName.trim(),
      role: role.trim(),
      organization: organization.trim(),
    });
    setSavedNotice(
      isSupabaseSession
        ? 'Profile updated in Supabase PostgreSQL and local session.'
        : 'Profile changes persisted locally in IndexedDB.'
    );
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        subtitle="Manage your profile, workspace layout density, notification rules, snapshot privacy, and device handoff defaults."
      />

      {savedNotice && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden />
          <span>{savedNotice}</span>
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Settings Navigation */}
        <nav
          aria-label="Settings sections"
          className="flex gap-1 overflow-x-auto lg:col-span-3 lg:flex-col"
        >
          {TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setActiveTab(tab.id);
                setSavedNotice(null);
              }}
              className={`h-10 rounded-lg px-3.5 text-left text-sm font-medium transition-colors whitespace-nowrap ${
                activeTab === tab.id
                  ? 'bg-navy-900 text-white'
                  : 'text-slate-600 hover:bg-slate-200/70 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </nav>

        {/* Active Panel */}
        <div className="rounded-xl border border-slate-200 bg-white p-6 lg:col-span-9">
          {activeTab === 'profile' && (
            <form onSubmit={handleSaveProfile} className="max-w-lg space-y-5">
              <div className="flex items-center gap-4">
                <img
                  src={session?.user.avatarUrl}
                  alt={session?.user.fullName ?? 'User avatar'}
                  referrerPolicy="no-referrer"
                  className="h-14 w-14 rounded-full object-cover bg-slate-200"
                />
                <div>
                  <p className="text-sm font-semibold text-slate-900">{session?.user.fullName}</p>
                  <p className="text-xs text-slate-500">{session?.user.email}</p>
                  <p className="mt-1 font-mono text-[11px] text-slate-500">
                    {isSupabaseSession
                      ? `Supabase Cloud Account · ID ${session?.user.id.slice(0, 8)}...`
                      : 'Isolated Local Demo Account'}
                  </p>
                </div>
              </div>

              <div>
                <label htmlFor="settings-fullname" className="block text-sm font-medium text-slate-800">
                  Full name
                </label>
                <input
                  id="settings-fullname"
                  type="text"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="mt-1.5 h-10 w-full rounded-lg border border-slate-300 px-3.5 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>

              <div>
                <label htmlFor="settings-role" className="block text-sm font-medium text-slate-800">
                  Role
                </label>
                <input
                  id="settings-role"
                  type="text"
                  value={role}
                  onChange={(e) => setRole(e.target.value)}
                  className="mt-1.5 h-10 w-full rounded-lg border border-slate-300 px-3.5 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>

              <div>
                <label htmlFor="settings-org" className="block text-sm font-medium text-slate-800">
                  Organization
                </label>
                <input
                  id="settings-org"
                  type="text"
                  value={organization}
                  onChange={(e) => setOrganization(e.target.value)}
                  className="mt-1.5 h-10 w-full rounded-lg border border-slate-300 px-3.5 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>

              <button
                type="submit"
                className="h-10 rounded-lg bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700"
              >
                Save profile
              </button>
            </form>
          )}

          {activeTab === 'appearance' && (
            <div className="max-w-xl space-y-6">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Workspace Density</h2>
                <p className="mt-1 text-xs text-slate-500">
                  Adjust padding and visual density across dashboard and editor screens.
                </p>
                <div className="mt-3 inline-flex gap-1 rounded-lg bg-slate-100 p-1">
                  {(['comfortable', 'compact'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => {
                        updatePreferences({ density: mode });
                        setSavedNotice(`Workspace density switched to ${mode}.`);
                      }}
                      className={`h-9 rounded-md px-4 text-xs font-medium capitalize transition-colors ${
                        preferences.density === mode
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {mode}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-start justify-between gap-4 border-t border-slate-200 pt-5">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    Collapse navigation sidebar by default
                  </h3>
                  <p className="mt-1 text-xs text-slate-500">
                    Maximize horizontal workspace canvas width on desktop screens.
                  </p>
                </div>
                <input
                  type="checkbox"
                  aria-label="Collapse navigation sidebar by default"
                  checked={preferences.defaultSidebarCollapsed}
                  onChange={(e) => {
                    updatePreferences({ defaultSidebarCollapsed: e.target.checked });
                    setSavedNotice('Sidebar default preference updated.');
                  }}
                  className="mt-1 h-4 w-4 accent-blue-600"
                />
              </div>
            </div>
          )}

          {activeTab === 'notifications' && (
            <div className="max-w-xl divide-y divide-slate-200">
              {[
                {
                  key: 'notifyOnConflicts' as const,
                  title: 'Conflict alerts',
                  detail: 'Highlight workspaces when concurrent edits require manual resolution.',
                },
                {
                  key: 'notifyOnDeviceHandoff' as const,
                  title: 'Device handoff prompts',
                  detail: 'Show confirmation when context is packaged for another device.',
                },
                {
                  key: 'notifyOnPendingSync' as const,
                  title: 'Pending synchronization reminders',
                  detail: 'Display counts of unsynchronized local operations before sign-out.',
                },
              ].map((item) => (
                <label
                  key={item.key}
                  className="flex cursor-pointer items-start justify-between gap-4 py-4 first:pt-0 last:pb-0"
                >
                  <div>
                    <p className="text-sm font-semibold text-slate-900">{item.title}</p>
                    <p className="mt-1 text-xs text-slate-500">{item.detail}</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={preferences[item.key]}
                    onChange={(e) => {
                      updatePreferences({ [item.key]: e.target.checked });
                      setSavedNotice(`${item.title} preference saved.`);
                    }}
                    className="mt-1 h-4 w-4 accent-blue-600"
                  />
                </label>
              ))}
            </div>
          )}

          {activeTab === 'privacy' && (
            <div className="max-w-xl space-y-5">
              <label className="flex cursor-pointer items-start justify-between gap-4">
                <div>
                  <p className="text-sm font-semibold text-slate-900">
                    Exclude credentials &amp; sensitive fields from snapshots
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    Enforces that passwords, tokens, and authentication secrets are never stored in
                    recovery snapshots.
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={preferences.redactSensitiveFieldsInSnapshots}
                  onChange={(e) => {
                    updatePreferences({ redactSensitiveFieldsInSnapshots: e.target.checked });
                    setSavedNotice('Snapshot redaction policy updated.');
                  }}
                  className="mt-1 h-4 w-4 accent-blue-600"
                />
              </label>

              <label className="flex cursor-pointer items-start justify-between gap-4 border-t border-slate-200 pt-5">
                <div>
                  <p className="text-sm font-semibold text-slate-900">
                    Always preserve a pre-restore snapshot
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    Automatically captures your current workspace state before Time-Travel
                    restoration applies an earlier version.
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={preferences.autoSnapshotOnRestore}
                  onChange={(e) => {
                    updatePreferences({ autoSnapshotOnRestore: e.target.checked });
                    setSavedNotice('Pre-restore safeguard preference updated.');
                  }}
                  className="mt-1 h-4 w-4 accent-blue-600"
                />
              </label>

              {isSupabaseSession && migrationCandidates.length > 0 && (
                <div className="border-t border-slate-200 pt-5 space-y-3">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      Local IndexedDB Workspaces Available to Import
                    </h3>
                    <p className="mt-1 text-xs text-slate-500">
                      Explicitly migrate pre-existing local workspaces into your Supabase cloud
                      account while preserving operation IDs and keeping local copies intact.
                    </p>
                  </div>
                  {migrationCandidates.map((cand) => (
                    <div
                      key={cand.sourceOwnerId}
                      className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-3 text-xs"
                    >
                      <div>
                        <p className="font-semibold text-slate-900">
                          {cand.isDemoIdentity ? 'Local Demo Identity' : cand.sourceOwnerId}
                        </p>
                        <p className="text-slate-600">
                          {cand.workspaceCount} workspace(s) · {cand.snapshotCount} snapshot(s) ·{' '}
                          {cand.operationCount} op(s)
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={importingId === cand.sourceOwnerId}
                        onClick={async () => {
                          setImportingId(cand.sourceOwnerId);
                          try {
                            const res = await importLocalWorkspacesToCloud(
                              cand.sourceOwnerId,
                              false
                            );
                            setSavedNotice(
                              res.ok
                                ? `Imported ${res.importedWorkspaces.length} workspace(s) into your Supabase account.`
                                : res.cloudErrors[0] ?? 'Import failed.'
                            );
                          } finally {
                            setImportingId(null);
                          }
                        }}
                        className="h-8 rounded-lg bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap"
                      >
                        {importingId === cand.sourceOwnerId ? 'Importing...' : 'Import to cloud'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === 'devices' && (
            <div className="max-w-xl space-y-5">
              <div>
                <label
                  htmlFor="preferred-handoff-device"
                  className="block text-sm font-medium text-slate-800"
                >
                  Preferred handoff target device
                </label>
                <select
                  id="preferred-handoff-device"
                  value={preferences.preferredHandoffDeviceId}
                  onChange={(e) => {
                    updatePreferences({ preferredHandoffDeviceId: e.target.value });
                    setSavedNotice('Default handoff target updated.');
                  }}
                  className="mt-1.5 h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                >
                  {devices
                    .filter((d) => !d.isCurrentDevice && !d.revoked)
                    .map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name} ({d.os})
                      </option>
                    ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="capture-debounce-select"
                  className="block text-sm font-medium text-slate-800"
                >
                  State capture debounce interval (Local IndexedDB)
                </label>
                <select
                  id="capture-debounce-select"
                  value={preferences.autoCaptureDebounceMs}
                  onChange={(e) => {
                    updatePreferences({ autoCaptureDebounceMs: Number(e.target.value) });
                    setSavedNotice('Capture debounce interval saved.');
                  }}
                  className="mt-1.5 h-10 w-full rounded-lg border border-slate-300 bg-white px-3 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                >
                  <option value={300}>300 ms</option>
                  <option value={600}>600 ms (Recommended)</option>
                  <option value={1000}>1000 ms</option>
                  <option value={1500}>1500 ms</option>
                </select>
              </div>

              <div className="border-t border-slate-200 pt-5 space-y-3">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    Offline App Shell &amp; Installation (PWA)
                  </h3>
                  <p className="mt-1 text-xs text-slate-500">
                    Install CONTINUUM as a standalone desktop or mobile app for immediate offline
                    access. Service worker status:{' '}
                    <span className="font-medium text-slate-700">
                      {pwaState.offlineReady
                        ? 'Cached for offline use'
                        : pwaState.registered
                          ? 'Active & registering cache'
                          : pwaState.supported
                            ? 'Initializing'
                            : 'Browser unsupported'}
                    </span>
                    .
                  </p>
                </div>
                <PWAInstallButton variant="light" />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
