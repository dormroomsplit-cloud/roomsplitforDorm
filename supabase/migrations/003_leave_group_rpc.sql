-- ============================================================================
-- RoomSplit Migration 003: Leave Single Group Membership RPC
-- Safe, non-destructive migration: preserves all existing tables and data.
-- Allows a member or co-admin to leave one group without affecting their
-- account or memberships in any other groups.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.leave_roomsplit_group(
  p_group_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_group public.groups%ROWTYPE;
  v_member public.group_members%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = p_group_id;
  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Group not found.');
  END IF;

  SELECT * INTO v_member
  FROM public.group_members
  WHERE group_id = p_group_id AND user_id = v_uid;

  IF v_member.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'You are not a member of this group.');
  END IF;

  IF v_group.main_admin_id = v_uid THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Main Admin cannot leave their own group.');
  END IF;

  DELETE FROM public.group_members
  WHERE group_id = p_group_id
    AND user_id = v_uid;

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, activity_date)
  VALUES (
    p_group_id,
    'settlement',
    'Member Left Group',
    v_member.display_name || ' left the group',
    0,
    v_member.display_name,
    CURRENT_DATE::TEXT
  );

  RETURN jsonb_build_object('success', TRUE, 'message', 'Left ' || v_group.name || '.');
END;
$$;

GRANT EXECUTE ON FUNCTION public.leave_roomsplit_group(UUID) TO authenticated;
