import type { BackendAvailabilityStatus, ConnectivityState } from '../types/continuum';

export type BackendHealthProbe = () => Promise<BackendAvailabilityStatus>;
type ConnectivityListener = (state: ConnectivityState) => void;

/**
 * Centralized Connectivity Service
 *
 * Strictly separates browser-reported connectivity (`navigator.onLine` + window
 * `online`/`offline` events) from actual cloud backend reachability (`backendStatus`).
 * Never assumes `navigator.onLine === true` proves Supabase is configured or reachable.
 */
export class ConnectivityService {
  private state: ConnectivityState;
  private listeners = new Set<ConnectivityListener>();
  private backendProbe: BackendHealthProbe | null = null;
  private started = false;
  private cleanupFns: Array<() => void> = [];

  constructor(initialOnline?: boolean) {
    const online =
      typeof initialOnline === 'boolean'
        ? initialOnline
        : typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
          ? navigator.onLine
          : true;
    const nowIso = new Date().toISOString();
    this.state = {
      browserOnline: online,
      backendStatus: 'not_configured',
      lastCheckedAt: nowIso,
      lastOnlineAt: online ? nowIso : null,
      lastOfflineAt: online ? null : nowIso,
    };
  }

  getState(): ConnectivityState {
    return this.state;
  }

  setBackendProbe(probe: BackendHealthProbe | null): void {
    this.backendProbe = probe;
    if (!probe) {
      this.updateState({ backendStatus: 'not_configured' });
    }
  }

  subscribe(listener: ConnectivityListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private updateState(patch: Partial<ConnectivityState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  /**
   * Starts listening to browser `online`, `offline`, `visibilitychange`, and `focus` events.
   */
  start(): void {
    if (this.started || typeof window === 'undefined') return;
    this.started = true;

    const onOnline = () => {
      this.handleBrowserConnectivityChange(true);
      void this.recheckConnectivity();
    };
    const onOffline = () => {
      this.handleBrowserConnectivityChange(false);
    };
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void this.recheckConnectivity();
      }
    };
    const onFocus = () => {
      void this.recheckConnectivity();
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('focus', onFocus);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }

    this.cleanupFns = [
      () => window.removeEventListener('online', onOnline),
      () => window.removeEventListener('offline', onOffline),
      () => window.removeEventListener('focus', onFocus),
      () => {
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onVisibility);
        }
      },
    ];
  }

  stop(): void {
    for (const fn of this.cleanupFns) {
      fn();
    }
    this.cleanupFns = [];
    this.started = false;
  }

  /**
   * Deterministic entry point used by browser events and unit tests.
   */
  handleBrowserConnectivityChange(online: boolean): void {
    const nowIso = new Date().toISOString();
    this.updateState({
      browserOnline: online,
      backendStatus: online
        ? this.backendProbe
          ? this.state.backendStatus
          : 'not_configured'
        : this.backendProbe
          ? 'unreachable'
          : 'not_configured',
      lastCheckedAt: nowIso,
      lastOnlineAt: online ? nowIso : this.state.lastOnlineAt,
      lastOfflineAt: online ? this.state.lastOfflineAt : nowIso,
    });
  }

  /**
   * Safely rechecks browser status and (if configured in a future milestone) backend reachability.
   * Never reports `reachable` without an explicit configured backend probe succeeding.
   */
  async recheckConnectivity(): Promise<ConnectivityState> {
    const nowIso = new Date().toISOString();
    const browserOnline =
      typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
        ? navigator.onLine
        : this.state.browserOnline;

    if (!browserOnline) {
      this.updateState({
        browserOnline: false,
        backendStatus: this.backendProbe ? 'unreachable' : 'not_configured',
        lastCheckedAt: nowIso,
        lastOfflineAt: this.state.lastOfflineAt ?? nowIso,
      });
      return this.state;
    }

    if (!this.backendProbe) {
      this.updateState({
        browserOnline: true,
        backendStatus: 'not_configured',
        lastCheckedAt: nowIso,
        lastOnlineAt: nowIso,
      });
      return this.state;
    }

    this.updateState({
      browserOnline: true,
      backendStatus: 'checking',
      lastCheckedAt: nowIso,
    });

    try {
      const result = await this.backendProbe();
      this.updateState({
        browserOnline: true,
        backendStatus: result,
        lastCheckedAt: new Date().toISOString(),
        lastOnlineAt: new Date().toISOString(),
      });
    } catch {
      this.updateState({
        browserOnline: true,
        backendStatus: 'unreachable',
        lastCheckedAt: new Date().toISOString(),
      });
    }

    return this.state;
  }
}

export const connectivityService = new ConnectivityService();
