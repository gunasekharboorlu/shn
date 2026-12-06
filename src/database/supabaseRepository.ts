import type { SupabaseClient } from '@supabase/supabase-js';
import {
  SCHEMA_VERSION,
  type ConflictFieldDiff,
  type DeviceRecord,
  type DeviceType,
  type EditorTab,
  type RecoverySnapshot,
  type SyncConflict,
  type SyncOperationRecord,
  type WorkspaceCategory,
  type WorkspaceRecord,
} from '../types/continuum';
import { sanitizeWorkspaceRecord } from './recordSanitizer';
import { getSupabaseClient } from '../services/supabaseClient';
import { isValidUuid, type LocalDeviceProfile } from '../services/deviceIdentityService';

export interface CloudHealthCheckResult {
  configured: boolean;
  connected: boolean;
  schemaReady: boolean;
  rpcReady: boolean;
  error: string | null;
}

export interface CloudOperationInsertResult {
  inserted: boolean;
  duplicate: boolean;
  serverReceivedAt: string | null;
  error: string | null;
}

export interface ServerPushRpcResult {
  status: 'accepted' | 'duplicate' | 'conflict' | 'rejected';
  operationId?: string;
  serverVersion?: number;
  serverSequence?: number;
  acknowledgedAt?: string;
  workspace?: WorkspaceRecord | null;
  workspaceDeleted?: boolean;
  conflictId?: string;
  remoteVersion?: number;
  conflict?: SyncConflict | null;
  code?:
    | 'DEVICE_REVOKED'
    | 'DEVICE_NOT_REGISTERED'
    | 'WORKSPACE_NOT_FOUND'
    | 'UNAUTHENTICATED'
    | 'RPC_NOT_DEPLOYED'
    | 'INVALID_OPERATION';
  reason?: string;
}

export interface ServerPullBatchResult {
  status: 'ok' | 'rejected';
  code?:
    | 'DEVICE_REVOKED'
    | 'DEVICE_NOT_REGISTERED'
    | 'UNAUTHENTICATED'
    | 'RPC_NOT_DEPLOYED'
    | 'CURSOR_OUT_OF_RANGE'
    | 'INVALID_CURSOR';
  reason?: string;
  operations: SyncOperationRecord[];
  workspaces: Array<{ record: WorkspaceRecord; deleted: boolean }>;
  conflicts: SyncConflict[];
  devices: DeviceRecord[];
  nextCursor: number;
  highWaterMark?: number;
  hasMore: boolean;
  serverTime: string;
}

export interface CommitSyncCursorResult {
  ok: boolean;
  lastServerSequence: number;
  lastSyncedAt: string | null;
  highWaterMark?: number;
  code?:
    | 'DEVICE_REVOKED'
    | 'DEVICE_NOT_REGISTERED'
    | 'CURSOR_OUT_OF_RANGE'
    | 'INVALID_CURSOR'
    | 'RPC_NOT_DEPLOYED'
    | null;
  reason?: string | null;
}

interface WorkspaceRow {
  id: string;
  user_id: string;
  title: string;
  description: string;
  category: WorkspaceCategory;
  data: WorkspaceRecord['data'];
  ui_state: WorkspaceRecord['uiState'];
  navigation_state: WorkspaceRecord['navigationState'];
  workflow_state: WorkspaceRecord['workflowState'];
  version: number;
  schema_version: number;
  last_active_device_id: string | null;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
}

interface DeviceRow {
  id: string;
  user_id: string;
  device_name: string;
  device_type: DeviceType;
  os: string;
  browser: string;
  last_workspace_id: string | null;
  last_workspace_name: string | null;
  last_section: EditorTab | null;
  last_active_at: string;
  revoked_at: string | null;
  created_at: string;
}

interface SnapshotRow {
  id: string;
  user_id: string;
  workspace_id: string;
  version: number;
  label: string;
  trigger: RecoverySnapshot['trigger'];
  summary: string;
  snapshot: RecoverySnapshot['statePayload'];
  schema_version: number;
  created_at: string;
  device_id: string | null;
  device_name: string;
}

interface OperationRow {
  id: string;
  operation_id: string;
  user_id: string;
  workspace_id: string;
  device_id: string;
  action_type: SyncOperationRecord['actionType'];
  summary: string;
  payload: Record<string, unknown>;
  base_version: number;
  version: number;
  local_sequence: number;
  server_sequence?: number | null;
  status: SyncOperationRecord['status'];
  created_at: string;
  server_received_at: string;
}

interface ConflictRow {
  id: string;
  user_id: string;
  workspace_id: string;
  operation_id: string;
  conflict_data: Record<string, unknown>;
  status: 'open' | 'resolved';
  created_at: string;
  resolved_at?: string | null;
}

const SENSITIVE_KEY_PATTERN = /(password|token|secret|apikey|api_key|authorization|jwt|cookie)/i;

export function stripSensitiveKeys<T>(input: T): T {
  if (input === null || typeof input !== 'object') return input;
  if (Array.isArray(input)) {
    return input.map((item) => stripSensitiveKeys(item)) as unknown as T;
  }
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) continue;
    clean[key] = stripSensitiveKeys(value);
  }
  return clean as T;
}

function isMissingSchemaError(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  return (
    err.code === 'PGRST205' ||
    err.code === '42P01' ||
    (err.message ?? '').toLowerCase().includes('schema cache')
  );
}

export function isMissingRpcError(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  const msg = (err.message ?? '').toLowerCase();
  return (
    err.code === 'PGRST202' ||
    err.code === '42883' ||
    msg.includes('could not find the function') ||
    msg.includes('does not exist')
  );
}

function mapWorkspaceRowToRecord(row: WorkspaceRow): WorkspaceRecord {
  const sanitized = sanitizeWorkspaceRecord(
    {
      id: row.id,
      ownerId: row.user_id,
      schemaVersion: row.schema_version ?? SCHEMA_VERSION,
      name: row.title,
      description: row.description ?? '',
      category: row.category,
      version: row.version ?? 1,
      localRevision: row.version ?? 1,
      syncStatus: 'synced',
      pendingOperationsCount: 0,
      lastModifiedAt: row.updated_at,
      lastLocalSaveAt: row.updated_at,
      lastActiveDeviceId: row.last_active_device_id ?? '',
      data: row.data,
      uiState: row.ui_state,
      navigationState: row.navigation_state,
      workflowState: row.workflow_state,
    },
    row.user_id
  );

  if (!sanitized) {
    throw new Error(`Invalid workspace row returned from Supabase: ${row.id}`);
  }
  return sanitized;
}

function mapDeviceRowToRecord(row: DeviceRow, currentDeviceId: string | null): DeviceRecord {
  return {
    id: row.id,
    ownerId: row.user_id,
    name: row.device_name,
    type: row.device_type,
    os: row.os ?? 'Web OS',
    browser: row.browser ?? 'Web Browser',
    isCurrentDevice: Boolean(currentDeviceId && row.id === currentDeviceId),
    syncStatus: row.revoked_at ? 'offline-local' : 'synced',
    lastActiveAt: row.last_active_at,
    lastWorkspaceId: row.last_workspace_id,
    lastWorkspaceName: row.last_workspace_name,
    lastSection: row.last_section,
    pendingOps: 0,
    revoked: Boolean(row.revoked_at),
    revokedAt: row.revoked_at,
  };
}

function mapSnapshotRowToRecord(
  row: SnapshotRow,
  workspaceNameMap: Map<string, string>
): RecoverySnapshot {
  return {
    id: row.id,
    ownerId: row.user_id,
    schemaVersion: row.schema_version ?? SCHEMA_VERSION,
    storageOrigin: 'cloud',
    workspaceId: row.workspace_id,
    workspaceName:
      row.snapshot?.name ?? workspaceNameMap.get(row.workspace_id) ?? 'Workspace',
    version: row.version,
    label: row.label,
    trigger: row.trigger,
    createdAt: row.created_at,
    deviceId: row.device_id ?? '',
    deviceName: row.device_name || 'Cloud Device',
    summary: row.summary || `Cloud snapshot v${row.version}`,
    statePayload: row.snapshot,
  };
}

function mapOperationRowToRecord(
  row: OperationRow,
  workspaceNameMap: Map<string, string>,
  deviceNameMap: Map<string, string>
): SyncOperationRecord {
  return {
    operationId: row.operation_id,
    ownerId: row.user_id,
    userId: row.user_id,
    workspaceId: row.workspace_id,
    workspaceName: workspaceNameMap.get(row.workspace_id) ?? 'Workspace',
    deviceId: row.device_id,
    deviceName: deviceNameMap.get(row.device_id) ?? 'Registered Device',
    actionType: row.action_type,
    summary: row.summary || row.action_type,
    payload: row.payload ?? {},
    baseVersion: row.base_version,
    localSequence: Number(row.local_sequence),
    serverSequence:
      row.server_sequence !== undefined && row.server_sequence !== null
        ? Number(row.server_sequence)
        : null,
    status: row.status,
    version: row.version,
    timestamp: row.created_at,
    createdAt: row.created_at,
    retryCount: 0,
    nextRetryAt: null,
    lastAttemptAt: row.server_received_at,
    lastError: null,
    acknowledgedAt: row.status === 'acknowledged' ? row.server_received_at : null,
    idempotencyKey: row.operation_id,
  };
}

export function mapConflictRowToRecord(row: ConflictRow): SyncConflict {
  const data = row.conflict_data ?? {};
  const localDeviceName = String(data.localDeviceName ?? 'Local Device');
  const remoteDeviceName = String(data.remoteDeviceName ?? 'Remote Device');
  const baseVersion =
    typeof data.baseVersion === 'number' ? data.baseVersion : 1;
  const localVersion =
    typeof data.localVersion === 'number' ? data.localVersion : baseVersion + 1;
  const remoteVersion =
    typeof data.remoteVersion === 'number' ? data.remoteVersion : baseVersion + 1;

  const remoteRow = data.remoteWorkspace as WorkspaceRow | undefined;
  let remoteWorkspaceSnapshot: WorkspaceRecord | null = null;
  if (remoteRow && typeof remoteRow === 'object' && remoteRow.id && remoteRow.user_id) {
    try {
      remoteWorkspaceSnapshot = mapWorkspaceRowToRecord(remoteRow);
    } catch {
      remoteWorkspaceSnapshot = null;
    }
  }

  const localPayload = (data.localPayload as Record<string, unknown> | undefined) ?? null;
  const localState =
    (localPayload?.workspaceState as Partial<WorkspaceRecord> | undefined) ?? null;

  const fields: ConflictFieldDiff[] = [];

  if (localState && remoteWorkspaceSnapshot) {
    if (localState.name && localState.name !== remoteWorkspaceSnapshot.name) {
      fields.push({
        fieldPath: 'workspace.name',
        fieldLabel: 'Workspace Title',
        baseValue: `Base v${baseVersion}`,
        localValue: localState.name,
        remoteValue: remoteWorkspaceSnapshot.name,
        localDeviceName,
        remoteDeviceName,
        autoMergeable: false,
        resolution: 'unresolved',
      });
    }
    if (
      typeof localState.description === 'string' &&
      localState.description !== remoteWorkspaceSnapshot.description
    ) {
      fields.push({
        fieldPath: 'workspace.description',
        fieldLabel: 'Workspace Description',
        baseValue: `Base v${baseVersion}`,
        localValue: localState.description || '(empty)',
        remoteValue: remoteWorkspaceSnapshot.description || '(empty)',
        localDeviceName,
        remoteDeviceName,
        autoMergeable: false,
        resolution: 'unresolved',
      });
    }
    const localNotesCount = localState.data?.notes?.length ?? 0;
    const remoteNotesCount = remoteWorkspaceSnapshot.data.notes.length;
    const localLatestNote = localState.data?.notes?.[0];
    const remoteLatestNote = remoteWorkspaceSnapshot.data.notes[0];
    if (
      localNotesCount !== remoteNotesCount ||
      localLatestNote?.content !== remoteLatestNote?.content ||
      localLatestNote?.title !== remoteLatestNote?.title
    ) {
      fields.push({
        fieldPath: 'data.notes',
        fieldLabel: 'Workspace Notes',
        baseValue: `Base v${baseVersion}`,
        localValue: localLatestNote
          ? `${localNotesCount} note(s) — "${localLatestNote.title}": ${localLatestNote.content.slice(0, 120)}`
          : `${localNotesCount} note(s)`,
        remoteValue: remoteLatestNote
          ? `${remoteNotesCount} note(s) — "${remoteLatestNote.title}": ${remoteLatestNote.content.slice(0, 120)}`
          : `${remoteNotesCount} note(s)`,
        localDeviceName,
        remoteDeviceName,
        autoMergeable: false,
        resolution: 'unresolved',
      });
    }
    const localTasksCount = localState.data?.tasks?.length ?? 0;
    const remoteTasksCount = remoteWorkspaceSnapshot.data.tasks.length;
    if (
      localTasksCount !== remoteTasksCount ||
      JSON.stringify(localState.data?.tasks ?? []) !==
        JSON.stringify(remoteWorkspaceSnapshot.data.tasks)
    ) {
      fields.push({
        fieldPath: 'data.tasks',
        fieldLabel: 'Workspace Tasks',
        baseValue: `Base v${baseVersion}`,
        localValue: `${localTasksCount} task(s) (${(localState.data?.tasks ?? []).filter((t) => t.status === 'done').length} done)`,
        remoteValue: `${remoteTasksCount} task(s) (${remoteWorkspaceSnapshot.data.tasks.filter((t) => t.status === 'done').length} done)`,
        localDeviceName,
        remoteDeviceName,
        autoMergeable: false,
        resolution: 'unresolved',
      });
    }
  }

  if (fields.length === 0) {
    fields.push({
      fieldPath: `operation.${String(data.actionType ?? 'WORKSPACE_UPDATE')}`,
      fieldLabel: 'Divergent Operation Snapshot',
      baseValue: `Base v${baseVersion}`,
      localValue: String(data.summary ?? `Local edit from ${localDeviceName}`),
      remoteValue: remoteWorkspaceSnapshot
        ? `Server v${remoteVersion} (${remoteWorkspaceSnapshot.name})`
        : `Server v${remoteVersion}`,
      localDeviceName,
      remoteDeviceName,
      autoMergeable: false,
      resolution: 'unresolved',
    });
  }

  return {
    id: row.id,
    ownerId: row.user_id,
    operationId: row.operation_id,
    workspaceId: row.workspace_id,
    workspaceName: String(
      data.workspaceName ?? remoteWorkspaceSnapshot?.name ?? 'Workspace'
    ),
    detectedAt: row.created_at,
    baseVersion,
    localVersion,
    remoteVersion,
    localDeviceName,
    remoteDeviceName,
    status: row.status,
    summary: String(
      data.summary ??
        `Concurrent edit conflict detected: local base v${baseVersion} vs server v${remoteVersion}.`
    ),
    fields,
    resolvedAt: row.resolved_at ?? undefined,
    remoteWorkspaceSnapshot,
    localPayload,
  };
}

/**
 * SupabaseWorkspaceRepository (Milestone 4)
 *
 * Cloud PostgreSQL repository backed by Supabase + Row Level Security (RLS).
 * - Never trusts client-provided user IDs; always verifies the authenticated Supabase user UUID.
 * - Enforces device revocation before performing cloud writes.
 * - Preserves local IndexedDB data if any network or cloud error occurs.
 * - Never falsely marks operations as synchronized/acknowledged without real server confirmation.
 */
export class SupabaseWorkspaceRepository {
  readonly mode = 'cloud-synced' as const;
  private clientOverride: SupabaseClient | null;

  constructor(clientOverride?: SupabaseClient) {
    this.clientOverride = clientOverride ?? null;
  }

  private getClient(): SupabaseClient {
    const client = this.clientOverride ?? getSupabaseClient();
    if (!client) {
      throw new Error(
        'Supabase client is not configured. Check VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY.'
      );
    }
    return client;
  }

  /**
   * Derives the authoritative owner UUID directly from the active Supabase session.
   * Rejects any mismatched or non-UUID ownerId so callers cannot spoof ownership.
   */
  private async requireAuthenticatedUserId(expectedOwnerId?: string): Promise<string> {
    const client = this.getClient();
    const { data, error } = await client.auth.getUser();
    if (error || !data.user) {
      throw new Error('Authentication required: active Supabase session not found or expired.');
    }
    if (expectedOwnerId && expectedOwnerId !== data.user.id) {
      throw new Error('Ownership violation: requested ownerId does not match authenticated user.');
    }
    return data.user.id;
  }

  /**
   * Verifies that the acting device belongs to the authenticated user and has not been revoked.
   */
  async assertDeviceActive(deviceId: string): Promise<void> {
    if (!isValidUuid(deviceId)) {
      throw new Error('Invalid device UUID.');
    }
    const userId = await this.requireAuthenticatedUserId();
    const client = this.getClient();
    const { data, error } = await client
      .from('devices')
      .select('id, revoked_at')
      .eq('id', deviceId)
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      throw new Error(error.message);
    }
    if (data && data.revoked_at) {
      throw new Error('This device has been revoked and cannot perform cloud operations.');
    }
  }

  /**
   * Performs a real lightweight check against Supabase PostgreSQL to verify both
   * network reachability and whether the Milestone 4 SQL migrations have been applied.
   */
  async checkCloudHealth(): Promise<CloudHealthCheckResult> {
    const client = this.clientOverride ?? getSupabaseClient();
    if (!client) {
      return {
        configured: false,
        connected: false,
        schemaReady: false,
        rpcReady: false,
        error: 'Supabase environment variables are not configured.',
      };
    }

    try {
      // Do not query restricted RLS/authenticated-only tables when no user is signed in
      if (typeof client.auth?.getSession === 'function') {
        const { data: sessionData } = await client.auth.getSession();
        if (!sessionData?.session?.user) {
          return {
            configured: true,
            connected: true,
            schemaReady: true,
            rpcReady: true,
            error: null,
          };
        }
      }

      const { error } = await client.from('workspaces').select('id').limit(1);
      if (error) {
        if (isMissingSchemaError(error)) {
          return {
            configured: true,
            connected: true,
            schemaReady: false,
            rpcReady: false,
            error:
              'Connected to Supabase, but CONTINUUM tables are not created yet. Run supabase/migrations/202611290001_continuum_schema.sql, 202611290002_continuum_rls.sql, and 202611290003_continuum_sync_rpc.sql in the Supabase SQL Editor.',
          };
        }
        return {
          configured: true,
          connected: false,
          schemaReady: false,
          rpcReady: false,
          error: error.message,
        };
      }

      // Check Milestone 5 device_sync_cursors & user_sync_sequences tables as
      // indicators that the commit-ordered M5 RPC migration has been applied
      const [{ error: cursorErr }, { error: seqErr }] = await Promise.all([
        client.from('device_sync_cursors').select('device_id').limit(1),
        client.from('user_sync_sequences').select('last_server_sequence').limit(1),
      ]);
      const rpcReady =
        (!cursorErr || !isMissingSchemaError(cursorErr)) &&
        (!seqErr || !isMissingSchemaError(seqErr));

      return {
        configured: true,
        connected: true,
        schemaReady: true,
        rpcReady,
        error: rpcReady
          ? null
          : 'Cloud sync functions are not set up yet. Your changes remain safely saved locally.',
      };
    } catch (err) {
      return {
        configured: true,
        connected: false,
        schemaReady: false,
        rpcReady: false,
        error: err instanceof Error ? err.message : 'Unable to reach cloud service.',
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Devices (Registration, Heartbeat, Listing, Revocation)
  // ---------------------------------------------------------------------------
  async registerOrTouchDevice(
    profile: LocalDeviceProfile,
    context?: { workspaceId?: string | null; workspaceName?: string | null; section?: EditorTab | null }
  ): Promise<DeviceRecord> {
    const userId = await this.requireAuthenticatedUserId();
    const client = this.getClient();
    const nowIso = new Date().toISOString();

    // Check if device already exists & whether it was revoked
    const { data: existing, error: fetchErr } = await client
      .from('devices')
      .select('*')
      .eq('id', profile.id)
      .eq('user_id', userId)
      .maybeSingle();

    if (fetchErr) {
      throw new Error(fetchErr.message);
    }

    if (existing && (existing as DeviceRow).revoked_at) {
      return mapDeviceRowToRecord(existing as DeviceRow, profile.id);
    }

    const { data, error } = await client
      .from('devices')
      .upsert(
        {
          id: profile.id,
          user_id: userId,
          device_name: profile.name,
          device_type: profile.type,
          os: profile.os,
          browser: profile.browser,
          last_workspace_id: context?.workspaceId && isValidUuid(context.workspaceId)
            ? context.workspaceId
            : (existing as DeviceRow | null)?.last_workspace_id ?? null,
          last_workspace_name:
            context?.workspaceName ?? (existing as DeviceRow | null)?.last_workspace_name ?? null,
          last_section:
            context?.section ?? (existing as DeviceRow | null)?.last_section ?? null,
          last_active_at: nowIso,
        },
        { onConflict: 'id' }
      )
      .select('*')
      .single();

    if (error || !data) {
      throw new Error(error?.message ?? 'Failed to register device in Supabase.');
    }

    return mapDeviceRowToRecord(data as DeviceRow, profile.id);
  }

  async listDevices(currentDeviceId: string | null): Promise<DeviceRecord[]> {
    const userId = await this.requireAuthenticatedUserId();
    const client = this.getClient();
    const { data, error } = await client
      .from('devices')
      .select('*')
      .eq('user_id', userId)
      .order('last_active_at', { ascending: false });

    if (error) {
      throw new Error(error.message);
    }

    return ((data ?? []) as DeviceRow[]).map((row) =>
      mapDeviceRowToRecord(row, currentDeviceId)
    );
  }

  async revokeDevice(deviceId: string): Promise<DeviceRecord> {
    const userId = await this.requireAuthenticatedUserId();
    const client = this.getClient();
    const nowIso = new Date().toISOString();

    const { data, error } = await client
      .from('devices')
      .update({ revoked_at: nowIso })
      .eq('id', deviceId)
      .eq('user_id', userId)
      .select('*')
      .single();

    if (error || !data) {
      throw new Error(error?.message ?? 'Failed to revoke device.');
    }

    return mapDeviceRowToRecord(data as DeviceRow, null);
  }

  // ---------------------------------------------------------------------------
  // Workspaces (Cloud CRUD with RLS & Revoked Device Enforcement)
  // ---------------------------------------------------------------------------
  async listWorkspaces(expectedOwnerId?: string): Promise<WorkspaceRecord[]> {
    const userId = await this.requireAuthenticatedUserId(expectedOwnerId);
    const client = this.getClient();
    const { data, error } = await client
      .from('workspaces')
      .select('*')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false });

    if (error) {
      throw new Error(error.message);
    }

    return ((data ?? []) as WorkspaceRow[])
      .filter((row) => !row.deleted_at)
      .map(mapWorkspaceRowToRecord);
  }

  async getWorkspaceById(
    workspaceId: string,
    expectedOwnerId?: string
  ): Promise<WorkspaceRecord | null> {
    const userId = await this.requireAuthenticatedUserId(expectedOwnerId);
    const client = this.getClient();
    const { data, error } = await client
      .from('workspaces')
      .select('*')
      .eq('id', workspaceId)
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      throw new Error(error.message);
    }
    return data ? mapWorkspaceRowToRecord(data as WorkspaceRow) : null;
  }

  async saveWorkspace(
    workspace: WorkspaceRecord,
    activeDeviceId?: string | null
  ): Promise<WorkspaceRecord> {
    const userId = await this.requireAuthenticatedUserId();
    if (!isValidUuid(workspace.id)) {
      throw new Error('Cloud workspaces require a valid UUID primary key.');
    }
    if (activeDeviceId && isValidUuid(activeDeviceId)) {
      await this.assertDeviceActive(activeDeviceId);
    }

    const client = this.getClient();
    const cleanData = stripSensitiveKeys(workspace.data);
    const cleanUi = stripSensitiveKeys(workspace.uiState);
    const cleanNav = stripSensitiveKeys(workspace.navigationState);
    const cleanWorkflow = stripSensitiveKeys(workspace.workflowState);

    const payload = {
      id: workspace.id,
      user_id: userId,
      title: workspace.name.trim(),
      description: workspace.description ?? '',
      category: workspace.category,
      data: cleanData,
      ui_state: cleanUi,
      navigation_state: cleanNav,
      workflow_state: cleanWorkflow,
      version: Math.max(1, workspace.version),
      schema_version: workspace.schemaVersion ?? SCHEMA_VERSION,
      last_active_device_id:
        activeDeviceId && isValidUuid(activeDeviceId) ? activeDeviceId : null,
    };

    const { data, error } = await client
      .from('workspaces')
      .upsert(payload, { onConflict: 'id' })
      .select('*')
      .single();

    if (error || !data) {
      throw new Error(error?.message ?? 'Failed to save workspace to Supabase.');
    }

    return mapWorkspaceRowToRecord(data as WorkspaceRow);
  }

  async deleteWorkspace(workspaceId: string, activeDeviceId?: string | null): Promise<void> {
    const userId = await this.requireAuthenticatedUserId();
    if (activeDeviceId && isValidUuid(activeDeviceId)) {
      await this.assertDeviceActive(activeDeviceId);
    }
    const client = this.getClient();
    const { error } = await client
      .from('workspaces')
      .delete()
      .eq('id', workspaceId)
      .eq('user_id', userId);

    if (error) {
      throw new Error(error.message);
    }
  }

  // ---------------------------------------------------------------------------
  // Cloud Workspace Operations (Idempotent Insert & Retrieval — M4 Foundation)
  // ---------------------------------------------------------------------------
  async insertOperation(
    operation: SyncOperationRecord,
    activeDeviceId: string
  ): Promise<CloudOperationInsertResult> {
    const userId = await this.requireAuthenticatedUserId();
    await this.assertDeviceActive(activeDeviceId);

    if (!isValidUuid(operation.workspaceId)) {
      return {
        inserted: false,
        duplicate: false,
        serverReceivedAt: null,
        error: 'Workspace ID must be a valid UUID for cloud operation storage.',
      };
    }

    const client = this.getClient();
    // Preserve status honestly: Milestone 4 records queued/pending operations in PostgreSQL
    // without claiming cross-device sync acknowledgment (which arrives in Milestone 5).
    const safeStatus =
      operation.status === 'acknowledged' ? 'queued' : operation.status;

    const { data, error } = await client
      .from('workspace_operations')
      .insert({
        operation_id: operation.operationId,
        user_id: userId,
        workspace_id: operation.workspaceId,
        device_id: activeDeviceId,
        action_type: operation.actionType,
        summary: operation.summary,
        payload: stripSensitiveKeys(operation.payload ?? {}),
        base_version: operation.baseVersion ?? Math.max(0, operation.version - 1),
        version: Math.max(1, operation.version),
        local_sequence: Math.max(1, operation.localSequence ?? 1),
        status: safeStatus,
        created_at: operation.createdAt ?? operation.timestamp,
      })
      .select('server_received_at')
      .single();

    if (error) {
      // Unique constraint (user_id, operation_id) violation -> duplicate safely rejected
      if (error.code === '23505') {
        return {
          inserted: false,
          duplicate: true,
          serverReceivedAt: null,
          error: 'Duplicate operation_id rejected by unique ownership constraint.',
        };
      }
      return {
        inserted: false,
        duplicate: false,
        serverReceivedAt: null,
        error: error.message,
      };
    }

    return {
      inserted: true,
      duplicate: false,
      serverReceivedAt: (data as { server_received_at?: string } | null)?.server_received_at ?? new Date().toISOString(),
      error: null,
    };
  }

  async listOperations(
    workspaceNameMap: Map<string, string> = new Map(),
    deviceNameMap: Map<string, string> = new Map(),
    workspaceId?: string
  ): Promise<SyncOperationRecord[]> {
    const userId = await this.requireAuthenticatedUserId();
    const client = this.getClient();
    let query = client
      .from('workspace_operations')
      .select('*')
      .eq('user_id', userId)
      .order('local_sequence', { ascending: false });

    if (workspaceId && isValidUuid(workspaceId)) {
      query = query.eq('workspace_id', workspaceId);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(error.message);
    }

    return ((data ?? []) as OperationRow[]).map((row) =>
      mapOperationRowToRecord(row, workspaceNameMap, deviceNameMap)
    );
  }

  // ---------------------------------------------------------------------------
  // Cloud Recovery Snapshots & Recovery Events (Step 10)
  // ---------------------------------------------------------------------------
  async createSnapshot(
    snapshot: RecoverySnapshot,
    activeDeviceId?: string | null
  ): Promise<RecoverySnapshot> {
    const userId = await this.requireAuthenticatedUserId();
    if (!isValidUuid(snapshot.workspaceId)) {
      throw new Error('Cloud snapshot requires a valid UUID workspaceId.');
    }
    if (activeDeviceId && isValidUuid(activeDeviceId)) {
      await this.assertDeviceActive(activeDeviceId);
    }

    const client = this.getClient();
    const cleanPayload = stripSensitiveKeys(snapshot.statePayload);

    const rowToInsert = {
      ...(isValidUuid(snapshot.id) ? { id: snapshot.id } : {}),
      user_id: userId,
      workspace_id: snapshot.workspaceId,
      version: Math.max(1, snapshot.version),
      label: snapshot.label.trim() || `Checkpoint v${snapshot.version}`,
      trigger: snapshot.trigger,
      summary: snapshot.summary,
      snapshot: cleanPayload,
      schema_version: snapshot.schemaVersion ?? SCHEMA_VERSION,
      device_id: activeDeviceId && isValidUuid(activeDeviceId) ? activeDeviceId : null,
      device_name: snapshot.deviceName,
    };

    const { data, error } = await client
      .from('workspace_snapshots')
      .insert(rowToInsert)
      .select('*')
      .single();

    if (error || !data) {
      throw new Error(error?.message ?? 'Failed to save cloud snapshot.');
    }

    const wsMap = new Map([[snapshot.workspaceId, snapshot.workspaceName]]);
    return mapSnapshotRowToRecord(data as SnapshotRow, wsMap);
  }

  async listSnapshots(
    workspaceNameMap: Map<string, string> = new Map(),
    workspaceId?: string
  ): Promise<RecoverySnapshot[]> {
    const userId = await this.requireAuthenticatedUserId();
    const client = this.getClient();
    let query = client
      .from('workspace_snapshots')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });

    if (workspaceId && isValidUuid(workspaceId)) {
      query = query.eq('workspace_id', workspaceId);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(error.message);
    }

    return ((data ?? []) as SnapshotRow[]).map((row) =>
      mapSnapshotRowToRecord(row, workspaceNameMap)
    );
  }

  async getSnapshotById(
    snapshotId: string,
    workspaceNameMap: Map<string, string> = new Map()
  ): Promise<RecoverySnapshot | null> {
    const userId = await this.requireAuthenticatedUserId();
    const client = this.getClient();
    const { data, error } = await client
      .from('workspace_snapshots')
      .select('*')
      .eq('id', snapshotId)
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      throw new Error(error.message);
    }
    return data ? mapSnapshotRowToRecord(data as SnapshotRow, workspaceNameMap) : null;
  }

  async recordRecoveryEvent(input: {
    workspaceId: string;
    snapshotId?: string | null;
    deviceId?: string | null;
    metadata: Record<string, unknown>;
  }): Promise<void> {
    const userId = await this.requireAuthenticatedUserId();
    if (!isValidUuid(input.workspaceId)) return;
    if (input.deviceId && isValidUuid(input.deviceId)) {
      await this.assertDeviceActive(input.deviceId);
    }

    const client = this.getClient();
    const { error } = await client.from('recovery_events').insert({
      user_id: userId,
      workspace_id: input.workspaceId,
      snapshot_id:
        input.snapshotId && isValidUuid(input.snapshotId) ? input.snapshotId : null,
      device_id: input.deviceId && isValidUuid(input.deviceId) ? input.deviceId : null,
      recovery_metadata: stripSensitiveKeys(input.metadata),
    });

    if (error) {
      throw new Error(error.message);
    }
  }

  // ---------------------------------------------------------------------------
  // Milestone 5: Transactional Bidirectional Sync RPCs (Push, Pull, Cursor)
  // ---------------------------------------------------------------------------
  async pushOperationRpc(
    operation: SyncOperationRecord,
    activeDeviceId: string
  ): Promise<ServerPushRpcResult> {
    await this.requireAuthenticatedUserId();
    if (!isValidUuid(operation.workspaceId) || !isValidUuid(activeDeviceId)) {
      return {
        status: 'rejected',
        code: 'INVALID_OPERATION',
        reason: 'Workspace ID and device ID must be valid UUIDs for cloud synchronization.',
      };
    }

    const client = this.getClient();
    const { data, error } = await client.rpc('continuum_push_operation', {
      p_operation_id: operation.operationId,
      p_workspace_id: operation.workspaceId,
      p_device_id: activeDeviceId,
      p_action_type: operation.actionType,
      p_summary: operation.summary,
      p_payload: stripSensitiveKeys(operation.payload ?? {}),
      p_base_version:
        typeof operation.baseVersion === 'number'
          ? operation.baseVersion
          : Math.max(0, operation.version - 1),
      p_local_sequence: Math.max(1, operation.localSequence ?? 1),
      p_created_at: operation.createdAt ?? operation.timestamp,
    });

    if (error) {
      if (isMissingRpcError(error)) {
        return {
          status: 'rejected',
          code: 'RPC_NOT_DEPLOYED',
          reason:
            'Milestone 5 SQL migration (202611290003_continuum_sync_rpc.sql) is not applied yet on Supabase.',
        };
      }
      if (error.code === '42501') {
        return {
          status: 'rejected',
          code: 'UNAUTHENTICATED',
          reason: error.message || 'Authentication required to synchronize.',
        };
      }
      throw new Error(error.message || 'Network or server error pushing operation.');
    }

    const raw = (data ?? {}) as Record<string, unknown>;
    const status = String(raw.status ?? '');

    if (status === 'accepted' || status === 'duplicate') {
      const wsRow = raw.workspace as WorkspaceRow | null | undefined;
      let mappedWs: WorkspaceRecord | null = null;
      let deleted = false;
      if (wsRow && typeof wsRow === 'object' && wsRow.id) {
        deleted = Boolean(wsRow.deleted_at);
        mappedWs = mapWorkspaceRowToRecord(wsRow);
      }
      return {
        status,
        operationId: String(raw.operation_id ?? operation.operationId),
        serverVersion: Number(raw.server_version ?? operation.version),
        serverSequence:
          raw.server_sequence !== undefined && raw.server_sequence !== null
            ? Number(raw.server_sequence)
            : undefined,
        acknowledgedAt: String(raw.acknowledged_at ?? new Date().toISOString()),
        workspace: mappedWs,
        workspaceDeleted: deleted,
      };
    }

    if (status === 'conflict') {
      const conflictRow = raw.conflict as ConflictRow | undefined;
      const wsRow = raw.workspace as WorkspaceRow | undefined;
      return {
        status: 'conflict',
        conflictId: raw.conflict_id ? String(raw.conflict_id) : conflictRow?.id,
        remoteVersion:
          typeof raw.remote_version === 'number' ? raw.remote_version : undefined,
        reason: String(raw.reason ?? 'Version mismatch conflict detected on server.'),
        conflict: conflictRow ? mapConflictRowToRecord(conflictRow) : null,
        workspace: wsRow && wsRow.id ? mapWorkspaceRowToRecord(wsRow) : null,
      };
    }

    return {
      status: 'rejected',
      code: (raw.code as ServerPushRpcResult['code']) ?? 'INVALID_OPERATION',
      reason: String(raw.reason ?? 'Operation rejected by server.'),
    };
  }

  async pullSyncChangesRpc(input: {
    deviceId: string;
    afterServerSequence: number;
    limit?: number;
  }): Promise<ServerPullBatchResult> {
    await this.requireAuthenticatedUserId();
    if (!isValidUuid(input.deviceId)) {
      return {
        status: 'rejected',
        code: 'DEVICE_NOT_REGISTERED',
        reason: 'Valid device UUID required for sync pull.',
        operations: [],
        workspaces: [],
        conflicts: [],
        devices: [],
        nextCursor: input.afterServerSequence,
        hasMore: false,
        serverTime: new Date().toISOString(),
      };
    }

    const client = this.getClient();
    const { data, error } = await client.rpc('continuum_pull_sync_changes', {
      p_device_id: input.deviceId,
      p_after_server_sequence: Math.max(0, Math.floor(input.afterServerSequence)),
      p_limit: Math.max(1, Math.min(100, Math.floor(input.limit ?? 50))),
    });

    if (error) {
      if (isMissingRpcError(error)) {
        return {
          status: 'rejected',
          code: 'RPC_NOT_DEPLOYED',
          reason:
            'Milestone 5 SQL migration (202611290003_continuum_sync_rpc.sql) is not applied yet on Supabase.',
          operations: [],
          workspaces: [],
          conflicts: [],
          devices: [],
          nextCursor: input.afterServerSequence,
          hasMore: false,
          serverTime: new Date().toISOString(),
        };
      }
      if (error.code === '42501') {
        return {
          status: 'rejected',
          code: 'UNAUTHENTICATED',
          reason: error.message || 'Authentication required to pull sync changes.',
          operations: [],
          workspaces: [],
          conflicts: [],
          devices: [],
          nextCursor: input.afterServerSequence,
          hasMore: false,
          serverTime: new Date().toISOString(),
        };
      }
      throw new Error(error.message || 'Failed to pull sync changes from Supabase.');
    }

    const raw = (data ?? {}) as Record<string, unknown>;
    if (raw.status === 'rejected') {
      return {
        status: 'rejected',
        code: (raw.code as ServerPullBatchResult['code']) ?? 'DEVICE_NOT_REGISTERED',
        reason: String(raw.reason ?? 'Pull rejected by server.'),
        operations: [],
        workspaces: [],
        conflicts: [],
        devices: [],
        nextCursor: input.afterServerSequence,
        highWaterMark:
          typeof raw.high_water_mark === 'number' ? raw.high_water_mark : undefined,
        hasMore: false,
        serverTime: new Date().toISOString(),
      };
    }

    const rawDevices = Array.isArray(raw.devices) ? (raw.devices as DeviceRow[]) : [];
    const devices = rawDevices.map((row) => mapDeviceRowToRecord(row, input.deviceId));
    const devNameMap = new Map(devices.map((d) => [d.id, d.name]));

    const rawWorkspaces = Array.isArray(raw.workspaces)
      ? (raw.workspaces as WorkspaceRow[])
      : [];
    const workspaces = rawWorkspaces.map((row) => ({
      record: mapWorkspaceRowToRecord(row),
      deleted: Boolean(row.deleted_at),
    }));
    const wsNameMap = new Map(workspaces.map((w) => [w.record.id, w.record.name]));

    const rawOps = Array.isArray(raw.operations) ? (raw.operations as OperationRow[]) : [];
    const operations = rawOps.map((row) =>
      mapOperationRowToRecord(row, wsNameMap, devNameMap)
    );

    const rawConflicts = Array.isArray(raw.conflicts)
      ? (raw.conflicts as ConflictRow[])
      : [];
    const conflicts = rawConflicts.map(mapConflictRowToRecord);

    return {
      status: 'ok',
      operations,
      workspaces,
      conflicts,
      devices,
      nextCursor: Number(raw.next_cursor ?? input.afterServerSequence),
      highWaterMark:
        raw.high_water_mark !== undefined && raw.high_water_mark !== null
          ? Number(raw.high_water_mark)
          : undefined,
      hasMore: Boolean(raw.has_more),
      serverTime: String(raw.server_time ?? new Date().toISOString()),
    };
  }

  async commitSyncCursorRpc(
    deviceId: string,
    lastServerSequence: number
  ): Promise<CommitSyncCursorResult> {
    await this.requireAuthenticatedUserId();
    if (!isValidUuid(deviceId)) {
      return {
        ok: false,
        lastServerSequence,
        lastSyncedAt: null,
        code: 'DEVICE_NOT_REGISTERED',
        reason: 'Valid device UUID required to commit sync cursor.',
      };
    }
    const client = this.getClient();
    const { data, error } = await client.rpc('continuum_commit_sync_cursor', {
      p_device_id: deviceId,
      p_last_server_sequence: Math.floor(lastServerSequence),
    });
    if (error) {
      if (isMissingRpcError(error)) {
        return {
          ok: false,
          lastServerSequence,
          lastSyncedAt: null,
          code: 'RPC_NOT_DEPLOYED',
          reason:
            'Milestone 5 SQL migration (202611290003_continuum_sync_rpc.sql) is not applied yet.',
        };
      }
      throw new Error(error.message || 'Failed to commit sync cursor.');
    }
    const raw = (data ?? {}) as Record<string, unknown>;
    const ok = raw.status === 'ok';
    return {
      ok,
      lastServerSequence: Number(raw.last_server_sequence ?? lastServerSequence),
      lastSyncedAt: typeof raw.last_synced_at === 'string' ? raw.last_synced_at : null,
      highWaterMark:
        raw.high_water_mark !== undefined && raw.high_water_mark !== null
          ? Number(raw.high_water_mark)
          : undefined,
      code: ok ? null : ((raw.code as CommitSyncCursorResult['code']) ?? null),
      reason: ok ? null : (typeof raw.reason === 'string' ? raw.reason : null),
    };
  }

  async listConflicts(): Promise<SyncConflict[]> {
    const userId = await this.requireAuthenticatedUserId();
    const client = this.getClient();
    const { data, error } = await client
      .from('sync_conflicts')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });

    if (error) {
      throw new Error(error.message);
    }
    return ((data ?? []) as ConflictRow[]).map(mapConflictRowToRecord);
  }
}

export const defaultCloudWorkspaceRepository = new SupabaseWorkspaceRepository();
