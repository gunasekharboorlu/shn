import type { SyncOperationRecord } from '../types/continuum';

/**
 * Synchronization Engine Contract
 *
 * Milestone 2: Durable local operation log persisted in Dexie `continuum_local.operations`
 *              with unique operation IDs, base versions, payloads, and monotonic local sequence
 *              numbers. Does NOT perform cloud/network sync yet.
 * Milestone 3: PWA offline shell + background retry queue.
 * Milestone 5: Real push/pull idempotent Supabase synchronization with acknowledgements.
 */
export interface SyncEngineCapabilities {
  cloudSyncEnabled: boolean;
  durableOfflineQueueEnabled: boolean;
  queueProcessorReady: boolean;
  realtimeChannelConnected: boolean;
}

export const SYNC_ENGINE_STATUS: SyncEngineCapabilities = {
  cloudSyncEnabled: true,
  durableOfflineQueueEnabled: true,
  queueProcessorReady: true,
  realtimeChannelConnected: false,
};

export interface BuildLocalOperationParams {
  workspaceId: string;
  workspaceName: string;
  deviceId: string;
  deviceName: string;
  userId?: string;
  actionType: SyncOperationRecord['actionType'];
  summary: string;
  payload?: Record<string, unknown>;
  baseVersion?: number;
  localSequence?: number;
  version: number;
  nowIso: string;
}

export function buildLocalOperation(params: BuildLocalOperationParams): SyncOperationRecord {
  const randomSuffix = Math.random().toString(36).slice(2, 8);
  const seq = params.localSequence ?? 1;
  const baseVer =
    typeof params.baseVersion === 'number'
      ? params.baseVersion
      : Math.max(0, params.version - 1);

  return {
    operationId: `op-${Date.now().toString(36)}-${seq}-${randomSuffix}`,
    ownerId: params.userId,
    userId: params.userId,
    workspaceId: params.workspaceId,
    workspaceName: params.workspaceName,
    deviceId: params.deviceId,
    deviceName: params.deviceName,
    actionType: params.actionType,
    summary: params.summary,
    payload: params.payload ?? {},
    baseVersion: baseVer,
    localSequence: seq,
    status: 'pending_local',
    version: params.version,
    timestamp: params.nowIso,
    createdAt: params.nowIso,
    retryCount: 0,
    nextRetryAt: null,
    lastAttemptAt: null,
    lastError: null,
    acknowledgedAt: null,
    idempotencyKey: `idem-${params.workspaceId}-v${params.version}-s${seq}-${randomSuffix}`,
  };
}

/** Backwards-compatible alias for Milestone 1 callers */
export const buildDemoOperation = buildLocalOperation;
