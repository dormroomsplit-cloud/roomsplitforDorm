-- ============================================================================
-- Migration 034: Fund Request Update & Cancel Lock-Hierarchy Alignment (Step 1 cont.)
-- Forward migration on top of Migrations 001-033.
-- Does NOT modify existing migration files 001-033.
--
-- Scope ONLY:
--   1. public.update_roomsplit_fund_request(UUID, UUID, NUMERIC, TEXT)
--   2. public.cancel_roomsplit_fund_request(UUID, UUID)
--   3. Revoke direct UPDATE/DELETE privileges & drop direct UPDATE/DELETE RLS
--      policies on public.fund_requests so all edits/cancellations serialize
--      through the group-first locking RPCs.
--
-- Lock Hierarchy & Concurrency Fix:
--   Previously, updateFundRequestDirect and cancelFundRequestDirect executed
--   direct PostgREST UPDATE/DELETE statements on public.fund_requests, locking
--   public.fund_requests without first acquiring public.groups FOR UPDATE. That
--   created an inverted lock order relative to approve_fund_request_atomic,
--   member departure, and group lifecycle RPCs, and allowed silent 0-row
--   deletes when racing with approval/rejection.
--
--   Now both operations execute as SECURITY DEFINER RPCs following the
--   canonical lock hierarchy:
--     1) Unlocked peek on public.fund_requests to obtain v_group_id (no FOR UPDATE)
--        plus fast-fail membership check before waiting on locks.
--     2) Acquire public.groups FOR UPDATE FIRST.
--     3) Acquire public.fund_requests FOR UPDATE SECOND.
--     4) Revalidate membership, authorization, request ownership (or admin/
--        co-admin role for cancellation), and pending status AFTER locking.
-- ============================================================================

BEGIN;

-- 1. Update pending fund request RPC
CREATE OR REPLACE FUNCTION public.update_roomsplit_fund_request(
  p_group_id UUID,
  p_request_id UUID,
  p_amount NUMERIC,
  p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_group_id UUID;
  v_group public.groups%ROWTYPE;
  v_req public.fund_requests%ROWTYPE;
  v_actor public.group_members%ROWTYPE;
  v_amount NUMERIC(14,2) := round(coalesce(p_amount, 0), 2);
  v_notes TEXT := nullif(left(regexp_replace(trim(coalesce(p_notes, '')), '[<>]', '', 'g'), 200), '');
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF p_request_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Fund request not found.');
  END IF;

  -- 1) Unlocked peek to obtain group_id before acquiring the group lock (no FOR UPDATE)
  SELECT fr.group_id
  INTO v_group_id
  FROM public.fund_requests fr
  WHERE fr.id = p_request_id;

  IF v_group_id IS NULL OR (p_group_id IS NOT NULL AND v_group_id <> p_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Fund request not found.');
  END IF;

  -- Fast-fail pre-lock membership check; repeated under lock below
  IF NOT public.is_group_member(v_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  -- 2) Canonical lock order: lock public.groups FOR UPDATE FIRST
  SELECT * INTO v_group
  FROM public.groups
  WHERE id = v_group_id
  FOR UPDATE;

  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Fund request not found.');
  END IF;

  -- 3) Canonical lock order: lock public.fund_requests FOR UPDATE SECOND
  SELECT * INTO v_req
  FROM public.fund_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF v_req.id IS NULL OR v_req.group_id <> v_group.id OR (p_group_id IS NOT NULL AND v_req.group_id <> p_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Fund request not found.');
  END IF;

  -- 4) Revalidate membership, authorization, request ownership, and pending status under lock
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF NOT public.is_group_member(v_req.group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  SELECT * INTO v_actor
  FROM public.group_members
  WHERE group_id = v_req.group_id AND user_id = v_uid;

  IF v_actor.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  IF v_req.member_id <> v_uid THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Only your own pending requests can be edited.');
  END IF;

  IF v_req.status <> 'pending' THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Only pending requests can be edited.');
  END IF;

  IF v_amount <= 0 OR v_amount > 1000000000 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please enter a valid fund amount.');
  END IF;

  UPDATE public.fund_requests
  SET amount = v_amount,
      notes = v_notes
  WHERE id = v_req.id;

  RETURN jsonb_build_object('success', TRUE, 'message', 'Updated pending fund request.');
END;
$$;

-- 2. Cancel pending fund request RPC
CREATE OR REPLACE FUNCTION public.cancel_roomsplit_fund_request(
  p_group_id UUID,
  p_request_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_group_id UUID;
  v_group public.groups%ROWTYPE;
  v_req public.fund_requests%ROWTYPE;
  v_actor public.group_members%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF p_request_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Fund request not found.');
  END IF;

  -- 1) Unlocked peek to obtain group_id before acquiring the group lock (no FOR UPDATE)
  SELECT fr.group_id
  INTO v_group_id
  FROM public.fund_requests fr
  WHERE fr.id = p_request_id;

  IF v_group_id IS NULL OR (p_group_id IS NOT NULL AND v_group_id <> p_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Fund request not found.');
  END IF;

  -- Fast-fail pre-lock membership check; repeated under lock below
  IF NOT public.is_group_member(v_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  -- 2) Canonical lock order: lock public.groups FOR UPDATE FIRST
  SELECT * INTO v_group
  FROM public.groups
  WHERE id = v_group_id
  FOR UPDATE;

  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Fund request not found.');
  END IF;

  -- 3) Canonical lock order: lock public.fund_requests FOR UPDATE SECOND
  SELECT * INTO v_req
  FROM public.fund_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF v_req.id IS NULL OR v_req.group_id <> v_group.id OR (p_group_id IS NOT NULL AND v_req.group_id <> p_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Fund request not found.');
  END IF;

  -- 4) Revalidate membership, authorization (owner or Main Admin / Co-Admin), and pending status under lock
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF NOT public.is_group_member(v_req.group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  SELECT * INTO v_actor
  FROM public.group_members
  WHERE group_id = v_req.group_id AND user_id = v_uid;

  IF v_actor.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  IF v_req.member_id <> v_uid
     AND NOT (
       public.is_group_admin_or_co_admin(v_req.group_id)
       AND v_actor.role IN ('main_admin', 'co_admin')
     ) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  IF v_req.status <> 'pending' THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Only pending requests can be cancelled.');
  END IF;

  DELETE FROM public.fund_requests
  WHERE id = v_req.id;

  RETURN jsonb_build_object('success', TRUE, 'message', 'Cancelled pending fund request.');
END;
$$;

-- Enforce group-first locking by disabling direct client UPDATE/DELETE on public.fund_requests
DROP POLICY IF EXISTS "fund_requests_update_own_pending" ON public.fund_requests;
DROP POLICY IF EXISTS "fund_requests_delete_own_pending" ON public.fund_requests;
REVOKE UPDATE, DELETE ON TABLE public.fund_requests FROM PUBLIC, anon, authenticated;

-- Strict least-privilege RPC grants
REVOKE ALL ON FUNCTION public.update_roomsplit_fund_request(UUID, UUID, NUMERIC, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_roomsplit_fund_request(UUID, UUID, NUMERIC, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.cancel_roomsplit_fund_request(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_roomsplit_fund_request(UUID, UUID) TO authenticated;

COMMIT;
