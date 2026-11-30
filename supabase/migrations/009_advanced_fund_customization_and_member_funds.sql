-- ============================================================================
-- Migration 009: Advanced Fund Customization, Additional Funds & Member Fund Management
-- Non-destructive migration: preserves all existing groups, contributions,
-- fund adjustments, expenses, loans, settlements & history.
-- ============================================================================

-- 1. Create group_funds table (Primary fund + any Additional funds created by Main Admin)
CREATE TABLE IF NOT EXISTS public.group_funds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 200),
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  contribution_mode TEXT NOT NULL DEFAULT 'equal' CHECK (contribution_mode IN ('equal', 'custom', 'flexible')),
  expected_contribution_per_member NUMERIC(14,2) NOT NULL DEFAULT 10000 CHECK (
    expected_contribution_per_member >= 0 AND expected_contribution_per_member <= 1000000000
  ),
  member_targets JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by_id UUID,
  created_by_name TEXT,
  updated_by_id UUID,
  updated_by_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_group_funds_single_primary
  ON public.group_funds(group_id)
  WHERE is_primary = TRUE;

CREATE UNIQUE INDEX IF NOT EXISTS idx_group_funds_unique_name
  ON public.group_funds(group_id, lower(trim(name)));

CREATE INDEX IF NOT EXISTS idx_group_funds_group_created
  ON public.group_funds(group_id, is_primary DESC, created_at ASC);

ALTER TABLE public.group_funds ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Members read group funds" ON public.group_funds;
CREATE POLICY "Members read group funds"
  ON public.group_funds FOR SELECT
  USING (public.is_group_member(group_id));

GRANT SELECT ON public.group_funds TO authenticated;

-- Non-destructive backfill: create Primary Fund record for every existing group
INSERT INTO public.group_funds (
  group_id, name, description, is_primary, contribution_mode,
  expected_contribution_per_member, created_by_id, updated_by_id
)
SELECT
  g.id,
  'Main Group Fund',
  coalesce(g.description, ''),
  TRUE,
  'equal',
  coalesce(g.expected_contribution_per_member, 10000),
  g.main_admin_id,
  g.main_admin_id
FROM public.groups g
WHERE NOT EXISTS (
  SELECT 1 FROM public.group_funds gf WHERE gf.group_id = g.id AND gf.is_primary = TRUE
);

-- 2. Non-destructively extend fund_adjustments & expenses with fund scoping and member target audit
ALTER TABLE public.fund_adjustments
  ADD COLUMN IF NOT EXISTS fund_id UUID REFERENCES public.group_funds(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS fund_name TEXT,
  ADD COLUMN IF NOT EXISTS target_member_id UUID,
  ADD COLUMN IF NOT EXISTS target_member_name TEXT,
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.expenses
  ADD COLUMN IF NOT EXISTS fund_id UUID REFERENCES public.group_funds(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS fund_name TEXT;

CREATE INDEX IF NOT EXISTS idx_fund_adjustments_fund_id
  ON public.fund_adjustments(group_id, fund_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_expenses_fund_id
  ON public.expenses(group_id, fund_id);

-- Safely update CHECK constraints on public.fund_adjustments without touching existing rows or unrelated constraints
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

-- 3. Authoritative Single-Fund Balance Helper
-- Guarantees sum(primary + all additional funds) === public.get_roomsplit_available_fund(p_group_id)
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

  -- Primary fund balance = total remaining group fund - sum of all additional fund balances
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

-- 4. Update create_roomsplit_group to initialize Primary Fund row cleanly
CREATE OR REPLACE FUNCTION public.create_roomsplit_group(
  p_name TEXT,
  p_password TEXT,
  p_initial_fund NUMERIC DEFAULT 0,
  p_currency TEXT DEFAULT 'IQD',
  p_description TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_profile public.profiles%ROWTYPE;
  v_name TEXT := left(regexp_replace(trim(coalesce(p_name, '')), '[<>]', '', 'g'), 80);
  v_desc TEXT := left(regexp_replace(trim(coalesce(p_description, '')), '[<>]', '', 'g'), 200);
  v_pass TEXT := trim(coalesce(p_password, ''));
  v_alphabet TEXT := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_code TEXT;
  v_bytes BYTEA;
  v_i INT;
  v_group_id UUID;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_uid;
  IF v_profile.id IS NULL THEN
    RAISE EXCEPTION 'Please create your account first';
  END IF;
  IF v_profile.account_expires_at IS NOT NULL AND CURRENT_DATE >= v_profile.account_expires_at THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This university account has expired and can no longer create groups.');
  END IF;
  IF char_length(v_name) < 1 THEN
    RAISE EXCEPTION 'Group name is required';
  END IF;
  IF char_length(v_pass) < 4 OR char_length(v_pass) > 128 THEN
    RAISE EXCEPTION 'Password must be between 4 and 128 characters';
  END IF;
  IF p_currency NOT IN ('IQD', 'USD', 'EUR') THEN
    RAISE EXCEPTION 'Invalid currency';
  END IF;
  IF coalesce(p_initial_fund, 0) < 0 OR coalesce(p_initial_fund, 0) > 1000000000 THEN
    RAISE EXCEPTION 'Invalid initial fund';
  END IF;

  -- Generate unique RS-XXXXXX join code
  LOOP
    v_bytes := gen_random_bytes(6);
    v_code := 'RS-';
    FOR v_i IN 0..5 LOOP
      v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, v_i) % 32) + 1, 1);
    END LOOP;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.groups WHERE code = v_code);
  END LOOP;

  INSERT INTO public.groups (name, code, initial_fund, description, currency, main_admin_id)
  VALUES (v_name, v_code, coalesce(p_initial_fund, 0), v_desc, p_currency, v_uid)
  RETURNING id INTO v_group_id;

  INSERT INTO public.group_secrets (group_id, password_hash)
  VALUES (v_group_id, crypt(v_pass, gen_salt('bf', 8)));

  INSERT INTO public.group_members (
    group_id, user_id, display_name, username, university_stage, phone, room_number, role
  )
  VALUES (
    v_group_id, v_uid, v_profile.name, v_profile.username, v_profile.university_stage,
    coalesce(v_profile.phone, ''), coalesce(v_profile.room_number, ''), 'main_admin'
  );

  INSERT INTO public.group_funds (
    group_id, name, description, is_primary, contribution_mode,
    expected_contribution_per_member, created_by_id, created_by_name, updated_by_id, updated_by_name
  )
  VALUES (
    v_group_id, 'Main Group Fund', v_desc, TRUE, 'equal',
    10000, v_uid, v_profile.name, v_uid, v_profile.name
  );

  INSERT INTO public.contributions (group_id, member_id, member_name, expected_amount, confirmed_amount, status)
  VALUES (v_group_id, v_uid, v_profile.name, 10000, 0, 'pending');

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, activity_date)
  VALUES (
    v_group_id,
    'settlement',
    'Room Created',
    v_profile.name || ' created ' || v_name,
    coalesce(p_initial_fund, 0),
    v_profile.name,
    CURRENT_DATE::TEXT
  );

  RETURN jsonb_build_object('success', TRUE, 'group_id', v_group_id, 'code', v_code, 'name', v_name);
END;
$$;

-- 5. Sync primary fund when group settings expected contribution changes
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

    UPDATE public.contributions
    SET expected_amount = v_target,
        status = CASE
          WHEN confirmed_amount >= v_target AND v_target > 0 THEN 'fully_paid'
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

-- 6. RPC: Main Admin Customizes Existing Fund (Preserves all prior transactions & logs history)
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

  -- If Primary Fund customized, sync expected contribution targets on groups & contributions
  -- while NEVER modifying or erasing confirmed_amount or historical transactions!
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

-- 7. RPC: Main Admin Creates Additional Fund (Preserves original fund & history)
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

-- 8. RPC: Main Admin Manages Individual Member Fund Contributions / Deductions / Targets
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
    v_member_target := CASE
      WHEN v_fund.is_primary AND v_fund.contribution_mode = 'custom' AND (v_fund.member_targets ? v_target.user_id::TEXT)
        THEN (v_fund.member_targets->>v_target.user_id::TEXT)::NUMERIC(14,2)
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
    -- p_action = 'set_target'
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

-- 9. Update create_roomsplit_fund_adjustment to support per-fund targeting & balance enforcement
DROP FUNCTION IF EXISTS public.create_roomsplit_fund_adjustment(UUID, TEXT, NUMERIC, TEXT, UUID, DATE);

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

-- 10. Update create_roomsplit_expense & update_roomsplit_expense with optional p_fund_id
DROP FUNCTION IF EXISTS public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB);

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

DROP FUNCTION IF EXISTS public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB);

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

REVOKE ALL ON FUNCTION
  public.get_roomsplit_single_fund_balance(UUID, UUID),
  public.create_roomsplit_group(TEXT, TEXT, NUMERIC, TEXT, TEXT),
  public.update_roomsplit_group_settings(UUID, TEXT, TEXT, TEXT, NUMERIC),
  public.customize_roomsplit_fund(UUID, UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, TEXT),
  public.create_roomsplit_additional_fund(UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, NUMERIC, TEXT, DATE),
  public.manage_roomsplit_member_fund(UUID, UUID, UUID, TEXT, NUMERIC, TEXT, DATE),
  public.create_roomsplit_fund_adjustment(UUID, TEXT, NUMERIC, TEXT, UUID, DATE, UUID),
  public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),
  public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
  public.get_roomsplit_single_fund_balance(UUID, UUID),
  public.create_roomsplit_group(TEXT, TEXT, NUMERIC, TEXT, TEXT),
  public.update_roomsplit_group_settings(UUID, TEXT, TEXT, TEXT, NUMERIC),
  public.customize_roomsplit_fund(UUID, UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, TEXT),
  public.create_roomsplit_additional_fund(UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, NUMERIC, TEXT, DATE),
  public.manage_roomsplit_member_fund(UUID, UUID, UUID, TEXT, NUMERIC, TEXT, DATE),
  public.create_roomsplit_fund_adjustment(UUID, TEXT, NUMERIC, TEXT, UUID, DATE, UUID),
  public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),
  public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID)
TO authenticated;

GRANT EXECUTE ON FUNCTION public.get_roomsplit_single_fund_balance(UUID, UUID) TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1
       FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename = 'group_funds'
     ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.group_funds;
  END IF;
END $$;
