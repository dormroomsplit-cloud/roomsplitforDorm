-- ============================================================================
-- Migration 015: Safe Lifecycle Prerequisites (Self-Contained on Top of 014)
-- Forward migration on top of Migrations 001-011 and 014.
-- Does NOT modify Migrations 001-014 and does NOT apply Migration 013's
-- proportional scaling or deletion logic.
--
-- Adds ONLY non-financial prerequisites required by Migration 014:
--   1. Missing activity/Clerk/logout columns & indexes on profiles, groups,
--      and pending_auth_deletions.
--   2. public.pending_session_logouts table, partial unique index & RLS.
--   3. Fail-closed public.try_current_jwt_role() &
--      public.try_current_roomsplit_user_id() helpers.
--   4. Non-financial last_activity_at backfill (WHERE NULL) + activity
--      touch helper & triggers (respecting roomsplit.lifecycle_running).
--   5. Preserves strict service_role-only permissions where required.
-- ============================================================================

BEGIN;

-- 1. Missing Activity, Clerk & Logout Tracking Columns and Indexes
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

-- 2. Pending Session Logouts Queue (Service-Role Only)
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

-- 3. Fail-Closed Identity & JWT Role Helpers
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

-- 4. Non-Financial Activity Backfill (Verified Against Migrations 001-011)
-- Read-only across financial tables; only populates NULL last_activity_at timestamps.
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

-- 5. Activity Touch Helper & Triggers (Only updates last_activity_at; respects lifecycle_running)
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
    -- Skip recursion when touch_roomsplit_activity only updated groups.last_activity_at
    IF TG_OP = 'UPDATE'
       AND NEW.last_activity_at IS DISTINCT FROM OLD.last_activity_at
       AND (to_jsonb(NEW) - 'last_activity_at') = (to_jsonb(OLD) - 'last_activity_at') THEN
      RETURN NEW;
    END IF;
    v_group_id := NEW.id;
    v_actor_id := coalesce(v_actor_id, NEW.main_admin_id);
  ELSIF TG_TABLE_NAME = 'group_secrets' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
  ELSIF TG_TABLE_NAME = 'group_members' THEN
    -- Ignore personal profile-sync updates (display_name, username, university_stage, phone, room_number)
    IF TG_OP = 'UPDATE'
       AND (to_jsonb(NEW) - ARRAY['display_name', 'username', 'university_stage', 'phone', 'room_number'])
         = (to_jsonb(OLD) - ARRAY['display_name', 'username', 'university_stage', 'phone', 'room_number']) THEN
      RETURN NEW;
    END IF;
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.user_id, OLD.user_id);
  ELSIF TG_TABLE_NAME = 'contributions' THEN
    -- Ignore personal profile-sync updates that only refresh member_name
    IF TG_OP = 'UPDATE'
       AND (to_jsonb(NEW) - 'member_name') = (to_jsonb(OLD) - 'member_name') THEN
      RETURN NEW;
    END IF;
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.confirmed_by_admin_id, OLD.confirmed_by_admin_id);
  ELSIF TG_TABLE_NAME = 'fund_requests' THEN
    -- Ignore personal profile-sync updates that only refresh member_name
    IF TG_OP = 'UPDATE'
       AND (to_jsonb(NEW) - 'member_name') = (to_jsonb(OLD) - 'member_name') THEN
      RETURN NEW;
    END IF;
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

-- 6. Strict Least-Privilege Permissions
REVOKE ALL ON FUNCTION
  public.try_current_roomsplit_user_id(),
  public.try_current_jwt_role(),
  public.touch_roomsplit_activity(UUID, UUID),
  public.trg_touch_roomsplit_activity()
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.try_current_roomsplit_user_id()
TO authenticated, service_role;

GRANT EXECUTE ON FUNCTION
  public.try_current_jwt_role()
TO service_role;

DO $$
BEGIN
  IF to_regprocedure('public.process_roomsplit_account_lifecycle(boolean, date)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.process_roomsplit_account_lifecycle(BOOLEAN, DATE) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.process_roomsplit_account_lifecycle(BOOLEAN, DATE) TO service_role;
  END IF;
END
$$;

GRANT SELECT (last_activity_at, force_logout_after) ON public.profiles TO authenticated;

COMMIT;
