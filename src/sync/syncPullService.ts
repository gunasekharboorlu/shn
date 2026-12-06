import { defaultWorkspaceRepository } from '../database/dexieRepository';
import type { WorkspaceRepository } from '../database/repository';
import {
  defaultCloudWorkspaceRepository,
  type CommitSyncCursorResult,
  type ServerPullBatchResult,
} from '../database/supabaseRepository';

export interface SupabasePullAdapter {
  pullSyncChangesRpc(input: {
    deviceId: string;
    afterServerSequence: number;
    limit?: number;
  }): Promise<ServerPullBatchResult>;
  commitSyncCursorRpc(
    deviceId: string,
    lastServerSequence: number
  ): Promise<CommitSyncCursorResult>;
}

export interface PullSyncReport {
  ok: boolean;
  batchesProcessed: number;
  appliedWorkspaces: number;
  deletedWorkspaces: number;
  appliedOperations: number;
  appliedConflicts: number;
  skippedWorkspacesWithPendingLocal: string[];
  previousCursor: number;
  newCursor: number;
  highWaterMark?: number;
  syncedAt: string | null;
  error: string | null;
  rejectionCode?:
    | 'DEVICE_REVOKED'
    | 'DEVICE_NOT_REGISTERED'
    | 'UNAUTHENTICATED'
    | 'RPC_NOT_DEPLOYED'
    | 'CURSOR_OUT_OF_RANGE'
    | 'INVALID_CURSOR'
    | null;
  skippedReason?: null | 'already_pulling' | 'offline';
}

export interface SyncPullServiceConfig {
  batchLimit: number;
  maxBatchesPerPass: number;
}

const DEFAULT_PULL_CONFIG: SyncPullServiceConfig = {
  batchLimit: 50,
  maxBatchesPerPass: 20,
};

/**
 * Authoritative Cursor-Based Pull Service (Milestone 5 — Phase 3)
 *
 * Guarantees:
 * - Pulls bounded, ordered batches from PostgreSQL via `continuum_pull_sync_changes`.
 * - Applies workspaces, operations, conflicts, devices, and local cursor atomically
 *   inside ONE Dexie transaction (`applyRemoteSyncBatch`).
 * - NEVER advances local or server cursor before IndexedDB commits successfully.
 * - NEVER generates duplicate local operations when applying remote updates.
 * - NEVER silently overwrites a local workspace that still holds unpushed local ops.
 * - Single-flight lock coalesces overlapping pull triggers cleanly.
 */
export class SyncPullService {
  private repository: WorkspaceRepository;
  private pullAdapter: SupabasePullAdapter;
  private config: SyncPullServiceConfig;
  private isPulling = false;
  private pendingRepull = false;

  constructor(
    repository: WorkspaceRepository = defaultWorkspaceRepository,
    pullAdapter: SupabasePullAdapter = defaultCloudWorkspaceRepository,
    config: Partial<SyncPullServiceConfig> = {}
  ) {
    this.repository = repository;
    this.pullAdapter = pullAdapter;
    this.config = { ...DEFAULT_PULL_CONFIG, ...config };
  }

  setRepository(repository: WorkspaceRepository): void {
    this.repository = repository;
  }

  setPullAdapter(pullAdapter: SupabasePullAdapter): void {
    this.pullAdapter = pullAdapter;
  }

  getIsPulling(): boolean {
    return this.isPulling;
  }

  async pullRemoteChanges(input: {
    ownerId: string;
    deviceId: string;
    browserOnline: boolean;
    onBatchApplied?: (report: PullSyncReport) => void;
  }): Promise<PullSyncReport> {
    if (!input.browserOnline) {
      const existing = await this.repository.getLocalSyncCursor(
        input.ownerId,
        input.deviceId
      );
      const cursorVal = existing?.lastServerSequence ?? 0;
      return {
        ok: false,
        batchesProcessed: 0,
        appliedWorkspaces: 0,
        deletedWorkspaces: 0,
        appliedOperations: 0,
        appliedConflicts: 0,
        skippedWorkspacesWithPendingLocal: [],
        previousCursor: cursorVal,
        newCursor: cursorVal,
        syncedAt: existing?.lastSyncedAt ?? null,
        error: null,
        rejectionCode: null,
        skippedReason: 'offline',
      };
    }

    if (this.isPulling) {
      this.pendingRepull = true;
      const existing = await this.repository.getLocalSyncCursor(
        input.ownerId,
        input.deviceId
      );
      const cursorVal = existing?.lastServerSequence ?? 0;
      return {
        ok: true,
        batchesProcessed: 0,
        appliedWorkspaces: 0,
        deletedWorkspaces: 0,
        appliedOperations: 0,
        appliedConflicts: 0,
        skippedWorkspacesWithPendingLocal: [],
        previousCursor: cursorVal,
        newCursor: cursorVal,
        syncedAt: existing?.lastSyncedAt ?? null,
        error: null,
        rejectionCode: null,
        skippedReason: 'already_pulling',
      };
    }

    this.isPulling = true;
    this.pendingRepull = false;

    const existingCursor = await this.repository.getLocalSyncCursor(
      input.ownerId,
      input.deviceId
    );
    const startingCursor = existingCursor?.lastServerSequence ?? 0;
    let currentCursor = startingCursor;
    let highWaterMark: number | undefined = undefined;
    let batchesProcessed = 0;
    let appliedWorkspaces = 0;
    let deletedWorkspaces = 0;
    let appliedOperations = 0;
    let appliedConflicts = 0;
    const skippedSet = new Set<string>();
    let lastSyncedAt: string | null = existingCursor?.lastSyncedAt ?? null;
    let lastError: string | null = null;
    let rejectionCode: PullSyncReport['rejectionCode'] = null;
    let ok = true;

    try {
      let hasMore = true;

      while (hasMore && batchesProcessed < this.config.maxBatchesPerPass) {
        const batch = await this.pullAdapter.pullSyncChangesRpc({
          deviceId: input.deviceId,
          afterServerSequence: currentCursor,
          limit: this.config.batchLimit,
        });

        if (batch.status === 'rejected') {
          ok = false;
          rejectionCode = batch.code ?? 'DEVICE_NOT_REGISTERED';
          lastError = batch.reason ?? 'Pull rejected by server.';
          if (typeof batch.highWaterMark === 'number') {
            highWaterMark = batch.highWaterMark;
          }
          break;
        }

        if (typeof batch.highWaterMark === 'number') {
          highWaterMark = batch.highWaterMark;
        }

        const syncedAt = batch.serverTime || new Date().toISOString();

        // Atomic local commit: workspaces + remote ops + conflicts + devices + cursor in ONE Dexie tx.
        // If this throws or the browser closes before commit, cursor stays at `currentCursor`.
        const localResult = await this.repository.applyRemoteSyncBatch(input.ownerId, {
          deviceId: input.deviceId,
          workspaces: batch.workspaces,
          operations: batch.operations,
          conflicts: batch.conflicts,
          devices: batch.devices,
          nextCursor: batch.nextCursor,
          syncedAt,
        });

        currentCursor = localResult.cursor.lastServerSequence;
        lastSyncedAt = localResult.cursor.lastSyncedAt ?? syncedAt;
        batchesProcessed += 1;
        appliedWorkspaces += localResult.appliedWorkspaces;
        deletedWorkspaces += localResult.deletedWorkspaces;
        appliedOperations += localResult.appliedOperations;
        appliedConflicts += localResult.appliedConflicts;
        for (const wsId of localResult.skippedWorkspacesWithPendingLocal) {
          skippedSet.add(wsId);
        }

        // Persist server-side cursor ONLY AFTER local IndexedDB transaction succeeded
        try {
          const commitRes = await this.pullAdapter.commitSyncCursorRpc(
            input.deviceId,
            currentCursor
          );
          if (
            !commitRes.ok &&
            (commitRes.code === 'CURSOR_OUT_OF_RANGE' ||
              commitRes.code === 'INVALID_CURSOR' ||
              commitRes.code === 'DEVICE_REVOKED')
          ) {
            ok = false;
            rejectionCode = commitRes.code;
            lastError =
              commitRes.reason ?? 'Server rejected sync cursor advancement.';
            break;
          }
        } catch {
          // Non-fatal network drop: local cursor is already durably committed in IndexedDB
        }

        hasMore = batch.hasMore;
        // Guard against stalled cursor pagination if server returns hasMore without advancing cursor
        if (hasMore && batch.nextCursor <= startingCursor && batch.operations.length === 0) {
          break;
        }
      }
    } catch (err) {
      ok = false;
      lastError =
        err instanceof Error ? err.message : 'Failed to pull updates from Supabase.';
    } finally {
      this.isPulling = false;
    }

    const report: PullSyncReport = {
      ok,
      batchesProcessed,
      appliedWorkspaces,
      deletedWorkspaces,
      appliedOperations,
      appliedConflicts,
      skippedWorkspacesWithPendingLocal: Array.from(skippedSet),
      previousCursor: startingCursor,
      newCursor: currentCursor,
      highWaterMark,
      syncedAt: lastSyncedAt,
      error: lastError,
      rejectionCode,
      skippedReason: null,
    };

    input.onBatchApplied?.(report);

    // If another realtime notification arrived while we were pulling, run one follow-up pass
    if (ok && this.pendingRepull && input.browserOnline) {
      this.pendingRepull = false;
      return this.pullRemoteChanges(input);
    }

    return report;
  }
}

export const syncPullService = new SyncPullService(
  defaultWorkspaceRepository,
  defaultCloudWorkspaceRepository
);
