import type {
  SyncConflict,
  SyncOperationRecord,
  WorkspaceRecord,
} from '../types/continuum';

export type SyncTransportResult =
  | {
      outcome: 'acknowledged';
      serverVersion: number;
      serverSequence?: number;
      acknowledgedAt: string;
      duplicate?: boolean;
      workspace?: WorkspaceRecord | null;
    }
  | {
      outcome: 'conflict';
      reason: string;
      remoteVersion?: number;
      conflictId?: string;
      conflictRecord?: SyncConflict | null;
      remoteWorkspace?: WorkspaceRecord | null;
    }
  | {
      outcome: 'rejected';
      code:
        | 'DEVICE_REVOKED'
        | 'DEVICE_NOT_REGISTERED'
        | 'WORKSPACE_NOT_FOUND'
        | 'UNAUTHENTICATED'
        | 'RPC_NOT_DEPLOYED'
        | 'INVALID_OPERATION';
      reason: string;
    }
  | {
      outcome: 'transient_error';
      reason: string;
      retryAfterMs?: number;
    }
  | {
      outcome: 'not_configured';
      reason: string;
    };

/**
 * Synchronization Transport Contract
 *
 * Milestone 3: Uses `NotConfiguredSyncTransport` so operations remain safely queued
 *              in IndexedDB (`continuum_local.operations`) without simulating cloud acks.
 * Milestone 5: Implemented by `SupabaseSyncTransport` sending idempotent mutations
 *              via transactional PostgreSQL RPC `continuum_push_operation` and
 *              returning real server acknowledgements, duplicates, or durable conflicts.
 */
export interface SyncTransport {
  readonly mode: 'not-configured' | 'supabase' | 'test-mock';
  isConfigured(): boolean;
  sendOperation(operation: SyncOperationRecord): Promise<SyncTransportResult>;
}

/**
 * Default transport for local-only / Demo Mode: explicitly unconfigured.
 * NEVER simulates successful cloud synchronization or marks operations acknowledged.
 */
export class NotConfiguredSyncTransport implements SyncTransport {
  readonly mode = 'not-configured' as const;

  isConfigured(): boolean {
    return false;
  }

  async sendOperation(_operation: SyncOperationRecord): Promise<SyncTransportResult> {
    return {
      outcome: 'not_configured',
      reason:
        'Cloud synchronization is disabled in Local Demo Mode. Operations remain safely queued locally in IndexedDB.',
    };
  }
}

export const defaultSyncTransport: SyncTransport = new NotConfiguredSyncTransport();
