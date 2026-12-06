-- =============================================================================
-- CONTINUUM Milestone 5 — Hardened Atomic Bidirectional Sync Migration
-- Migration: 202611290003_continuum_sync_rpc.sql
--
-- SAFE TO RUN ON:
--   - Fresh Milestone 4 databases (migrations 001 + 002 applied)
--   - Existing early Milestone 5 databases (previously ran BIGSERIAL version)
--   - Re-execution on already-upgraded Milestone 5 databases (idempotent)
--
-- Migration Execution Safety Guarantees:
--   1. Entire migration executes inside ONE explicit atomic transaction
--      (`BEGIN; ... COMMIT;`) with `SET LOCAL lock_timeout = '15s'`. Any error
--      rolls back EVERY change completely.
--   2. Acquires table locks (`workspaces`, `workspace_operations`,
--      `sync_conflicts`, and existing `device_sync_cursors`,
--      `user_sync_sequences`, `continuum_internal.device_pull_receipts`) at the
--      start of the transaction BEFORE removing the old BIGSERIAL default or
--      sequence, in canonical RPC lock order to avoid deadlocks.
--   3. Holds all locks continuously until backfill, NOT NULL, CHECK, UNIQUE,
--      hardened ACLs/RLS, internal helpers, triggers, and all replacement RPCs
--      commit atomically.
--   4. Preserves ALL existing workspaces, devices, operation IDs, valid
--      sequence history, sync conflicts, and valid device cursors.
--
-- Hardened Privilege-Separation Architecture (Zero Custom GUC Flags):
--   - `authenticated` has SELECT-ONLY privileges on:
--       * `public.workspace_operations` (INSERT, UPDATE, DELETE, TRUNCATE revoked)
--       * `public.device_sync_cursors`  (INSERT, UPDATE, DELETE, TRUNCATE revoked)
--       * `public.user_sync_sequences`  (INSERT, UPDATE, DELETE, TRUNCATE revoked)
--     Direct PostgREST inserts/updates/deletes against these three tables are
--     impossible (`42501 permission denied`).
--   - Non-exposed schema `continuum_internal` (USAGE and all object privileges
--     revoked from PUBLIC, anon, authenticated) owns:
--       * `continuum_internal.device_pull_receipts` — tracks the highest
--         committed `server_sequence` actually downloaded by each `(user_id, device_id)`
--         via `continuum_pull_sync_changes`.
--       * `continuum_internal.append_validated_operation(...)` — internal writer
--         invoked exclusively by `public.continuum_push_operation`.
--       * `continuum_internal.record_device_pull_receipt(...)` — internal writer
--         invoked exclusively by `public.continuum_pull_sync_changes`.
--       * `continuum_internal.commit_validated_sync_cursor(...)` — internal writer
--         invoked exclusively by `public.continuum_commit_sync_cursor`, verifying
--         both the user's committed server high-water mark AND the device's
--         pull receipt before advancing `public.device_sync_cursors`.
--   - Because PostgreSQL forbids a `SECURITY INVOKER` function running as
--     `authenticated` from writing to revoked tables or invoking functions in a
--     revoked `continuum_internal` schema, the three public sync RPCs execute
--     with tightly-scoped `SECURITY DEFINER`, immutable
--     `SET search_path = pg_catalog, public, continuum_internal`, strict
--     `auth.uid()` enforcement on every query, explicit active non-revoked device
--     verification, and least-privilege `GRANT EXECUTE ... TO authenticated`.
--   - Forced RLS remains enabled on all public tables so direct SELECTs and
--     Supabase Realtime streams remain strictly isolated per `auth.uid()`.
-- =============================================================================

BEGIN;

-- Fail cleanly and roll back if another maintenance session holds blocking locks
SET LOCAL lock_timeout = '15s';

-- -----------------------------------------------------------------------------
-- 1. ACQUIRE TRANSACTION-SCOPED TABLE LOCKS FIRST (HELD UNTIL COMMIT)
--
-- Acquired BEFORE dropping the old BIGSERIAL default/sequence or modifying any
-- schema object, ACL, trigger, or RPC. Matches canonical RPC table lock order
-- (`workspaces` -> `workspace_operations` -> `sync_conflicts` -> cursors/seqs)
-- so in-flight early-M5 calls complete cleanly without deadlock and concurrent
-- new writes wait until COMMIT.
-- -----------------------------------------------------------------------------
LOCK TABLE public.workspaces IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.workspace_operations IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.sync_conflicts IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF to_regclass('public.device_sync_cursors') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.device_sync_cursors IN ACCESS EXCLUSIVE MODE';
  END IF;

  IF to_regclass('public.user_sync_sequences') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.user_sync_sequences IN ACCESS EXCLUSIVE MODE';
  END IF;

  IF to_regclass('continuum_internal.device_pull_receipts') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE continuum_internal.device_pull_receipts IN ACCESS EXCLUSIVE MODE';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2. Non-Exposed Internal Schema (`continuum_internal`) & Pull Receipts Table
--    (Zero access for PUBLIC, anon, authenticated — not exposed by PostgREST)
-- -----------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS continuum_internal;
REVOKE ALL ON SCHEMA continuum_internal FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS continuum_internal.device_pull_receipts (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
  max_pulled_server_sequence BIGINT NOT NULL DEFAULT 0 CHECK (max_pulled_server_sequence >= 0),
  last_pulled_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  PRIMARY KEY (user_id, device_id)
);

LOCK TABLE continuum_internal.device_pull_receipts IN ACCESS EXCLUSIVE MODE;

REVOKE ALL ON TABLE continuum_internal.device_pull_receipts FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 3. Soft-delete column on workspaces (skip ALTER TABLE if already present on
--    early Milestone 5 databases to avoid unnecessary lock upgrades)
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'workspaces'
      AND column_name = 'deleted_at'
  ) THEN
    ALTER TABLE public.workspaces
      ADD COLUMN deleted_at TIMESTAMPTZ;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_workspaces_user_active
  ON public.workspaces (user_id, updated_at DESC)
  WHERE deleted_at IS NULL;

-- -----------------------------------------------------------------------------
-- 4. Durable Per-User Commit-Ordered Sequence Counter Table
--    (SELECT-only for `authenticated`; zero direct write grants; zero GUCs)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_sync_sequences (
  user_id UUID PRIMARY KEY DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  last_server_sequence BIGINT NOT NULL DEFAULT 0 CHECK (last_server_sequence >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

LOCK TABLE public.user_sync_sequences IN ACCESS EXCLUSIVE MODE;

-- Clean up any legacy GUC-based guard from earlier drafts
DROP TRIGGER IF EXISTS trg_user_sync_sequences_guard ON public.user_sync_sequences;
DROP FUNCTION IF EXISTS public.continuum_guard_user_sync_sequence();

DROP TRIGGER IF EXISTS trg_user_sync_sequences_updated_at ON public.user_sync_sequences;
CREATE TRIGGER trg_user_sync_sequences_updated_at
  BEFORE UPDATE ON public.user_sync_sequences
  FOR EACH ROW
  EXECUTE FUNCTION public.continuum_set_updated_at();

DROP TRIGGER IF EXISTS trg_user_sync_sequences_immutable_owner ON public.user_sync_sequences;
CREATE TRIGGER trg_user_sync_sequences_immutable_owner
  BEFORE UPDATE ON public.user_sync_sequences
  FOR EACH ROW
  EXECUTE FUNCTION public.continuum_prevent_owner_change();

CREATE OR REPLACE FUNCTION continuum_internal.prevent_user_sync_sequence_regression()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.last_server_sequence < OLD.last_server_sequence THEN
    RAISE EXCEPTION 'user_sync_sequences.last_server_sequence cannot decrease.'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION continuum_internal.prevent_user_sync_sequence_regression()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_user_sync_sequences_monotonic ON public.user_sync_sequences;
DROP FUNCTION IF EXISTS public.continuum_prevent_user_sync_sequence_regression();

CREATE TRIGGER trg_user_sync_sequences_monotonic
  BEFORE UPDATE ON public.user_sync_sequences
  FOR EACH ROW
  EXECUTE FUNCTION continuum_internal.prevent_user_sync_sequence_regression();

-- Strict least privilege: `authenticated` can ONLY SELECT its own row.
REVOKE ALL ON TABLE public.user_sync_sequences FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.user_sync_sequences TO authenticated;

ALTER TABLE public.user_sync_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_sync_sequences FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS user_sync_sequences_select_own ON public.user_sync_sequences;
CREATE POLICY user_sync_sequences_select_own ON public.user_sync_sequences
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS user_sync_sequences_insert_own ON public.user_sync_sequences;
DROP POLICY IF EXISTS user_sync_sequences_update_own ON public.user_sync_sequences;

DROP POLICY IF EXISTS user_sync_sequences_internal_insert ON public.user_sync_sequences;
CREATE POLICY user_sync_sequences_internal_insert ON public.user_sync_sequences
  FOR INSERT
  WITH CHECK (
    CURRENT_USER NOT IN ('anon', 'authenticated')
    AND (auth.uid() IS NULL OR public.user_sync_sequences.user_id = auth.uid())
  );

DROP POLICY IF EXISTS user_sync_sequences_internal_update ON public.user_sync_sequences;
CREATE POLICY user_sync_sequences_internal_update ON public.user_sync_sequences
  FOR UPDATE
  USING (
    CURRENT_USER NOT IN ('anon', 'authenticated')
    AND (auth.uid() IS NULL OR public.user_sync_sequences.user_id = auth.uid())
  )
  WITH CHECK (
    CURRENT_USER NOT IN ('anon', 'authenticated')
    AND (auth.uid() IS NULL OR public.user_sync_sequences.user_id = auth.uid())
  );

-- -----------------------------------------------------------------------------
-- 5. Device-Wide Monotonic Sync Cursor Table
--    (SELECT-only for `authenticated`; ALL writes restricted exclusively to the
--     validated `continuum_commit_sync_cursor` -> `continuum_internal` workflow)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.device_sync_cursors (
  user_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
  last_server_sequence BIGINT NOT NULL DEFAULT 0 CHECK (last_server_sequence >= 0),
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  PRIMARY KEY (user_id, device_id)
);

LOCK TABLE public.device_sync_cursors IN ACCESS EXCLUSIVE MODE;

CREATE INDEX IF NOT EXISTS idx_device_sync_cursors_user
  ON public.device_sync_cursors (user_id);

-- Drop guard trigger temporarily while locked so Step 7 clamping needs zero GUCs
DROP TRIGGER IF EXISTS trg_device_sync_cursors_guard ON public.device_sync_cursors;
DROP FUNCTION IF EXISTS public.continuum_guard_device_sync_cursor();

DROP TRIGGER IF EXISTS trg_device_sync_cursors_updated_at ON public.device_sync_cursors;
CREATE TRIGGER trg_device_sync_cursors_updated_at
  BEFORE UPDATE ON public.device_sync_cursors
  FOR EACH ROW
  EXECUTE FUNCTION public.continuum_set_updated_at();

DROP TRIGGER IF EXISTS trg_device_sync_cursors_immutable_owner ON public.device_sync_cursors;
CREATE TRIGGER trg_device_sync_cursors_immutable_owner
  BEFORE UPDATE ON public.device_sync_cursors
  FOR EACH ROW
  EXECUTE FUNCTION public.continuum_prevent_owner_change();

-- CRITICAL: Revoke direct INSERT, UPDATE, DELETE, TRUNCATE from `authenticated`.
-- Clients can inspect their own cursor (SELECT), but can advance it ONLY via
-- `public.continuum_commit_sync_cursor(...)` after pulling via `continuum_pull_sync_changes`.
REVOKE ALL ON TABLE public.device_sync_cursors FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.device_sync_cursors TO authenticated;

ALTER TABLE public.device_sync_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.device_sync_cursors FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS device_sync_cursors_select_own ON public.device_sync_cursors;
CREATE POLICY device_sync_cursors_select_own ON public.device_sync_cursors
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS device_sync_cursors_insert_own ON public.device_sync_cursors;
DROP POLICY IF EXISTS device_sync_cursors_update_own ON public.device_sync_cursors;
DROP POLICY IF EXISTS device_sync_cursors_delete_own ON public.device_sync_cursors;

DROP POLICY IF EXISTS device_sync_cursors_internal_insert ON public.device_sync_cursors;
CREATE POLICY device_sync_cursors_internal_insert ON public.device_sync_cursors
  FOR INSERT
  WITH CHECK (
    CURRENT_USER NOT IN ('anon', 'authenticated')
    AND (auth.uid() IS NULL OR public.device_sync_cursors.user_id = auth.uid())
    AND EXISTS (
      SELECT 1
      FROM public.devices d
      WHERE d.id = public.device_sync_cursors.device_id
        AND d.user_id = public.device_sync_cursors.user_id
        AND d.revoked_at IS NULL
    )
  );

DROP POLICY IF EXISTS device_sync_cursors_internal_update ON public.device_sync_cursors;
CREATE POLICY device_sync_cursors_internal_update ON public.device_sync_cursors
  FOR UPDATE
  USING (
    CURRENT_USER NOT IN ('anon', 'authenticated')
    AND (auth.uid() IS NULL OR public.device_sync_cursors.user_id = auth.uid())
  )
  WITH CHECK (
    CURRENT_USER NOT IN ('anon', 'authenticated')
    AND (auth.uid() IS NULL OR public.device_sync_cursors.user_id = auth.uid())
    AND EXISTS (
      SELECT 1
      FROM public.devices d
      WHERE d.id = public.device_sync_cursors.device_id
        AND d.user_id = public.device_sync_cursors.user_id
        AND d.revoked_at IS NULL
    )
  );

-- -----------------------------------------------------------------------------
-- 6. Prepare `public.workspace_operations` (ACCESS EXCLUSIVE lock already held)
--    - Remove old BIGSERIAL default & owned sequence safely under lock
--    - Revoke direct INSERT, UPDATE, DELETE, TRUNCATE from `authenticated` so
--      clients CANNOT bypass `continuum_push_operation` validation & conflict logic
-- -----------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_workspace_operations_server_sequence ON public.workspace_operations;
DROP TRIGGER IF EXISTS trg_workspace_operations_immutable_seq ON public.workspace_operations;
DROP FUNCTION IF EXISTS public.continuum_guard_operation_server_sequence();
DROP FUNCTION IF EXISTS public.continuum_allocate_operation_server_sequence();
DROP FUNCTION IF EXISTS public.continuum_prevent_operation_sequence_mutation();

-- Ensure plain BIGINT column exists (never BIGSERIAL)
ALTER TABLE public.workspace_operations
  ADD COLUMN IF NOT EXISTS server_sequence BIGINT;

-- Drop NOT NULL temporarily (safe for idempotent reruns) while holding ACCESS EXCLUSIVE
ALTER TABLE public.workspace_operations
  ALTER COLUMN server_sequence DROP NOT NULL;

-- Drop any legacy BIGSERIAL default and owned sequence cleanly while locked
DO $$
DECLARE
  v_serial_seq TEXT;
BEGIN
  v_serial_seq := pg_get_serial_sequence('public.workspace_operations', 'server_sequence');

  ALTER TABLE public.workspace_operations
    ALTER COLUMN server_sequence DROP DEFAULT;

  IF v_serial_seq IS NOT NULL THEN
    EXECUTE format('DROP SEQUENCE IF EXISTS %s', v_serial_seq);
  END IF;

  DROP SEQUENCE IF EXISTS public.workspace_operations_server_sequence_seq;
END $$;

DROP INDEX IF EXISTS public.uq_workspace_operations_server_sequence;
DROP INDEX IF EXISTS public.idx_workspace_operations_user_server_seq;

-- Extend action_type CHECK constraint to support WORKSPACE_DELETE
DO $$
DECLARE
  v_constraint_name TEXT;
BEGIN
  SELECT c.conname INTO v_constraint_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'public'
    AND t.relname = 'workspace_operations'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%action_type%';

  IF v_constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.workspace_operations DROP CONSTRAINT %I', v_constraint_name);
  END IF;
END $$;

ALTER TABLE public.workspace_operations
  ADD CONSTRAINT chk_workspace_operations_action_type CHECK (
    action_type IN (
      'WORKSPACE_CREATE',
      'WORKSPACE_UPDATE',
      'WORKSPACE_DELETE',
      'NOTE_UPDATE',
      'TASK_UPDATE',
      'WIDGET_UPDATE',
      'WORKFLOW_STEP',
      'UI_CONTEXT_CAPTURE',
      'SNAPSHOT_RESTORE',
      'CONFLICT_RESOLVE'
    )
  );

-- CRITICAL: Revoke direct INSERT, UPDATE, DELETE, TRUNCATE from `authenticated`.
-- Authenticated clients can ONLY SELECT their own operations (RLS-protected,
-- supporting Realtime and activity history). New operations can be appended ONLY
-- through `public.continuum_push_operation(...)` -> `continuum_internal`.
REVOKE ALL ON TABLE public.workspace_operations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.workspace_operations TO authenticated;

ALTER TABLE public.workspace_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_operations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS workspace_ops_insert_own ON public.workspace_operations;
DROP POLICY IF EXISTS workspace_ops_update_own ON public.workspace_operations;
DROP POLICY IF EXISTS workspace_ops_delete_own ON public.workspace_operations;

DROP POLICY IF EXISTS workspace_ops_select_own ON public.workspace_operations;
CREATE POLICY workspace_ops_select_own ON public.workspace_operations
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS workspace_ops_internal_insert ON public.workspace_operations;
CREATE POLICY workspace_ops_internal_insert ON public.workspace_operations
  FOR INSERT
  WITH CHECK (
    CURRENT_USER NOT IN ('anon', 'authenticated')
    AND (auth.uid() IS NULL OR public.workspace_operations.user_id = auth.uid())
    AND EXISTS (
      SELECT 1
      FROM public.workspaces w
      WHERE w.id = public.workspace_operations.workspace_id
        AND w.user_id = public.workspace_operations.user_id
    )
    AND EXISTS (
      SELECT 1
      FROM public.devices d
      WHERE d.id = public.workspace_operations.device_id
        AND d.user_id = public.workspace_operations.user_id
        AND d.revoked_at IS NULL
    )
  );

-- -----------------------------------------------------------------------------
-- 7. Surgical Atomic Backfill & Safe Cursor Reconciliation
--    (ACCESS EXCLUSIVE locks still held continuously until COMMIT)
--
-- Repair Algorithm & Continuity Guarantees:
--   1. Preserves EVERY valid, unique, positive `server_sequence` verbatim, plus
--      the earliest deterministic canonical survivor (`rn = 1`) of any
--      duplicate `(user_id, server_sequence)` group.
--   2. Repairs ONLY rows with `NULL`, non-positive (`< 1`), or genuinely
--      duplicate (`rn > 1`) sequence values.
--   3. Assigns repaired rows deterministic new sequence numbers strictly above
--      each user's previous maximum (`GREATEST(pre_repair_op_max, uss.last_server_sequence)`),
--      ordered by `(server_received_at, created_at, local_sequence, id)`.
--   4. Explicitly verifies zero `NULL`/`< 1` rows and zero duplicate
--      `(user_id, server_sequence)` pairs remain before adding constraints.
--   5. Reconciles `public.device_sync_cursors` AND `continuum_internal.device_pull_receipts`
--      so NO device can ever skip operations after repair:
--        - Unaffected users (no duplicates): valid cursors `<= pre_repair_op_max`
--          are preserved untouched; out-of-range legacy cursors `> pre_repair_op_max`
--          are clamped to `pre_repair_op_max` so newly repaired rows (`> pre_repair_op_max`)
--          are never skipped.
--        - Duplicate-corrupted users (`min_dup_seq IS NOT NULL`): devices whose
--          cursor was already `>= min_dup_seq` could have missed the kept survivor
--          row at `min_dup_seq`, so their cursor AND pull receipt are explicitly
--          reconciled back to `GREATEST(0, min_dup_seq - 1)`. Devices with
--          cursors `< min_dup_seq` are preserved untouched.
--   6. Seeds/advances `public.user_sync_sequences` and explicitly verifies
--      every user's sequence counter is `>= MAX(workspace_operations.server_sequence)`.
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_invalid_count BIGINT;
  v_duplicate_count BIGINT;
  v_counter_mismatch_count BIGINT;
BEGIN
  -- Snapshot each user's pre-repair positive high-water mark, allocation base,
  -- earliest duplicate sequence (if any), and safe cursor ceiling before mutating.
  DROP TABLE IF EXISTS pg_temp.continuum_repair_plan;
  CREATE TEMP TABLE continuum_repair_plan (
    user_id UUID PRIMARY KEY,
    pre_repair_op_max BIGINT NOT NULL,
    alloc_base_seq BIGINT NOT NULL,
    min_dup_seq BIGINT,
    safe_cursor_cap BIGINT NOT NULL
  ) ON COMMIT DROP;

  INSERT INTO pg_temp.continuum_repair_plan (
    user_id,
    pre_repair_op_max,
    alloc_base_seq,
    min_dup_seq,
    safe_cursor_cap
  )
  WITH all_users AS (
    SELECT user_id FROM public.workspace_operations
    UNION
    SELECT user_id FROM public.user_sync_sequences
    UNION
    SELECT user_id FROM public.device_sync_cursors
    UNION
    SELECT user_id FROM continuum_internal.device_pull_receipts
  ),
  op_max AS (
    SELECT
      wo.user_id,
      COALESCE(MAX(wo.server_sequence) FILTER (WHERE wo.server_sequence >= 1), 0) AS max_pos_seq
    FROM public.workspace_operations wo
    GROUP BY wo.user_id
  ),
  dup_min AS (
    SELECT
      wo.user_id,
      MIN(wo.server_sequence) AS min_dup_seq
    FROM (
      SELECT user_id, server_sequence
      FROM public.workspace_operations
      WHERE server_sequence IS NOT NULL
        AND server_sequence >= 1
      GROUP BY user_id, server_sequence
      HAVING count(*) > 1
    ) wo
    GROUP BY wo.user_id
  )
  SELECT
    u.user_id,
    COALESCE(om.max_pos_seq, 0) AS pre_repair_op_max,
    GREATEST(
      COALESCE(om.max_pos_seq, 0),
      COALESCE(uss.last_server_sequence, 0)
    ) AS alloc_base_seq,
    dm.min_dup_seq,
    CASE
      WHEN dm.min_dup_seq IS NOT NULL THEN
        LEAST(COALESCE(om.max_pos_seq, 0), GREATEST(0, dm.min_dup_seq - 1))
      ELSE
        COALESCE(om.max_pos_seq, 0)
    END AS safe_cursor_cap
  FROM all_users u
  LEFT JOIN op_max om ON om.user_id = u.user_id
  LEFT JOIN public.user_sync_sequences uss ON uss.user_id = u.user_id
  LEFT JOIN dup_min dm ON dm.user_id = u.user_id;

  -- Step 7a: Mark ONLY non-positive (< 1) sequence values for repair
  UPDATE public.workspace_operations
  SET server_sequence = NULL
  WHERE server_sequence IS NOT NULL
    AND server_sequence < 1;

  -- Step 7b: Mark ONLY genuinely duplicate collision rows (dup_rank > 1) for
  -- repair. Every unique positive row AND the earliest canonical survivor
  -- (dup_rank = 1) of any duplicate collision remain completely untouched.
  WITH ranked_dups AS (
    SELECT
      wo.id,
      ROW_NUMBER() OVER (
        PARTITION BY wo.user_id, wo.server_sequence
        ORDER BY wo.server_received_at ASC, wo.created_at ASC, wo.local_sequence ASC, wo.id ASC
      ) AS dup_rank
    FROM public.workspace_operations wo
    WHERE wo.server_sequence IS NOT NULL
  )
  UPDATE public.workspace_operations wo
  SET server_sequence = NULL
  FROM ranked_dups rd
  WHERE wo.id = rd.id
    AND rd.dup_rank > 1;

  -- Step 7c: Assign repaired (NULL) rows deterministic new sequences strictly
  -- above each user's pre-repair maximum (`alloc_base_seq + ROW_NUMBER()`).
  WITH ranked_repair_ops AS (
    SELECT
      wo.id,
      COALESCE(rp.alloc_base_seq, 0) + ROW_NUMBER() OVER (
        PARTITION BY wo.user_id
        ORDER BY wo.server_received_at ASC, wo.created_at ASC, wo.local_sequence ASC, wo.id ASC
      ) AS assigned_seq
    FROM public.workspace_operations wo
    LEFT JOIN pg_temp.continuum_repair_plan rp ON rp.user_id = wo.user_id
    WHERE wo.server_sequence IS NULL
  )
  UPDATE public.workspace_operations wo
  SET server_sequence = r.assigned_seq
  FROM ranked_repair_ops r
  WHERE wo.id = r.id;

  -- Step 7d: Strict post-repair verification (zero NULL/<1, zero duplicates)
  SELECT count(*) INTO v_invalid_count
  FROM public.workspace_operations
  WHERE server_sequence IS NULL
     OR server_sequence < 1;

  IF v_invalid_count > 0 THEN
    RAISE EXCEPTION 'Backfill invariant violated: % workspace_operations rows still have NULL or < 1 server_sequence.', v_invalid_count;
  END IF;

  SELECT count(*) INTO v_duplicate_count
  FROM (
    SELECT user_id, server_sequence
    FROM public.workspace_operations
    GROUP BY user_id, server_sequence
    HAVING count(*) > 1
  ) dup_check;

  IF v_duplicate_count > 0 THEN
    RAISE EXCEPTION 'Backfill invariant violated: % duplicate (user_id, server_sequence) group(s) remain.', v_duplicate_count;
  END IF;

  -- Step 7e: Initialize / advance per-user counter table from committed operations
  INSERT INTO public.user_sync_sequences (user_id, last_server_sequence, updated_at)
  SELECT
    wo.user_id,
    COALESCE(MAX(wo.server_sequence), 0),
    timezone('utc', now())
  FROM public.workspace_operations wo
  GROUP BY wo.user_id
  ON CONFLICT (user_id)
  DO UPDATE SET
    last_server_sequence = GREATEST(
      public.user_sync_sequences.last_server_sequence,
      EXCLUDED.last_server_sequence
    ),
    updated_at = timezone('utc', now());

  -- Explicitly verify every user's sequence counter >= MAX(server_sequence)
  SELECT count(*) INTO v_counter_mismatch_count
  FROM (
    SELECT wo.user_id, MAX(wo.server_sequence) AS max_op_seq
    FROM public.workspace_operations wo
    GROUP BY wo.user_id
  ) ops
  LEFT JOIN public.user_sync_sequences uss ON uss.user_id = ops.user_id
  WHERE uss.last_server_sequence IS NULL
     OR uss.last_server_sequence < ops.max_op_seq;

  IF v_counter_mismatch_count > 0 THEN
    RAISE EXCEPTION 'Per-user sequence counter invariant violated for % user(s).', v_counter_mismatch_count;
  END IF;

  -- Step 7f: Safely reconcile affected device cursors (`public.device_sync_cursors`)
  -- - Unaffected users: preserves all valid cursors <= pre_repair_op_max untouched;
  --   clamps out-of-range cursors > pre_repair_op_max down to pre_repair_op_max.
  -- - Duplicate-corrupted users: reconciles cursors >= min_dup_seq back to
  --   GREATEST(0, min_dup_seq - 1) so no device can skip the kept survivor row
  --   or the repaired duplicate row; preserves cursors < min_dup_seq untouched.
  UPDATE public.device_sync_cursors dsc
  SET
    last_server_sequence = COALESCE(rp.safe_cursor_cap, 0),
    updated_at = timezone('utc', now())
  FROM pg_temp.continuum_repair_plan rp
  WHERE rp.user_id = dsc.user_id
    AND dsc.last_server_sequence > rp.safe_cursor_cap;

  -- Step 7g: Reconcile existing pull receipts in lockstep with safe_cursor_cap
  -- so a device whose cursor was safely reset MUST re-pull repaired history
  -- via `continuum_pull_sync_changes` before re-advancing its cursor.
  UPDATE continuum_internal.device_pull_receipts dpr
  SET
    max_pulled_server_sequence = COALESCE(rp.safe_cursor_cap, 0),
    updated_at = timezone('utc', now())
  FROM pg_temp.continuum_repair_plan rp
  WHERE rp.user_id = dpr.user_id
    AND dpr.max_pulled_server_sequence > rp.safe_cursor_cap;

  -- Preserve pull receipts for all valid (or safely reconciled) device cursors
  INSERT INTO continuum_internal.device_pull_receipts (
    user_id,
    device_id,
    max_pulled_server_sequence,
    last_pulled_at,
    updated_at
  )
  SELECT
    dsc.user_id,
    dsc.device_id,
    dsc.last_server_sequence,
    dsc.last_synced_at,
    timezone('utc', now())
  FROM public.device_sync_cursors dsc
  ON CONFLICT (user_id, device_id)
  DO UPDATE SET
    max_pulled_server_sequence = GREATEST(
      continuum_internal.device_pull_receipts.max_pulled_server_sequence,
      EXCLUDED.max_pulled_server_sequence
    ),
    updated_at = timezone('utc', now());
END $$;

-- -----------------------------------------------------------------------------
-- 8. Enforce Constraints & Install Internal Triggers (Locks Still Held)
-- -----------------------------------------------------------------------------
ALTER TABLE public.workspace_operations
  ALTER COLUMN server_sequence SET NOT NULL;

ALTER TABLE public.workspace_operations
  DROP CONSTRAINT IF EXISTS chk_workspace_operations_server_sequence_pos;
ALTER TABLE public.workspace_operations
  ADD CONSTRAINT chk_workspace_operations_server_sequence_pos CHECK (server_sequence >= 1);

ALTER TABLE public.workspace_operations
  DROP CONSTRAINT IF EXISTS uq_workspace_operations_user_server_sequence;
ALTER TABLE public.workspace_operations
  ADD CONSTRAINT uq_workspace_operations_user_server_sequence UNIQUE (user_id, server_sequence);

-- Internal BEFORE INSERT trigger on `public.workspace_operations`:
--   - Lives in non-exposed `continuum_internal` schema (`REVOKED` from PUBLIC/anon/authenticated).
--   - Unconditionally rejects forged explicit non-NULL `NEW.server_sequence` (zero GUCs).
--   - Verifies user ownership, workspace ownership, and active non-revoked device.
--   - Acquires per-user transaction advisory lock + `user_sync_sequences FOR UPDATE`
--     row lock (held until COMMIT), increments +1, and assigns `NEW.server_sequence`.
CREATE OR REPLACE FUNCTION continuum_internal.allocate_operation_server_sequence()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, continuum_internal
AS $$
DECLARE
  v_caller_uid UUID := auth.uid();
  v_session_role TEXT := COALESCE(current_setting('role', true), '');
  v_current_seq BIGINT;
  v_allocated_seq BIGINT;
BEGIN
  IF NEW.server_sequence IS NOT NULL THEN
    RAISE EXCEPTION 'Explicit server_sequence assignment is forbidden; sequences are allocated automatically.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.user_id IS NULL THEN
    NEW.user_id := v_caller_uid;
  END IF;

  IF v_caller_uid IS NULL THEN
    IF v_session_role IN ('anon', 'authenticated') OR NEW.user_id IS NULL THEN
      RAISE EXCEPTION 'Authentication required to allocate server_sequence.'
        USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.user_id IS DISTINCT FROM v_caller_uid THEN
    RAISE EXCEPTION 'Cannot allocate server_sequence for another user.'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.workspaces w
    WHERE w.id = NEW.workspace_id
      AND w.user_id = NEW.user_id
  ) THEN
    RAISE EXCEPTION 'Target workspace does not belong to authenticated user.'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.devices d
    WHERE d.id = NEW.device_id
      AND d.user_id = NEW.user_id
      AND d.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Active non-revoked registered device is required to record operations.'
      USING ERRCODE = '42501';
  END IF;

  -- Serialize per-user sequence allocation & hold locks until transaction COMMIT
  PERFORM pg_advisory_xact_lock(
    hashtextextended('continuum_user_sync_seq:' || NEW.user_id::text, 0)
  );

  INSERT INTO public.user_sync_sequences (user_id, last_server_sequence)
  VALUES (NEW.user_id, 0)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT last_server_sequence INTO v_current_seq
  FROM public.user_sync_sequences
  WHERE user_id = NEW.user_id
  FOR UPDATE;

  UPDATE public.user_sync_sequences
  SET
    last_server_sequence = last_server_sequence + 1,
    updated_at = timezone('utc', now())
  WHERE user_id = NEW.user_id
  RETURNING last_server_sequence INTO v_allocated_seq;

  NEW.server_sequence := v_allocated_seq;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION continuum_internal.allocate_operation_server_sequence()
  FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_workspace_operations_server_sequence
  BEFORE INSERT ON public.workspace_operations
  FOR EACH ROW
  EXECUTE FUNCTION continuum_internal.allocate_operation_server_sequence();

-- Defense-in-depth immutability trigger on workspace_operations UPDATE
CREATE OR REPLACE FUNCTION continuum_internal.prevent_operation_sequence_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.server_sequence IS NOT NULL AND NEW.server_sequence IS DISTINCT FROM OLD.server_sequence THEN
    RAISE EXCEPTION 'workspace_operations.server_sequence is immutable once assigned.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION continuum_internal.prevent_operation_sequence_mutation()
  FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_workspace_operations_immutable_seq
  BEFORE UPDATE ON public.workspace_operations
  FOR EACH ROW
  EXECUTE FUNCTION continuum_internal.prevent_operation_sequence_mutation();

-- Defense-in-depth cursor guard on `public.device_sync_cursors`:
-- Enforces non-negative, non-decreasing, <= committed server high-water mark,
-- AND <= device's pulled high-water receipt (zero GUCs).
CREATE OR REPLACE FUNCTION continuum_internal.guard_device_sync_cursor()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, continuum_internal
AS $$
DECLARE
  v_high_water_mark BIGINT := 0;
  v_max_pulled_seq BIGINT := 0;
BEGIN
  IF NEW.last_server_sequence IS NULL OR NEW.last_server_sequence < 0 THEN
    RAISE EXCEPTION 'device_sync_cursors.last_server_sequence must be a non-negative integer.'
      USING ERRCODE = '22023';
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.last_server_sequence < OLD.last_server_sequence THEN
    RAISE EXCEPTION 'device_sync_cursors.last_server_sequence cannot decrease from % to %.',
      OLD.last_server_sequence,
      NEW.last_server_sequence
      USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(MAX(wo.server_sequence), 0)
  INTO v_high_water_mark
  FROM public.workspace_operations wo
  WHERE wo.user_id = NEW.user_id;

  IF NEW.last_server_sequence > v_high_water_mark THEN
    RAISE EXCEPTION 'Cursor % exceeds authenticated user server high-water mark %.',
      NEW.last_server_sequence,
      v_high_water_mark
      USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(dpr.max_pulled_server_sequence, 0)
  INTO v_max_pulled_seq
  FROM continuum_internal.device_pull_receipts dpr
  WHERE dpr.user_id = NEW.user_id
    AND dpr.device_id = NEW.device_id;

  v_max_pulled_seq := COALESCE(v_max_pulled_seq, 0);

  IF NEW.last_server_sequence > v_max_pulled_seq THEN
    RAISE EXCEPTION 'Cursor % exceeds device pulled high-water receipt %; changes must be pulled first.',
      NEW.last_server_sequence,
      v_max_pulled_seq
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION continuum_internal.guard_device_sync_cursor()
  FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_device_sync_cursors_guard
  BEFORE INSERT OR UPDATE ON public.device_sync_cursors
  FOR EACH ROW
  EXECUTE FUNCTION continuum_internal.guard_device_sync_cursor();

-- -----------------------------------------------------------------------------
-- 9. Internal Non-Exposed Workflow Helpers (`continuum_internal.*`)
--    All EXECUTE privileges strictly revoked from PUBLIC, anon, authenticated.
-- -----------------------------------------------------------------------------

-- 9a. Internal helper to append a validated operation atomically
CREATE OR REPLACE FUNCTION continuum_internal.append_validated_operation(
  p_user_id UUID,
  p_operation_id TEXT,
  p_workspace_id UUID,
  p_device_id UUID,
  p_action_type TEXT,
  p_summary TEXT,
  p_payload JSONB,
  p_base_version INTEGER,
  p_new_version INTEGER,
  p_local_sequence BIGINT,
  p_created_at TIMESTAMPTZ,
  p_now TIMESTAMPTZ
)
RETURNS TABLE (server_sequence BIGINT, server_received_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, continuum_internal
AS $$
BEGIN
  RETURN QUERY
  INSERT INTO public.workspace_operations (
    operation_id,
    user_id,
    workspace_id,
    device_id,
    action_type,
    summary,
    payload,
    base_version,
    version,
    local_sequence,
    server_sequence,
    status,
    created_at,
    server_received_at
  )
  VALUES (
    p_operation_id,
    p_user_id,
    p_workspace_id,
    p_device_id,
    p_action_type,
    COALESCE(p_summary, ''),
    COALESCE(p_payload, '{}'::jsonb),
    GREATEST(0, COALESCE(p_base_version, 0)),
    p_new_version,
    GREATEST(1, COALESCE(p_local_sequence, 1)),
    NULL, -- Allocated atomically by trg_workspace_operations_server_sequence
    'acknowledged',
    COALESCE(p_created_at, p_now),
    p_now
  )
  RETURNING
    public.workspace_operations.server_sequence,
    public.workspace_operations.server_received_at;
END;
$$;

REVOKE ALL ON FUNCTION continuum_internal.append_validated_operation(
  UUID, TEXT, UUID, UUID, TEXT, TEXT, JSONB, INTEGER, INTEGER, BIGINT, TIMESTAMPTZ, TIMESTAMPTZ
) FROM PUBLIC, anon, authenticated;

-- 9b. Internal helper to record a server-verified pull receipt for a device
CREATE OR REPLACE FUNCTION continuum_internal.record_device_pull_receipt(
  p_user_id UUID,
  p_device_id UUID,
  p_pulled_server_sequence BIGINT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, continuum_internal
AS $$
DECLARE
  v_now TIMESTAMPTZ := timezone('utc', now());
  v_seq BIGINT := GREATEST(0, COALESCE(p_pulled_server_sequence, 0));
BEGIN
  INSERT INTO continuum_internal.device_pull_receipts (
    user_id,
    device_id,
    max_pulled_server_sequence,
    last_pulled_at,
    updated_at
  )
  VALUES (
    p_user_id,
    p_device_id,
    v_seq,
    v_now,
    v_now
  )
  ON CONFLICT (user_id, device_id)
  DO UPDATE SET
    max_pulled_server_sequence = GREATEST(
      continuum_internal.device_pull_receipts.max_pulled_server_sequence,
      EXCLUDED.max_pulled_server_sequence
    ),
    last_pulled_at = v_now,
    updated_at = v_now;
END;
$$;

REVOKE ALL ON FUNCTION continuum_internal.record_device_pull_receipt(UUID, UUID, BIGINT)
  FROM PUBLIC, anon, authenticated;

-- 9c. Internal helper to validate and advance `public.device_sync_cursors`
CREATE OR REPLACE FUNCTION continuum_internal.commit_validated_sync_cursor(
  p_user_id UUID,
  p_device_id UUID,
  p_last_server_sequence BIGINT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, continuum_internal
AS $$
DECLARE
  v_now TIMESTAMPTZ := timezone('utc', now());
  v_high_water_mark BIGINT := 0;
  v_max_pulled_seq BIGINT := 0;
  v_result public.device_sync_cursors%ROWTYPE;
BEGIN
  -- 1. Verify against authenticated user's committed server high-water mark
  SELECT COALESCE(MAX(wo.server_sequence), 0)
  INTO v_high_water_mark
  FROM public.workspace_operations wo
  WHERE wo.user_id = p_user_id;

  IF p_last_server_sequence > v_high_water_mark THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'code', 'CURSOR_OUT_OF_RANGE',
      'reason', format(
        'Cannot commit cursor %s beyond authenticated user server high-water mark %s.',
        p_last_server_sequence,
        v_high_water_mark
      ),
      'high_water_mark', v_high_water_mark
    );
  END IF;

  -- 2. Verify device actually downloaded changes up to p_last_server_sequence
  SELECT COALESCE(dpr.max_pulled_server_sequence, 0)
  INTO v_max_pulled_seq
  FROM continuum_internal.device_pull_receipts dpr
  WHERE dpr.user_id = p_user_id
    AND dpr.device_id = p_device_id;

  v_max_pulled_seq := COALESCE(v_max_pulled_seq, 0);

  IF p_last_server_sequence > v_max_pulled_seq THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'code', 'CURSOR_OUT_OF_RANGE',
      'reason', format(
        'Cannot commit cursor %s before downloading changes up to that sequence via continuum_pull_sync_changes (pulled high-water mark: %s).',
        p_last_server_sequence,
        v_max_pulled_seq
      ),
      'high_water_mark', v_high_water_mark,
      'pulled_high_water_mark', v_max_pulled_seq
    );
  END IF;

  -- Ensure a 0-sequence initial receipt exists before trigger check if committing 0
  IF p_last_server_sequence = 0 THEN
    PERFORM continuum_internal.record_device_pull_receipt(p_user_id, p_device_id, 0);
  END IF;

  INSERT INTO public.device_sync_cursors (
    user_id,
    device_id,
    last_server_sequence,
    last_synced_at
  )
  VALUES (
    p_user_id,
    p_device_id,
    p_last_server_sequence,
    v_now
  )
  ON CONFLICT (user_id, device_id)
  DO UPDATE SET
    last_server_sequence = GREATEST(
      public.device_sync_cursors.last_server_sequence,
      EXCLUDED.last_server_sequence
    ),
    last_synced_at = v_now,
    updated_at = v_now
  RETURNING * INTO v_result;

  RETURN jsonb_build_object(
    'status', 'ok',
    'device_id', v_result.device_id,
    'last_server_sequence', v_result.last_server_sequence,
    'high_water_mark', v_high_water_mark,
    'pulled_high_water_mark', v_max_pulled_seq,
    'last_synced_at', v_result.last_synced_at
  );
END;
$$;

REVOKE ALL ON FUNCTION continuum_internal.commit_validated_sync_cursor(UUID, UUID, BIGINT)
  FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 10. Idempotent unique index on sync_conflicts & Supabase Realtime publication
-- -----------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS uq_sync_conflicts_user_opid
  ON public.sync_conflicts (user_id, operation_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.workspace_operations;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;

    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.workspaces;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;

    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.sync_conflicts;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
END $$;

-- =============================================================================
-- 11. REPLACEMENT TRANSACTIONAL PUSH RPC: public.continuum_push_operation
--     (Installed BEFORE COMMIT while all table locks remain held)
--
-- Security & Correctness:
--   - Uses tightly-scoped `SECURITY DEFINER` with immutable `search_path` so it
--     can delegate operation insertion to `continuum_internal.append_validated_operation`
--     while `authenticated` has ZERO direct INSERT/UPDATE/DELETE privileges on
--     `public.workspace_operations` or `public.user_sync_sequences`.
--   - Strictly derives `v_user_id := auth.uid()` and enforces `user_id = v_user_id`
--     plus active non-revoked device ownership on every query.
--   - Acquires per-user `pg_advisory_xact_lock` BEFORE idempotency check and
--     workspace `FOR UPDATE` locking, holding it (plus `user_sync_sequences FOR UPDATE`)
--     until COMMIT / ROLLBACK.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.continuum_push_operation(
  p_operation_id TEXT,
  p_workspace_id UUID,
  p_device_id UUID,
  p_action_type TEXT,
  p_summary TEXT DEFAULT '',
  p_payload JSONB DEFAULT '{}'::jsonb,
  p_base_version INTEGER DEFAULT 0,
  p_local_sequence BIGINT DEFAULT 1,
  p_created_at TIMESTAMPTZ DEFAULT timezone('utc', now())
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, continuum_internal
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_now TIMESTAMPTZ := timezone('utc', now());
  v_device public.devices%ROWTYPE;
  v_remote_device_name TEXT;
  v_existing_op public.workspace_operations%ROWTYPE;
  v_ws public.workspaces%ROWTYPE;
  v_conflict public.sync_conflicts%ROWTYPE;
  v_state JSONB;
  v_title TEXT;
  v_description TEXT;
  v_category TEXT;
  v_new_version INTEGER;
  v_server_seq BIGINT;
  v_ack_at TIMESTAMPTZ;
  v_conflict_data JSONB;
  v_conflict_id_text TEXT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_operation_id IS NULL OR char_length(trim(p_operation_id)) = 0 THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'code', 'INVALID_OPERATION_ID',
      'reason', 'Operation ID is required.'
    );
  END IF;

  IF p_workspace_id IS NULL OR p_device_id IS NULL THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'code', 'INVALID_IDENTIFIERS',
      'reason', 'Valid workspace_id and device_id UUIDs are required.'
    );
  END IF;

  IF p_action_type IS NULL OR p_action_type NOT IN (
    'WORKSPACE_CREATE',
    'WORKSPACE_UPDATE',
    'WORKSPACE_DELETE',
    'NOTE_UPDATE',
    'TASK_UPDATE',
    'WIDGET_UPDATE',
    'WORKFLOW_STEP',
    'UI_CONTEXT_CAPTURE',
    'SNAPSHOT_RESTORE',
    'CONFLICT_RESOLVE'
  ) THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'code', 'INVALID_OPERATION',
      'reason', 'Unsupported operation action_type.'
    );
  END IF;

  -- Verify device ownership and non-revoked status
  SELECT * INTO v_device
  FROM public.devices
  WHERE id = p_device_id
    AND user_id = v_user_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'code', 'DEVICE_NOT_REGISTERED',
      'reason', 'Device is not registered for this authenticated account.'
    );
  END IF;

  IF v_device.revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'code', 'DEVICE_REVOKED',
      'reason', 'This device has been revoked and cannot submit operations.'
    );
  END IF;

  -- Serialize all pushes for this user until COMMIT / ROLLBACK
  PERFORM pg_advisory_xact_lock(
    hashtextextended('continuum_user_sync_seq:' || v_user_id::text, 0)
  );

  -- Idempotency check (serialized under per-user lock): already-accepted
  -- operation_id returns `duplicate` without mutating state or sequence.
  SELECT * INTO v_existing_op
  FROM public.workspace_operations
  WHERE user_id = v_user_id
    AND operation_id = p_operation_id;

  IF FOUND THEN
    SELECT * INTO v_ws
    FROM public.workspaces
    WHERE id = v_existing_op.workspace_id
      AND user_id = v_user_id;

    RETURN jsonb_build_object(
      'status', 'duplicate',
      'operation_id', v_existing_op.operation_id,
      'server_version', COALESCE(v_ws.version, v_existing_op.version),
      'server_sequence', v_existing_op.server_sequence,
      'acknowledged_at', v_existing_op.server_received_at,
      'workspace', CASE WHEN v_ws.id IS NOT NULL THEN to_jsonb(v_ws) ELSE NULL END
    );
  END IF;

  v_state := COALESCE(p_payload -> 'workspaceState', p_payload, '{}'::jsonb);

  -- Lock target workspace row (if it exists for this user)
  SELECT * INTO v_ws
  FROM public.workspaces
  WHERE id = p_workspace_id
    AND user_id = v_user_id
  FOR UPDATE;

  IF p_action_type = 'WORKSPACE_CREATE' THEN
    IF FOUND THEN
      SELECT COALESCE(d.device_name, 'Another Registered Device') INTO v_remote_device_name
      FROM public.devices d
      WHERE d.id = v_ws.last_active_device_id AND d.user_id = v_user_id;

      v_conflict_data := jsonb_build_object(
        'workspaceName', v_ws.title,
        'baseVersion', p_base_version,
        'localVersion', GREATEST(1, p_base_version + 1),
        'remoteVersion', v_ws.version,
        'localDeviceId', p_device_id,
        'localDeviceName', v_device.device_name,
        'remoteDeviceId', v_ws.last_active_device_id,
        'remoteDeviceName', COALESCE(v_remote_device_name, 'Another Registered Device'),
        'actionType', p_action_type,
        'summary', COALESCE(NULLIF(p_summary, ''), 'Concurrent workspace creation conflict'),
        'localPayload', p_payload,
        'remoteWorkspace', to_jsonb(v_ws)
      );

      INSERT INTO public.sync_conflicts (user_id, workspace_id, operation_id, conflict_data, status)
      VALUES (v_user_id, v_ws.id, p_operation_id, v_conflict_data, 'open')
      ON CONFLICT (user_id, operation_id)
      DO UPDATE SET conflict_data = EXCLUDED.conflict_data, status = 'open'
      RETURNING * INTO v_conflict;

      RETURN jsonb_build_object(
        'status', 'conflict',
        'reason', format('Workspace already exists at server v%s (client base v%s).', v_ws.version, p_base_version),
        'conflict_id', v_conflict.id,
        'remote_version', v_ws.version,
        'conflict', to_jsonb(v_conflict),
        'workspace', to_jsonb(v_ws)
      );
    END IF;

    v_title := COALESCE(
      NULLIF(trim(v_state ->> 'name'), ''),
      NULLIF(trim(v_state ->> 'title'), ''),
      'Untitled Workspace'
    );
    IF char_length(v_title) < 2 THEN
      v_title := v_title || ' Workspace';
    END IF;

    v_description := COALESCE(v_state ->> 'description', '');
    v_category := COALESCE(v_state ->> 'category', 'Engineering');
    IF v_category NOT IN ('Engineering', 'Product', 'Research', 'Design', 'Operations') THEN
      v_category := 'Engineering';
    END IF;

    v_new_version := 1;

    INSERT INTO public.workspaces (
      id,
      user_id,
      title,
      description,
      category,
      data,
      ui_state,
      navigation_state,
      workflow_state,
      version,
      schema_version,
      last_active_device_id,
      deleted_at,
      created_at,
      updated_at
    )
    VALUES (
      p_workspace_id,
      v_user_id,
      v_title,
      v_description,
      v_category,
      COALESCE(v_state -> 'data', '{"notes":[],"tasks":[],"widgets":[]}'::jsonb),
      COALESCE(v_state -> 'uiState', v_state -> 'ui_state', '{}'::jsonb),
      COALESCE(v_state -> 'navigationState', v_state -> 'navigation_state', '{}'::jsonb),
      COALESCE(v_state -> 'workflowState', v_state -> 'workflow_state', '{}'::jsonb),
      v_new_version,
      GREATEST(1, COALESCE((v_state ->> 'schemaVersion')::integer, 2)),
      p_device_id,
      NULL,
      COALESCE(p_created_at, v_now),
      v_now
    )
    RETURNING * INTO v_ws;
  ELSE
    IF NOT FOUND THEN
      RETURN jsonb_build_object(
        'status', 'rejected',
        'code', 'WORKSPACE_NOT_FOUND',
        'reason', 'Target workspace was not found for this authenticated user.'
      );
    END IF;

    -- Optimistic concurrency validation: reject stale base_version & persist durable conflict
    IF v_ws.version <> p_base_version THEN
      SELECT COALESCE(d.device_name, 'Another Registered Device') INTO v_remote_device_name
      FROM public.devices d
      WHERE d.id = v_ws.last_active_device_id AND d.user_id = v_user_id;

      v_conflict_data := jsonb_build_object(
        'workspaceName', v_ws.title,
        'baseVersion', p_base_version,
        'localVersion', p_base_version + 1,
        'remoteVersion', v_ws.version,
        'localDeviceId', p_device_id,
        'localDeviceName', v_device.device_name,
        'remoteDeviceId', v_ws.last_active_device_id,
        'remoteDeviceName', COALESCE(v_remote_device_name, 'Another Registered Device'),
        'actionType', p_action_type,
        'summary', COALESCE(NULLIF(p_summary, ''), 'Divergent edit detected on stale base version'),
        'localPayload', p_payload,
        'remoteWorkspace', to_jsonb(v_ws)
      );

      INSERT INTO public.sync_conflicts (user_id, workspace_id, operation_id, conflict_data, status)
      VALUES (v_user_id, v_ws.id, p_operation_id, v_conflict_data, 'open')
      ON CONFLICT (user_id, operation_id)
      DO UPDATE SET conflict_data = EXCLUDED.conflict_data, status = 'open'
      RETURNING * INTO v_conflict;

      RETURN jsonb_build_object(
        'status', 'conflict',
        'reason', format('Stale base_version v%s does not match authoritative server v%s.', p_base_version, v_ws.version),
        'conflict_id', v_conflict.id,
        'remote_version', v_ws.version,
        'conflict', to_jsonb(v_conflict),
        'workspace', to_jsonb(v_ws)
      );
    END IF;

    v_new_version := v_ws.version + 1;

    IF p_action_type = 'WORKSPACE_DELETE' THEN
      UPDATE public.workspaces
      SET
        deleted_at = v_now,
        version = v_new_version,
        last_active_device_id = p_device_id,
        updated_at = v_now
      WHERE id = p_workspace_id
        AND user_id = v_user_id
      RETURNING * INTO v_ws;
    ELSE
      v_title := COALESCE(
        NULLIF(trim(v_state ->> 'name'), ''),
        NULLIF(trim(v_state ->> 'title'), ''),
        v_ws.title
      );
      IF char_length(v_title) < 2 THEN
        v_title := v_ws.title;
      END IF;

      v_description := COALESCE(v_state ->> 'description', v_ws.description);
      v_category := COALESCE(v_state ->> 'category', v_ws.category);
      IF v_category NOT IN ('Engineering', 'Product', 'Research', 'Design', 'Operations') THEN
        v_category := v_ws.category;
      END IF;

      UPDATE public.workspaces
      SET
        title = v_title,
        description = v_description,
        category = v_category,
        data = COALESCE(v_state -> 'data', v_ws.data),
        ui_state = COALESCE(v_state -> 'uiState', v_state -> 'ui_state', v_ws.ui_state),
        navigation_state = COALESCE(v_state -> 'navigationState', v_state -> 'navigation_state', v_ws.navigation_state),
        workflow_state = COALESCE(v_state -> 'workflowState', v_state -> 'workflow_state', v_ws.workflow_state),
        version = v_new_version,
        last_active_device_id = p_device_id,
        deleted_at = NULL,
        updated_at = v_now
      WHERE id = p_workspace_id
        AND user_id = v_user_id
      RETURNING * INTO v_ws;

      IF p_action_type = 'CONFLICT_RESOLVE' THEN
        v_conflict_id_text := p_payload ->> 'conflictId';
        IF v_conflict_id_text IS NOT NULL AND v_conflict_id_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
          UPDATE public.sync_conflicts
          SET status = 'resolved', resolved_at = v_now
          WHERE id = v_conflict_id_text::uuid
            AND user_id = v_user_id;
        END IF;
      END IF;
    END IF;
  END IF;

  -- Append accepted operation exclusively via non-exposed internal helper
  SELECT ao.server_sequence, ao.server_received_at
  INTO v_server_seq, v_ack_at
  FROM continuum_internal.append_validated_operation(
    v_user_id,
    p_operation_id,
    p_workspace_id,
    p_device_id,
    p_action_type,
    p_summary,
    p_payload,
    p_base_version,
    v_new_version,
    p_local_sequence,
    p_created_at,
    v_now
  ) ao;

  -- Advance per-workspace acknowledgement cursor
  INSERT INTO public.sync_cursors (
    user_id,
    device_id,
    workspace_id,
    last_acknowledged_sequence
  )
  VALUES (
    v_user_id,
    p_device_id,
    p_workspace_id,
    GREATEST(1, COALESCE(p_local_sequence, 1))
  )
  ON CONFLICT (user_id, device_id, workspace_id)
  DO UPDATE SET
    last_acknowledged_sequence = GREATEST(
      public.sync_cursors.last_acknowledged_sequence,
      EXCLUDED.last_acknowledged_sequence
    ),
    updated_at = v_now;

  -- Refresh device activity heartbeat
  UPDATE public.devices
  SET
    last_active_at = v_now,
    last_workspace_id = CASE WHEN p_action_type = 'WORKSPACE_DELETE' THEN NULL ELSE p_workspace_id END,
    last_workspace_name = CASE WHEN p_action_type = 'WORKSPACE_DELETE' THEN NULL ELSE v_ws.title END
  WHERE id = p_device_id
    AND user_id = v_user_id;

  RETURN jsonb_build_object(
    'status', 'accepted',
    'operation_id', p_operation_id,
    'server_version', v_new_version,
    'server_sequence', v_server_seq,
    'acknowledged_at', v_ack_at,
    'workspace', to_jsonb(v_ws)
  );
END;
$$;

-- =============================================================================
-- 12. REPLACEMENT BOUNDED DELTA PULL RPC: public.continuum_pull_sync_changes
--     (Installed BEFORE COMMIT while all table locks remain held)
--
-- Records a tamper-proof pull receipt in `continuum_internal.device_pull_receipts`
-- so `continuum_commit_sync_cursor` can verify that the device actually pulled
-- operations up to the requested cursor before advancing `device_sync_cursors`.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.continuum_pull_sync_changes(
  p_device_id UUID,
  p_after_server_sequence BIGINT DEFAULT 0,
  p_limit INTEGER DEFAULT 50
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, continuum_internal
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_device public.devices%ROWTYPE;
  v_limit INTEGER := GREATEST(1, LEAST(COALESCE(p_limit, 50), 100));
  v_after BIGINT := COALESCE(p_after_server_sequence, 0);
  v_high_water_mark BIGINT := 0;
  v_device_pulled_hwm BIGINT := 0;
  v_ops JSONB := '[]'::jsonb;
  v_workspaces JSONB := '[]'::jsonb;
  v_conflicts JSONB := '[]'::jsonb;
  v_devices JSONB := '[]'::jsonb;
  v_affected_workspace_ids UUID[];
  v_next_cursor BIGINT := 0;
  v_has_more BOOLEAN := FALSE;
  v_row_count INTEGER := 0;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF v_after < 0 THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'code', 'INVALID_CURSOR',
      'reason', 'Pull cursor sequence must be a non-negative integer.'
    );
  END IF;

  SELECT * INTO v_device
  FROM public.devices
  WHERE id = p_device_id
    AND user_id = v_user_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'code', 'DEVICE_NOT_REGISTERED',
      'reason', 'Device is not registered for this authenticated account.'
    );
  END IF;

  IF v_device.revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'code', 'DEVICE_REVOKED',
      'reason', 'This device has been revoked and cannot synchronize.'
    );
  END IF;

  -- Prevent pull-skipping: a device may pull from 0 (full resync) or any
  -- sequence <= its previously downloaded high-water receipt, never jumping
  -- past undownloaded operations to forge a higher pull receipt.
  SELECT GREATEST(
    COALESCE((
      SELECT dpr.max_pulled_server_sequence
      FROM continuum_internal.device_pull_receipts dpr
      WHERE dpr.user_id = v_user_id
        AND dpr.device_id = p_device_id
    ), 0),
    COALESCE((
      SELECT dsc.last_server_sequence
      FROM public.device_sync_cursors dsc
      WHERE dsc.user_id = v_user_id
        AND dsc.device_id = p_device_id
    ), 0)
  ) INTO v_device_pulled_hwm;

  -- Single-snapshot read of the user's committed high-water mark + bounded delta
  -- batch ordered by commit-ordered per-user server_sequence ASC.
  WITH hwm AS (
    SELECT COALESCE(MAX(wo.server_sequence), 0) AS max_seq
    FROM public.workspace_operations wo
    WHERE wo.user_id = v_user_id
  ),
  raw_ops AS (
    SELECT wo.*
    FROM public.workspace_operations wo
    CROSS JOIN hwm
    WHERE wo.user_id = v_user_id
      AND wo.server_sequence > v_after
      AND wo.server_sequence <= hwm.max_seq
    ORDER BY wo.server_sequence ASC
    LIMIT (v_limit + 1)
  ),
  bounded_ops AS (
    SELECT *
    FROM raw_ops
    ORDER BY server_sequence ASC
    LIMIT v_limit
  )
  SELECT
    (SELECT max_seq FROM hwm),
    (SELECT count(*) FROM raw_ops),
    COALESCE((SELECT jsonb_agg(to_jsonb(b) ORDER BY b.server_sequence ASC) FROM bounded_ops b), '[]'::jsonb),
    COALESCE((SELECT MAX(b.server_sequence) FROM bounded_ops b), v_after),
    COALESCE((SELECT ARRAY_AGG(DISTINCT b.workspace_id) FROM bounded_ops b), ARRAY[]::UUID[])
  INTO v_high_water_mark, v_row_count, v_ops, v_next_cursor, v_affected_workspace_ids;

  IF v_after > v_high_water_mark THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'code', 'CURSOR_OUT_OF_RANGE',
      'reason', format(
        'Requested pull cursor %s exceeds authenticated user server high-water mark %s.',
        v_after,
        v_high_water_mark
      ),
      'high_water_mark', v_high_water_mark
    );
  END IF;

  IF v_after > v_device_pulled_hwm THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'code', 'CURSOR_OUT_OF_RANGE',
      'reason', format(
        'Requested pull cursor %s exceeds device downloaded high-water mark %s; pull sequentially without skipping operations.',
        v_after,
        v_device_pulled_hwm
      ),
      'high_water_mark', v_high_water_mark,
      'pulled_high_water_mark', v_device_pulled_hwm
    );
  END IF;

  v_has_more := v_row_count > v_limit;

  -- Initial pull (cursor 0) loads all authoritative workspaces; incremental pulls load affected workspaces
  IF v_after = 0 THEN
    SELECT COALESCE(jsonb_agg(to_jsonb(w) ORDER BY w.updated_at DESC), '[]'::jsonb)
    INTO v_workspaces
    FROM public.workspaces w
    WHERE w.user_id = v_user_id;
  ELSIF array_length(v_affected_workspace_ids, 1) IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(to_jsonb(w) ORDER BY w.updated_at DESC), '[]'::jsonb)
    INTO v_workspaces
    FROM public.workspaces w
    WHERE w.user_id = v_user_id
      AND w.id = ANY(v_affected_workspace_ids);
  END IF;

  -- Return durable conflicts for the authenticated user
  SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY c.created_at DESC), '[]'::jsonb)
  INTO v_conflicts
  FROM (
    SELECT *
    FROM public.sync_conflicts
    WHERE user_id = v_user_id
    ORDER BY created_at DESC
    LIMIT 100
  ) c;

  -- Return registered devices so device names & revocation states remain accurate
  SELECT COALESCE(jsonb_agg(to_jsonb(d) ORDER BY d.last_active_at DESC), '[]'::jsonb)
  INTO v_devices
  FROM public.devices d
  WHERE d.user_id = v_user_id;

  -- Record tamper-proof pull receipt for this device before returning batch
  PERFORM continuum_internal.record_device_pull_receipt(v_user_id, p_device_id, v_next_cursor);

  RETURN jsonb_build_object(
    'status', 'ok',
    'operations', v_ops,
    'workspaces', v_workspaces,
    'conflicts', v_conflicts,
    'devices', v_devices,
    'next_cursor', v_next_cursor,
    'high_water_mark', v_high_water_mark,
    'has_more', v_has_more,
    'server_time', timezone('utc', now())
  );
END;
$$;

-- =============================================================================
-- 13. REPLACEMENT CURSOR COMMIT RPC: public.continuum_commit_sync_cursor
--     (Installed BEFORE COMMIT while all table locks remain held)
--
-- Sole entry point for advancing `public.device_sync_cursors`:
--   - `authenticated` has ZERO direct INSERT/UPDATE/DELETE grants on
--     `public.device_sync_cursors`.
--   - Delegates to `continuum_internal.commit_validated_sync_cursor` which
--     proves both `p_last_server_sequence <= server high_water_mark` AND
--     `p_last_server_sequence <= device pulled receipt`.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.continuum_commit_sync_cursor(
  p_device_id UUID,
  p_last_server_sequence BIGINT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, continuum_internal
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_device public.devices%ROWTYPE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_last_server_sequence IS NULL OR p_last_server_sequence < 0 THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'code', 'INVALID_CURSOR',
      'reason', 'Sync cursor sequence must be a non-negative integer.'
    );
  END IF;

  SELECT * INTO v_device
  FROM public.devices
  WHERE id = p_device_id
    AND user_id = v_user_id;

  IF NOT FOUND OR v_device.revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'code', CASE WHEN NOT FOUND THEN 'DEVICE_NOT_REGISTERED' ELSE 'DEVICE_REVOKED' END,
      'reason', 'Active registered device is required to commit sync cursor.'
    );
  END IF;

  RETURN continuum_internal.commit_validated_sync_cursor(
    v_user_id,
    p_device_id,
    p_last_server_sequence
  );
END;
$$;

-- Least-privilege execution grants: authenticated users ONLY (zero anon/public)
REVOKE ALL ON FUNCTION public.continuum_push_operation(TEXT, UUID, UUID, TEXT, TEXT, JSONB, INTEGER, BIGINT, TIMESTAMPTZ) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.continuum_pull_sync_changes(UUID, BIGINT, INTEGER) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.continuum_commit_sync_cursor(UUID, BIGINT) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.continuum_push_operation(TEXT, UUID, UUID, TEXT, TEXT, JSONB, INTEGER, BIGINT, TIMESTAMPTZ) TO authenticated;
GRANT EXECUTE ON FUNCTION public.continuum_pull_sync_changes(UUID, BIGINT, INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.continuum_commit_sync_cursor(UUID, BIGINT) TO authenticated;

COMMIT;
