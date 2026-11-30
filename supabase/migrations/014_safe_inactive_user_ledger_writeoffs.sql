-- ============================================================================
-- Migration 014: Safe Immutable Ledger & Write-Offs for Departed / Inactive Users
-- Forward migration on top of Migrations 001-013.
-- Does NOT modify existing migration files 001-013.
--
-- Fixes surviving-group math when a 5-month inactive (or stage-expired) user
-- is deleted from a group that remains active:
--   1. Never rescales or deletes historical expenses, confirmed contributions,
--      fund adjustments, or completed peer settlement transfers.
--   2. Never changes remaining members' actual personal payments, fair shares,
--      or balances, and never transfers the departed user's debt to another member.
--   3. Never creates phantom positive or negative Group Fund balances.
--   4. Snapshots the departed user's exact uncollectible debt / forfeited credit /
--      written-off loans into public.departed_member_write_offs and anonymizes
--      historical rows with a fresh per-group anonymous UUID + 'Former Member'.
--   5. Protects expenses referencing departed members against silent split shifts.
-- ============================================================================

BEGIN;

-- 1. Transparent Write-Off Audit Table (no FK to profiles/auth.users)
CREATE TABLE IF NOT EXISTS public.departed_member_write_offs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  former_member_id UUID NOT NULL,
  display_name TEXT NOT NULL DEFAULT 'Former Member',
  write_off_type TEXT NOT NULL CHECK (
    write_off_type IN (
      'uncollectible_debt',
      'forfeited_credit',
      'settled_cleanly',
      'loan_uncollectible',
      'loan_forfeited'
    )
  ),
  net_balance_at_departure NUMERIC(14,2) NOT NULL DEFAULT 0,
  fund_net_at_departure NUMERIC(14,2) NOT NULL DEFAULT 0,
  personal_net_at_departure NUMERIC(14,2) NOT NULL DEFAULT 0,
  loan_write_off_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (loan_write_off_amount >= 0),
  affected_member_id UUID,
  affected_member_name TEXT,
  departure_reason TEXT NOT NULL DEFAULT 'user_inactivity_5m' CHECK (
    departure_reason IN ('user_inactivity_5m', 'stage_expired', 'manual_removal')
  ),
  notes TEXT NOT NULL DEFAULT '',
  departed_at DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_departed_write_offs_group
  ON public.departed_member_write_offs(group_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_departed_write_offs_group_former_ledger
  ON public.departed_member_write_offs(group_id, former_member_id)
  WHERE write_off_type IN ('uncollectible_debt', 'forfeited_credit', 'settled_cleanly');

ALTER TABLE public.departed_member_write_offs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.departed_member_write_offs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.departed_member_write_offs TO authenticated;
GRANT ALL ON public.departed_member_write_offs TO service_role;

DROP POLICY IF EXISTS departed_write_offs_select_member ON public.departed_member_write_offs;
CREATE POLICY departed_write_offs_select_member
  ON public.departed_member_write_offs
  FOR SELECT
  TO authenticated
  USING (public.is_group_member(group_id));

-- 2. Personal Loans: support explicit 'written_off' state & written_off_amount
ALTER TABLE public.personal_loans
  ADD COLUMN IF NOT EXISTS written_off_amount NUMERIC(14,2) NOT NULL DEFAULT 0;

DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class cl ON cl.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = cl.relnamespace
    WHERE n.nspname = 'public'
      AND cl.relname = 'personal_loans'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.personal_loans DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class cl ON cl.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = cl.relnamespace
    WHERE n.nspname = 'public'
      AND cl.relname = 'personal_loans'
      AND c.conname = 'personal_loans_written_off_check'
  ) THEN
    ALTER TABLE public.personal_loans
      ADD CONSTRAINT personal_loans_written_off_check
      CHECK (written_off_amount >= 0 AND (remaining_amount + written_off_amount) <= (original_amount + 0.01));
  END IF;
END
$$;

ALTER TABLE public.personal_loans
  ADD CONSTRAINT personal_loans_status_check
  CHECK (status IN ('active', 'partially_repaid', 'settled', 'written_off'));

-- 3. Protect Historical Expenses Involving Departed Members During Edit/Delete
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
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_exp public.expenses%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_fund public.group_funds%ROWTYPE;
  v_actor public.group_members%ROWTYPE;
  v_purchaser public.group_members%ROWTYPE;
  v_payer public.group_members%ROWTYPE;
  v_amount NUMERIC(14,2) := round(coalesce(p_amount, 0), 2);
  v_from_fund NUMERIC(14,2) := round(coalesce(p_paid_from_group_fund, 0), 2);
  v_personal NUMERIC(14,2) := round(coalesce(p_paid_personally, 0), 2);
  v_desc TEXT := left(regexp_replace(trim(coalesce(p_description, '')), '[<>]', '', 'g'), 200);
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

  SELECT * INTO v_exp FROM public.expenses WHERE id = p_expense_id FOR UPDATE;
  IF v_exp.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Expense not found.');
  END IF;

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

  v_tx_date := coalesce(p_expense_date, v_exp.expense_date);
  IF v_tx_date > CURRENT_DATE THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Future dates are not allowed. Please select today or a past date.');
  END IF;

  IF v_amount <= 0 OR v_amount > 1000000000 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Expense amount must be greater than zero.');
  END IF;
  IF char_length(v_desc) < 1 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please enter what the expense was for.');
  END IF;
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

  SELECT * INTO v_group FROM public.groups WHERE id = v_exp.group_id FOR UPDATE;
  SELECT * INTO v_actor FROM public.group_members WHERE group_id = v_exp.group_id AND user_id = v_uid;

  -- Check whether the existing expense references any departed or non-member user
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

CREATE OR REPLACE FUNCTION public.delete_roomsplit_expense(
  p_expense_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_exp public.expenses%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_actor public.group_members%ROWTYPE;
  v_has_departed_ref BOOLEAN := FALSE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  SELECT * INTO v_exp FROM public.expenses WHERE id = p_expense_id FOR UPDATE;
  IF v_exp.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Expense not found.');
  END IF;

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

  SELECT * INTO v_group FROM public.groups WHERE id = v_exp.group_id FOR UPDATE;
  SELECT * INTO v_actor FROM public.group_members WHERE group_id = v_exp.group_id AND user_id = v_uid;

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

-- 4. Guard Loan Repayments Against 'written_off' Loans
CREATE OR REPLACE FUNCTION public.submit_roomsplit_loan_repayment(
  p_loan_id UUID,
  p_amount NUMERIC,
  p_repayment_date DATE DEFAULT CURRENT_DATE,
  p_note TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_loan public.personal_loans%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_amount NUMERIC(14,2) := round(coalesce(p_amount, 0), 2);
  v_tx_date DATE := coalesce(p_repayment_date, CURRENT_DATE);
  v_note TEXT := nullif(left(regexp_replace(trim(coalesce(p_note, '')), '[<>]', '', 'g'), 200), '');
  v_pending_sum NUMERIC(14,2) := 0;
  v_available NUMERIC(14,2) := 0;
  v_repay_id UUID;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  SELECT * INTO v_loan FROM public.personal_loans WHERE id = p_loan_id FOR UPDATE;
  IF v_loan.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Loan contract not found.');
  END IF;

  IF NOT public.is_group_member(v_loan.group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  IF v_uid <> v_loan.borrower_id THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Only the borrower can submit a repayment for confirmation.');
  END IF;

  IF v_loan.status = 'written_off' THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This loan has been written off and can no longer be repaid.');
  END IF;

  IF v_loan.status = 'settled' OR v_loan.remaining_amount <= 0 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This loan has already been settled.');
  END IF;

  IF v_tx_date > CURRENT_DATE THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Future dates are not allowed. Please select today or a past date.');
  END IF;

  IF v_amount <= 0 OR v_amount > 1000000000 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Repayment amount must be greater than zero.');
  END IF;

  SELECT coalesce(sum(amount), 0)
  INTO v_pending_sum
  FROM public.loan_repayments
  WHERE loan_id = v_loan.id AND status = 'pending';

  v_available := greatest(0, round(v_loan.remaining_amount - v_pending_sum, 2));
  IF v_amount > v_available + 0.01 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Repayment exceeds remaining unconfirmed balance.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = v_loan.group_id;

  INSERT INTO public.loan_repayments (
    loan_id, group_id, amount, repayment_date, note, remaining_after, status, submitted_by_id
  )
  VALUES (
    v_loan.id, v_loan.group_id, v_amount, v_tx_date, coalesce(v_note, 'Cash repayment'),
    v_loan.remaining_amount, 'pending', v_uid
  )
  RETURNING id INTO v_repay_id;

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
  VALUES (
    v_loan.group_id,
    'loan_repayment',
    'Repayment Pending Confirmation',
    v_loan.borrower_name || ' submitted ' || v_amount::TEXT || ' ' || v_group.currency || ' to ' || v_loan.lender_name,
    v_amount,
    v_loan.borrower_name,
    v_loan.lender_name,
    v_tx_date::TEXT
  );

  RETURN jsonb_build_object('success', TRUE, 'repayment_id', v_repay_id, 'message', 'Submitted repayment for lender confirmation.');
END;
$$;

CREATE OR REPLACE FUNCTION public.review_roomsplit_loan_repayment(
  p_repayment_id UUID,
  p_decision TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_rep public.loan_repayments%ROWTYPE;
  v_loan public.personal_loans%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_new_remaining NUMERIC(14,2);
  v_new_status TEXT;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF p_decision IS NULL OR p_decision NOT IN ('confirmed', 'rejected') THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid repayment review decision.');
  END IF;

  SELECT * INTO v_rep FROM public.loan_repayments WHERE id = p_repayment_id FOR UPDATE;
  IF v_rep.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Repayment record not found.');
  END IF;

  SELECT * INTO v_loan FROM public.personal_loans WHERE id = v_rep.loan_id FOR UPDATE;
  IF v_loan.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Loan contract not found.');
  END IF;

  IF NOT public.is_group_member(v_loan.group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  IF v_uid <> v_loan.lender_id THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Only the original lender can confirm or reject this repayment.');
  END IF;

  IF v_rep.status <> 'pending' THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This repayment has already been reviewed.');
  END IF;

  IF v_loan.status = 'written_off' THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This loan has already been written off.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = v_loan.group_id;

  IF p_decision = 'confirmed' THEN
    v_new_remaining := round(v_loan.remaining_amount - v_rep.amount, 2);
    IF v_new_remaining < 0.01 THEN
      v_new_remaining := 0;
    END IF;
    v_new_status := CASE WHEN v_new_remaining = 0 THEN 'settled' ELSE 'partially_repaid' END;

    UPDATE public.loan_repayments
    SET status = 'confirmed',
        remaining_after = v_new_remaining,
        confirmed_by_id = v_uid,
        reviewed_by_id = v_uid,
        reviewed_at = NOW()
    WHERE id = v_rep.id;

    UPDATE public.personal_loans
    SET remaining_amount = v_new_remaining,
        status = v_new_status
    WHERE id = v_loan.id;

    INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
    VALUES (
      v_loan.group_id,
      'loan_repayment',
      CASE WHEN v_new_remaining = 0 THEN 'Loan Repayment Confirmed (Settled)' ELSE 'Loan Repayment Confirmed' END,
      v_loan.lender_name || ' confirmed ' || v_rep.amount::TEXT || ' ' || v_group.currency || ' from ' || v_loan.borrower_name,
      v_rep.amount,
      v_loan.lender_name,
      v_loan.borrower_name,
      v_rep.repayment_date::TEXT
    );

    RETURN jsonb_build_object('success', TRUE, 'message', 'Repayment confirmed.');
  ELSE
    UPDATE public.loan_repayments
    SET status = 'rejected',
        remaining_after = v_loan.remaining_amount,
        reviewed_by_id = v_uid,
        reviewed_at = NOW()
    WHERE id = v_rep.id;

    INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
    VALUES (
      v_loan.group_id,
      'loan_repayment',
      'Loan Repayment Rejected',
      v_loan.lender_name || ' rejected ' || v_rep.amount::TEXT || ' ' || v_group.currency || ' repayment claim from ' || v_loan.borrower_name,
      v_rep.amount,
      v_loan.lender_name,
      v_loan.borrower_name,
      v_rep.repayment_date::TEXT
    );

    RETURN jsonb_build_object('success', TRUE, 'message', 'Repayment rejected.');
  END IF;
END;
$$;

-- 5. Safe Lifecycle Processor (Replaces Proportional Scaling With Immutable Ledger + Write-Offs)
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
  v_write_offs_recorded JSONB := '[]'::jsonb;

  v_prof RECORD;
  v_grp RECORD;
  v_rem RECORD;
  v_affected RECORD;
  v_exp_row RECORD;
  v_loan_row RECORD;
  v_successor RECORD;

  v_is_group_inactive_3m BOOLEAN;
  v_active_count INT;
  v_old_admin_name TEXT;
  v_current_owner_id UUID;
  v_deleted_uid UUID;
  v_former_member_id UUID;
  v_dep_reason TEXT;
  v_orig_display_name TEXT;

  -- Exact snapshot balances for departed user in surviving group
  v_contrib_sum NUMERIC(14,2);
  v_returns_sum NUMERIC(14,2);
  v_personal_paid_sum NUMERIC(14,2);
  v_fair_share_sum NUMERIC(14,2);
  v_sent_settle_sum NUMERIC(14,2);
  v_recv_settle_sum NUMERIC(14,2);
  v_fund_net NUMERIC(14,2);
  v_personal_net NUMERIC(14,2);
  v_net_balance NUMERIC(14,2);
  v_write_off_type TEXT;

  -- Expense anonymization helpers
  v_new_shared UUID[];
  v_sid UUID;
  v_new_allocs JSONB;
  v_alloc JSONB;
  v_alloc_amt NUMERIC(14,2);
  v_payer_names TEXT;
  v_first_payer_id UUID;

  v_expired_count INT := 0;
  v_inactive_user_count INT := 0;
  v_transfer_count INT := 0;
  v_removal_count INT := 0;
  v_deleted_group_count INT := 0;
  v_inactive_group_count INT := 0;
  v_logged_out_count INT := 0;
  v_preserved_group_count INT := 0;
  v_write_off_count INT := 0;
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
    SELECT g.id, g.name, g.code, g.main_admin_id, g.currency,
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
        DELETE FROM public.groups WHERE id = v_grp.id;
      END IF;
    ELSE
      -- Surviving group with active members -> preserve group, active members, AND exact historical math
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
      END IF;

      -- Snapshot exact write-offs and anonymize historical financial involvement (NEVER rescale/delete historical cash flows)
      IF NOT v_dry_run AND array_length(v_all_deleted_user_ids, 1) IS NOT NULL THEN
        FOREACH v_deleted_uid IN ARRAY v_all_deleted_user_ids
        LOOP
          IF EXISTS (
            SELECT 1 FROM public.group_members WHERE group_id = v_grp.id AND user_id = v_deleted_uid
            UNION ALL
            SELECT 1 FROM public.contributions WHERE group_id = v_grp.id AND member_id = v_deleted_uid
            UNION ALL
            SELECT 1 FROM public.fund_requests WHERE group_id = v_grp.id AND member_id = v_deleted_uid
            UNION ALL
            SELECT 1 FROM public.fund_adjustments WHERE group_id = v_grp.id AND (recipient_id = v_deleted_uid OR target_member_id = v_deleted_uid OR created_by_id = v_deleted_uid)
            UNION ALL
            SELECT 1 FROM public.personal_loans WHERE group_id = v_grp.id AND (borrower_id = v_deleted_uid OR lender_id = v_deleted_uid)
            UNION ALL
            SELECT 1 FROM public.settlement_transfers WHERE group_id = v_grp.id AND (from_member_id = v_deleted_uid OR to_member_id = v_deleted_uid OR recorded_by_id = v_deleted_uid)
            UNION ALL
            SELECT 1 FROM public.expenses WHERE group_id = v_grp.id AND (
              v_deleted_uid = ANY(shared_member_ids)
              OR personal_payer_id = v_deleted_uid
              OR purchaser_id = v_deleted_uid
              OR created_by_member_id = v_deleted_uid
              OR EXISTS (
                SELECT 1
                FROM jsonb_array_elements(coalesce(personal_allocations, '[]'::jsonb)) elem
                WHERE elem->>'memberId' = v_deleted_uid::TEXT
              )
            )
            UNION ALL
            SELECT 1 FROM public.group_funds WHERE group_id = v_grp.id AND (
              member_targets ? v_deleted_uid::TEXT
              OR created_by_id = v_deleted_uid
              OR updated_by_id = v_deleted_uid
            )
            UNION ALL
            SELECT 1 FROM public.departed_member_write_offs WHERE group_id = v_grp.id AND affected_member_id = v_deleted_uid
          ) THEN
            v_former_member_id := gen_random_uuid();
            v_dep_reason := CASE
              WHEN v_deleted_uid = ANY(v_inactive_user_ids) THEN 'user_inactivity_5m'
              ELSE 'stage_expired'
            END;

            SELECT coalesce(
              (SELECT gm.display_name FROM public.group_members gm WHERE gm.group_id = v_grp.id AND gm.user_id = v_deleted_uid LIMIT 1),
              (SELECT p.name FROM public.profiles p WHERE p.id = v_deleted_uid LIMIT 1)
            ) INTO v_orig_display_name;

            -- Remove live membership & custom fund target keys
            DELETE FROM public.group_members
            WHERE group_id = v_grp.id AND user_id = v_deleted_uid;

            -- Compute exact pre-anonymization ledger components for v_deleted_uid
            SELECT coalesce(sum(confirmed_amount), 0)
            INTO v_contrib_sum
            FROM public.contributions
            WHERE group_id = v_grp.id AND member_id = v_deleted_uid;

            SELECT coalesce(sum(amount), 0)
            INTO v_returns_sum
            FROM public.fund_adjustments
            WHERE group_id = v_grp.id
              AND adjustment_type = 'return'
              AND recipient_id = v_deleted_uid;

            SELECT coalesce(sum(
              CASE
                WHEN personal_allocations IS NOT NULL
                     AND jsonb_typeof(personal_allocations) = 'array'
                     AND jsonb_array_length(personal_allocations) > 0 THEN
                  coalesce((
                    SELECT sum(greatest(0, coalesce((elem->>'amount')::NUMERIC, 0)))
                    FROM jsonb_array_elements(personal_allocations) elem
                    WHERE elem->>'memberId' = v_deleted_uid::TEXT
                  ), 0)
                WHEN personal_payer_id = v_deleted_uid AND paid_personally > 0 THEN
                  paid_personally
                ELSE 0
              END
            ), 0)
            INTO v_personal_paid_sum
            FROM public.expenses
            WHERE group_id = v_grp.id;

            SELECT coalesce(sum(
              amount / NULLIF(array_length(shared_member_ids, 1), 0)::NUMERIC
            ), 0)
            INTO v_fair_share_sum
            FROM public.expenses
            WHERE group_id = v_grp.id
              AND v_deleted_uid = ANY(shared_member_ids);

            SELECT coalesce(sum(amount), 0)
            INTO v_sent_settle_sum
            FROM public.settlement_transfers
            WHERE group_id = v_grp.id AND from_member_id = v_deleted_uid;

            SELECT coalesce(sum(amount), 0)
            INTO v_recv_settle_sum
            FROM public.settlement_transfers
            WHERE group_id = v_grp.id AND to_member_id = v_deleted_uid;

            v_fund_net := round(v_contrib_sum - v_returns_sum, 2);
            v_personal_net := round(v_personal_paid_sum - v_fair_share_sum + v_sent_settle_sum - v_recv_settle_sum, 2);
            v_net_balance := round(v_fund_net + v_personal_net, 2);

            v_write_off_type := CASE
              WHEN v_net_balance < -0.5 THEN 'uncollectible_debt'
              WHEN v_net_balance > 0.5 THEN 'forfeited_credit'
              ELSE 'settled_cleanly'
            END;

            IF abs(v_net_balance) >= 0.5 OR v_contrib_sum > 0 OR v_personal_paid_sum > 0 OR v_fair_share_sum > 0 OR v_sent_settle_sum > 0 OR v_recv_settle_sum > 0 THEN
              INSERT INTO public.departed_member_write_offs (
                group_id, former_member_id, display_name, write_off_type,
                net_balance_at_departure, fund_net_at_departure, personal_net_at_departure,
                loan_write_off_amount, departure_reason, notes, departed_at
              )
              VALUES (
                v_grp.id, v_former_member_id, 'Former Member', v_write_off_type,
                v_net_balance, v_fund_net, v_personal_net,
                0, v_dep_reason,
                CASE
                  WHEN v_write_off_type = 'uncollectible_debt' THEN 'Departed member unpaid balance written off without transferring debt to remaining members.'
                  WHEN v_write_off_type = 'forfeited_credit' THEN 'Departed member unclaimed positive credit retained without creating negative fund cash.'
                  ELSE 'Departed member ledger was settled cleanly at departure.'
                END,
                v_as_of
              );

              v_write_off_count := v_write_off_count + 1;
              v_write_offs_recorded := v_write_offs_recorded || jsonb_build_array(
                jsonb_build_object(
                  'group_id', v_grp.id,
                  'former_member_id', v_former_member_id,
                  'write_off_type', v_write_off_type,
                  'net_balance_at_departure', v_net_balance
                )
              );
            END IF;

            -- 1. Fund requests: remove pending requests (never added cash); anonymize historical reviewed requests
            DELETE FROM public.fund_requests
            WHERE group_id = v_grp.id AND member_id = v_deleted_uid AND status = 'pending';

            UPDATE public.fund_requests
            SET member_id = CASE WHEN member_id = v_deleted_uid THEN v_former_member_id ELSE member_id END,
                member_name = CASE WHEN member_id = v_deleted_uid THEN 'Former Member' ELSE member_name END,
                reviewed_by_admin_id = CASE WHEN reviewed_by_admin_id = v_deleted_uid THEN v_former_member_id ELSE reviewed_by_admin_id END,
                reviewed_by_admin_name = CASE WHEN reviewed_by_admin_id = v_deleted_uid THEN 'Former Member' ELSE reviewed_by_admin_name END
            WHERE group_id = v_grp.id
              AND (member_id = v_deleted_uid OR reviewed_by_admin_id = v_deleted_uid);

            -- 2. Contributions: PRESERVE confirmed cash & anonymize PII
            UPDATE public.contributions
            SET member_id = CASE WHEN member_id = v_deleted_uid THEN v_former_member_id ELSE member_id END,
                member_name = CASE WHEN member_id = v_deleted_uid THEN 'Former Member' ELSE member_name END,
                notes = CASE WHEN member_id = v_deleted_uid THEN NULL ELSE notes END,
                confirmed_by_admin_id = CASE WHEN confirmed_by_admin_id = v_deleted_uid THEN v_former_member_id ELSE confirmed_by_admin_id END,
                confirmed_by_admin_name = CASE WHEN confirmed_by_admin_id = v_deleted_uid THEN 'Former Member' ELSE confirmed_by_admin_name END
            WHERE group_id = v_grp.id
              AND (member_id = v_deleted_uid OR confirmed_by_admin_id = v_deleted_uid);

            -- 3. Fund adjustments: PRESERVE all cash & per-fund member adjustments & anonymize
            UPDATE public.fund_adjustments
            SET created_by_id = CASE WHEN created_by_id = v_deleted_uid THEN v_former_member_id ELSE created_by_id END,
                created_by_name = CASE WHEN created_by_id = v_deleted_uid THEN 'Former Member' ELSE created_by_name END,
                recipient_id = CASE WHEN recipient_id = v_deleted_uid THEN v_former_member_id ELSE recipient_id END,
                recipient_name = CASE WHEN recipient_id = v_deleted_uid THEN 'Former Member' ELSE recipient_name END,
                target_member_id = CASE WHEN target_member_id = v_deleted_uid THEN v_former_member_id ELSE target_member_id END,
                target_member_name = CASE WHEN target_member_id = v_deleted_uid THEN 'Former Member' ELSE target_member_name END
            WHERE group_id = v_grp.id
              AND (created_by_id = v_deleted_uid OR recipient_id = v_deleted_uid OR target_member_id = v_deleted_uid);

            -- 4. Group funds: REMOVE custom member_targets key (prevent customize_roomsplit_fund rejection) & anonymize audit fields
            UPDATE public.group_funds
            SET member_targets = member_targets - v_deleted_uid::TEXT,
                created_by_id = CASE WHEN created_by_id = v_deleted_uid THEN v_former_member_id ELSE created_by_id END,
                created_by_name = CASE WHEN created_by_id = v_deleted_uid THEN 'Former Member' ELSE created_by_name END,
                updated_by_id = CASE WHEN updated_by_id = v_deleted_uid THEN v_former_member_id ELSE updated_by_id END,
                updated_by_name = CASE WHEN updated_by_id = v_deleted_uid THEN 'Former Member' ELSE updated_by_name END
            WHERE group_id = v_grp.id
              AND (
                member_targets ? v_deleted_uid::TEXT
                OR created_by_id = v_deleted_uid
                OR updated_by_id = v_deleted_uid
              );

            -- 5. Personal loans & loan repayments:
            --    Reject pending repayments on X's loans, preserve confirmed repayments,
            --    write off any remaining open balance cleanly, and anonymize X.
            FOR v_loan_row IN
              SELECT *
              FROM public.personal_loans
              WHERE group_id = v_grp.id
                AND (borrower_id = v_deleted_uid OR lender_id = v_deleted_uid)
              FOR UPDATE
            LOOP
              UPDATE public.loan_repayments
              SET status = 'rejected',
                  remaining_after = v_loan_row.remaining_amount,
                  reviewed_at = NOW()
              WHERE loan_id = v_loan_row.id
                AND status = 'pending';

              IF v_loan_row.remaining_amount > 0 AND v_loan_row.status NOT IN ('settled', 'written_off') THEN
                INSERT INTO public.departed_member_write_offs (
                  group_id, former_member_id, display_name, write_off_type,
                  net_balance_at_departure, loan_write_off_amount,
                  affected_member_id, affected_member_name, departure_reason, notes, departed_at
                )
                VALUES (
                  v_grp.id,
                  v_former_member_id,
                  'Former Member',
                  CASE WHEN v_loan_row.borrower_id = v_deleted_uid THEN 'loan_uncollectible' ELSE 'loan_forfeited' END,
                  0,
                  v_loan_row.remaining_amount,
                  CASE WHEN v_loan_row.borrower_id = v_deleted_uid THEN v_loan_row.lender_id ELSE v_loan_row.borrower_id END,
                  CASE WHEN v_loan_row.borrower_id = v_deleted_uid THEN v_loan_row.lender_name ELSE v_loan_row.borrower_name END,
                  v_dep_reason,
                  'Personal loan (' || v_loan_row.description || ') written off upon account deletion.',
                  v_as_of
                );

                v_write_off_count := v_write_off_count + 1;
                v_write_offs_recorded := v_write_offs_recorded || jsonb_build_array(
                  jsonb_build_object(
                    'group_id', v_grp.id,
                    'former_member_id', v_former_member_id,
                    'write_off_type', CASE WHEN v_loan_row.borrower_id = v_deleted_uid THEN 'loan_uncollectible' ELSE 'loan_forfeited' END,
                    'loan_write_off_amount', v_loan_row.remaining_amount
                  )
                );

                UPDATE public.personal_loans
                SET written_off_amount = round(written_off_amount + remaining_amount, 2),
                    remaining_amount = 0,
                    status = 'written_off',
                    borrower_id = CASE WHEN borrower_id = v_deleted_uid THEN v_former_member_id ELSE borrower_id END,
                    borrower_name = CASE WHEN borrower_id = v_deleted_uid THEN 'Former Member' ELSE borrower_name END,
                    lender_id = CASE WHEN lender_id = v_deleted_uid THEN v_former_member_id ELSE lender_id END,
                    lender_name = CASE WHEN lender_id = v_deleted_uid THEN 'Former Member' ELSE lender_name END
                WHERE id = v_loan_row.id;
              ELSE
                UPDATE public.personal_loans
                SET borrower_id = CASE WHEN borrower_id = v_deleted_uid THEN v_former_member_id ELSE borrower_id END,
                    borrower_name = CASE WHEN borrower_id = v_deleted_uid THEN 'Former Member' ELSE borrower_name END,
                    lender_id = CASE WHEN lender_id = v_deleted_uid THEN v_former_member_id ELSE lender_id END,
                    lender_name = CASE WHEN lender_id = v_deleted_uid THEN 'Former Member' ELSE lender_name END
                WHERE id = v_loan_row.id;
              END IF;
            END LOOP;

            -- Anonymize v_deleted_uid when recorded as affected counterparty in existing write-off records
            -- (covers both earlier iterations in the same lifecycle run and prior lifecycle runs)
            UPDATE public.departed_member_write_offs
            SET affected_member_id = v_former_member_id,
                affected_member_name = 'Former Member'
            WHERE group_id = v_grp.id
              AND affected_member_id = v_deleted_uid;

            UPDATE public.loan_repayments
            SET submitted_by_id = CASE WHEN submitted_by_id = v_deleted_uid THEN v_former_member_id ELSE submitted_by_id END,
                confirmed_by_id = CASE WHEN confirmed_by_id = v_deleted_uid THEN v_former_member_id ELSE confirmed_by_id END,
                reviewed_by_id = CASE WHEN reviewed_by_id = v_deleted_uid THEN v_former_member_id ELSE reviewed_by_id END
            WHERE group_id = v_grp.id
              AND (submitted_by_id = v_deleted_uid OR confirmed_by_id = v_deleted_uid OR reviewed_by_id = v_deleted_uid);

            -- 6. Settlement transfers: PRESERVE completed peer settlements & anonymize IDs
            UPDATE public.settlement_transfers
            SET from_member_id = CASE WHEN from_member_id = v_deleted_uid THEN v_former_member_id ELSE from_member_id END,
                to_member_id = CASE WHEN to_member_id = v_deleted_uid THEN v_former_member_id ELSE to_member_id END,
                recorded_by_id = CASE WHEN recorded_by_id = v_deleted_uid THEN v_former_member_id ELSE recorded_by_id END
            WHERE group_id = v_grp.id
              AND (from_member_id = v_deleted_uid OR to_member_id = v_deleted_uid OR recorded_by_id = v_deleted_uid);

            -- 7. Expenses: PRESERVE exact amounts, fund amounts, shares, and personal allocations; anonymize IDs & names
            FOR v_exp_row IN
              SELECT *
              FROM public.expenses
              WHERE group_id = v_grp.id
                AND (
                  v_deleted_uid = ANY(shared_member_ids)
                  OR personal_payer_id = v_deleted_uid
                  OR purchaser_id = v_deleted_uid
                  OR created_by_member_id = v_deleted_uid
                  OR EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(coalesce(personal_allocations, '[]'::jsonb)) elem
                    WHERE elem->>'memberId' = v_deleted_uid::TEXT
                  )
                )
              FOR UPDATE
            LOOP
              v_new_shared := ARRAY[]::UUID[];
              FOREACH v_sid IN ARRAY coalesce(v_exp_row.shared_member_ids, ARRAY[]::UUID[])
              LOOP
                IF v_sid = v_deleted_uid THEN
                  IF NOT (v_former_member_id = ANY(v_new_shared)) THEN
                    v_new_shared := array_append(v_new_shared, v_former_member_id);
                  END IF;
                ELSE
                  IF NOT (v_sid = ANY(v_new_shared)) THEN
                    v_new_shared := array_append(v_new_shared, v_sid);
                  END IF;
                END IF;
              END LOOP;

              v_new_allocs := '[]'::jsonb;
              v_first_payer_id := NULL;
              v_payer_names := '';

              IF v_exp_row.personal_allocations IS NOT NULL
                 AND jsonb_typeof(v_exp_row.personal_allocations) = 'array'
                 AND jsonb_array_length(v_exp_row.personal_allocations) > 0 THEN
                FOR v_alloc IN SELECT * FROM jsonb_array_elements(v_exp_row.personal_allocations)
                LOOP
                  v_alloc_amt := round(coalesce((v_alloc->>'amount')::NUMERIC, 0), 2);
                  IF v_alloc_amt <= 0 THEN
                    CONTINUE;
                  END IF;
                  IF v_alloc->>'memberId' = v_deleted_uid::TEXT THEN
                    v_new_allocs := v_new_allocs || jsonb_build_array(
                      jsonb_build_object(
                        'memberId', v_former_member_id,
                        'memberName', 'Former Member',
                        'amount', v_alloc_amt
                      )
                    );
                    v_first_payer_id := coalesce(v_first_payer_id, v_former_member_id);
                    v_payer_names := CASE WHEN v_payer_names = '' THEN 'Former Member' ELSE v_payer_names || ', Former Member' END;
                  ELSE
                    v_new_allocs := v_new_allocs || jsonb_build_array(v_alloc);
                    v_first_payer_id := coalesce(v_first_payer_id, (v_alloc->>'memberId')::UUID);
                    v_payer_names := CASE WHEN v_payer_names = '' THEN v_alloc->>'memberName' ELSE v_payer_names || ', ' || (v_alloc->>'memberName') END;
                  END IF;
                END LOOP;
              ELSE
                v_first_payer_id := CASE WHEN v_exp_row.personal_payer_id = v_deleted_uid THEN v_former_member_id ELSE v_exp_row.personal_payer_id END;
                v_payer_names := CASE WHEN v_exp_row.personal_payer_id = v_deleted_uid THEN 'Former Member' ELSE coalesce(v_exp_row.personal_payer_name, '') END;
              END IF;

              UPDATE public.expenses
              SET shared_member_ids = v_new_shared,
                  personal_payer_id = v_first_payer_id,
                  personal_payer_name = nullif(v_payer_names, ''),
                  personal_allocations = v_new_allocs,
                  purchaser_id = CASE WHEN purchaser_id = v_deleted_uid THEN v_former_member_id ELSE purchaser_id END,
                  purchaser_name = CASE WHEN purchaser_id = v_deleted_uid THEN 'Former Member' ELSE purchaser_name END,
                  created_by_member_id = CASE WHEN created_by_member_id = v_deleted_uid THEN v_former_member_id ELSE created_by_member_id END,
                  created_by_name = CASE WHEN created_by_member_id = v_deleted_uid THEN 'Former Member' ELSE created_by_name END
              WHERE id = v_exp_row.id;
            END LOOP;

            -- 8. Activities: scrub departed user's name to 'Former Member' while keeping financial audit rows intact
            IF nullif(trim(coalesce(v_orig_display_name, '')), '') IS NOT NULL THEN
              UPDATE public.activities
              SET actor_name = CASE WHEN actor_name = v_orig_display_name THEN 'Former Member' ELSE actor_name END,
                  target_name = CASE WHEN target_name = v_orig_display_name THEN 'Former Member' ELSE target_name END,
                  description = replace(description, v_orig_display_name, 'Former Member')
              WHERE group_id = v_grp.id
                AND (
                  actor_name = v_orig_display_name
                  OR target_name = v_orig_display_name
                  OR description LIKE '%' || v_orig_display_name || '%'
                );
            END IF;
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
    'write_offs_recorded', v_write_offs_recorded,
    'auth_user_ids_to_delete', to_jsonb(coalesce(v_all_deleted_user_ids, ARRAY[]::UUID[])),
    'counts', jsonb_build_object(
      'expired_accounts', v_expired_count,
      'inactive_accounts', v_inactive_user_count,
      'ownership_transfers', v_transfer_count,
      'membership_removals', v_removal_count,
      'groups_deleted', v_deleted_group_count,
      'inactive_groups_deleted', v_inactive_group_count,
      'logged_out_users', v_logged_out_count,
      'groups_preserved', v_preserved_group_count,
      'write_offs_recorded', v_write_off_count
    )
  );

  INSERT INTO public.lifecycle_cleanup_runs (as_of_date, dry_run, summary)
  VALUES (v_as_of, v_dry_run, v_summary);

  RETURN v_summary;
END;
$$;

-- 6. Strict Least-Privilege Permissions
REVOKE ALL ON FUNCTION
  public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),
  public.delete_roomsplit_expense(UUID),
  public.submit_roomsplit_loan_repayment(UUID, NUMERIC, DATE, TEXT),
  public.review_roomsplit_loan_repayment(UUID, TEXT)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
  public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),
  public.delete_roomsplit_expense(UUID),
  public.submit_roomsplit_loan_repayment(UUID, NUMERIC, DATE, TEXT),
  public.review_roomsplit_loan_repayment(UUID, TEXT)
TO authenticated;

REVOKE ALL ON FUNCTION
  public.process_roomsplit_account_lifecycle(BOOLEAN, DATE)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.process_roomsplit_account_lifecycle(BOOLEAN, DATE) TO service_role;

COMMIT;
