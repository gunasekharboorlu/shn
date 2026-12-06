import {
  defaultCloudWorkspaceRepository,
  type ServerPushRpcResult,
  type SupabaseWorkspaceRepository,
} from '../database/supabaseRepository';
import type { SyncOperationRecord } from '../types/continuum';
import type { SyncTransport, SyncTransportResult } from './syncTransport';

export interface SupabasePushAdapter {
  pushOperationRpc(
    operation: SyncOperationRecord,
    activeDeviceId: string
  ): Promise<ServerPushRpcResult>;
}

/**
 * Real Supabase Bidirectional Push Transport (Milestone 5)
 *
 * Calls the transactional PostgreSQL RPC `public.continuum_push_operation`:
 * - Enforces active Supabase Auth session (`auth.uid()`).
 * - Validates workspace & device ownership + non-revoked device status.
 * - Enforces idempotent `operation_id` deduplication (`accepted` / `duplicate`).
 * - Validates optimistic `base_version` and records durable `sync_conflicts` on mismatch.
 * - NEVER fabricates or simulates server acknowledgements.
 */
export class SupabaseSyncTransport implements SyncTransport {
  readonly mode = 'supabase' as const;
  private readonly adapter: SupabasePushAdapter;
  private readonly getActiveDeviceId: () => string;

  constructor(
    getActiveDeviceId: () => string,
    adapter: SupabasePushAdapter = defaultCloudWorkspaceRepository
  ) {
    this.getActiveDeviceId = getActiveDeviceId;
    this.adapter = adapter;
  }

  isConfigured(): boolean {
    return Boolean(this.getActiveDeviceId());
  }

  async sendOperation(operation: SyncOperationRecord): Promise<SyncTransportResult> {
    const deviceId = this.getActiveDeviceId() || operation.deviceId;
    if (!deviceId) {
      return {
        outcome: 'rejected',
        code: 'DEVICE_NOT_REGISTERED',
        reason: 'No active registered device UUID is available for synchronization.',
      };
    }

    try {
      const response = await this.adapter.pushOperationRpc(operation, deviceId);

      if (response.status === 'accepted' || response.status === 'duplicate') {
        return {
          outcome: 'acknowledged',
          serverVersion: response.serverVersion ?? operation.version,
          serverSequence: response.serverSequence,
          acknowledgedAt: response.acknowledgedAt ?? new Date().toISOString(),
          duplicate: response.status === 'duplicate',
          workspace: response.workspace ?? null,
        };
      }

      if (response.status === 'conflict') {
        return {
          outcome: 'conflict',
          reason:
            response.reason ??
            'Version conflict detected: workspace was updated on another device.',
          remoteVersion: response.remoteVersion,
          conflictId: response.conflictId,
          conflictRecord: response.conflict ?? null,
          remoteWorkspace: response.workspace ?? null,
        };
      }

      return {
        outcome: 'rejected',
        code: response.code ?? 'INVALID_OPERATION',
        reason: response.reason ?? 'Server rejected operation.',
      };
    } catch (err) {
      return {
        outcome: 'transient_error',
        reason:
          err instanceof Error
            ? err.message
            : 'Network error while pushing operation to Supabase.',
      };
    }
  }
}

export function createSupabaseSyncTransport(
  getActiveDeviceId: () => string,
  cloudRepository: SupabaseWorkspaceRepository = defaultCloudWorkspaceRepository
): SupabaseSyncTransport {
  return new SupabaseSyncTransport(getActiveDeviceId, cloudRepository);
}
