-- ============================================================================
-- Migration 035: Safe Manual Member Departure & Historical Financial Isolation
-- Forward migration on top of Migrations 001-034.
-- Does NOT modify existing migration files 001-034.
--
-- Scope:
--   1. Extends roomsplit_internal.archive_operation_contexts and the archive
--      protection triggers (trg_protect_archive_snapshots,
--      trg_protect_group_funds, trg_enforce_archived_period_immutability)
--      with a strictly scoped 'member_departure_rotation' operation context
--      that permits ONLY identity/reference/name rotation and single departed-key
--      removal from group_funds.member_targets — never financial values,
--      amounts, dates, or statuses.
--   2. Adds private helper roomsplit_internal.execute_manual_member_departure
--      to compute and record departed_member_write_offs BEFORE rotating
--      historical references to a fresh synthetic former_member_id with
--      'Former Member', remove group_funds.member_targets key, delete pending
--      fund_requests, rotate reviewed fund_requests, rotate member opening
--      snapshots, preserve all amounts/dates/statuses/totals, and keep
--      existing activity logs & actor names unchanged.
--   3. Updates public.leave_roomsplit_group(UUID) and
--      public.remove_roomsplit_member(UUID, UUID) to:
--        - Acquire public.groups FOR UPDATE FIRST.
--        - Revalidate authentication, membership, authorization, and archive
--          cutoff state after locking.
--        - Block departure if the member has any open personal loan OR any
--          pending loan repayment involving them (even on a settled loan),
--          without rejecting or modifying pending repayments.
--        - Execute safe manual departure & identity rotation so Migration 033's
--          rejoin isolation stays intact and clean rejoins start fresh.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. Extend Internal Operation Contexts for Narrowly Scoped Identity Rotation
-- ============================================================================
DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class cl ON cl.oid = c.conrelid
    JOIN pg_namespace ns ON ns.oid = cl.relnamespace
    WHERE ns.nspname = 'roomsplit_internal'
      AND cl.relname = 'archive_operation_contexts'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%operation_type%'
  LOOP
    EXECUTE format(
      'ALTER TABLE roomsplit_internal.archive_operation_contexts DROP CONSTRAINT IF EXISTS %I',
      v_con.conname
    );
  END LOOP;

  ALTER TABLE roomsplit_internal.archive_operation_contexts
    ADD CONSTRAINT archive_operation_contexts_operation_type_check
    CHECK (operation_type IN ('financial_archive', 'account_lifecycle', 'member_departure_rotation'));
END
$$;

-- 1a. Archive opening snapshots: allow member_departure_rotation ONLY to rotate
--     member identity UUIDs (+ updated_at) on member-keyed snapshot tables.
CREATE OR REPLACE FUNCTION public.trg_protect_archive_snapshots()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, roomsplit_internal
AS $$
DECLARE
  v_group_id UUID;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.group_id IS DISTINCT FROM OLD.group_id THEN
    RAISE EXCEPTION 'Cannot change group_id on archive snapshot table %.%.', TG_TABLE_SCHEMA, TG_TABLE_NAME;
  END IF;

  v_group_id := CASE
    WHEN TG_OP = 'INSERT' THEN NEW.group_id
    ELSE OLD.group_id
  END;

  IF roomsplit_internal.is_valid_operation_context(
       v_group_id,
       ARRAY['financial_archive', 'account_lifecycle']
     ) THEN
    RETURN coalesce(NEW, OLD);
  END IF;

  IF roomsplit_internal.is_valid_operation_context(
       v_group_id,
       ARRAY['member_departure_rotation']
     ) THEN
    IF TG_OP <> 'UPDATE' THEN
      RAISE EXCEPTION 'member_departure_rotation may only update member identity references on %.%.', TG_TABLE_SCHEMA, TG_TABLE_NAME;
    END IF;

    IF TG_TABLE_NAME IN ('member_fund_opening_snapshots', 'member_ledger_opening_snapshots') THEN
      IF (pg_catalog.to_jsonb(NEW) - ARRAY['member_id', 'updated_at'])
           IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['member_id', 'updated_at']) THEN
        RAISE EXCEPTION 'member_departure_rotation cannot modify financial values on %.%.', TG_TABLE_SCHEMA, TG_TABLE_NAME;
      END IF;
      RETURN NEW;
    ELSIF TG_TABLE_NAME = 'member_settlement_pair_opening_snapshots' THEN
      IF (pg_catalog.to_jsonb(NEW) - ARRAY['from_member_id', 'to_member_id', 'updated_at'])
           IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['from_member_id', 'to_member_id', 'updated_at']) THEN
        RAISE EXCEPTION 'member_departure_rotation cannot modify financial values on %.%.', TG_TABLE_SCHEMA, TG_TABLE_NAME;
      END IF;
      IF NEW.from_member_id IS DISTINCT FROM OLD.from_member_id
         AND NEW.to_member_id IS DISTINCT FROM OLD.to_member_id THEN
        RAISE EXCEPTION 'member_departure_rotation may rotate only one counterparty per settlement pair snapshot.';
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  RAISE EXCEPTION 'Direct mutation of %.% is forbidden without a valid archive or lifecycle operation context.', TG_TABLE_SCHEMA, TG_TABLE_NAME;
END;
$$;

ALTER FUNCTION public.trg_protect_archive_snapshots() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.trg_protect_archive_snapshots()
  FROM PUBLIC, anon, authenticated, service_role;

-- 1b. Group funds: allow member_departure_rotation ONLY to remove the departing
--     member's key from member_targets (created_by / updated_by remain immutable).
CREATE OR REPLACE FUNCTION public.trg_protect_group_funds()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, roomsplit_internal
AS $$
DECLARE
  v_group_id UUID;
  v_has_valid_ctx BOOLEAN := FALSE;
  v_old_key_count INT := 0;
  v_new_key_count INT := 0;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'Changing group_funds.id is forbidden.';
    END IF;

    IF NEW.group_id IS DISTINCT FROM OLD.group_id THEN
      RAISE EXCEPTION 'Changing group_funds.group_id is forbidden.';
    END IF;

    v_has_valid_ctx := roomsplit_internal.is_valid_operation_context(
      OLD.group_id,
      ARRAY['financial_archive', 'account_lifecycle']
    );

    IF v_has_valid_ctx THEN
      RETURN NEW;
    END IF;

    IF roomsplit_internal.is_valid_operation_context(
         OLD.group_id,
         ARRAY['member_departure_rotation']
       ) THEN
      IF (pg_catalog.to_jsonb(NEW) - ARRAY['member_targets'])
           IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['member_targets']) THEN
        RAISE EXCEPTION 'member_departure_rotation cannot modify group_funds financial, structural, or audit actor fields.';
      END IF;

      SELECT count(*)::INT INTO v_old_key_count FROM pg_catalog.jsonb_object_keys(coalesce(OLD.member_targets, '{}'::jsonb));
      SELECT count(*)::INT INTO v_new_key_count FROM pg_catalog.jsonb_object_keys(coalesce(NEW.member_targets, '{}'::jsonb));

      IF NOT (coalesce(OLD.member_targets, '{}'::jsonb) @> coalesce(NEW.member_targets, '{}'::jsonb))
         OR (v_old_key_count - v_new_key_count) NOT IN (0, 1) THEN
        RAISE EXCEPTION 'member_departure_rotation may only remove the departing member key from group_funds.member_targets.';
      END IF;

      RETURN NEW;
    END IF;

    IF NEW.is_primary IS DISTINCT FROM OLD.is_primary THEN
      RAISE EXCEPTION 'Changing group_funds.is_primary is forbidden without a valid archive or lifecycle operation context.';
    END IF;

    IF (
         NEW.created_by_id IS DISTINCT FROM OLD.created_by_id
         OR NEW.created_by_name IS DISTINCT FROM OLD.created_by_name
         OR NEW.created_at IS DISTINCT FROM OLD.created_at
       ) THEN
      RAISE EXCEPTION 'Changing immutable audit fields on public.group_funds is forbidden without a valid archive or lifecycle operation context.';
    END IF;

    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    v_group_id := OLD.group_id;
    v_has_valid_ctx := roomsplit_internal.is_valid_operation_context(
      v_group_id,
      ARRAY['financial_archive', 'account_lifecycle']
    );

    IF NOT v_has_valid_ctx THEN
      IF EXISTS (
        SELECT 1
        FROM public.groups g
        WHERE g.id = v_group_id
      ) THEN
        RAISE EXCEPTION 'Direct deletion of public.group_funds (%) while group % exists is forbidden without a valid archive or lifecycle operation context.', OLD.id, v_group_id;
      END IF;
    END IF;

    RETURN OLD;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.trg_protect_group_funds() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.trg_protect_group_funds()
  FROM PUBLIC, anon, authenticated, service_role;

-- 1c. Ledger immutability trigger: allow member_departure_rotation ONLY for
--     identity/reference/name rotation, pending fund_request deletion, and
--     post-cutoff manual_removal write-off insertion.
CREATE OR REPLACE FUNCTION public.trg_enforce_archived_period_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, roomsplit_internal
AS $$
DECLARE
  v_group_id UUID;
  v_archived_through DATE;
  v_old_alloc_sum NUMERIC := 0;
  v_new_alloc_sum NUMERIC := 0;
  v_old_alloc_len INT := 0;
  v_new_alloc_len INT := 0;
  v_old_shared_cnt INT := 0;
  v_new_shared_cnt INT := 0;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.group_id IS DISTINCT FROM OLD.group_id THEN
    RAISE EXCEPTION 'Changing group_id on financial ledger table %.% is forbidden.', TG_TABLE_SCHEMA, TG_TABLE_NAME;
  END IF;

  v_group_id := CASE
    WHEN TG_OP = 'INSERT' THEN NEW.group_id
    ELSE OLD.group_id
  END;

  IF v_group_id IS NOT NULL
     AND roomsplit_internal.is_valid_operation_context(
           v_group_id,
           ARRAY['financial_archive', 'account_lifecycle']
         ) THEN
    RETURN coalesce(NEW, OLD);
  END IF;

  IF v_group_id IS NOT NULL
     AND roomsplit_internal.is_valid_operation_context(
           v_group_id,
           ARRAY['member_departure_rotation']
         ) THEN
    IF TG_TABLE_NAME = 'expenses' THEN
      IF TG_OP <> 'UPDATE' THEN
        RAISE EXCEPTION 'member_departure_rotation cannot insert or delete expenses.';
      END IF;
      IF (pg_catalog.to_jsonb(NEW) - ARRAY[
            'shared_member_ids',
            'personal_payer_id',
            'personal_payer_name',
            'personal_allocations',
            'purchaser_id',
            'purchaser_name'
          ]) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY[
            'shared_member_ids',
            'personal_payer_id',
            'personal_payer_name',
            'personal_allocations',
            'purchaser_id',
            'purchaser_name'
          ]) THEN
        RAISE EXCEPTION 'member_departure_rotation cannot modify expense amounts, dates, fund links, or creator audit fields.';
      END IF;

      SELECT count(DISTINCT x)::INT INTO v_old_shared_cnt FROM pg_catalog.unnest(coalesce(OLD.shared_member_ids, ARRAY[]::UUID[])) AS x;
      SELECT count(DISTINCT x)::INT INTO v_new_shared_cnt FROM pg_catalog.unnest(coalesce(NEW.shared_member_ids, ARRAY[]::UUID[])) AS x;
      IF v_new_shared_cnt <> v_old_shared_cnt THEN
        RAISE EXCEPTION 'member_departure_rotation cannot drop or add expense split participants.';
      END IF;

      v_old_alloc_len := CASE WHEN pg_catalog.jsonb_typeof(OLD.personal_allocations) = 'array' THEN pg_catalog.jsonb_array_length(OLD.personal_allocations) ELSE 0 END;
      v_new_alloc_len := CASE WHEN pg_catalog.jsonb_typeof(NEW.personal_allocations) = 'array' THEN pg_catalog.jsonb_array_length(NEW.personal_allocations) ELSE 0 END;
      IF v_new_alloc_len <> v_old_alloc_len THEN
        RAISE EXCEPTION 'member_departure_rotation cannot drop or add personal_allocations entries.';
      END IF;

      SELECT coalesce(sum(coalesce((elem->>'amount')::NUMERIC, 0)), 0)
      INTO v_old_alloc_sum
      FROM pg_catalog.jsonb_array_elements(
        CASE WHEN pg_catalog.jsonb_typeof(OLD.personal_allocations) = 'array' THEN OLD.personal_allocations ELSE '[]'::jsonb END
      ) AS elem;

      SELECT coalesce(sum(coalesce((elem->>'amount')::NUMERIC, 0)), 0)
      INTO v_new_alloc_sum
      FROM pg_catalog.jsonb_array_elements(
        CASE WHEN pg_catalog.jsonb_typeof(NEW.personal_allocations) = 'array' THEN NEW.personal_allocations ELSE '[]'::jsonb END
      ) AS elem;

      IF v_new_alloc_sum IS DISTINCT FROM v_old_alloc_sum THEN
        RAISE EXCEPTION 'member_departure_rotation cannot modify personal_allocations amounts.';
      END IF;

      RETURN NEW;

    ELSIF TG_TABLE_NAME = 'fund_adjustments' THEN
      IF TG_OP <> 'UPDATE' THEN
        RAISE EXCEPTION 'member_departure_rotation cannot insert or delete fund_adjustments.';
      END IF;
      IF (pg_catalog.to_jsonb(NEW) - ARRAY[
            'recipient_id',
            'recipient_name',
            'target_member_id',
            'target_member_name'
          ]) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY[
            'recipient_id',
            'recipient_name',
            'target_member_id',
            'target_member_name'
          ]) THEN
        RAISE EXCEPTION 'member_departure_rotation cannot modify fund_adjustments amounts, dates, types, or creator audit fields.';
      END IF;
      RETURN NEW;

    ELSIF TG_TABLE_NAME = 'settlement_transfers' THEN
      IF TG_OP <> 'UPDATE' THEN
        RAISE EXCEPTION 'member_departure_rotation cannot insert or delete settlement_transfers.';
      END IF;
      IF (pg_catalog.to_jsonb(NEW) - ARRAY[
            'from_member_id',
            'to_member_id'
          ]) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY[
            'from_member_id',
            'to_member_id'
          ]) THEN
        RAISE EXCEPTION 'member_departure_rotation cannot modify settlement_transfers amounts, dates, or recorder audit fields.';
      END IF;
      RETURN NEW;

    ELSIF TG_TABLE_NAME = 'personal_loans' THEN
      IF TG_OP <> 'UPDATE' THEN
        RAISE EXCEPTION 'member_departure_rotation cannot insert or delete personal_loans.';
      END IF;
      IF OLD.status NOT IN ('settled', 'written_off') OR coalesce(OLD.remaining_amount, 0) <> 0 THEN
        RAISE EXCEPTION 'member_departure_rotation cannot modify open personal_loans.';
      END IF;
      IF (pg_catalog.to_jsonb(NEW) - ARRAY[
            'borrower_id',
            'borrower_name',
            'lender_id',
            'lender_name'
          ]) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY[
            'borrower_id',
            'borrower_name',
            'lender_id',
            'lender_name'
          ]) THEN
        RAISE EXCEPTION 'member_departure_rotation cannot modify personal_loans financial values or statuses.';
      END IF;
      RETURN NEW;

    ELSIF TG_TABLE_NAME = 'loan_repayments' THEN
      RAISE EXCEPTION 'member_departure_rotation cannot modify loan_repayments.';

    ELSIF TG_TABLE_NAME = 'fund_requests' THEN
      IF TG_OP = 'DELETE' THEN
        IF OLD.status <> 'pending' THEN
          RAISE EXCEPTION 'member_departure_rotation cannot delete reviewed fund_requests.';
        END IF;
        RETURN OLD;
      ELSIF TG_OP = 'UPDATE' THEN
        IF OLD.status = 'pending' THEN
          RAISE EXCEPTION 'member_departure_rotation cannot rotate pending fund_requests; delete departing member pending requests instead.';
        END IF;
        IF (pg_catalog.to_jsonb(NEW) - ARRAY[
              'member_id',
              'member_name'
            ]) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY[
              'member_id',
              'member_name'
            ]) THEN
          RAISE EXCEPTION 'member_departure_rotation cannot modify fund_requests amounts, dates, statuses, or reviewer audit fields.';
        END IF;
        RETURN NEW;
      ELSE
        RAISE EXCEPTION 'member_departure_rotation cannot insert fund_requests.';
      END IF;

    ELSIF TG_TABLE_NAME = 'contributions' THEN
      IF TG_OP <> 'UPDATE' THEN
        RAISE EXCEPTION 'member_departure_rotation cannot insert or delete contributions.';
      END IF;
      IF (pg_catalog.to_jsonb(NEW) - ARRAY[
            'member_id',
            'member_name'
          ]) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY[
            'member_id',
            'member_name'
          ]) THEN
        RAISE EXCEPTION 'member_departure_rotation cannot modify contributions amounts, statuses, dates, or confirmer audit fields.';
      END IF;
      RETURN NEW;

    ELSIF TG_TABLE_NAME = 'departed_member_write_offs' THEN
      SELECT g.archived_through_date
      INTO v_archived_through
      FROM public.groups g
      WHERE g.id = v_group_id;

      IF TG_OP = 'INSERT' THEN
        IF v_archived_through IS NOT NULL AND NEW.departed_at <= v_archived_through THEN
          RAISE EXCEPTION 'Cannot insert departed_member_write_offs on or before the group archive cutoff (%).', v_archived_through;
        END IF;
        IF NEW.departure_reason IS DISTINCT FROM 'manual_removal'
           OR NEW.display_name IS DISTINCT FROM 'Former Member'
           OR NEW.loan_write_off_amount IS DISTINCT FROM 0
           OR NEW.write_off_type NOT IN ('uncollectible_debt', 'forfeited_credit', 'settled_cleanly') THEN
          RAISE EXCEPTION 'member_departure_rotation may only insert manual_removal ledger write-offs for Former Member.';
        END IF;
        RETURN NEW;
      ELSIF TG_OP = 'UPDATE' THEN
        IF (pg_catalog.to_jsonb(NEW) - ARRAY[
              'affected_member_id',
              'affected_member_name'
            ]) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY[
              'affected_member_id',
              'affected_member_name'
            ]) THEN
          RAISE EXCEPTION 'member_departure_rotation cannot modify departed_member_write_offs financial values.';
        END IF;
        RETURN NEW;
      ELSE
        RAISE EXCEPTION 'member_departure_rotation cannot delete departed_member_write_offs.';
      END IF;
    END IF;
  END IF;

  SELECT g.archived_through_date
  INTO v_archived_through
  FROM public.groups g
  WHERE g.id = v_group_id;

  IF v_archived_through IS NULL THEN
    RETURN coalesce(NEW, OLD);
  END IF;

  IF TG_TABLE_NAME = 'expenses' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.expense_date <= v_archived_through THEN
        RAISE EXCEPTION 'Cannot record an expense on or before the group archive cutoff (%).', v_archived_through;
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF OLD.expense_date <= v_archived_through OR NEW.expense_date <= v_archived_through THEN
        RAISE EXCEPTION 'Expenses on or before the group archive cutoff (%) are immutable.', v_archived_through;
      END IF;
    ELSIF TG_OP = 'DELETE' THEN
      IF OLD.expense_date <= v_archived_through THEN
        RAISE EXCEPTION 'Expenses on or before the group archive cutoff (%) cannot be deleted.', v_archived_through;
      END IF;
    END IF;

  ELSIF TG_TABLE_NAME = 'fund_adjustments' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.adjustment_date <= v_archived_through THEN
        RAISE EXCEPTION 'Cannot record a fund adjustment on or before the group archive cutoff (%).', v_archived_through;
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF OLD.adjustment_date <= v_archived_through OR NEW.adjustment_date <= v_archived_through THEN
        RAISE EXCEPTION 'Fund adjustments on or before the group archive cutoff (%) are immutable.', v_archived_through;
      END IF;
    ELSIF TG_OP = 'DELETE' THEN
      IF OLD.adjustment_date <= v_archived_through THEN
        RAISE EXCEPTION 'Fund adjustments on or before the group archive cutoff (%) cannot be deleted.', v_archived_through;
      END IF;
    END IF;

  ELSIF TG_TABLE_NAME = 'settlement_transfers' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.transfer_date <= v_archived_through THEN
        RAISE EXCEPTION 'Cannot record a settlement transfer on or before the group archive cutoff (%).', v_archived_through;
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF OLD.transfer_date <= v_archived_through OR NEW.transfer_date <= v_archived_through THEN
        RAISE EXCEPTION 'Settlement transfers on or before the group archive cutoff (%) are immutable.', v_archived_through;
      END IF;
    ELSIF TG_OP = 'DELETE' THEN
      IF OLD.transfer_date <= v_archived_through THEN
        RAISE EXCEPTION 'Settlement transfers on or before the group archive cutoff (%) cannot be deleted.', v_archived_through;
      END IF;
    END IF;

  ELSIF TG_TABLE_NAME = 'personal_loans' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.loan_date <= v_archived_through THEN
        RAISE EXCEPTION 'Cannot record a personal loan on or before the group archive cutoff (%).', v_archived_through;
      END IF;
    ELSIF TG_OP = 'DELETE' THEN
      IF OLD.loan_date <= v_archived_through THEN
        RAISE EXCEPTION 'Personal loans on or before the group archive cutoff (%) cannot be deleted.', v_archived_through;
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF OLD.loan_date <= v_archived_through OR NEW.loan_date <= v_archived_through THEN
        IF NOT (
          OLD.status IN ('active', 'partially_repaid')
          AND NEW.status IN ('partially_repaid', 'settled')
          AND NEW.id = OLD.id
          AND NEW.group_id = OLD.group_id
          AND NEW.borrower_id = OLD.borrower_id
          AND NEW.borrower_name = OLD.borrower_name
          AND NEW.lender_id = OLD.lender_id
          AND NEW.lender_name = OLD.lender_name
          AND NEW.original_amount = OLD.original_amount
          AND NEW.written_off_amount = OLD.written_off_amount
          AND NEW.description = OLD.description
          AND NEW.loan_date = OLD.loan_date
          AND NEW.created_at = OLD.created_at
          AND NEW.remaining_amount >= 0
          AND NEW.remaining_amount < OLD.remaining_amount
        ) THEN
          RAISE EXCEPTION 'Archived or closed personal loan fields on or before the group archive cutoff (%) cannot be modified.', v_archived_through;
        END IF;
      END IF;
    END IF;

  ELSIF TG_TABLE_NAME = 'loan_repayments' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.repayment_date <= v_archived_through THEN
        RAISE EXCEPTION 'Cannot record or submit a loan repayment on or before the group archive cutoff (%).', v_archived_through;
      END IF;
    ELSIF TG_OP = 'DELETE' THEN
      IF OLD.repayment_date <= v_archived_through THEN
        RAISE EXCEPTION 'Loan repayments on or before the group archive cutoff (%) cannot be deleted.', v_archived_through;
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF OLD.repayment_date <= v_archived_through OR NEW.repayment_date <= v_archived_through THEN
        IF NOT (
          OLD.status = 'pending'
          AND NEW.status IN ('confirmed', 'rejected')
          AND NEW.id = OLD.id
          AND NEW.loan_id = OLD.loan_id
          AND NEW.group_id = OLD.group_id
          AND NEW.amount = OLD.amount
          AND NEW.repayment_date = OLD.repayment_date
          AND NEW.note IS NOT DISTINCT FROM OLD.note
          AND NEW.submitted_by_id IS NOT DISTINCT FROM OLD.submitted_by_id
          AND NEW.created_at = OLD.created_at
        ) THEN
          RAISE EXCEPTION 'Reviewed loan repayments on or before the group archive cutoff (%) are immutable.', v_archived_through;
        END IF;
      END IF;
    END IF;

  ELSIF TG_TABLE_NAME = 'fund_requests' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.request_date <= v_archived_through THEN
        RAISE EXCEPTION 'Cannot submit a fund request dated on or before the group archive cutoff (%).', v_archived_through;
      END IF;
    ELSIF TG_OP = 'DELETE' THEN
      IF OLD.status <> 'pending' AND OLD.request_date <= v_archived_through THEN
        RAISE EXCEPTION 'Reviewed fund requests on or before the group archive cutoff (%) cannot be deleted.', v_archived_through;
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF NEW.request_date IS DISTINCT FROM OLD.request_date
         AND NEW.request_date <= v_archived_through THEN
        RAISE EXCEPTION 'Fund request dates cannot be moved into the archived period (%).', v_archived_through;
      END IF;

      IF OLD.status <> 'pending' AND OLD.request_date <= v_archived_through THEN
        IF (pg_catalog.to_jsonb(NEW) - 'member_name') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'member_name') THEN
          RAISE EXCEPTION 'Reviewed fund requests on or before the group archive cutoff (%) are immutable.', v_archived_through;
        END IF;
      END IF;
    END IF;

  ELSIF TG_TABLE_NAME = 'contributions' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'Direct deletion of contribution records in an archived group (%) is forbidden.', v_group_id;
    END IF;

  ELSIF TG_TABLE_NAME = 'departed_member_write_offs' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.departed_at <= v_archived_through THEN
        RAISE EXCEPTION 'Cannot insert departed_member_write_offs on or before the group archive cutoff (%) without an authorized context.', v_archived_through;
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF OLD.departed_at <= v_archived_through OR NEW.departed_at <= v_archived_through THEN
        RAISE EXCEPTION 'departed_member_write_offs on or before the group archive cutoff (%) are immutable.', v_archived_through;
      END IF;
    ELSIF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'departed_member_write_offs records in an archived group (%) cannot be deleted.', v_group_id;
    END IF;
  END IF;

  RETURN coalesce(NEW, OLD);
END;
$$;

ALTER FUNCTION public.trg_enforce_archived_period_immutability() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.trg_enforce_archived_period_immutability()
  FROM PUBLIC, anon, authenticated, service_role;

-- ============================================================================
-- 2. Private Helper for Write-Off Snapshot & Historical Identity Isolation
--    Must ONLY be called after acquiring public.groups FOR UPDATE and passing
--    all authorization, loan/repayment, and archive cutoff validations.
-- ============================================================================
CREATE OR REPLACE FUNCTION roomsplit_internal.execute_manual_member_departure(
  p_group_id UUID,
  p_target_uid UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, roomsplit_internal
AS $$
DECLARE
  v_group public.groups%ROWTYPE;
  v_target public.group_members%ROWTYPE;
  v_as_of DATE := CURRENT_DATE;
  v_former_member_id UUID;
  v_op_nonce UUID;
  v_contrib_sum NUMERIC(14,2) := 0;
  v_returns_sum NUMERIC(14,2) := 0;
  v_personal_paid_sum NUMERIC(14,2) := 0;
  v_fair_share_sum NUMERIC := 0;
  v_sent_settle_sum NUMERIC(14,2) := 0;
  v_recv_settle_sum NUMERIC(14,2) := 0;
  v_fund_net NUMERIC(14,2) := 0;
  v_personal_net NUMERIC := 0;
  v_net_balance NUMERIC(14,2) := 0;
  v_write_off_type TEXT;
  v_exp_row RECORD;
  v_new_shared UUID[];
  v_sid UUID;
  v_new_allocs JSONB;
  v_alloc JSONB;
  v_alloc_amt NUMERIC;
  v_first_payer_id UUID;
  v_payer_names TEXT;
BEGIN
  IF p_group_id IS NULL OR p_target_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Group and target member are required.');
  END IF;

  -- Re-assert group lock (no-op when already held in caller transaction)
  SELECT *
  INTO v_group
  FROM public.groups
  WHERE id = p_group_id
  FOR UPDATE;

  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Group not found.');
  END IF;

  IF coalesce(v_group.is_archived, FALSE) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This room is archived and membership cannot be changed.');
  END IF;

  IF v_group.archived_through_date IS NOT NULL AND v_as_of <= v_group.archived_through_date THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Cannot remove or leave a member while the group archive cutoff (' || v_group.archived_through_date || ') includes today.'
    );
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.member_ledger_opening_snapshots s
    WHERE s.group_id = v_group.id AND s.archived_through_date >= v_as_of
  ) OR EXISTS (
    SELECT 1 FROM public.member_fund_opening_snapshots s
    WHERE s.group_id = v_group.id AND s.archived_through_date >= v_as_of
  ) OR EXISTS (
    SELECT 1 FROM public.member_settlement_pair_opening_snapshots s
    WHERE s.group_id = v_group.id AND s.archived_through_date >= v_as_of
  ) THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Cannot remove or leave a member while archive snapshots cover today''s date.'
    );
  END IF;

  SELECT *
  INTO v_target
  FROM public.group_members
  WHERE group_id = v_group.id AND user_id = p_target_uid;

  IF v_target.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Member not found in this group.');
  END IF;

  IF p_target_uid = v_group.main_admin_id OR v_target.role = 'main_admin' THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Main Admin cannot leave or be removed from the group.');
  END IF;

  -- Block departure if any open personal loan involves p_target_uid
  IF EXISTS (
    SELECT 1
    FROM public.personal_loans pl
    WHERE pl.group_id = v_group.id
      AND (pl.borrower_id = p_target_uid OR pl.lender_id = p_target_uid)
      AND (
        pl.status NOT IN ('settled', 'written_off')
        OR coalesce(pl.remaining_amount, 0) > 0
      )
  ) THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Cannot leave or remove member while an open personal loan involves them. Settle all open loans first.'
    );
  END IF;

  -- Block departure if ANY pending loan repayment involves p_target_uid (even on settled loans)
  -- Never reject or modify pending repayments automatically.
  IF EXISTS (
    SELECT 1
    FROM public.loan_repayments lr
    LEFT JOIN public.personal_loans pl ON pl.id = lr.loan_id
    WHERE lr.status = 'pending'
      AND (lr.group_id = v_group.id OR pl.group_id = v_group.id)
      AND (
        lr.submitted_by_id = p_target_uid
        OR lr.confirmed_by_id = p_target_uid
        OR lr.reviewed_by_id = p_target_uid
        OR pl.borrower_id = p_target_uid
        OR pl.lender_id = p_target_uid
      )
  ) THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Cannot leave or remove member while a pending loan repayment involving them awaits review.'
    );
  END IF;

  -- Generate a fresh synthetic member ID unique to this departure
  LOOP
    v_former_member_id := gen_random_uuid();
    EXIT WHEN v_former_member_id <> p_target_uid
      AND NOT roomsplit_internal.group_references_any_user(v_group.id, ARRAY[v_former_member_id])
      AND NOT EXISTS (
        SELECT 1 FROM public.departed_member_write_offs d
        WHERE d.group_id = v_group.id AND d.former_member_id = v_former_member_id
      );
  END LOOP;

  -- Compute exact ledger write-off using original member ID BEFORE rotating references
  SELECT coalesce(sum(confirmed_amount), 0)
  INTO v_contrib_sum
  FROM public.contributions
  WHERE group_id = v_group.id AND member_id = p_target_uid;

  v_returns_sum :=
    coalesce((
      SELECT sum(amount)
      FROM public.fund_adjustments
      WHERE group_id = v_group.id
        AND adjustment_type = 'return'
        AND recipient_id = p_target_uid
    ), 0)
    + coalesce((
      SELECT opening_fund_returns_received
      FROM public.member_ledger_opening_snapshots
      WHERE group_id = v_group.id
        AND member_id = p_target_uid
    ), 0);

  v_personal_paid_sum :=
    coalesce((
      SELECT sum(
        CASE
          WHEN personal_allocations IS NOT NULL
               AND pg_catalog.jsonb_typeof(personal_allocations) = 'array'
               AND pg_catalog.jsonb_array_length(personal_allocations) > 0 THEN
            coalesce((
              SELECT sum(greatest(0, coalesce((elem->>'amount')::NUMERIC, 0)))
              FROM pg_catalog.jsonb_array_elements(personal_allocations) elem
              WHERE lower(coalesce(elem->>'memberId', '')) = lower(p_target_uid::TEXT)
            ), 0)
          WHEN personal_payer_id = p_target_uid AND paid_personally > 0 THEN
            paid_personally
          ELSE 0
        END
      )
      FROM public.expenses
      WHERE group_id = v_group.id
    ), 0)
    + coalesce((
      SELECT opening_personal_payments
      FROM public.member_ledger_opening_snapshots
      WHERE group_id = v_group.id
        AND member_id = p_target_uid
    ), 0);

  v_fair_share_sum :=
    coalesce((
      SELECT sum(
        amount / NULLIF(pg_catalog.array_length(shared_member_ids, 1), 0)::NUMERIC
      )
      FROM public.expenses
      WHERE group_id = v_group.id
        AND p_target_uid = ANY(shared_member_ids)
    ), 0)
    + coalesce((
      SELECT opening_fair_share
      FROM public.member_ledger_opening_snapshots
      WHERE group_id = v_group.id
        AND member_id = p_target_uid
    ), 0);

  v_sent_settle_sum :=
    coalesce((
      SELECT sum(amount)
      FROM public.settlement_transfers
      WHERE group_id = v_group.id AND from_member_id = p_target_uid
    ), 0)
    + coalesce((
      SELECT sum(opening_amount)
      FROM public.member_settlement_pair_opening_snapshots
      WHERE group_id = v_group.id AND from_member_id = p_target_uid
    ), 0);

  v_recv_settle_sum :=
    coalesce((
      SELECT sum(amount)
      FROM public.settlement_transfers
      WHERE group_id = v_group.id AND to_member_id = p_target_uid
    ), 0)
    + coalesce((
      SELECT sum(opening_amount)
      FROM public.member_settlement_pair_opening_snapshots
      WHERE group_id = v_group.id AND to_member_id = p_target_uid
    ), 0);

  v_fund_net := round(v_contrib_sum - v_returns_sum, 2);
  v_personal_net := v_personal_paid_sum - v_fair_share_sum + v_sent_settle_sum - v_recv_settle_sum;
  v_net_balance := round(v_fund_net + v_personal_net, 2);

  v_write_off_type := CASE
    WHEN v_net_balance < -0.5 THEN 'uncollectible_debt'
    WHEN v_net_balance > 0.5 THEN 'forfeited_credit'
    ELSE 'settled_cleanly'
  END;

  -- Mint tightly scoped single-transaction operation context for identity rotation
  v_op_nonce := gen_random_uuid();
  INSERT INTO roomsplit_internal.archive_operation_contexts (
    nonce, operation_type, target_group_id, backend_pid, txid
  )
  VALUES (
    v_op_nonce, 'member_departure_rotation', v_group.id, pg_catalog.pg_backend_pid(), pg_catalog.txid_current()
  );
  PERFORM pg_catalog.set_config('roomsplit.operation_nonce', v_op_nonce::TEXT, true);

  IF abs(v_net_balance) >= 0.5
     OR v_contrib_sum > 0
     OR v_returns_sum > 0
     OR v_personal_paid_sum > 0
     OR v_fair_share_sum > 0
     OR v_sent_settle_sum > 0
     OR v_recv_settle_sum > 0 THEN
    INSERT INTO public.departed_member_write_offs (
      group_id, former_member_id, display_name, write_off_type,
      net_balance_at_departure, fund_net_at_departure, personal_net_at_departure,
      loan_write_off_amount, departure_reason, notes, departed_at
    )
    VALUES (
      v_group.id, v_former_member_id, 'Former Member', v_write_off_type,
      v_net_balance, v_fund_net, round(v_personal_net, 2),
      0, 'manual_removal',
      CASE
        WHEN v_write_off_type = 'uncollectible_debt' THEN 'Departed member unpaid balance written off without transferring debt to remaining members.'
        WHEN v_write_off_type = 'forfeited_credit' THEN 'Departed member unclaimed positive credit retained without creating negative fund cash.'
        ELSE 'Departed member ledger was settled cleanly at departure.'
      END,
      v_as_of
    );
  END IF;

  -- 1. Fund requests: delete departing member's pending requests; rotate member_id/member_name
  --    on reviewed requests while preserving reviewed_by_admin_id/reviewed_by_admin_name unchanged.
  DELETE FROM public.fund_requests
  WHERE group_id = v_group.id
    AND member_id = p_target_uid
    AND status = 'pending';

  UPDATE public.fund_requests
  SET member_id = v_former_member_id,
      member_name = 'Former Member'
  WHERE group_id = v_group.id
    AND status <> 'pending'
    AND member_id = p_target_uid;

  -- 2. Contributions: preserve exact amounts/statuses/dates and confirmed_by_admin_* audit actors;
  --    rotate only the contributing member's identity.
  UPDATE public.contributions
  SET member_id = v_former_member_id,
      member_name = 'Former Member'
  WHERE group_id = v_group.id
    AND member_id = p_target_uid;

  -- 3. Fund adjustments: preserve amounts/dates/types and created_by_* audit actors;
  --    rotate only recipient_* and target_member_* financial references.
  UPDATE public.fund_adjustments
  SET recipient_id = CASE WHEN recipient_id = p_target_uid THEN v_former_member_id ELSE recipient_id END,
      recipient_name = CASE WHEN recipient_id = p_target_uid THEN 'Former Member' ELSE recipient_name END,
      target_member_id = CASE WHEN target_member_id = p_target_uid THEN v_former_member_id ELSE target_member_id END,
      target_member_name = CASE WHEN target_member_id = p_target_uid THEN 'Former Member' ELSE target_member_name END
  WHERE group_id = v_group.id
    AND (recipient_id = p_target_uid OR target_member_id = p_target_uid);

  -- 4. Group funds: remove departing member from member_targets ONLY;
  --    preserve created_by_* and updated_by_* audit actors unchanged.
  UPDATE public.group_funds
  SET member_targets = coalesce(member_targets, '{}'::jsonb) - p_target_uid::TEXT
  WHERE group_id = v_group.id
    AND coalesce(member_targets, '{}'::jsonb) ? p_target_uid::TEXT;

  -- 5. Closed personal loans: preserve amounts/statuses/dates and rotate borrower/lender counterparties.
  --    loan_repayments audit columns (submitted_by_id, confirmed_by_id, reviewed_by_id) stay unchanged.
  UPDATE public.personal_loans
  SET borrower_id = CASE WHEN borrower_id = p_target_uid THEN v_former_member_id ELSE borrower_id END,
      borrower_name = CASE WHEN borrower_id = p_target_uid THEN 'Former Member' ELSE borrower_name END,
      lender_id = CASE WHEN lender_id = p_target_uid THEN v_former_member_id ELSE lender_id END,
      lender_name = CASE WHEN lender_id = p_target_uid THEN 'Former Member' ELSE lender_name END
  WHERE group_id = v_group.id
    AND (borrower_id = p_target_uid OR lender_id = p_target_uid);

  -- 6. Departed write-offs counterparty refs: rotate affected_member_id
  UPDATE public.departed_member_write_offs
  SET affected_member_id = v_former_member_id,
      affected_member_name = 'Former Member'
  WHERE group_id = v_group.id
    AND affected_member_id = p_target_uid;

  -- 7. Settlement transfers: preserve amounts/dates and recorded_by_id audit actor;
  --    rotate only from_member_id / to_member_id counterparties.
  UPDATE public.settlement_transfers
  SET from_member_id = CASE WHEN from_member_id = p_target_uid THEN v_former_member_id ELSE from_member_id END,
      to_member_id = CASE WHEN to_member_id = p_target_uid THEN v_former_member_id ELSE to_member_id END
  WHERE group_id = v_group.id
    AND (from_member_id = p_target_uid OR to_member_id = p_target_uid);

  -- 8. Expenses: preserve amounts, fund totals, dates, shares, personal allocations, and
  --    created_by_member_id / created_by_name audit actors; rotate financial participant / purchaser refs.
  FOR v_exp_row IN
    SELECT *
    FROM public.expenses
    WHERE group_id = v_group.id
      AND (
        p_target_uid = ANY(shared_member_ids)
        OR personal_payer_id = p_target_uid
        OR purchaser_id = p_target_uid
        OR EXISTS (
          SELECT 1
          FROM pg_catalog.jsonb_array_elements(
            CASE
              WHEN pg_catalog.jsonb_typeof(personal_allocations) = 'array' THEN personal_allocations
              ELSE '[]'::jsonb
            END
          ) elem
          WHERE lower(coalesce(elem->>'memberId', '')) = lower(p_target_uid::TEXT)
        )
      )
    FOR UPDATE
  LOOP
    v_new_shared := ARRAY[]::UUID[];
    FOREACH v_sid IN ARRAY coalesce(v_exp_row.shared_member_ids, ARRAY[]::UUID[])
    LOOP
      IF v_sid = p_target_uid THEN
        IF NOT (v_former_member_id = ANY(v_new_shared)) THEN
          v_new_shared := pg_catalog.array_append(v_new_shared, v_former_member_id);
        END IF;
      ELSE
        IF NOT (v_sid = ANY(v_new_shared)) THEN
          v_new_shared := pg_catalog.array_append(v_new_shared, v_sid);
        END IF;
      END IF;
    END LOOP;

    v_new_allocs := '[]'::jsonb;
    v_first_payer_id := NULL;
    v_payer_names := '';

    IF v_exp_row.personal_allocations IS NOT NULL
       AND pg_catalog.jsonb_typeof(v_exp_row.personal_allocations) = 'array'
       AND pg_catalog.jsonb_array_length(v_exp_row.personal_allocations) > 0 THEN
      FOR v_alloc IN SELECT * FROM pg_catalog.jsonb_array_elements(v_exp_row.personal_allocations)
      LOOP
        v_alloc_amt := coalesce((v_alloc->>'amount')::NUMERIC, 0);
        IF lower(coalesce(v_alloc->>'memberId', '')) = lower(p_target_uid::TEXT) THEN
          v_new_allocs := v_new_allocs || pg_catalog.jsonb_build_array(
            pg_catalog.jsonb_build_object(
              'memberId', v_former_member_id,
              'memberName', 'Former Member',
              'amount', v_alloc->'amount'
            )
          );
          IF v_alloc_amt > 0 THEN
            v_first_payer_id := coalesce(v_first_payer_id, v_former_member_id);
            v_payer_names := CASE WHEN v_payer_names = '' THEN 'Former Member' ELSE v_payer_names || ', Former Member' END;
          END IF;
        ELSE
          v_new_allocs := v_new_allocs || pg_catalog.jsonb_build_array(v_alloc);
          IF v_alloc_amt > 0 THEN
            v_first_payer_id := coalesce(v_first_payer_id, NULLIF(v_alloc->>'memberId', '')::UUID);
            v_payer_names := CASE WHEN v_payer_names = '' THEN coalesce(v_alloc->>'memberName', '') ELSE v_payer_names || ', ' || coalesce(v_alloc->>'memberName', '') END;
          END IF;
        END IF;
      END LOOP;
    ELSE
      v_first_payer_id := CASE WHEN v_exp_row.personal_payer_id = p_target_uid THEN v_former_member_id ELSE v_exp_row.personal_payer_id END;
      v_payer_names := CASE WHEN v_exp_row.personal_payer_id = p_target_uid THEN 'Former Member' ELSE coalesce(v_exp_row.personal_payer_name, '') END;
    END IF;

    UPDATE public.expenses
    SET shared_member_ids = v_new_shared,
        personal_payer_id = v_first_payer_id,
        personal_payer_name = nullif(v_payer_names, ''),
        personal_allocations = v_new_allocs,
        purchaser_id = CASE WHEN purchaser_id = p_target_uid THEN v_former_member_id ELSE purchaser_id END,
        purchaser_name = CASE WHEN purchaser_id = p_target_uid THEN 'Former Member' ELSE purchaser_name END
    WHERE id = v_exp_row.id;
  END LOOP;

  -- 9. Opening snapshots: rotate departed member UUID without touching financial values
  IF EXISTS (
    SELECT 1
    FROM public.member_ledger_opening_snapshots src
    JOIN public.member_ledger_opening_snapshots dst
      ON dst.group_id = src.group_id
     AND dst.member_id = v_former_member_id
    WHERE src.group_id = v_group.id
      AND src.member_id = p_target_uid
  ) THEN
    RAISE EXCEPTION 'Primary-key conflict rotating member_ledger_opening_snapshots for group %.', v_group.id;
  END IF;

  UPDATE public.member_ledger_opening_snapshots
  SET member_id = v_former_member_id,
      updated_at = NOW()
  WHERE group_id = v_group.id
    AND member_id = p_target_uid;

  IF EXISTS (
    SELECT 1
    FROM public.member_fund_opening_snapshots src
    JOIN public.member_fund_opening_snapshots dst
      ON dst.group_id = src.group_id
     AND dst.fund_id = src.fund_id
     AND dst.member_id = v_former_member_id
    WHERE src.group_id = v_group.id
      AND src.member_id = p_target_uid
  ) THEN
    RAISE EXCEPTION 'Primary-key conflict rotating member_fund_opening_snapshots for group %.', v_group.id;
  END IF;

  UPDATE public.member_fund_opening_snapshots
  SET member_id = v_former_member_id,
      updated_at = NOW()
  WHERE group_id = v_group.id
    AND member_id = p_target_uid;

  IF EXISTS (
    SELECT 1
    FROM public.member_settlement_pair_opening_snapshots src
    JOIN public.member_settlement_pair_opening_snapshots dst
      ON dst.group_id = src.group_id
     AND dst.from_member_id = CASE WHEN src.from_member_id = p_target_uid THEN v_former_member_id ELSE src.from_member_id END
     AND dst.to_member_id = CASE WHEN src.to_member_id = p_target_uid THEN v_former_member_id ELSE src.to_member_id END
    WHERE src.group_id = v_group.id
      AND (src.from_member_id = p_target_uid OR src.to_member_id = p_target_uid)
  ) THEN
    RAISE EXCEPTION 'Primary-key conflict rotating member_settlement_pair_opening_snapshots for group %.', v_group.id;
  END IF;

  UPDATE public.member_settlement_pair_opening_snapshots
  SET from_member_id = CASE WHEN from_member_id = p_target_uid THEN v_former_member_id ELSE from_member_id END,
      to_member_id = CASE WHEN to_member_id = p_target_uid THEN v_former_member_id ELSE to_member_id END,
      updated_at = NOW()
  WHERE group_id = v_group.id
    AND (from_member_id = p_target_uid OR to_member_id = p_target_uid);

  -- 10. Activity logs and their historical actor names remain intentionally unchanged.
  -- 11. Remove live membership row for this group only.
  DELETE FROM public.group_members
  WHERE group_id = v_group.id
    AND user_id = p_target_uid;

  -- Clean up single-use operation context before returning
  DELETE FROM roomsplit_internal.archive_operation_contexts
  WHERE nonce = v_op_nonce;
  PERFORM pg_catalog.set_config('roomsplit.operation_nonce', '', true);

  RETURN jsonb_build_object(
    'success', TRUE,
    'former_member_id', v_former_member_id,
    'write_off_type', v_write_off_type,
    'net_balance_at_departure', v_net_balance
  );
END;
$$;

ALTER FUNCTION roomsplit_internal.execute_manual_member_departure(UUID, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION roomsplit_internal.execute_manual_member_departure(UUID, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

-- ============================================================================
-- 3. Public RPC: leave_roomsplit_group(UUID) — Group-First Lock & Safe Isolation
-- ============================================================================
CREATE OR REPLACE FUNCTION public.leave_roomsplit_group(
  p_group_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, roomsplit_internal
AS $$
DECLARE
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_group public.groups%ROWTYPE;
  v_member public.group_members%ROWTYPE;
  v_dep_res JSONB;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF p_group_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Group not found.');
  END IF;

  -- Canonical lock order: acquire public.groups FOR UPDATE FIRST before reading
  -- group_members, loans, repayments, or ledger tables
  SELECT *
  INTO v_group
  FROM public.groups
  WHERE id = p_group_id
  FOR UPDATE;

  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Group not found.');
  END IF;

  -- Revalidate authentication, membership, and group state under lock
  v_uid := public.try_current_roomsplit_user_id();
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF NOT public.is_group_member(v_group.id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'You are not a member of this group.');
  END IF;

  SELECT *
  INTO v_member
  FROM public.group_members
  WHERE group_id = v_group.id AND user_id = v_uid;

  IF v_member.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'You are not a member of this group.');
  END IF;

  IF v_group.main_admin_id = v_uid OR v_member.role = 'main_admin' THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Main Admin cannot leave their own group.');
  END IF;

  IF coalesce(v_group.is_archived, FALSE) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This room is archived and membership cannot be changed.');
  END IF;

  IF v_group.archived_through_date IS NOT NULL AND CURRENT_DATE <= v_group.archived_through_date THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Cannot leave this room while the group archive cutoff (' || v_group.archived_through_date || ') includes today.'
    );
  END IF;

  -- Block departure on open loans or any pending repayments involving v_uid
  IF EXISTS (
    SELECT 1
    FROM public.personal_loans pl
    WHERE pl.group_id = v_group.id
      AND (pl.borrower_id = v_uid OR pl.lender_id = v_uid)
      AND (
        pl.status NOT IN ('settled', 'written_off')
        OR coalesce(pl.remaining_amount, 0) > 0
      )
  ) THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Cannot leave this group while you have an open personal loan. Settle all open loans first.'
    );
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.loan_repayments lr
    LEFT JOIN public.personal_loans pl ON pl.id = lr.loan_id
    WHERE lr.status = 'pending'
      AND (lr.group_id = v_group.id OR pl.group_id = v_group.id)
      AND (
        lr.submitted_by_id = v_uid
        OR lr.confirmed_by_id = v_uid
        OR lr.reviewed_by_id = v_uid
        OR pl.borrower_id = v_uid
        OR pl.lender_id = v_uid
      )
  ) THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Cannot leave this group while a pending loan repayment involving you awaits review.'
    );
  END IF;

  v_dep_res := roomsplit_internal.execute_manual_member_departure(v_group.id, v_uid);
  IF NOT coalesce((v_dep_res->>'success')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', coalesce(v_dep_res->>'message', 'Unable to leave group.')
    );
  END IF;

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, activity_date)
  VALUES (
    v_group.id,
    'settlement',
    'Member Left Group',
    v_member.display_name || ' left the group',
    0,
    v_member.display_name,
    CURRENT_DATE::TEXT
  );

  RETURN jsonb_build_object('success', TRUE, 'message', 'Left ' || v_group.name || '.');
END;
$$;

ALTER FUNCTION public.leave_roomsplit_group(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.leave_roomsplit_group(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.leave_roomsplit_group(UUID) TO authenticated;

-- ============================================================================
-- 4. Public RPC: remove_roomsplit_member(UUID, UUID) — Group-First Lock & Safe Isolation
-- ============================================================================
CREATE OR REPLACE FUNCTION public.remove_roomsplit_member(
  p_group_id UUID,
  p_target_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, roomsplit_internal
AS $$
DECLARE
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_group public.groups%ROWTYPE;
  v_actor public.group_members%ROWTYPE;
  v_target public.group_members%ROWTYPE;
  v_dep_res JSONB;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please log in first.');
  END IF;

  IF p_group_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Group not found.');
  END IF;

  IF p_target_user_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Member not found in this group.');
  END IF;

  -- Canonical lock order: acquire public.groups FOR UPDATE FIRST before reading
  -- group_members, loans, repayments, or ledger tables
  SELECT *
  INTO v_group
  FROM public.groups
  WHERE id = p_group_id
  FOR UPDATE;

  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Group not found.');
  END IF;

  -- Revalidate authentication, membership, authorization, and group state under lock
  v_uid := public.try_current_roomsplit_user_id();
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please log in first.');
  END IF;

  IF NOT public.is_group_member(v_group.id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  SELECT *
  INTO v_actor
  FROM public.group_members
  WHERE group_id = v_group.id AND user_id = v_uid;

  IF v_actor.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  SELECT *
  INTO v_target
  FROM public.group_members
  WHERE group_id = v_group.id AND user_id = p_target_user_id;

  IF v_target.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Member not found in this group.');
  END IF;

  IF p_target_user_id = v_uid THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Use Leave This Group to remove yourself.');
  END IF;

  IF p_target_user_id = v_group.main_admin_id OR v_target.role = 'main_admin' THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Main Admin cannot be removed from the group.');
  END IF;

  IF v_actor.role = 'main_admin'
     AND v_group.main_admin_id = v_uid
     AND public.is_group_main_admin(v_group.id) THEN
    NULL;
  ELSIF v_actor.role = 'co_admin'
        AND public.is_group_admin_or_co_admin(v_group.id) THEN
    IF v_target.role <> 'member' THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Co-Admins can only remove ordinary members.');
    END IF;
  ELSE
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied: Members cannot remove other members.');
  END IF;

  IF coalesce(v_group.is_archived, FALSE) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This room is archived and membership cannot be changed.');
  END IF;

  IF v_group.archived_through_date IS NOT NULL AND CURRENT_DATE <= v_group.archived_through_date THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Cannot remove a member while the group archive cutoff (' || v_group.archived_through_date || ') includes today.'
    );
  END IF;

  -- Block departure on open loans or any pending repayments involving p_target_user_id
  IF EXISTS (
    SELECT 1
    FROM public.personal_loans pl
    WHERE pl.group_id = v_group.id
      AND (pl.borrower_id = p_target_user_id OR pl.lender_id = p_target_user_id)
      AND (
        pl.status NOT IN ('settled', 'written_off')
        OR coalesce(pl.remaining_amount, 0) > 0
      )
  ) THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Cannot remove member while an open personal loan involves them. Settle all open loans first.'
    );
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.loan_repayments lr
    LEFT JOIN public.personal_loans pl ON pl.id = lr.loan_id
    WHERE lr.status = 'pending'
      AND (lr.group_id = v_group.id OR pl.group_id = v_group.id)
      AND (
        lr.submitted_by_id = p_target_user_id
        OR lr.confirmed_by_id = p_target_user_id
        OR lr.reviewed_by_id = p_target_user_id
        OR pl.borrower_id = p_target_user_id
        OR pl.lender_id = p_target_user_id
      )
  ) THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Cannot remove member while a pending loan repayment involving them awaits review.'
    );
  END IF;

  v_dep_res := roomsplit_internal.execute_manual_member_departure(v_group.id, p_target_user_id);
  IF NOT coalesce((v_dep_res->>'success')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', coalesce(v_dep_res->>'message', 'Unable to remove member.')
    );
  END IF;

  INSERT INTO public.activities (group_id, type, title, description, amount, actor_name, target_name, activity_date)
  VALUES (
    v_group.id,
    'settlement',
    'Member Removed',
    v_target.display_name || ' was removed by ' || v_actor.display_name,
    0,
    v_actor.display_name,
    v_target.display_name,
    CURRENT_DATE::TEXT
  );

  RETURN jsonb_build_object(
    'success', TRUE,
    'message', v_target.display_name || ' was removed from ' || v_group.name || '.'
  );
END;
$$;

ALTER FUNCTION public.remove_roomsplit_member(UUID, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.remove_roomsplit_member(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_roomsplit_member(UUID, UUID) TO authenticated;

-- ============================================================================
-- 5. Public RPC: join_roomsplit_group(TEXT, TEXT) — Rejoin Isolation Alignment
--    Preserves Migration 033's exact lock hierarchy, validations, and
--    permissions, while excluding preserved audit actor columns
--    (expenses.created_by_member_id, fund_adjustments.created_by_id) from
--    v_has_prior_stint so clean rejoins after manual departure succeed while
--    unrotated financial history still blocks fail-closed.
-- ============================================================================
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
  v_uid UUID := public.try_current_roomsplit_user_id();
  v_profile public.profiles%ROWTYPE;
  v_clean_code TEXT := upper(trim(coalesce(p_code, '')));
  v_formatted_code TEXT;
  v_pass TEXT := trim(coalesce(p_password, ''));
  v_group_id UUID;
  v_group public.groups%ROWTYPE;
  v_secret public.group_secrets%ROWTYPE;
  v_primary_fund public.group_funds%ROWTYPE;
  v_expected_amount NUMERIC(14,2);
  v_has_prior_stint BOOLEAN := FALSE;
  v_detail TEXT;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  -- Fast-fail pre-lock account check (repeated under group lock below)
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_uid;
  IF v_profile.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please create an account first to join the room.');
  END IF;
  IF v_profile.account_expires_at IS NOT NULL AND CURRENT_DATE >= v_profile.account_expires_at THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This university account has expired and can no longer join groups.');
  END IF;

  v_formatted_code := CASE WHEN v_clean_code LIKE 'RS-%' THEN v_clean_code ELSE 'RS-' || v_clean_code END;

  -- Unlocked peek by group code to obtain group ID (no FOR UPDATE)
  SELECT g.id
  INTO v_group_id
  FROM public.groups g
  WHERE upper(g.code) IN (v_formatted_code, v_clean_code)
  LIMIT 1;

  IF v_group_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid room code or password.');
  END IF;

  -- Canonical lock order: lock public.groups FOR UPDATE BEFORE reading or
  -- inserting public.group_members and public.contributions
  SELECT *
  INTO v_group
  FROM public.groups
  WHERE id = v_group_id
  FOR UPDATE;

  -- Repeat group status validation under lock
  IF v_group.id IS NULL OR upper(v_group.code) NOT IN (v_formatted_code, v_clean_code) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid room code or password.');
  END IF;

  IF coalesce(v_group.is_archived, FALSE) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This room is archived and no longer accepts new members.');
  END IF;

  -- Repeat account validation under lock
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_uid;
  IF v_profile.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Please create an account first to join the room.');
  END IF;
  IF v_profile.account_expires_at IS NOT NULL AND CURRENT_DATE >= v_profile.account_expires_at THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This university account has expired and can no longer join groups.');
  END IF;

  -- Repeat password verification under lock
  SELECT * INTO v_secret FROM public.group_secrets WHERE group_id = v_group.id;
  IF v_secret.password_hash IS NULL OR v_secret.password_hash <> crypt(v_pass, v_secret.password_hash) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid room code or password.');
  END IF;

  -- Repeat membership check under lock
  IF NOT EXISTS (SELECT 1 FROM public.group_members WHERE group_id = v_group.id AND user_id = v_uid) THEN
    -- Ensure joining creates a fresh membership and never reconnects an unrotated
    -- previous member stint's financial history in this group (audit-only actor
    -- columns like created_by_member_id / created_by_id are preserved intentionally).
    v_has_prior_stint := (
      EXISTS (
        SELECT 1
        FROM public.contributions c
        WHERE c.group_id = v_group.id
          AND c.member_id = v_uid
          AND (
            c.confirmed_amount > 0
            OR c.confirmed_by_admin_id IS NOT NULL
            OR c.confirmed_at IS NOT NULL
            OR c.status <> 'pending'
            OR nullif(trim(coalesce(c.notes, '')), '') IS NOT NULL
          )
      )
      OR EXISTS (
        SELECT 1
        FROM public.expenses e
        WHERE e.group_id = v_group.id
          AND (
            v_uid = ANY(coalesce(e.shared_member_ids, ARRAY[]::UUID[]))
            OR e.personal_payer_id = v_uid
            OR e.purchaser_id = v_uid
            OR EXISTS (
              SELECT 1
              FROM jsonb_array_elements(
                CASE
                  WHEN jsonb_typeof(e.personal_allocations) = 'array' THEN e.personal_allocations
                  ELSE '[]'::jsonb
                END
              ) elem
              WHERE jsonb_typeof(elem) = 'object'
                AND lower(coalesce(elem->>'memberId', '')) = lower(v_uid::TEXT)
            )
          )
      )
      OR EXISTS (
        SELECT 1
        FROM public.fund_adjustments fa
        WHERE fa.group_id = v_group.id
          AND (fa.recipient_id = v_uid OR fa.target_member_id = v_uid)
      )
      OR EXISTS (
        SELECT 1
        FROM public.settlement_transfers st
        WHERE st.group_id = v_group.id
          AND (st.from_member_id = v_uid OR st.to_member_id = v_uid)
      )
      OR EXISTS (
        SELECT 1
        FROM public.personal_loans pl
        WHERE pl.group_id = v_group.id
          AND (pl.borrower_id = v_uid OR pl.lender_id = v_uid)
      )
      OR EXISTS (
        SELECT 1
        FROM public.fund_requests fr
        WHERE fr.group_id = v_group.id
          AND fr.member_id = v_uid
      )
      OR EXISTS (
        SELECT 1
        FROM public.departed_member_write_offs d
        WHERE d.group_id = v_group.id
          AND (d.former_member_id = v_uid OR d.affected_member_id = v_uid)
      )
      OR EXISTS (
        SELECT 1
        FROM public.member_ledger_opening_snapshots mlos
        WHERE mlos.group_id = v_group.id
          AND mlos.member_id = v_uid
      )
      OR EXISTS (
        SELECT 1
        FROM public.member_fund_opening_snapshots mfos
        WHERE mfos.group_id = v_group.id
          AND mfos.member_id = v_uid
      )
      OR EXISTS (
        SELECT 1
        FROM public.member_settlement_pair_opening_snapshots mspos
        WHERE mspos.group_id = v_group.id
          AND (mspos.from_member_id = v_uid OR mspos.to_member_id = v_uid)
      )
      OR EXISTS (
        SELECT 1
        FROM public.group_funds gf
        WHERE gf.group_id = v_group.id
          AND (gf.member_targets ? v_uid::TEXT)
      )
    );

    IF v_has_prior_stint THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'message', 'Cannot rejoin this group while unrotated financial history from your previous membership remains.'
      );
    END IF;

    INSERT INTO public.group_members (
      group_id, user_id, display_name, username, university_stage, phone, room_number, role
    )
    VALUES (
      v_group.id, v_uid, v_profile.name, v_profile.username, v_profile.university_stage,
      coalesce(v_profile.phone, ''), coalesce(v_profile.room_number, ''), 'member'
    );

    SELECT *
    INTO v_primary_fund
    FROM public.group_funds
    WHERE group_id = v_group.id AND is_primary = TRUE
    LIMIT 1;

    v_expected_amount := CASE
      WHEN v_primary_fund.id IS NOT NULL AND v_primary_fund.contribution_mode = 'flexible' THEN 0
      WHEN v_primary_fund.id IS NOT NULL
        THEN coalesce(v_primary_fund.expected_contribution_per_member, coalesce(v_group.expected_contribution_per_member, 10000))
      ELSE coalesce(v_group.expected_contribution_per_member, 10000)
    END;

    -- Create fresh contribution baseline; reset any zero-activity leftover row rather than DO NOTHING
    INSERT INTO public.contributions (group_id, member_id, member_name, expected_amount, confirmed_amount, status)
    VALUES (v_group.id, v_uid, v_profile.name, v_expected_amount, 0, 'pending')
    ON CONFLICT (group_id, member_id) DO UPDATE SET
      member_name = EXCLUDED.member_name,
      expected_amount = EXCLUDED.expected_amount,
      confirmed_amount = 0,
      status = 'pending',
      confirmed_by_admin_id = NULL,
      confirmed_by_admin_name = NULL,
      confirmed_at = NULL,
      notes = NULL;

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

ALTER FUNCTION public.join_roomsplit_group(TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.join_roomsplit_group(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.join_roomsplit_group(TEXT, TEXT) TO authenticated;

COMMIT;
