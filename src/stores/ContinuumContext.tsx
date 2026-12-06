import React, { useEffect } from 'react';
import { registerContinuumPwa } from '../pwa/registerPwa';
import { authService } from '../services/authService';
import { connectivityService } from '../services/connectivityService';
import { realtimeSyncService } from '../sync/realtimeSyncService';
import { useContinuumStore, type ContinuumStoreState } from './useContinuumStore';

/**
 * ContinuumProvider
 *
 * Manages PWA registration, connectivity monitoring, real Supabase Auth session
 * restoration (including Google OAuth redirect & popup handoff), visibility flush,
 * and Realtime cleanup.
 */
export const ContinuumProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  useEffect(() => {
    registerContinuumPwa();
    connectivityService.start();
    void useContinuumStore.getState().initializeApp();

    const unsubscribeAuth = authService.onAuthStateChange((event, sbSession) => {
      const current = useContinuumStore.getState();
      if (event === 'SIGNED_OUT' && current.session?.mode === 'supabase') {
        void current.handleCloudSessionExpired();
      } else if (event === 'SIGNED_IN' && sbSession?.user) {
        if (!current.session || current.session.user.id !== sbSession.user.id) {
          void current.completeOAuthSignIn();
        }
      } else if (
        event === 'TOKEN_REFRESHED' &&
        sbSession?.user &&
        current.session?.mode === 'supabase'
      ) {
        void current.syncNow();
      }
    });

    // Complete sign-in seamlessly when Google OAuth finishes inside a popup window
    const handleOAuthMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.data && typeof event.data === 'object' && event.data.type === 'CONTINUUM_GOOGLE_AUTH_SUCCESS') {
        void useContinuumStore.getState().completeOAuthSignIn();
      }
    };

    // Also detect Supabase auth session written by popup via localStorage storage event
    const handleStorage = (event: StorageEvent) => {
      if (event.key === 'continuum.supabase.auth.token' && event.newValue) {
        const current = useContinuumStore.getState();
        if (!current.session) {
          void current.completeOAuthSignIn();
        }
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        void useContinuumStore.getState().flushPendingWrites();
      } else if (document.visibilityState === 'visible') {
        void useContinuumStore.getState().checkConnectivity();
      }
    };

    const handlePageHide = () => {
      void useContinuumStore.getState().flushPendingWrites();
    };

    window.addEventListener('message', handleOAuthMessage);
    window.addEventListener('storage', handleStorage);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      unsubscribeAuth();
      window.removeEventListener('message', handleOAuthMessage);
      window.removeEventListener('storage', handleStorage);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      realtimeSyncService.stop();
      connectivityService.stop();
    };
  }, []);

  return <>{children}</>;
};

/**
 * Public store hook.
 */
export function useContinuum(): ContinuumStoreState {
  return useContinuumStore();
}
