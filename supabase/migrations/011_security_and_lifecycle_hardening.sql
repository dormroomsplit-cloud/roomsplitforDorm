-- ============================================================================
-- Migration 011: Security, Constraint, Locking & Lifecycle Hardening
-- Non-destructive, idempotent forward migration safe after Migration 010.
-- Preserves all existing tables, profiles, groups, funds & financial history.
-- ============================================================================

-- 1. Remove any remaining auth.users FK constraints on historical ledger/fund tables
DO $$
DECLARE
  v_fk RECORD;
BEGIN
  FOR v_fk IN
    SELECT c.conrelid::regclass::TEXT AS tbl, c.conname
    FROM pg_constraint c
    JOIN pg_class cl ON cl.oid = c.conrelid
    JOIN pg_namespace ns ON ns.oid = cl.relnamespace
    WHERE c.contype = 'f'
      AND c.confrelid = 'auth.users'::regclass
      AND ns.nspname = 'public'
      AND cl.relname IN (
        'contributions',
        'fund_requests',
        'fund_adjustments',
        'expenses',
        'personal_loans',
        'loan_repayments',
        'settlement_transfers',
        'activities',
        'group_funds'
      )
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', v_fk.tbl, v_fk.conname);
  END LOOP;
END $$;

-- 2. Reliably ensure activities.type CHECK constraint matches without silent exception swallowing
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

-- 3. Safely ensure public.fund_adjustments CHECK constraints without touching unrelated constraints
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
    WHERE c.conrelid = 'public.fund_adjustments'::regclass
      AND c.contype = 'c'
      AND NOT a.attisdropped
      AND (
        a.attname IN (
          'adjustment_type',
          'amount',
          'reason',
          'recipient_id',
          'recipient_name',
          'target_member_id',
          'target_member_name'
        )
        OR c.conname IN (
          'fund_adjustments_type_chk',
          'fund_adjustments_amount_chk',
          'fund_adjustments_reason_chk',
          'fund_adjustments_return_recipient_chk'
        )
      )
  LOOP
    EXECUTE format('ALTER TABLE public.fund_adjustments DROP CONSTRAINT %I', v_con.conname);
  END LOOP;

  ALTER TABLE public.fund_adjustments
    ADD CONSTRAINT fund_adjustments_type_chk
    CHECK (adjustment_type IN ('add', 'deduct', 'return', 'customize', 'member_add', 'member_deduct'));

  ALTER TABLE public.fund_adjustments
    ADD CONSTRAINT fund_adjustments_amount_chk
    CHECK (
      (adjustment_type = 'customize' AND amount >= 0 AND amount <= 1000000000)
      OR (adjustment_type <> 'customize' AND amount > 0 AND amount <= 1000000000)
    );

  ALTER TABLE public.fund_adjustments
    ADD CONSTRAINT fund_adjustments_reason_chk
    CHECK (char_length(trim(reason)) >= 1 AND char_length(reason) <= 200);

  ALTER TABLE public.fund_adjustments
    ADD CONSTRAINT fund_adjustments_return_recipient_chk
    CHECK (
      (adjustment_type = 'return' AND recipient_id IS NOT NULL AND recipient_name IS NOT NULL)
      OR (adjustment_type IN ('member_add', 'member_deduct') AND target_member_id IS NOT NULL AND target_member_name IS NOT NULL)
      OR (adjustment_type IN ('add', 'deduct', 'customize') AND recipient_id IS NULL)
    );
END $$;

-- 4. Fix volatility on calculate_university_account_expiry (STABLE because default uses NOW())
CREATE OR REPLACE FUNCTION public.calculate_university_account_expiry(
  p_stage TEXT,
  p_registered_at TIMESTAMPTZ DEFAULT NOW()
)
RETURNS DATE
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_remaining INT;
  v_reg_date DATE := (coalesce(p_registered_at, NOW()) AT TIME ZONE 'UTC')::DATE;
  v_year INT := EXTRACT(YEAR FROM v_reg_date)::INT;
  v_month INT := EXTRACT(MONTH FROM v_reg_date)::INT;
  v_exp_year INT;
BEGIN
  v_remaining := CASE trim(coalesce(p_stage, ''))
    WHEN 'Stage 1' THEN 4
    WHEN 'Stage 2' THEN 3
    WHEN 'Stage 3' THEN 2
    WHEN 'Stage 4' THEN 1
    ELSE NULL
  END;

  IF v_remaining IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_month <= 7 THEN
    v_exp_year := v_year + (v_remaining - 1);
  ELSE
    v_exp_year := v_year + v_remaining;
  END IF;

  RETURN make_date(v_exp_year, 7, 31);
END;
$$;

-- 5. Restrict is_roomsplit_account_active strictly to self or service_role
CREATE OR REPLACE FUNCTION public.is_roomsplit_account_active(
  p_user_id UUID DEFAULT auth.uid(),
  p_as_of DATE DEFAULT CURRENT_DATE
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_caller_uid UUID := auth.uid();
  v_target_uid UUID := coalesce(p_user_id, v_caller_uid);
  v_jwt_role TEXT := coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    nullif(auth.role(), ''),
    ''
  );
BEGIN
  IF NOT (
    v_jwt_role = 'service_role'
    OR (v_caller_uid IS NOT NULL AND v_target_uid = v_caller_uid)
  ) THEN
    RAISE EXCEPTION 'Permission denied: cannot check active status for another user.';
  END IF;

  IF v_target_uid IS NULL THEN
    RETURN FALSE;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = v_target_uid
      AND (p.account_expires_at IS NULL OR p.account_expires_at > coalesce(p_as_of, CURRENT_DATE))
  );
END;
$$;

-- 6. Restrict fund balance helpers strictly to authorized group members or verified service_role JWT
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

      RETURN round(v_add_in - v_add_out - v_add_spent, 2);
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
    ), 0)
  ), 0)
  INTO v_additional_sum
  FROM public.group_funds gf
  WHERE gf.group_id = p_group_id AND gf.is_primary = FALSE;

  RETURN round(v_total_remaining - v_additional_sum, 2);
END;
$$;

-- 7. Harden Admin, Locking, and Exception Handling across Fund & Expense RPCs (preserving 010 logic)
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

  PERFORM 1 FROM public.groups WHERE id = p_group_id FOR UPDATE;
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
    LIMIT 1
    FOR UPDATE;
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

CREATE OR REPLACE FUNCTION public.customize_roomsplit_fund(
  p_group_id UUID,
  p_fund_id UUID,
  p_name TEXT,
  p_description TEXT DEFAULT '',
  p_contribution_mode TEXT DEFAULT 'equal',
  p_expected_contribution NUMERIC DEFAULT 10000,
  p_member_targets JSONB DEFAULT '{}'::jsonb,
  p_reason TEXT DEFAULT NULL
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
  v_fund public.group_funds%ROWTYPE;
  v_clean_name TEXT := left(regexp_replace(trim(coalesce(p_name, '')), '[<>]', '', 'g'), 80);
  v_clean_desc TEXT := left(regexp_replace(trim(coalesce(p_description, '')), '[<>]', '', 'g'), 200);
  v_mode TEXT := coalesce(p_contribution_mode, 'equal');
  v_expected NUMERIC(14,2) := round(coalesce(p_expected_contribution, 0), 2);
  v_clean_targets JSONB := '{}'::jsonb;
  v_key TEXT;
  v_val TEXT;
  v_num NUMERIC(14,2);
  v_reason TEXT;
  v_member_rec RECORD;
  v_mem_target NUMERIC(14,2);
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF NOT public.is_group_main_admin(p_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only the Main Admin can customize fund settings.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = p_group_id FOR UPDATE;
  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Group not found.');
  END IF;

  SELECT * INTO v_actor FROM public.group_members WHERE group_id = p_group_id AND user_id = v_uid;
  IF v_actor.id IS NULL OR v_actor.role <> 'main_admin' OR v_group.main_admin_id <> v_uid THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only the Main Admin can customize fund settings.');
  END IF;

  SELECT * INTO v_fund FROM public.group_funds WHERE id = p_fund_id AND group_id = p_group_id FOR UPDATE;
  IF v_fund.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Selected fund was not found in this group.');
  END IF;

  IF char_length(v_clean_name) < 1 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please enter a valid fund name.');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.group_funds
    WHERE group_id = p_group_id
      AND id <> p_fund_id
      AND lower(trim(name)) = lower(v_clean_name)
  ) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Another fund in this group already uses that name.');
  END IF;

  IF v_mode NOT IN ('equal', 'custom', 'flexible') THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid contribution arrangement mode.');
  END IF;

  IF v_expected < 0 OR v_expected > 1000000000 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Expected contribution must be a valid non-negative number.');
  END IF;

  IF v_mode = 'flexible' THEN
    v_expected := 0;
  END IF;

  IF p_member_targets IS NOT NULL AND jsonb_typeof(p_member_targets) = 'object' THEN
    FOR v_key, v_val IN SELECT key, value::TEXT FROM jsonb_each_text(p_member_targets)
    LOOP
      IF v_key !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid member identifier in targets.');
      END IF;
      IF NOT EXISTS (SELECT 1 FROM public.group_members WHERE group_id = p_group_id AND user_id = v_key::UUID) THEN
        RETURN jsonb_build_object('success', FALSE, 'message', 'All target members must belong to this group.');
      END IF;
      BEGIN
        v_num := round(coalesce(v_val::NUMERIC, -1), 2);
      EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RETURN jsonb_build_object('success', FALSE, 'message', 'Member target amounts must be valid non-negative numbers.');
      END;
      IF v_num < 0 OR v_num > 1000000000 THEN
        RETURN jsonb_build_object('success', FALSE, 'message', 'Member target amounts must be valid non-negative numbers.');
      END IF;
      v_clean_targets := v_clean_targets || jsonb_build_object(v_key, v_num);
    END LOOP;
  END IF;

  UPDATE public.group_funds
  SET name = v_clean_name,
      description = v_clean_desc,
      contribution_mode = v_mode,
      expected_contribution_per_member = v_expected,
      member_targets = v_clean_targets,
      updated_by_id = v_actor.user_id,
      updated_by_name = v_actor.display_name,
      updated_at = NOW()
  WHERE id = v_fund.id;

  IF v_fund.is_primary THEN
    UPDATE public.groups
    SET expected_contribution_per_member = v_expected
    WHERE id = p_group_id;

    FOR v_member_rec IN
      SELECT user_id, display_name FROM public.group_members WHERE group_id = p_group_id
    LOOP
      v_mem_target := CASE
        WHEN v_mode = 'flexible' THEN 0
        WHEN v_mode = 'custom' AND (v_clean_targets ? v_member_rec.user_id::TEXT)
          THEN (v_clean_targets->>v_member_rec.user_id::TEXT)::NUMERIC(14,2)
        ELSE v_expected
      END;

      UPDATE public.contributions
      SET expected_amount = v_mem_target,
          status = CASE
            WHEN v_mem_target = 0 AND confirmed_amount > 0 THEN 'fully_paid'
            WHEN confirmed_amount >= v_mem_target AND v_mem_target > 0 THEN 'fully_paid'
            WHEN confirmed_amount > 0 THEN 'partially_paid'
            ELSE 'pending'
          END
      WHERE group_id = p_group_id AND member_id = v_member_rec.user_id;
    END LOOP;
  END IF;

  v_reason := nullif(left(regexp_replace(trim(coalesce(p_reason, '')), '[<>]', '', 'g'), 200), '');
  IF v_reason IS NULL THEN
    v_reason := 'Customized ' || v_clean_name || ' (' || v_mode || ', target ' || v_expected::TEXT || ' ' || v_group.currency || ')';
  END IF;

  INSERT INTO public.fund_adjustments (
    group_id, fund_id, fund_name, adjustment_type, amount, reason, adjustment_date,
    created_by_id, created_by_name, metadata
  )
  VALUES (
    p_group_id, v_fund.id, v_clean_name, 'customize', 0, v_reason, CURRENT_DATE,
    v_actor.user_id, v_actor.display_name,
    jsonb_build_object(
      'action', 'customize_fund',
      'previousName', v_fund.name,
      'newName', v_clean_name,
      'previousMode', v_fund.contribution_mode,
      'newMode', v_mode,
      'previousExpected', v_fund.expected_contribution_per_member,
      'newExpected', v_expected
    )
  );

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, activity_date)
  VALUES (
    p_group_id,
    'fund_adjustment',
    'Fund Customized: ' || v_clean_name,
    v_reason,
    0,
    v_actor.display_name,
    CURRENT_DATE::TEXT
  );

  RETURN jsonb_build_object(
    'success', TRUE,
    'fund_id', v_fund.id,
    'message', 'Updated fund settings for ' || v_clean_name || '.'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.create_roomsplit_additional_fund(
  p_group_id UUID,
  p_name TEXT,
  p_description TEXT DEFAULT '',
  p_contribution_mode TEXT DEFAULT 'equal',
  p_expected_contribution NUMERIC DEFAULT 0,
  p_member_targets JSONB DEFAULT '{}'::jsonb,
  p_initial_amount NUMERIC DEFAULT 0,
  p_initial_reason TEXT DEFAULT NULL,
  p_fund_date DATE DEFAULT CURRENT_DATE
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
  v_clean_name TEXT := left(regexp_replace(trim(coalesce(p_name, '')), '[<>]', '', 'g'), 80);
  v_clean_desc TEXT := left(regexp_replace(trim(coalesce(p_description, '')), '[<>]', '', 'g'), 200);
  v_mode TEXT := coalesce(p_contribution_mode, 'equal');
  v_expected NUMERIC(14,2) := round(coalesce(p_expected_contribution, 0), 2);
  v_initial NUMERIC(14,2) := round(coalesce(p_initial_amount, 0), 2);
  v_tx_date DATE := coalesce(p_fund_date, CURRENT_DATE);
  v_clean_targets JSONB := '{}'::jsonb;
  v_key TEXT;
  v_val TEXT;
  v_num NUMERIC(14,2);
  v_new_fund_id UUID;
  v_init_reason TEXT;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF NOT public.is_group_main_admin(p_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only the Main Admin can create additional funds.');
  END IF;

  SELECT * INTO v_group FROM public.groups WHERE id = p_group_id FOR UPDATE;
  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Group not found.');
  END IF;

  SELECT * INTO v_actor FROM public.group_members WHERE group_id = p_group_id AND user_id = v_uid;
  IF v_actor.id IS NULL OR v_actor.role <> 'main_admin' OR v_group.main_admin_id <> v_uid THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only the Main Admin can create additional funds.');
  END IF;

  IF char_length(v_clean_name) < 1 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please enter a name for the additional fund.');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.group_funds
    WHERE group_id = p_group_id AND lower(trim(name)) = lower(v_clean_name)
  ) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'A fund with this name already exists in this group.');
  END IF;

  IF v_mode NOT IN ('equal', 'custom', 'flexible') THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid contribution arrangement mode.');
  END IF;

  IF v_expected < 0 OR v_expected > 1000000000 OR v_initial < 0 OR v_initial > 1000000000 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Amounts must be valid non-negative numbers.');
  END IF;

  IF v_tx_date > CURRENT_DATE THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Future dates are not allowed. Please select today or a past date.');
  END IF;

  IF v_mode = 'flexible' THEN
    v_expected := 0;
  END IF;

  IF p_member_targets IS NOT NULL AND jsonb_typeof(p_member_targets) = 'object' THEN
    FOR v_key, v_val IN SELECT key, value::TEXT FROM jsonb_each_text(p_member_targets)
    LOOP
      IF v_key !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid member identifier in targets.');
      END IF;
      IF NOT EXISTS (SELECT 1 FROM public.group_members WHERE group_id = p_group_id AND user_id = v_key::UUID) THEN
        RETURN jsonb_build_object('success', FALSE, 'message', 'All target members must belong to this group.');
      END IF;
      BEGIN
        v_num := round(coalesce(v_val::NUMERIC, -1), 2);
      EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RETURN jsonb_build_object('success', FALSE, 'message', 'Member target amounts must be valid non-negative numbers.');
      END;
      IF v_num < 0 OR v_num > 1000000000 THEN
        RETURN jsonb_build_object('success', FALSE, 'message', 'Member target amounts must be valid non-negative numbers.');
      END IF;
      v_clean_targets := v_clean_targets || jsonb_build_object(v_key, v_num);
    END LOOP;
  END IF;

  INSERT INTO public.group_funds (
    group_id, name, description, is_primary, contribution_mode,
    expected_contribution_per_member, member_targets,
    created_by_id, created_by_name, updated_by_id, updated_by_name
  )
  VALUES (
    p_group_id, v_clean_name, v_clean_desc, FALSE, v_mode,
    v_expected, v_clean_targets,
    v_actor.user_id, v_actor.display_name, v_actor.user_id, v_actor.display_name
  )
  RETURNING id INTO v_new_fund_id;

  v_init_reason := nullif(left(regexp_replace(trim(coalesce(p_initial_reason, '')), '[<>]', '', 'g'), 200), '');

  IF v_initial > 0 THEN
    INSERT INTO public.fund_adjustments (
      group_id, fund_id, fund_name, adjustment_type, amount, reason, adjustment_date,
      created_by_id, created_by_name, metadata
    )
    VALUES (
      p_group_id,
      v_new_fund_id,
      v_clean_name,
      'add',
      v_initial,
      coalesce(v_init_reason, 'Initial deposit for ' || v_clean_name),
      v_tx_date,
      v_actor.user_id,
      v_actor.display_name,
      jsonb_build_object('action', 'create_additional_fund', 'fundName', v_clean_name)
    );
  ELSE
    INSERT INTO public.fund_adjustments (
      group_id, fund_id, fund_name, adjustment_type, amount, reason, adjustment_date,
      created_by_id, created_by_name, metadata
    )
    VALUES (
      p_group_id,
      v_new_fund_id,
      v_clean_name,
      'customize',
      0,
      coalesce(v_init_reason, 'Created additional fund: ' || v_clean_name),
      v_tx_date,
      v_actor.user_id,
      v_actor.display_name,
      jsonb_build_object('action', 'create_additional_fund', 'fundName', v_clean_name)
    );
  END IF;

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, activity_date)
  VALUES (
    p_group_id,
    'fund_adjustment',
    'Additional Fund Created: ' || v_clean_name,
    CASE
      WHEN v_initial > 0 THEN 'Created ' || v_clean_name || ' with +' || v_initial::TEXT || ' ' || v_group.currency
      ELSE 'Created additional fund ' || v_clean_name
    END,
    v_initial,
    v_actor.display_name,
    v_tx_date::TEXT
  );

  RETURN jsonb_build_object(
    'success', TRUE,
    'fund_id', v_new_fund_id,
    'message', 'Created additional fund "' || v_clean_name || '".'
  );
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

-- 7b. Verify no dependent objects rely on legacy overloads, then remove all obsolete
--     signatures for create_roomsplit_fund_adjustment, create_roomsplit_expense, and
--     update_roomsplit_expense so only the canonical latest signatures remain (zero ambiguity).
DO $$
DECLARE
  v_proc RECORD;
  v_dep_count INT;
  v_dep_list TEXT;
BEGIN
  FOR v_proc IN
    SELECT
      p.oid,
      p.proname,
      pg_get_function_identity_arguments(p.oid) AS identity_args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'create_roomsplit_fund_adjustment',
        'create_roomsplit_expense',
        'update_roomsplit_expense'
      )
      AND NOT (
        (p.proname = 'create_roomsplit_fund_adjustment' AND pg_catalog.oidvectortypes(p.proargtypes) = 'uuid, text, numeric, text, uuid, date, uuid')
        OR (p.proname = 'create_roomsplit_expense' AND pg_catalog.oidvectortypes(p.proargtypes) = 'uuid, numeric, text, date, uuid[], text, numeric, uuid, numeric, uuid, jsonb, uuid')
        OR (p.proname = 'update_roomsplit_expense' AND pg_catalog.oidvectortypes(p.proargtypes) = 'uuid, numeric, text, date, uuid[], text, numeric, uuid, numeric, uuid, jsonb, uuid')
      )
  LOOP
    SELECT
      count(*),
      string_agg(DISTINCT pg_describe_object(d.classid, d.objid, d.objsubid), ', ' ORDER BY pg_describe_object(d.classid, d.objid, d.objsubid))
    INTO v_dep_count, v_dep_list
    FROM pg_depend d
    WHERE d.refclassid = 'pg_proc'::regclass
      AND d.refobjid = v_proc.oid
      AND d.deptype IN ('n', 'a', 'i')
      AND NOT (d.classid = 'pg_proc'::regclass AND d.objid = v_proc.oid);

    IF v_dep_count > 0 THEN
      RAISE EXCEPTION 'Cannot drop obsolete overload public.%(%): % blocking dependency object(s)/function(s) reference it (%).',
        v_proc.proname, v_proc.identity_args, v_dep_count, coalesce(v_dep_list, 'unknown');
    END IF;

    EXECUTE format('DROP FUNCTION IF EXISTS public.%I(%s);', v_proc.proname, v_proc.identity_args);
  END LOOP;
END $$;

DROP FUNCTION IF EXISTS public.create_roomsplit_fund_adjustment(UUID, TEXT, NUMERIC, TEXT, UUID, DATE);
DROP FUNCTION IF EXISTS public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC);
DROP FUNCTION IF EXISTS public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB);
DROP FUNCTION IF EXISTS public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB);

CREATE OR REPLACE FUNCTION public.create_roomsplit_fund_adjustment(
  p_group_id UUID,
  p_adjustment_type TEXT,
  p_amount NUMERIC,
  p_reason TEXT,
  p_recipient_id UUID DEFAULT NULL,
  p_adjustment_date DATE DEFAULT CURRENT_DATE,
  p_fund_id UUID DEFAULT NULL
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
  v_fund public.group_funds%ROWTYPE;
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
    IF NOT public.is_group_main_admin(p_group_id)
       OR v_actor.id IS NULL OR v_actor.role <> 'main_admin' OR v_group.main_admin_id <> v_uid THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only the Main Admin can return money from the group fund.');
    END IF;
  ELSE
    IF NOT public.is_group_admin_or_co_admin(p_group_id)
       OR v_actor.id IS NULL OR v_actor.role NOT IN ('main_admin', 'co_admin') THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only Main Admin or Co-Admin can add or deduct fund money.');
    END IF;
  END IF;

  IF p_fund_id IS NOT NULL THEN
    SELECT * INTO v_fund FROM public.group_funds WHERE id = p_fund_id AND group_id = p_group_id FOR UPDATE;
    IF v_fund.id IS NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Selected fund was not found in this group.');
    END IF;
    IF NOT v_fund.is_primary AND v_actor.role <> 'main_admin' THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Only the Main Admin can modify additional funds.');
    END IF;
  ELSE
    SELECT * INTO v_fund FROM public.group_funds WHERE group_id = p_group_id AND is_primary = TRUE LIMIT 1 FOR UPDATE;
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
    v_available := CASE
      WHEN v_fund.id IS NOT NULL THEN least(public.get_roomsplit_available_fund(p_group_id), public.get_roomsplit_single_fund_balance(p_group_id, v_fund.id))
      ELSE public.get_roomsplit_available_fund(p_group_id)
    END;
    IF v_amount > v_available + 0.01 THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'message', 'Insufficient group fund balance: Available balance is only ' || greatest(0, v_available)::TEXT || ' ' || v_group.currency || '.'
      );
    END IF;
  END IF;

  INSERT INTO public.fund_adjustments (
    group_id, fund_id, fund_name, adjustment_type, amount, reason, adjustment_date,
    created_by_id, created_by_name, recipient_id, recipient_name
  )
  VALUES (
    p_group_id,
    v_fund.id,
    coalesce(v_fund.name, 'Main Group Fund'),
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
    v_act_desc := 'Added +' || v_amount::TEXT || ' ' || v_group.currency || ' to ' || coalesce(v_fund.name, 'Group Fund') || ' · Reason: ' || v_reason;
  ELSIF p_adjustment_type = 'deduct' THEN
    v_act_title := 'Fund Money Deducted';
    v_act_desc := 'Deducted -' || v_amount::TEXT || ' ' || v_group.currency || ' from ' || coalesce(v_fund.name, 'Group Fund') || ' · Reason: ' || v_reason;
  ELSE
    v_act_title := 'Fund Money Returned';
    v_act_desc := 'Returned ' || v_amount::TEXT || ' ' || v_group.currency || ' to ' || v_recipient.display_name || ' from ' || coalesce(v_fund.name, 'Group Fund') || ' · Reason: ' || v_reason;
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
      WHEN p_adjustment_type = 'add' THEN 'Added ' || v_amount::TEXT || ' ' || v_group.currency || ' to ' || coalesce(v_fund.name, 'group fund') || '.'
      WHEN p_adjustment_type = 'deduct' THEN 'Deducted ' || v_amount::TEXT || ' ' || v_group.currency || ' from ' || coalesce(v_fund.name, 'group fund') || '.'
      ELSE 'Returned ' || v_amount::TEXT || ' ' || v_group.currency || ' to ' || v_recipient.display_name || '.'
    END
  );
END;
$$;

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
  p_personal_allocations JSONB DEFAULT '[]'::jsonb,
  p_fund_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_group public.groups%ROWTYPE;
  v_fund public.group_funds%ROWTYPE;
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

  IF p_fund_id IS NOT NULL THEN
    SELECT * INTO v_fund FROM public.group_funds WHERE id = p_fund_id AND group_id = p_group_id FOR UPDATE;
    IF v_fund.id IS NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Selected fund was not found in this group.');
    END IF;
  ELSIF v_from_fund > 0 THEN
    SELECT * INTO v_fund FROM public.group_funds WHERE group_id = p_group_id AND is_primary = TRUE LIMIT 1 FOR UPDATE;
  END IF;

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
    v_remaining_fund := CASE
      WHEN v_fund.id IS NOT NULL THEN least(public.get_roomsplit_available_fund(p_group_id), public.get_roomsplit_single_fund_balance(p_group_id, v_fund.id))
      ELSE public.get_roomsplit_available_fund(p_group_id)
    END;

    IF v_from_fund > v_remaining_fund + 0.01 THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'message', 'Insufficient group funds: Remaining fund is only ' || greatest(0, v_remaining_fund)::TEXT || ' ' || v_group.currency || '.'
      );
    END IF;
  END IF;

  INSERT INTO public.expenses (
    group_id, fund_id, fund_name, amount, description, expense_date, shared_member_ids, payment_source,
    paid_from_group_fund, purchaser_id, purchaser_name,
    personal_payer_id, personal_payer_name, personal_allocations, paid_personally,
    created_by_member_id, created_by_name
  )
  VALUES (
    p_group_id,
    CASE WHEN v_from_fund > 0 THEN v_fund.id ELSE NULL END,
    CASE WHEN v_from_fund > 0 THEN v_fund.name ELSE NULL END,
    v_amount, v_desc, v_tx_date, v_unique_ids, v_derived_source,
    v_from_fund, v_purchaser.user_id, v_purchaser.display_name,
    v_first_payer_id, nullif(v_payer_names, ''), v_normalized_allocs, v_personal_sum,
    v_creator.user_id, v_creator.display_name
  );

  v_act_desc := 'Purchaser: ' || v_purchaser.display_name || ' · Paid: ' ||
    CASE
      WHEN v_from_fund > 0 AND v_personal_sum > 0 THEN coalesce(v_fund.name, 'Group Fund') || ' ' || v_from_fund::TEXT || ' + ' || v_payers_summary
      WHEN v_from_fund > 0 THEN coalesce(v_fund.name, 'Group Fund') || ' ' || v_from_fund::TEXT || ' ' || v_group.currency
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
  p_personal_allocations JSONB DEFAULT '[]'::jsonb,
  p_fund_id UUID DEFAULT NULL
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

  IF p_fund_id IS NOT NULL THEN
    SELECT * INTO v_fund FROM public.group_funds WHERE id = p_fund_id AND group_id = v_exp.group_id FOR UPDATE;
    IF v_fund.id IS NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Selected fund was not found in this group.');
    END IF;
  ELSIF v_from_fund > 0 THEN
    SELECT * INTO v_fund FROM public.group_funds WHERE group_id = v_exp.group_id AND is_primary = TRUE LIMIT 1 FOR UPDATE;
  END IF;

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
    IF v_fund.id IS NOT NULL THEN
      IF (v_exp.fund_id IS NULL AND v_fund.is_primary) OR v_exp.fund_id = v_fund.id THEN
        v_same_fund_refund := coalesce(v_exp.paid_from_group_fund, 0);
      END IF;
      v_remaining_fund := least(
        public.get_roomsplit_available_fund(v_exp.group_id) + coalesce(v_exp.paid_from_group_fund, 0),
        public.get_roomsplit_single_fund_balance(v_exp.group_id, v_fund.id) + v_same_fund_refund
      );
    ELSE
      v_remaining_fund := public.get_roomsplit_available_fund(v_exp.group_id) + coalesce(v_exp.paid_from_group_fund, 0);
    END IF;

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
      purchaser_name = v_purchaser.display_name,
      personal_payer_id = v_first_payer_id,
      personal_payer_name = nullif(v_payer_names, ''),
      personal_allocations = v_normalized_allocs,
      paid_personally = v_personal_sum
  WHERE id = p_expense_id;

  v_act_desc := 'Updated (was ' || v_exp.amount::TEXT || ' ' || v_group.currency || ') · Purchaser: ' || v_purchaser.display_name || ' · Paid: ' ||
    CASE
      WHEN v_from_fund > 0 AND v_personal_sum > 0 THEN coalesce(v_fund.name, 'Group Fund') || ' ' || v_from_fund::TEXT || ' + ' || v_payers_summary
      WHEN v_from_fund > 0 THEN coalesce(v_fund.name, 'Group Fund') || ' ' || v_from_fund::TEXT || ' ' || v_group.currency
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

-- 8. Fix DISTINCT + FOR UPDATE incompatibility in process_roomsplit_account_lifecycle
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
  v_expired_user_ids UUID[] := ARRAY[]::UUID[];
  v_expired_accounts JSONB := '[]'::jsonb;
  v_ownership_transfers JSONB := '[]'::jsonb;
  v_membership_removals JSONB := '[]'::jsonb;
  v_groups_to_delete JSONB := '[]'::jsonb;
  v_preserved_groups JSONB := '[]'::jsonb;
  v_exp_rec RECORD;
  v_grp RECORD;
  v_rem RECORD;
  v_active_count INT;
  v_successor RECORD;
  v_old_admin_name TEXT;
  v_summary JSONB;
  v_expired_count INT := 0;
  v_transfer_count INT := 0;
  v_removal_count INT := 0;
  v_deleted_group_count INT := 0;
  v_preserved_group_count INT := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(70072026);

  FOR v_exp_rec IN
    SELECT id, name, username, university_stage, account_expires_at
    FROM public.profiles
    WHERE account_expires_at IS NOT NULL
      AND account_expires_at <= v_as_of
    ORDER BY account_expires_at ASC, id ASC
  LOOP
    v_expired_user_ids := array_append(v_expired_user_ids, v_exp_rec.id);
    v_expired_count := v_expired_count + 1;
    v_expired_accounts := v_expired_accounts || jsonb_build_array(
      jsonb_build_object(
        'user_id', v_exp_rec.id,
        'name', v_exp_rec.name,
        'username', v_exp_rec.username,
        'university_stage', v_exp_rec.university_stage,
        'account_expires_at', v_exp_rec.account_expires_at
      )
    );
  END LOOP;

  FOR v_grp IN
    SELECT g.id, g.name, g.code, g.main_admin_id
    FROM public.groups g
    WHERE (
      array_length(v_expired_user_ids, 1) IS NOT NULL
      AND (
        g.main_admin_id = ANY(v_expired_user_ids)
        OR EXISTS (
          SELECT 1 FROM public.group_members gm
          WHERE gm.group_id = g.id AND gm.user_id = ANY(v_expired_user_ids)
        )
      )
    )
    OR NOT EXISTS (
      SELECT 1
      FROM public.group_members gm
      JOIN public.profiles p ON p.id = gm.user_id
      WHERE gm.group_id = g.id
        AND (p.account_expires_at IS NULL OR p.account_expires_at > v_as_of)
    )
    ORDER BY g.id ASC
    FOR UPDATE
  LOOP
    SELECT count(*) INTO v_active_count
    FROM public.group_members gm
    JOIN public.profiles p ON p.id = gm.user_id
    WHERE gm.group_id = v_grp.id
      AND (p.account_expires_at IS NULL OR p.account_expires_at > v_as_of);

    IF v_active_count = 0 THEN
      v_deleted_group_count := v_deleted_group_count + 1;
      v_groups_to_delete := v_groups_to_delete || jsonb_build_array(
        jsonb_build_object(
          'group_id', v_grp.id,
          'group_name', v_grp.name,
          'code', v_grp.code
        )
      );

      IF NOT v_dry_run THEN
        DELETE FROM public.groups WHERE id = v_grp.id;
      END IF;
    ELSE
      v_preserved_group_count := v_preserved_group_count + 1;
      v_preserved_groups := v_preserved_groups || jsonb_build_array(
        jsonb_build_object(
          'group_id', v_grp.id,
          'group_name', v_grp.name,
          'remaining_active_count', v_active_count
        )
      );

      IF array_length(v_expired_user_ids, 1) IS NOT NULL THEN
        FOR v_rem IN
          SELECT gm.user_id, gm.display_name
          FROM public.group_members gm
          WHERE gm.group_id = v_grp.id
            AND gm.user_id = ANY(v_expired_user_ids)
          ORDER BY gm.joined_at ASC, gm.user_id ASC
        LOOP
          v_removal_count := v_removal_count + 1;
          v_membership_removals := v_membership_removals || jsonb_build_array(
            jsonb_build_object(
              'group_id', v_grp.id,
              'group_name', v_grp.name,
              'user_id', v_rem.user_id,
              'user_name', v_rem.display_name
            )
          );
        END LOOP;
      END IF;

      IF NOT EXISTS (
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
          AND (p.account_expires_at IS NULL OR p.account_expires_at > v_as_of)
        ORDER BY CASE WHEN gm.role = 'co_admin' THEN 0 ELSE 1 END ASC,
                 gm.joined_at ASC,
                 gm.user_id ASC
        LIMIT 1;

        IF v_successor.user_id IS NOT NULL THEN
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
            IF array_length(v_expired_user_ids, 1) IS NOT NULL THEN
              DELETE FROM public.group_members
              WHERE group_id = v_grp.id
                AND user_id = ANY(v_expired_user_ids);
            END IF;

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
              coalesce(v_old_admin_name, 'Main Admin') || ' account expired; Main Admin ownership transferred to ' || v_successor.display_name,
              0,
              'System',
              v_successor.display_name,
              v_as_of::TEXT
            );
          END IF;
        END IF;
      ELSE
        IF NOT v_dry_run AND array_length(v_expired_user_ids, 1) IS NOT NULL THEN
          DELETE FROM public.group_members
          WHERE group_id = v_grp.id
            AND user_id = ANY(v_expired_user_ids);
        END IF;
      END IF;
    END IF;
  END LOOP;

  IF NOT v_dry_run AND array_length(v_expired_user_ids, 1) IS NOT NULL THEN
    INSERT INTO public.pending_auth_deletions (user_id, expired_on)
    SELECT uid, v_as_of
    FROM unnest(v_expired_user_ids) AS uid
    ON CONFLICT (user_id) DO NOTHING;

    DELETE FROM public.group_members
    WHERE user_id = ANY(v_expired_user_ids);

    DELETE FROM public.profiles
    WHERE id = ANY(v_expired_user_ids);
  END IF;

  v_summary := jsonb_build_object(
    'success', TRUE,
    'dry_run', v_dry_run,
    'as_of_date', v_as_of,
    'expired_accounts', v_expired_accounts,
    'ownership_transfers', v_ownership_transfers,
    'membership_removals', v_membership_removals,
    'groups_to_delete', v_groups_to_delete,
    'preserved_groups', v_preserved_groups,
    'auth_user_ids_to_delete', to_jsonb(coalesce(v_expired_user_ids, ARRAY[]::UUID[])),
    'counts', jsonb_build_object(
      'expired_accounts', v_expired_count,
      'ownership_transfers', v_transfer_count,
      'membership_removals', v_removal_count,
      'groups_deleted', v_deleted_group_count,
      'groups_preserved', v_preserved_group_count
    )
  );

  INSERT INTO public.lifecycle_cleanup_runs (as_of_date, dry_run, summary)
  VALUES (v_as_of, v_dry_run, v_summary);

  RETURN v_summary;
END;
$$;

-- 9. Enforce strict least-privilege REVOKE/GRANT across ALL SECURITY DEFINER & trigger functions
REVOKE ALL ON public.group_secrets FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.lifecycle_cleanup_runs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.pending_auth_deletions FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.lifecycle_cleanup_runs TO service_role;
GRANT ALL ON public.pending_auth_deletions TO service_role;

REVOKE ALL ON FUNCTION
  public.enforce_immutable_account_expiry(),
  public.enforce_not_future_transaction_date(),
  public.process_roomsplit_account_lifecycle(BOOLEAN, DATE)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.process_roomsplit_account_lifecycle(BOOLEAN, DATE) TO service_role;

REVOKE ALL ON FUNCTION
  public.check_roomsplit_username_available(TEXT),
  public.resolve_roomsplit_login(TEXT)
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  public.check_roomsplit_username_available(TEXT),
  public.resolve_roomsplit_login(TEXT)
TO anon, authenticated;

REVOKE ALL ON FUNCTION
  public.calculate_university_account_expiry(TEXT, TIMESTAMPTZ),
  public.is_roomsplit_account_active(UUID, DATE),
  public.is_group_member(UUID),
  public.is_group_admin_or_co_admin(UUID),
  public.is_group_main_admin(UUID),
  public.get_roomsplit_available_fund(UUID),
  public.get_roomsplit_single_fund_balance(UUID, UUID),
  public.register_roomsplit_account(TEXT, TEXT, TEXT),
  public.update_roomsplit_profile(TEXT, TEXT, TEXT, TEXT),
  public.create_roomsplit_group(TEXT, TEXT, NUMERIC, TEXT, TEXT),
  public.join_roomsplit_group(TEXT, TEXT),
  public.leave_roomsplit_group(UUID),
  public.update_roomsplit_group_settings(UUID, TEXT, TEXT, TEXT, NUMERIC),
  public.customize_roomsplit_fund(UUID, UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, TEXT),
  public.create_roomsplit_additional_fund(UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, NUMERIC, TEXT, DATE),
  public.manage_roomsplit_member_fund(UUID, UUID, UUID, TEXT, NUMERIC, TEXT, DATE),
  public.set_roomsplit_member_role(UUID, UUID, TEXT),
  public.remove_roomsplit_member(UUID, UUID),
  public.transfer_roomsplit_ownership(UUID, UUID),
  public.confirm_roomsplit_contribution(UUID, UUID, NUMERIC, TEXT),
  public.approve_fund_request_atomic(UUID, TEXT),
  public.create_roomsplit_fund_adjustment(UUID, TEXT, NUMERIC, TEXT, UUID, DATE, UUID),
  public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),
  public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),
  public.delete_roomsplit_expense(UUID),
  public.create_roomsplit_loan(UUID, UUID, UUID, NUMERIC, TEXT, DATE),
  public.submit_roomsplit_loan_repayment(UUID, NUMERIC, DATE, TEXT),
  public.review_roomsplit_loan_repayment(UUID, TEXT),
  public.record_roomsplit_loan_repayment(UUID, NUMERIC, DATE, TEXT),
  public.record_roomsplit_settlement(UUID, UUID, UUID, NUMERIC)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
  public.calculate_university_account_expiry(TEXT, TIMESTAMPTZ),
  public.is_roomsplit_account_active(UUID, DATE),
  public.is_group_member(UUID),
  public.is_group_admin_or_co_admin(UUID),
  public.is_group_main_admin(UUID),
  public.get_roomsplit_available_fund(UUID),
  public.get_roomsplit_single_fund_balance(UUID, UUID),
  public.register_roomsplit_account(TEXT, TEXT, TEXT),
  public.update_roomsplit_profile(TEXT, TEXT, TEXT, TEXT),
  public.create_roomsplit_group(TEXT, TEXT, NUMERIC, TEXT, TEXT),
  public.join_roomsplit_group(TEXT, TEXT),
  public.leave_roomsplit_group(UUID),
  public.update_roomsplit_group_settings(UUID, TEXT, TEXT, TEXT, NUMERIC),
  public.customize_roomsplit_fund(UUID, UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, TEXT),
  public.create_roomsplit_additional_fund(UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, NUMERIC, TEXT, DATE),
  public.manage_roomsplit_member_fund(UUID, UUID, UUID, TEXT, NUMERIC, TEXT, DATE),
  public.set_roomsplit_member_role(UUID, UUID, TEXT),
  public.remove_roomsplit_member(UUID, UUID),
  public.transfer_roomsplit_ownership(UUID, UUID),
  public.confirm_roomsplit_contribution(UUID, UUID, NUMERIC, TEXT),
  public.approve_fund_request_atomic(UUID, TEXT),
  public.create_roomsplit_fund_adjustment(UUID, TEXT, NUMERIC, TEXT, UUID, DATE, UUID),
  public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),
  public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),
  public.delete_roomsplit_expense(UUID),
  public.create_roomsplit_loan(UUID, UUID, UUID, NUMERIC, TEXT, DATE),
  public.submit_roomsplit_loan_repayment(UUID, NUMERIC, DATE, TEXT),
  public.review_roomsplit_loan_repayment(UUID, TEXT),
  public.record_roomsplit_loan_repayment(UUID, NUMERIC, DATE, TEXT),
  public.record_roomsplit_settlement(UUID, UUID, UUID, NUMERIC)
TO authenticated;

GRANT EXECUTE ON FUNCTION
  public.is_roomsplit_account_active(UUID, DATE),
  public.get_roomsplit_available_fund(UUID),
  public.get_roomsplit_single_fund_balance(UUID, UUID)
TO service_role;
