import type {
  BidirectionalSyncState,
  QueueProcessorSummary,
  SyncLifecycleStatus,
} from '../types/continuum';
import type {
  OperationQueueProcessor,
  QueueProcessReport,
} from './operationQueueProcessor';
import type { PullSyncReport, SyncPullService } from './syncPullService';

export interface BidirectionalSyncCycleReport {
  push: QueueProcessReport | null;
  pull: PullSyncReport | null;
  syncedAt: string | null;
  hadError: boolean;
  errorMessage: string | null;
}

/**
 * Computes the honest user-facing SyncLifecycleStatus for Phase 7 UI indicators:
 * - `conflict_detected`: Any open conflict or conflicted operation exists.
 * - `syncing`: Push or pull actively in flight.
 * - `waiting_for_connection`: Browser is offline with pending operations (or waiting on reconnect).
 * - `sync_failed`: Failed / retry_required operations or explicit push/pull error while online.
 * - `local_saved`: Pending operations durably saved locally in IndexedDB (not yet server-acknowledged).
 * - `synced`: Authenticated Supabase session with 0 pending ops, 0 open conflicts, and real server sync timestamp.
 * - `idle`: Before initialization or in Demo Mode with nothing pending.
 */
export function deriveSyncLifecycleStatus(params: {
  sessionMode: 'demo-local' | 'supabase' | null;
  browserOnline: boolean;
  isPushing: boolean;
  isPulling: boolean;
  rpcReady: boolean;
  currentDeviceRevoked: boolean;
  queueSummary: QueueProcessorSummary;
  openConflictsCount: number;
  lastSyncedAt: string | null;
  lastError: string | null;
}): SyncLifecycleStatus {
  if (!params.sessionMode) return 'idle';

  const totalConflicts = Math.max(
    params.openConflictsCount,
    params.queueSummary.conflictCount
  );
  if (totalConflicts > 0) {
    return 'conflict_detected';
  }

  if (params.isPushing || params.isPulling || params.queueSummary.isProcessing) {
    return 'syncing';
  }

  if (!params.browserOnline) {
    return 'waiting_for_connection';
  }

  if (params.sessionMode === 'demo-local') {
    return 'local_saved';
  }

  if (params.currentDeviceRevoked) {
    return 'sync_failed';
  }

  if (
    params.queueSummary.retryRequiredCount > 0 ||
    (params.lastError && !params.rpcReady) ||
    Boolean(params.lastError)
  ) {
    return 'sync_failed';
  }

  if (params.queueSummary.pendingCount > 0) {
    return 'local_saved';
  }

  if (params.lastSyncedAt) {
    return 'synced';
  }

  return 'local_saved';
}

export function buildInitialBidirectionalSyncState(): BidirectionalSyncState {
  return {
    status: 'idle',
    isPushing: false,
    isPulling: false,
    realtimeConnected: false,
    lastSyncedAt: null,
    lastPullAt: null,
    lastServerCursor: 0,
    lastError: null,
    pendingOperationsCount: 0,
    openConflictsCount: 0,
  };
}

/**
 * Unified Bidirectional Synchronization Coordinator (Milestone 5)
 *
 * Orchestrates:
 * 1. Push pending local operations via `OperationQueueProcessor` (`continuum_push_operation`).
 * 2. Pull authoritative remote changes via `SyncPullService` (`continuum_pull_sync_changes` + `continuum_commit_sync_cursor`).
 * 3. Single-flight lock so concurrent triggers (e.g. reconnect + realtime + manual click) coalesce safely.
 * 4. Guarantees we NEVER mark operations synced or advance cursors before real server/IndexedDB confirmation.
 */
export class BidirectionalSyncCoordinator {
  private readonly queueProcessor: OperationQueueProcessor;
  private readonly pullService: SyncPullService;
  private inFlightPromise: Promise<BidirectionalSyncCycleReport> | null = null;
  private followUpRequested = false;

  constructor(queueProcessor: OperationQueueProcessor, pullService: SyncPullService) {
    this.queueProcessor = queueProcessor;
    this.pullService = pullService;
  }

  async runSyncCycle(input: {
    ownerId: string;
    deviceId: string;
    browserOnline: boolean;
    ignoreBackoff?: boolean;
    skipPush?: boolean;
    skipPull?: boolean;
    onStateChange?: (patch: {
      isPushing?: boolean;
      isPulling?: boolean;
    }) => void;
    onCycleComplete?: (report: BidirectionalSyncCycleReport) => Promise<void> | void;
  }): Promise<BidirectionalSyncCycleReport> {
    if (this.inFlightPromise) {
      this.followUpRequested = true;
      return this.inFlightPromise;
    }

    const execute = async (): Promise<BidirectionalSyncCycleReport> => {
      let pushReport: QueueProcessReport | null = null;
      let pullReport: PullSyncReport | null = null;
      let syncedAt: string | null = null;
      let errorMessage: string | null = null;

      try {
        // Phase A: Push pending local outbox operations first (FIFO per workspace)
        if (!input.skipPush) {
          input.onStateChange?.({ isPushing: true });
          pushReport = await this.queueProcessor.processOutbox(input.ownerId, {
            browserOnline: input.browserOnline,
            ignoreBackoff: input.ignoreBackoff,
          });
          input.onStateChange?.({ isPushing: false });

          if (pushReport.lastAcknowledgedAt) {
            syncedAt = pushReport.lastAcknowledgedAt;
          }
          if (pushReport.lastError) {
            errorMessage = pushReport.lastError;
          }
        }

        // Phase B: Pull authoritative remote operations/workspaces/conflicts since local cursor
        const shouldSkipPullDueToRejection =
          pushReport?.rejectionCode === 'DEVICE_REVOKED' ||
          pushReport?.rejectionCode === 'RPC_NOT_DEPLOYED' ||
          pushReport?.rejectionCode === 'UNAUTHENTICATED';

        if (!input.skipPull && !shouldSkipPullDueToRejection) {
          input.onStateChange?.({ isPulling: true });
          pullReport = await this.pullService.pullRemoteChanges({
            ownerId: input.ownerId,
            deviceId: input.deviceId,
            browserOnline: input.browserOnline,
          });
          input.onStateChange?.({ isPulling: false });

          if (pullReport.ok && pullReport.syncedAt) {
            syncedAt = pullReport.syncedAt;
          }
          if (!pullReport.ok && pullReport.error) {
            errorMessage = pullReport.error;
          }
        }
      } finally {
        input.onStateChange?.({ isPushing: false, isPulling: false });
      }

      const report: BidirectionalSyncCycleReport = {
        push: pushReport,
        pull: pullReport,
        syncedAt,
        hadError: Boolean(errorMessage),
        errorMessage,
      };

      await input.onCycleComplete?.(report);
      return report;
    };

    this.inFlightPromise = execute();
    try {
      const result = await this.inFlightPromise;
      return result;
    } finally {
      this.inFlightPromise = null;
      if (this.followUpRequested && input.browserOnline) {
        this.followUpRequested = false;
        void this.runSyncCycle({ ...input, ignoreBackoff: false });
      }
    }
  }
}
