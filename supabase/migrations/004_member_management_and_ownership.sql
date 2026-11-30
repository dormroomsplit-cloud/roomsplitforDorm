-- ============================================================================
-- Migration 004: Group Roles, Member Management & Main Ownership Transfer
-- Non-destructive incremental migration: preserves all accounts & financial data.
-- ============================================================================

-- 1. Guarantee at most one Main Admin row per group in group_members
CREATE UNIQUE INDEX IF NOT EXISTS idx_group_members_single_main_admin
  ON public.group_members (group_id)
  WHERE role = 'main_admin';

-- 2. Main Admin: Appoint Co-Admin or Demote Co-Admin to Member
CREATE OR REPLACE FUNCTION public.set_roomsplit_member_role(
  p_group_id UUID,
  p_target_user_id UUID,
  p_role TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_group public.groups%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN FALSE;
  END IF;

  IF p_role NOT IN ('co_admin', 'member') THEN
    RETURN FALSE;
  END IF;

  SELECT * INTO v_group
  FROM public.groups
  WHERE id = p_group_id
  FOR UPDATE;

  IF v_group.id IS NULL OR v_group.main_admin_id <> v_uid THEN
    RETURN FALSE;
  END IF;

  IF NOT public.is_group_main_admin(p_group_id) THEN
    RETURN FALSE;
  END IF;

  IF p_target_user_id = v_group.main_admin_id THEN
    RETURN FALSE;
  END IF;

  UPDATE public.group_members
  SET role = p_role
  WHERE group_id = p_group_id
    AND user_id = p_target_user_id;

  RETURN FOUND;
END;
$$;

-- 3. Remove Member (Main Admin removes Co-Admin/Member; Co-Admin removes Member only)
-- Preserves personal account, other group memberships, and all group financial history.
CREATE OR REPLACE FUNCTION public.remove_roomsplit_member(
  p_group_id UUID,
  p_target_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_group public.groups%ROWTYPE;
  v_actor public.group_members%ROWTYPE;
  v_target public.group_members%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please log in first.');
  END IF;

  SELECT * INTO v_group
  FROM public.groups
  WHERE id = p_group_id
  FOR UPDATE;

  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Group not found.');
  END IF;

  SELECT * INTO v_actor
  FROM public.group_members
  WHERE group_id = p_group_id AND user_id = v_uid;

  IF v_actor.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  SELECT * INTO v_target
  FROM public.group_members
  WHERE group_id = p_group_id AND user_id = p_target_user_id;

  IF v_target.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Member not found in this group.');
  END IF;

  IF p_target_user_id = v_uid THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Use Leave This Group to remove yourself.');
  END IF;

  IF p_target_user_id = v_group.main_admin_id OR v_target.role = 'main_admin' THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Main Admin cannot be removed from the group.');
  END IF;

  IF v_actor.role = 'main_admin' AND v_group.main_admin_id = v_uid THEN
    -- Main Admin can remove Co-Admins and ordinary Members
    NULL;
  ELSIF v_actor.role = 'co_admin' THEN
    IF v_target.role <> 'member' THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Co-Admins can only remove ordinary members.');
    END IF;
  ELSE
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Members cannot remove other members.');
  END IF;

  DELETE FROM public.group_members
  WHERE group_id = p_group_id
    AND user_id = p_target_user_id;

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
  VALUES (
    p_group_id,
    'settlement',
    'Member Removed',
    v_target.display_name || ' was removed by ' || v_actor.display_name,
    0,
    v_actor.display_name,
    v_target.display_name,
    CURRENT_DATE::TEXT
  );

  RETURN jsonb_build_object(
    'success', TRUE,
    'message', v_target.display_name || ' was removed from ' || v_group.name || '.'
  );
END;
$$;

-- 4. Main Admin: Transfer Main Ownership to Another Group Member
-- Previous owner becomes an ordinary Member; new owner becomes Main Admin.
CREATE OR REPLACE FUNCTION public.transfer_roomsplit_ownership(
  p_group_id UUID,
  p_new_owner_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_group public.groups%ROWTYPE;
  v_actor public.group_members%ROWTYPE;
  v_target public.group_members%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please log in first.');
  END IF;

  SELECT * INTO v_group
  FROM public.groups
  WHERE id = p_group_id
  FOR UPDATE;

  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Group not found.');
  END IF;

  SELECT * INTO v_actor
  FROM public.group_members
  WHERE group_id = p_group_id AND user_id = v_uid;

  IF v_group.main_admin_id <> v_uid OR v_actor.id IS NULL OR v_actor.role <> 'main_admin' THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Only the Main Admin can transfer main ownership.');
  END IF;

  IF p_new_owner_id = v_uid THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'You are already the Main Admin of this group.');
  END IF;

  SELECT * INTO v_target
  FROM public.group_members
  WHERE group_id = p_group_id AND user_id = p_new_owner_id;

  IF v_target.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Selected member does not belong to this group.');
  END IF;

  -- Demote current Main Admin first to keep single main_admin index valid
  UPDATE public.group_members
  SET role = 'member'
  WHERE group_id = p_group_id
    AND user_id = v_uid;

  UPDATE public.group_members
  SET role = 'main_admin'
  WHERE group_id = p_group_id
    AND user_id = p_new_owner_id;

  UPDATE public.groups
  SET main_admin_id = p_new_owner_id
  WHERE id = p_group_id;

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
  VALUES (
    p_group_id,
    'settlement',
    'Ownership Transferred',
    v_actor.display_name || ' transferred Main Admin ownership to ' || v_target.display_name,
    0,
    v_actor.display_name,
    v_target.display_name,
    CURRENT_DATE::TEXT
  );

  RETURN jsonb_build_object(
    'success', TRUE,
    'message', v_target.display_name || ' is now the Main Admin of ' || v_group.name || '.'
  );
END;
$$;

GRANT EXECUTE ON FUNCTION
  public.set_roomsplit_member_role(UUID, UUID, TEXT),
  public.remove_roomsplit_member(UUID, UUID),
  public.transfer_roomsplit_ownership(UUID, UUID)
TO authenticated;
