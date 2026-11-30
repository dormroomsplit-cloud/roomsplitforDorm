-- ============================================================================
-- Migration 033: Join Group Lock-Hierarchy Alignment (Step 1 cont.)
-- Forward migration on top of Migrations 001-032.
-- Does NOT modify existing migration files 001-032.
--
-- Scope ONLY:
--   1. public.join_roomsplit_group(TEXT, TEXT)
--
-- Lock Hierarchy & Stint Isolation Fixes:
--   Previously, join_roomsplit_group read public.groups without FOR UPDATE and
--   used ON CONFLICT (group_id, member_id) DO NOTHING on public.contributions,
--   allowing races with member departure, group lifecycle deletion, password
--   updates, and reconnection to an unrotated previous member stint's history.
--
--   Now:
--     1) Performs fast-fail authentication and account validation, then an
--        unlocked peek by group code (no FOR UPDATE) to obtain v_group_id.
--     2) Acquires public.groups FOR UPDATE BEFORE reading or inserting
--        public.group_members and public.contributions.
--     3) Repeats group status (existence, code match, not archived), password
--        verification (public.group_secrets), membership check, and account
--        expiry/profile validation AFTER acquiring the group lock.
--     4) Ensures joining creates a fresh membership and never reconnects a
--        previous member stint's financial history (rejects unrotated prior-stint
--        history and resets any zero-activity contribution row instead of DO NOTHING).
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.join_roomsplit_group(
  p_code TEXT,
  p_password TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_profile public.profiles%ROWTYPE;
  v_clean_code TEXT := upper(trim(coalesce(p_code, '')));
  v_formatted_code TEXT;
  v_pass TEXT := trim(coalesce(p_password, ''));
  v_group_id UUID;
  v_group public.groups%ROWTYPE;
  v_secret public.group_secrets%ROWTYPE;
  v_primary_fund public.group_funds%ROWTYPE;
  v_expected_amount NUMERIC(14,2);
  v_has_prior_stint BOOLEAN := FALSE;
  v_detail TEXT;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  -- Fast-fail pre-lock account check (repeated under group lock below)
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_uid;
  IF v_profile.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please create an account first to join the room.');
  END IF;
  IF v_profile.account_expires_at IS NOT NULL AND CURRENT_DATE >= v_profile.account_expires_at THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This university account has expired and can no longer join groups.');
  END IF;

  v_formatted_code := CASE WHEN v_clean_code LIKE 'RS-%' THEN v_clean_code ELSE 'RS-' || v_clean_code END;

  -- Unlocked peek by group code to obtain group ID (no FOR UPDATE)
  SELECT g.id
  INTO v_group_id
  FROM public.groups g
  WHERE upper(g.code) IN (v_formatted_code, v_clean_code)
  LIMIT 1;

  IF v_group_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid room code or password.');
  END IF;

  -- Canonical lock order: lock public.groups FOR UPDATE BEFORE reading or
  -- inserting public.group_members and public.contributions
  SELECT *
  INTO v_group
  FROM public.groups
  WHERE id = v_group_id
  FOR UPDATE;

  -- Repeat group status validation under lock
  IF v_group.id IS NULL OR upper(v_group.code) NOT IN (v_formatted_code, v_clean_code) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid room code or password.');
  END IF;

  IF coalesce(v_group.is_archived, FALSE) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This room is archived and no longer accepts new members.');
  END IF;

  -- Repeat account validation under lock
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_uid;
  IF v_profile.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please create an account first to join the room.');
  END IF;
  IF v_profile.account_expires_at IS NOT NULL AND CURRENT_DATE >= v_profile.account_expires_at THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This university account has expired and can no longer join groups.');
  END IF;

  -- Repeat password verification under lock
  SELECT * INTO v_secret FROM public.group_secrets WHERE group_id = v_group.id;
  IF v_secret.password_hash IS NULL OR v_secret.password_hash <> crypt(v_pass, v_secret.password_hash) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid room code or password.');
  END IF;

  -- Repeat membership check under lock
  IF NOT EXISTS (SELECT 1 FROM public.group_members WHERE group_id = v_group.id AND user_id = v_uid) THEN
    -- Ensure joining creates a fresh membership and never reconnects an unrotated
    -- previous member stint's financial history in this group
    v_has_prior_stint := (
      EXISTS (
        SELECT 1
        FROM public.contributions c
        WHERE c.group_id = v_group.id
          AND c.member_id = v_uid
          AND (
            c.confirmed_amount > 0
            OR c.confirmed_by_admin_id IS NOT NULL
            OR c.confirmed_at IS NOT NULL
            OR c.status <> 'pending'
            OR nullif(trim(coalesce(c.notes, '')), '') IS NOT NULL
          )
      )
      OR EXISTS (
        SELECT 1
        FROM public.expenses e
        WHERE e.group_id = v_group.id
          AND (
            v_uid = ANY(coalesce(e.shared_member_ids, ARRAY[]::UUID[]))
            OR e.personal_payer_id = v_uid
            OR e.purchaser_id = v_uid
            OR e.created_by_member_id = v_uid
            OR EXISTS (
              SELECT 1
              FROM jsonb_array_elements(
                CASE
                  WHEN jsonb_typeof(e.personal_allocations) = 'array' THEN e.personal_allocations
                  ELSE '[]'::jsonb
                END
              ) elem
              WHERE jsonb_typeof(elem) = 'object'
                AND lower(coalesce(elem->>'memberId', '')) = lower(v_uid::TEXT)
            )
          )
      )
      OR EXISTS (
        SELECT 1
        FROM public.fund_adjustments fa
        WHERE fa.group_id = v_group.id
          AND (fa.recipient_id = v_uid OR fa.target_member_id = v_uid OR fa.created_by_id = v_uid)
      )
      OR EXISTS (
        SELECT 1
        FROM public.settlement_transfers st
        WHERE st.group_id = v_group.id
          AND (st.from_member_id = v_uid OR st.to_member_id = v_uid)
      )
      OR EXISTS (
        SELECT 1
        FROM public.personal_loans pl
        WHERE pl.group_id = v_group.id
          AND (pl.borrower_id = v_uid OR pl.lender_id = v_uid)
      )
      OR EXISTS (
        SELECT 1
        FROM public.fund_requests fr
        WHERE fr.group_id = v_group.id
          AND fr.member_id = v_uid
      )
      OR EXISTS (
        SELECT 1
        FROM public.departed_member_write_offs d
        WHERE d.group_id = v_group.id
          AND (d.former_member_id = v_uid OR d.affected_member_id = v_uid)
      )
      OR EXISTS (
        SELECT 1
        FROM public.member_ledger_opening_snapshots mlos
        WHERE mlos.group_id = v_group.id
          AND mlos.member_id = v_uid
      )
      OR EXISTS (
        SELECT 1
        FROM public.member_fund_opening_snapshots mfos
        WHERE mfos.group_id = v_group.id
          AND mfos.member_id = v_uid
      )
      OR EXISTS (
        SELECT 1
        FROM public.member_settlement_pair_opening_snapshots mspos
        WHERE mspos.group_id = v_group.id
          AND (mspos.from_member_id = v_uid OR mspos.to_member_id = v_uid)
      )
      OR EXISTS (
        SELECT 1
        FROM public.group_funds gf
        WHERE gf.group_id = v_group.id
          AND (gf.member_targets ? v_uid::TEXT)
      )
    );

    IF v_has_prior_stint THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'message', 'Cannot rejoin this group while unrotated financial history from your previous membership remains.'
      );
    END IF;

    INSERT INTO public.group_members (
      group_id, user_id, display_name, username, university_stage, phone, room_number, role
    )
    VALUES (
      v_group.id, v_uid, v_profile.name, v_profile.username, v_profile.university_stage,
      coalesce(v_profile.phone, ''), coalesce(v_profile.room_number, ''), 'member'
    );

    SELECT *
    INTO v_primary_fund
    FROM public.group_funds
    WHERE group_id = v_group.id AND is_primary = TRUE
    LIMIT 1;

    v_expected_amount := CASE
      WHEN v_primary_fund.id IS NOT NULL AND v_primary_fund.contribution_mode = 'flexible' THEN 0
      WHEN v_primary_fund.id IS NOT NULL
        THEN coalesce(v_primary_fund.expected_contribution_per_member, coalesce(v_group.expected_contribution_per_member, 10000))
      ELSE coalesce(v_group.expected_contribution_per_member, 10000)
    END;

    -- Create fresh contribution baseline; reset any zero-activity leftover row rather than DO NOTHING
    INSERT INTO public.contributions (group_id, member_id, member_name, expected_amount, confirmed_amount, status)
    VALUES (v_group.id, v_uid, v_profile.name, v_expected_amount, 0, 'pending')
    ON CONFLICT (group_id, member_id) DO UPDATE SET
      member_name = EXCLUDED.member_name,
      expected_amount = EXCLUDED.expected_amount,
      confirmed_amount = 0,
      status = 'pending',
      confirmed_by_admin_id = NULL,
      confirmed_by_admin_name = NULL,
      confirmed_at = NULL,
      notes = NULL;

    v_detail := coalesce(
      nullif(v_profile.university_stage, ''),
      nullif(v_profile.room_number, ''),
      nullif('@' || v_profile.username, '@')
    );

    INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, activity_date)
    VALUES (
      v_group.id,
      'settlement',
      'New Member Joined',
      v_profile.name || coalesce(' (' || v_detail || ')', '') || ' joined the room',
      0,
      v_profile.name,
      CURRENT_DATE::TEXT
    );
  END IF;

  RETURN jsonb_build_object('success', TRUE, 'group_id', v_group.id, 'name', v_group.name, 'code', v_group.code);
END;
$$;

-- Preserve strict least-privilege permissions
REVOKE ALL ON FUNCTION public.join_roomsplit_group(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.join_roomsplit_group(TEXT, TEXT) TO authenticated;

COMMIT;
