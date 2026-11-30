-- Migration 010: Task 10 Bug Fixes & Target Resolution Consistency
-- Non-destructive, idempotent CREATE OR REPLACE FUNCTION updates only.
-- Preserves all tables, rows, contributions, fund customizations, and history.

CREATE OR REPLACE FUNCTION public.update_roomsplit_group_settings(
  p_group_id UUID,
  p_name TEXT DEFAULT NULL,
  p_description TEXT DEFAULT NULL,
  p_new_password TEXT DEFAULT NULL,
  p_expected_contribution NUMERIC DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_actor public.group_members%ROWTYPE;
  v_name TEXT;
  v_desc TEXT;
  v_pass TEXT;
  v_target NUMERIC(14,2);
  v_primary_fund public.group_funds%ROWTYPE;
BEGIN
  IF NOT public.is_group_main_admin(p_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Only the Main Admin can update group settings.');
  END IF;

  SELECT * INTO v_actor FROM public.group_members WHERE group_id = p_group_id AND user_id = v_uid;

  IF p_name IS NOT NULL THEN
    v_name := left(regexp_replace(trim(p_name), '[<>]', '', 'g'), 80);
    IF char_length(v_name) < 1 THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Group name cannot be empty.');
    END IF;
    UPDATE public.groups SET name = v_name WHERE id = p_group_id;
  END IF;

  IF p_description IS NOT NULL THEN
    v_desc := left(regexp_replace(trim(p_description), '[<>]', '', 'g'), 200);
    UPDATE public.groups SET description = v_desc WHERE id = p_group_id;
  END IF;

  IF p_expected_contribution IS NOT NULL THEN
    IF p_expected_contribution < 0 OR p_expected_contribution > 1000000000 THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid contribution target.');
    END IF;
    v_target := round(p_expected_contribution, 2);
    UPDATE public.groups SET expected_contribution_per_member = v_target WHERE id = p_group_id;
    UPDATE public.group_funds
    SET expected_contribution_per_member = v_target,
        updated_by_id = v_uid,
        updated_by_name = v_actor.display_name,
        updated_at = NOW()
    WHERE group_id = p_group_id AND is_primary = TRUE;
    SELECT * INTO v_primary_fund
    FROM public.group_funds
    WHERE group_id = p_group_id AND is_primary = TRUE
    LIMIT 1;
    UPDATE public.contributions
    SET expected_amount = CASE
      WHEN v_primary_fund.id IS NOT NULL
        AND v_primary_fund.contribution_mode = 'custom'
        AND (v_primary_fund.member_targets ? member_id::TEXT)
        THEN (v_primary_fund.member_targets->>member_id::TEXT)::NUMERIC(14,2)
      ELSE v_target
    END
    WHERE group_id = p_group_id;
    UPDATE public.contributions
    SET status = CASE
      WHEN expected_amount = 0 AND confirmed_amount > 0 THEN 'fully_paid'
      WHEN confirmed_amount >= expected_amount AND expected_amount > 0 THEN 'fully_paid'
      WHEN confirmed_amount > 0 THEN 'partially_paid'
      ELSE 'pending'
    END
    WHERE group_id = p_group_id;
  END IF;

  IF p_new_password IS NOT NULL AND char_length(trim(p_new_password)) > 0 THEN
    v_pass := trim(p_new_password);
    IF char_length(v_pass) < 4 OR char_length(v_pass) > 128 THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Password must be at least 4 characters long.');
    END IF;
    UPDATE public.group_secrets
    SET password_hash = crypt(v_pass, gen_salt('bf', 8)),
        updated_at = NOW()
    WHERE group_id = p_group_id;
  END IF;

  RETURN jsonb_build_object('success', TRUE);
END;
$$;

CREATE OR REPLACE FUNCTION public.manage_roomsplit_member_fund(
  p_group_id UUID,
  p_fund_id UUID,
  p_target_member_id UUID,
  p_action TEXT,
  p_amount NUMERIC,
  p_reason TEXT DEFAULT '',
  p_action_date DATE DEFAULT CURRENT_DATE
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
  v_fund public.group_funds%ROWTYPE;
  v_primary_fund public.group_funds%ROWTYPE;
  v_contrib public.contributions%ROWTYPE;
  v_amount NUMERIC(14,2) := round(coalesce(p_amount, 0), 2);
  v_reason TEXT := left(regexp_replace(trim(coalesce(p_reason, '')), '[<>]', '', 'g'), 200);
  v_tx_date DATE := coalesce(p_action_date, CURRENT_DATE);
  v_fund_balance NUMERIC(14,2);
  v_member_in_fund NUMERIC(14,2);
  v_other_funds_net NUMERIC(14,2);
  v_member_target NUMERIC(14,2);
  v_new_confirmed NUMERIC(14,2);
  v_updated_targets JSONB;
  v_m RECORD;
  v_adj_id UUID;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = p_group_id FOR UPDATE;
  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Group not found.');
  END IF;

  SELECT * INTO v_actor FROM public.group_members WHERE group_id = p_group_id AND user_id = v_uid;
  IF v_actor.id IS NULL OR v_actor.role <> 'main_admin' OR v_group.main_admin_id <> v_uid THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only the Main Admin can manage member funds.');
  END IF;

  SELECT * INTO v_fund FROM public.group_funds WHERE id = p_fund_id AND group_id = p_group_id FOR UPDATE;
  IF v_fund.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Selected fund was not found in this group.');
  END IF;

  SELECT * INTO v_target FROM public.group_members WHERE group_id = p_group_id AND user_id = p_target_member_id;
  IF v_target.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Selected member does not belong to this group.');
  END IF;

  IF p_action NOT IN ('add', 'deduct', 'set_target') THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid member fund action.');
  END IF;

  IF v_tx_date > CURRENT_DATE THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Future dates are not allowed. Please select today or a past date.');
  END IF;

  IF p_action IN ('add', 'deduct') THEN
    IF v_amount <= 0 OR v_amount > 1000000000 THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Amount must be greater than zero.');
    END IF;
    IF char_length(v_reason) < 1 THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Please provide a reason for this member fund adjustment.');
    END IF;
  ELSE
    IF v_amount < 0 OR v_amount > 1000000000 THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Member target amount must be a valid non-negative number.');
    END IF;
    IF char_length(v_reason) < 1 THEN
      v_reason := 'Updated expected target for ' || v_target.display_name || ' to ' || v_amount::TEXT || ' ' || v_group.currency;
    END IF;
  END IF;

  IF p_action = 'add' THEN
    SELECT * INTO v_primary_fund
    FROM public.group_funds
    WHERE group_id = p_group_id AND is_primary = TRUE
    LIMIT 1;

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
      p_group_id, v_target.user_id, v_target.display_name, v_member_target,
      v_amount,
      CASE
        WHEN v_member_target = 0 OR v_amount >= v_member_target THEN 'fully_paid'
        ELSE 'partially_paid'
      END,
      v_actor.user_id, v_actor.display_name, NOW(), v_reason
    )
    ON CONFLICT (group_id, member_id) DO UPDATE SET
      member_name = EXCLUDED.member_name,
      confirmed_amount = public.contributions.confirmed_amount + EXCLUDED.confirmed_amount,
      status = CASE
        WHEN public.contributions.expected_amount = 0 AND public.contributions.confirmed_amount + EXCLUDED.confirmed_amount > 0 THEN 'fully_paid'
        WHEN public.contributions.confirmed_amount + EXCLUDED.confirmed_amount >= public.contributions.expected_amount AND public.contributions.expected_amount > 0 THEN 'fully_paid'
        ELSE 'partially_paid'
      END,
      confirmed_by_admin_id = v_actor.user_id,
      confirmed_by_admin_name = v_actor.display_name,
      confirmed_at = NOW(),
      notes = EXCLUDED.notes;

    INSERT INTO public.fund_adjustments (
      group_id, fund_id, fund_name, adjustment_type, amount, reason, adjustment_date,
      created_by_id, created_by_name, target_member_id, target_member_name,
      metadata
    )
    VALUES (
      p_group_id, v_fund.id, v_fund.name, 'member_add', v_amount, v_reason, v_tx_date,
      v_actor.user_id, v_actor.display_name, v_target.user_id, v_target.display_name,
      jsonb_build_object('action', 'member_add', 'fundName', v_fund.name)
    )
    RETURNING id INTO v_adj_id;

    INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
    VALUES (
      p_group_id,
      'contribution',
      'Member Fund Added (' || v_fund.name || ')',
      v_target.display_name || ' +' || v_amount::TEXT || ' ' || v_group.currency || ' by ' || v_actor.display_name || ' · ' || v_reason,
      v_amount,
      v_actor.display_name,
      v_target.display_name,
      v_tx_date::TEXT
    );

    RETURN jsonb_build_object(
      'success', TRUE,
      'adjustment_id', v_adj_id,
      'message', 'Added ' || v_amount::TEXT || ' ' || v_group.currency || ' for ' || v_target.display_name || ' in ' || v_fund.name || '.'
    );

  ELSIF p_action = 'deduct' THEN
    v_fund_balance := public.get_roomsplit_single_fund_balance(p_group_id, v_fund.id);
    IF v_amount > v_fund_balance + 0.01 THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'message', 'Insufficient fund balance in ' || v_fund.name || ': Available balance is only ' || greatest(0, v_fund_balance)::TEXT || ' ' || v_group.currency || '.'
      );
    END IF;

    SELECT * INTO v_contrib
    FROM public.contributions
    WHERE group_id = p_group_id AND member_id = v_target.user_id;

    IF v_fund.is_primary THEN
      SELECT coalesce(sum(
        CASE
          WHEN fa.adjustment_type = 'member_add' THEN fa.amount
          WHEN fa.adjustment_type = 'member_deduct' THEN -fa.amount
          ELSE 0
        END
      ), 0)
      INTO v_other_funds_net
      FROM public.fund_adjustments fa
      JOIN public.group_funds gf ON gf.id = fa.fund_id
      WHERE fa.group_id = p_group_id
        AND gf.is_primary = FALSE
        AND fa.target_member_id = v_target.user_id;

      v_member_in_fund := greatest(0, coalesce(v_contrib.confirmed_amount, 0) - greatest(0, v_other_funds_net));
    ELSE
      SELECT coalesce(sum(
        CASE
          WHEN adjustment_type = 'member_add' THEN amount
          WHEN adjustment_type = 'member_deduct' THEN -amount
          ELSE 0
        END
      ), 0)
      INTO v_member_in_fund
      FROM public.fund_adjustments
      WHERE group_id = p_group_id
        AND fund_id = v_fund.id
        AND target_member_id = v_target.user_id;
    END IF;

    IF v_amount > v_member_in_fund + 0.01 OR v_amount > coalesce(v_contrib.confirmed_amount, 0) + 0.01 THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'message', 'Cannot deduct more than ' || v_target.display_name || '''s contributed balance (' || greatest(0, v_member_in_fund)::TEXT || ' ' || v_group.currency || ') in ' || v_fund.name || '.'
      );
    END IF;

    v_new_confirmed := greatest(0, round(coalesce(v_contrib.confirmed_amount, 0) - v_amount, 2));
    UPDATE public.contributions
    SET confirmed_amount = v_new_confirmed,
        status = CASE
          WHEN expected_amount = 0 AND v_new_confirmed > 0 THEN 'fully_paid'
          WHEN v_new_confirmed >= expected_amount AND expected_amount > 0 THEN 'fully_paid'
          WHEN v_new_confirmed > 0 THEN 'partially_paid'
          ELSE 'pending'
        END,
        confirmed_by_admin_id = v_actor.user_id,
        confirmed_by_admin_name = v_actor.display_name,
        confirmed_at = NOW(),
        notes = v_reason
    WHERE group_id = p_group_id AND member_id = v_target.user_id;

    INSERT INTO public.fund_adjustments (
      group_id, fund_id, fund_name, adjustment_type, amount, reason, adjustment_date,
      created_by_id, created_by_name, target_member_id, target_member_name,
      metadata
    )
    VALUES (
      p_group_id, v_fund.id, v_fund.name, 'member_deduct', v_amount, v_reason, v_tx_date,
      v_actor.user_id, v_actor.display_name, v_target.user_id, v_target.display_name,
      jsonb_build_object('action', 'member_deduct', 'fundName', v_fund.name)
    )
    RETURNING id INTO v_adj_id;

    INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
    VALUES (
      p_group_id,
      'fund_adjustment',
      'Member Fund Adjusted (' || v_fund.name || ')',
      'Deducted -' || v_amount::TEXT || ' ' || v_group.currency || ' from ' || v_target.display_name || ' · Reason: ' || v_reason,
      v_amount,
      v_actor.display_name,
      v_target.display_name,
      v_tx_date::TEXT
    );

    RETURN jsonb_build_object(
      'success', TRUE,
      'adjustment_id', v_adj_id,
      'message', 'Deducted ' || v_amount::TEXT || ' ' || v_group.currency || ' from ' || v_target.display_name || '''s contribution in ' || v_fund.name || '.'
    );

  ELSE
    v_updated_targets := coalesce(v_fund.member_targets, '{}'::jsonb);
    IF v_fund.contribution_mode <> 'custom' THEN
      FOR v_m IN SELECT user_id FROM public.group_members WHERE group_id = p_group_id
      LOOP
        IF NOT (v_updated_targets ? v_m.user_id::TEXT) THEN
          v_updated_targets := v_updated_targets || jsonb_build_object(
            v_m.user_id::TEXT,
            CASE WHEN v_fund.contribution_mode = 'flexible' THEN 0 ELSE v_fund.expected_contribution_per_member END
          );
        END IF;
      END LOOP;
    END IF;
    v_updated_targets := v_updated_targets || jsonb_build_object(v_target.user_id::TEXT, v_amount);

    UPDATE public.group_funds
    SET contribution_mode = 'custom',
        member_targets = v_updated_targets,
        updated_by_id = v_actor.user_id,
        updated_by_name = v_actor.display_name,
        updated_at = NOW()
    WHERE id = v_fund.id;

    IF v_fund.is_primary THEN
      INSERT INTO public.contributions (
        group_id, member_id, member_name, expected_amount, confirmed_amount, status,
        confirmed_by_admin_id, confirmed_by_admin_name, confirmed_at
      )
      VALUES (
        p_group_id, v_target.user_id, v_target.display_name, v_amount, 0, 'pending',
        v_actor.user_id, v_actor.display_name, NOW()
      )
      ON CONFLICT (group_id, member_id) DO UPDATE SET
        expected_amount = EXCLUDED.expected_amount,
        status = CASE
          WHEN EXCLUDED.expected_amount = 0 AND public.contributions.confirmed_amount > 0 THEN 'fully_paid'
          WHEN public.contributions.confirmed_amount >= EXCLUDED.expected_amount AND EXCLUDED.expected_amount > 0 THEN 'fully_paid'
          WHEN public.contributions.confirmed_amount > 0 THEN 'partially_paid'
          ELSE 'pending'
        END;
    END IF;

    INSERT INTO public.fund_adjustments (
      group_id, fund_id, fund_name, adjustment_type, amount, reason, adjustment_date,
      created_by_id, created_by_name, target_member_id, target_member_name,
      metadata
    )
    VALUES (
      p_group_id, v_fund.id, v_fund.name, 'customize', 0, v_reason, v_tx_date,
      v_actor.user_id, v_actor.display_name, v_target.user_id, v_target.display_name,
      jsonb_build_object('action', 'set_member_target', 'targetAmount', v_amount, 'fundName', v_fund.name)
    )
    RETURNING id INTO v_adj_id;

    INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
    VALUES (
      p_group_id,
      'fund_adjustment',
      'Member Target Updated (' || v_fund.name || ')',
      v_reason,
      0,
      v_actor.display_name,
      v_target.display_name,
      v_tx_date::TEXT
    );

    RETURN jsonb_build_object(
      'success', TRUE,
      'adjustment_id', v_adj_id,
      'message', 'Updated contribution target for ' || v_target.display_name || ' in ' || v_fund.name || '.'
    );
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_roomsplit_contribution(
  p_group_id UUID,
  p_member_id UUID,
  p_amount NUMERIC,
  p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_reviewer public.group_members%ROWTYPE;
  v_target public.group_members%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_primary_fund public.group_funds%ROWTYPE;
  v_member_target NUMERIC(14,2);
  v_amount NUMERIC(14,2) := round(coalesce(p_amount, 0), 2);
  v_notes TEXT := nullif(left(regexp_replace(trim(coalesce(p_notes, '')), '[<>]', '', 'g'), 200), '');
  v_role_tag TEXT;
BEGIN
  IF NOT public.is_group_admin_or_co_admin(p_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Members cannot directly add funds. Please submit a fund request for Admin approval.');
  END IF;
  IF v_amount <= 0 OR v_amount > 1000000000 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please enter a valid contribution amount.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = p_group_id FOR UPDATE;
  SELECT * INTO v_reviewer FROM public.group_members WHERE group_id = p_group_id AND user_id = v_uid;
  SELECT * INTO v_target FROM public.group_members WHERE group_id = p_group_id AND user_id = p_member_id;
  IF v_target.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Member not found in this group.');
  END IF;

  SELECT * INTO v_primary_fund
  FROM public.group_funds
  WHERE group_id = p_group_id AND is_primary = TRUE
  LIMIT 1;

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
    p_group_id, v_target.user_id, v_target.display_name, v_member_target,
    v_amount,
    CASE
      WHEN v_member_target = 0 AND v_amount > 0 THEN 'fully_paid'
      WHEN v_amount >= v_member_target AND v_member_target > 0 THEN 'fully_paid'
      ELSE 'partially_paid'
    END,
    v_reviewer.user_id, v_reviewer.display_name, NOW(), v_notes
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
    p_group_id,
    'contribution',
    'Fund Added',
    v_target.display_name || ' gave ' || v_amount::TEXT || ' ' || v_group.currency || coalesce(' (' || v_notes || ')', ''),
    v_amount,
    v_target.display_name,
    v_reviewer.display_name || ' (' || v_role_tag || ')',
    CURRENT_DATE::TEXT
  );

  RETURN jsonb_build_object('success', TRUE, 'message', 'Added ' || v_amount::TEXT || ' ' || v_group.currency || ' from ' || v_target.display_name || '!');
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_fund_request_atomic(
  p_request_id UUID,
  p_decision TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_req public.fund_requests%ROWTYPE;
  v_reviewer public.group_members%ROWTYPE;
  v_target public.group_members%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_primary_fund public.group_funds%ROWTYPE;
  v_member_target NUMERIC(14,2);
  v_role_tag TEXT;
BEGIN
  IF p_decision NOT IN ('approved', 'rejected') THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid decision.');
  END IF;

  SELECT * INTO v_req FROM public.fund_requests WHERE id = p_request_id FOR UPDATE;
  IF v_req.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Fund request not found.');
  END IF;

  IF NOT public.is_group_admin_or_co_admin(v_req.group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only Main Admin or Co-Admin can approve fund requests.');
  END IF;

  IF v_req.status <> 'pending' THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This request has already been reviewed.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = v_req.group_id FOR UPDATE;
  SELECT * INTO v_reviewer FROM public.group_members WHERE group_id = v_req.group_id AND user_id = v_uid;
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
    SELECT * INTO v_primary_fund
    FROM public.group_funds
    WHERE group_id = v_req.group_id AND is_primary = TRUE
    LIMIT 1;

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
