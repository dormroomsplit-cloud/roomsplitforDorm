-- ============================================================================
-- Migration 027: Loan Repayment Overpayment & Legacy RPC Guards
-- Forward migration on top of Migrations 001-026.
-- Does NOT modify existing migration files 001-026.
--
-- Fixes loan repayment safety risks:
--   1. Removes the +0.01 tolerance in submit_roomsplit_loan_repayment so zero
--      available balance and any amount exceeding exact remaining unconfirmed
--      balance are rejected.
--   2. Guards confirmation in review_roomsplit_loan_repayment against settled
--      loans, zero remaining balance, and repayments exceeding remaining debt,
--      while preserving rejection of stale pending repayments.
--   3. Revokes PUBLIC, anon, and authenticated execution of the unused legacy
--      record_roomsplit_loan_repayment RPC.
--   4. Preserves existing functionality and permissions for active repayment RPCs.
-- ============================================================================

BEGIN;

-- 1. Strict available-balance validation on borrower repayment submission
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
  IF v_available <= 0 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'All remaining loan balance is already covered by pending repayments awaiting confirmation.');
  END IF;

  IF v_amount > v_available THEN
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

-- 2. Strict overpayment & settled guards on lender confirmation (preserving stale rejection)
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
    IF v_loan.status = 'settled' OR v_loan.remaining_amount <= 0 THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'This loan has already been settled.');
    END IF;

    IF v_rep.amount > v_loan.remaining_amount THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Repayment amount exceeds remaining debt.');
    END IF;

    v_new_remaining := round(v_loan.remaining_amount - v_rep.amount, 2);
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

-- 3. Preserve permissions for active repayment RPCs & revoke unused legacy RPC
REVOKE ALL ON FUNCTION
  public.submit_roomsplit_loan_repayment(UUID, NUMERIC, DATE, TEXT),
  public.review_roomsplit_loan_repayment(UUID, TEXT)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
  public.submit_roomsplit_loan_repayment(UUID, NUMERIC, DATE, TEXT),
  public.review_roomsplit_loan_repayment(UUID, TEXT)
TO authenticated;

DO $$
DECLARE
  v_fn RECORD;
BEGIN
  IF pg_catalog.to_regprocedure('public.record_roomsplit_loan_repayment(uuid, numeric, date, text)') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.record_roomsplit_loan_repayment(UUID, NUMERIC, DATE, TEXT) FROM PUBLIC, anon, authenticated;';
  END IF;

  -- Also revoke any other legacy overload of record_roomsplit_loan_repayment if present
  FOR v_fn IN
    SELECT p.oid, pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'record_roomsplit_loan_repayment'
      AND p.oid IS DISTINCT FROM pg_catalog.to_regprocedure('public.record_roomsplit_loan_repayment(uuid, numeric, date, text)')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION public.record_roomsplit_loan_repayment(%s) FROM PUBLIC, anon, authenticated',
      v_fn.identity_args
    );
  END LOOP;
END
$$;

COMMIT;
