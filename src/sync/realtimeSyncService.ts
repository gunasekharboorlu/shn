import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseClient } from '../services/supabaseClient';

export interface RealtimeSyncSubscriptionOptions {
  userId: string;
  deviceId: string;
  onRemoteChangeSignal: (meta: { table: string; eventType: string }) => void;
  onConnectionChange?: (connected: boolean) => void;
  debounceMs?: number;
  clientOverride?: SupabaseClient;
}

/**
 * Supabase Realtime Sync Notification Listener (Milestone 5 — Phase 4)
 *
 * Subscribes to `postgres_changes` on `workspace_operations`, `workspaces`, and
 * `sync_conflicts` scoped strictly to `user_id=eq.${userId}`.
 *
 * Architecture invariant:
 * - Realtime events are treated strictly as low-latency NOTIFICATIONS.
 * - They NEVER overwrite local state directly with realtime payloads.
 * - Instead, they debounce and trigger an authoritative cursor-based pull from PostgreSQL.
 */
export class RealtimeSyncService {
  private channel: RealtimeChannel | null = null;
  private activeUserId: string | null = null;
  private connected = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private clientRef: SupabaseClient | null = null;

  isConnected(): boolean {
    return this.connected;
  }

  start(options: RealtimeSyncSubscriptionOptions): void {
    const client = options.clientOverride ?? getSupabaseClient();
    if (!client || !options.userId) return;

    // Avoid duplicate channel subscriptions for the same user
    if (this.channel && this.activeUserId === options.userId) {
      return;
    }

    this.stop();

    this.clientRef = client;
    this.activeUserId = options.userId;
    const debounceMs = options.debounceMs ?? 250;

    const schedulePull = (table: string, eventType: string, payloadDeviceId?: string) => {
      // Skip self-echo notifications from this exact device if the payload carries device_id
      if (payloadDeviceId && payloadDeviceId === options.deviceId) {
        return;
      }

      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
      }
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        options.onRemoteChangeSignal({ table, eventType });
      }, debounceMs);
    };

    const channelName = `continuum-sync-${options.userId}`;
    const channel = client
      .channel(channelName)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'workspace_operations',
          filter: `user_id=eq.${options.userId}`,
        },
        (payload) => {
          const rec = (payload.new ?? payload.old ?? {}) as Record<string, unknown>;
          schedulePull(
            'workspace_operations',
            payload.eventType,
            typeof rec.device_id === 'string' ? rec.device_id : undefined
          );
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'workspaces',
          filter: `user_id=eq.${options.userId}`,
        },
        (payload) => {
          const rec = (payload.new ?? payload.old ?? {}) as Record<string, unknown>;
          schedulePull(
            'workspaces',
            payload.eventType,
            typeof rec.last_active_device_id === 'string'
              ? rec.last_active_device_id
              : undefined
          );
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'sync_conflicts',
          filter: `user_id=eq.${options.userId}`,
        },
        (payload) => {
          schedulePull('sync_conflicts', payload.eventType);
        }
      )
      .subscribe((status) => {
        const isSub = status === 'SUBSCRIBED';
        this.connected = isSub;
        options.onConnectionChange?.(isSub);
      });

    this.channel = channel;
  }

  stop(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.channel && this.clientRef) {
      void this.clientRef.removeChannel(this.channel);
    }
    this.channel = null;
    this.clientRef = null;
    this.activeUserId = null;
    this.connected = false;
  }
}

export const realtimeSyncService = new RealtimeSyncService();
