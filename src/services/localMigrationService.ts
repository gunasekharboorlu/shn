import { DEMO_USER } from '../data/demoSeed';
import { getContinuumDb, type ContinuumDexieDB } from '../database/dexieDb';
import { DexieWorkspaceRepository } from '../database/dexieRepository';
import {
  SupabaseWorkspaceRepository,
  defaultCloudWorkspaceRepository,
} from '../database/supabaseRepository';
import type {
  LocalMigrationCandidate,
  LocalMigrationRecord,
  RecoverySnapshot,
  SyncOperationRecord,
  WorkspaceRecord,
} from '../types/continuum';
import { generateUuid, isValidUuid } from './deviceIdentityService';

const MIGRATION_META_PREFIX = 'local_identity_migration::';

function buildMigrationKey(targetUserId: string, sourceOwnerId: string): string {
  return `${MIGRATION_META_PREFIX}${targetUserId}::${sourceOwnerId}`;
}

export interface LocalImportResult {
  ok: boolean;
  alreadyImported: boolean;
  record: LocalMigrationRecord | null;
  importedWorkspaces: WorkspaceRecord[];
  importedSnapshots: RecoverySnapshot[];
  importedOperations: SyncOperationRecord[];
  cloudErrors: string[];
}

/**
 * Local-to-Cloud Identity Migration Service (Milestone 4 — Step 4)
 *
 * Safely bridges pre-existing local IndexedDB workspaces (created under local-only
 * `usr-local-*` or explicit demo identities) into a real authenticated Supabase account:
 * - Never silently merges two unrelated identities.
 * - Requires explicit user confirmation before importing.
 * - Prevents duplicate imports via persisted migration receipts in Dexie `metadata`.
 * - Preserves original `operationId`s and `localSequence` numbers.
 * - Preserves source local records untouched unless the user explicitly chooses to remove them.
 */
export const localMigrationService = {
  async detectLocalMigrationCandidates(
    targetSupabaseUserId: string,
    dbOverride?: ContinuumDexieDB
  ): Promise<LocalMigrationCandidate[]> {
    const db = dbOverride ?? getContinuumDb();
    const allWorkspaces = await db.workspaces.toArray();
    const allSnapshots = await db.snapshots.toArray();
    const allOperations = await db.operations.toArray();

    // Group workspaces by non-UUID local ownerId (never mix two different Supabase UUID accounts!)
    const byOwner = new Map<string, WorkspaceRecord[]>();
    for (const ws of allWorkspaces) {
      const owner = ws.ownerId;
      if (!owner || owner === targetSupabaseUserId) continue;
      // Only offer migration from legacy local-only IDs (not another real Supabase user's UUID!)
      if (isValidUuid(owner)) continue;
      const list = byOwner.get(owner) ?? [];
      list.push(ws);
      byOwner.set(owner, list);
    }

    const candidates: LocalMigrationCandidate[] = [];
    for (const [sourceOwnerId, workspaces] of byOwner.entries()) {
      if (workspaces.length === 0) continue;

      // Skip if already imported into this Supabase user UUID
      const receipt = await db.metadata.get(
        buildMigrationKey(targetSupabaseUserId, sourceOwnerId)
      );
      if (receipt) continue;

      const snapshotCount = allSnapshots.filter((s) => s.ownerId === sourceOwnerId).length;
      const operationCount = allOperations.filter((o) => o.ownerId === sourceOwnerId).length;

      candidates.push({
        sourceOwnerId,
        workspaceCount: workspaces.length,
        snapshotCount,
        operationCount,
        isDemoIdentity: sourceOwnerId === DEMO_USER.id,
        workspaceNames: workspaces.map((w) => w.name),
      });
    }

    // Prioritize custom local identities first, keep Demo identity explicitly labeled
    return candidates.sort((a, b) => Number(a.isDemoIdentity) - Number(b.isDemoIdentity));
  },

  async getMigrationRecord(
    targetSupabaseUserId: string,
    sourceOwnerId: string,
    dbOverride?: ContinuumDexieDB
  ): Promise<LocalMigrationRecord | null> {
    const db = dbOverride ?? getContinuumDb();
    const rec = await db.metadata.get(
      buildMigrationKey(targetSupabaseUserId, sourceOwnerId)
    );
    return (rec?.value as LocalMigrationRecord | undefined) ?? null;
  },

  /**
   * Executes an explicit, user-confirmed import of local workspaces, snapshots,
   * and operation records into the authenticated Supabase user UUID.
   */
  async importLocalIdentityToCloud(input: {
    targetSupabaseUserId: string;
    sourceOwnerId: string;
    activeDeviceId: string;
    deleteLocalSourceAfterImport?: boolean;
    dbOverride?: ContinuumDexieDB;
    localRepoOverride?: DexieWorkspaceRepository;
    cloudRepoOverride?: SupabaseWorkspaceRepository;
  }): Promise<LocalImportResult> {
    const db = input.dbOverride ?? getContinuumDb();
    const localRepo = input.localRepoOverride ?? new DexieWorkspaceRepository(db);
    const cloudRepo = input.cloudRepoOverride ?? defaultCloudWorkspaceRepository;

    if (!isValidUuid(input.targetSupabaseUserId)) {
      return {
        ok: false,
        alreadyImported: false,
        record: null,
        importedWorkspaces: [],
        importedSnapshots: [],
        importedOperations: [],
        cloudErrors: ['Target account must be an authenticated Supabase user UUID.'],
      };
    }

    if (isValidUuid(input.sourceOwnerId)) {
      return {
        ok: false,
        alreadyImported: false,
        record: null,
        importedWorkspaces: [],
        importedSnapshots: [],
        importedOperations: [],
        cloudErrors: ['Refusing to merge two separate Supabase user identities.'],
      };
    }

    // Prevent duplicate imports
    const existingReceipt = await this.getMigrationRecord(
      input.targetSupabaseUserId,
      input.sourceOwnerId,
      db
    );
    if (existingReceipt) {
      return {
        ok: true,
        alreadyImported: true,
        record: existingReceipt,
        importedWorkspaces: [],
        importedSnapshots: [],
        importedOperations: [],
        cloudErrors: [],
      };
    }

    const sourceBundle = await localRepo.loadUserBundle(input.sourceOwnerId);
    const workspaceIdMap: Record<string, string> = {};
    const importedWorkspaces: WorkspaceRecord[] = [];
    const importedSnapshots: RecoverySnapshot[] = [];
    const importedOperations: SyncOperationRecord[] = [];
    const cloudErrors: string[] = [];

    // 1. Re-own workspaces under Supabase user UUID with valid PostgreSQL UUID primary keys
    for (const srcWs of sourceBundle.workspaces) {
      const targetWsId = isValidUuid(srcWs.id) ? srcWs.id : generateUuid();
      workspaceIdMap[srcWs.id] = targetWsId;

      const migratedWs: WorkspaceRecord = {
        ...structuredClone(srcWs),
        id: targetWsId,
        ownerId: input.targetSupabaseUserId,
        lastActiveDeviceId: input.activeDeviceId,
        navigationState: {
          ...srcWs.navigationState,
          route: `/workspaces/${targetWsId}`,
        },
      };

      // Always persist locally under target Supabase UUID first (offline-first durability)
      await localRepo.saveWorkspace(input.targetSupabaseUserId, migratedWs);

      // Push to Supabase PostgreSQL
      try {
        const cloudSaved = await cloudRepo.saveWorkspace(migratedWs, input.activeDeviceId);
        importedWorkspaces.push(cloudSaved);
      } catch (err) {
        cloudErrors.push(
          `Workspace "${migratedWs.name}": ${err instanceof Error ? err.message : 'cloud save failed'}`
        );
        importedWorkspaces.push(migratedWs);
      }
    }

    // 2. Preserve existing operation records AND their original operationIds + localSequence
    const orderedOps = [...sourceBundle.syncOperations].sort(
      (a, b) => (a.localSequence ?? 0) - (b.localSequence ?? 0)
    );
    for (const srcOp of orderedOps) {
      const mappedWsId = workspaceIdMap[srcOp.workspaceId];
      if (!mappedWsId) continue;

      const migratedOp: SyncOperationRecord = {
        ...structuredClone(srcOp),
        ownerId: input.targetSupabaseUserId,
        userId: input.targetSupabaseUserId,
        workspaceId: mappedWsId,
        deviceId: input.activeDeviceId,
        // Keep original operationId & idempotencyKey strictly intact!
        operationId: srcOp.operationId,
        idempotencyKey: srcOp.idempotencyKey || srcOp.operationId,
        status: srcOp.status === 'acknowledged' ? 'queued' : srcOp.status,
      };

      await localRepo.appendOperation(input.targetSupabaseUserId, migratedOp);
      try {
        const opRes = await cloudRepo.insertOperation(migratedOp, input.activeDeviceId);
        if (opRes.error && !opRes.duplicate) {
          cloudErrors.push(`Operation ${migratedOp.operationId}: ${opRes.error}`);
        }
      } catch (err) {
        cloudErrors.push(
          `Operation ${migratedOp.operationId}: ${err instanceof Error ? err.message : 'cloud insert failed'}`
        );
      }
      importedOperations.push(migratedOp);
    }

    // 3. Migrate snapshots under target Supabase user UUID
    for (const srcSnap of sourceBundle.snapshots) {
      const mappedWsId = workspaceIdMap[srcSnap.workspaceId];
      if (!mappedWsId) continue;

      const migratedSnap: RecoverySnapshot = {
        ...structuredClone(srcSnap),
        id: isValidUuid(srcSnap.id) ? srcSnap.id : generateUuid(),
        ownerId: input.targetSupabaseUserId,
        workspaceId: mappedWsId,
        deviceId: input.activeDeviceId,
      };

      await localRepo.saveSnapshot(input.targetSupabaseUserId, {
        ...migratedSnap,
        storageOrigin: 'local',
      });

      try {
        const cloudSnap = await cloudRepo.createSnapshot(migratedSnap, input.activeDeviceId);
        importedSnapshots.push(cloudSnap);
      } catch (err) {
        cloudErrors.push(
          `Snapshot "${migratedSnap.label}": ${err instanceof Error ? err.message : 'cloud snapshot failed'}`
        );
        importedSnapshots.push(migratedSnap);
      }
    }

    const record: LocalMigrationRecord = {
      targetUserId: input.targetSupabaseUserId,
      sourceOwnerId: input.sourceOwnerId,
      importedAt: new Date().toISOString(),
      workspaceIdMap,
      importedWorkspaces: importedWorkspaces.length,
      importedOperations: importedOperations.length,
      importedSnapshots: importedSnapshots.length,
    };

    // Record migration status so duplicates are prevented on future logins
    await db.metadata.put({
      key: buildMigrationKey(input.targetSupabaseUserId, input.sourceOwnerId),
      ownerId: input.targetSupabaseUserId,
      updatedAt: record.importedAt,
      value: record,
    });

    // Never delete local source records unless the user explicitly requested it
    if (input.deleteLocalSourceAfterImport === true) {
      for (const srcWs of sourceBundle.workspaces) {
        await localRepo.deleteWorkspace(input.sourceOwnerId, srcWs.id);
      }
    }

    return {
      ok: true,
      alreadyImported: false,
      record,
      importedWorkspaces,
      importedSnapshots,
      importedOperations,
      cloudErrors,
    };
  },
};
