export interface PwaRegistrationState {
  supported: boolean;
  registered: boolean;
  offlineReady: boolean;
  needRefresh: boolean;
  scope: string | null;
  error: string | null;
}

type PwaListener = (state: PwaRegistrationState) => void;

let currentState: PwaRegistrationState = {
  supported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
  registered: false,
  offlineReady: false,
  needRefresh: false,
  scope: null,
  error: null,
};

let updateSwFn: ((reloadPage?: boolean) => Promise<void>) | null = null;
let initialized = false;
const listeners = new Set<PwaListener>();

function emit(patch: Partial<PwaRegistrationState>): void {
  currentState = { ...currentState, ...patch };
  for (const listener of listeners) {
    listener(currentState);
  }
}

export function getPwaRegistrationState(): PwaRegistrationState {
  return currentState;
}

export function subscribePwaRegistration(listener: PwaListener): () => void {
  listeners.add(listener);
  listener(currentState);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Registers the CONTINUUM service worker once via `virtual:pwa-register` (`registerType: 'autoUpdate'`).
 * Uses a browser-guarded dynamic import so Node unit tests never fail resolving Vite virtual modules.
 */
export function registerContinuumPwa(): void {
  if (initialized) return;
  initialized = true;

  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    emit({ supported: false, registered: false });
    return;
  }

  void import('virtual:pwa-register')
    .then(({ registerSW }) => {
      updateSwFn = registerSW({
        immediate: true,
        onRegisteredSW(_swUrl, registration) {
          emit({
            supported: true,
            registered: true,
            scope: registration?.scope ?? '/',
            error: null,
          });
        },
        onOfflineReady() {
          emit({
            supported: true,
            registered: true,
            offlineReady: true,
            error: null,
          });
        },
        onNeedRefresh() {
          emit({
            needRefresh: true,
          });
        },
        onRegisterError(err) {
          emit({
            registered: false,
            error: err instanceof Error ? err.message : 'Service worker registration failed.',
          });
        },
      });
    })
    .catch((err) => {
      emit({
        registered: false,
        error: err instanceof Error ? err.message : 'Service worker registration error.',
      });
    });
}

export async function applyPendingPwaUpdate(): Promise<void> {
  if (updateSwFn) {
    await updateSwFn(true);
  }
}

/**
 * Optional Background Sync enhancement (gracefully no-ops where unsupported).
 * CONTINUUM NEVER depends exclusively on Background Sync; visibilitychange and
 * online events remain the primary resumption triggers.
 */
export async function requestOptionalBackgroundSync(
  tag = 'continuum-outbox-sync'
): Promise<boolean> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return false;
  }
  try {
    const registration = await navigator.serviceWorker.ready;
    const syncManager = (
      registration as ServiceWorkerRegistration & {
        sync?: { register: (t: string) => Promise<void> };
      }
    ).sync;
    if (syncManager && typeof syncManager.register === 'function') {
      await syncManager.register(tag);
      return true;
    }
  } catch {
    // Background Sync unsupported or denied; lifecycle listeners handle resumption
  }
  return false;
}
