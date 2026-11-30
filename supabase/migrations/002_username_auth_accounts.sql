-- ============================================================================
-- RoomSplit Migration 002: Username + Password + University Stage Accounts
-- Safe, non-destructive migration: preserves all existing tables and data.
-- Run in Supabase Dashboard -> SQL Editor (or `supabase db push`).
-- Prerequisite: In Supabase Authentication -> Providers -> Email:
--   Enable Email provider and DISABLE "Confirm email" so students can sign up
--   and log in immediately with Username + Password without needing an email inbox.
-- ============================================================================

-- 1. Extend public.profiles non-destructively
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS username TEXT,
  ADD COLUMN IF NOT EXISTS university_stage TEXT,
  ADD COLUMN IF NOT EXISTS auth_email TEXT;

ALTER TABLE public.profiles
  ALTER COLUMN phone SET DEFAULT '',
  ALTER COLUMN room_number SET DEFAULT '';

-- Relax legacy non-empty phone/room checks so new accounts only require full name, username, password & stage
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON c.conrelid = t.oid
    JOIN pg_namespace n ON t.relnamespace = n.oid
    WHERE n.nspname = 'public'
      AND t.relname = 'profiles'
      AND c.contype = 'c'
      AND (
        pg_get_constraintdef(c.oid) ILIKE '%phone%'
        OR pg_get_constraintdef(c.oid) ILIKE '%room_number%'
        OR pg_get_constraintdef(c.oid) ILIKE '%university_stage%'
        OR pg_get_constraintdef(c.oid) ILIKE '%username%'
      )
  LOOP
    EXECUTE format('ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_phone_len_check CHECK (char_length(trim(phone)) <= 24),
  ADD CONSTRAINT profiles_room_len_check CHECK (char_length(trim(room_number)) <= 40),
  ADD CONSTRAINT profiles_university_stage_check CHECK (
    university_stage IS NULL OR university_stage IN ('Stage 1', 'Stage 2', 'Stage 3', 'Stage 4')
  ),
  ADD CONSTRAINT profiles_username_format_check CHECK (
    username IS NULL OR (
      char_length(username) BETWEEN 3 AND 30
      AND username ~ '^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$'
      AND position('..' IN username) = 0
    )
  );

-- Enforce case-insensitive unique usernames while keeping legacy NULL rows intact
CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_username_lower
  ON public.profiles (LOWER(username))
  WHERE username IS NOT NULL;

-- 2. Extend public.group_members non-destructively
ALTER TABLE public.group_members
  ADD COLUMN IF NOT EXISTS username TEXT,
  ADD COLUMN IF NOT EXISTS university_stage TEXT;

ALTER TABLE public.group_members
  ALTER COLUMN phone SET DEFAULT '',
  ALTER COLUMN room_number SET DEFAULT '';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON c.conrelid = t.oid
    JOIN pg_namespace n ON t.relnamespace = n.oid
    WHERE n.nspname = 'public' AND t.relname = 'group_members' AND c.conname = 'group_members_university_stage_check'
  ) THEN
    ALTER TABLE public.group_members
      ADD CONSTRAINT group_members_university_stage_check CHECK (
        university_stage IS NULL OR university_stage IN ('Stage 1', 'Stage 2', 'Stage 3', 'Stage 4')
      );
  END IF;
END $$;

-- 3. Backend-supported username availability check (case-insensitive)
CREATE OR REPLACE FUNCTION public.check_roomsplit_username_available(
  p_username TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_clean TEXT := trim(coalesce(p_username, ''));
  v_lower TEXT := lower(v_clean);
BEGIN
  IF char_length(v_clean) < 3 OR char_length(v_clean) > 30 THEN
    RETURN jsonb_build_object(
      'available', FALSE,
      'message', 'Username must be between 3 and 30 characters.'
    );
  END IF;

  IF v_clean !~ '^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$' OR position('..' IN v_clean) > 0 THEN
    RETURN jsonb_build_object(
      'available', FALSE,
      'message', 'Username can only contain letters, numbers, dots, underscores, and hyphens.'
    );
  END IF;

  IF EXISTS (SELECT 1 FROM public.profiles WHERE LOWER(username) = v_lower) THEN
    RETURN jsonb_build_object(
      'available', FALSE,
      'message', 'This username is already taken. Please choose another one.'
    );
  END IF;

  RETURN jsonb_build_object(
    'available', TRUE,
    'normalized_username', v_lower,
    'auth_email', v_lower || '@users.roomsplit.app'
  );
END;
$$;

-- 4. Save registered account profile after Supabase Auth signUp
CREATE OR REPLACE FUNCTION public.register_roomsplit_account(
  p_full_name TEXT,
  p_username TEXT,
  p_university_stage TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_name TEXT := left(regexp_replace(trim(coalesce(p_full_name, '')), '[<>]', '', 'g'), 80);
  v_username TEXT := trim(coalesce(p_username, ''));
  v_lower TEXT := lower(v_username);
  v_stage TEXT := trim(coalesce(p_university_stage, ''));
  v_auth_email TEXT;
  v_profile public.profiles%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication session required.');
  END IF;

  IF char_length(v_name) < 1 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please enter your full name.');
  END IF;

  IF char_length(v_username) < 3 OR char_length(v_username) > 30
     OR v_username !~ '^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$'
     OR position('..' IN v_username) > 0 THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Username must be 3–30 characters using letters, numbers, dots, underscores, or hyphens.'
    );
  END IF;

  IF v_stage NOT IN ('Stage 1', 'Stage 2', 'Stage 3', 'Stage 4') THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please select your university stage (Stage 1–Stage 4).');
  END IF;

  IF EXISTS (SELECT 1 FROM public.profiles WHERE LOWER(username) = v_lower AND id <> v_uid) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This username is already taken. Please choose another one.');
  END IF;

  v_auth_email := v_lower || '@users.roomsplit.app';

  INSERT INTO public.profiles (id, name, username, university_stage, auth_email, phone, room_number)
  VALUES (v_uid, v_name, v_username, v_stage, v_auth_email, '', '')
  ON CONFLICT (id) DO UPDATE SET
    name = EXCLUDED.name,
    username = EXCLUDED.username,
    university_stage = EXCLUDED.university_stage,
    auth_email = EXCLUDED.auth_email,
    updated_at = NOW()
  RETURNING * INTO v_profile;

  UPDATE public.group_members
  SET display_name = v_name,
      username = v_username,
      university_stage = v_stage
  WHERE user_id = v_uid;

  UPDATE public.contributions SET member_name = v_name WHERE member_id = v_uid;
  UPDATE public.fund_requests SET member_name = v_name WHERE member_id = v_uid;

  RETURN jsonb_build_object(
    'success', TRUE,
    'profile', jsonb_build_object(
      'id', v_profile.id,
      'name', v_profile.name,
      'username', v_profile.username,
      'university_stage', v_profile.university_stage,
      'phone', v_profile.phone,
      'room_number', v_profile.room_number,
      'created_at', v_profile.created_at,
      'updated_at', v_profile.updated_at
    )
  );
EXCEPTION WHEN unique_violation THEN
  RETURN jsonb_build_object('success', FALSE, 'message', 'This username is already taken. Please choose another one.');
END;
$$;

-- 5. Backend-supported username lookup for Supabase Auth login
CREATE OR REPLACE FUNCTION public.resolve_roomsplit_login(
  p_username TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_lower TEXT := lower(trim(coalesce(p_username, '')));
  v_auth_email TEXT;
  v_found_username TEXT;
BEGIN
  IF char_length(v_lower) < 1 THEN
    RETURN jsonb_build_object('found', FALSE);
  END IF;

  SELECT username, coalesce(auth_email, lower(username) || '@users.roomsplit.app')
  INTO v_found_username, v_auth_email
  FROM public.profiles
  WHERE LOWER(username) = v_lower
  LIMIT 1;

  IF v_found_username IS NULL THEN
    RETURN jsonb_build_object('found', FALSE);
  END IF;

  RETURN jsonb_build_object('found', TRUE, 'auth_email', v_auth_email);
END;
$$;

-- 6. Update profile editing RPC so stage/name/optional phone & room sync cleanly
DROP FUNCTION IF EXISTS public.update_roomsplit_profile(TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.update_roomsplit_profile(
  p_name TEXT,
  p_phone TEXT DEFAULT '',
  p_room_number TEXT DEFAULT '',
  p_university_stage TEXT DEFAULT NULL
)
RETURNS public.profiles
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_name TEXT := left(regexp_replace(trim(coalesce(p_name, '')), '[<>]', '', 'g'), 80);
  v_phone TEXT := left(regexp_replace(trim(coalesce(p_phone, '')), '[^0-9+\-\s()]', '', 'g'), 24);
  v_room TEXT := left(regexp_replace(trim(coalesce(p_room_number, '')), '[<>]', '', 'g'), 40);
  v_stage TEXT := nullif(trim(coalesce(p_university_stage, '')), '');
  v_profile public.profiles%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;
  IF char_length(v_name) < 1 THEN
    RAISE EXCEPTION 'Full name is required';
  END IF;
  IF v_stage IS NOT NULL AND v_stage NOT IN ('Stage 1', 'Stage 2', 'Stage 3', 'Stage 4') THEN
    RAISE EXCEPTION 'Invalid university stage';
  END IF;

  INSERT INTO public.profiles (id, name, phone, room_number, university_stage)
  VALUES (v_uid, v_name, v_phone, v_room, v_stage)
  ON CONFLICT (id) DO UPDATE SET
    name = EXCLUDED.name,
    phone = EXCLUDED.phone,
    room_number = EXCLUDED.room_number,
    university_stage = coalesce(EXCLUDED.university_stage, public.profiles.university_stage),
    updated_at = NOW()
  RETURNING * INTO v_profile;

  UPDATE public.group_members
  SET display_name = v_name,
      phone = v_phone,
      room_number = v_room,
      university_stage = v_profile.university_stage
  WHERE user_id = v_uid;

  UPDATE public.contributions SET member_name = v_name WHERE member_id = v_uid;
  UPDATE public.fund_requests SET member_name = v_name WHERE member_id = v_uid;

  RETURN v_profile;
END;
$$;

-- 7. Update create_roomsplit_group & join_roomsplit_group so username & university_stage copy to group_members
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
  v_uid UUID := auth.uid();
  v_profile public.profiles%ROWTYPE;
  v_clean_code TEXT := upper(trim(coalesce(p_code, '')));
  v_formatted_code TEXT;
  v_pass TEXT := trim(coalesce(p_password, ''));
  v_group public.groups%ROWTYPE;
  v_secret public.group_secrets%ROWTYPE;
  v_detail TEXT;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_uid;
  IF v_profile.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please create an account first to join the room.');
  END IF;

  v_formatted_code := CASE WHEN v_clean_code LIKE 'RS-%' THEN v_clean_code ELSE 'RS-' || v_clean_code END;

  SELECT * INTO v_group FROM public.groups WHERE upper(code) IN (v_formatted_code, v_clean_code) LIMIT 1;
  IF v_group.id IS NOT NULL THEN
    SELECT * INTO v_secret FROM public.group_secrets WHERE group_id = v_group.id;
  END IF;

  IF v_group.id IS NULL OR v_secret.password_hash IS NULL OR v_secret.password_hash <> crypt(v_pass, v_secret.password_hash) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid room code or password.');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.group_members WHERE group_id = v_group.id AND user_id = v_uid) THEN
    INSERT INTO public.group_members (
      group_id, user_id, display_name, username, university_stage, phone, room_number, role
    )
    VALUES (
      v_group.id, v_uid, v_profile.name, v_profile.username, v_profile.university_stage,
      coalesce(v_profile.phone, ''), coalesce(v_profile.room_number, ''), 'member'
    );

    INSERT INTO public.contributions (group_id, member_id, member_name, expected_amount, confirmed_amount, status)
    VALUES (v_group.id, v_uid, v_profile.name, coalesce(v_group.expected_contribution_per_member, 10000), 0, 'pending')
    ON CONFLICT (group_id, member_id) DO NOTHING;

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

-- 8. Grants
GRANT EXECUTE ON FUNCTION
  public.check_roomsplit_username_available(TEXT),
  public.resolve_roomsplit_login(TEXT)
TO anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.register_roomsplit_account(TEXT, TEXT, TEXT),
  public.update_roomsplit_profile(TEXT, TEXT, TEXT, TEXT),
  public.create_roomsplit_group(TEXT, TEXT, NUMERIC, TEXT, TEXT),
  public.join_roomsplit_group(TEXT, TEXT)
TO authenticated;
