-- ============================================================================
-- Migration 008: University Account Expiry & Automatic Group Lifecycle
-- Non-destructive migration: preserves all existing profiles, groups & ledger data
-- ============================================================================

-- 1. Permanent Account Expiry Column on public.profiles
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS account_expires_at DATE;

CREATE INDEX IF NOT EXISTS idx_profiles_account_expires_at
  ON public.profiles(account_expires_at)
  WHERE account_expires_at IS NOT NULL;

-- 2. Deterministic Academic Expiry Calculator (Sept -> July academic year; ends July 31)
-- Stage 1: 4 academic years remaining
-- Stage 2: 3 academic years remaining
-- Stage 3: 2 academic years remaining
-- Stage 4: 1 academic year remaining
-- Example: Stage 1 registered in November 2026 -> July 31, 2030 (2030-07-31).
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

  -- Jan..Jul registrations belong to the academic year ending July 31 of v_year.
  -- Aug..Dec registrations belong to the academic year starting Sept of v_year (ending July 31 of v_year + 1).
  IF v_month <= 7 THEN
    v_exp_year := v_year + (v_remaining - 1);
  ELSE
    v_exp_year := v_year + v_remaining;
  END IF;

  RETURN make_date(v_exp_year, 7, 31);
END;
$$;

-- 3. One-time backfill for existing accounts that do not yet have account_expires_at
UPDATE public.profiles
SET account_expires_at = public.calculate_university_account_expiry(university_stage, created_at)
WHERE account_expires_at IS NULL
  AND university_stage IN ('Stage 1', 'Stage 2', 'Stage 3', 'Stage 4');

-- 4. Lock account_expires_at permanently once set (repeating a year NEVER extends expiry)
CREATE OR REPLACE FUNCTION public.enforce_immutable_account_expiry()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.account_expires_at IS NULL
       AND NEW.university_stage IN ('Stage 1', 'Stage 2', 'Stage 3', 'Stage 4') THEN
      NEW.account_expires_at := public.calculate_university_account_expiry(
        NEW.university_stage,
        coalesce(NEW.created_at, NOW())
      );
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: Never recalculate or extend once account_expires_at has been stored
  IF OLD.account_expires_at IS NOT NULL THEN
    NEW.account_expires_at := OLD.account_expires_at;
  ELSIF NEW.account_expires_at IS NULL
        AND NEW.university_stage IN ('Stage 1', 'Stage 2', 'Stage 3', 'Stage 4') THEN
    NEW.account_expires_at := public.calculate_university_account_expiry(
      NEW.university_stage,
      coalesce(OLD.created_at, NEW.created_at, NOW())
    );
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_profiles_lock_account_expires_at ON public.profiles;
CREATE TRIGGER trg_profiles_lock_account_expires_at
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_immutable_account_expiry();

-- 5. Active Account Check & Immediate RLS Access Revocation on Expiry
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

CREATE OR REPLACE FUNCTION public.is_group_member(p_group_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.group_members gm
    JOIN public.profiles p ON p.id = gm.user_id
    WHERE gm.group_id = p_group_id
      AND gm.user_id = auth.uid()
      AND (p.account_expires_at IS NULL OR p.account_expires_at > CURRENT_DATE)
  );
$$;

CREATE OR REPLACE FUNCTION public.is_group_admin_or_co_admin(p_group_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.group_members gm
    JOIN public.profiles p ON p.id = gm.user_id
    WHERE gm.group_id = p_group_id
      AND gm.user_id = auth.uid()
      AND gm.role IN ('main_admin', 'co_admin')
      AND (p.account_expires_at IS NULL OR p.account_expires_at > CURRENT_DATE)
  );
$$;

CREATE OR REPLACE FUNCTION public.is_group_main_admin(p_group_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.group_members gm
    JOIN public.profiles p ON p.id = gm.user_id
    WHERE gm.group_id = p_group_id
      AND gm.user_id = auth.uid()
      AND gm.role = 'main_admin'
      AND (p.account_expires_at IS NULL OR p.account_expires_at > CURRENT_DATE)
  );
$$;

-- 6. Preserve Historical Financial Records When Expired User Profiles/Auth Rows Are Deleted
-- Financial ledger tables already preserve member UUID + name snapshots and cascade when a GROUP is deleted.
-- Removing auth.users FK constraints on ledger tables ensures deleting an expired user removes personal
-- profile & auth data without cascade-deleting or blocking group financial history.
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

-- 7. Update Auth, Registration & Profile RPCs for Permanent Expiry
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
  v_expires_at DATE;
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
  v_expires_at := public.calculate_university_account_expiry(v_stage, NOW());

  INSERT INTO public.profiles (id, name, username, university_stage, account_expires_at, auth_email, phone, room_number)
  VALUES (v_uid, v_name, v_username, v_stage, v_expires_at, v_auth_email, '', '')
  ON CONFLICT (id) DO UPDATE SET
    name = EXCLUDED.name,
    username = EXCLUDED.username,
    university_stage = EXCLUDED.university_stage,
    account_expires_at = coalesce(public.profiles.account_expires_at, EXCLUDED.account_expires_at),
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
      'account_expires_at', v_profile.account_expires_at,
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
  v_expires_at DATE;
BEGIN
  IF char_length(v_lower) < 1 THEN
    RETURN jsonb_build_object('found', FALSE);
  END IF;

  SELECT username,
         coalesce(auth_email, lower(username) || '@users.roomsplit.app'),
         account_expires_at
  INTO v_found_username, v_auth_email, v_expires_at
  FROM public.profiles
  WHERE LOWER(username) = v_lower
  LIMIT 1;

  IF v_found_username IS NULL THEN
    RETURN jsonb_build_object('found', FALSE);
  END IF;

  IF v_expires_at IS NOT NULL AND CURRENT_DATE >= v_expires_at THEN
    RETURN jsonb_build_object(
      'found', FALSE,
      'expired', TRUE,
      'account_expires_at', v_expires_at,
      'message', 'This university account has expired and can no longer access RoomSplit.'
    );
  END IF;

  RETURN jsonb_build_object('found', TRUE, 'auth_email', v_auth_email);
END;
$$;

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
  v_existing public.profiles%ROWTYPE;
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

  SELECT * INTO v_existing FROM public.profiles WHERE id = v_uid;
  IF v_existing.id IS NOT NULL
     AND v_existing.account_expires_at IS NOT NULL
     AND CURRENT_DATE >= v_existing.account_expires_at THEN
    RAISE EXCEPTION 'This university account has expired.';
  END IF;

  -- Never extend or recalculate account_expires_at when updating profile/stage
  INSERT INTO public.profiles (id, name, phone, room_number, university_stage, account_expires_at)
  VALUES (
    v_uid,
    v_name,
    v_phone,
    v_room,
    v_stage,
    public.calculate_university_account_expiry(v_stage, NOW())
  )
  ON CONFLICT (id) DO UPDATE SET
    name = EXCLUDED.name,
    phone = EXCLUDED.phone,
    room_number = EXCLUDED.room_number,
    university_stage = coalesce(EXCLUDED.university_stage, public.profiles.university_stage),
    account_expires_at = coalesce(
      public.profiles.account_expires_at,
      public.calculate_university_account_expiry(
        coalesce(EXCLUDED.university_stage, public.profiles.university_stage),
        public.profiles.created_at
      )
    ),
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
  IF v_profile.account_expires_at IS NOT NULL AND CURRENT_DATE >= v_profile.account_expires_at THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This university account has expired and can no longer join groups.');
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

-- 8. Server-Side Lifecycle Audit & Pending Auth Deletion Tables (Service-Role Only)
CREATE TABLE IF NOT EXISTS public.lifecycle_cleanup_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  as_of_date DATE NOT NULL,
  dry_run BOOLEAN NOT NULL DEFAULT TRUE,
  summary JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS public.pending_auth_deletions (
  user_id UUID PRIMARY KEY,
  expired_on DATE NOT NULL,
  queued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

ALTER TABLE public.lifecycle_cleanup_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pending_auth_deletions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.lifecycle_cleanup_runs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.pending_auth_deletions FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.lifecycle_cleanup_runs TO service_role;
GRANT ALL ON public.pending_auth_deletions TO service_role;

-- 9. Idempotent Server-Side Account Expiry & Group Lifecycle Processor
-- Defaults to p_dry_run := TRUE so dry-run reports affected accounts/groups without deleting anything.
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
  -- Serialize lifecycle runs to guard against concurrent duplicate execution
  PERFORM pg_advisory_xact_lock(70072026);

  -- Step 1: Collect all expired accounts as of v_as_of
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

  -- Step 2: Evaluate every group touched by an expired user (or empty of active members)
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
      -- No active eligible members remain -> permanently delete ONLY this group & its data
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
      -- At least one active eligible member remains -> keep group & all financial history intact
      v_preserved_group_count := v_preserved_group_count + 1;
      v_preserved_groups := v_preserved_groups || jsonb_build_array(
        jsonb_build_object(
          'group_id', v_grp.id,
          'group_name', v_grp.name,
          'remaining_active_count', v_active_count
        )
      );

      -- Record expired membership removals for this group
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

      -- Check whether Main Admin expired or is no longer an active eligible member
      IF NOT EXISTS (
        SELECT 1
        FROM public.group_members gm
        JOIN public.profiles p ON p.id = gm.user_id
        WHERE gm.group_id = v_grp.id
          AND gm.user_id = v_grp.main_admin_id
          AND (p.account_expires_at IS NULL OR p.account_expires_at > v_as_of)
      ) THEN
        -- Priority: earliest-joined active Co-Admin first, then earliest-joined active Member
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
            -- Remove expired memberships first & clear any stale main_admin role to satisfy unique index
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
        -- Current Main Admin remains active; remove only expired members from group_members
        IF NOT v_dry_run AND array_length(v_expired_user_ids, 1) IS NOT NULL THEN
          DELETE FROM public.group_members
          WHERE group_id = v_grp.id
            AND user_id = ANY(v_expired_user_ids);
        END IF;
      END IF;
    END IF;
  END LOOP;

  -- Step 3: Delete expired personal profiles & queue Supabase Auth user deletion (Execute mode ONLY)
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

-- Restrict lifecycle execution strictly to privileged service_role (never anon or authenticated clients)
REVOKE ALL ON FUNCTION public.process_roomsplit_account_lifecycle(BOOLEAN, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_roomsplit_account_lifecycle(BOOLEAN, DATE) TO service_role;

REVOKE ALL ON FUNCTION public.enforce_immutable_account_expiry() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.resolve_roomsplit_login(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_roomsplit_login(TEXT) TO anon, authenticated;

REVOKE ALL ON FUNCTION
  public.calculate_university_account_expiry(TEXT, TIMESTAMPTZ),
  public.is_roomsplit_account_active(UUID, DATE),
  public.is_group_member(UUID),
  public.is_group_admin_or_co_admin(UUID),
  public.is_group_main_admin(UUID),
  public.register_roomsplit_account(TEXT, TEXT, TEXT),
  public.update_roomsplit_profile(TEXT, TEXT, TEXT, TEXT),
  public.create_roomsplit_group(TEXT, TEXT, NUMERIC, TEXT, TEXT),
  public.join_roomsplit_group(TEXT, TEXT)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
  public.calculate_university_account_expiry(TEXT, TIMESTAMPTZ),
  public.is_roomsplit_account_active(UUID, DATE),
  public.is_group_member(UUID),
  public.is_group_admin_or_co_admin(UUID),
  public.is_group_main_admin(UUID),
  public.register_roomsplit_account(TEXT, TEXT, TEXT),
  public.update_roomsplit_profile(TEXT, TEXT, TEXT, TEXT),
  public.create_roomsplit_group(TEXT, TEXT, NUMERIC, TEXT, TEXT),
  public.join_roomsplit_group(TEXT, TEXT)
TO authenticated;

GRANT EXECUTE ON FUNCTION public.is_roomsplit_account_active(UUID, DATE) TO service_role;

-- ============================================================================
-- SCHEDULED CLEANUP SETUP (DRY-RUN BY DEFAULT — DO NOT ENABLE PERMANENT
-- DELETION UNTIL DRY-RUN RESULTS HAVE BEEN REVIEWED AND APPROVED)
-- ============================================================================
-- Option A (pg_cron in Supabase SQL Editor — runs daily at 00:15 UTC in DRY-RUN mode):
--   SELECT cron.schedule(
--     'roomsplit-account-lifecycle-dry-run',
--     '15 0 * * *',
--     $$SELECT public.process_roomsplit_account_lifecycle(TRUE, CURRENT_DATE);$$
--   );
--
-- Option B (Edge Function `account-lifecycle-cleanup` invoked by Supabase Scheduled Cron):
--   Keep Edge Function secret ENABLE_PERMANENT_ACCOUNT_DELETION="false" while reviewing dry-run logs
--   in `public.lifecycle_cleanup_runs`.
