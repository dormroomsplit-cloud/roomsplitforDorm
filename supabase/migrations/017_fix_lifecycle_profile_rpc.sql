-- ============================================================================
-- Migration 017: Fix Lifecycle Profile RPC (Expose Activity & Force-Logout Fields)
-- Forward migration on top of Migrations 014, 015, and 016.
-- Updates public.get_my_roomsplit_profile() so authenticated clients receive
-- last_activity_at and force_logout_after (columns added in Migration 015)
-- without applying Migration 013.
--
-- Does NOT modify Migrations 001-016.
-- Does NOT include unrelated lifecycle, scaling, or deletion logic from 013.
-- ============================================================================

BEGIN;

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

REVOKE ALL ON FUNCTION public.get_my_roomsplit_profile() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_roomsplit_profile() TO authenticated;

COMMIT;
