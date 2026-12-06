import React, { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  Activity,
  CloudAlert,
  FolderKanban,
  GitCompareArrows,
  History,
  Laptop,
  Layers,
  LayoutDashboard,
  Loader2,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  WifiOff,
  X,
} from 'lucide-react';
import { AutosaveIndicator } from '../components/common/AutosaveIndicator';
import { ConnectivityStatus } from '../components/common/ConnectivityStatus';
import { LocalMigrationBanner } from '../components/common/LocalMigrationBanner';
import { PWAInstallButton } from '../components/common/PWAInstallButton';
import { useContinuum } from '../stores/ContinuumContext';
import { WorkspaceFormModal } from '../components/workspace/WorkspaceFormModal';

interface NavItem {
  to: string;
  label: string;
  icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  countKey?: 'conflicts' | 'pending';
}

const NAV_ITEMS: NavItem[] = [
  { to: '/dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { to: '/workspaces', label: 'Workspaces', icon: FolderKanban },
  { to: '/devices', label: 'Devices', icon: Laptop },
  { to: '/recovery', label: 'Recovery Center', icon: History },
  { to: '/conflicts', label: 'Conflicts', icon: GitCompareArrows, countKey: 'conflicts' },
  { to: '/sync', label: 'Sync Activity', icon: Activity, countKey: 'pending' },
  { to: '/settings', label: 'Settings', icon: Settings },
];

export const AppShellLayout: React.FC = () => {
  const {
    session,
    workspaces,
    conflicts,
    syncOperations,
    preferences,
    persistence,
    connectivity,
    cloudStatus,
    sidebarCollapsed,
    setSidebarCollapsed,
    recordNavigationRoute,
    refreshCloudState,
    logout,
    createWorkspace,
  } = useContinuum();

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    if (persistence.isHydrated) {
      recordNavigationRoute(location.pathname);
    }
  }, [location.pathname, persistence.isHydrated, recordNavigationRoute]);

  const openConflictsCount = conflicts.filter((c) => c.status === 'open').length;
  const pendingOpsCount = syncOperations.filter(
    (op) =>
      op.status === 'pending_local' ||
      op.status === 'queued' ||
      op.status === 'sending' ||
      op.status === 'retry_required' ||
      op.status === 'failed'
  ).length;

  const breadcrumbs = (() => {
    const path = location.pathname;
    if (path === '/dashboard') return ['CONTINUUM', 'Dashboard'];
    if (path === '/workspaces') return ['CONTINUUM', 'Workspaces'];
    if (path.startsWith('/workspaces/')) {
      const wsId = path.split('/')[2];
      const ws = workspaces.find((w) => w.id === wsId);
      return ['CONTINUUM', 'Workspaces', ws?.name ?? 'Workspace Editor'];
    }
    if (path === '/devices') return ['CONTINUUM', 'Devices'];
    if (path === '/recovery') return ['CONTINUUM', 'Recovery Center'];
    if (path === '/conflicts') return ['CONTINUUM', 'Conflict Resolution'];
    if (path === '/sync') return ['CONTINUUM', 'Synchronization Activity'];
    if (path === '/settings') return ['CONTINUUM', 'Settings'];
    return ['CONTINUUM'];
  })();

  const handleLogout = async () => {
    await logout();
    navigate('/login');
  };

  const renderNavLinks = (collapsed: boolean, onItemClick?: () => void) => (
    <nav aria-label="Primary workspace navigation" className="flex-1 space-y-1 px-3 py-4">
      {NAV_ITEMS.map((item) => {
        const Icon = item.icon;
        const count =
          item.countKey === 'conflicts'
            ? openConflictsCount
            : item.countKey === 'pending'
              ? pendingOpsCount
              : 0;

        return (
          <NavLink
            key={item.to}
            to={item.to}
            onClick={onItemClick}
            title={collapsed ? item.label : undefined}
            className={({ isActive }) =>
              `group flex min-h-10 items-center justify-between rounded-lg px-3 py-2 text-sm font-medium whitespace-nowrap ${
                isActive
                  ? 'bg-navy-800 text-white'
                  : 'text-slate-300 hover:bg-white/5 hover:text-white'
              }`
            }
          >
            <span className="flex items-center gap-3 min-w-0">
              <Icon className="h-4 w-4 shrink-0 text-slate-400 group-hover:text-blue-300" aria-hidden />
              {!collapsed && <span className="truncate">{item.label}</span>}
            </span>
            {!collapsed && count > 0 && (
              <span
                className={`ml-2 font-mono text-xs tabular-nums ${
                  item.countKey === 'conflicts' ? 'text-amber-300' : 'text-slate-400'
                }`}
              >
                {count}
              </span>
            )}
          </NavLink>
        );
      })}
    </nav>
  );

  const densityPadding =
    preferences.density === 'compact' ? 'px-4 py-5 sm:px-6 lg:px-8' : 'px-5 py-7 sm:px-8 lg:px-10';

  return (
    <div className="flex min-h-screen bg-slate-50 text-slate-900">
      {/* Desktop Dark Navy Sidebar */}
      <aside
        className={`sticky top-0 hidden h-screen shrink-0 flex-col bg-navy-900 text-slate-100 lg:flex ${
          sidebarCollapsed ? 'w-[72px]' : 'w-[256px]'
        }`}
      >
        <div className="flex h-16 items-center justify-between border-b border-white/10 px-4">
          <Link
            to="/dashboard"
            className="flex items-center gap-2.5 text-base font-bold tracking-tight text-white whitespace-nowrap overflow-hidden"
          >
            <Layers className="h-5 w-5 shrink-0 text-blue-400" aria-hidden />
            {!sidebarCollapsed && <span>CONTINUUM</span>}
          </Link>
          <button
            type="button"
            onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="flex h-8 w-8 items-center justify-center rounded-md text-slate-400 hover:bg-white/10 hover:text-white"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="h-4 w-4" aria-hidden />
            ) : (
              <PanelLeftClose className="h-4 w-4" aria-hidden />
            )}
          </button>
        </div>

        <div className="flex-1 overflow-y-auto">{renderNavLinks(sidebarCollapsed)}</div>

        <div className="border-t border-white/10 p-3 space-y-2.5">
          {!sidebarCollapsed && <PWAInstallButton variant="sidebar" />}
          {!sidebarCollapsed && (
            <p className="px-2 text-xs leading-relaxed text-slate-400">
              {session?.mode === 'supabase'
                ? 'Supabase Cloud · RLS Active'
                : 'Demo Mode · Local IndexedDB'}
            </p>
          )}
          <div className="flex items-center justify-between gap-2 rounded-lg bg-navy-800/70 px-2.5 py-2">
            <Link
              to="/settings"
              className="flex min-w-0 items-center gap-2.5 hover:opacity-90"
            >
              <img
                src={session?.user.avatarUrl}
                alt={session?.user.fullName ?? 'User avatar'}
                referrerPolicy="no-referrer"
                className="h-8 w-8 shrink-0 rounded-full object-cover bg-navy-700"
              />
              {!sidebarCollapsed && (
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-white">
                    {session?.user.fullName}
                  </p>
                  <p className="truncate text-xs text-slate-400">{session?.user.organization}</p>
                </div>
              )}
            </Link>
            {!sidebarCollapsed && (
              <button
                type="button"
                onClick={handleLogout}
                aria-label="Sign out"
                title="Sign out"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <LogOut className="h-4 w-4" aria-hidden />
              </button>
            )}
          </div>
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-50 flex lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Mobile navigation menu"
        >
          <div
            className="fixed inset-0 bg-slate-950/60"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-10 flex w-72 max-w-[85vw] flex-col bg-navy-900 text-slate-100 shadow-2xl">
            <div className="flex h-16 items-center justify-between border-b border-white/10 px-4">
              <Link
                to="/dashboard"
                onClick={() => setMobileMenuOpen(false)}
                className="flex items-center gap-2.5 text-base font-bold tracking-tight text-white"
              >
                <Layers className="h-5 w-5 text-blue-400" aria-hidden />
                <span>CONTINUUM</span>
              </Link>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Close navigation menu"
                className="flex h-11 w-11 items-center justify-center rounded-lg text-slate-300 hover:bg-white/10 hover:text-white"
              >
                <X className="h-5 w-5" aria-hidden />
              </button>
            </div>
            {renderNavLinks(false, () => setMobileMenuOpen(false))}
            <div className="border-t border-white/10 p-4 space-y-3">
              <PWAInstallButton variant="sidebar" />
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <img
                    src={session?.user.avatarUrl}
                    alt={session?.user.fullName ?? 'User avatar'}
                    referrerPolicy="no-referrer"
                    className="h-9 w-9 shrink-0 rounded-full object-cover"
                  />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-white">
                      {session?.user.fullName}
                    </p>
                    <p className="truncate text-xs text-slate-400">{session?.user.email}</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    handleLogout();
                  }}
                  aria-label="Sign out"
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-slate-300 hover:bg-white/10 hover:text-white"
                >
                  <LogOut className="h-4 w-4" aria-hidden />
                </button>
              </div>
            </div>
          </aside>
        </div>
      )}

      {/* Main Workspace Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Bar Contract: Breadcrumbs left + Status & 1 Primary Action right */}
        <header className="sticky top-0 z-30 flex h-16 items-center justify-between gap-4 border-b border-slate-200 bg-white px-4 sm:px-6 lg:px-8">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="flex h-11 w-11 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 hover:text-slate-900 lg:hidden"
            >
              <Menu className="h-5 w-5" aria-hidden />
            </button>
            <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-2 text-sm">
              {breadcrumbs.map((crumb, idx) => (
                <React.Fragment key={`${crumb}-${idx}`}>
                  {idx > 0 && (
                    <span className="hidden text-slate-300 sm:inline" aria-hidden>
                      /
                    </span>
                  )}
                  <span
                    className={
                      idx === breadcrumbs.length - 1
                        ? 'truncate font-semibold text-slate-900'
                        : 'hidden truncate text-slate-500 sm:inline'
                    }
                  >
                    {crumb}
                  </span>
                </React.Fragment>
              ))}
            </nav>
          </div>

          <div className="flex items-center gap-4 shrink-0">
            <div className="hidden sm:flex items-center gap-3.5">
              <ConnectivityStatus />
              <span className="hidden md:inline h-3.5 w-px bg-slate-200" aria-hidden />
              <div className="hidden md:flex items-center">
                <AutosaveIndicator />
              </div>
            </div>
            <button
              type="button"
              onClick={() => setCreateModalOpen(true)}
              className="inline-flex h-10 items-center gap-2 rounded-lg bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 whitespace-nowrap shrink-0"
            >
              <Plus className="h-4 w-4" aria-hidden />
              <span>New Workspace</span>
            </button>
          </div>
        </header>

        {/* Non-intrusive Offline Banner */}
        {!connectivity.browserOnline && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center justify-between gap-3 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-950 sm:px-6 lg:px-8"
          >
            <span className="flex items-center gap-2 font-medium">
              <WifiOff className="h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden />
              <span>
                Offline mode active — all workspace edits, notes, tasks, and workflow steps are saved
                locally in IndexedDB and queued for synchronization.
              </span>
            </span>
            <Link
              to="/sync"
              className="shrink-0 font-semibold text-amber-900 underline hover:text-amber-950 whitespace-nowrap"
            >
              View queue ({pendingOpsCount})
            </Link>
          </div>
        )}

        {/* Non-intrusive Cloud Status / Schema Setup / Revoked Device Notice */}
        {connectivity.browserOnline &&
          session?.mode === 'supabase' &&
          (cloudStatus.currentDeviceRevoked || cloudStatus.errorMessage) && (
            <div
              role="status"
              aria-live="polite"
              className={`flex items-center justify-between gap-3 border-b px-4 py-2 text-xs sm:px-6 lg:px-8 ${
                cloudStatus.currentDeviceRevoked
                  ? 'border-red-200 bg-red-50 text-red-950'
                  : 'border-amber-200 bg-amber-50 text-amber-950'
              }`}
            >
              <span className="flex items-center gap-2 font-medium min-w-0">
                <CloudAlert
                  className={`h-3.5 w-3.5 shrink-0 ${
                    cloudStatus.currentDeviceRevoked ? 'text-red-700' : 'text-amber-700'
                  }`}
                  aria-hidden
                />
                <span className="truncate">{cloudStatus.errorMessage}</span>
              </span>
              <button
                type="button"
                onClick={() => void refreshCloudState()}
                className="shrink-0 font-semibold underline whitespace-nowrap"
              >
                Retry check
              </button>
            </div>
          )}

        {/* Explicit Opt-in Local-to-Cloud Identity Migration Banner */}
        <LocalMigrationBanner />

        <main className={`mx-auto w-full max-w-[1280px] flex-1 ${densityPadding}`}>
          {!persistence.isHydrated ? (
            <div
              role="status"
              aria-live="polite"
              className="flex flex-col items-center justify-center rounded-xl border border-slate-200 bg-white px-6 py-20 text-center"
            >
              <Loader2 className="h-6 w-6 animate-spin text-blue-600" aria-hidden />
              <p className="mt-3 text-sm font-semibold text-slate-900">
                Loading saved workspace
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Hydrating your local IndexedDB workspaces, UI filters, and workflow progress...
              </p>
            </div>
          ) : (
            <Outlet />
          )}
        </main>
      </div>

      <WorkspaceFormModal
        open={createModalOpen}
        mode="create"
        onClose={() => setCreateModalOpen(false)}
        onSubmit={(values) => {
          const created = createWorkspace(values);
          setCreateModalOpen(false);
          navigate(`/workspaces/${created.id}`);
        }}
      />
    </div>
  );
};
