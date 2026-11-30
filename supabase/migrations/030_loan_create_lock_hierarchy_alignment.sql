-- ============================================================================
-- Migration 030: Personal Loan Creation Lock-Hierarchy Alignment (Step 1 cont.)
-- Forward migration on top of Migrations 001-029.
-- Does NOT modify existing migration files 001-029.
--
-- Scope ONLY:
--   1. public.create_roomsplit_loan(UUID, UUID, UUID, NUMERIC, TEXT, DATE)
--
-- Lock Hierarchy & Concurrency Fix:
--   Previously, create_roomsplit_loan selected public.groups WITHOUT FOR UPDATE,
--   allowing personal loan creation to race with member removal/departure or
--   role changes in the same group.
--
--   Now it acquires public.groups FOR UPDATE BEFORE reading public.group_members
--   or inserting into public.personal_loans, and repeats all membership and
--   authorization checks after acquiring the group lock while preserving the
--   existing signature, return type, SECURITY DEFINER, search_path,
--   permissions, loan validation, and financial behavior.
-- ============================================================================

BEGIN;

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
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_group public.groups%ROWTYPE;
  v_borrower public.group_members%ROWTYPE;
  v_lender public.group_members%ROWTYPE;
  v_amount NUMERIC(14,2) := round(coalesce(p_amount, 0), 2);
  v_desc_check JSONB;
  v_desc TEXT;
  v_tx_date DATE := coalesce(p_loan_date, CURRENT_DATE);
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF p_group_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  -- Fast-fail membership and authorization checks before waiting on the group lock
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

  -- Canonical lock order: acquire public.groups FOR UPDATE BEFORE reading
  -- public.group_members or inserting into public.personal_loans
  SELECT * INTO v_group FROM public.groups WHERE id = p_group_id FOR UPDATE;
  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  -- Repeat membership and authorization checks AFTER acquiring the group lock
  IF NOT public.is_group_member(p_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;
  IF NOT (public.is_group_admin_or_co_admin(p_group_id) OR v_uid IN (p_borrower_id, p_lender_id)) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Members can only record personal loans that involve themselves.');
  END IF;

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

-- Preserve strict least-privilege permissions
REVOKE ALL ON FUNCTION public.create_roomsplit_loan(UUID, UUID, UUID, NUMERIC, TEXT, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_roomsplit_loan(UUID, UUID, UUID, NUMERIC, TEXT, DATE) TO authenticated;

COMMIT;
