-- =============================================================================
-- Migration 024: Consistent Multilingual Description Validation
-- =============================================================================
-- Enforces consistent, spam-resistant description validation across all RoomSplit
-- backend RPCs without altering existing table structure or historical records:
--   - Max 150 characters (rejects longer inputs instead of silently truncating)
--   - Supports English, Arabic, and Kurdish letters/digits/diacritics/joiners
--   - Allows normal punctuation, numbers, and symbols
--   - Rejects symbol-only, repeated-symbol, repeated-letter, short-repeat,
--     keyboard-mash, and low-diversity meaningless character spam
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.validate_roomsplit_description(
  p_input TEXT,
  p_required BOOLEAN DEFAULT TRUE,
  p_required_message TEXT DEFAULT 'Please enter a valid description.'
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, extensions
AS $$
DECLARE
  v_clean TEXT;
  v_compact TEXT;
  v_compact_lower TEXT;
  v_compact_len INT;
  v_i INT;
  v_ch TEXT;
  v_lower_ch TEXT;
  v_letter_re TEXT := E'^[A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u1E00-\u1EFF\u0621-\u064A\u066E-\u066F\u0671-\u06D3\u06D5\u06EE-\u06EF\u06FA-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]$';
  v_digit_re TEXT := E'^[0-9\u0660-\u0669\u06F0-\u06F9]$';
  v_mark_re TEXT := E'^[\u0300-\u036F\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E8\u06EA-\u06ED\u200C\u200D]$';
  v_letters_count INT := 0;
  v_digits_count INT := 0;
  v_symbols_count INT := 0;
  v_alnum_count INT := 0;
  v_unique_digits TEXT[] := ARRAY[]::TEXT[];
  v_unique_visible_chars TEXT[] := ARRAY[]::TEXT[];
  v_prev_symbol TEXT := NULL;
  v_same_symbol_run INT := 0;
  v_any_symbol_run INT := 0;
  v_prev_letter_lower TEXT := NULL;
  v_same_letter_run INT := 0;
  v_has_repeated_symbol BOOLEAN := FALSE;
  v_has_consecutive_symbols BOOLEAN := FALSE;
  v_has_repeated_letter BOOLEAN := FALSE;
  v_has_short_repeat BOOLEAN := FALSE;
  v_pat_len INT;
  v_spam_msg TEXT := 'Please enter a meaningful description without repeated symbols or spam characters.';
BEGIN
  v_clean := regexp_replace(coalesce(p_input, ''), E'[\x01-\x1F\x7F]+', ' ', 'g');
  v_clean := regexp_replace(v_clean, '[<>]', '', 'g');
  v_clean := trim(regexp_replace(v_clean, '[[:space:]]+', ' ', 'g'));

  IF v_clean = '' THEN
    IF coalesce(p_required, TRUE) THEN
      RETURN jsonb_build_object(
        'valid', FALSE,
        'value', '',
        'message', coalesce(nullif(trim(p_required_message), ''), 'Please enter a valid description.')
      );
    END IF;
    RETURN jsonb_build_object('valid', TRUE, 'value', '');
  END IF;

  IF char_length(v_clean) > 150 THEN
    RETURN jsonb_build_object(
      'valid', FALSE,
      'value', '',
      'message', 'Description must be 150 characters or less.'
    );
  END IF;

  v_compact := regexp_replace(v_clean, '[[:space:]]+', '', 'g');
  v_compact_len := char_length(v_compact);
  IF v_compact_len < 2 THEN
    RETURN jsonb_build_object(
      'valid', FALSE,
      'value', '',
      'message', 'Description must be at least 2 characters.'
    );
  END IF;

  FOR v_i IN 1..v_compact_len LOOP
    v_ch := substr(v_compact, v_i, 1);
    IF v_ch ~ v_letter_re THEN
      v_letters_count := v_letters_count + 1;
      v_lower_ch := lower(v_ch);
      v_any_symbol_run := 0;
      v_same_symbol_run := 0;
      v_prev_symbol := NULL;

      IF v_prev_letter_lower = v_lower_ch THEN
        v_same_letter_run := v_same_letter_run + 1;
      ELSE
        v_prev_letter_lower := v_lower_ch;
        v_same_letter_run := 1;
      END IF;
      IF v_same_letter_run >= 4 THEN
        v_has_repeated_letter := TRUE;
      END IF;

      IF NOT (v_lower_ch = ANY(v_unique_visible_chars)) THEN
        v_unique_visible_chars := array_append(v_unique_visible_chars, v_lower_ch);
      END IF;
    ELSIF v_ch ~ v_digit_re THEN
      v_digits_count := v_digits_count + 1;
      v_any_symbol_run := 0;
      v_same_symbol_run := 0;
      v_prev_symbol := NULL;
      v_prev_letter_lower := NULL;
      v_same_letter_run := 0;

      IF NOT (v_ch = ANY(v_unique_digits)) THEN
        v_unique_digits := array_append(v_unique_digits, v_ch);
      END IF;
      IF NOT (v_ch = ANY(v_unique_visible_chars)) THEN
        v_unique_visible_chars := array_append(v_unique_visible_chars, v_ch);
      END IF;
    ELSIF v_ch ~ v_mark_re THEN
      v_any_symbol_run := 0;
      v_same_symbol_run := 0;
      v_prev_symbol := NULL;
      v_prev_letter_lower := NULL;
      v_same_letter_run := 0;
    ELSE
      v_symbols_count := v_symbols_count + 1;
      v_lower_ch := lower(v_ch);
      v_prev_letter_lower := NULL;
      v_same_letter_run := 0;

      v_any_symbol_run := v_any_symbol_run + 1;
      IF v_any_symbol_run >= 5 THEN
        v_has_consecutive_symbols := TRUE;
      END IF;

      IF v_prev_symbol = v_ch THEN
        v_same_symbol_run := v_same_symbol_run + 1;
      ELSE
        v_prev_symbol := v_ch;
        v_same_symbol_run := 1;
      END IF;
      IF v_same_symbol_run >= 4 THEN
        v_has_repeated_symbol := TRUE;
      END IF;

      IF NOT (v_lower_ch = ANY(v_unique_visible_chars)) THEN
        v_unique_visible_chars := array_append(v_unique_visible_chars, v_lower_ch);
      END IF;
    END IF;
  END LOOP;

  v_alnum_count := v_letters_count + v_digits_count;
  IF v_alnum_count = 0 THEN
    RETURN jsonb_build_object('valid', FALSE, 'value', '', 'message', v_spam_msg);
  END IF;

  IF v_letters_count = 0 THEN
    IF v_symbols_count > 0
       OR v_digits_count < 2
       OR v_digits_count > 4
       OR coalesce(array_length(v_unique_digits, 1), 0) = 1 THEN
      RETURN jsonb_build_object('valid', FALSE, 'value', '', 'message', v_spam_msg);
    END IF;
  END IF;

  IF v_has_repeated_symbol
     OR v_has_consecutive_symbols
     OR (v_symbols_count >= 3 AND v_symbols_count > v_alnum_count) THEN
    RETURN jsonb_build_object('valid', FALSE, 'value', '', 'message', v_spam_msg);
  END IF;

  v_compact_lower := lower(v_compact);
  FOR v_pat_len IN 1..3 LOOP
    IF (v_compact_len % v_pat_len) = 0
       AND (v_compact_len / v_pat_len) >= 3
       AND v_compact_lower = repeat(substr(v_compact_lower, 1, v_pat_len), v_compact_len / v_pat_len) THEN
      v_has_short_repeat := TRUE;
      EXIT;
    END IF;
  END LOOP;

  IF v_has_repeated_letter
     OR v_has_short_repeat
     OR v_compact_lower ~ '(qwerty|asdfgh|zxcvbn|qazwsx|1234567)' THEN
    RETURN jsonb_build_object('valid', FALSE, 'value', '', 'message', v_spam_msg);
  END IF;

  IF v_compact_len >= 6 AND coalesce(array_length(v_unique_visible_chars, 1), 0) <= 2 THEN
    RETURN jsonb_build_object('valid', FALSE, 'value', '', 'message', v_spam_msg);
  END IF;

  RETURN jsonb_build_object('valid', TRUE, 'value', v_clean);
END;
$$;

-- 1. Group creation RPC (latest definition from migration 009)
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
  v_desc_check JSONB;
  v_desc TEXT;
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
  v_desc_check := public.validate_roomsplit_description(p_description, FALSE, 'Please enter a valid description.');
  IF NOT coalesce((v_desc_check->>'valid')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', v_desc_check->>'message');
  END IF;
  v_desc := coalesce(v_desc_check->>'value', '');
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

-- 2. Group settings update RPC (latest definition from migration 011)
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
  v_desc_check JSONB;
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
  END IF;

  IF p_description IS NOT NULL THEN
    v_desc_check := public.validate_roomsplit_description(p_description, FALSE, 'Please enter a valid description.');
    IF NOT coalesce((v_desc_check->>'valid')::BOOLEAN, FALSE) THEN
      RETURN jsonb_build_object('success', FALSE, 'message', v_desc_check->>'message');
    END IF;
    v_desc := coalesce(v_desc_check->>'value', '');
  END IF;

  IF p_expected_contribution IS NOT NULL THEN
    IF p_expected_contribution < 0 OR p_expected_contribution > 1000000000 THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid contribution target.');
    END IF;
  END IF;

  IF p_new_password IS NOT NULL AND char_length(trim(p_new_password)) > 0 THEN
    v_pass := trim(p_new_password);
    IF char_length(v_pass) < 4 OR char_length(v_pass) > 128 THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Password must be at least 4 characters long.');
    END IF;
  END IF;

  IF p_name IS NOT NULL THEN
    UPDATE public.groups SET name = v_name WHERE id = p_group_id;
  END IF;

  IF p_description IS NOT NULL THEN
    UPDATE public.groups SET description = v_desc WHERE id = p_group_id;
  END IF;

  IF p_expected_contribution IS NOT NULL THEN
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

  IF v_pass IS NOT NULL THEN
    UPDATE public.group_secrets
    SET password_hash = crypt(v_pass, gen_salt('bf', 8)),
        updated_at = NOW()
    WHERE group_id = p_group_id;
  END IF;

  RETURN jsonb_build_object('success', TRUE);
END;
$$;

-- 3. Customize fund RPC (latest definition from migration 011)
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
  v_desc_check JSONB;
  v_clean_desc TEXT;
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

  v_desc_check := public.validate_roomsplit_description(p_description, FALSE, 'Please enter a valid description.');
  IF NOT coalesce((v_desc_check->>'valid')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', v_desc_check->>'message');
  END IF;
  v_clean_desc := coalesce(v_desc_check->>'value', '');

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

-- 4. Create additional fund RPC (latest definition from migration 011)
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
  v_desc_check JSONB;
  v_clean_desc TEXT;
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

  v_desc_check := public.validate_roomsplit_description(p_description, FALSE, 'Please enter a valid description.');
  IF NOT coalesce((v_desc_check->>'valid')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', v_desc_check->>'message');
  END IF;
  v_clean_desc := coalesce(v_desc_check->>'value', '');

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

-- 5. Create expense RPC (latest definition from migration 011)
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
  v_desc_check JSONB;
  v_desc TEXT;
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

-- 6. Update expense RPC (latest definition from migration 014)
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

-- 7. Create personal loan RPC (latest definition from migration 006)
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
  v_desc_check JSONB;
  v_desc TEXT;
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
  v_desc_check := public.validate_roomsplit_description(p_description, TRUE, 'Please provide a reason or item description.');
  IF NOT coalesce((v_desc_check->>'valid')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', v_desc_check->>'message');
  END IF;
  v_desc := coalesce(v_desc_check->>'value', '');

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

REVOKE ALL ON FUNCTION
  public.validate_roomsplit_description(TEXT, BOOLEAN, TEXT),
  public.create_roomsplit_group(TEXT, TEXT, NUMERIC, TEXT, TEXT),
  public.update_roomsplit_group_settings(UUID, TEXT, TEXT, TEXT, NUMERIC),
  public.customize_roomsplit_fund(UUID, UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, TEXT),
  public.create_roomsplit_additional_fund(UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, NUMERIC, TEXT, DATE),
  public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),
  public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),
  public.create_roomsplit_loan(UUID, UUID, UUID, NUMERIC, TEXT, DATE)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
  public.validate_roomsplit_description(TEXT, BOOLEAN, TEXT),
  public.create_roomsplit_group(TEXT, TEXT, NUMERIC, TEXT, TEXT),
  public.update_roomsplit_group_settings(UUID, TEXT, TEXT, TEXT, NUMERIC),
  public.customize_roomsplit_fund(UUID, UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, TEXT),
  public.create_roomsplit_additional_fund(UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, NUMERIC, TEXT, DATE),
  public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),
  public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),
  public.create_roomsplit_loan(UUID, UUID, UUID, NUMERIC, TEXT, DATE)
TO authenticated;

GRANT EXECUTE ON FUNCTION
  public.validate_roomsplit_description(TEXT, BOOLEAN, TEXT)
TO service_role;

COMMIT;
