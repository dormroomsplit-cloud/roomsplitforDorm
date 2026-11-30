-- ============================================================================
-- Migration 007: Group Fund Adjustments (Add / Deduct) & Money Returns
-- Non-destructive migration: preserves all existing groups, contributions & data
-- ============================================================================

-- 1. Create fund_adjustments table to record pool additions, deductions & returns
-- as immutable separate transactions (never modifying old expense records).
CREATE TABLE IF NOT EXISTS public.fund_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('add', 'deduct', 'return')),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0 AND amount <= 1000000000),
  reason TEXT NOT NULL CHECK (char_length(trim(reason)) >= 1 AND char_length(reason) <= 200),
  adjustment_date DATE NOT NULL DEFAULT CURRENT_DATE,
  created_by_id UUID NOT NULL,
  created_by_name TEXT NOT NULL,
  recipient_id UUID,
  recipient_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fund_adjustments_return_recipient_chk CHECK (
    (adjustment_type = 'return' AND recipient_id IS NOT NULL AND recipient_name IS NOT NULL)
    OR (adjustment_type IN ('add', 'deduct') AND recipient_id IS NULL)
  )
);

-- Preserve historical fund adjustment records if an expired account is removed
DO $$
DECLARE
  v_fk RECORD;
BEGIN
  FOR v_fk IN
    SELECT c.conname
    FROM pg_constraint c
    WHERE c.contype = 'f'
      AND c.confrelid = 'auth.users'::regclass
      AND c.conrelid = 'public.fund_adjustments'::regclass
  LOOP
    EXECUTE format('ALTER TABLE public.fund_adjustments DROP CONSTRAINT IF EXISTS %I', v_fk.conname);
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS idx_fund_adjustments_group_created
  ON public.fund_adjustments(group_id, created_at DESC);

ALTER TABLE public.fund_adjustments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Members read group fund adjustments" ON public.fund_adjustments;
CREATE POLICY "Members read group fund adjustments"
  ON public.fund_adjustments FOR SELECT
  USING (public.is_group_member(group_id));

GRANT SELECT ON public.fund_adjustments TO authenticated;

-- 2. Non-destructively expand activities.type CHECK constraint to include 'fund_adjustment'
DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT DISTINCT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a
      ON a.attrelid = c.conrelid
     AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = 'public.activities'::regclass
      AND c.contype = 'c'
      AND NOT a.attisdropped
      AND (a.attname = 'type' OR c.conname = 'activities_type_check')
  LOOP
    EXECUTE format('ALTER TABLE public.activities DROP CONSTRAINT %I', v_con.conname);
  END LOOP;

  ALTER TABLE public.activities
    ADD CONSTRAINT activities_type_check
    CHECK (type IN ('contribution', 'fund_adjustment', 'shared_expense', 'personal_loan', 'loan_repayment', 'settlement'));
END $$;

-- 3. Extend database-level future-date trigger to fund_adjustments
CREATE OR REPLACE FUNCTION public.enforce_not_future_transaction_date()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_TABLE_NAME = 'expenses' THEN
    IF NEW.expense_date IS NOT NULL AND NEW.expense_date > CURRENT_DATE THEN
      RAISE EXCEPTION 'Future dates are not allowed for expenses.';
    END IF;
  ELSIF TG_TABLE_NAME = 'personal_loans' THEN
    IF NEW.loan_date IS NOT NULL AND NEW.loan_date > CURRENT_DATE THEN
      RAISE EXCEPTION 'Future dates are not allowed for loans.';
    END IF;
  ELSIF TG_TABLE_NAME = 'loan_repayments' THEN
    IF NEW.repayment_date IS NOT NULL AND NEW.repayment_date > CURRENT_DATE THEN
      RAISE EXCEPTION 'Future dates are not allowed for loan repayments.';
    END IF;
  ELSIF TG_TABLE_NAME = 'fund_adjustments' THEN
    IF NEW.adjustment_date IS NOT NULL AND NEW.adjustment_date > CURRENT_DATE THEN
      RAISE EXCEPTION 'Future dates are not allowed for fund adjustments.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_fund_adjustments_not_future_date ON public.fund_adjustments;
CREATE TRIGGER trg_fund_adjustments_not_future_date
  BEFORE INSERT OR UPDATE OF adjustment_date ON public.fund_adjustments
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_not_future_transaction_date();

-- 4. Authoritative Group Fund Balance Helper (shared across expenses & fund adjustments)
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

  RETURN round(coalesce(v_initial, 0) + v_collected + v_added - v_spent - v_deducted - v_returned, 2);
END;
$$;

-- 5. Update expense RPCs so available group fund reflects fund additions, deductions, and returns
CREATE OR REPLACE FUNCTION public.create_roomsplit_expense(
  p_group_id UUID,
  p_amount NUMERIC,
  p_description TEXT,
  p_expense_date DATE,
  p_shared_member_ids UUID[],
  p_payment_source TEXT,
  p_paid_from_group_fund NUMERIC,
  p_personal_payer_id UUID DEFAULT NULL,
  p_paid_personally NUMERIC DEFAULT 0,
  p_purchaser_id UUID DEFAULT NULL,
  p_personal_allocations JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_group public.groups%ROWTYPE;
  v_creator public.group_members%ROWTYPE;
  v_purchaser public.group_members%ROWTYPE;
  v_payer public.group_members%ROWTYPE;
  v_amount NUMERIC(14,2) := round(coalesce(p_amount, 0), 2);
  v_from_fund NUMERIC(14,2) := round(coalesce(p_paid_from_group_fund, 0), 2);
  v_personal NUMERIC(14,2) := round(coalesce(p_paid_personally, 0), 2);
  v_desc TEXT := left(regexp_replace(trim(coalesce(p_description, '')), '[<>]', '', 'g'), 200);
  v_tx_date DATE := coalesce(p_expense_date, CURRENT_DATE);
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
  v_act_desc TEXT;
BEGIN
  IF NOT public.is_group_member(p_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;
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

  IF EXISTS (
    SELECT 1 FROM unnest(v_unique_ids) AS sid
    WHERE NOT EXISTS (SELECT 1 FROM public.group_members WHERE group_id = p_group_id AND user_id = sid)
  ) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'All shared participants must belong to this group.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = p_group_id FOR UPDATE;
  SELECT * INTO v_creator FROM public.group_members WHERE group_id = p_group_id AND user_id = v_uid;

  SELECT * INTO v_purchaser
  FROM public.group_members
  WHERE group_id = p_group_id
    AND user_id = coalesce(p_purchaser_id, p_personal_payer_id, v_uid);
  IF v_purchaser.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Selected purchaser does not belong to this group.');
  END IF;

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
      EXCEPTION WHEN OTHERS THEN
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
      WHERE group_id = p_group_id AND user_id = v_alloc_member_id;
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
    WHERE group_id = p_group_id AND user_id = p_personal_payer_id;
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
    v_remaining_fund := public.get_roomsplit_available_fund(p_group_id);

    IF v_from_fund > v_remaining_fund + 0.01 THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'message', 'Insufficient group funds: Remaining fund is only ' || greatest(0, v_remaining_fund)::TEXT || ' ' || v_group.currency || '.'
      );
    END IF;
  END IF;

  INSERT INTO public.expenses (
    group_id, amount, description, expense_date, shared_member_ids, payment_source,
    paid_from_group_fund, purchaser_id, purchaser_name,
    personal_payer_id, personal_payer_name, personal_allocations, paid_personally,
    created_by_member_id, created_by_name
  )
  VALUES (
    p_group_id, v_amount, v_desc, v_tx_date, v_unique_ids, v_derived_source,
    v_from_fund, v_purchaser.user_id, v_purchaser.display_name,
    v_first_payer_id, nullif(v_payer_names, ''), v_normalized_allocs, v_personal_sum,
    v_creator.user_id, v_creator.display_name
  );

  v_act_desc := 'Purchaser: ' || v_purchaser.display_name || ' · Paid: ' ||
    CASE
      WHEN v_from_fund > 0 AND v_personal_sum > 0 THEN 'Group Fund ' || v_from_fund::TEXT || ' + ' || v_payers_summary
      WHEN v_from_fund > 0 THEN 'Group Fund ' || v_from_fund::TEXT || ' ' || v_group.currency
      ELSE v_payers_summary
    END;

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, activity_date)
  VALUES (
    p_group_id,
    'shared_expense',
    v_desc,
    v_act_desc,
    v_amount,
    v_purchaser.display_name,
    v_tx_date::TEXT
  );

  RETURN jsonb_build_object('success', TRUE, 'message', 'Saved: ' || v_desc || ' (' || v_amount::TEXT || ' ' || v_group.currency || ')');
END;
$$;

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
  p_personal_allocations JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_exp public.expenses%ROWTYPE;
  v_group public.groups%ROWTYPE;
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
  v_act_desc TEXT;
BEGIN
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

  IF EXISTS (
    SELECT 1 FROM unnest(v_unique_ids) AS sid
    WHERE NOT EXISTS (SELECT 1 FROM public.group_members WHERE group_id = v_exp.group_id AND user_id = sid)
  ) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'All shared participants must belong to this group.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = v_exp.group_id FOR UPDATE;
  SELECT * INTO v_actor FROM public.group_members WHERE group_id = v_exp.group_id AND user_id = v_uid;

  SELECT * INTO v_purchaser
  FROM public.group_members
  WHERE group_id = v_exp.group_id
    AND user_id = coalesce(p_purchaser_id, p_personal_payer_id, v_exp.purchaser_id, v_uid);
  IF v_purchaser.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Selected purchaser does not belong to this group.');
  END IF;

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
      EXCEPTION WHEN OTHERS THEN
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
    v_remaining_fund := public.get_roomsplit_available_fund(v_exp.group_id) + coalesce(v_exp.paid_from_group_fund, 0);

    IF v_from_fund > v_remaining_fund + 0.01 THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'message', 'Insufficient group funds: Remaining fund is only ' || greatest(0, v_remaining_fund)::TEXT || ' ' || v_group.currency || '.'
      );
    END IF;
  END IF;

  UPDATE public.expenses
  SET amount = v_amount,
      description = v_desc,
      expense_date = v_tx_date,
      shared_member_ids = v_unique_ids,
      payment_source = v_derived_source,
      paid_from_group_fund = v_from_fund,
      purchaser_id = v_purchaser.user_id,
      purchaser_name = v_purchaser.display_name,
      personal_payer_id = v_first_payer_id,
      personal_payer_name = nullif(v_payer_names, ''),
      personal_allocations = v_normalized_allocs,
      paid_personally = v_personal_sum
  WHERE id = p_expense_id;

  v_act_desc := 'Updated (was ' || v_exp.amount::TEXT || ' ' || v_group.currency || ') · Purchaser: ' || v_purchaser.display_name || ' · Paid: ' ||
    CASE
      WHEN v_from_fund > 0 AND v_personal_sum > 0 THEN 'Group Fund ' || v_from_fund::TEXT || ' + ' || v_payers_summary
      WHEN v_from_fund > 0 THEN 'Group Fund ' || v_from_fund::TEXT || ' ' || v_group.currency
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

-- 6. Group Fund Adjustments (Add / Deduct by Admin or Co-Admin) & Money Return (Main Admin ONLY)
CREATE OR REPLACE FUNCTION public.create_roomsplit_fund_adjustment(
  p_group_id UUID,
  p_adjustment_type TEXT,
  p_amount NUMERIC,
  p_reason TEXT,
  p_recipient_id UUID DEFAULT NULL,
  p_adjustment_date DATE DEFAULT CURRENT_DATE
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
  v_recipient public.group_members%ROWTYPE;
  v_amount NUMERIC(14,2) := round(coalesce(p_amount, 0), 2);
  v_reason TEXT := left(regexp_replace(trim(coalesce(p_reason, '')), '[<>]', '', 'g'), 200);
  v_tx_date DATE := coalesce(p_adjustment_date, CURRENT_DATE);
  v_available NUMERIC(14,2);
  v_adj_id UUID;
  v_act_title TEXT;
  v_act_desc TEXT;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF p_adjustment_type NOT IN ('add', 'deduct', 'return') THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid fund adjustment type.');
  END IF;

  IF NOT public.is_group_member(p_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = p_group_id FOR UPDATE;
  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Group not found.');
  END IF;

  SELECT * INTO v_actor
  FROM public.group_members
  WHERE group_id = p_group_id AND user_id = v_uid;

  IF p_adjustment_type = 'return' THEN
    IF v_actor.id IS NULL OR v_actor.role <> 'main_admin' OR v_group.main_admin_id <> v_uid THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only the Main Admin can return money from the group fund.');
    END IF;
  ELSE
    IF v_actor.id IS NULL OR v_actor.role NOT IN ('main_admin', 'co_admin') THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only Main Admin or Co-Admin can add or deduct fund money.');
    END IF;
  END IF;

  IF v_amount <= 0 OR v_amount > 1000000000 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Adjustment amount must be greater than zero.');
  END IF;

  IF char_length(v_reason) < 1 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please provide a reason for this fund transaction.');
  END IF;

  IF v_tx_date > CURRENT_DATE THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Future dates are not allowed. Please select today or a past date.');
  END IF;

  IF p_adjustment_type = 'return' THEN
    IF p_recipient_id IS NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Please select the member receiving the returned money.');
    END IF;
    SELECT * INTO v_recipient
    FROM public.group_members
    WHERE group_id = p_group_id AND user_id = p_recipient_id;
    IF v_recipient.id IS NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Selected recipient does not belong to this group.');
    END IF;
  END IF;

  IF p_adjustment_type IN ('deduct', 'return') THEN
    v_available := public.get_roomsplit_available_fund(p_group_id);
    IF v_amount > v_available + 0.01 THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'message', 'Insufficient group fund balance: Available balance is only ' || greatest(0, v_available)::TEXT || ' ' || v_group.currency || '.'
      );
    END IF;
  END IF;

  INSERT INTO public.fund_adjustments (
    group_id, adjustment_type, amount, reason, adjustment_date,
    created_by_id, created_by_name, recipient_id, recipient_name
  )
  VALUES (
    p_group_id,
    p_adjustment_type,
    v_amount,
    v_reason,
    v_tx_date,
    v_actor.user_id,
    v_actor.display_name,
    CASE WHEN p_adjustment_type = 'return' THEN v_recipient.user_id ELSE NULL END,
    CASE WHEN p_adjustment_type = 'return' THEN v_recipient.display_name ELSE NULL END
  )
  RETURNING id INTO v_adj_id;

  IF p_adjustment_type = 'add' THEN
    v_act_title := 'Fund Money Added';
    v_act_desc := 'Added +' || v_amount::TEXT || ' ' || v_group.currency || ' to fund · Reason: ' || v_reason;
  ELSIF p_adjustment_type = 'deduct' THEN
    v_act_title := 'Fund Money Deducted';
    v_act_desc := 'Deducted -' || v_amount::TEXT || ' ' || v_group.currency || ' from fund · Reason: ' || v_reason;
  ELSE
    v_act_title := 'Fund Money Returned';
    v_act_desc := 'Returned ' || v_amount::TEXT || ' ' || v_group.currency || ' to ' || v_recipient.display_name || ' · Reason: ' || v_reason;
  END IF;

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
  VALUES (
    p_group_id,
    'fund_adjustment',
    v_act_title,
    v_act_desc,
    v_amount,
    v_actor.display_name,
    CASE WHEN p_adjustment_type = 'return' THEN v_recipient.display_name ELSE NULL END,
    v_tx_date::TEXT
  );

  RETURN jsonb_build_object(
    'success', TRUE,
    'adjustment_id', v_adj_id,
    'available_fund', public.get_roomsplit_available_fund(p_group_id),
    'message', CASE
      WHEN p_adjustment_type = 'add' THEN 'Added ' || v_amount::TEXT || ' ' || v_group.currency || ' to group fund.'
      WHEN p_adjustment_type = 'deduct' THEN 'Deducted ' || v_amount::TEXT || ' ' || v_group.currency || ' from group fund.'
      ELSE 'Returned ' || v_amount::TEXT || ' ' || v_group.currency || ' to ' || v_recipient.display_name || '.'
    END
  );
END;
$$;

REVOKE ALL ON FUNCTION
  public.enforce_not_future_transaction_date()
FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION
  public.get_roomsplit_available_fund(UUID),
  public.create_roomsplit_fund_adjustment(UUID, TEXT, NUMERIC, TEXT, UUID, DATE),
  public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB),
  public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
  public.get_roomsplit_available_fund(UUID),
  public.create_roomsplit_fund_adjustment(UUID, TEXT, NUMERIC, TEXT, UUID, DATE),
  public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB),
  public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB)
TO authenticated;

GRANT EXECUTE ON FUNCTION public.get_roomsplit_available_fund(UUID) TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1
       FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename = 'fund_adjustments'
     ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.fund_adjustments;
  END IF;
END $$;
