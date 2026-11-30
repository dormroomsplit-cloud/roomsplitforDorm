-- ============================================================================
-- Migration 028: Expense Lock-Hierarchy Alignment (Step 1)
-- Forward migration on top of Migrations 001-027.
-- Does NOT modify existing migration files 001-027.
--
-- Scope (Step 1 ONLY):
--   1. public.update_roomsplit_expense
--   2. public.delete_roomsplit_expense
--
-- Lock Hierarchy & Concurrency Fix:
--   Previously, both functions locked public.expenses FOR UPDATE before locking
--   public.groups FOR UPDATE, creating an inverted lock-acquisition order vs.
--   member departure, lifecycle, archive, and group-level RPCs (AB-BA deadlock
--   and departed-member TOCTOU race).
--
--   Now both functions follow the canonical lock hierarchy:
--     1) Unlocked peek on public.expenses to resolve v_group_id (no FOR UPDATE)
--        plus fast-fail membership check before waiting on locks.
--     2) Acquire public.groups FOR UPDATE FIRST.
--     3) Acquire public.expenses FOR UPDATE SECOND (then public.group_funds
--        FOR UPDATE THIRD inside update_roomsplit_expense when active).
--     4) Repeat ALL authorization, membership, date, departed-member, and
--        financial validations AFTER acquiring the locks.
-- ============================================================================

BEGIN;

-- 1. Update expense RPC (lock order: unlocked peek -> groups FOR UPDATE -> expenses FOR UPDATE -> group_funds FOR UPDATE)
CREATE OR REPLACE FUNCTION public.update_roomsplit_expense(
  p_expense_id UUID,
  p_amount NUMERIC,
  p_description TEXT,
  p_expense_date DATE,
  p_shared_member_ids UUID[],
  p_payment_source TEXT,
  p_paid_from_group_fund NUMERIC,
  p_personal_payer_id UUID DEFAULT NULL,
  p_paid_personally NUMERIC DEFAULT 0,
  p_purchaser_id UUID DEFAULT NULL,
  p_personal_allocations JSONB DEFAULT '[]'::jsonb,
  p_fund_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_group_id UUID;
  v_exp public.expenses%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_fund public.group_funds%ROWTYPE;
  v_actor public.group_members%ROWTYPE;
  v_purchaser public.group_members%ROWTYPE;
  v_payer public.group_members%ROWTYPE;
  v_amount NUMERIC(14,2) := round(coalesce(p_amount, 0), 2);
  v_from_fund NUMERIC(14,2) := round(coalesce(p_paid_from_group_fund, 0), 2);
  v_personal NUMERIC(14,2) := round(coalesce(p_paid_personally, 0), 2);
  v_desc_check JSONB;
  v_desc TEXT;
  v_tx_date DATE;
  v_unique_ids UUID[];
  v_normalized_allocs JSONB := '[]'::jsonb;
  v_personal_sum NUMERIC(14,2) := 0;
  v_first_payer_id UUID := NULL;
  v_payer_names TEXT := '';
  v_payers_summary TEXT := '';
  v_seen_payers UUID[] := ARRAY[]::UUID[];
  v_elem JSONB;
  v_alloc_member_text TEXT;
  v_alloc_member_id UUID;
  v_alloc_amount NUMERIC(14,2);
  v_derived_source TEXT;
  v_remaining_fund NUMERIC(14,2);
  v_same_fund_refund NUMERIC(14,2) := 0;
  v_act_desc TEXT;
  v_has_departed_ref BOOLEAN := FALSE;
  v_existing_shared_sorted UUID[];
  v_new_shared_sorted UUID[];
  v_existing_allocs_norm JSONB := '[]'::jsonb;
  v_new_allocs_norm JSONB := '[]'::jsonb;
  v_resolved_purchaser_id UUID;
  v_resolved_purchaser_name TEXT;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  -- Unlocked peek to obtain group_id before acquiring the group lock
  SELECT e.group_id
  INTO v_group_id
  FROM public.expenses e
  WHERE e.id = p_expense_id;

  IF v_group_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Expense not found.');
  END IF;

  -- Fast-fail pre-lock membership check; repeated below after locks are acquired
  IF NOT public.is_group_member(v_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  -- Canonical lock order: 1) groups FOR UPDATE, 2) expenses FOR UPDATE
  SELECT * INTO v_group FROM public.groups WHERE id = v_group_id FOR UPDATE;
  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Expense not found.');
  END IF;

  SELECT * INTO v_exp FROM public.expenses WHERE id = p_expense_id FOR UPDATE;
  IF v_exp.id IS NULL OR v_exp.group_id <> v_group.id THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Expense not found.');
  END IF;

  -- Repeat ALL authorization, membership, date, and financial validations under lock
  IF NOT public.is_group_member(v_exp.group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  IF NOT (
    public.is_group_admin_or_co_admin(v_exp.group_id)
    OR v_uid = v_exp.created_by_member_id
    OR v_uid = v_exp.purchaser_id
  ) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Only the expense creator, purchaser, or an Admin/Co-Admin can edit this expense.');
  END IF;

  SELECT * INTO v_actor FROM public.group_members WHERE group_id = v_exp.group_id AND user_id = v_uid;
  IF v_actor.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  v_tx_date := coalesce(p_expense_date, v_exp.expense_date);
  IF v_tx_date > CURRENT_DATE THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Future dates are not allowed. Please select today or a past date.');
  END IF;

  IF v_amount <= 0 OR v_amount > 1000000000 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Expense amount must be greater than zero.');
  END IF;
  v_desc_check := public.validate_roomsplit_description(p_description, TRUE, 'Please enter what the expense was for.');
  IF NOT coalesce((v_desc_check->>'valid')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', v_desc_check->>'message');
  END IF;
  v_desc := coalesce(v_desc_check->>'value', '');
  IF v_from_fund < 0 OR v_from_fund > 1000000000 OR v_personal < 0 OR v_personal > 1000000000 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Payment amounts must be valid non-negative numbers.');
  END IF;
  IF p_payment_source NOT IN ('group_fund', 'personal', 'split_group_personal') THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid payment source.');
  END IF;

  SELECT array_agg(DISTINCT x) INTO v_unique_ids FROM unnest(p_shared_member_ids) AS x WHERE x IS NOT NULL;
  IF v_unique_ids IS NULL OR array_length(v_unique_ids, 1) < 1 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please select at least one roommate sharing this expense.');
  END IF;

  -- Check whether the existing expense references any departed or non-member user (evaluated under group & expense locks)
  v_has_departed_ref := (
    EXISTS (
      SELECT 1 FROM unnest(coalesce(v_exp.shared_member_ids, ARRAY[]::UUID[])) AS sid
      WHERE NOT EXISTS (
        SELECT 1 FROM public.group_members gm
        WHERE gm.group_id = v_exp.group_id AND gm.user_id = sid
      )
      OR EXISTS (
        SELECT 1 FROM public.departed_member_write_offs d
        WHERE d.group_id = v_exp.group_id AND d.former_member_id = sid
      )
    )
    OR (
      v_exp.personal_payer_id IS NOT NULL
      AND (
        NOT EXISTS (
          SELECT 1 FROM public.group_members gm
          WHERE gm.group_id = v_exp.group_id AND gm.user_id = v_exp.personal_payer_id
        )
        OR EXISTS (
          SELECT 1 FROM public.departed_member_write_offs d
          WHERE d.group_id = v_exp.group_id AND d.former_member_id = v_exp.personal_payer_id
        )
      )
    )
    OR (
      v_exp.purchaser_id IS NOT NULL
      AND (
        NOT EXISTS (
          SELECT 1 FROM public.group_members gm
          WHERE gm.group_id = v_exp.group_id AND gm.user_id = v_exp.purchaser_id
        )
        OR EXISTS (
          SELECT 1 FROM public.departed_member_write_offs d
          WHERE d.group_id = v_exp.group_id AND d.former_member_id = v_exp.purchaser_id
        )
      )
    )
    OR (
      v_exp.created_by_member_id IS NOT NULL
      AND (
        NOT EXISTS (
          SELECT 1 FROM public.group_members gm
          WHERE gm.group_id = v_exp.group_id AND gm.user_id = v_exp.created_by_member_id
        )
        OR EXISTS (
          SELECT 1 FROM public.departed_member_write_offs d
          WHERE d.group_id = v_exp.group_id AND d.former_member_id = v_exp.created_by_member_id
        )
      )
    )
    OR EXISTS (
      SELECT 1
      FROM jsonb_array_elements(coalesce(v_exp.personal_allocations, '[]'::jsonb)) elem
      WHERE coalesce((elem->>'amount')::NUMERIC, 0) > 0
        AND (
          NOT EXISTS (
            SELECT 1 FROM public.group_members gm
            WHERE gm.group_id = v_exp.group_id AND gm.user_id::TEXT = lower(coalesce(elem->>'memberId', ''))
          )
          OR EXISTS (
            SELECT 1 FROM public.departed_member_write_offs d
            WHERE d.group_id = v_exp.group_id AND d.former_member_id::TEXT = lower(coalesce(elem->>'memberId', ''))
          )
        )
    )
  );

  IF v_has_departed_ref THEN
    -- For expenses involving departed members, description and expense_date may be corrected,
    -- while amounts, funds, participants, and payer allocations remain locked so the departure write-off never drifts.
    SELECT coalesce(array_agg(x ORDER BY x), ARRAY[]::UUID[]) INTO v_existing_shared_sorted
    FROM unnest(coalesce(v_exp.shared_member_ids, ARRAY[]::UUID[])) AS x;

    SELECT coalesce(array_agg(x ORDER BY x), ARRAY[]::UUID[]) INTO v_new_shared_sorted
    FROM unnest(v_unique_ids) AS x;

    IF abs(v_amount - v_exp.amount) > 0.01
       OR abs(v_from_fund - coalesce(v_exp.paid_from_group_fund, 0)) > 0.01
       OR v_existing_shared_sorted IS DISTINCT FROM v_new_shared_sorted
       OR (v_from_fund > 0 AND p_fund_id IS NOT NULL AND v_exp.fund_id IS NOT NULL AND p_fund_id <> v_exp.fund_id) THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'message', 'Amounts, funds, and participants cannot be modified on expenses involving a departed member.'
      );
    END IF;

    SELECT coalesce(
      jsonb_agg(
        jsonb_build_object(
          'memberId', lower(elem->>'memberId'),
          'amount', round(coalesce((elem->>'amount')::NUMERIC, 0), 2)
        )
        ORDER BY lower(elem->>'memberId')
      ),
      '[]'::jsonb
    )
    INTO v_existing_allocs_norm
    FROM jsonb_array_elements(coalesce(v_exp.personal_allocations, '[]'::jsonb)) AS elem
    WHERE coalesce((elem->>'amount')::NUMERIC, 0) > 0;

    -- Support legacy pre-005 single-payer expenses where personal_allocations is empty
    IF v_existing_allocs_norm = '[]'::jsonb
       AND v_exp.personal_payer_id IS NOT NULL
       AND coalesce(v_exp.paid_personally, 0) > 0 THEN
      v_existing_allocs_norm := jsonb_build_array(
        jsonb_build_object(
          'memberId', lower(v_exp.personal_payer_id::TEXT),
          'amount', round(v_exp.paid_personally, 2)
        )
      );
    END IF;

    IF p_personal_allocations IS NOT NULL
       AND jsonb_typeof(p_personal_allocations) = 'array'
       AND jsonb_array_length(p_personal_allocations) > 0 THEN
      SELECT coalesce(
        jsonb_agg(
          jsonb_build_object(
            'memberId', lower(elem->>'memberId'),
            'amount', round(coalesce((elem->>'amount')::NUMERIC, 0), 2)
          )
          ORDER BY lower(elem->>'memberId')
        ),
        '[]'::jsonb
      )
      INTO v_new_allocs_norm
      FROM jsonb_array_elements(p_personal_allocations) AS elem
      WHERE coalesce((elem->>'amount')::NUMERIC, 0) > 0;

      IF v_new_allocs_norm IS DISTINCT FROM v_existing_allocs_norm THEN
        RETURN jsonb_build_object(
          'success', FALSE,
          'message', 'Personal payment allocations cannot be modified on expenses involving a departed member.'
        );
      END IF;
    ELSIF v_personal > 0 AND p_personal_payer_id IS NOT NULL THEN
      v_new_allocs_norm := jsonb_build_array(
        jsonb_build_object(
          'memberId', lower(p_personal_payer_id::TEXT),
          'amount', v_personal
        )
      );

      IF v_new_allocs_norm IS DISTINCT FROM v_existing_allocs_norm THEN
        RETURN jsonb_build_object(
          'success', FALSE,
          'message', 'Personal payment allocations cannot be modified on expenses involving a departed member.'
        );
      END IF;
    ELSIF abs(v_personal - coalesce(v_exp.paid_personally, 0)) > 0.01
          OR (v_personal > 0 AND jsonb_array_length(v_existing_allocs_norm) > 1) THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'message', 'Personal payment allocations cannot be modified on expenses involving a departed member.'
      );
    END IF;

    UPDATE public.expenses
    SET description = v_desc,
        expense_date = v_tx_date
    WHERE id = p_expense_id;

    INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, activity_date)
    VALUES (
      v_exp.group_id,
      'shared_expense',
      'Updated: ' || v_desc,
      'Updated description/date · ' || v_exp.amount::TEXT || ' ' || v_group.currency,
      v_exp.amount,
      v_actor.display_name,
      v_tx_date::TEXT
    );

    RETURN jsonb_build_object('success', TRUE, 'message', 'Updated: ' || v_desc || ' (' || v_exp.amount::TEXT || ' ' || v_group.currency || ')');
  END IF;

  -- Active-members-only expense update
  IF EXISTS (
    SELECT 1 FROM unnest(v_unique_ids) AS sid
    WHERE NOT EXISTS (SELECT 1 FROM public.group_members WHERE group_id = v_exp.group_id AND user_id = sid)
  ) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'All shared participants must belong to this group.');
  END IF;

  -- Lock order step 3: public.group_funds FOR UPDATE (after groups and expenses)
  IF v_from_fund > 0 THEN
    IF p_fund_id IS NOT NULL THEN
      SELECT * INTO v_fund FROM public.group_funds WHERE id = p_fund_id AND group_id = v_exp.group_id FOR UPDATE;
    ELSE
      SELECT * INTO v_fund FROM public.group_funds WHERE group_id = v_exp.group_id AND is_primary = TRUE LIMIT 1 FOR UPDATE;
    END IF;
    IF v_fund.id IS NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Selected fund was not found in this group.');
    END IF;
  ELSIF p_fund_id IS NOT NULL THEN
    SELECT * INTO v_fund FROM public.group_funds WHERE id = p_fund_id AND group_id = v_exp.group_id FOR UPDATE;
    IF v_fund.id IS NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Selected fund was not found in this group.');
    END IF;
  END IF;

  v_resolved_purchaser_id := coalesce(p_purchaser_id, p_personal_payer_id, v_exp.purchaser_id, v_uid);
  SELECT * INTO v_purchaser
  FROM public.group_members
  WHERE group_id = v_exp.group_id
    AND user_id = v_resolved_purchaser_id;
  IF v_purchaser.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Selected purchaser does not belong to this group.');
  END IF;
  v_resolved_purchaser_name := v_purchaser.display_name;

  IF p_personal_allocations IS NOT NULL
     AND jsonb_typeof(p_personal_allocations) = 'array'
     AND jsonb_array_length(p_personal_allocations) > 0 THEN
    FOR v_elem IN SELECT * FROM jsonb_array_elements(p_personal_allocations)
    LOOP
      v_alloc_member_text := coalesce(v_elem->>'memberId', '');
      IF v_alloc_member_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid personal payer identifier.');
      END IF;
      v_alloc_member_id := v_alloc_member_text::UUID;

      BEGIN
        v_alloc_amount := round(coalesce((v_elem->>'amount')::NUMERIC, -1), 2);
      EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RETURN jsonb_build_object('success', FALSE, 'message', 'Payment amounts must be valid non-negative numbers.');
      END;

      IF v_alloc_amount < 0 OR v_alloc_amount > 1000000000 THEN
        RETURN jsonb_build_object('success', FALSE, 'message', 'Payment amounts must be valid non-negative numbers.');
      END IF;
      IF v_alloc_amount = 0 THEN
        CONTINUE;
      END IF;

      IF v_alloc_member_id = ANY(v_seen_payers) THEN
        RETURN jsonb_build_object('success', FALSE, 'message', 'Duplicate payer allocation for the same member is not allowed.');
      END IF;

      SELECT * INTO v_payer
      FROM public.group_members
      WHERE group_id = v_exp.group_id AND user_id = v_alloc_member_id;
      IF v_payer.id IS NULL THEN
        RETURN jsonb_build_object('success', FALSE, 'message', 'Every personal payer must belong to this group.');
      END IF;

      v_seen_payers := array_append(v_seen_payers, v_payer.user_id);
      v_normalized_allocs := v_normalized_allocs || jsonb_build_array(
        jsonb_build_object(
          'memberId', v_payer.user_id,
          'memberName', v_payer.display_name,
          'amount', v_alloc_amount
        )
      );
      v_personal_sum := v_personal_sum + v_alloc_amount;
      v_first_payer_id := coalesce(v_first_payer_id, v_payer.user_id);
      v_payer_names := CASE WHEN v_payer_names = '' THEN v_payer.display_name ELSE v_payer_names || ', ' || v_payer.display_name END;
      v_payers_summary := CASE WHEN v_payers_summary = '' THEN v_payer.display_name || ' ' || v_alloc_amount::TEXT ELSE v_payers_summary || ' + ' || v_payer.display_name || ' ' || v_alloc_amount::TEXT END;
    END LOOP;
  ELSIF v_personal > 0 THEN
    SELECT * INTO v_payer
    FROM public.group_members
    WHERE group_id = v_exp.group_id AND user_id = p_personal_payer_id;
    IF v_payer.id IS NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Selected payer does not belong to this group.');
    END IF;
    v_normalized_allocs := jsonb_build_array(
      jsonb_build_object(
        'memberId', v_payer.user_id,
        'memberName', v_payer.display_name,
        'amount', v_personal
      )
    );
    v_personal_sum := v_personal;
    v_first_payer_id := v_payer.user_id;
    v_payer_names := v_payer.display_name;
    v_payers_summary := v_payer.display_name || ' ' || v_personal::TEXT;
  END IF;

  IF abs((v_from_fund + v_personal_sum) - v_amount) > 0.01 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Total allocated payments (group fund + personal payers) must equal the expense total.');
  END IF;

  IF v_personal_sum > 0 AND jsonb_array_length(v_normalized_allocs) = 0 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please assign personal payment amounts to at least one member.');
  END IF;

  v_derived_source := CASE
    WHEN v_from_fund > 0 AND v_personal_sum > 0 THEN 'split_group_personal'
    WHEN v_from_fund > 0 THEN 'group_fund'
    ELSE 'personal'
  END;

  IF v_from_fund > 0 THEN
    IF (v_exp.fund_id IS NULL AND v_fund.is_primary) OR v_exp.fund_id = v_fund.id THEN
      v_same_fund_refund := coalesce(v_exp.paid_from_group_fund, 0);
    END IF;
    v_remaining_fund := least(
      public.get_roomsplit_available_fund(v_exp.group_id) + coalesce(v_exp.paid_from_group_fund, 0),
      public.get_roomsplit_single_fund_balance(v_exp.group_id, v_fund.id) + v_same_fund_refund
    );

    IF v_from_fund > v_remaining_fund + 0.01 THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'message', 'Insufficient group funds: Remaining fund is only ' || greatest(0, v_remaining_fund)::TEXT || ' ' || v_group.currency || '.'
      );
    END IF;
  END IF;

  UPDATE public.expenses
  SET fund_id = CASE WHEN v_from_fund > 0 THEN v_fund.id ELSE NULL END,
      fund_name = CASE WHEN v_from_fund > 0 THEN v_fund.name ELSE NULL END,
      amount = v_amount,
      description = v_desc,
      expense_date = v_tx_date,
      shared_member_ids = v_unique_ids,
      payment_source = v_derived_source,
      paid_from_group_fund = v_from_fund,
      purchaser_id = v_purchaser.user_id,
      purchaser_name = v_resolved_purchaser_name,
      personal_payer_id = v_first_payer_id,
      personal_payer_name = nullif(v_payer_names, ''),
      personal_allocations = v_normalized_allocs,
      paid_personally = v_personal_sum
  WHERE id = p_expense_id;

  v_act_desc := 'Updated (was ' || v_exp.amount::TEXT || ' ' || v_group.currency || ') · Purchaser: ' || v_resolved_purchaser_name || ' · Paid: ' ||
    CASE
      WHEN v_from_fund > 0 AND v_personal_sum > 0 THEN v_fund.name || ' ' || v_from_fund::TEXT || ' + ' || v_payers_summary
      WHEN v_from_fund > 0 THEN v_fund.name || ' ' || v_from_fund::TEXT || ' ' || v_group.currency
      ELSE v_payers_summary
    END;

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, activity_date)
  VALUES (
    v_exp.group_id,
    'shared_expense',
    'Updated: ' || v_desc,
    v_act_desc,
    v_amount,
    v_actor.display_name,
    v_tx_date::TEXT
  );

  RETURN jsonb_build_object('success', TRUE, 'message', 'Updated: ' || v_desc || ' (' || v_amount::TEXT || ' ' || v_group.currency || ')');
END;
$$;

-- 2. Delete expense RPC (lock order: unlocked peek -> groups FOR UPDATE -> expenses FOR UPDATE)
CREATE OR REPLACE FUNCTION public.delete_roomsplit_expense(
  p_expense_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_group_id UUID;
  v_exp public.expenses%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_actor public.group_members%ROWTYPE;
  v_has_departed_ref BOOLEAN := FALSE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  -- Unlocked peek to obtain group_id before acquiring the group lock
  SELECT e.group_id
  INTO v_group_id
  FROM public.expenses e
  WHERE e.id = p_expense_id;

  IF v_group_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Expense not found.');
  END IF;

  -- Fast-fail pre-lock membership check; repeated below after locks are acquired
  IF NOT public.is_group_member(v_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  -- Canonical lock order: 1) groups FOR UPDATE, 2) expenses FOR UPDATE
  SELECT * INTO v_group FROM public.groups WHERE id = v_group_id FOR UPDATE;
  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Expense not found.');
  END IF;

  SELECT * INTO v_exp FROM public.expenses WHERE id = p_expense_id FOR UPDATE;
  IF v_exp.id IS NULL OR v_exp.group_id <> v_group.id THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Expense not found.');
  END IF;

  -- Repeat ALL authorization, membership, and departed-member validations under lock
  IF NOT public.is_group_member(v_exp.group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  IF NOT (
    public.is_group_admin_or_co_admin(v_exp.group_id)
    OR v_uid = v_exp.created_by_member_id
    OR v_uid = v_exp.purchaser_id
  ) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Only the expense creator, purchaser, or an Admin/Co-Admin can delete this expense.');
  END IF;

  SELECT * INTO v_actor FROM public.group_members WHERE group_id = v_exp.group_id AND user_id = v_uid;
  IF v_actor.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  v_has_departed_ref := (
    EXISTS (
      SELECT 1 FROM unnest(coalesce(v_exp.shared_member_ids, ARRAY[]::UUID[])) AS sid
      WHERE NOT EXISTS (
        SELECT 1 FROM public.group_members gm
        WHERE gm.group_id = v_exp.group_id AND gm.user_id = sid
      )
      OR EXISTS (
        SELECT 1 FROM public.departed_member_write_offs d
        WHERE d.group_id = v_exp.group_id AND d.former_member_id = sid
      )
    )
    OR (
      v_exp.personal_payer_id IS NOT NULL
      AND (
        NOT EXISTS (
          SELECT 1 FROM public.group_members gm
          WHERE gm.group_id = v_exp.group_id AND gm.user_id = v_exp.personal_payer_id
        )
        OR EXISTS (
          SELECT 1 FROM public.departed_member_write_offs d
          WHERE d.group_id = v_exp.group_id AND d.former_member_id = v_exp.personal_payer_id
        )
      )
    )
    OR (
      v_exp.purchaser_id IS NOT NULL
      AND (
        NOT EXISTS (
          SELECT 1 FROM public.group_members gm
          WHERE gm.group_id = v_exp.group_id AND gm.user_id = v_exp.purchaser_id
        )
        OR EXISTS (
          SELECT 1 FROM public.departed_member_write_offs d
          WHERE d.group_id = v_exp.group_id AND d.former_member_id = v_exp.purchaser_id
        )
      )
    )
    OR (
      v_exp.created_by_member_id IS NOT NULL
      AND (
        NOT EXISTS (
          SELECT 1 FROM public.group_members gm
          WHERE gm.group_id = v_exp.group_id AND gm.user_id = v_exp.created_by_member_id
        )
        OR EXISTS (
          SELECT 1 FROM public.departed_member_write_offs d
          WHERE d.group_id = v_exp.group_id AND d.former_member_id = v_exp.created_by_member_id
        )
      )
    )
    OR EXISTS (
      SELECT 1
      FROM jsonb_array_elements(coalesce(v_exp.personal_allocations, '[]'::jsonb)) elem
      WHERE coalesce((elem->>'amount')::NUMERIC, 0) > 0
        AND (
          NOT EXISTS (
            SELECT 1 FROM public.group_members gm
            WHERE gm.group_id = v_exp.group_id AND gm.user_id::TEXT = lower(coalesce(elem->>'memberId', ''))
          )
          OR EXISTS (
            SELECT 1 FROM public.departed_member_write_offs d
            WHERE d.group_id = v_exp.group_id AND d.former_member_id::TEXT = lower(coalesce(elem->>'memberId', ''))
          )
        )
    )
  );

  IF v_has_departed_ref THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Historical expenses involving a departed member cannot be deleted so remaining balances stay accurate.'
    );
  END IF;

  DELETE FROM public.expenses WHERE id = p_expense_id;

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, activity_date)
  VALUES (
    v_exp.group_id,
    'shared_expense',
    'Deleted: ' || v_exp.description,
    'Removed expense (' || v_exp.amount::TEXT || ' ' || v_group.currency || ') and reversed allocations',
    v_exp.amount,
    coalesce(v_actor.display_name, v_exp.created_by_name),
    CURRENT_DATE::TEXT
  );

  RETURN jsonb_build_object('success', TRUE, 'message', 'Deleted "' || v_exp.description || '" and recalculated balances.');
END;
$$;

-- 3. Preserve strict least-privilege permissions for BOTH updated RPCs
REVOKE ALL ON FUNCTION
  public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),
  public.delete_roomsplit_expense(UUID)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
  public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),
  public.delete_roomsplit_expense(UUID)
TO authenticated;

COMMIT;
