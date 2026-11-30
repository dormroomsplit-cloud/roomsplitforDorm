-- ============================================================================
-- Migration 013: Coordinated Account & Group Inactivity Lifecycle + Logout Sync
-- Forward migration on top of Migrations 001-012.
-- Preserves all existing financial tables, RPCs, UUIDs, and business rules.
-- Permanent deletion remains DISABLED (dry-run by default) unless explicitly enabled.
-- ============================================================================

BEGIN;

-- 1. Activity Tracking, Session Logout Barrier, and Queue Columns
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS clerk_user_id TEXT;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS force_logout_after TIMESTAMPTZ;

ALTER TABLE public.groups
  ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ;

ALTER TABLE public.pending_auth_deletions
  ADD COLUMN IF NOT EXISTS clerk_user_id TEXT;

ALTER TABLE public.pending_auth_deletions
  ADD COLUMN IF NOT EXISTS deletion_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_profiles_last_activity_at
  ON public.profiles(last_activity_at);

CREATE INDEX IF NOT EXISTS idx_groups_last_activity_at
  ON public.groups(last_activity_at);

-- Pending session revocations when a 3-month inactive group is permanently deleted
-- while affected members' personal RoomSplit & Clerk accounts stay active.
CREATE TABLE IF NOT EXISTS public.pending_session_logouts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL,
  clerk_user_id TEXT,
  reason TEXT NOT NULL DEFAULT 'group_inactivity_3m',
  group_id UUID,
  queued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_session_logouts_active_user
  ON public.pending_session_logouts(user_id)
  WHERE completed_at IS NULL;

ALTER TABLE public.pending_session_logouts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.pending_session_logouts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.pending_session_logouts TO service_role;

-- 2. Backfill real last_activity_at timestamps from historical group & financial records
-- Uses actual latest activity timestamps across financial/group tables (not created_at alone unless no actions occurred).
UPDATE public.groups g
SET last_activity_at = GREATEST(
  g.created_at,
  coalesce((SELECT max(gs.updated_at) FROM public.group_secrets gs WHERE gs.group_id = g.id), g.created_at),
  coalesce((SELECT max(gm.joined_at) FROM public.group_members gm WHERE gm.group_id = g.id), g.created_at),
  coalesce((SELECT max(c.confirmed_at) FROM public.contributions c WHERE c.group_id = g.id), g.created_at),
  coalesce((SELECT max(greatest(fr.created_at, coalesce(fr.reviewed_at, fr.created_at))) FROM public.fund_requests fr WHERE fr.group_id = g.id), g.created_at),
  coalesce((SELECT max(greatest(gf.created_at, gf.updated_at)) FROM public.group_funds gf WHERE gf.group_id = g.id), g.created_at),
  coalesce((SELECT max(fa.created_at) FROM public.fund_adjustments fa WHERE fa.group_id = g.id), g.created_at),
  coalesce((SELECT max(e.created_at) FROM public.expenses e WHERE e.group_id = g.id), g.created_at),
  coalesce((SELECT max(pl.created_at) FROM public.personal_loans pl WHERE pl.group_id = g.id), g.created_at),
  coalesce((SELECT max(greatest(lr.created_at, coalesce(lr.reviewed_at, lr.created_at))) FROM public.loan_repayments lr WHERE lr.group_id = g.id), g.created_at),
  coalesce((SELECT max(st.created_at) FROM public.settlement_transfers st WHERE st.group_id = g.id), g.created_at),
  coalesce((SELECT max(a.created_at) FROM public.activities a WHERE a.group_id = g.id), g.created_at)
)
WHERE g.last_activity_at IS NULL;

UPDATE public.profiles p
SET last_activity_at = GREATEST(
  p.created_at,
  coalesce((SELECT max(g.created_at) FROM public.groups g WHERE g.main_admin_id = p.id), p.created_at),
  coalesce((SELECT max(gm.joined_at) FROM public.group_members gm WHERE gm.user_id = p.id), p.created_at),
  coalesce((SELECT max(c.confirmed_at) FROM public.contributions c WHERE c.confirmed_by_admin_id = p.id OR c.member_id = p.id), p.created_at),
  coalesce((SELECT max(greatest(fr.created_at, coalesce(fr.reviewed_at, fr.created_at))) FROM public.fund_requests fr WHERE fr.member_id = p.id OR fr.reviewed_by_admin_id = p.id), p.created_at),
  coalesce((SELECT max(greatest(gf.created_at, gf.updated_at)) FROM public.group_funds gf WHERE gf.created_by_id = p.id OR gf.updated_by_id = p.id), p.created_at),
  coalesce((SELECT max(fa.created_at) FROM public.fund_adjustments fa WHERE fa.created_by_id = p.id), p.created_at),
  coalesce((SELECT max(e.created_at) FROM public.expenses e WHERE e.created_by_member_id = p.id OR e.purchaser_id = p.id), p.created_at),
  coalesce((SELECT max(pl.created_at) FROM public.personal_loans pl WHERE pl.lender_id = p.id OR pl.borrower_id = p.id), p.created_at),
  coalesce((SELECT max(greatest(lr.created_at, coalesce(lr.reviewed_at, lr.created_at))) FROM public.loan_repayments lr WHERE lr.submitted_by_id = p.id OR lr.reviewed_by_id = p.id OR lr.confirmed_by_id = p.id), p.created_at),
  coalesce((SELECT max(st.created_at) FROM public.settlement_transfers st WHERE st.recorded_by_id = p.id OR st.from_member_id = p.id OR st.to_member_id = p.id), p.created_at)
)
WHERE p.last_activity_at IS NULL;

ALTER TABLE public.profiles
  ALTER COLUMN last_activity_at SET DEFAULT NOW();

ALTER TABLE public.groups
  ALTER COLUMN last_activity_at SET DEFAULT NOW();

-- 3. Clerk-compatible & Pre-012-compatible Identity Helpers
CREATE OR REPLACE FUNCTION public.try_current_roomsplit_user_id()
RETURNS UUID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID;
BEGIN
  IF to_regprocedure('public.current_roomsplit_user_id()') IS NOT NULL THEN
    EXECUTE 'SELECT public.current_roomsplit_user_id()' INTO v_uid;
    RETURN v_uid;
  END IF;
  RETURN auth.uid();
END;
$$;

CREATE OR REPLACE FUNCTION public.try_current_jwt_role()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_role TEXT;
BEGIN
  IF to_regprocedure('public.current_jwt_role()') IS NOT NULL THEN
    EXECUTE 'SELECT public.current_jwt_role()' INTO v_role;
    RETURN coalesce(v_role, '');
  END IF;
  RETURN coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    nullif(auth.role(), ''),
    ''
  );
END;
$$;

-- 4. Qualifying Activity Timestamp Touch Helper & Triggers
-- Only real group/financial actions touch last_activity_at.
-- Automatic lifecycle maintenance sets roomsplit.lifecycle_running = 'true' so cleanup mutations never extend timers.
CREATE OR REPLACE FUNCTION public.touch_roomsplit_activity(
  p_group_id UUID,
  p_actor_id UUID DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_actor UUID := coalesce(p_actor_id, public.try_current_roomsplit_user_id());
BEGIN
  IF current_setting('roomsplit.lifecycle_running', true) = 'true' THEN
    RETURN;
  END IF;

  IF p_group_id IS NOT NULL THEN
    UPDATE public.groups
    SET last_activity_at = v_now
    WHERE id = p_group_id
      AND (last_activity_at IS NULL OR last_activity_at < v_now);
  END IF;

  IF v_actor IS NOT NULL THEN
    UPDATE public.profiles
    SET last_activity_at = v_now
    WHERE id = v_actor
      AND (last_activity_at IS NULL OR last_activity_at < v_now);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_touch_roomsplit_activity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_group_id UUID := NULL;
  v_actor_id UUID := public.try_current_roomsplit_user_id();
BEGIN
  IF current_setting('roomsplit.lifecycle_running', true) = 'true' THEN
    RETURN coalesce(NEW, OLD);
  END IF;

  IF TG_TABLE_NAME = 'groups' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE'
       AND NEW.last_activity_at IS DISTINCT FROM OLD.last_activity_at
       AND (NEW.name, NEW.description, NEW.main_admin_id, NEW.expected_contribution_per_member, NEW.is_archived)
           IS NOT DISTINCT FROM
           (OLD.name, OLD.description, OLD.main_admin_id, OLD.expected_contribution_per_member, OLD.is_archived) THEN
      RETURN NEW;
    END IF;
    v_group_id := NEW.id;
    v_actor_id := coalesce(v_actor_id, NEW.main_admin_id);
  ELSIF TG_TABLE_NAME = 'group_secrets' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
  ELSIF TG_TABLE_NAME = 'group_members' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.user_id, OLD.user_id);
  ELSIF TG_TABLE_NAME = 'contributions' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.confirmed_by_admin_id, OLD.confirmed_by_admin_id);
  ELSIF TG_TABLE_NAME = 'fund_requests' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.reviewed_by_admin_id, NEW.member_id, OLD.member_id);
  ELSIF TG_TABLE_NAME = 'group_funds' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.updated_by_id, NEW.created_by_id, OLD.created_by_id);
  ELSIF TG_TABLE_NAME = 'fund_adjustments' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.created_by_id, OLD.created_by_id);
  ELSIF TG_TABLE_NAME = 'expenses' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.created_by_member_id, NEW.purchaser_id, OLD.created_by_member_id);
  ELSIF TG_TABLE_NAME = 'personal_loans' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.lender_id, NEW.borrower_id, OLD.lender_id);
  ELSIF TG_TABLE_NAME = 'loan_repayments' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.reviewed_by_id, NEW.submitted_by_id, NEW.confirmed_by_id, OLD.submitted_by_id);
  ELSIF TG_TABLE_NAME = 'settlement_transfers' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.recorded_by_id, NEW.from_member_id, OLD.recorded_by_id);
  END IF;

  PERFORM public.touch_roomsplit_activity(v_group_id, v_actor_id);
  RETURN coalesce(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_groups_touch_activity ON public.groups;
CREATE TRIGGER trg_groups_touch_activity
  AFTER INSERT OR UPDATE ON public.groups
  FOR EACH ROW EXECUTE FUNCTION public.trg_touch_roomsplit_activity();

DROP TRIGGER IF EXISTS trg_group_secrets_touch_activity ON public.group_secrets;
CREATE TRIGGER trg_group_secrets_touch_activity
  AFTER INSERT OR UPDATE ON public.group_secrets
  FOR EACH ROW EXECUTE FUNCTION public.trg_touch_roomsplit_activity();

DROP TRIGGER IF EXISTS trg_group_members_touch_activity ON public.group_members;
CREATE TRIGGER trg_group_members_touch_activity
  AFTER INSERT OR UPDATE OR DELETE ON public.group_members
  FOR EACH ROW EXECUTE FUNCTION public.trg_touch_roomsplit_activity();

DROP TRIGGER IF EXISTS trg_contributions_touch_activity ON public.contributions;
CREATE TRIGGER trg_contributions_touch_activity
  AFTER INSERT OR UPDATE ON public.contributions
  FOR EACH ROW EXECUTE FUNCTION public.trg_touch_roomsplit_activity();

DROP TRIGGER IF EXISTS trg_fund_requests_touch_activity ON public.fund_requests;
CREATE TRIGGER trg_fund_requests_touch_activity
  AFTER INSERT OR UPDATE OR DELETE ON public.fund_requests
  FOR EACH ROW EXECUTE FUNCTION public.trg_touch_roomsplit_activity();

DROP TRIGGER IF EXISTS trg_group_funds_touch_activity ON public.group_funds;
CREATE TRIGGER trg_group_funds_touch_activity
  AFTER INSERT OR UPDATE ON public.group_funds
  FOR EACH ROW EXECUTE FUNCTION public.trg_touch_roomsplit_activity();

DROP TRIGGER IF EXISTS trg_fund_adjustments_touch_activity ON public.fund_adjustments;
CREATE TRIGGER trg_fund_adjustments_touch_activity
  AFTER INSERT OR UPDATE ON public.fund_adjustments
  FOR EACH ROW EXECUTE FUNCTION public.trg_touch_roomsplit_activity();

DROP TRIGGER IF EXISTS trg_expenses_touch_activity ON public.expenses;
CREATE TRIGGER trg_expenses_touch_activity
  AFTER INSERT OR UPDATE OR DELETE ON public.expenses
  FOR EACH ROW EXECUTE FUNCTION public.trg_touch_roomsplit_activity();

DROP TRIGGER IF EXISTS trg_personal_loans_touch_activity ON public.personal_loans;
CREATE TRIGGER trg_personal_loans_touch_activity
  AFTER INSERT OR UPDATE ON public.personal_loans
  FOR EACH ROW EXECUTE FUNCTION public.trg_touch_roomsplit_activity();

DROP TRIGGER IF EXISTS trg_loan_repayments_touch_activity ON public.loan_repayments;
CREATE TRIGGER trg_loan_repayments_touch_activity
  AFTER INSERT OR UPDATE ON public.loan_repayments
  FOR EACH ROW EXECUTE FUNCTION public.trg_touch_roomsplit_activity();

DROP TRIGGER IF EXISTS trg_settlement_transfers_touch_activity ON public.settlement_transfers;
CREATE TRIGGER trg_settlement_transfers_touch_activity
  AFTER INSERT OR UPDATE ON public.settlement_transfers
  FOR EACH ROW EXECUTE FUNCTION public.trg_touch_roomsplit_activity();

-- 5. Safe Profile RPC Update: expose last_activity_at and force_logout_after
-- Never exposes clerk_user_id, auth_email, or recovery lock columns.
CREATE OR REPLACE FUNCTION public.get_my_roomsplit_profile()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_profile public.profiles%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('found', FALSE);
  END IF;

  SELECT * INTO v_profile
  FROM public.profiles
  WHERE id = v_uid
  LIMIT 1;

  IF v_profile.id IS NULL THEN
    RETURN jsonb_build_object('found', FALSE);
  END IF;

  IF v_profile.account_expires_at IS NOT NULL AND CURRENT_DATE >= v_profile.account_expires_at THEN
    RETURN jsonb_build_object(
      'found', FALSE,
      'expired', TRUE,
      'account_expires_at', v_profile.account_expires_at,
      'message', 'This university account has expired and can no longer access RoomSplit.'
    );
  END IF;

  RETURN jsonb_build_object(
    'found', TRUE,
    'profile', jsonb_build_object(
      'id', v_profile.id,
      'name', v_profile.name,
      'username', v_profile.username,
      'university_stage', v_profile.university_stage,
      'account_expires_at', v_profile.account_expires_at,
      'last_activity_at', v_profile.last_activity_at,
      'force_logout_after', v_profile.force_logout_after,
      'phone', v_profile.phone,
      'room_number', v_profile.room_number,
      'created_at', v_profile.created_at,
      'updated_at', v_profile.updated_at
    )
  );
END;
$$;

-- Allow authenticated clients to observe their own safe activity & logout columns via RLS
GRANT SELECT (last_activity_at, force_logout_after) ON public.profiles TO authenticated;

-- 6. Coordinated Lifecycle Processor (One Unified System):
--    Rule A: 3 consecutive months of group inactivity -> delete entire group + all related data + log out affected members (preserve accounts).
--    Rule B: 5 consecutive months of user inactivity in any group -> delete Clerk account + Supabase profile + financial involvement consistently.
--    Rule C: University-stage account expiry -> preserve existing stage expiry behavior.
-- Fail-closed on service_role; defaults to p_dry_run := TRUE.
CREATE OR REPLACE FUNCTION public.process_roomsplit_account_lifecycle(
  p_dry_run BOOLEAN DEFAULT TRUE,
  p_as_of_date DATE DEFAULT CURRENT_DATE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_as_of DATE := coalesce(p_as_of_date, CURRENT_DATE);
  v_dry_run BOOLEAN := coalesce(p_dry_run, TRUE);
  v_group_cutoff_date DATE := (v_as_of - INTERVAL '3 months')::DATE;
  v_user_cutoff_date DATE := (v_as_of - INTERVAL '5 months')::DATE;

  v_stage_expired_ids UUID[] := ARRAY[]::UUID[];
  v_inactive_user_ids UUID[] := ARRAY[]::UUID[];
  v_all_deleted_user_ids UUID[] := ARRAY[]::UUID[];
  v_logout_user_ids UUID[] := ARRAY[]::UUID[];
  v_pending_auth_rows JSONB := '[]'::jsonb;

  v_expired_accounts JSONB := '[]'::jsonb;
  v_inactive_accounts JSONB := '[]'::jsonb;
  v_ownership_transfers JSONB := '[]'::jsonb;
  v_membership_removals JSONB := '[]'::jsonb;
  v_groups_to_delete JSONB := '[]'::jsonb;
  v_inactive_groups_to_delete JSONB := '[]'::jsonb;
  v_logged_out_users JSONB := '[]'::jsonb;
  v_preserved_groups JSONB := '[]'::jsonb;

  v_prof RECORD;
  v_grp RECORD;
  v_rem RECORD;
  v_affected RECORD;
  v_exp_row RECORD;
  v_successor RECORD;

  v_is_group_inactive_3m BOOLEAN;
  v_active_count INT;
  v_old_admin_name TEXT;
  v_current_owner_id UUID;
  v_inactive_uid UUID;

  v_new_shared UUID[];
  v_old_count INT;
  v_rem_count INT;
  v_scale NUMERIC;
  v_new_allocs JSONB;
  v_final_allocs JSONB;
  v_alloc JSONB;
  v_alloc_idx INT;
  v_alloc_total INT;
  v_alloc_amt NUMERIC(14,2);
  v_rem_personal_sum NUMERIC(14,2);
  v_target_total NUMERIC(14,2);
  v_new_from_fund NUMERIC(14,2);
  v_new_personal NUMERIC(14,2);
  v_new_amount NUMERIC(14,2);
  v_running_personal NUMERIC(14,2);
  v_first_payer_id UUID;
  v_payer_names TEXT;
  v_derived_source TEXT;
  v_was_shared BOOLEAN;
  v_touched_allocs BOOLEAN;

  v_expired_count INT := 0;
  v_inactive_user_count INT := 0;
  v_transfer_count INT := 0;
  v_removal_count INT := 0;
  v_deleted_group_count INT := 0;
  v_inactive_group_count INT := 0;
  v_logged_out_count INT := 0;
  v_preserved_group_count INT := 0;
  v_summary JSONB;
BEGIN
  -- Fail-closed authorization: strictly service_role only
  IF public.try_current_jwt_role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Permission denied: lifecycle processor requires service_role.';
  END IF;

  -- Serialize lifecycle runs to guard against concurrent duplicate execution
  PERFORM pg_advisory_xact_lock(70072026);
  PERFORM set_config('roomsplit.lifecycle_running', 'true', true);

  -- Step 1: Collect University-Stage Expired AND 5-Month Inactive User Accounts (kept separate)
  FOR v_prof IN
    SELECT id, clerk_user_id, name, username, university_stage, account_expires_at,
           coalesce(last_activity_at, created_at) AS effective_last_activity
    FROM public.profiles
    WHERE (account_expires_at IS NOT NULL AND account_expires_at <= v_as_of)
       OR ((coalesce(last_activity_at, created_at) AT TIME ZONE 'UTC')::DATE <= v_user_cutoff_date)
    ORDER BY created_at ASC, id ASC
  LOOP
    IF v_prof.account_expires_at IS NOT NULL AND v_prof.account_expires_at <= v_as_of THEN
      v_stage_expired_ids := array_append(v_stage_expired_ids, v_prof.id);
      v_all_deleted_user_ids := array_append(v_all_deleted_user_ids, v_prof.id);
      v_expired_count := v_expired_count + 1;
      v_expired_accounts := v_expired_accounts || jsonb_build_array(
        jsonb_build_object(
          'user_id', v_prof.id,
          'name', v_prof.name,
          'username', v_prof.username,
          'university_stage', v_prof.university_stage,
          'account_expires_at', v_prof.account_expires_at
        )
      );
      v_pending_auth_rows := v_pending_auth_rows || jsonb_build_array(
        jsonb_build_object(
          'user_id', v_prof.id,
          'clerk_user_id', v_prof.clerk_user_id,
          'reason', 'stage_expired'
        )
      );
    ELSIF (v_prof.effective_last_activity AT TIME ZONE 'UTC')::DATE <= v_user_cutoff_date THEN
      v_inactive_user_ids := array_append(v_inactive_user_ids, v_prof.id);
      v_all_deleted_user_ids := array_append(v_all_deleted_user_ids, v_prof.id);
      v_inactive_user_count := v_inactive_user_count + 1;
      v_inactive_accounts := v_inactive_accounts || jsonb_build_array(
        jsonb_build_object(
          'user_id', v_prof.id,
          'clerk_user_id', v_prof.clerk_user_id,
          'name', v_prof.name,
          'username', v_prof.username,
          'last_activity_at', v_prof.effective_last_activity
        )
      );
      v_pending_auth_rows := v_pending_auth_rows || jsonb_build_array(
        jsonb_build_object(
          'user_id', v_prof.id,
          'clerk_user_id', v_prof.clerk_user_id,
          'reason', 'user_inactivity_5m'
        )
      );
    END IF;
  END LOOP;

  -- Step 2: Evaluate every group affected by 3-month group inactivity, 5-month user inactivity, or stage expiry
  FOR v_grp IN
    SELECT g.id, g.name, g.code, g.main_admin_id,
           coalesce(g.last_activity_at, g.created_at) AS effective_last_activity
    FROM public.groups g
    WHERE (coalesce(g.last_activity_at, g.created_at) AT TIME ZONE 'UTC')::DATE <= v_group_cutoff_date
       OR (
         array_length(v_all_deleted_user_ids, 1) IS NOT NULL
         AND (
           g.main_admin_id = ANY(v_all_deleted_user_ids)
           OR EXISTS (
             SELECT 1 FROM public.group_members gm
             WHERE gm.group_id = g.id AND gm.user_id = ANY(v_all_deleted_user_ids)
           )
         )
       )
       OR NOT EXISTS (
         SELECT 1
         FROM public.group_members gm
         JOIN public.profiles p ON p.id = gm.user_id
         WHERE gm.group_id = g.id
           AND NOT (gm.user_id = ANY(v_all_deleted_user_ids))
           AND (p.account_expires_at IS NULL OR p.account_expires_at > v_as_of)
       )
    ORDER BY g.id ASC
    FOR UPDATE
  LOOP
    v_is_group_inactive_3m :=
      (v_grp.effective_last_activity AT TIME ZONE 'UTC')::DATE <= v_group_cutoff_date;

    SELECT count(*) INTO v_active_count
    FROM public.group_members gm
    JOIN public.profiles p ON p.id = gm.user_id
    WHERE gm.group_id = v_grp.id
      AND NOT (gm.user_id = ANY(v_all_deleted_user_ids))
      AND (p.account_expires_at IS NULL OR p.account_expires_at > v_as_of);

    -- Rule A (3-month inactive group) OR empty group with zero surviving active members:
    IF v_is_group_inactive_3m OR v_active_count = 0 THEN
      v_deleted_group_count := v_deleted_group_count + 1;
      IF v_is_group_inactive_3m THEN
        v_inactive_group_count := v_inactive_group_count + 1;
        v_inactive_groups_to_delete := v_inactive_groups_to_delete || jsonb_build_array(
          jsonb_build_object(
            'group_id', v_grp.id,
            'group_name', v_grp.name,
            'code', v_grp.code,
            'reason', 'group_inactivity_3m',
            'last_activity_at', v_grp.effective_last_activity
          )
        );
      END IF;

      v_groups_to_delete := v_groups_to_delete || jsonb_build_array(
        jsonb_build_object(
          'group_id', v_grp.id,
          'group_name', v_grp.name,
          'code', v_grp.code,
          'reason', CASE WHEN v_is_group_inactive_3m THEN 'group_inactivity_3m' ELSE 'no_active_members' END,
          'last_activity_at', v_grp.effective_last_activity
        )
      );

      -- Log out surviving members affected by a deleted 3-month inactive group while keeping their personal accounts intact
      FOR v_affected IN
        SELECT gm.user_id, p.clerk_user_id, p.name, p.username
        FROM public.group_members gm
        JOIN public.profiles p ON p.id = gm.user_id
        WHERE gm.group_id = v_grp.id
          AND NOT (gm.user_id = ANY(v_all_deleted_user_ids))
          AND (p.account_expires_at IS NULL OR p.account_expires_at > v_as_of)
        ORDER BY gm.joined_at ASC, gm.user_id ASC
      LOOP
        IF NOT (v_affected.user_id = ANY(v_logout_user_ids)) THEN
          v_logout_user_ids := array_append(v_logout_user_ids, v_affected.user_id);
          v_logged_out_count := v_logged_out_count + 1;
          v_logged_out_users := v_logged_out_users || jsonb_build_array(
            jsonb_build_object(
              'user_id', v_affected.user_id,
              'clerk_user_id', v_affected.clerk_user_id,
              'name', v_affected.name,
              'username', v_affected.username,
              'group_id', v_grp.id,
              'group_name', v_grp.name,
              'reason', 'group_inactivity_3m'
            )
          );

          IF NOT v_dry_run THEN
            UPDATE public.profiles
            SET force_logout_after = NOW(),
                updated_at = NOW()
            WHERE id = v_affected.user_id;

            INSERT INTO public.pending_session_logouts (
              user_id, clerk_user_id, reason, group_id
            )
            VALUES (
              v_affected.user_id, v_affected.clerk_user_id, 'group_inactivity_3m', v_grp.id
            )
            ON CONFLICT (user_id) WHERE completed_at IS NULL DO UPDATE SET
              queued_at = NOW(),
              group_id = EXCLUDED.group_id,
              clerk_user_id = coalesce(EXCLUDED.clerk_user_id, public.pending_session_logouts.clerk_user_id),
              reason = EXCLUDED.reason;
          END IF;
        END IF;
      END LOOP;

      IF NOT v_dry_run THEN
        -- Cascade deletes: group_members, group_secrets, contributions, fund_requests,
        -- group_funds, fund_adjustments, expenses, personal_loans, loan_repayments,
        -- settlement_transfers, activities
        DELETE FROM public.groups WHERE id = v_grp.id;
      END IF;
    ELSE
      -- Surviving group with active members -> preserve group & other members
      v_preserved_group_count := v_preserved_group_count + 1;
      v_preserved_groups := v_preserved_groups || jsonb_build_array(
        jsonb_build_object(
          'group_id', v_grp.id,
          'group_name', v_grp.name,
          'remaining_active_count', v_active_count
        )
      );
      v_current_owner_id := v_grp.main_admin_id;

      IF array_length(v_all_deleted_user_ids, 1) IS NOT NULL THEN
        FOR v_rem IN
          SELECT gm.user_id, gm.display_name
          FROM public.group_members gm
          WHERE gm.group_id = v_grp.id
            AND gm.user_id = ANY(v_all_deleted_user_ids)
          ORDER BY gm.joined_at ASC, gm.user_id ASC
        LOOP
          v_removal_count := v_removal_count + 1;
          v_membership_removals := v_membership_removals || jsonb_build_array(
            jsonb_build_object(
              'group_id', v_grp.id,
              'group_name', v_grp.name,
              'user_id', v_rem.user_id,
              'user_name', v_rem.display_name,
              'reason', CASE WHEN v_rem.user_id = ANY(v_inactive_user_ids) THEN 'user_inactivity_5m' ELSE 'stage_expired' END
            )
          );
        END LOOP;
      END IF;

      -- Ensure Main Admin ownership transfers cleanly if current owner is deleted/expired
      IF v_grp.main_admin_id = ANY(v_all_deleted_user_ids) OR NOT EXISTS (
        SELECT 1
        FROM public.group_members gm
        JOIN public.profiles p ON p.id = gm.user_id
        WHERE gm.group_id = v_grp.id
          AND gm.user_id = v_grp.main_admin_id
          AND (p.account_expires_at IS NULL OR p.account_expires_at > v_as_of)
      ) THEN
        SELECT gm.user_id, gm.display_name, gm.role
        INTO v_successor
        FROM public.group_members gm
        JOIN public.profiles p ON p.id = gm.user_id
        WHERE gm.group_id = v_grp.id
          AND NOT (gm.user_id = ANY(v_all_deleted_user_ids))
          AND (p.account_expires_at IS NULL OR p.account_expires_at > v_as_of)
        ORDER BY CASE WHEN gm.role = 'co_admin' THEN 0 ELSE 1 END ASC,
                 gm.joined_at ASC,
                 gm.user_id ASC
        LIMIT 1;

        IF v_successor.user_id IS NOT NULL THEN
          v_current_owner_id := v_successor.user_id;

          SELECT coalesce(gm.display_name, p.name, 'Previous Admin')
          INTO v_old_admin_name
          FROM public.profiles p
          LEFT JOIN public.group_members gm
            ON gm.group_id = v_grp.id AND gm.user_id = v_grp.main_admin_id
          WHERE p.id = v_grp.main_admin_id
          LIMIT 1;

          v_transfer_count := v_transfer_count + 1;
          v_ownership_transfers := v_ownership_transfers || jsonb_build_array(
            jsonb_build_object(
              'group_id', v_grp.id,
              'group_name', v_grp.name,
              'previous_owner_id', v_grp.main_admin_id,
              'new_owner_id', v_successor.user_id,
              'new_owner_name', v_successor.display_name,
              'new_owner_previous_role', v_successor.role
            )
          );

          IF NOT v_dry_run THEN
            IF array_length(v_all_deleted_user_ids, 1) IS NOT NULL THEN
              DELETE FROM public.group_members
              WHERE group_id = v_grp.id
                AND user_id = ANY(v_all_deleted_user_ids);
            END IF;

            UPDATE public.group_members
            SET role = 'member'
            WHERE group_id = v_grp.id
              AND role = 'main_admin'
              AND user_id <> v_successor.user_id;

            UPDATE public.group_members
            SET role = 'main_admin'
            WHERE group_id = v_grp.id
              AND user_id = v_successor.user_id;

            UPDATE public.groups
            SET main_admin_id = v_successor.user_id
            WHERE id = v_grp.id;

            INSERT INTO public.activities (
              group_id, type, title, description, amount, actor_name, target_name, activity_date
            )
            VALUES (
              v_grp.id,
              'settlement',
              'Automatic Ownership Transfer',
              coalesce(v_old_admin_name, 'Main Admin') || ' account removed; Main Admin ownership transferred to ' || v_successor.display_name,
              0,
              'System',
              v_successor.display_name,
              v_as_of::TEXT
            );
          END IF;
        END IF;
      ELSE
        IF NOT v_dry_run AND array_length(v_all_deleted_user_ids, 1) IS NOT NULL THEN
          DELETE FROM public.group_members
          WHERE group_id = v_grp.id
            AND user_id = ANY(v_all_deleted_user_ids);
        END IF;
      END IF;

      -- Clean up financial involvement of 5-month inactive users in surviving groups
      -- while keeping other users' accounts, records, and math consistent.
      IF NOT v_dry_run AND array_length(v_inactive_user_ids, 1) IS NOT NULL THEN
        FOREACH v_inactive_uid IN ARRAY v_inactive_user_ids
        LOOP
          -- Only clean financial involvement if user belonged to / had involvement in this group
          IF EXISTS (
            SELECT 1 FROM public.contributions WHERE group_id = v_grp.id AND member_id = v_inactive_uid
            UNION ALL
            SELECT 1 FROM public.fund_requests WHERE group_id = v_grp.id AND member_id = v_inactive_uid
            UNION ALL
            SELECT 1 FROM public.fund_adjustments WHERE group_id = v_grp.id AND (recipient_id = v_inactive_uid OR target_member_id = v_inactive_uid OR created_by_id = v_inactive_uid)
            UNION ALL
            SELECT 1 FROM public.personal_loans WHERE group_id = v_grp.id AND (borrower_id = v_inactive_uid OR lender_id = v_inactive_uid)
            UNION ALL
            SELECT 1 FROM public.settlement_transfers WHERE group_id = v_grp.id AND (from_member_id = v_inactive_uid OR to_member_id = v_inactive_uid OR recorded_by_id = v_inactive_uid)
            UNION ALL
            SELECT 1 FROM public.expenses WHERE group_id = v_grp.id AND (
              v_inactive_uid = ANY(shared_member_ids)
              OR personal_payer_id = v_inactive_uid
              OR purchaser_id = v_inactive_uid
              OR created_by_member_id = v_inactive_uid
            )
            UNION ALL
            SELECT 1 FROM public.group_funds WHERE group_id = v_grp.id AND (
              member_targets ? v_inactive_uid::TEXT
              OR created_by_id = v_inactive_uid
              OR updated_by_id = v_inactive_uid
            )
          ) THEN
            DELETE FROM public.fund_requests
            WHERE group_id = v_grp.id AND member_id = v_inactive_uid;

            UPDATE public.fund_requests
            SET reviewed_by_admin_id = NULL
            WHERE group_id = v_grp.id AND reviewed_by_admin_id = v_inactive_uid;

            DELETE FROM public.contributions
            WHERE group_id = v_grp.id AND member_id = v_inactive_uid;

            UPDATE public.contributions
            SET confirmed_by_admin_id = NULL
            WHERE group_id = v_grp.id AND confirmed_by_admin_id = v_inactive_uid;

            DELETE FROM public.fund_adjustments
            WHERE group_id = v_grp.id
              AND (
                (adjustment_type = 'return' AND recipient_id = v_inactive_uid)
                OR (adjustment_type IN ('member_add', 'member_deduct') AND target_member_id = v_inactive_uid)
              );

            UPDATE public.fund_adjustments
            SET created_by_id = v_current_owner_id
            WHERE group_id = v_grp.id AND created_by_id = v_inactive_uid;

            UPDATE public.group_funds
            SET member_targets = member_targets - v_inactive_uid::TEXT,
                created_by_id = CASE WHEN created_by_id = v_inactive_uid THEN NULL ELSE created_by_id END,
                updated_by_id = CASE WHEN updated_by_id = v_inactive_uid THEN NULL ELSE updated_by_id END
            WHERE group_id = v_grp.id
              AND (
                member_targets ? v_inactive_uid::TEXT
                OR created_by_id = v_inactive_uid
                OR updated_by_id = v_inactive_uid
              );

            DELETE FROM public.personal_loans
            WHERE group_id = v_grp.id
              AND (borrower_id = v_inactive_uid OR lender_id = v_inactive_uid);

            UPDATE public.loan_repayments
            SET submitted_by_id = CASE WHEN submitted_by_id = v_inactive_uid THEN NULL ELSE submitted_by_id END,
                confirmed_by_id = CASE WHEN confirmed_by_id = v_inactive_uid THEN NULL ELSE confirmed_by_id END,
                reviewed_by_id = CASE WHEN reviewed_by_id = v_inactive_uid THEN NULL ELSE reviewed_by_id END
            WHERE group_id = v_grp.id
              AND (submitted_by_id = v_inactive_uid OR confirmed_by_id = v_inactive_uid OR reviewed_by_id = v_inactive_uid);

            DELETE FROM public.settlement_transfers
            WHERE group_id = v_grp.id
              AND (from_member_id = v_inactive_uid OR to_member_id = v_inactive_uid);

            UPDATE public.settlement_transfers
            SET recorded_by_id = v_current_owner_id
            WHERE group_id = v_grp.id AND recorded_by_id = v_inactive_uid;

            -- Clean expenses referencing the deleted 5-month inactive user
            FOR v_exp_row IN
              SELECT *
              FROM public.expenses
              WHERE group_id = v_grp.id
                AND (
                  v_inactive_uid = ANY(shared_member_ids)
                  OR personal_payer_id = v_inactive_uid
                  OR purchaser_id = v_inactive_uid
                  OR created_by_member_id = v_inactive_uid
                  OR EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(coalesce(personal_allocations, '[]'::jsonb)) elem
                    WHERE elem->>'memberId' = v_inactive_uid::TEXT
                  )
                )
              FOR UPDATE
            LOOP
              v_was_shared := (v_inactive_uid = ANY(v_exp_row.shared_member_ids));
              v_old_count := coalesce(array_length(v_exp_row.shared_member_ids, 1), 0);
              v_new_shared := array_remove(v_exp_row.shared_member_ids, v_inactive_uid);
              v_rem_count := coalesce(array_length(v_new_shared, 1), 0);

              IF v_was_shared AND v_rem_count = 0 THEN
                DELETE FROM public.expenses WHERE id = v_exp_row.id;
                CONTINUE;
              END IF;

              v_new_allocs := '[]'::jsonb;
              v_rem_personal_sum := 0;
              v_touched_allocs := FALSE;

              IF v_exp_row.personal_allocations IS NOT NULL
                 AND jsonb_typeof(v_exp_row.personal_allocations) = 'array'
                 AND jsonb_array_length(v_exp_row.personal_allocations) > 0 THEN
                FOR v_alloc IN SELECT * FROM jsonb_array_elements(v_exp_row.personal_allocations)
                LOOP
                  IF v_alloc->>'memberId' = v_inactive_uid::TEXT THEN
                    v_touched_allocs := TRUE;
                    CONTINUE;
                  END IF;
                  v_alloc_amt := round(coalesce((v_alloc->>'amount')::NUMERIC, 0), 2);
                  IF v_alloc_amt > 0 THEN
                    v_new_allocs := v_new_allocs || jsonb_build_array(v_alloc);
                    v_rem_personal_sum := v_rem_personal_sum + v_alloc_amt;
                  END IF;
                END LOOP;
              ELSIF v_exp_row.personal_payer_id IS NOT NULL
                    AND v_exp_row.personal_payer_id <> v_inactive_uid
                    AND v_exp_row.paid_personally > 0 THEN
                v_new_allocs := jsonb_build_array(
                  jsonb_build_object(
                    'memberId', v_exp_row.personal_payer_id,
                    'memberName', coalesce(v_exp_row.personal_payer_name, 'Member'),
                    'amount', v_exp_row.paid_personally
                  )
                );
                v_rem_personal_sum := v_exp_row.paid_personally;
              ELSIF v_exp_row.personal_payer_id = v_inactive_uid THEN
                v_touched_allocs := TRUE;
              END IF;

              IF v_was_shared AND v_old_count > 0 THEN
                v_scale := v_rem_count::NUMERIC / v_old_count::NUMERIC;
                v_new_from_fund := round(v_exp_row.paid_from_group_fund * v_scale, 2);
                v_new_personal := least(v_rem_personal_sum, round(v_exp_row.paid_personally * v_scale, 2));
              ELSE
                v_new_from_fund := v_exp_row.paid_from_group_fund;
                v_new_personal := v_rem_personal_sum;
              END IF;

              v_new_amount := round(v_new_from_fund + v_new_personal, 2);

              IF v_new_amount <= 0 THEN
                DELETE FROM public.expenses WHERE id = v_exp_row.id;
                CONTINUE;
              END IF;

              v_final_allocs := '[]'::jsonb;
              v_first_payer_id := NULL;
              v_payer_names := '';
              v_running_personal := 0;
              v_alloc_total := jsonb_array_length(v_new_allocs);

              IF v_new_personal > 0 AND v_alloc_total > 0 AND v_rem_personal_sum > 0 THEN
                v_alloc_idx := 0;
                FOR v_alloc IN SELECT * FROM jsonb_array_elements(v_new_allocs)
                LOOP
                  v_alloc_idx := v_alloc_idx + 1;
                  IF v_alloc_idx = v_alloc_total THEN
                    v_alloc_amt := greatest(0, round(v_new_personal - v_running_personal, 2));
                  ELSE
                    v_alloc_amt := round((v_alloc->>'amount')::NUMERIC * (v_new_personal / v_rem_personal_sum), 2);
                    v_running_personal := v_running_personal + v_alloc_amt;
                  END IF;
                  IF v_alloc_amt > 0 THEN
                    v_final_allocs := v_final_allocs || jsonb_build_array(
                      jsonb_build_object(
                        'memberId', v_alloc->>'memberId',
                        'memberName', v_alloc->>'memberName',
                        'amount', v_alloc_amt
                      )
                    );
                    v_first_payer_id := coalesce(v_first_payer_id, (v_alloc->>'memberId')::UUID);
                    v_payer_names := CASE
                      WHEN v_payer_names = '' THEN v_alloc->>'memberName'
                      ELSE v_payer_names || ', ' || (v_alloc->>'memberName')
                    END;
                  END IF;
                END LOOP;
              ELSE
                v_new_personal := 0;
                v_new_amount := v_new_from_fund;
              END IF;

              IF v_new_amount <= 0 THEN
                DELETE FROM public.expenses WHERE id = v_exp_row.id;
                CONTINUE;
              END IF;

              v_derived_source := CASE
                WHEN v_new_from_fund > 0 AND v_new_personal > 0 THEN 'split_group_personal'
                WHEN v_new_from_fund > 0 THEN 'group_fund'
                ELSE 'personal'
              END;

              UPDATE public.expenses
              SET amount = v_new_amount,
                  shared_member_ids = v_new_shared,
                  payment_source = v_derived_source,
                  paid_from_group_fund = v_new_from_fund,
                  fund_id = CASE WHEN v_new_from_fund > 0 THEN v_exp_row.fund_id ELSE NULL END,
                  fund_name = CASE WHEN v_new_from_fund > 0 THEN v_exp_row.fund_name ELSE NULL END,
                  personal_payer_id = v_first_payer_id,
                  personal_payer_name = nullif(v_payer_names, ''),
                  personal_allocations = v_final_allocs,
                  paid_personally = v_new_personal,
                  purchaser_id = CASE WHEN purchaser_id = v_inactive_uid THEN v_current_owner_id ELSE purchaser_id END,
                  created_by_member_id = CASE WHEN created_by_member_id = v_inactive_uid THEN v_current_owner_id ELSE created_by_member_id END
              WHERE id = v_exp_row.id;
            END LOOP;
          END IF;
        END LOOP;
      END IF;
    END IF;
  END LOOP;

  -- Step 3: Delete expired & 5-month inactive profiles and queue permanent Clerk account deletions (Execute mode ONLY)
  IF NOT v_dry_run AND array_length(v_all_deleted_user_ids, 1) IS NOT NULL THEN
    INSERT INTO public.pending_auth_deletions (user_id, clerk_user_id, deletion_reason, expired_on)
    SELECT
      (elem->>'user_id')::UUID,
      nullif(elem->>'clerk_user_id', ''),
      elem->>'reason',
      v_as_of
    FROM jsonb_array_elements(v_pending_auth_rows) AS elem
    ON CONFLICT (user_id) DO UPDATE SET
      clerk_user_id = coalesce(EXCLUDED.clerk_user_id, public.pending_auth_deletions.clerk_user_id),
      deletion_reason = coalesce(EXCLUDED.deletion_reason, public.pending_auth_deletions.deletion_reason);

    DELETE FROM public.group_members
    WHERE user_id = ANY(v_all_deleted_user_ids);

    DELETE FROM public.profiles
    WHERE id = ANY(v_all_deleted_user_ids);
  END IF;

  v_summary := jsonb_build_object(
    'success', TRUE,
    'dry_run', v_dry_run,
    'as_of_date', v_as_of,
    'expired_accounts', v_expired_accounts,
    'inactive_accounts', v_inactive_accounts,
    'ownership_transfers', v_ownership_transfers,
    'membership_removals', v_membership_removals,
    'groups_to_delete', v_groups_to_delete,
    'inactive_groups_to_delete', v_inactive_groups_to_delete,
    'logged_out_users', v_logged_out_users,
    'preserved_groups', v_preserved_groups,
    'auth_user_ids_to_delete', to_jsonb(coalesce(v_all_deleted_user_ids, ARRAY[]::UUID[])),
    'counts', jsonb_build_object(
      'expired_accounts', v_expired_count,
      'inactive_accounts', v_inactive_user_count,
      'ownership_transfers', v_transfer_count,
      'membership_removals', v_removal_count,
      'groups_deleted', v_deleted_group_count,
      'inactive_groups_deleted', v_inactive_group_count,
      'logged_out_users', v_logged_out_count,
      'groups_preserved', v_preserved_group_count
    )
  );

  INSERT INTO public.lifecycle_cleanup_runs (as_of_date, dry_run, summary)
  VALUES (v_as_of, v_dry_run, v_summary);

  RETURN v_summary;
END;
$$;

-- 7. Strict Least-Privilege Permissions
REVOKE ALL ON FUNCTION
  public.try_current_roomsplit_user_id(),
  public.try_current_jwt_role(),
  public.touch_roomsplit_activity(UUID, UUID),
  public.trg_touch_roomsplit_activity(),
  public.process_roomsplit_account_lifecycle(BOOLEAN, DATE)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.process_roomsplit_account_lifecycle(BOOLEAN, DATE) TO service_role;

REVOKE ALL ON FUNCTION public.get_my_roomsplit_profile() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_roomsplit_profile() TO authenticated;

-- ============================================================================
-- COORDINATED SCHEDULE NOTE (DRY-RUN BY DEFAULT)
-- Permanent automatic deletion & Clerk user deletion stay DISABLED until:
--   1) Dry-run reports in public.lifecycle_cleanup_runs are reviewed, AND
--   2) Edge Function secrets CLERK_SECRET_KEY and ENABLE_PERMANENT_ACCOUNT_DELETION="true"
--      are explicitly configured, and invoked with {"dryRun": false}.
-- ============================================================================

COMMIT;
