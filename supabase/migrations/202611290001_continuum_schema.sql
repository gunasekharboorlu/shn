-- =============================================================================
-- CONTINUUM Milestone 4 — PostgreSQL Core Schema Migration
-- Migration: 202611290001_continuum_schema.sql
--
-- Tables created:
--   1. public.profiles
--   2. public.devices
--   3. public.workspaces
--   4. public.workspace_operations
--   5. public.workspace_snapshots
--   6. public.sync_cursors
--   7. public.sync_conflicts
--   8. public.recovery_events
--
-- Domain mapping notes:
--   - WorkspaceRecord.name -> workspaces.title
--   - WorkspaceRecord.data / uiState / navigationState / workflowState
--     -> JSONB columns data / ui_state / navigation_state / workflow_state
--   - Ownership is always derived from auth.users(id) UUID (never demo IDs)
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Shared trigger helper to keep updated_at accurate on every UPDATE
CREATE OR REPLACE FUNCTION public.continuum_set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = timezone('utc', now());
  RETURN NEW;
END;
$$;

-- -----------------------------------------------------------------------------
-- 1. PROFILES (1:1 with auth.users)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'Workspace Owner',
  organization TEXT NOT NULL DEFAULT '',
  avatar_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

DROP TRIGGER IF EXISTS trg_profiles_updated_at ON public.profiles;
CREATE TRIGGER trg_profiles_updated_at
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.continuum_set_updated_at();

-- Automatically provision a profile row whenever a new auth.users row is created
CREATE OR REPLACE FUNCTION public.continuum_handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.profiles (id, display_name, organization, avatar_url)
  VALUES (
    NEW.id,
    COALESCE(NULLIF(trim(NEW.raw_user_meta_data ->> 'full_name'), ''), split_part(COALESCE(NEW.email, 'User'), '@', 1)),
    COALESCE(NULLIF(trim(NEW.raw_user_meta_data ->> 'organization'), ''), ''),
    NEW.raw_user_meta_data ->> 'avatar_url'
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created_continuum ON auth.users;
CREATE TRIGGER on_auth_user_created_continuum
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.continuum_handle_new_user();

-- -----------------------------------------------------------------------------
-- 2. DEVICES (registered browser/device instances per authenticated user)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  device_name TEXT NOT NULL CHECK (char_length(trim(device_name)) > 0),
  device_type TEXT NOT NULL CHECK (device_type IN ('laptop', 'desktop', 'tablet', 'mobile')),
  os TEXT NOT NULL DEFAULT 'Web Browser',
  browser TEXT NOT NULL DEFAULT 'CONTINUUM Web',
  last_workspace_id UUID,
  last_workspace_name TEXT,
  last_section TEXT,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS idx_devices_user_id ON public.devices (user_id);
CREATE INDEX IF NOT EXISTS idx_devices_user_active ON public.devices (user_id, last_active_at DESC);
CREATE INDEX IF NOT EXISTS idx_devices_user_not_revoked ON public.devices (user_id) WHERE revoked_at IS NULL;

-- -----------------------------------------------------------------------------
-- 3. WORKSPACES (authoritative cloud workspace state)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(trim(title)) >= 2),
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL CHECK (category IN ('Engineering', 'Product', 'Research', 'Design', 'Operations')),
  data JSONB NOT NULL DEFAULT '{"notes":[],"tasks":[],"widgets":[]}'::jsonb,
  ui_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  navigation_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  workflow_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  schema_version INTEGER NOT NULL DEFAULT 2 CHECK (schema_version >= 1),
  last_active_device_id UUID REFERENCES public.devices(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS idx_workspaces_user_id ON public.workspaces (user_id);
CREATE INDEX IF NOT EXISTS idx_workspaces_user_updated ON public.workspaces (user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspaces_user_category ON public.workspaces (user_id, category);

DROP TRIGGER IF EXISTS trg_workspaces_updated_at ON public.workspaces;
CREATE TRIGGER trg_workspaces_updated_at
  BEFORE UPDATE ON public.workspaces
  FOR EACH ROW
  EXECUTE FUNCTION public.continuum_set_updated_at();

-- -----------------------------------------------------------------------------
-- 4. WORKSPACE_OPERATIONS (idempotent durable operation log)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.workspace_operations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id TEXT NOT NULL CHECK (char_length(trim(operation_id)) > 0),
  user_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE RESTRICT,
  action_type TEXT NOT NULL CHECK (
    action_type IN (
      'WORKSPACE_CREATE',
      'WORKSPACE_UPDATE',
      'NOTE_UPDATE',
      'TASK_UPDATE',
      'WIDGET_UPDATE',
      'WORKFLOW_STEP',
      'UI_CONTEXT_CAPTURE',
      'SNAPSHOT_RESTORE',
      'CONFLICT_RESOLVE'
    )
  ),
  summary TEXT NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  base_version INTEGER NOT NULL DEFAULT 0 CHECK (base_version >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  local_sequence BIGINT NOT NULL CHECK (local_sequence >= 1),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (
    status IN ('pending_local', 'queued', 'sending', 'acknowledged', 'retry_required', 'conflict', 'failed')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  server_received_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  CONSTRAINT uq_workspace_operations_user_opid UNIQUE (user_id, operation_id)
);

CREATE INDEX IF NOT EXISTS idx_workspace_ops_user_workspace_seq
  ON public.workspace_operations (user_id, workspace_id, local_sequence ASC);
CREATE INDEX IF NOT EXISTS idx_workspace_ops_user_created
  ON public.workspace_operations (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_ops_device
  ON public.workspace_operations (user_id, device_id);

-- -----------------------------------------------------------------------------
-- 5. WORKSPACE_SNAPSHOTS (versioned cloud recovery checkpoints)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.workspace_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  label TEXT NOT NULL DEFAULT 'Checkpoint',
  trigger TEXT NOT NULL DEFAULT 'manual' CHECK (
    trigger IN ('auto-checkpoint', 'manual', 'pre-restore', 'device-handoff')
  ),
  summary TEXT NOT NULL DEFAULT '',
  snapshot JSONB NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 2 CHECK (schema_version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  device_id UUID REFERENCES public.devices(id) ON DELETE SET NULL,
  device_name TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_workspace_snapshots_user_workspace_created
  ON public.workspace_snapshots (user_id, workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_snapshots_user_created
  ON public.workspace_snapshots (user_id, created_at DESC);

-- -----------------------------------------------------------------------------
-- 6. SYNC_CURSORS (per-device per-workspace acknowledgment watermarks for M5)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sync_cursors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  last_acknowledged_sequence BIGINT NOT NULL DEFAULT 0 CHECK (last_acknowledged_sequence >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  CONSTRAINT uq_sync_cursors_user_device_workspace UNIQUE (user_id, device_id, workspace_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_cursors_user_device
  ON public.sync_cursors (user_id, device_id);

DROP TRIGGER IF EXISTS trg_sync_cursors_updated_at ON public.sync_cursors;
CREATE TRIGGER trg_sync_cursors_updated_at
  BEFORE UPDATE ON public.sync_cursors
  FOR EACH ROW
  EXECUTE FUNCTION public.continuum_set_updated_at();

-- -----------------------------------------------------------------------------
-- 7. SYNC_CONFLICTS (divergent edit records for M6 conflict resolution)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sync_conflicts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  conflict_data JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_sync_conflicts_user_status
  ON public.sync_conflicts (user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sync_conflicts_workspace
  ON public.sync_conflicts (user_id, workspace_id);

-- -----------------------------------------------------------------------------
-- 8. RECOVERY_EVENTS (audit trail for snapshot restores & cross-device handoffs)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.recovery_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  snapshot_id UUID REFERENCES public.workspace_snapshots(id) ON DELETE SET NULL,
  device_id UUID REFERENCES public.devices(id) ON DELETE SET NULL,
  recovery_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS idx_recovery_events_user_workspace_created
  ON public.recovery_events (user_id, workspace_id, created_at DESC);
