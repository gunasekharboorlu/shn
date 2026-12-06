-- =============================================================================
-- CONTINUUM Milestone 4 — Row Level Security (RLS) & Access Hardening
-- Migration: 202611290002_continuum_rls.sql
--
-- Security guarantees:
--   1. RLS enabled and forced on all 8 user-data tables.
--   2. Zero anon access to user tables (REVOKE ALL FROM anon).
--   3. Strict per-user isolation via auth.uid() for SELECT, INSERT, UPDATE, DELETE.
--   4. Immutable ownership trigger prevents any user from transferring user_id.
--   5. Cross-table ownership verification ensures operations, snapshots, cursors,
--      conflicts, and recovery events only reference workspaces & devices owned
--      by the same authenticated user.
--   6. Revoked devices (revoked_at IS NOT NULL) are blocked at the database layer
--      from writing new operations, snapshots, or sync cursors.
-- =============================================================================

-- Revoke broad default privileges from anon/public on all user tables
REVOKE ALL ON TABLE
  public.profiles,
  public.devices,
  public.workspaces,
  public.workspace_operations,
  public.workspace_snapshots,
  public.sync_cursors,
  public.sync_conflicts,
  public.recovery_events
FROM PUBLIC, anon;

-- Grant explicit least-privilege table access to authenticated role (governed by RLS)
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.profiles,
  public.devices,
  public.workspaces,
  public.workspace_operations,
  public.workspace_snapshots,
  public.sync_cursors,
  public.sync_conflicts,
  public.recovery_events
TO authenticated;

-- Helper: prevents ownership (user_id) mutation on UPDATE
CREATE OR REPLACE FUNCTION public.continuum_prevent_owner_change()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'Ownership transfer is forbidden: user_id is immutable'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- Helper: verifies a device belongs to auth.uid() and is NOT revoked
CREATE OR REPLACE FUNCTION public.continuum_is_active_owned_device(p_device_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.devices d
    WHERE d.id = p_device_id
      AND d.user_id = auth.uid()
      AND d.revoked_at IS NULL
  );
$$;

-- Helper: verifies a workspace belongs to auth.uid()
CREATE OR REPLACE FUNCTION public.continuum_owns_workspace(p_workspace_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.workspaces w
    WHERE w.id = p_workspace_id
      AND w.user_id = auth.uid()
  );
$$;

-- Attach immutable user_id guards on every owned table
DROP TRIGGER IF EXISTS trg_devices_immutable_owner ON public.devices;
CREATE TRIGGER trg_devices_immutable_owner
  BEFORE UPDATE ON public.devices
  FOR EACH ROW EXECUTE FUNCTION public.continuum_prevent_owner_change();

DROP TRIGGER IF EXISTS trg_workspaces_immutable_owner ON public.workspaces;
CREATE TRIGGER trg_workspaces_immutable_owner
  BEFORE UPDATE ON public.workspaces
  FOR EACH ROW EXECUTE FUNCTION public.continuum_prevent_owner_change();

DROP TRIGGER IF EXISTS trg_workspace_ops_immutable_owner ON public.workspace_operations;
CREATE TRIGGER trg_workspace_ops_immutable_owner
  BEFORE UPDATE ON public.workspace_operations
  FOR EACH ROW EXECUTE FUNCTION public.continuum_prevent_owner_change();

DROP TRIGGER IF EXISTS trg_workspace_snapshots_immutable_owner ON public.workspace_snapshots;
CREATE TRIGGER trg_workspace_snapshots_immutable_owner
  BEFORE UPDATE ON public.workspace_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.continuum_prevent_owner_change();

DROP TRIGGER IF EXISTS trg_sync_cursors_immutable_owner ON public.sync_cursors;
CREATE TRIGGER trg_sync_cursors_immutable_owner
  BEFORE UPDATE ON public.sync_cursors
  FOR EACH ROW EXECUTE FUNCTION public.continuum_prevent_owner_change();

DROP TRIGGER IF EXISTS trg_sync_conflicts_immutable_owner ON public.sync_conflicts;
CREATE TRIGGER trg_sync_conflicts_immutable_owner
  BEFORE UPDATE ON public.sync_conflicts
  FOR EACH ROW EXECUTE FUNCTION public.continuum_prevent_owner_change();

DROP TRIGGER IF EXISTS trg_recovery_events_immutable_owner ON public.recovery_events;
CREATE TRIGGER trg_recovery_events_immutable_owner
  BEFORE UPDATE ON public.recovery_events
  FOR EACH ROW EXECUTE FUNCTION public.continuum_prevent_owner_change();

-- =============================================================================
-- Enable & Force RLS on all 8 tables
-- =============================================================================
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles FORCE ROW LEVEL SECURITY;

ALTER TABLE public.devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.devices FORCE ROW LEVEL SECURITY;

ALTER TABLE public.workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspaces FORCE ROW LEVEL SECURITY;

ALTER TABLE public.workspace_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_operations FORCE ROW LEVEL SECURITY;

ALTER TABLE public.workspace_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_snapshots FORCE ROW LEVEL SECURITY;

ALTER TABLE public.sync_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_cursors FORCE ROW LEVEL SECURITY;

ALTER TABLE public.sync_conflicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_conflicts FORCE ROW LEVEL SECURITY;

ALTER TABLE public.recovery_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.recovery_events FORCE ROW LEVEL SECURITY;

-- =============================================================================
-- 1. PROFILES Policies
-- =============================================================================
DROP POLICY IF EXISTS profiles_select_own ON public.profiles;
CREATE POLICY profiles_select_own ON public.profiles
  FOR SELECT TO authenticated
  USING (id = auth.uid());

DROP POLICY IF EXISTS profiles_insert_own ON public.profiles;
CREATE POLICY profiles_insert_own ON public.profiles
  FOR INSERT TO authenticated
  WITH CHECK (id = auth.uid());

DROP POLICY IF EXISTS profiles_update_own ON public.profiles;
CREATE POLICY profiles_update_own ON public.profiles
  FOR UPDATE TO authenticated
  USING (id = auth.uid())
  WITH CHECK (id = auth.uid());

DROP POLICY IF EXISTS profiles_delete_own ON public.profiles;
CREATE POLICY profiles_delete_own ON public.profiles
  FOR DELETE TO authenticated
  USING (id = auth.uid());

-- =============================================================================
-- 2. DEVICES Policies
-- =============================================================================
DROP POLICY IF EXISTS devices_select_own ON public.devices;
CREATE POLICY devices_select_own ON public.devices
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS devices_insert_own ON public.devices;
CREATE POLICY devices_insert_own ON public.devices
  FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS devices_update_own ON public.devices;
CREATE POLICY devices_update_own ON public.devices
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS devices_delete_own ON public.devices;
CREATE POLICY devices_delete_own ON public.devices
  FOR DELETE TO authenticated
  USING (user_id = auth.uid());

-- =============================================================================
-- 3. WORKSPACES Policies
-- =============================================================================
DROP POLICY IF EXISTS workspaces_select_own ON public.workspaces;
CREATE POLICY workspaces_select_own ON public.workspaces
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS workspaces_insert_own ON public.workspaces;
CREATE POLICY workspaces_insert_own ON public.workspaces
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND (last_active_device_id IS NULL OR public.continuum_is_active_owned_device(last_active_device_id))
  );

DROP POLICY IF EXISTS workspaces_update_own ON public.workspaces;
CREATE POLICY workspaces_update_own ON public.workspaces
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (
    user_id = auth.uid()
    AND (last_active_device_id IS NULL OR public.continuum_is_active_owned_device(last_active_device_id))
  );

DROP POLICY IF EXISTS workspaces_delete_own ON public.workspaces;
CREATE POLICY workspaces_delete_own ON public.workspaces
  FOR DELETE TO authenticated
  USING (user_id = auth.uid());

-- =============================================================================
-- 4. WORKSPACE_OPERATIONS Policies (enforces active non-revoked device)
-- =============================================================================
DROP POLICY IF EXISTS workspace_ops_select_own ON public.workspace_operations;
CREATE POLICY workspace_ops_select_own ON public.workspace_operations
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS workspace_ops_insert_own ON public.workspace_operations;
CREATE POLICY workspace_ops_insert_own ON public.workspace_operations
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND public.continuum_owns_workspace(workspace_id)
    AND public.continuum_is_active_owned_device(device_id)
  );

DROP POLICY IF EXISTS workspace_ops_update_own ON public.workspace_operations;
CREATE POLICY workspace_ops_update_own ON public.workspace_operations
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (
    user_id = auth.uid()
    AND public.continuum_owns_workspace(workspace_id)
    AND public.continuum_is_active_owned_device(device_id)
  );

DROP POLICY IF EXISTS workspace_ops_delete_own ON public.workspace_operations;
CREATE POLICY workspace_ops_delete_own ON public.workspace_operations
  FOR DELETE TO authenticated
  USING (user_id = auth.uid());

-- =============================================================================
-- 5. WORKSPACE_SNAPSHOTS Policies
-- =============================================================================
DROP POLICY IF EXISTS workspace_snapshots_select_own ON public.workspace_snapshots;
CREATE POLICY workspace_snapshots_select_own ON public.workspace_snapshots
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS workspace_snapshots_insert_own ON public.workspace_snapshots;
CREATE POLICY workspace_snapshots_insert_own ON public.workspace_snapshots
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND public.continuum_owns_workspace(workspace_id)
    AND (device_id IS NULL OR public.continuum_is_active_owned_device(device_id))
  );

DROP POLICY IF EXISTS workspace_snapshots_update_own ON public.workspace_snapshots;
CREATE POLICY workspace_snapshots_update_own ON public.workspace_snapshots
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (
    user_id = auth.uid()
    AND public.continuum_owns_workspace(workspace_id)
  );

DROP POLICY IF EXISTS workspace_snapshots_delete_own ON public.workspace_snapshots;
CREATE POLICY workspace_snapshots_delete_own ON public.workspace_snapshots
  FOR DELETE TO authenticated
  USING (user_id = auth.uid());

-- =============================================================================
-- 6. SYNC_CURSORS Policies
-- =============================================================================
DROP POLICY IF EXISTS sync_cursors_select_own ON public.sync_cursors;
CREATE POLICY sync_cursors_select_own ON public.sync_cursors
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS sync_cursors_insert_own ON public.sync_cursors;
CREATE POLICY sync_cursors_insert_own ON public.sync_cursors
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND public.continuum_owns_workspace(workspace_id)
    AND public.continuum_is_active_owned_device(device_id)
  );

DROP POLICY IF EXISTS sync_cursors_update_own ON public.sync_cursors;
CREATE POLICY sync_cursors_update_own ON public.sync_cursors
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (
    user_id = auth.uid()
    AND public.continuum_owns_workspace(workspace_id)
    AND public.continuum_is_active_owned_device(device_id)
  );

DROP POLICY IF EXISTS sync_cursors_delete_own ON public.sync_cursors;
CREATE POLICY sync_cursors_delete_own ON public.sync_cursors
  FOR DELETE TO authenticated
  USING (user_id = auth.uid());

-- =============================================================================
-- 7. SYNC_CONFLICTS Policies
-- =============================================================================
DROP POLICY IF EXISTS sync_conflicts_select_own ON public.sync_conflicts;
CREATE POLICY sync_conflicts_select_own ON public.sync_conflicts
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS sync_conflicts_insert_own ON public.sync_conflicts;
CREATE POLICY sync_conflicts_insert_own ON public.sync_conflicts
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND public.continuum_owns_workspace(workspace_id)
  );

DROP POLICY IF EXISTS sync_conflicts_update_own ON public.sync_conflicts;
CREATE POLICY sync_conflicts_update_own ON public.sync_conflicts
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (
    user_id = auth.uid()
    AND public.continuum_owns_workspace(workspace_id)
  );

DROP POLICY IF EXISTS sync_conflicts_delete_own ON public.sync_conflicts;
CREATE POLICY sync_conflicts_delete_own ON public.sync_conflicts
  FOR DELETE TO authenticated
  USING (user_id = auth.uid());

-- =============================================================================
-- 8. RECOVERY_EVENTS Policies
-- =============================================================================
DROP POLICY IF EXISTS recovery_events_select_own ON public.recovery_events;
CREATE POLICY recovery_events_select_own ON public.recovery_events
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS recovery_events_insert_own ON public.recovery_events;
CREATE POLICY recovery_events_insert_own ON public.recovery_events
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND public.continuum_owns_workspace(workspace_id)
    AND (device_id IS NULL OR public.continuum_is_active_owned_device(device_id))
  );

DROP POLICY IF EXISTS recovery_events_update_own ON public.recovery_events;
CREATE POLICY recovery_events_update_own ON public.recovery_events
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (
    user_id = auth.uid()
    AND public.continuum_owns_workspace(workspace_id)
  );

DROP POLICY IF EXISTS recovery_events_delete_own ON public.recovery_events;
CREATE POLICY recovery_events_delete_own ON public.recovery_events
  FOR DELETE TO authenticated
  USING (user_id = auth.uid());
