-- =============================================================================
-- CONTINUUM Milestone 4 — Automated PostgreSQL RLS Verification Script
-- Run inside a rolled-back transaction in Supabase SQL Editor or psql:
--   BEGIN; \i supabase/tests/rls_verification.sql; ROLLBACK;
-- =============================================================================

BEGIN;

DO $$
DECLARE
  v_user_a UUID := '11111111-1111-4111-8111-111111111111';
  v_user_b UUID := '22222222-2222-4222-8222-222222222222';
  v_dev_a UUID := 'aaaa1111-1111-4111-8111-111111111111';
  v_ws_a UUID := 'bbbb1111-1111-4111-8111-111111111111';
  v_count INTEGER;
  v_blocked BOOLEAN;
BEGIN
  -- Seed two isolated auth.users test identities (superuser context)
  INSERT INTO auth.users (id, email)
  VALUES
    (v_user_a, 'rls-user-a@continuum.test'),
    (v_user_b, 'rls-user-b@continuum.test')
  ON CONFLICT (id) DO NOTHING;

  -- 1. Verify User A can register a device and create a workspace
  PERFORM set_config('role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_user_a::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_a, 'role', 'authenticated')::text, true);

  INSERT INTO public.devices (id, user_id, device_name, device_type)
  VALUES (v_dev_a, v_user_a, 'Laptop A', 'laptop');

  INSERT INTO public.workspaces (id, user_id, title, category, last_active_device_id)
  VALUES (v_ws_a, v_user_a, 'User A Secret Workspace', 'Engineering', v_dev_a);

  -- 2. Verify duplicate operation_id is rejected
  INSERT INTO public.workspace_operations (operation_id, user_id, workspace_id, device_id, action_type, local_sequence)
  VALUES ('op-rls-dup-1', v_user_a, v_ws_a, v_dev_a, 'TASK_UPDATE', 1);

  v_blocked := false;
  BEGIN
    INSERT INTO public.workspace_operations (operation_id, user_id, workspace_id, device_id, action_type, local_sequence)
    VALUES ('op-rls-dup-1', v_user_a, v_ws_a, v_dev_a, 'TASK_UPDATE', 2);
  EXCEPTION WHEN unique_violation THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'FAIL: Duplicate operation_id was not rejected';
  END IF;

  -- 3. Verify User A cannot transfer ownership (user_id immutable)
  v_blocked := false;
  BEGIN
    UPDATE public.workspaces SET user_id = v_user_b WHERE id = v_ws_a;
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'FAIL: Ownership transfer was not blocked';
  END IF;

  -- 4. Switch to User B and verify zero visibility and denied mutation
  PERFORM set_config('request.jwt.claim.sub', v_user_b::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_b, 'role', 'authenticated')::text, true);

  SELECT count(*) INTO v_count FROM public.workspaces WHERE id = v_ws_a;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: User B can read User A workspace';
  END IF;

  SELECT count(*) INTO v_count FROM public.devices WHERE id = v_dev_a;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: User B can read User A device';
  END IF;

  SELECT count(*) INTO v_count FROM public.workspace_operations WHERE workspace_id = v_ws_a;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: User B can read User A operations';
  END IF;

  UPDATE public.workspaces SET title = 'Hijacked' WHERE id = v_ws_a;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: User B updated User A workspace';
  END IF;

  -- 5. Switch back to User A, revoke device A, and verify revoked device cannot insert new operations
  PERFORM set_config('request.jwt.claim.sub', v_user_a::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_a, 'role', 'authenticated')::text, true);

  UPDATE public.devices SET revoked_at = timezone('utc', now()) WHERE id = v_dev_a;

  v_blocked := false;
  BEGIN
    INSERT INTO public.workspace_operations (operation_id, user_id, workspace_id, device_id, action_type, local_sequence)
    VALUES ('op-rls-after-revoke', v_user_a, v_ws_a, v_dev_a, 'TASK_UPDATE', 3);
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'FAIL: Revoked device was allowed to insert an operation';
  END IF;

  RAISE NOTICE 'ALL CONTINUUM MILESTONE 4 RLS CHECKS PASSED';
END $$;

ROLLBACK;
