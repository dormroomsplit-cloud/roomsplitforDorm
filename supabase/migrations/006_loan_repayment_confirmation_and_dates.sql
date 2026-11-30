-- ============================================================================
-- Migration 006: Loan Repayment Confirmation & Transaction Date Validation
-- Non-destructive migration: preserves all existing loans, repayments & history
-- ============================================================================

-- 1. Non-destructively extend loan_repayments with confirmation workflow fields.
-- Existing rows automatically default to 'confirmed' so historical balances stay intact.
ALTER TABLE public.loan_repayments
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'confirmed'
    CHECK (status IN ('pending', 'confirmed', 'rejected')),
  ADD COLUMN IF NOT EXISTS submitted_by_id UUID REFERENCES auth.users(id),
  ADD COLUMN IF NOT EXISTS reviewed_by_id UUID REFERENCES auth.users(id),
  ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;

ALTER TABLE public.loan_repayments
  ALTER COLUMN confirmed_by_id DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_loan_repayments_loan_status
  ON public.loan_repayments(loan_id, status);

-- 2. Database-level trigger preventing future dates on expenses, loans, and repayments
-- (Trigger is used because PostgreSQL CHECK constraints cannot reference STABLE CURRENT_DATE.)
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
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_expenses_not_future_date ON public.expenses;
CREATE TRIGGER trg_expenses_not_future_date
  BEFORE INSERT OR UPDATE OF expense_date ON public.expenses
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_not_future_transaction_date();

DROP TRIGGER IF EXISTS trg_personal_loans_not_future_date ON public.personal_loans;
CREATE TRIGGER trg_personal_loans_not_future_date
  BEFORE INSERT OR UPDATE OF loan_date ON public.personal_loans
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_not_future_transaction_date();

DROP TRIGGER IF EXISTS trg_loan_repayments_not_future_date ON public.loan_repayments;
CREATE TRIGGER trg_loan_repayments_not_future_date
  BEFORE INSERT OR UPDATE OF repayment_date ON public.loan_repayments
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_not_future_transaction_date();

-- 3. Update create_roomsplit_expense & update_roomsplit_expense to validate non-future date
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
  v_total_collected NUMERIC(14,2);
  v_total_spent_fund NUMERIC(14,2);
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
    SELECT coalesce(sum(confirmed_amount), 0) INTO v_total_collected FROM public.contributions WHERE group_id = p_group_id;
    SELECT coalesce(sum(paid_from_group_fund), 0) INTO v_total_spent_fund FROM public.expenses WHERE group_id = p_group_id;
    v_remaining_fund := coalesce(v_group.initial_fund, 0) + v_total_collected - v_total_spent_fund;

    IF v_from_fund > v_remaining_fund + 0.01 THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'message', 'Insufficient group funds: Remaining fund is only ' || v_remaining_fund::TEXT || ' ' || v_group.currency || '.'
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
  v_total_collected NUMERIC(14,2);
  v_total_spent_fund NUMERIC(14,2);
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
    SELECT coalesce(sum(confirmed_amount), 0) INTO v_total_collected FROM public.contributions WHERE group_id = v_exp.group_id;
    SELECT coalesce(sum(paid_from_group_fund), 0) INTO v_total_spent_fund FROM public.expenses WHERE group_id = v_exp.group_id;
    v_remaining_fund := coalesce(v_group.initial_fund, 0) + v_total_collected - (v_total_spent_fund - coalesce(v_exp.paid_from_group_fund, 0));

    IF v_from_fund > v_remaining_fund + 0.01 THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'message', 'Insufficient group funds: Remaining fund is only ' || v_remaining_fund::TEXT || ' ' || v_group.currency || '.'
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

-- 4. Update create_roomsplit_loan to validate non-future date
CREATE OR REPLACE FUNCTION public.create_roomsplit_loan(
  p_group_id UUID,
  p_borrower_id UUID,
  p_lender_id UUID,
  p_amount NUMERIC,
  p_description TEXT,
  p_loan_date DATE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_group public.groups%ROWTYPE;
  v_borrower public.group_members%ROWTYPE;
  v_lender public.group_members%ROWTYPE;
  v_amount NUMERIC(14,2) := round(coalesce(p_amount, 0), 2);
  v_desc TEXT := left(regexp_replace(trim(coalesce(p_description, '')), '[<>]', '', 'g'), 200);
  v_tx_date DATE := coalesce(p_loan_date, CURRENT_DATE);
BEGIN
  IF NOT public.is_group_member(p_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;
  IF NOT (public.is_group_admin_or_co_admin(p_group_id) OR v_uid IN (p_borrower_id, p_lender_id)) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Members can only record personal loans that involve themselves.');
  END IF;
  IF v_tx_date > CURRENT_DATE THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Future dates are not allowed. Please select today or a past date.');
  END IF;
  IF p_borrower_id = p_lender_id THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Borrower and lender must be different roommates.');
  END IF;
  IF v_amount <= 0 OR v_amount > 1000000000 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Loan amount must be greater than zero.');
  END IF;
  IF char_length(v_desc) < 1 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please provide a reason or item description.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = p_group_id;
  SELECT * INTO v_borrower FROM public.group_members WHERE group_id = p_group_id AND user_id = p_borrower_id;
  IF v_borrower.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Both borrower and lender must belong to this group.');
  END IF;
  SELECT * INTO v_lender FROM public.group_members WHERE group_id = p_group_id AND user_id = p_lender_id;
  IF v_lender.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Both borrower and lender must belong to this group.');
  END IF;

  INSERT INTO public.personal_loans (
    group_id, borrower_id, borrower_name, lender_id, lender_name,
    original_amount, remaining_amount, description, loan_date, status
  )
  VALUES (
    p_group_id, v_borrower.user_id, v_borrower.display_name, v_lender.user_id, v_lender.display_name,
    v_amount, v_amount, v_desc, v_tx_date, 'active'
  );

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
  VALUES (
    p_group_id,
    'personal_loan',
    'Personal Loan',
    v_borrower.display_name || ' borrowed ' || v_amount::TEXT || ' ' || v_group.currency || ' from ' || v_lender.display_name || ': ' || v_desc,
    v_amount,
    v_lender.display_name,
    v_borrower.display_name,
    v_tx_date::TEXT
  );

  RETURN jsonb_build_object('success', TRUE, 'message', 'Recorded ' || v_amount::TEXT || ' ' || v_group.currency || ' loan (' || v_lender.display_name || ' → ' || v_borrower.display_name || ').');
END;
$$;

-- 5. Borrower submits a pending loan repayment (does NOT reduce loan balance yet)
CREATE OR REPLACE FUNCTION public.submit_roomsplit_loan_repayment(
  p_loan_id UUID,
  p_amount NUMERIC,
  p_repayment_date DATE,
  p_note TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_loan public.personal_loans%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_repay NUMERIC(14,2) := round(coalesce(p_amount, 0), 2);
  v_tx_date DATE := coalesce(p_repayment_date, CURRENT_DATE);
  v_pending_sum NUMERIC(14,2) := 0;
  v_available NUMERIC(14,2) := 0;
  v_note TEXT := coalesce(nullif(left(regexp_replace(trim(coalesce(p_note, '')), '[<>]', '', 'g'), 200), ''), 'Cash repayment');
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  SELECT * INTO v_loan FROM public.personal_loans WHERE id = p_loan_id FOR UPDATE;
  IF v_loan.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Loan contract not found.');
  END IF;

  IF NOT public.is_group_member(v_loan.group_id) OR v_uid <> v_loan.borrower_id THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Only the borrower can submit a repayment for this loan.');
  END IF;

  IF v_loan.status = 'settled' OR v_loan.remaining_amount <= 0 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This loan has already been fully settled.');
  END IF;

  IF v_tx_date > CURRENT_DATE THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Future dates are not allowed. Please select today or a past date.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = v_loan.group_id;
  SELECT coalesce(sum(amount), 0)
  INTO v_pending_sum
  FROM public.loan_repayments
  WHERE loan_id = p_loan_id AND status = 'pending';

  v_available := greatest(0, round(v_loan.remaining_amount - v_pending_sum, 2));

  IF v_available <= 0 THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'All remaining loan balance is already covered by pending repayments awaiting confirmation.'
    );
  END IF;

  IF v_repay <= 0 OR v_repay > v_available + 0.005 THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Repayment amount is invalid or exceeds available balance (' || v_available::TEXT || ' ' || v_group.currency || ').'
    );
  END IF;

  INSERT INTO public.loan_repayments (
    loan_id, group_id, amount, repayment_date, note, remaining_after, status, submitted_by_id, confirmed_by_id
  )
  VALUES (
    v_loan.id, v_loan.group_id, v_repay, v_tx_date, v_note, v_loan.remaining_amount, 'pending', v_uid, NULL
  );

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
  VALUES (
    v_loan.group_id,
    'loan_repayment',
    'Loan Repayment Submitted (Pending)',
    v_loan.borrower_name || ' submitted ' || v_repay::TEXT || ' ' || v_group.currency || ' repayment to ' || v_loan.lender_name || ' (awaiting lender confirmation)',
    v_repay,
    v_loan.borrower_name,
    v_loan.lender_name,
    v_tx_date::TEXT
  );

  RETURN jsonb_build_object(
    'success', TRUE,
    'message', 'Submitted repayment of ' || v_repay::TEXT || ' ' || v_group.currency || ' (Pending confirmation from ' || v_loan.lender_name || ').'
  );
END;
$$;

-- 6. Original Lender ONLY confirms or rejects a pending repayment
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
  v_uid UUID := auth.uid();
  v_rep public.loan_repayments%ROWTYPE;
  v_loan public.personal_loans%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_new_remaining NUMERIC(14,2);
  v_is_settled BOOLEAN;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF p_decision NOT IN ('confirmed', 'rejected') THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid decision.');
  END IF;

  SELECT * INTO v_rep FROM public.loan_repayments WHERE id = p_repayment_id FOR UPDATE;
  IF v_rep.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Repayment record not found.');
  END IF;

  SELECT * INTO v_loan FROM public.personal_loans WHERE id = v_rep.loan_id FOR UPDATE;
  IF v_loan.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Loan contract not found.');
  END IF;

  -- STRICT RULE: Only the original lender can confirm or reject a repayment
  IF NOT public.is_group_member(v_loan.group_id) OR v_uid <> v_loan.lender_id THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only the original lender can confirm or reject this repayment.');
  END IF;

  IF v_rep.status <> 'pending' THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This repayment has already been reviewed.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = v_loan.group_id;

  IF p_decision = 'confirmed' THEN
    IF v_loan.status = 'settled' OR v_loan.remaining_amount <= 0 THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'This loan has already been fully settled.');
    END IF;
    IF v_rep.amount > v_loan.remaining_amount + 0.005 THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Repayment amount exceeds remaining loan balance.');
    END IF;

    v_new_remaining := greatest(0, round(v_loan.remaining_amount - v_rep.amount, 2));
    IF v_new_remaining < 0.01 THEN
      v_new_remaining := 0;
    END IF;
    v_is_settled := (v_new_remaining = 0);

    UPDATE public.loan_repayments
    SET status = 'confirmed',
        remaining_after = v_new_remaining,
        confirmed_by_id = v_uid,
        reviewed_by_id = v_uid,
        reviewed_at = NOW()
    WHERE id = v_rep.id;

    UPDATE public.personal_loans
    SET remaining_amount = v_new_remaining,
        status = CASE WHEN v_is_settled THEN 'settled' ELSE 'partially_repaid' END
    WHERE id = v_loan.id;

    INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
    VALUES (
      v_loan.group_id,
      'loan_repayment',
      CASE WHEN v_is_settled THEN 'Personal Loan Fully Settled' ELSE 'Loan Repayment Confirmed' END,
      v_loan.lender_name || ' confirmed ' || v_rep.amount::TEXT || ' ' || v_group.currency || ' repayment from ' || v_loan.borrower_name,
      v_rep.amount,
      v_loan.lender_name,
      v_loan.borrower_name,
      v_rep.repayment_date::TEXT
    );

    RETURN jsonb_build_object(
      'success', TRUE,
      'message', CASE
        WHEN v_is_settled THEN 'Confirmed ' || v_rep.amount::TEXT || ' ' || v_group.currency || ' repayment — loan fully settled!'
        ELSE 'Confirmed ' || v_rep.amount::TEXT || ' ' || v_group.currency || ' repayment.'
      END
    );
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
      v_loan.lender_name || ' rejected ' || v_rep.amount::TEXT || ' ' || v_group.currency || ' repayment attempt from ' || v_loan.borrower_name,
      v_rep.amount,
      v_loan.lender_name,
      v_loan.borrower_name,
      v_rep.repayment_date::TEXT
    );

    RETURN jsonb_build_object(
      'success', TRUE,
      'message', 'Rejected repayment attempt of ' || v_rep.amount::TEXT || ' ' || v_group.currency || '.'
    );
  END IF;
END;
$$;

-- 7. Update direct record_roomsplit_loan_repayment to enforce lender-only & non-future date
CREATE OR REPLACE FUNCTION public.record_roomsplit_loan_repayment(
  p_loan_id UUID,
  p_amount NUMERIC,
  p_repayment_date DATE,
  p_note TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_loan public.personal_loans%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_repay NUMERIC(14,2) := round(coalesce(p_amount, 0), 2);
  v_tx_date DATE := coalesce(p_repayment_date, CURRENT_DATE);
  v_new_remaining NUMERIC(14,2);
  v_is_settled BOOLEAN;
  v_note TEXT := coalesce(nullif(left(regexp_replace(trim(coalesce(p_note, '')), '[<>]', '', 'g'), 200), ''), 'Cash repayment');
BEGIN
  SELECT * INTO v_loan FROM public.personal_loans WHERE id = p_loan_id FOR UPDATE;
  IF v_loan.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Loan contract not found.');
  END IF;

  IF NOT public.is_group_member(v_loan.group_id) OR v_uid <> v_loan.lender_id THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Only the original lender can confirm a loan repayment.');
  END IF;
  IF v_loan.status = 'settled' OR v_loan.remaining_amount <= 0 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This loan has already been fully settled.');
  END IF;
  IF v_tx_date > CURRENT_DATE THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Future dates are not allowed. Please select today or a past date.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = v_loan.group_id;
  IF v_repay <= 0 OR v_repay > v_loan.remaining_amount + 0.005 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid repayment amount or exceeds remaining debt.');
  END IF;

  v_new_remaining := greatest(0, round(v_loan.remaining_amount - v_repay, 2));
  IF v_new_remaining < 0.01 THEN
    v_new_remaining := 0;
  END IF;
  v_is_settled := (v_new_remaining = 0);

  INSERT INTO public.loan_repayments (
    loan_id, group_id, amount, repayment_date, note, remaining_after, status, submitted_by_id, confirmed_by_id, reviewed_by_id, reviewed_at
  )
  VALUES (
    v_loan.id, v_loan.group_id, v_repay, v_tx_date, v_note, v_new_remaining, 'confirmed', v_loan.borrower_id, v_uid, v_uid, NOW()
  );

  UPDATE public.personal_loans
  SET remaining_amount = v_new_remaining,
      status = CASE WHEN v_is_settled THEN 'settled' ELSE 'partially_repaid' END
  WHERE id = v_loan.id;

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
  VALUES (
    v_loan.group_id,
    'loan_repayment',
    CASE WHEN v_is_settled THEN 'Personal Loan Fully Settled' ELSE 'Partial Loan Repayment' END,
    v_loan.borrower_name || ' returned ' || v_repay::TEXT || ' ' || v_group.currency || ' to ' || v_loan.lender_name,
    v_repay,
    v_loan.borrower_name,
    v_loan.lender_name,
    v_tx_date::TEXT
  );

  RETURN jsonb_build_object(
    'success', TRUE,
    'message', CASE WHEN v_is_settled THEN 'Loan fully settled (' || v_repay::TEXT || ' ' || v_group.currency || ')!' ELSE 'Repayment of ' || v_repay::TEXT || ' ' || v_group.currency || ' recorded!' END
  );
END;
$$;

GRANT EXECUTE ON FUNCTION
  public.submit_roomsplit_loan_repayment(UUID, NUMERIC, DATE, TEXT),
  public.review_roomsplit_loan_repayment(UUID, TEXT)
TO authenticated;
