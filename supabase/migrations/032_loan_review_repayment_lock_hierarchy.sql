-- ============================================================================
-- Migration 032: Loan Repayment Review Lock-Hierarchy Alignment (Step 1 final)
-- Forward migration on top of Migrations 001-031.
-- Does NOT modify existing migration files 001-031.
--
-- Scope ONLY:
--   1. public.review_roomsplit_loan_repayment(UUID, TEXT)
--
-- Lock Hierarchy & Concurrency Fix:
--   Previously, review_roomsplit_loan_repayment locked public.loan_repayments
--   FOR UPDATE, then public.personal_loans FOR UPDATE, and read public.groups
--   without FOR UPDATE — inverting the canonical lock hierarchy relative to
--   member departure, group lifecycle, loan creation, and repayment submission.
--
--   Now it follows the canonical lock hierarchy:
--     1) Unlocked peek on public.loan_repayments + public.personal_loans to
--        obtain v_loan_id and v_group_id (no FOR UPDATE), plus fast-fail
--        authentication, decision, and membership checks before waiting on locks.
--     2) Acquire locks in exact canonical order:
--          1. public.groups FOR UPDATE
--          2. public.personal_loans FOR UPDATE
--          3. public.loan_repayments FOR UPDATE
--     3) Repeat authentication, membership, lender authorization, pending
--        repayment status, loan status, and remaining-balance validations after
--        acquiring all locks, preserving Migration 027's overpayment protection,
--        stale-repayment rejection workflow, signature, and permissions.
-- ============================================================================

BEGIN;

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
  v_loan_id UUID;
  v_group_id UUID;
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

  -- Unlocked peek to obtain loan_id and group_id before acquiring locks (no FOR UPDATE)
  SELECT lr.loan_id, pl.group_id
  INTO v_loan_id, v_group_id
  FROM public.loan_repayments lr
  LEFT JOIN public.personal_loans pl ON pl.id = lr.loan_id
  WHERE lr.id = p_repayment_id;

  IF v_loan_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Repayment record not found.');
  END IF;

  IF v_group_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Loan contract not found.');
  END IF;

  -- Fast-fail pre-lock membership check; repeated under locks below
  IF NOT public.is_group_member(v_group_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  -- Canonical lock order:
  --   1. groups FOR UPDATE
  --   2. personal_loans FOR UPDATE
  --   3. loan_repayments FOR UPDATE
  SELECT * INTO v_group FROM public.groups WHERE id = v_group_id FOR UPDATE;
  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Loan contract not found.');
  END IF;

  SELECT * INTO v_loan FROM public.personal_loans WHERE id = v_loan_id FOR UPDATE;
  IF v_loan.id IS NULL OR v_loan.group_id <> v_group.id THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Loan contract not found.');
  END IF;

  SELECT * INTO v_rep FROM public.loan_repayments WHERE id = p_repayment_id FOR UPDATE;
  IF v_rep.id IS NULL OR v_rep.loan_id <> v_loan.id THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Repayment record not found.');
  END IF;

  -- Repeat authentication, membership, lender authorization, pending repayment status,
  -- loan status, and remaining-balance validations after acquiring all locks
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF p_decision IS NULL OR p_decision NOT IN ('confirmed', 'rejected') THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid repayment review decision.');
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

-- Preserve strict least-privilege permissions
REVOKE ALL ON FUNCTION public.review_roomsplit_loan_repayment(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.review_roomsplit_loan_repayment(UUID, TEXT) TO authenticated;

COMMIT;
