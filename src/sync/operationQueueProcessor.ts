import type { WorkspaceRepository } from '../database/repository';
import { defaultWorkspaceRepository } from '../database/dexieRepository';
import { requestOptionalBackgroundSync } from '../pwa/registerPwa';
import type {
  QueueProcessorSummary,
  SyncConflict,
  SyncOperationRecord,
  WorkspaceRecord,
} from '../types/continuum';
import { defaultSyncTransport, type SyncTransport } from './syncTransport';

export interface QueueProcessorConfig {
  baseRetryDelayMs: number;
  maxRetryDelayMs: number;
  maxAutoRetriesBeforeManualPause: number;
}

const DEFAULT_CONFIG: QueueProcessorConfig = {
  baseRetryDelayMs: 2_000,
  maxRetryDelayMs: 60_000,
  maxAutoRetriesBeforeManualPause: 8,
};

/**
 * Computes bounded exponential backoff delay (2s -> 4s -> 8s -> 16s -> 32s -> 60s max).
 * Prevents rapid infinite retry loops while keeping retries responsive.
 */
export function computeBackoffDelayMs(
  retryCount: number,
  baseMs: number = DEFAULT_CONFIG.baseRetryDelayMs,
  maxMs: number = DEFAULT_CONFIG.maxRetryDelayMs
): number {
  const safeAttempt = Math.max(1, Math.floor(retryCount));
  const exponential = baseMs * Math.pow(2, safeAttempt - 1);
  return Math.min(exponential, maxMs);
}

/**
 * Computes a clean QueueProcessorSummary from the persisted operation list.
 */
export function summarizeOperations(
  operations: SyncOperationRecord[],
  meta: {
    isProcessing: boolean;
    backendConfigured: boolean;
    lastAttemptAt: string | null;
    lastMessage: string | null;
  }
): QueueProcessorSummary {
  let pendingCount = 0;
  let queuedCount = 0;
  let sendingCount = 0;
  let retryRequiredCount = 0;
  let conflictCount = 0;
  let acknowledgedCount = 0;
  let failedAttemptsTotal = 0;
  let earliestNextRetry: string | null = null;

  for (const op of operations) {
    failedAttemptsTotal += op.retryCount ?? 0;

    if (op.status === 'acknowledged') {
      acknowledgedCount += 1;
    } else if (op.status === 'conflict') {
      conflictCount += 1;
    } else if (op.status === 'sending') {
      sendingCount += 1;
      pendingCount += 1;
    } else if (op.status === 'retry_required' || op.status === 'failed') {
      retryRequiredCount += 1;
      pendingCount += 1;
      if (op.nextRetryAt) {
        if (!earliestNextRetry || op.nextRetryAt < earliestNextRetry) {
          earliestNextRetry = op.nextRetryAt;
        }
      }
    } else if (op.status === 'queued') {
      queuedCount += 1;
      pendingCount += 1;
    } else {
      // pending_local
      queuedCount += 1;
      pendingCount += 1;
    }
  }

  return {
    isProcessing: meta.isProcessing,
    backendConfigured: meta.backendConfigured,
    pendingCount,
    queuedCount,
    sendingCount,
    retryRequiredCount,
    conflictCount,
    acknowledgedCount,
    failedAttemptsTotal,
    lastAttemptAt: meta.lastAttemptAt,
    nextRetryAt: earliestNextRetry,
    lastMessage: meta.lastMessage,
  };
}

export interface QueueProcessReport {
  processed: number;
  acknowledged: number;
  retried: number;
  conflicts: number;
  rejected: number;
  lastAcknowledgedAt: string | null;
  lastError: string | null;
  rejectionCode?:
    | 'DEVICE_REVOKED'
    | 'DEVICE_NOT_REGISTERED'
    | 'WORKSPACE_NOT_FOUND'
    | 'UNAUTHENTICATED'
    | 'RPC_NOT_DEPLOYED'
    | 'INVALID_OPERATION'
    | null;
  skippedReason:
    | null
    | 'already_processing'
    | 'offline'
    | 'backend_not_configured'
    | 'empty_queue'
    | 'backoff_waiting';
}

export interface QueueLifecycleHooks {
  onOperationAcknowledged?: (payload: {
    ownerId: string;
    operation: SyncOperationRecord;
    workspace: WorkspaceRecord | null;
    remainingPendingForWorkspace: number;
    duplicate: boolean;
  }) => void;
  onOperationConflict?: (payload: {
    ownerId: string;
    operation: SyncOperationRecord;
    conflict: SyncConflict | null;
  }) => void;
  onOperationRejected?: (payload: {
    ownerId: string;
    operation: SyncOperationRecord;
    code:
      | 'DEVICE_REVOKED'
      | 'DEVICE_NOT_REGISTERED'
      | 'WORKSPACE_NOT_FOUND'
      | 'UNAUTHENTICATED'
      | 'RPC_NOT_DEPLOYED'
      | 'INVALID_OPERATION';
    reason: string;
  }) => void;
}

type QueueUpdateListener = (payload: {
  ownerId: string;
  operations: SyncOperationRecord[];
  summary: QueueProcessorSummary;
}) => void;

/**
 * Durable Operation Outbox Processor
 *
 * Guarantees:
 * - Processes operations strictly FIFO (`localSequence` ASC) per workspace.
 * - Independent workspaces are not blocked by a different workspace's retry or conflict.
 * - Preserves `operationId` and `idempotencyKey` identically across retries.
 * - Single-flight lock prevents duplicate concurrent processing.
 * - Recovers interrupted `'sending'` operations safely back to `'queued'` on boot/restart.
 * - Uses bounded exponential backoff with persisted `retryCount` & `nextRetryAt`.
 * - NEVER marks an operation `'acknowledged'` without a real transport acknowledgement.
 * - NEVER deletes pending operations simply because an attempt occurred.
 * - Persists durable server conflicts without overwriting local or remote state.
 */
export class OperationQueueProcessor {
  private repository: WorkspaceRepository;
  private transport: SyncTransport;
  private config: QueueProcessorConfig;
  private isProcessing = false;
  private lastAttemptAt: string | null = null;
  private lastMessage: string | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private listener: QueueUpdateListener | null = null;
  private hooks: QueueLifecycleHooks = {};

  constructor(
    repository: WorkspaceRepository = defaultWorkspaceRepository,
    transport: SyncTransport = defaultSyncTransport,
    config: Partial<QueueProcessorConfig> = {}
  ) {
    this.repository = repository;
    this.transport = transport;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  setRepository(repository: WorkspaceRepository): void {
    this.clearRetryTimer();
    this.repository = repository;
  }

  setTransport(transport: SyncTransport): void {
    this.clearRetryTimer();
    this.transport = transport;
  }

  getTransport(): SyncTransport {
    return this.transport;
  }

  setHooks(hooks: QueueLifecycleHooks): void {
    this.hooks = hooks;
  }

  subscribe(listener: QueueUpdateListener | null): void {
    this.listener = listener;
  }

  clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  resetForTest(
    repository: WorkspaceRepository,
    transport: SyncTransport = defaultSyncTransport
  ): void {
    this.clearRetryTimer();
    this.isProcessing = false;
    this.lastAttemptAt = null;
    this.lastMessage = null;
    this.repository = repository;
    this.transport = transport;
  }

  private async emitLatest(ownerId: string): Promise<SyncOperationRecord[]> {
    const allOps = await this.repository.listOperations(ownerId);
    const summary = summarizeOperations(allOps, {
      isProcessing: this.isProcessing,
      backendConfigured: this.transport.isConfigured(),
      lastAttemptAt: this.lastAttemptAt,
      lastMessage: this.lastMessage,
    });
    if (this.listener) {
      this.listener({ ownerId, operations: allOps, summary });
    }
    return allOps;
  }

  /**
   * Recovers any operations left in `'sending'` due to a browser crash, reload, or tab close.
   */
  async recoverInterrupted(ownerId: string): Promise<number> {
    const recovered = await this.repository.recoverInterruptedOperations(ownerId);
    if (recovered > 0) {
      this.lastMessage = `Recovered ${recovered} interrupted operation${recovered > 1 ? 's' : ''} back to queued state.`;
    }
    await this.emitLatest(ownerId);
    return recovered;
  }

  /**
   * Processes the durable outbox for `ownerId` safely.
   */
  async processOutbox(
    ownerId: string,
    options: { browserOnline: boolean; nowMs?: number; ignoreBackoff?: boolean } = {
      browserOnline: true,
    }
  ): Promise<QueueProcessReport> {
    if (this.isProcessing) {
      return {
        processed: 0,
        acknowledged: 0,
        retried: 0,
        conflicts: 0,
        rejected: 0,
        lastAcknowledgedAt: null,
        lastError: null,
        rejectionCode: null,
        skippedReason: 'already_processing',
      };
    }

    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (!options.browserOnline) {
      this.lastMessage = 'Waiting for connection — pending operations safely stored in IndexedDB.';
      await this.emitLatest(ownerId);
      void requestOptionalBackgroundSync();
      return {
        processed: 0,
        acknowledged: 0,
        retried: 0,
        conflicts: 0,
        rejected: 0,
        lastAcknowledgedAt: null,
        lastError: null,
        rejectionCode: null,
        skippedReason: 'offline',
      };
    }

    const processable = await this.repository.listProcessableOperations(ownerId);
    if (processable.length === 0) {
      this.lastMessage = this.transport.isConfigured()
        ? 'All local operations synchronized.'
        : 'No pending operations in local outbox.';
      await this.emitLatest(ownerId);
      return {
        processed: 0,
        acknowledged: 0,
        retried: 0,
        conflicts: 0,
        rejected: 0,
        lastAcknowledgedAt: null,
        lastError: null,
        rejectionCode: null,
        skippedReason: 'empty_queue',
      };
    }

    // If cloud transport (Supabase) is not configured (e.g. Demo Mode), promote pending_local -> queued
    // so the outbox clearly tracks durable queued items without falsely acknowledging or looping.
    if (!this.transport.isConfigured()) {
      this.lastAttemptAt = nowIso;
      this.lastMessage =
        'Cloud sync disabled in Demo Mode — operations remain durably queued in IndexedDB.';
      for (const op of processable) {
        if (op.status === 'pending_local' || op.status === 'sending') {
          await this.repository.updateOperation(ownerId, {
            ...op,
            status: 'queued',
            lastAttemptAt: nowIso,
            lastError: null,
          });
        }
      }
      await this.emitLatest(ownerId);
      return {
        processed: 0,
        acknowledged: 0,
        retried: 0,
        conflicts: 0,
        rejected: 0,
        lastAcknowledgedAt: null,
        lastError: null,
        rejectionCode: null,
        skippedReason: 'backend_not_configured',
      };
    }

    this.isProcessing = true;
    this.clearRetryTimer();
    this.lastAttemptAt = nowIso;
    this.lastMessage = 'Synchronizing queued operations...';
    await this.emitLatest(ownerId);

    let processed = 0;
    let acknowledged = 0;
    let retried = 0;
    let conflicts = 0;
    let rejected = 0;
    let lastAcknowledgedAt: string | null = null;
    let lastError: string | null = null;
    let rejectionCode: QueueProcessReport['rejectionCode'] = null;
    let earliestFutureRetryMs: number | null = null;

    // Group strictly FIFO (`localSequence` ASC) per workspace so independent workspaces never stall each other
    const byWorkspace = new Map<string, SyncOperationRecord[]>();
    for (const op of processable) {
      const list = byWorkspace.get(op.workspaceId) ?? [];
      list.push(op);
      byWorkspace.set(op.workspaceId, list);
    }

    try {
      for (const workspaceOps of byWorkspace.values()) {
        workspaceOps.sort(
          (a, b) => (a.localSequence ?? 0) - (b.localSequence ?? 0)
        );

        let abortAllWorkspaces = false;

        for (const op of workspaceOps) {
          // Respect exponential backoff window unless explicitly bypassed by manual retry
          if (!options.ignoreBackoff && op.nextRetryAt) {
            const retryDueMs = Date.parse(op.nextRetryAt);
            if (!Number.isNaN(retryDueMs) && retryDueMs > nowMs) {
              if (earliestFutureRetryMs === null || retryDueMs < earliestFutureRetryMs) {
                earliestFutureRetryMs = retryDueMs;
              }
              // Preserve strict per-workspace FIFO ordering: do not jump ahead of waiting head op
              break;
            }
          }

          // Mark as sending durably BEFORE calling transport (so a crash mid-flight is recoverable)
          const sendingOp: SyncOperationRecord = {
            ...op,
            status: 'sending',
            lastAttemptAt: new Date(options.nowMs ?? Date.now()).toISOString(),
          };
          await this.repository.updateOperation(ownerId, sendingOp);
          processed += 1;

          try {
            const result = await this.transport.sendOperation(sendingOp);

            if (result.outcome === 'acknowledged') {
              const ackOp: SyncOperationRecord = {
                ...sendingOp,
                status: 'acknowledged',
                version: result.serverVersion,
                serverSequence: result.serverSequence ?? sendingOp.serverSequence ?? null,
                acknowledgedAt: result.acknowledgedAt,
                nextRetryAt: null,
                lastError: null,
              };
              const ackResult = await this.repository.acknowledgeOperationAtomic(
                ownerId,
                ackOp,
                result.workspace ?? null,
                sendingOp.actionType === 'WORKSPACE_DELETE'
              );
              acknowledged += 1;
              lastAcknowledgedAt = result.acknowledgedAt;
              this.hooks.onOperationAcknowledged?.({
                ownerId,
                operation: ackOp,
                workspace: ackResult.workspace,
                remainingPendingForWorkspace: ackResult.remainingPendingForWorkspace,
                duplicate: Boolean(result.duplicate),
              });
            } else if (result.outcome === 'conflict') {
              const conflictOp: SyncOperationRecord = {
                ...sendingOp,
                status: 'conflict',
                conflictId: result.conflictId ?? result.conflictRecord?.id ?? null,
                nextRetryAt: null,
                lastError: result.reason,
              };
              if (result.conflictRecord) {
                await this.repository.recordConflictAtomic(
                  ownerId,
                  conflictOp,
                  result.conflictRecord
                );
              } else {
                await this.repository.updateOperation(ownerId, conflictOp);
              }
              conflicts += 1;
              lastError = result.reason;
              this.hooks.onOperationConflict?.({
                ownerId,
                operation: conflictOp,
                conflict: result.conflictRecord ?? null,
              });
              // Stop processing further operations for this workspace until conflict is resolved
              break;
            } else if (result.outcome === 'rejected') {
              const nextStatus =
                result.code === 'RPC_NOT_DEPLOYED' || result.code === 'UNAUTHENTICATED'
                  ? 'queued'
                  : 'failed';
              await this.repository.updateOperation(ownerId, {
                ...sendingOp,
                status: nextStatus,
                nextRetryAt: null,
                lastError: result.reason,
              });
              rejected += 1;
              rejectionCode = result.code;
              lastError = result.reason;
              this.hooks.onOperationRejected?.({
                ownerId,
                operation: sendingOp,
                code: result.code,
                reason: result.reason,
              });
              if (
                result.code === 'DEVICE_REVOKED' ||
                result.code === 'UNAUTHENTICATED' ||
                result.code === 'RPC_NOT_DEPLOYED'
              ) {
                abortAllWorkspaces = true;
              }
              break;
            } else if (result.outcome === 'not_configured') {
              await this.repository.updateOperation(ownerId, {
                ...sendingOp,
                status: 'queued',
                lastError: result.reason,
              });
              break;
            } else {
              // transient_error -> bounded exponential backoff, NEVER discard operation, preserve operationId
              const nextRetryCount = (sendingOp.retryCount ?? 0) + 1;
              const backoffMs =
                result.retryAfterMs ??
                computeBackoffDelayMs(
                  nextRetryCount,
                  this.config.baseRetryDelayMs,
                  this.config.maxRetryDelayMs
                );
              const nextRetryTimestamp = (options.nowMs ?? Date.now()) + backoffMs;
              await this.repository.updateOperation(ownerId, {
                ...sendingOp,
                status: 'retry_required',
                retryCount: nextRetryCount,
                nextRetryAt: new Date(nextRetryTimestamp).toISOString(),
                lastError: result.reason,
              });
              retried += 1;
              lastError = result.reason;
              if (
                earliestFutureRetryMs === null ||
                nextRetryTimestamp < earliestFutureRetryMs
              ) {
                earliestFutureRetryMs = nextRetryTimestamp;
              }
              // Preserve strict per-workspace FIFO ordering
              break;
            }
          } catch (err) {
            const nextRetryCount = (sendingOp.retryCount ?? 0) + 1;
            const backoffMs = computeBackoffDelayMs(
              nextRetryCount,
              this.config.baseRetryDelayMs,
              this.config.maxRetryDelayMs
            );
            const nextRetryTimestamp = (options.nowMs ?? Date.now()) + backoffMs;
            const message =
              err instanceof Error ? err.message : 'Unexpected transport failure';
            await this.repository.updateOperation(ownerId, {
              ...sendingOp,
              status: 'retry_required',
              retryCount: nextRetryCount,
              nextRetryAt: new Date(nextRetryTimestamp).toISOString(),
              lastError: message,
            });
            retried += 1;
            lastError = message;
            if (
              earliestFutureRetryMs === null ||
              nextRetryTimestamp < earliestFutureRetryMs
            ) {
              earliestFutureRetryMs = nextRetryTimestamp;
            }
            break;
          }
        }

        if (abortAllWorkspaces) {
          break;
        }
      }

      if (conflicts > 0) {
        this.lastMessage = `${conflicts} conflict${conflicts > 1 ? 's' : ''} detected during sync.`;
      } else if (rejected > 0 && lastError) {
        this.lastMessage = lastError;
      } else if (retried > 0) {
        this.lastMessage = `${retried} operation${retried > 1 ? 's' : ''} scheduled for exponential backoff retry.`;
      } else if (acknowledged > 0) {
        this.lastMessage = `Synchronized ${acknowledged} operation${acknowledged > 1 ? 's' : ''}.`;
      } else if (earliestFutureRetryMs !== null) {
        this.lastMessage = 'Waiting for scheduled retry backoff window.';
      }
    } finally {
      this.isProcessing = false;
      await this.emitLatest(ownerId);
    }

    // Schedule bounded auto-retry timer in browser runtime if backoff items remain
    if (
      earliestFutureRetryMs !== null &&
      typeof setTimeout === 'function' &&
      !options.nowMs
    ) {
      const waitMs = Math.max(500, earliestFutureRetryMs - Date.now());
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
        if (isOnline) {
          void this.processOutbox(ownerId, { browserOnline: true });
        }
      }, waitMs);
    }

    return {
      processed,
      acknowledged,
      retried,
      conflicts,
      rejected,
      lastAcknowledgedAt,
      lastError,
      rejectionCode,
      skippedReason:
        processed === 0 && earliestFutureRetryMs !== null ? 'backoff_waiting' : null,
    };
  }
}

export const operationQueueProcessor = new OperationQueueProcessor(
  defaultWorkspaceRepository,
  defaultSyncTransport
);
