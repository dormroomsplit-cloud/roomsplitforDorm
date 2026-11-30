-- ============================================================================
-- Migration 022: Financial Archiving Calculation Integration (Stage 2 Only)
-- Forward migration on top of Migrations 001-021.
--
-- Scope & Safety Guarantees:
--   - Integrates opening-balance snapshot tables from Migration 021 into the
--     database balance calculation RPCs:
--       1. public.get_roomsplit_available_fund(UUID)
--          (includes public.group_ledger_opening_snapshots)
--       2. public.get_roomsplit_single_fund_balance(UUID, UUID)
--          (includes public.group_fund_opening_snapshots and updated available fund)
--       3. public.manage_roomsplit_member_fund(UUID, UUID, UUID, TEXT, NUMERIC, TEXT, DATE)
--          (includes public.member_fund_opening_snapshots in per-member deduction caps)
--   - Downstream RPCs (create_roomsplit_fund_adjustment, create_roomsplit_expense,
--     update_roomsplit_expense) delegate directly to get_roomsplit_available_fund()
--     and get_roomsplit_single_fund_balance(), so they inherit snapshot-aware
--     balances automatically.
--   - Preserves 100% identical behavior when snapshot tables are empty.
--   - Preserves existing SECURITY DEFINER authorization guards, search_path, and
--     least-privilege REVOKE/GRANT permissions.
--   - Does NOT create archive execution jobs, delete financial records, or modify
--     process_roomsplit_account_lifecycle() behavior.
-- ============================================================================

BEGIN;

-- 1. Total Remaining Group Fund (Live Ledger + Group Ledger Opening Snapshot)
CREATE OR REPLACE FUNCTION public.get_roomsplit_available_fund(p_group_id UUID)
RETURNS NUMERIC(14,2)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_initial NUMERIC(14,2) := 0;
  v_collected NUMERIC(14,2) := 0;
  v_added NUMERIC(14,2) := 0;
  v_spent NUMERIC(14,2) := 0;
  v_deducted NUMERIC(14,2) := 0;
  v_returned NUMERIC(14,2) := 0;
  v_open_collected NUMERIC(14,2) := 0;
  v_open_added NUMERIC(14,2) := 0;
  v_open_spent NUMERIC(14,2) := 0;
  v_open_deducted NUMERIC(14,2) := 0;
  v_open_returned NUMERIC(14,2) := 0;
BEGIN
  IF NOT (
    coalesce(
      nullif(current_setting('request.jwt.claim.role', true), ''),
      nullif(auth.role(), ''),
      ''
    ) = 'service_role'
    OR public.is_group_member(p_group_id)
  ) THEN
    RAISE EXCEPTION 'Permission denied: group membership required.';
  END IF;

  SELECT coalesce(initial_fund, 0) INTO v_initial FROM public.groups WHERE id = p_group_id;
  SELECT coalesce(sum(confirmed_amount), 0) INTO v_collected FROM public.contributions WHERE group_id = p_group_id;
  SELECT coalesce(sum(paid_from_group_fund), 0) INTO v_spent FROM public.expenses WHERE group_id = p_group_id;
  SELECT
    coalesce(sum(CASE WHEN adjustment_type = 'add' THEN amount ELSE 0 END), 0),
    coalesce(sum(CASE WHEN adjustment_type = 'deduct' THEN amount ELSE 0 END), 0),
    coalesce(sum(CASE WHEN adjustment_type = 'return' THEN amount ELSE 0 END), 0)
  INTO v_added, v_deducted, v_returned
  FROM public.fund_adjustments
  WHERE group_id = p_group_id;

  SELECT
    opening_former_member_contributions,
    opening_fund_added,
    opening_paid_from_fund,
    opening_fund_deducted,
    opening_fund_returned
  INTO
    v_open_collected,
    v_open_added,
    v_open_spent,
    v_open_deducted,
    v_open_returned
  FROM public.group_ledger_opening_snapshots
  WHERE group_id = p_group_id;

  RETURN round(
    coalesce(v_initial, 0) +
    v_collected + coalesce(v_open_collected, 0) +
    v_added + coalesce(v_open_added, 0) -
    (v_spent + coalesce(v_open_spent, 0)) -
    (v_deducted + coalesce(v_open_deducted, 0)) -
    (v_returned + coalesce(v_open_returned, 0)),
    2
  );
END;
$$;

-- 2. Single Fund Balance (Live Fund Ledger + Group Fund Opening Snapshots)
CREATE OR REPLACE FUNCTION public.get_roomsplit_single_fund_balance(
  p_group_id UUID,
  p_fund_id UUID DEFAULT NULL
)
RETURNS NUMERIC(14,2)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_primary_id UUID;
  v_target_fund public.group_funds%ROWTYPE;
  v_total_remaining NUMERIC(14,2) := 0;
  v_additional_sum NUMERIC(14,2) := 0;
  v_add_in NUMERIC(14,2) := 0;
  v_add_out NUMERIC(14,2) := 0;
  v_add_spent NUMERIC(14,2) := 0;
  v_open_add_in NUMERIC(14,2) := 0;
  v_open_add_out NUMERIC(14,2) := 0;
  v_open_add_spent NUMERIC(14,2) := 0;
BEGIN
  IF NOT (
    coalesce(
      nullif(current_setting('request.jwt.claim.role', true), ''),
      nullif(auth.role(), ''),
      ''
    ) = 'service_role'
    OR public.is_group_member(p_group_id)
  ) THEN
    RAISE EXCEPTION 'Permission denied: group membership required.';
  END IF;

  SELECT id INTO v_primary_id
  FROM public.group_funds
  WHERE group_id = p_group_id AND is_primary = TRUE
  LIMIT 1;

  IF p_fund_id IS NOT NULL THEN
    SELECT * INTO v_target_fund
    FROM public.group_funds
    WHERE id = p_fund_id AND group_id = p_group_id;

    IF v_target_fund.id IS NULL THEN
      RETURN 0;
    END IF;

    IF NOT v_target_fund.is_primary THEN
      SELECT
        coalesce(sum(CASE WHEN adjustment_type IN ('add', 'member_add') THEN amount ELSE 0 END), 0),
        coalesce(sum(CASE WHEN adjustment_type IN ('deduct', 'return', 'member_deduct') THEN amount ELSE 0 END), 0)
      INTO v_add_in, v_add_out
      FROM public.fund_adjustments
      WHERE group_id = p_group_id AND fund_id = v_target_fund.id;

      SELECT coalesce(sum(paid_from_group_fund), 0)
      INTO v_add_spent
      FROM public.expenses
      WHERE group_id = p_group_id AND fund_id = v_target_fund.id;

      SELECT
        coalesce(opening_added, 0) + coalesce(opening_member_added, 0),
        coalesce(opening_member_deducted, 0) + coalesce(opening_deducted, 0) + coalesce(opening_returned, 0),
        coalesce(opening_spent, 0)
      INTO v_open_add_in, v_open_add_out, v_open_add_spent
      FROM public.group_fund_opening_snapshots
      WHERE group_id = p_group_id AND fund_id = v_target_fund.id;

      RETURN round(
        (v_add_in + coalesce(v_open_add_in, 0)) -
        (v_add_out + coalesce(v_open_add_out, 0)) -
        (v_add_spent + coalesce(v_open_add_spent, 0)),
        2
      );
    END IF;
  END IF;

  v_total_remaining := public.get_roomsplit_available_fund(p_group_id);

  SELECT coalesce(sum(
    coalesce((
      SELECT sum(CASE
        WHEN fa.adjustment_type IN ('add', 'member_add') THEN fa.amount
        WHEN fa.adjustment_type IN ('deduct', 'return', 'member_deduct') THEN -fa.amount
        ELSE 0
      END)
      FROM public.fund_adjustments fa
      WHERE fa.group_id = p_group_id AND fa.fund_id = gf.id
    ), 0) -
    coalesce((
      SELECT sum(e.paid_from_group_fund)
      FROM public.expenses e
      WHERE e.group_id = p_group_id AND e.fund_id = gf.id
    ), 0) +
    coalesce((
      SELECT gfos.opening_added + gfos.opening_member_added -
             gfos.opening_member_deducted - gfos.opening_deducted -
             gfos.opening_returned - gfos.opening_spent
      FROM public.group_fund_opening_snapshots gfos
      WHERE gfos.group_id = p_group_id AND gfos.fund_id = gf.id
    ), 0)
  ), 0)
  INTO v_additional_sum
  FROM public.group_funds gf
  WHERE gf.group_id = p_group_id AND gf.is_primary = FALSE;

  RETURN round(v_total_remaining - v_additional_sum, 2);
END;
$$;

-- 3. Member Fund Management (Live Member Adjustments + Member Fund Opening Snapshots)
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

  IF NOT public.is_group_main_admin(p_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only the Main Admin can manage member funds.');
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
    WHERE group_id = p_group_id AND member_id = v_target.user_id
    FOR UPDATE;

    IF v_fund.is_primary THEN
      SELECT coalesce(sum(greatest(0,
        coalesce((
          SELECT sum(
            CASE
              WHEN fa.adjustment_type = 'member_add' THEN fa.amount
              WHEN fa.adjustment_type = 'member_deduct' THEN -fa.amount
              ELSE 0
            END
          )
          FROM public.fund_adjustments fa
          WHERE fa.group_id = p_group_id
            AND fa.fund_id = gf.id
            AND fa.target_member_id = v_target.user_id
        ), 0)
        +
        coalesce((
          SELECT mfs.opening_member_added - mfs.opening_member_deducted
          FROM public.member_fund_opening_snapshots mfs
          WHERE mfs.group_id = p_group_id
            AND mfs.fund_id = gf.id
            AND mfs.member_id = v_target.user_id
        ), 0)
      )), 0)
      INTO v_other_funds_net
      FROM public.group_funds gf
      WHERE gf.group_id = p_group_id
        AND gf.is_primary = FALSE;

      v_member_in_fund := greatest(0, coalesce(v_contrib.confirmed_amount, 0) - v_other_funds_net);
    ELSE
      SELECT
        coalesce((
          SELECT sum(
            CASE
              WHEN adjustment_type = 'member_add' THEN amount
              WHEN adjustment_type = 'member_deduct' THEN -amount
              ELSE 0
            END
          )
          FROM public.fund_adjustments
          WHERE group_id = p_group_id
            AND fund_id = v_fund.id
            AND target_member_id = v_target.user_id
        ), 0)
        +
        coalesce((
          SELECT opening_member_added - opening_member_deducted
          FROM public.member_fund_opening_snapshots
          WHERE group_id = p_group_id
            AND fund_id = v_fund.id
            AND member_id = v_target.user_id
        ), 0)
      INTO v_member_in_fund;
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

-- Preserve strict least-privilege permissions on updated RPCs
REVOKE ALL ON FUNCTION public.get_roomsplit_available_fund(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_roomsplit_available_fund(UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.get_roomsplit_single_fund_balance(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_roomsplit_single_fund_balance(UUID, UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.manage_roomsplit_member_fund(UUID, UUID, UUID, TEXT, NUMERIC, TEXT, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.manage_roomsplit_member_fund(UUID, UUID, UUID, TEXT, NUMERIC, TEXT, DATE) TO authenticated;

COMMIT;
