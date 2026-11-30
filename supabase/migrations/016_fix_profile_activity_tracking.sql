-- ============================================================================
-- Migration 016: Fix Profile Activity Tracking Trigger
-- Forward migration on top of Migration 015.
-- Applies the activity-trigger correction to public.trg_touch_roomsplit_activity()
-- on live databases where Migration 015 was already deployed before this fix.
--
-- Does NOT modify Migration 015 or Migrations 001-014.
-- Does NOT change any financial logic, balances, or unrelated functions.
-- ============================================================================

BEGIN;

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

REVOKE ALL ON FUNCTION public.trg_touch_roomsplit_activity() FROM PUBLIC, anon, authenticated;

COMMIT;
