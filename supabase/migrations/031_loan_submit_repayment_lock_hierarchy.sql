-- ============================================================================
-- Migration 031: Loan Repayment Submission Lock-Hierarchy Alignment (Step 1 cont.)
-- Forward migration on top of Migrations 001-030.
-- Does NOT modify existing migration files 001-030.
--
-- Scope ONLY:
--   1. public.submit_roomsplit_loan_repayment(UUID, NUMERIC, DATE, TEXT)
--
-- Lock Hierarchy & Concurrency Fix:
--   Previously, submit_roomsplit_loan_repayment locked public.personal_loans
--   FOR UPDATE before reading public.groups (without FOR UPDATE), creating an
--   inverted lock/read order relative to member departure, group lifecycle,
--   and loan creation RPCs.
--
--   Now it follows the canonical lock hierarchy:
--     1) Unlocked peek on public.personal_loans to obtain v_group_id (no FOR UPDATE)
--        plus fast-fail authentication and membership check before waiting on locks.
--     2) Acquire public.groups FOR UPDATE FIRST.
--     3) Acquire public.personal_loans FOR UPDATE SECOND.
--     4) Repeat ALL authentication, membership, borrower authorization,
--        loan status, remaining balance, and pending repayment validations
--        AFTER acquiring both locks, preserving Migration 027's exact
--        overpayment guards, signature, permissions, and financial behavior.
-- ============================================================================

BEGIN;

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
  v_group_id UUID;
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

  -- Unlocked peek to obtain the loan's group_id before acquiring locks (no FOR UPDATE)
  SELECT pl.group_id
  INTO v_group_id
  FROM public.personal_loans pl
  WHERE pl.id = p_loan_id;

  IF v_group_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Loan contract not found.');
  END IF;

  -- Fast-fail pre-lock membership check; repeated after locks are acquired
  IF NOT public.is_group_member(v_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  -- Canonical lock order: 1) groups FOR UPDATE, 2) personal_loans FOR UPDATE
  SELECT * INTO v_group FROM public.groups WHERE id = v_group_id FOR UPDATE;
  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Loan contract not found.');
  END IF;

  SELECT * INTO v_loan FROM public.personal_loans WHERE id = p_loan_id FOR UPDATE;
  IF v_loan.id IS NULL OR v_loan.group_id <> v_group.id THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Loan contract not found.');
  END IF;

  -- Repeat ALL authentication, membership, borrower authorization, loan status,
  -- remaining balance, and pending repayment validations after acquiring the locks
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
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

-- Preserve strict least-privilege permissions
REVOKE ALL ON FUNCTION public.submit_roomsplit_loan_repayment(UUID, NUMERIC, DATE, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_roomsplit_loan_repayment(UUID, NUMERIC, DATE, TEXT) TO authenticated;

COMMIT;
