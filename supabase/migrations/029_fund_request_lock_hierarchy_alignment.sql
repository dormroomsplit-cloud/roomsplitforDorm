-- ============================================================================
-- Migration 029: Fund Request Approval Lock-Hierarchy Alignment (Step 1 cont.)
-- Forward migration on top of Migrations 001-028.
-- Does NOT modify existing migration files 001-028.
--
-- Scope ONLY:
--   1. public.approve_fund_request_atomic(UUID, TEXT)
--
-- Lock Hierarchy & Concurrency Fix:
--   Previously, approve_fund_request_atomic locked public.fund_requests
--   FOR UPDATE before locking public.groups FOR UPDATE, creating an inverted
--   lock order relative to departure, lifecycle, and group-level RPCs.
--
--   Now it follows the canonical lock hierarchy:
--     1) Unlocked peek on public.fund_requests to obtain v_group_id (no FOR UPDATE)
--        plus fast-fail membership/admin check before waiting on locks.
--     2) Acquire public.groups FOR UPDATE FIRST.
--     3) Acquire public.fund_requests FOR UPDATE SECOND.
--     4) Repeat ALL membership, admin/co-admin authorization, reviewer role,
--        request status, and target-member validations AFTER acquiring both locks.
--     5) Preserve existing group_funds FOR UPDATE and contributions upsert
--        behavior AFTER the group and request locks.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.approve_fund_request_atomic(
  p_request_id UUID,
  p_decision TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_group_id UUID;
  v_req public.fund_requests%ROWTYPE;
  v_reviewer public.group_members%ROWTYPE;
  v_target public.group_members%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_primary_fund public.group_funds%ROWTYPE;
  v_member_target NUMERIC(14,2);
  v_role_tag TEXT;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF p_decision NOT IN ('approved', 'rejected') THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid decision.');
  END IF;

  -- Unlocked peek to obtain group_id before acquiring the group lock (no FOR UPDATE)
  SELECT fr.group_id
  INTO v_group_id
  FROM public.fund_requests fr
  WHERE fr.id = p_request_id;

  IF v_group_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Fund request not found.');
  END IF;

  -- Fast-fail pre-lock membership & admin/co-admin check; repeated under lock below
  IF NOT public.is_group_member(v_group_id)
     OR NOT public.is_group_admin_or_co_admin(v_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only Main Admin or Co-Admin can approve fund requests.');
  END IF;

  -- Canonical lock order: 1) groups FOR UPDATE, 2) fund_requests FOR UPDATE
  SELECT * INTO v_group FROM public.groups WHERE id = v_group_id FOR UPDATE;
  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Fund request not found.');
  END IF;

  SELECT * INTO v_req FROM public.fund_requests WHERE id = p_request_id FOR UPDATE;
  IF v_req.id IS NULL OR v_req.group_id <> v_group.id THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Fund request not found.');
  END IF;

  -- Repeat ALL membership, admin/co-admin authorization, reviewer role,
  -- request status, and target-member validations under lock
  IF NOT public.is_group_member(v_req.group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only Main Admin or Co-Admin can approve fund requests.');
  END IF;

  IF NOT public.is_group_admin_or_co_admin(v_req.group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only Main Admin or Co-Admin can approve fund requests.');
  END IF;

  SELECT * INTO v_reviewer FROM public.group_members WHERE group_id = v_req.group_id AND user_id = v_uid;
  IF v_reviewer.id IS NULL OR v_reviewer.role NOT IN ('main_admin', 'co_admin') THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only Main Admin or Co-Admin can approve fund requests.');
  END IF;

  IF v_req.status <> 'pending' THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This request has already been reviewed.');
  END IF;

  SELECT * INTO v_target FROM public.group_members WHERE group_id = v_req.group_id AND user_id = v_req.member_id;
  IF v_target.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Requesting member is no longer in this group.');
  END IF;

  UPDATE public.fund_requests
  SET status = p_decision,
      reviewed_by_admin_id = v_reviewer.user_id,
      reviewed_by_admin_name = v_reviewer.display_name,
      reviewed_at = NOW()
  WHERE id = p_request_id;

  IF p_decision = 'approved' THEN
    -- Preserved lock order step 3: group_funds FOR UPDATE, then contributions upsert
    SELECT * INTO v_primary_fund
    FROM public.group_funds
    WHERE group_id = v_req.group_id AND is_primary = TRUE
    LIMIT 1
    FOR UPDATE;

    v_member_target := CASE
      WHEN v_primary_fund.id IS NOT NULL AND v_primary_fund.contribution_mode = 'flexible' THEN 0
      WHEN v_primary_fund.id IS NOT NULL AND v_primary_fund.contribution_mode = 'custom' AND (v_primary_fund.member_targets ? v_target.user_id::TEXT)
        THEN (v_primary_fund.member_targets->>v_target.user_id::TEXT)::NUMERIC(14,2)
      WHEN v_primary_fund.id IS NOT NULL
        THEN coalesce(v_primary_fund.expected_contribution_per_member, coalesce(v_group.expected_contribution_per_member, 10000))
      ELSE coalesce(v_group.expected_contribution_per_member, 10000)
    END;

    INSERT INTO public.contributions (
      group_id, member_id, member_name, expected_amount, confirmed_amount, status,
      confirmed_by_admin_id, confirmed_by_admin_name, confirmed_at, notes
    )
    VALUES (
      v_req.group_id, v_target.user_id, v_target.display_name, v_member_target,
      v_req.amount,
      CASE
        WHEN v_member_target = 0 AND v_req.amount > 0 THEN 'fully_paid'
        WHEN v_req.amount >= v_member_target AND v_member_target > 0 THEN 'fully_paid'
        ELSE 'partially_paid'
      END,
      v_reviewer.user_id, v_reviewer.display_name, NOW(), v_req.notes
    )
    ON CONFLICT (group_id, member_id) DO UPDATE SET
      member_name = EXCLUDED.member_name,
      confirmed_amount = public.contributions.confirmed_amount + EXCLUDED.confirmed_amount,
      status = CASE
        WHEN public.contributions.expected_amount = 0 AND public.contributions.confirmed_amount + EXCLUDED.confirmed_amount > 0 THEN 'fully_paid'
        WHEN public.contributions.confirmed_amount + EXCLUDED.confirmed_amount >= public.contributions.expected_amount AND public.contributions.expected_amount > 0 THEN 'fully_paid'
        ELSE 'partially_paid'
      END,
      confirmed_by_admin_id = v_reviewer.user_id,
      confirmed_by_admin_name = v_reviewer.display_name,
      confirmed_at = NOW(),
      notes = coalesce(EXCLUDED.notes, public.contributions.notes);

    v_role_tag := CASE WHEN v_reviewer.role = 'main_admin' THEN 'Admin' ELSE 'Co-Admin' END;
    INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
    VALUES (
      v_req.group_id,
      'contribution',
      'Fund Added',
      v_target.display_name || ' gave ' || v_req.amount::TEXT || ' ' || v_group.currency || coalesce(' (' || v_req.notes || ')', ''),
      v_req.amount,
      v_target.display_name,
      v_reviewer.display_name || ' (' || v_role_tag || ')',
      CURRENT_DATE::TEXT
    );

    RETURN jsonb_build_object('success', TRUE, 'message', 'Approved ' || v_req.amount::TEXT || ' ' || v_group.currency || ' from ' || v_target.display_name || '!');
  END IF;

  RETURN jsonb_build_object('success', TRUE, 'message', 'Declined ' || v_target.display_name || '''s request.');
END;
$$;

-- Preserve strict least-privilege permissions
REVOKE ALL ON FUNCTION public.approve_fund_request_atomic(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_fund_request_atomic(UUID, TEXT) TO authenticated;

COMMIT;
