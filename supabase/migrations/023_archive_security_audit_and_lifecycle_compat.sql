-- ============================================================================
-- Migration 023: Financial Archiving Stage 3A — Security Nonce Infrastructure,
-- Audit Log, Snapshot/Ledger Immutability Triggers & Lifecycle Compatibility
-- Forward migration on top of Migrations 001-022.
--
-- Scope & Safety Guarantees:
--   - Does NOT modify Migrations 001-022 or apply Migration 013.
--   - Does NOT create archive execution RPCs (Stage 3B / Migration 024+) or
--     move/delete any existing financial records.
--   - Creates unexposed private schema roomsplit_internal and table
--     roomsplit_internal.archive_operation_contexts with group-scoped nonces
--     bound to operation_type, target_group_id, backend_pid, and txid.
--   - Creates public.financial_archive_runs (append-only audit table for
--     service_role SELECT/INSERT, mirroring lifecycle_cleanup_runs).
--   - Retires GUC-only roomsplit.lifecycle_running in touch_roomsplit_activity(),
--     trg_touch_roomsplit_activity(), and process_roomsplit_account_lifecycle(),
--     replacing it with verified group-scoped operation nonces.
--   - Adds BEFORE INSERT/UPDATE/DELETE & BEFORE TRUNCATE protection triggers on:
--       * All 5 Stage 1 opening snapshot tables (Migration 021)
--       * public.groups (archived_through_date, initial_fund, archived deletion)
--       * public.group_funds (direct service_role DML, structural/archive mutations, TRUNCATE)
--       * Financial ledger tables (expenses, fund_adjustments,
--         settlement_transfers, personal_loans, loan_repayments, fund_requests,
--         contributions — including direct service_role DML guard in archived
--         groups, departed_member_write_offs)
--   - Keeps ALL public.fund_requests rows live and preserves pending request
--     review/cancellation, profile name sync, and active loan / pending
--     repayment workflows.
--   - Updates process_roomsplit_account_lifecycle(BOOLEAN, DATE) to mint and
--     clean up per-group 'account_lifecycle' nonces and delete
--     member_fund_opening_snapshots + group_fund_opening_snapshots before
--     deleting an inactive/empty group (satisfying ON DELETE RESTRICT FKs).
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. Private Nonce Infrastructure (Unexposed Schema & Strict Ownership)
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS roomsplit_internal;
ALTER SCHEMA roomsplit_internal OWNER TO postgres;
REVOKE ALL ON SCHEMA roomsplit_internal FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS roomsplit_internal.archive_operation_contexts (
  nonce UUID PRIMARY KEY,
  operation_type TEXT NOT NULL CHECK (operation_type IN ('financial_archive', 'account_lifecycle')),
  target_group_id UUID NOT NULL,
  backend_pid INT NOT NULL,
  txid BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_archive_op_ctx_lookup
  ON roomsplit_internal.archive_operation_contexts (target_group_id, operation_type, backend_pid, txid);

ALTER TABLE roomsplit_internal.archive_operation_contexts OWNER TO postgres;
ALTER TABLE roomsplit_internal.archive_operation_contexts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE roomsplit_internal.archive_operation_contexts
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION roomsplit_internal.is_valid_operation_context(
  p_target_group_id UUID,
  p_allowed_operations TEXT[]
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, roomsplit_internal
AS $$
DECLARE
  v_nonce_text TEXT;
  v_nonce UUID;
  v_txid BIGINT;
BEGIN
  IF p_target_group_id IS NULL
     OR p_allowed_operations IS NULL
     OR coalesce(pg_catalog.array_length(p_allowed_operations, 1), 0) = 0 THEN
    RETURN FALSE;
  END IF;

  v_nonce_text := nullif(pg_catalog.current_setting('roomsplit.operation_nonce', true), '');
  IF v_nonce_text IS NULL THEN
    RETURN FALSE;
  END IF;

  BEGIN
    v_nonce := v_nonce_text::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN FALSE;
  END;

  v_txid := pg_catalog.txid_current_if_assigned();
  IF v_txid IS NULL THEN
    RETURN FALSE;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM roomsplit_internal.archive_operation_contexts ctx
    WHERE ctx.nonce = v_nonce
      AND ctx.target_group_id = p_target_group_id
      AND ctx.operation_type = ANY(p_allowed_operations)
      AND ctx.backend_pid = pg_catalog.pg_backend_pid()
      AND ctx.txid = v_txid
  );
END;
$$;

ALTER FUNCTION roomsplit_internal.is_valid_operation_context(UUID, TEXT[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION roomsplit_internal.is_valid_operation_context(UUID, TEXT[])
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION roomsplit_internal.group_references_any_user(
  p_group_id UUID,
  p_user_ids UUID[]
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_user_texts TEXT[];
BEGIN
  IF p_group_id IS NULL
     OR p_user_ids IS NULL
     OR coalesce(pg_catalog.array_length(p_user_ids, 1), 0) = 0 THEN
    RETURN FALSE;
  END IF;

  SELECT pg_catalog.array_agg(u::TEXT)
  INTO v_user_texts
  FROM pg_catalog.unnest(p_user_ids) AS u
  WHERE u IS NOT NULL;

  IF v_user_texts IS NULL
     OR coalesce(pg_catalog.array_length(v_user_texts, 1), 0) = 0 THEN
    RETURN FALSE;
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM public.group_members gm
    WHERE gm.group_id = p_group_id
      AND gm.user_id = ANY(p_user_ids)
    UNION ALL
    SELECT 1 FROM public.contributions c
    WHERE c.group_id = p_group_id
      AND (c.member_id = ANY(p_user_ids) OR c.confirmed_by_admin_id = ANY(p_user_ids))
    UNION ALL
    SELECT 1 FROM public.fund_requests fr
    WHERE fr.group_id = p_group_id
      AND (fr.member_id = ANY(p_user_ids) OR fr.reviewed_by_admin_id = ANY(p_user_ids))
    UNION ALL
    SELECT 1 FROM public.fund_adjustments fa
    WHERE fa.group_id = p_group_id
      AND (
        fa.recipient_id = ANY(p_user_ids)
        OR fa.target_member_id = ANY(p_user_ids)
        OR fa.created_by_id = ANY(p_user_ids)
      )
    UNION ALL
    SELECT 1 FROM public.personal_loans pl
    WHERE pl.group_id = p_group_id
      AND (pl.borrower_id = ANY(p_user_ids) OR pl.lender_id = ANY(p_user_ids))
    UNION ALL
    SELECT 1 FROM public.loan_repayments lr
    WHERE lr.group_id = p_group_id
      AND (
        lr.submitted_by_id = ANY(p_user_ids)
        OR lr.confirmed_by_id = ANY(p_user_ids)
        OR lr.reviewed_by_id = ANY(p_user_ids)
      )
    UNION ALL
    SELECT 1 FROM public.settlement_transfers st
    WHERE st.group_id = p_group_id
      AND (
        st.from_member_id = ANY(p_user_ids)
        OR st.to_member_id = ANY(p_user_ids)
        OR st.recorded_by_id = ANY(p_user_ids)
      )
    UNION ALL
    SELECT 1 FROM public.expenses e
    WHERE e.group_id = p_group_id
      AND (
        e.shared_member_ids && p_user_ids
        OR e.personal_payer_id = ANY(p_user_ids)
        OR e.purchaser_id = ANY(p_user_ids)
        OR e.created_by_member_id = ANY(p_user_ids)
        OR EXISTS (
          SELECT 1
          FROM pg_catalog.jsonb_array_elements(
            CASE
              WHEN pg_catalog.jsonb_typeof(e.personal_allocations) = 'array' THEN e.personal_allocations
              ELSE '[]'::jsonb
            END
          ) AS elem
          WHERE (elem->>'memberId') = ANY(v_user_texts)
        )
      )
    UNION ALL
    SELECT 1 FROM public.group_funds gf
    WHERE gf.group_id = p_group_id
      AND (
        gf.member_targets ?| v_user_texts
        OR gf.created_by_id = ANY(p_user_ids)
        OR gf.updated_by_id = ANY(p_user_ids)
      )
    UNION ALL
    SELECT 1 FROM public.departed_member_write_offs dmw
    WHERE dmw.group_id = p_group_id
      AND dmw.affected_member_id = ANY(p_user_ids)
    UNION ALL
    SELECT 1 FROM public.member_ledger_opening_snapshots mlos
    WHERE mlos.group_id = p_group_id
      AND mlos.member_id = ANY(p_user_ids)
    UNION ALL
    SELECT 1 FROM public.member_fund_opening_snapshots mfos
    WHERE mfos.group_id = p_group_id
      AND mfos.member_id = ANY(p_user_ids)
    UNION ALL
    SELECT 1 FROM public.member_settlement_pair_opening_snapshots msp
    WHERE msp.group_id = p_group_id
      AND (msp.from_member_id = ANY(p_user_ids) OR msp.to_member_id = ANY(p_user_ids))
  );
END;
$$;

ALTER FUNCTION roomsplit_internal.group_references_any_user(UUID, UUID[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION roomsplit_internal.group_references_any_user(UUID, UUID[])
  FROM PUBLIC, anon, authenticated, service_role;

-- ============================================================================
-- 2. Archive Execution Audit Table (Append-Only for service_role)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.financial_archive_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  cutoff_date DATE NOT NULL,
  target_group_id UUID,
  dry_run BOOLEAN NOT NULL DEFAULT TRUE,
  summary JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_financial_archive_runs_run_at
  ON public.financial_archive_runs (run_at DESC);

CREATE INDEX IF NOT EXISTS idx_financial_archive_runs_cutoff
  ON public.financial_archive_runs (cutoff_date DESC, run_at DESC);

CREATE INDEX IF NOT EXISTS idx_financial_archive_runs_target_group
  ON public.financial_archive_runs (target_group_id, run_at DESC)
  WHERE target_group_id IS NOT NULL;

ALTER TABLE public.financial_archive_runs OWNER TO postgres;
ALTER TABLE public.financial_archive_runs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.financial_archive_runs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.financial_archive_runs TO service_role;

-- ============================================================================
-- 3. Nonce-Based Activity Tracking Suppression (Retires roomsplit.lifecycle_running)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.touch_roomsplit_activity(
  p_group_id UUID,
  p_actor_id UUID DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, roomsplit_internal
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_actor UUID := coalesce(p_actor_id, public.try_current_roomsplit_user_id());
BEGIN
  IF p_group_id IS NOT NULL
     AND roomsplit_internal.is_valid_operation_context(
           p_group_id,
           ARRAY['account_lifecycle', 'financial_archive']
         ) THEN
    RETURN;
  END IF;

  IF p_group_id IS NOT NULL THEN
    UPDATE public.groups
    SET last_activity_at = v_now
    WHERE id = p_group_id
      AND (last_activity_at IS NULL OR last_activity_at < v_now);
  END IF;

  IF v_actor IS NOT NULL THEN
    UPDATE public.profiles
    SET last_activity_at = v_now
    WHERE id = v_actor
      AND (last_activity_at IS NULL OR last_activity_at < v_now);
  END IF;
END;
$$;

ALTER FUNCTION public.touch_roomsplit_activity(UUID, UUID) OWNER TO postgres;

CREATE OR REPLACE FUNCTION public.trg_touch_roomsplit_activity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, roomsplit_internal
AS $$
DECLARE
  v_group_id UUID := NULL;
  v_actor_id UUID := public.try_current_roomsplit_user_id();
BEGIN
  IF TG_TABLE_NAME = 'groups' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    -- Skip recursion when touch_roomsplit_activity only updated groups.last_activity_at
    IF TG_OP = 'UPDATE'
       AND NEW.last_activity_at IS DISTINCT FROM OLD.last_activity_at
       AND (to_jsonb(NEW) - 'last_activity_at') = (to_jsonb(OLD) - 'last_activity_at') THEN
      RETURN NEW;
    END IF;
    v_group_id := NEW.id;
    v_actor_id := coalesce(v_actor_id, NEW.main_admin_id);
  ELSIF TG_TABLE_NAME = 'group_secrets' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
  ELSIF TG_TABLE_NAME = 'group_members' THEN
    -- Ignore personal profile-sync updates (display_name, username, university_stage, phone, room_number)
    IF TG_OP = 'UPDATE'
       AND (to_jsonb(NEW) - ARRAY['display_name', 'username', 'university_stage', 'phone', 'room_number'])
         = (to_jsonb(OLD) - ARRAY['display_name', 'username', 'university_stage', 'phone', 'room_number']) THEN
      RETURN NEW;
    END IF;
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.user_id, OLD.user_id);
  ELSIF TG_TABLE_NAME = 'contributions' THEN
    -- Ignore personal profile-sync updates that only refresh member_name
    IF TG_OP = 'UPDATE'
       AND (to_jsonb(NEW) - 'member_name') = (to_jsonb(OLD) - 'member_name') THEN
      RETURN NEW;
    END IF;
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.confirmed_by_admin_id, OLD.confirmed_by_admin_id);
  ELSIF TG_TABLE_NAME = 'fund_requests' THEN
    -- Ignore personal profile-sync updates that only refresh member_name
    IF TG_OP = 'UPDATE'
       AND (to_jsonb(NEW) - 'member_name') = (to_jsonb(OLD) - 'member_name') THEN
      RETURN NEW;
    END IF;
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.reviewed_by_admin_id, NEW.member_id, OLD.member_id);
  ELSIF TG_TABLE_NAME = 'group_funds' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.updated_by_id, NEW.created_by_id, OLD.created_by_id);
  ELSIF TG_TABLE_NAME = 'fund_adjustments' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.created_by_id, OLD.created_by_id);
  ELSIF TG_TABLE_NAME = 'expenses' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.created_by_member_id, NEW.purchaser_id, OLD.created_by_member_id);
  ELSIF TG_TABLE_NAME = 'personal_loans' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.lender_id, NEW.borrower_id, OLD.lender_id);
  ELSIF TG_TABLE_NAME = 'loan_repayments' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.reviewed_by_id, NEW.submitted_by_id, NEW.confirmed_by_id, OLD.submitted_by_id);
  ELSIF TG_TABLE_NAME = 'settlement_transfers' THEN
    v_group_id := coalesce(NEW.group_id, OLD.group_id);
    v_actor_id := coalesce(v_actor_id, NEW.recorded_by_id, NEW.from_member_id, OLD.recorded_by_id);
  END IF;

  IF v_group_id IS NOT NULL
     AND roomsplit_internal.is_valid_operation_context(
           v_group_id,
           ARRAY['account_lifecycle', 'financial_archive']
         ) THEN
    RETURN coalesce(NEW, OLD);
  END IF;

  PERFORM public.touch_roomsplit_activity(v_group_id, v_actor_id);
  RETURN coalesce(NEW, OLD);
END;
$$;

ALTER FUNCTION public.trg_touch_roomsplit_activity() OWNER TO postgres;

REVOKE ALL ON FUNCTION
  public.touch_roomsplit_activity(UUID, UUID),
  public.trg_touch_roomsplit_activity()
FROM PUBLIC, anon, authenticated, service_role;

-- ============================================================================
-- 4. Archive Protection Trigger Functions & Bindings
-- ============================================================================

-- 4a. Block TRUNCATE across snapshot, group, audit, and protected ledger tables
CREATE OR REPLACE FUNCTION public.trg_block_archive_truncate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'TRUNCATE is forbidden on archive-protected table %.%.', TG_TABLE_SCHEMA, TG_TABLE_NAME;
END;
$$;

ALTER FUNCTION public.trg_block_archive_truncate() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.trg_block_archive_truncate()
  FROM PUBLIC, anon, authenticated, service_role;

-- 4b. Protect all 5 Migration 021 opening snapshot tables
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

  IF NOT roomsplit_internal.is_valid_operation_context(
           v_group_id,
           ARRAY['financial_archive', 'account_lifecycle']
         ) THEN
    RAISE EXCEPTION 'Direct mutation of %.% is forbidden without a valid archive or lifecycle operation context.', TG_TABLE_SCHEMA, TG_TABLE_NAME;
  END IF;

  RETURN coalesce(NEW, OLD);
END;
$$;

ALTER FUNCTION public.trg_protect_archive_snapshots() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.trg_protect_archive_snapshots()
  FROM PUBLIC, anon, authenticated, service_role;

-- 4c. Protect public.groups.archived_through_date & archived group deletion
CREATE OR REPLACE FUNCTION public.trg_protect_groups_archive_state()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, roomsplit_internal
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.archived_through_date IS NOT NULL
       AND NOT roomsplit_internal.is_valid_operation_context(
                 NEW.id,
                 ARRAY['financial_archive', 'account_lifecycle']
               ) THEN
      RAISE EXCEPTION 'Cannot insert a group with archived_through_date already set without a valid archive or lifecycle operation context.';
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'Changing groups.id is forbidden.';
    END IF;

    IF NEW.initial_fund IS DISTINCT FROM OLD.initial_fund THEN
      IF NOT roomsplit_internal.is_valid_operation_context(
               OLD.id,
               ARRAY['financial_archive']
             ) THEN
        RAISE EXCEPTION 'groups.initial_fund can only be modified by an authorized financial_archive operation.';
      END IF;
    END IF;

    IF NEW.archived_through_date IS DISTINCT FROM OLD.archived_through_date THEN
      IF NOT roomsplit_internal.is_valid_operation_context(
               OLD.id,
               ARRAY['financial_archive']
             ) THEN
        RAISE EXCEPTION 'groups.archived_through_date can only be modified by an authorized financial_archive operation.';
      END IF;

      IF OLD.archived_through_date IS NOT NULL
         AND (
           NEW.archived_through_date IS NULL
           OR NEW.archived_through_date < OLD.archived_through_date
         ) THEN
        RAISE EXCEPTION 'groups.archived_through_date cannot be cleared or moved backward (current cutoff: %).', OLD.archived_through_date;
      END IF;
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF (
         OLD.archived_through_date IS NOT NULL
         OR EXISTS (
           SELECT 1
           FROM public.group_ledger_opening_snapshots s
           WHERE s.group_id = OLD.id
         )
         OR EXISTS (
           SELECT 1
           FROM public.group_fund_opening_snapshots s
           WHERE s.group_id = OLD.id
         )
         OR EXISTS (
           SELECT 1
           FROM public.member_fund_opening_snapshots s
           WHERE s.group_id = OLD.id
         )
         OR EXISTS (
           SELECT 1
           FROM public.member_ledger_opening_snapshots s
           WHERE s.group_id = OLD.id
         )
         OR EXISTS (
           SELECT 1
           FROM public.member_settlement_pair_opening_snapshots s
           WHERE s.group_id = OLD.id
         )
       )
       AND NOT roomsplit_internal.is_valid_operation_context(
                 OLD.id,
                 ARRAY['account_lifecycle']
               ) THEN
      RAISE EXCEPTION 'Archived group % cannot be deleted without a valid account_lifecycle operation context.', OLD.id;
    END IF;
    RETURN OLD;
  END IF;

  RETURN coalesce(NEW, OLD);
END;
$$;

ALTER FUNCTION public.trg_protect_groups_archive_state() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.trg_protect_groups_archive_state()
  FROM PUBLIC, anon, authenticated, service_role;

-- 4c2. Protect public.group_funds against direct service_role DML & unauthorized archive/structural mutations
--      Uses SECURITY INVOKER so CURRENT_USER reflects the immediate DML role ('service_role' on direct DML
--      vs 'postgres' inside SECURITY DEFINER RPCs).
CREATE OR REPLACE FUNCTION public.trg_block_direct_service_role_group_funds()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF CURRENT_USER IN ('service_role', 'authenticated', 'anon') THEN
    RAISE EXCEPTION 'Direct % DML (% op) on public.group_funds is forbidden; use authorized RoomSplit RPCs.', CURRENT_USER, TG_OP;
  END IF;

  RETURN coalesce(NEW, OLD);
END;
$$;

ALTER FUNCTION public.trg_block_direct_service_role_group_funds() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.trg_block_direct_service_role_group_funds()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.trg_protect_group_funds()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, roomsplit_internal
AS $$
DECLARE
  v_group_id UUID;
  v_has_valid_ctx BOOLEAN := FALSE;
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

    IF NEW.is_primary IS DISTINCT FROM OLD.is_primary AND NOT v_has_valid_ctx THEN
      RAISE EXCEPTION 'Changing group_funds.is_primary is forbidden without a valid archive or lifecycle operation context.';
    END IF;

    IF (
         NEW.created_by_id IS DISTINCT FROM OLD.created_by_id
         OR NEW.created_by_name IS DISTINCT FROM OLD.created_by_name
         OR NEW.created_at IS DISTINCT FROM OLD.created_at
       )
       AND NOT v_has_valid_ctx THEN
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
      -- Block direct deletion while the parent group exists (which would orphan
      -- ON DELETE SET NULL fund_id links and corrupt fund snapshots/balances).
      -- Unarchived group deletion cascades cleanly once trg_protect_groups_archive_state allows it.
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

-- 4c3. Block direct service_role DML on public.contributions in archived groups
--      Uses SECURITY INVOKER so CURRENT_USER = 'service_role' catches direct service_role
--      INSERT/UPDATE/DELETE while SECURITY DEFINER RPCs (create/join/confirm/approve/manage/profile sync/lifecycle)
--      execute as postgres and continue working normally.
CREATE OR REPLACE FUNCTION public.trg_block_direct_service_role_contributions()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_group_id UUID;
  v_is_archived BOOLEAN := FALSE;
BEGIN
  IF CURRENT_USER NOT IN ('service_role', 'authenticated', 'anon') THEN
    RETURN coalesce(NEW, OLD);
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.group_id IS DISTINCT FROM OLD.group_id THEN
    RAISE EXCEPTION 'Changing group_id on public.contributions is forbidden.';
  END IF;

  v_group_id := CASE
    WHEN TG_OP = 'INSERT' THEN NEW.group_id
    ELSE OLD.group_id
  END;

  IF v_group_id IS NOT NULL THEN
    SELECT (
      g.archived_through_date IS NOT NULL
      OR EXISTS (
        SELECT 1
        FROM public.group_ledger_opening_snapshots s
        WHERE s.group_id = g.id
      )
      OR EXISTS (
        SELECT 1
        FROM public.group_fund_opening_snapshots s
        WHERE s.group_id = g.id
      )
      OR EXISTS (
        SELECT 1
        FROM public.member_fund_opening_snapshots s
        WHERE s.group_id = g.id
      )
      OR EXISTS (
        SELECT 1
        FROM public.member_ledger_opening_snapshots s
        WHERE s.group_id = g.id
      )
      OR EXISTS (
        SELECT 1
        FROM public.member_settlement_pair_opening_snapshots s
        WHERE s.group_id = g.id
      )
    )
    INTO v_is_archived
    FROM public.groups g
    WHERE g.id = v_group_id;
  END IF;

  IF coalesce(v_is_archived, FALSE) THEN
    RAISE EXCEPTION 'Direct % DML (% op) on public.contributions in archived group (%) is forbidden; use authorized RoomSplit RPCs.', CURRENT_USER, TG_OP, v_group_id;
  END IF;

  RETURN coalesce(NEW, OLD);
END;
$$;

ALTER FUNCTION public.trg_block_direct_service_role_contributions() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.trg_block_direct_service_role_contributions()
  FROM PUBLIC, anon, authenticated, service_role;

-- 4d. Archived-Period Immutability Guard for Financial Ledger Tables
--     Preserves active loans, pending repayments, all fund_requests rows,
--     cumulative active-member contributions, and profile name sync.
CREATE OR REPLACE FUNCTION public.trg_enforce_archived_period_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, roomsplit_internal
AS $$
DECLARE
  v_group_id UUID;
  v_archived_through DATE;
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
        -- Permit ONLY legitimate repayment balance/status progression on active/partially_repaid loans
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
        -- Permit ONLY lender confirmation or rejection of an existing pending repayment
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
      -- Preserve user cancel / admin pending cleanup; protect reviewed historical requests
      IF OLD.status <> 'pending' AND OLD.request_date <= v_archived_through THEN
        RAISE EXCEPTION 'Reviewed fund requests on or before the group archive cutoff (%) cannot be deleted.', v_archived_through;
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF NEW.request_date IS DISTINCT FROM OLD.request_date
         AND NEW.request_date <= v_archived_through THEN
        RAISE EXCEPTION 'Fund request dates cannot be moved into the archived period (%).', v_archived_through;
      END IF;

      IF OLD.status <> 'pending' AND OLD.request_date <= v_archived_through THEN
        -- Allow profile-sync member_name refreshes; forbid financial/status mutations
        IF (pg_catalog.to_jsonb(NEW) - 'member_name') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'member_name') THEN
          RAISE EXCEPTION 'Reviewed fund requests on or before the group archive cutoff (%) are immutable.', v_archived_through;
        END IF;
      END IF;
    END IF;

  ELSIF TG_TABLE_NAME = 'contributions' THEN
    -- Active members share 1 cumulative row per (group_id, member_id), so INSERT/UPDATE remain live.
    -- Guard DELETE against unauthorized removal once group archiving is enabled.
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

-- Attach protection triggers to the 5 snapshot tables
DROP TRIGGER IF EXISTS trg_group_ledger_opening_snapshots_protect ON public.group_ledger_opening_snapshots;
CREATE TRIGGER trg_group_ledger_opening_snapshots_protect
  BEFORE INSERT OR UPDATE OR DELETE ON public.group_ledger_opening_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.trg_protect_archive_snapshots();

DROP TRIGGER IF EXISTS trg_group_fund_opening_snapshots_protect ON public.group_fund_opening_snapshots;
CREATE TRIGGER trg_group_fund_opening_snapshots_protect
  BEFORE INSERT OR UPDATE OR DELETE ON public.group_fund_opening_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.trg_protect_archive_snapshots();

DROP TRIGGER IF EXISTS trg_member_fund_opening_snapshots_protect ON public.member_fund_opening_snapshots;
CREATE TRIGGER trg_member_fund_opening_snapshots_protect
  BEFORE INSERT OR UPDATE OR DELETE ON public.member_fund_opening_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.trg_protect_archive_snapshots();

DROP TRIGGER IF EXISTS trg_member_ledger_opening_snapshots_protect ON public.member_ledger_opening_snapshots;
CREATE TRIGGER trg_member_ledger_opening_snapshots_protect
  BEFORE INSERT OR UPDATE OR DELETE ON public.member_ledger_opening_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.trg_protect_archive_snapshots();

DROP TRIGGER IF EXISTS trg_member_settlement_pair_opening_snapshots_protect ON public.member_settlement_pair_opening_snapshots;
CREATE TRIGGER trg_member_settlement_pair_opening_snapshots_protect
  BEFORE INSERT OR UPDATE OR DELETE ON public.member_settlement_pair_opening_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.trg_protect_archive_snapshots();

-- Attach group archive state protection trigger
DROP TRIGGER IF EXISTS trg_groups_protect_archive_state ON public.groups;
CREATE TRIGGER trg_groups_protect_archive_state
  BEFORE INSERT OR UPDATE OR DELETE ON public.groups
  FOR EACH ROW EXECUTE FUNCTION public.trg_protect_groups_archive_state();

-- Attach group_funds protection triggers (01 SECURITY INVOKER guard runs before 02 SECURITY DEFINER guard)
DROP TRIGGER IF EXISTS trg_group_funds_01_block_direct_service_role ON public.group_funds;
CREATE TRIGGER trg_group_funds_01_block_direct_service_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.group_funds
  FOR EACH ROW EXECUTE FUNCTION public.trg_block_direct_service_role_group_funds();

DROP TRIGGER IF EXISTS trg_group_funds_02_protect_archive_state ON public.group_funds;
CREATE TRIGGER trg_group_funds_02_protect_archive_state
  BEFORE INSERT OR UPDATE OR DELETE ON public.group_funds
  FOR EACH ROW EXECUTE FUNCTION public.trg_protect_group_funds();

-- Attach archived-period ledger immutability triggers
DROP TRIGGER IF EXISTS trg_expenses_protect_archived_period ON public.expenses;
CREATE TRIGGER trg_expenses_protect_archived_period
  BEFORE INSERT OR UPDATE OR DELETE ON public.expenses
  FOR EACH ROW EXECUTE FUNCTION public.trg_enforce_archived_period_immutability();

DROP TRIGGER IF EXISTS trg_fund_adjustments_protect_archived_period ON public.fund_adjustments;
CREATE TRIGGER trg_fund_adjustments_protect_archived_period
  BEFORE INSERT OR UPDATE OR DELETE ON public.fund_adjustments
  FOR EACH ROW EXECUTE FUNCTION public.trg_enforce_archived_period_immutability();

DROP TRIGGER IF EXISTS trg_settlement_transfers_protect_archived_period ON public.settlement_transfers;
CREATE TRIGGER trg_settlement_transfers_protect_archived_period
  BEFORE INSERT OR UPDATE OR DELETE ON public.settlement_transfers
  FOR EACH ROW EXECUTE FUNCTION public.trg_enforce_archived_period_immutability();

DROP TRIGGER IF EXISTS trg_personal_loans_protect_archived_period ON public.personal_loans;
CREATE TRIGGER trg_personal_loans_protect_archived_period
  BEFORE INSERT OR UPDATE OR DELETE ON public.personal_loans
  FOR EACH ROW EXECUTE FUNCTION public.trg_enforce_archived_period_immutability();

DROP TRIGGER IF EXISTS trg_loan_repayments_protect_archived_period ON public.loan_repayments;
CREATE TRIGGER trg_loan_repayments_protect_archived_period
  BEFORE INSERT OR UPDATE OR DELETE ON public.loan_repayments
  FOR EACH ROW EXECUTE FUNCTION public.trg_enforce_archived_period_immutability();

DROP TRIGGER IF EXISTS trg_fund_requests_protect_archived_period ON public.fund_requests;
CREATE TRIGGER trg_fund_requests_protect_archived_period
  BEFORE INSERT OR UPDATE OR DELETE ON public.fund_requests
  FOR EACH ROW EXECUTE FUNCTION public.trg_enforce_archived_period_immutability();

DROP TRIGGER IF EXISTS trg_contributions_01_block_direct_service_role ON public.contributions;
CREATE TRIGGER trg_contributions_01_block_direct_service_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.contributions
  FOR EACH ROW EXECUTE FUNCTION public.trg_block_direct_service_role_contributions();

DROP TRIGGER IF EXISTS trg_contributions_protect_archived_period ON public.contributions;
CREATE TRIGGER trg_contributions_protect_archived_period
  BEFORE INSERT OR UPDATE OR DELETE ON public.contributions
  FOR EACH ROW EXECUTE FUNCTION public.trg_enforce_archived_period_immutability();

DROP TRIGGER IF EXISTS trg_departed_member_write_offs_protect_archived_period ON public.departed_member_write_offs;
CREATE TRIGGER trg_departed_member_write_offs_protect_archived_period
  BEFORE INSERT OR UPDATE OR DELETE ON public.departed_member_write_offs
  FOR EACH ROW EXECUTE FUNCTION public.trg_enforce_archived_period_immutability();

-- Revoke TRUNCATE and attach BEFORE TRUNCATE guards across all protected tables
REVOKE TRUNCATE ON TABLE
  public.group_ledger_opening_snapshots,
  public.group_fund_opening_snapshots,
  public.member_fund_opening_snapshots,
  public.member_ledger_opening_snapshots,
  public.member_settlement_pair_opening_snapshots,
  public.financial_archive_runs,
  public.groups,
  public.group_funds,
  public.expenses,
  public.fund_adjustments,
  public.settlement_transfers,
  public.personal_loans,
  public.loan_repayments,
  public.fund_requests,
  public.contributions,
  public.departed_member_write_offs
FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_group_ledger_opening_snapshots_block_truncate ON public.group_ledger_opening_snapshots;
CREATE TRIGGER trg_group_ledger_opening_snapshots_block_truncate
  BEFORE TRUNCATE ON public.group_ledger_opening_snapshots
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_group_fund_opening_snapshots_block_truncate ON public.group_fund_opening_snapshots;
CREATE TRIGGER trg_group_fund_opening_snapshots_block_truncate
  BEFORE TRUNCATE ON public.group_fund_opening_snapshots
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_member_fund_opening_snapshots_block_truncate ON public.member_fund_opening_snapshots;
CREATE TRIGGER trg_member_fund_opening_snapshots_block_truncate
  BEFORE TRUNCATE ON public.member_fund_opening_snapshots
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_member_ledger_opening_snapshots_block_truncate ON public.member_ledger_opening_snapshots;
CREATE TRIGGER trg_member_ledger_opening_snapshots_block_truncate
  BEFORE TRUNCATE ON public.member_ledger_opening_snapshots
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_member_settlement_pair_opening_snapshots_block_truncate ON public.member_settlement_pair_opening_snapshots;
CREATE TRIGGER trg_member_settlement_pair_opening_snapshots_block_truncate
  BEFORE TRUNCATE ON public.member_settlement_pair_opening_snapshots
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_financial_archive_runs_block_truncate ON public.financial_archive_runs;
CREATE TRIGGER trg_financial_archive_runs_block_truncate
  BEFORE TRUNCATE ON public.financial_archive_runs
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_groups_block_truncate ON public.groups;
CREATE TRIGGER trg_groups_block_truncate
  BEFORE TRUNCATE ON public.groups
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_group_funds_block_truncate ON public.group_funds;
CREATE TRIGGER trg_group_funds_block_truncate
  BEFORE TRUNCATE ON public.group_funds
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_expenses_block_truncate ON public.expenses;
CREATE TRIGGER trg_expenses_block_truncate
  BEFORE TRUNCATE ON public.expenses
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_fund_adjustments_block_truncate ON public.fund_adjustments;
CREATE TRIGGER trg_fund_adjustments_block_truncate
  BEFORE TRUNCATE ON public.fund_adjustments
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_settlement_transfers_block_truncate ON public.settlement_transfers;
CREATE TRIGGER trg_settlement_transfers_block_truncate
  BEFORE TRUNCATE ON public.settlement_transfers
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_personal_loans_block_truncate ON public.personal_loans;
CREATE TRIGGER trg_personal_loans_block_truncate
  BEFORE TRUNCATE ON public.personal_loans
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_loan_repayments_block_truncate ON public.loan_repayments;
CREATE TRIGGER trg_loan_repayments_block_truncate
  BEFORE TRUNCATE ON public.loan_repayments
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_fund_requests_block_truncate ON public.fund_requests;
CREATE TRIGGER trg_fund_requests_block_truncate
  BEFORE TRUNCATE ON public.fund_requests
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_contributions_block_truncate ON public.contributions;
CREATE TRIGGER trg_contributions_block_truncate
  BEFORE TRUNCATE ON public.contributions
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

DROP TRIGGER IF EXISTS trg_departed_member_write_offs_block_truncate ON public.departed_member_write_offs;
CREATE TRIGGER trg_departed_member_write_offs_block_truncate
  BEFORE TRUNCATE ON public.departed_member_write_offs
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_block_archive_truncate();

-- ============================================================================
-- 5. Lifecycle Processor Compatibility Upgrade (Per-Group Nonces + Snapshot Cleanup)
-- Preserves all rules from Migration 019 identically while:
--   1. Replacing roomsplit.lifecycle_running with per-group 'account_lifecycle' nonces
--   2. Deleting member_fund_opening_snapshots & group_fund_opening_snapshots
--      before deleting an inactive/empty group (satisfying ON DELETE RESTRICT FKs)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.process_roomsplit_account_lifecycle(
  p_dry_run BOOLEAN DEFAULT TRUE,
  p_as_of_date DATE DEFAULT CURRENT_DATE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, roomsplit_internal
AS $$
DECLARE
  v_as_of DATE := coalesce(p_as_of_date, CURRENT_DATE);
  v_dry_run BOOLEAN := coalesce(p_dry_run, TRUE);
  v_group_cutoff_date DATE := (v_as_of - INTERVAL '3 months')::DATE;
  v_user_cutoff_date DATE := (v_as_of - INTERVAL '5 months')::DATE;

  v_stage_expired_ids UUID[] := ARRAY[]::UUID[];
  v_inactive_user_ids UUID[] := ARRAY[]::UUID[];
  v_all_deleted_user_ids UUID[] := ARRAY[]::UUID[];
  v_logout_user_ids UUID[] := ARRAY[]::UUID[];
  v_pending_auth_rows JSONB := '[]'::jsonb;

  v_expired_accounts JSONB := '[]'::jsonb;
  v_inactive_accounts JSONB := '[]'::jsonb;
  v_ownership_transfers JSONB := '[]'::jsonb;
  v_membership_removals JSONB := '[]'::jsonb;
  v_groups_to_delete JSONB := '[]'::jsonb;
  v_inactive_groups_to_delete JSONB := '[]'::jsonb;
  v_logged_out_users JSONB := '[]'::jsonb;
  v_preserved_groups JSONB := '[]'::jsonb;
  v_write_offs_recorded JSONB := '[]'::jsonb;

  v_prof RECORD;
  v_grp RECORD;
  v_rem RECORD;
  v_affected RECORD;
  v_exp_row RECORD;
  v_loan_row RECORD;
  v_successor RECORD;

  v_grp_nonce UUID;
  v_is_group_inactive_3m BOOLEAN;
  v_active_count INT;
  v_old_admin_name TEXT;
  v_current_owner_id UUID;
  v_deleted_uid UUID;
  v_former_member_id UUID;
  v_dep_reason TEXT;
  v_orig_display_name TEXT;

  -- Exact snapshot balances for departed user in surviving group
  v_contrib_sum NUMERIC(14,2);
  v_returns_sum NUMERIC(14,2);
  v_personal_paid_sum NUMERIC(14,2);
  v_fair_share_sum NUMERIC(20,8);
  v_sent_settle_sum NUMERIC(14,2);
  v_recv_settle_sum NUMERIC(14,2);
  v_fund_net NUMERIC(14,2);
  v_personal_net NUMERIC(20,8);
  v_net_balance NUMERIC(14,2);
  v_write_off_type TEXT;

  -- Expense anonymization helpers
  v_new_shared UUID[];
  v_sid UUID;
  v_new_allocs JSONB;
  v_alloc JSONB;
  v_alloc_amt NUMERIC;
  v_payer_names TEXT;
  v_first_payer_id UUID;

  -- Activity description anonymization helpers
  v_trimmed_name TEXT;
  v_escaped_name TEXT;
  v_name_pattern TEXT;
  v_has_exact_name_collision BOOLEAN;
  v_other_names TEXT[];
  v_other_name TEXT;
  v_escaped_other TEXT;
  v_other_pattern TEXT;
  v_mask_nonce TEXT;
  v_mask_tokens TEXT[];
  v_mask_values TEXT[];
  v_mask_token TEXT;
  v_idx INT;
  v_act_row RECORD;
  v_masked_desc TEXT;
  v_new_desc TEXT;

  v_expired_count INT := 0;
  v_inactive_user_count INT := 0;
  v_transfer_count INT := 0;
  v_removal_count INT := 0;
  v_deleted_group_count INT := 0;
  v_inactive_group_count INT := 0;
  v_logged_out_count INT := 0;
  v_preserved_group_count INT := 0;
  v_write_off_count INT := 0;
  v_summary JSONB;
BEGIN
  -- Fail-closed authorization: strictly service_role only
  IF public.try_current_jwt_role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Permission denied: lifecycle processor requires service_role.';
  END IF;

  -- Prevent future p_as_of_date from triggering premature expiry or deletions
  IF v_as_of > CURRENT_DATE THEN
    RAISE EXCEPTION 'Invalid p_as_of_date (%): future dates later than CURRENT_DATE (%) are not permitted.', v_as_of, CURRENT_DATE;
  END IF;

  -- Serialize lifecycle runs to guard against concurrent duplicate execution
  PERFORM pg_catalog.pg_advisory_xact_lock(70072026);
  PERFORM pg_catalog.set_config('roomsplit.operation_nonce', '', true);

  -- Step 1: Collect University-Stage Expired AND 5-Month Inactive User Accounts (kept separate)
  FOR v_prof IN
    SELECT id, clerk_user_id, name, username, university_stage, account_expires_at,
           coalesce(last_activity_at, created_at) AS effective_last_activity
    FROM public.profiles
    WHERE (account_expires_at IS NOT NULL AND account_expires_at <= v_as_of)
       OR ((coalesce(last_activity_at, created_at) AT TIME ZONE 'UTC')::DATE <= v_user_cutoff_date)
    ORDER BY created_at ASC, id ASC
  LOOP
    IF v_prof.account_expires_at IS NOT NULL AND v_prof.account_expires_at <= v_as_of THEN
      v_stage_expired_ids := array_append(v_stage_expired_ids, v_prof.id);
      v_all_deleted_user_ids := array_append(v_all_deleted_user_ids, v_prof.id);
      v_expired_count := v_expired_count + 1;
      v_expired_accounts := v_expired_accounts || jsonb_build_array(
        jsonb_build_object(
          'user_id', v_prof.id,
          'name', v_prof.name,
          'username', v_prof.username,
          'university_stage', v_prof.university_stage,
          'account_expires_at', v_prof.account_expires_at
        )
      );
      v_pending_auth_rows := v_pending_auth_rows || jsonb_build_array(
        jsonb_build_object(
          'user_id', v_prof.id,
          'clerk_user_id', v_prof.clerk_user_id,
          'reason', 'stage_expired'
        )
      );
    ELSIF (v_prof.effective_last_activity AT TIME ZONE 'UTC')::DATE <= v_user_cutoff_date THEN
      v_inactive_user_ids := array_append(v_inactive_user_ids, v_prof.id);
      v_all_deleted_user_ids := array_append(v_all_deleted_user_ids, v_prof.id);
      v_inactive_user_count := v_inactive_user_count + 1;
      v_inactive_accounts := v_inactive_accounts || jsonb_build_array(
        jsonb_build_object(
          'user_id', v_prof.id,
          'clerk_user_id', v_prof.clerk_user_id,
          'name', v_prof.name,
          'username', v_prof.username,
          'last_activity_at', v_prof.effective_last_activity
        )
      );
      v_pending_auth_rows := v_pending_auth_rows || jsonb_build_array(
        jsonb_build_object(
          'user_id', v_prof.id,
          'clerk_user_id', v_prof.clerk_user_id,
          'reason', 'user_inactivity_5m'
        )
      );
    END IF;
  END LOOP;

  -- Step 2: Evaluate every group affected by 3-month meaningful inactivity, 5-month user inactivity, or stage expiry
  FOR v_grp IN
    SELECT g.id, g.name, g.code, g.main_admin_id, g.currency,
           la.effective_last_activity
    FROM public.groups g
    CROSS JOIN LATERAL (
      SELECT GREATEST(
        g.created_at,
        coalesce((SELECT max(fa.created_at) FROM public.fund_adjustments fa WHERE fa.group_id = g.id AND fa.adjustment_type IN ('add', 'deduct', 'return', 'member_add', 'member_deduct')), g.created_at),
        coalesce((SELECT max(greatest(fr.created_at, coalesce(fr.reviewed_at, fr.created_at))) FROM public.fund_requests fr WHERE fr.group_id = g.id AND fr.status = 'approved'), g.created_at),
        coalesce((SELECT max(c.confirmed_at) FROM public.contributions c WHERE c.group_id = g.id AND c.confirmed_at IS NOT NULL AND c.confirmed_amount > 0), g.created_at),
        coalesce((SELECT max(e.created_at) FROM public.expenses e WHERE e.group_id = g.id), g.created_at),
        coalesce((SELECT max(act.created_at) FROM public.activities act WHERE act.group_id = g.id AND act.type IN ('contribution', 'shared_expense', 'personal_loan', 'loan_repayment') AND NOT (act.type = 'loan_repayment' AND act.title IN ('Loan Repayment Rejected', 'Loan Repayment Submitted (Pending)', 'Repayment Pending Confirmation'))), g.created_at),
        coalesce((SELECT max(pl.created_at) FROM public.personal_loans pl WHERE pl.group_id = g.id), g.created_at),
        coalesce((SELECT max(greatest(lr.created_at, coalesce(lr.reviewed_at, lr.created_at))) FROM public.loan_repayments lr WHERE lr.group_id = g.id AND lr.status = 'confirmed'), g.created_at),
        coalesce((SELECT max(st.created_at) FROM public.settlement_transfers st WHERE st.group_id = g.id), g.created_at)
      ) AS effective_last_activity
    ) la
    WHERE (la.effective_last_activity AT TIME ZONE 'UTC')::DATE <= v_group_cutoff_date
       OR (
         array_length(v_all_deleted_user_ids, 1) IS NOT NULL
         AND (
           g.main_admin_id = ANY(v_all_deleted_user_ids)
           OR roomsplit_internal.group_references_any_user(g.id, v_all_deleted_user_ids)
         )
       )
       OR NOT EXISTS (
         SELECT 1
         FROM public.group_members gm
         JOIN public.profiles p ON p.id = gm.user_id
         WHERE gm.group_id = g.id
           AND NOT (gm.user_id = ANY(v_all_deleted_user_ids))
           AND (p.account_expires_at IS NULL OR p.account_expires_at > v_as_of)
       )
    ORDER BY g.id ASC
    FOR UPDATE OF g
  LOOP
    v_grp_nonce := NULL;
    IF NOT v_dry_run THEN
      v_grp_nonce := gen_random_uuid();
      INSERT INTO roomsplit_internal.archive_operation_contexts (
        nonce, operation_type, target_group_id, backend_pid, txid
      )
      VALUES (
        v_grp_nonce,
        'account_lifecycle',
        v_grp.id,
        pg_catalog.pg_backend_pid(),
        pg_catalog.txid_current()
      );
      PERFORM pg_catalog.set_config('roomsplit.operation_nonce', v_grp_nonce::TEXT, true);
    END IF;

    v_is_group_inactive_3m :=
      (v_grp.effective_last_activity AT TIME ZONE 'UTC')::DATE <= v_group_cutoff_date;

    SELECT count(*) INTO v_active_count
    FROM public.group_members gm
    JOIN public.profiles p ON p.id = gm.user_id
    WHERE gm.group_id = v_grp.id
      AND NOT (gm.user_id = ANY(v_all_deleted_user_ids))
      AND (p.account_expires_at IS NULL OR p.account_expires_at > v_as_of);

    -- Rule A (3-month inactive group) OR empty group with zero surviving active members:
    IF v_is_group_inactive_3m OR v_active_count = 0 THEN
      v_deleted_group_count := v_deleted_group_count + 1;
      IF v_is_group_inactive_3m THEN
        v_inactive_group_count := v_inactive_group_count + 1;
        v_inactive_groups_to_delete := v_inactive_groups_to_delete || jsonb_build_array(
          jsonb_build_object(
            'group_id', v_grp.id,
            'group_name', v_grp.name,
            'code', v_grp.code,
            'reason', 'group_inactivity_3m',
            'last_activity_at', v_grp.effective_last_activity
          )
        );
      END IF;

      v_groups_to_delete := v_groups_to_delete || jsonb_build_array(
        jsonb_build_object(
          'group_id', v_grp.id,
          'group_name', v_grp.name,
          'code', v_grp.code,
          'reason', CASE WHEN v_is_group_inactive_3m THEN 'group_inactivity_3m' ELSE 'no_active_members' END,
          'last_activity_at', v_grp.effective_last_activity
        )
      );

      -- Log out surviving members affected by a deleted 3-month inactive group while keeping their personal accounts intact
      FOR v_affected IN
        SELECT gm.user_id, p.clerk_user_id, p.name, p.username
        FROM public.group_members gm
        JOIN public.profiles p ON p.id = gm.user_id
        WHERE gm.group_id = v_grp.id
          AND NOT (gm.user_id = ANY(v_all_deleted_user_ids))
          AND (p.account_expires_at IS NULL OR p.account_expires_at > v_as_of)
        ORDER BY gm.joined_at ASC, gm.user_id ASC
      LOOP
        IF NOT (v_affected.user_id = ANY(v_logout_user_ids)) THEN
          v_logout_user_ids := array_append(v_logout_user_ids, v_affected.user_id);
          v_logged_out_count := v_logged_out_count + 1;
          v_logged_out_users := v_logged_out_users || jsonb_build_array(
            jsonb_build_object(
              'user_id', v_affected.user_id,
              'clerk_user_id', v_affected.clerk_user_id,
              'name', v_affected.name,
              'username', v_affected.username,
              'group_id', v_grp.id,
              'group_name', v_grp.name,
              'reason', 'group_inactivity_3m'
            )
          );

          IF NOT v_dry_run THEN
            UPDATE public.profiles
            SET force_logout_after = NOW(),
                updated_at = NOW()
            WHERE id = v_affected.user_id;

            INSERT INTO public.pending_session_logouts (
              user_id, clerk_user_id, reason, group_id
            )
            VALUES (
              v_affected.user_id, v_affected.clerk_user_id, 'group_inactivity_3m', v_grp.id
            )
            ON CONFLICT (user_id) WHERE completed_at IS NULL DO UPDATE SET
              queued_at = NOW(),
              group_id = EXCLUDED.group_id,
              clerk_user_id = coalesce(EXCLUDED.clerk_user_id, public.pending_session_logouts.clerk_user_id),
              reason = EXCLUDED.reason;
          END IF;
        END IF;
      END LOOP;

      IF NOT v_dry_run THEN
        -- Delete child snapshot tables holding ON DELETE RESTRICT FKs to group_funds before deleting the group
        DELETE FROM public.member_fund_opening_snapshots WHERE group_id = v_grp.id;
        DELETE FROM public.group_fund_opening_snapshots WHERE group_id = v_grp.id;
        DELETE FROM public.groups WHERE id = v_grp.id;
      END IF;
    ELSE
      -- Surviving group with active members -> preserve group, active members, AND exact historical math
      v_preserved_group_count := v_preserved_group_count + 1;
      v_preserved_groups := v_preserved_groups || jsonb_build_array(
        jsonb_build_object(
          'group_id', v_grp.id,
          'group_name', v_grp.name,
          'remaining_active_count', v_active_count
        )
      );
      v_current_owner_id := v_grp.main_admin_id;

      IF array_length(v_all_deleted_user_ids, 1) IS NOT NULL THEN
        FOR v_rem IN
          SELECT gm.user_id, gm.display_name
          FROM public.group_members gm
          WHERE gm.group_id = v_grp.id
            AND gm.user_id = ANY(v_all_deleted_user_ids)
          ORDER BY gm.joined_at ASC, gm.user_id ASC
        LOOP
          v_removal_count := v_removal_count + 1;
          v_membership_removals := v_membership_removals || jsonb_build_array(
            jsonb_build_object(
              'group_id', v_grp.id,
              'group_name', v_grp.name,
              'user_id', v_rem.user_id,
              'user_name', v_rem.display_name,
              'reason', CASE WHEN v_rem.user_id = ANY(v_inactive_user_ids) THEN 'user_inactivity_5m' ELSE 'stage_expired' END
            )
          );
        END LOOP;
      END IF;

      -- Ensure Main Admin ownership transfers cleanly if current owner is deleted/expired
      IF v_grp.main_admin_id = ANY(v_all_deleted_user_ids) OR NOT EXISTS (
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
          AND NOT (gm.user_id = ANY(v_all_deleted_user_ids))
          AND (p.account_expires_at IS NULL OR p.account_expires_at > v_as_of)
        ORDER BY CASE WHEN gm.role = 'co_admin' THEN 0 ELSE 1 END ASC,
                 gm.joined_at ASC,
                 gm.user_id ASC
        LIMIT 1;

        IF v_successor.user_id IS NOT NULL THEN
          v_current_owner_id := v_successor.user_id;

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
              coalesce(v_old_admin_name, 'Main Admin') || ' account removed; Main Admin ownership transferred to ' || v_successor.display_name,
              0,
              'System',
              v_successor.display_name,
              v_as_of::TEXT
            );
          END IF;
        END IF;
      END IF;

      -- Snapshot exact write-offs and anonymize historical financial involvement (NEVER rescale/delete historical cash flows)
      IF NOT v_dry_run AND array_length(v_all_deleted_user_ids, 1) IS NOT NULL THEN
        FOREACH v_deleted_uid IN ARRAY v_all_deleted_user_ids
        LOOP
          IF roomsplit_internal.group_references_any_user(v_grp.id, ARRAY[v_deleted_uid]) THEN
            v_former_member_id := gen_random_uuid();
            v_dep_reason := CASE
              WHEN v_deleted_uid = ANY(v_inactive_user_ids) THEN 'user_inactivity_5m'
              ELSE 'stage_expired'
            END;

            SELECT coalesce(
              (SELECT gm.display_name FROM public.group_members gm WHERE gm.group_id = v_grp.id AND gm.user_id = v_deleted_uid LIMIT 1),
              (SELECT p.name FROM public.profiles p WHERE p.id = v_deleted_uid LIMIT 1)
            ) INTO v_orig_display_name;

            -- Remove live membership & custom fund target keys
            DELETE FROM public.group_members
            WHERE group_id = v_grp.id AND user_id = v_deleted_uid;

            -- Compute exact pre-anonymization ledger components for v_deleted_uid
            SELECT coalesce(sum(confirmed_amount), 0)
            INTO v_contrib_sum
            FROM public.contributions
            WHERE group_id = v_grp.id AND member_id = v_deleted_uid;

            v_returns_sum :=
              coalesce((
                SELECT sum(amount)
                FROM public.fund_adjustments
                WHERE group_id = v_grp.id
                  AND adjustment_type = 'return'
                  AND recipient_id = v_deleted_uid
              ), 0)
              + coalesce((
                SELECT opening_fund_returns_received
                FROM public.member_ledger_opening_snapshots
                WHERE group_id = v_grp.id
                  AND member_id = v_deleted_uid
              ), 0);

            v_personal_paid_sum :=
              coalesce((
                SELECT sum(
                  CASE
                    WHEN personal_allocations IS NOT NULL
                         AND jsonb_typeof(personal_allocations) = 'array'
                         AND jsonb_array_length(personal_allocations) > 0 THEN
                      coalesce((
                        SELECT sum(greatest(0, coalesce((elem->>'amount')::NUMERIC, 0)))
                        FROM jsonb_array_elements(personal_allocations) elem
                        WHERE elem->>'memberId' = v_deleted_uid::TEXT
                      ), 0)
                    WHEN personal_payer_id = v_deleted_uid AND paid_personally > 0 THEN
                      paid_personally
                    ELSE 0
                  END
                )
                FROM public.expenses
                WHERE group_id = v_grp.id
              ), 0)
              + coalesce((
                SELECT opening_personal_payments
                FROM public.member_ledger_opening_snapshots
                WHERE group_id = v_grp.id
                  AND member_id = v_deleted_uid
              ), 0);

            v_fair_share_sum :=
              coalesce((
                SELECT sum(
                  amount / NULLIF(array_length(shared_member_ids, 1), 0)::NUMERIC
                )
                FROM public.expenses
                WHERE group_id = v_grp.id
                  AND v_deleted_uid = ANY(shared_member_ids)
              ), 0)
              + coalesce((
                SELECT opening_fair_share
                FROM public.member_ledger_opening_snapshots
                WHERE group_id = v_grp.id
                  AND member_id = v_deleted_uid
              ), 0);

            v_sent_settle_sum :=
              coalesce((
                SELECT sum(amount)
                FROM public.settlement_transfers
                WHERE group_id = v_grp.id AND from_member_id = v_deleted_uid
              ), 0)
              + coalesce((
                SELECT sum(opening_amount)
                FROM public.member_settlement_pair_opening_snapshots
                WHERE group_id = v_grp.id AND from_member_id = v_deleted_uid
              ), 0);

            v_recv_settle_sum :=
              coalesce((
                SELECT sum(amount)
                FROM public.settlement_transfers
                WHERE group_id = v_grp.id AND to_member_id = v_deleted_uid
              ), 0)
              + coalesce((
                SELECT sum(opening_amount)
                FROM public.member_settlement_pair_opening_snapshots
                WHERE group_id = v_grp.id AND to_member_id = v_deleted_uid
              ), 0);

            v_fund_net := round(v_contrib_sum - v_returns_sum, 2);
            v_personal_net := v_personal_paid_sum - v_fair_share_sum + v_sent_settle_sum - v_recv_settle_sum;
            v_net_balance := round(v_fund_net + v_personal_net, 2);

            v_write_off_type := CASE
              WHEN v_net_balance < -0.5 THEN 'uncollectible_debt'
              WHEN v_net_balance > 0.5 THEN 'forfeited_credit'
              ELSE 'settled_cleanly'
            END;

            IF abs(v_net_balance) >= 0.5 OR v_contrib_sum > 0 OR v_returns_sum > 0 OR v_personal_paid_sum > 0 OR v_fair_share_sum > 0 OR v_sent_settle_sum > 0 OR v_recv_settle_sum > 0 THEN
              INSERT INTO public.departed_member_write_offs (
                group_id, former_member_id, display_name, write_off_type,
                net_balance_at_departure, fund_net_at_departure, personal_net_at_departure,
                loan_write_off_amount, departure_reason, notes, departed_at
              )
              VALUES (
                v_grp.id, v_former_member_id, 'Former Member', v_write_off_type,
                v_net_balance, v_fund_net, round(v_personal_net, 2),
                0, v_dep_reason,
                CASE
                  WHEN v_write_off_type = 'uncollectible_debt' THEN 'Departed member unpaid balance written off without transferring debt to remaining members.'
                  WHEN v_write_off_type = 'forfeited_credit' THEN 'Departed member unclaimed positive credit retained without creating negative fund cash.'
                  ELSE 'Departed member ledger was settled cleanly at departure.'
                END,
                v_as_of
              );

              v_write_off_count := v_write_off_count + 1;
              v_write_offs_recorded := v_write_offs_recorded || jsonb_build_array(
                jsonb_build_object(
                  'group_id', v_grp.id,
                  'former_member_id', v_former_member_id,
                  'write_off_type', v_write_off_type,
                  'net_balance_at_departure', v_net_balance
                )
              );
            END IF;

            -- 1. Fund requests: remove pending requests (never added cash); anonymize historical reviewed requests
            DELETE FROM public.fund_requests
            WHERE group_id = v_grp.id AND member_id = v_deleted_uid AND status = 'pending';

            UPDATE public.fund_requests
            SET member_id = CASE WHEN member_id = v_deleted_uid THEN v_former_member_id ELSE member_id END,
                member_name = CASE WHEN member_id = v_deleted_uid THEN 'Former Member' ELSE member_name END,
                reviewed_by_admin_id = CASE WHEN reviewed_by_admin_id = v_deleted_uid THEN v_former_member_id ELSE reviewed_by_admin_id END,
                reviewed_by_admin_name = CASE WHEN reviewed_by_admin_id = v_deleted_uid THEN 'Former Member' ELSE reviewed_by_admin_name END
            WHERE group_id = v_grp.id
              AND (member_id = v_deleted_uid OR reviewed_by_admin_id = v_deleted_uid);

            -- 2. Contributions: PRESERVE confirmed cash & anonymize PII
            UPDATE public.contributions
            SET member_id = CASE WHEN member_id = v_deleted_uid THEN v_former_member_id ELSE member_id END,
                member_name = CASE WHEN member_id = v_deleted_uid THEN 'Former Member' ELSE member_name END,
                notes = CASE WHEN member_id = v_deleted_uid THEN NULL ELSE notes END,
                confirmed_by_admin_id = CASE WHEN confirmed_by_admin_id = v_deleted_uid THEN v_former_member_id ELSE confirmed_by_admin_id END,
                confirmed_by_admin_name = CASE WHEN confirmed_by_admin_id = v_deleted_uid THEN 'Former Member' ELSE confirmed_by_admin_name END
            WHERE group_id = v_grp.id
              AND (member_id = v_deleted_uid OR confirmed_by_admin_id = v_deleted_uid);

            -- 3. Fund adjustments: PRESERVE all cash & per-fund member adjustments & anonymize
            UPDATE public.fund_adjustments
            SET created_by_id = CASE WHEN created_by_id = v_deleted_uid THEN v_former_member_id ELSE created_by_id END,
                created_by_name = CASE WHEN created_by_id = v_deleted_uid THEN 'Former Member' ELSE created_by_name END,
                recipient_id = CASE WHEN recipient_id = v_deleted_uid THEN v_former_member_id ELSE recipient_id END,
                recipient_name = CASE WHEN recipient_id = v_deleted_uid THEN 'Former Member' ELSE recipient_name END,
                target_member_id = CASE WHEN target_member_id = v_deleted_uid THEN v_former_member_id ELSE target_member_id END,
                target_member_name = CASE WHEN target_member_id = v_deleted_uid THEN 'Former Member' ELSE target_member_name END
            WHERE group_id = v_grp.id
              AND (created_by_id = v_deleted_uid OR recipient_id = v_deleted_uid OR target_member_id = v_deleted_uid);

            -- 4. Group funds: REMOVE custom member_targets key (prevent customize_roomsplit_fund rejection) & anonymize audit fields
            UPDATE public.group_funds
            SET member_targets = member_targets - v_deleted_uid::TEXT,
                created_by_id = CASE WHEN created_by_id = v_deleted_uid THEN v_former_member_id ELSE created_by_id END,
                created_by_name = CASE WHEN created_by_id = v_deleted_uid THEN 'Former Member' ELSE created_by_name END,
                updated_by_id = CASE WHEN updated_by_id = v_deleted_uid THEN v_former_member_id ELSE updated_by_id END,
                updated_by_name = CASE WHEN updated_by_id = v_deleted_uid THEN 'Former Member' ELSE updated_by_name END
            WHERE group_id = v_grp.id
              AND (
                member_targets ? v_deleted_uid::TEXT
                OR created_by_id = v_deleted_uid
                OR updated_by_id = v_deleted_uid
              );

            -- 5. Personal loans & loan repayments:
            --    Reject pending repayments on X's loans, preserve confirmed repayments,
            --    write off any remaining open balance cleanly, and anonymize X.
            FOR v_loan_row IN
              SELECT *
              FROM public.personal_loans
              WHERE group_id = v_grp.id
                AND (borrower_id = v_deleted_uid OR lender_id = v_deleted_uid)
              FOR UPDATE
            LOOP
              UPDATE public.loan_repayments
              SET status = 'rejected',
                  remaining_after = v_loan_row.remaining_amount,
                  reviewed_at = NOW()
              WHERE loan_id = v_loan_row.id
                AND status = 'pending';

              IF v_loan_row.remaining_amount > 0 AND v_loan_row.status NOT IN ('settled', 'written_off') THEN
                INSERT INTO public.departed_member_write_offs (
                  group_id, former_member_id, display_name, write_off_type,
                  net_balance_at_departure, loan_write_off_amount,
                  affected_member_id, affected_member_name, departure_reason, notes, departed_at
                )
                VALUES (
                  v_grp.id,
                  v_former_member_id,
                  'Former Member',
                  CASE WHEN v_loan_row.borrower_id = v_deleted_uid THEN 'loan_uncollectible' ELSE 'loan_forfeited' END,
                  0,
                  v_loan_row.remaining_amount,
                  CASE WHEN v_loan_row.borrower_id = v_deleted_uid THEN v_loan_row.lender_id ELSE v_loan_row.borrower_id END,
                  CASE WHEN v_loan_row.borrower_id = v_deleted_uid THEN v_loan_row.lender_name ELSE v_loan_row.borrower_name END,
                  v_dep_reason,
                  'Personal loan (' || v_loan_row.description || ') written off upon account deletion.',
                  v_as_of
                );

                v_write_off_count := v_write_off_count + 1;
                v_write_offs_recorded := v_write_offs_recorded || jsonb_build_array(
                  jsonb_build_object(
                    'group_id', v_grp.id,
                    'former_member_id', v_former_member_id,
                    'write_off_type', CASE WHEN v_loan_row.borrower_id = v_deleted_uid THEN 'loan_uncollectible' ELSE 'loan_forfeited' END,
                    'loan_write_off_amount', v_loan_row.remaining_amount
                  )
                );

                UPDATE public.personal_loans
                SET written_off_amount = round(written_off_amount + remaining_amount, 2),
                    remaining_amount = 0,
                    status = 'written_off',
                    borrower_id = CASE WHEN borrower_id = v_deleted_uid THEN v_former_member_id ELSE borrower_id END,
                    borrower_name = CASE WHEN borrower_id = v_deleted_uid THEN 'Former Member' ELSE borrower_name END,
                    lender_id = CASE WHEN lender_id = v_deleted_uid THEN v_former_member_id ELSE lender_id END,
                    lender_name = CASE WHEN lender_id = v_deleted_uid THEN 'Former Member' ELSE lender_name END
                WHERE id = v_loan_row.id;
              ELSE
                UPDATE public.personal_loans
                SET borrower_id = CASE WHEN borrower_id = v_deleted_uid THEN v_former_member_id ELSE borrower_id END,
                    borrower_name = CASE WHEN borrower_id = v_deleted_uid THEN 'Former Member' ELSE borrower_name END,
                    lender_id = CASE WHEN lender_id = v_deleted_uid THEN v_former_member_id ELSE lender_id END,
                    lender_name = CASE WHEN lender_id = v_deleted_uid THEN 'Former Member' ELSE lender_name END
                WHERE id = v_loan_row.id;
              END IF;
            END LOOP;

            -- Anonymize v_deleted_uid when recorded as affected counterparty in existing write-off records
            UPDATE public.departed_member_write_offs
            SET affected_member_id = v_former_member_id,
                affected_member_name = 'Former Member'
            WHERE group_id = v_grp.id
              AND affected_member_id = v_deleted_uid;

            UPDATE public.loan_repayments
            SET submitted_by_id = CASE WHEN submitted_by_id = v_deleted_uid THEN v_former_member_id ELSE submitted_by_id END,
                confirmed_by_id = CASE WHEN confirmed_by_id = v_deleted_uid THEN v_former_member_id ELSE confirmed_by_id END,
                reviewed_by_id = CASE WHEN reviewed_by_id = v_deleted_uid THEN v_former_member_id ELSE reviewed_by_id END
            WHERE group_id = v_grp.id
              AND (submitted_by_id = v_deleted_uid OR confirmed_by_id = v_deleted_uid OR reviewed_by_id = v_deleted_uid);

            -- 6. Settlement transfers: PRESERVE completed peer settlements & anonymize IDs
            UPDATE public.settlement_transfers
            SET from_member_id = CASE WHEN from_member_id = v_deleted_uid THEN v_former_member_id ELSE from_member_id END,
                to_member_id = CASE WHEN to_member_id = v_deleted_uid THEN v_former_member_id ELSE to_member_id END,
                recorded_by_id = CASE WHEN recorded_by_id = v_deleted_uid THEN v_former_member_id ELSE recorded_by_id END
            WHERE group_id = v_grp.id
              AND (from_member_id = v_deleted_uid OR to_member_id = v_deleted_uid OR recorded_by_id = v_deleted_uid);

            -- 7. Expenses: PRESERVE exact amounts, fund amounts, shares, and personal allocations; anonymize IDs & names
            FOR v_exp_row IN
              SELECT *
              FROM public.expenses
              WHERE group_id = v_grp.id
                AND (
                  v_deleted_uid = ANY(shared_member_ids)
                  OR personal_payer_id = v_deleted_uid
                  OR purchaser_id = v_deleted_uid
                  OR created_by_member_id = v_deleted_uid
                  OR EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(coalesce(personal_allocations, '[]'::jsonb)) elem
                    WHERE elem->>'memberId' = v_deleted_uid::TEXT
                  )
                )
              FOR UPDATE
            LOOP
              v_new_shared := ARRAY[]::UUID[];
              FOREACH v_sid IN ARRAY coalesce(v_exp_row.shared_member_ids, ARRAY[]::UUID[])
              LOOP
                IF v_sid = v_deleted_uid THEN
                  IF NOT (v_former_member_id = ANY(v_new_shared)) THEN
                    v_new_shared := array_append(v_new_shared, v_former_member_id);
                  END IF;
                ELSE
                  IF NOT (v_sid = ANY(v_new_shared)) THEN
                    v_new_shared := array_append(v_new_shared, v_sid);
                  END IF;
                END IF;
              END LOOP;

              v_new_allocs := '[]'::jsonb;
              v_first_payer_id := NULL;
              v_payer_names := '';

              IF v_exp_row.personal_allocations IS NOT NULL
                 AND jsonb_typeof(v_exp_row.personal_allocations) = 'array'
                 AND jsonb_array_length(v_exp_row.personal_allocations) > 0 THEN
                FOR v_alloc IN SELECT * FROM jsonb_array_elements(v_exp_row.personal_allocations)
                LOOP
                  v_alloc_amt := coalesce((v_alloc->>'amount')::NUMERIC, 0);
                  IF v_alloc_amt <= 0 THEN
                    CONTINUE;
                  END IF;
                  IF v_alloc->>'memberId' = v_deleted_uid::TEXT THEN
                    v_new_allocs := v_new_allocs || jsonb_build_array(
                      jsonb_build_object(
                        'memberId', v_former_member_id,
                        'memberName', 'Former Member',
                        'amount', v_alloc_amt
                      )
                    );
                    v_first_payer_id := coalesce(v_first_payer_id, v_former_member_id);
                    v_payer_names := CASE WHEN v_payer_names = '' THEN 'Former Member' ELSE v_payer_names || ', Former Member' END;
                  ELSE
                    v_new_allocs := v_new_allocs || jsonb_build_array(v_alloc);
                    v_first_payer_id := coalesce(v_first_payer_id, (v_alloc->>'memberId')::UUID);
                    v_payer_names := CASE WHEN v_payer_names = '' THEN v_alloc->>'memberName' ELSE v_payer_names || ', ' || (v_alloc->>'memberName') END;
                  END IF;
                END LOOP;
              ELSE
                v_first_payer_id := CASE WHEN v_exp_row.personal_payer_id = v_deleted_uid THEN v_former_member_id ELSE v_exp_row.personal_payer_id END;
                v_payer_names := CASE WHEN v_exp_row.personal_payer_id = v_deleted_uid THEN 'Former Member' ELSE coalesce(v_exp_row.personal_payer_name, '') END;
              END IF;

              UPDATE public.expenses
              SET shared_member_ids = v_new_shared,
                  personal_payer_id = v_first_payer_id,
                  personal_payer_name = nullif(v_payer_names, ''),
                  personal_allocations = v_new_allocs,
                  purchaser_id = CASE WHEN purchaser_id = v_deleted_uid THEN v_former_member_id ELSE purchaser_id END,
                  purchaser_name = CASE WHEN purchaser_id = v_deleted_uid THEN 'Former Member' ELSE purchaser_name END,
                  created_by_member_id = CASE WHEN created_by_member_id = v_deleted_uid THEN v_former_member_id ELSE created_by_member_id END,
                  created_by_name = CASE WHEN created_by_member_id = v_deleted_uid THEN 'Former Member' ELSE created_by_name END
              WHERE id = v_exp_row.id;
            END LOOP;

            -- 8. Activities: scrub departed user's exact standalone display name to 'Former Member'
            --    while guarding against exact-name collisions and protecting longer known member full names.
            v_trimmed_name := trim(coalesce(v_orig_display_name, ''));
            IF v_trimmed_name <> '' AND v_trimmed_name <> 'Former Member' THEN
              SELECT EXISTS (
                SELECT 1
                FROM (
                  SELECT gm.display_name AS member_name
                  FROM public.group_members gm
                  WHERE gm.group_id = v_grp.id
                    AND gm.user_id <> v_deleted_uid
                  UNION ALL
                  SELECT p.name AS member_name
                  FROM public.group_members gm
                  JOIN public.profiles p ON p.id = gm.user_id
                  WHERE gm.group_id = v_grp.id
                    AND gm.user_id <> v_deleted_uid
                  UNION ALL
                  SELECT c.member_name
                  FROM public.contributions c
                  WHERE c.group_id = v_grp.id
                    AND c.member_id IS DISTINCT FROM v_deleted_uid
                    AND c.member_id IS DISTINCT FROM v_former_member_id
                  UNION ALL
                  SELECT c.confirmed_by_admin_name
                  FROM public.contributions c
                  WHERE c.group_id = v_grp.id
                    AND c.confirmed_by_admin_id IS DISTINCT FROM v_deleted_uid
                    AND c.confirmed_by_admin_id IS DISTINCT FROM v_former_member_id
                  UNION ALL
                  SELECT fr.member_name
                  FROM public.fund_requests fr
                  WHERE fr.group_id = v_grp.id
                    AND fr.member_id IS DISTINCT FROM v_deleted_uid
                    AND fr.member_id IS DISTINCT FROM v_former_member_id
                  UNION ALL
                  SELECT fr.reviewed_by_admin_name
                  FROM public.fund_requests fr
                  WHERE fr.group_id = v_grp.id
                    AND fr.reviewed_by_admin_id IS DISTINCT FROM v_deleted_uid
                    AND fr.reviewed_by_admin_id IS DISTINCT FROM v_former_member_id
                  UNION ALL
                  SELECT fa.created_by_name
                  FROM public.fund_adjustments fa
                  WHERE fa.group_id = v_grp.id
                    AND fa.created_by_id IS DISTINCT FROM v_deleted_uid
                    AND fa.created_by_id IS DISTINCT FROM v_former_member_id
                  UNION ALL
                  SELECT fa.recipient_name
                  FROM public.fund_adjustments fa
                  WHERE fa.group_id = v_grp.id
                    AND fa.recipient_id IS DISTINCT FROM v_deleted_uid
                    AND fa.recipient_id IS DISTINCT FROM v_former_member_id
                  UNION ALL
                  SELECT fa.target_member_name
                  FROM public.fund_adjustments fa
                  WHERE fa.group_id = v_grp.id
                    AND fa.target_member_id IS DISTINCT FROM v_deleted_uid
                    AND fa.target_member_id IS DISTINCT FROM v_former_member_id
                  UNION ALL
                  SELECT gf.created_by_name
                  FROM public.group_funds gf
                  WHERE gf.group_id = v_grp.id
                    AND gf.created_by_id IS DISTINCT FROM v_deleted_uid
                    AND gf.created_by_id IS DISTINCT FROM v_former_member_id
                  UNION ALL
                  SELECT gf.updated_by_name
                  FROM public.group_funds gf
                  WHERE gf.group_id = v_grp.id
                    AND gf.updated_by_id IS DISTINCT FROM v_deleted_uid
                    AND gf.updated_by_id IS DISTINCT FROM v_former_member_id
                  UNION ALL
                  SELECT pl.borrower_name
                  FROM public.personal_loans pl
                  WHERE pl.group_id = v_grp.id
                    AND pl.borrower_id IS DISTINCT FROM v_deleted_uid
                    AND pl.borrower_id IS DISTINCT FROM v_former_member_id
                  UNION ALL
                  SELECT pl.lender_name
                  FROM public.personal_loans pl
                  WHERE pl.group_id = v_grp.id
                    AND pl.lender_id IS DISTINCT FROM v_deleted_uid
                    AND pl.lender_id IS DISTINCT FROM v_former_member_id
                  UNION ALL
                  SELECT e.purchaser_name
                  FROM public.expenses e
                  WHERE e.group_id = v_grp.id
                    AND e.purchaser_id IS DISTINCT FROM v_deleted_uid
                    AND e.purchaser_id IS DISTINCT FROM v_former_member_id
                  UNION ALL
                  SELECT e.created_by_name
                  FROM public.expenses e
                  WHERE e.group_id = v_grp.id
                    AND e.created_by_member_id IS DISTINCT FROM v_deleted_uid
                    AND e.created_by_member_id IS DISTINCT FROM v_former_member_id
                  UNION ALL
                  SELECT e.personal_payer_name
                  FROM public.expenses e
                  WHERE e.group_id = v_grp.id
                    AND (
                      CASE
                        WHEN jsonb_typeof(e.personal_allocations) = 'array' THEN jsonb_array_length(e.personal_allocations)
                        ELSE 0
                      END
                    ) = 0
                    AND e.personal_payer_id IS DISTINCT FROM v_deleted_uid
                    AND e.personal_payer_id IS DISTINCT FROM v_former_member_id
                  UNION ALL
                  SELECT elem->>'memberName'
                  FROM public.expenses e
                  CROSS JOIN LATERAL jsonb_array_elements(
                    CASE
                      WHEN jsonb_typeof(e.personal_allocations) = 'array' THEN e.personal_allocations
                      ELSE '[]'::jsonb
                    END
                  ) AS elem
                  WHERE e.group_id = v_grp.id
                    AND jsonb_typeof(elem) = 'object'
                    AND elem->>'memberId' IS DISTINCT FROM v_deleted_uid::TEXT
                    AND elem->>'memberId' IS DISTINCT FROM v_former_member_id::TEXT
                  UNION ALL
                  SELECT dmw.affected_member_name
                  FROM public.departed_member_write_offs dmw
                  WHERE dmw.group_id = v_grp.id
                    AND dmw.affected_member_id IS DISTINCT FROM v_deleted_uid
                    AND dmw.affected_member_id IS DISTINCT FROM v_former_member_id
                ) other_members
                WHERE nullif(trim(coalesce(other_members.member_name, '')), '') IS NOT NULL
                  AND trim(other_members.member_name) <> 'Former Member'
                  AND lower(trim(other_members.member_name)) = lower(v_trimmed_name)
              ) INTO v_has_exact_name_collision;

              IF NOT v_has_exact_name_collision THEN
                v_escaped_name := v_trimmed_name;
                v_escaped_name := replace(v_escaped_name, '\', '\\');
                v_escaped_name := replace(v_escaped_name, '.', '\.');
                v_escaped_name := replace(v_escaped_name, '^', '\^');
                v_escaped_name := replace(v_escaped_name, '$', '\$');
                v_escaped_name := replace(v_escaped_name, '*', '\*');
                v_escaped_name := replace(v_escaped_name, '+', '\+');
                v_escaped_name := replace(v_escaped_name, '?', '\?');
                v_escaped_name := replace(v_escaped_name, '(', '\(');
                v_escaped_name := replace(v_escaped_name, ')', '\)');
                v_escaped_name := replace(v_escaped_name, '[', '\[');
                v_escaped_name := replace(v_escaped_name, ']', '\]');
                v_escaped_name := replace(v_escaped_name, '{', '\{');
                v_escaped_name := replace(v_escaped_name, '}', '\}');
                v_escaped_name := replace(v_escaped_name, '|', '\|');
                v_name_pattern := '(^|[^[:alnum:]_])' || v_escaped_name || '(?=$|[^[:alnum:]_])';

                SELECT coalesce(array_agg(cand ORDER BY char_length(cand) DESC, cand ASC), ARRAY[]::TEXT[])
                INTO v_other_names
                FROM (
                  SELECT DISTINCT trim(raw_name) AS cand
                  FROM (
                    SELECT gm.display_name AS raw_name
                    FROM public.group_members gm
                    WHERE gm.group_id = v_grp.id
                      AND gm.user_id <> v_deleted_uid
                    UNION ALL
                    SELECT p.name AS raw_name
                    FROM public.group_members gm
                    JOIN public.profiles p ON p.id = gm.user_id
                    WHERE gm.group_id = v_grp.id
                      AND gm.user_id <> v_deleted_uid
                    UNION ALL
                    SELECT c.member_name
                    FROM public.contributions c
                    WHERE c.group_id = v_grp.id
                      AND c.member_id IS DISTINCT FROM v_deleted_uid
                      AND c.member_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT c.confirmed_by_admin_name
                    FROM public.contributions c
                    WHERE c.group_id = v_grp.id
                      AND c.confirmed_by_admin_id IS DISTINCT FROM v_deleted_uid
                      AND c.confirmed_by_admin_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT fr.member_name
                    FROM public.fund_requests fr
                    WHERE fr.group_id = v_grp.id
                      AND fr.member_id IS DISTINCT FROM v_deleted_uid
                      AND fr.member_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT fr.reviewed_by_admin_name
                    FROM public.fund_requests fr
                    WHERE fr.group_id = v_grp.id
                      AND fr.reviewed_by_admin_id IS DISTINCT FROM v_deleted_uid
                      AND fr.reviewed_by_admin_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT fa.created_by_name
                    FROM public.fund_adjustments fa
                    WHERE fa.group_id = v_grp.id
                      AND fa.created_by_id IS DISTINCT FROM v_deleted_uid
                      AND fa.created_by_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT fa.recipient_name
                    FROM public.fund_adjustments fa
                    WHERE fa.group_id = v_grp.id
                      AND fa.recipient_id IS DISTINCT FROM v_deleted_uid
                      AND fa.recipient_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT fa.target_member_name
                    FROM public.fund_adjustments fa
                    WHERE fa.group_id = v_grp.id
                      AND fa.target_member_id IS DISTINCT FROM v_deleted_uid
                      AND fa.target_member_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT gf.created_by_name
                    FROM public.group_funds gf
                    WHERE gf.group_id = v_grp.id
                      AND gf.created_by_id IS DISTINCT FROM v_deleted_uid
                      AND gf.created_by_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT gf.updated_by_name
                    FROM public.group_funds gf
                    WHERE gf.group_id = v_grp.id
                      AND gf.updated_by_id IS DISTINCT FROM v_deleted_uid
                      AND gf.updated_by_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT pl.borrower_name
                    FROM public.personal_loans pl
                    WHERE pl.group_id = v_grp.id
                      AND pl.borrower_id IS DISTINCT FROM v_deleted_uid
                      AND pl.borrower_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT pl.lender_name
                    FROM public.personal_loans pl
                    WHERE pl.group_id = v_grp.id
                      AND pl.lender_id IS DISTINCT FROM v_deleted_uid
                      AND pl.lender_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT e.purchaser_name
                    FROM public.expenses e
                    WHERE e.group_id = v_grp.id
                      AND e.purchaser_id IS DISTINCT FROM v_deleted_uid
                      AND e.purchaser_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT e.created_by_name
                    FROM public.expenses e
                    WHERE e.group_id = v_grp.id
                      AND e.created_by_member_id IS DISTINCT FROM v_deleted_uid
                      AND e.created_by_member_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT e.personal_payer_name
                    FROM public.expenses e
                    WHERE e.group_id = v_grp.id
                      AND (
                        CASE
                          WHEN jsonb_typeof(e.personal_allocations) = 'array' THEN jsonb_array_length(e.personal_allocations)
                          ELSE 0
                        END
                      ) = 0
                      AND e.personal_payer_id IS DISTINCT FROM v_deleted_uid
                      AND e.personal_payer_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT elem->>'memberName'
                    FROM public.expenses e
                    CROSS JOIN LATERAL jsonb_array_elements(
                      CASE
                        WHEN jsonb_typeof(e.personal_allocations) = 'array' THEN e.personal_allocations
                        ELSE '[]'::jsonb
                      END
                    ) AS elem
                    WHERE e.group_id = v_grp.id
                      AND jsonb_typeof(elem) = 'object'
                      AND elem->>'memberId' IS DISTINCT FROM v_deleted_uid::TEXT
                      AND elem->>'memberId' IS DISTINCT FROM v_former_member_id::TEXT
                    UNION ALL
                    SELECT dmw.affected_member_name
                    FROM public.departed_member_write_offs dmw
                    WHERE dmw.group_id = v_grp.id
                      AND dmw.affected_member_id IS DISTINCT FROM v_deleted_uid
                      AND dmw.affected_member_id IS DISTINCT FROM v_former_member_id
                    UNION ALL
                    SELECT act.actor_name FROM public.activities act WHERE act.group_id = v_grp.id
                    UNION ALL
                    SELECT regexp_replace(act.target_name, ' \((Admin|Co-Admin)\)$', '')
                    FROM public.activities act
                    WHERE act.group_id = v_grp.id
                  ) names_pool
                  WHERE nullif(trim(coalesce(raw_name, '')), '') IS NOT NULL
                    AND trim(raw_name) NOT IN ('Former Member', 'System', v_trimmed_name)
                    AND trim(raw_name) ~ v_name_pattern
                ) matched_others;

                v_mask_nonce := replace(gen_random_uuid()::TEXT, '-', '');

                FOR v_act_row IN
                  SELECT id, actor_name, target_name, description
                  FROM public.activities
                  WHERE group_id = v_grp.id
                    AND (
                      actor_name = v_orig_display_name
                      OR target_name = v_orig_display_name
                      OR description ~ v_name_pattern
                    )
                  FOR UPDATE
                LOOP
                  v_new_desc := v_act_row.description;

                  IF v_new_desc IS NOT NULL AND v_new_desc ~ v_name_pattern THEN
                    v_masked_desc := v_new_desc;
                    v_mask_tokens := ARRAY[]::TEXT[];
                    v_mask_values := ARRAY[]::TEXT[];
                    v_idx := 0;

                    FOREACH v_other_name IN ARRAY v_other_names
                    LOOP
                      v_escaped_other := v_other_name;
                      v_escaped_other := replace(v_escaped_other, '\', '\\');
                      v_escaped_other := replace(v_escaped_other, '.', '\.');
                      v_escaped_other := replace(v_escaped_other, '^', '\^');
                      v_escaped_other := replace(v_escaped_other, '$', '\$');
                      v_escaped_other := replace(v_escaped_other, '*', '\*');
                      v_escaped_other := replace(v_escaped_other, '+', '\+');
                      v_escaped_other := replace(v_escaped_other, '?', '\?');
                      v_escaped_other := replace(v_escaped_other, '(', '\(');
                      v_escaped_other := replace(v_escaped_other, ')', '\)');
                      v_escaped_other := replace(v_escaped_other, '[', '\[');
                      v_escaped_other := replace(v_escaped_other, ']', '\]');
                      v_escaped_other := replace(v_escaped_other, '{', '\{');
                      v_escaped_other := replace(v_escaped_other, '}', '\}');
                      v_escaped_other := replace(v_escaped_other, '|', '\|');
                      v_other_pattern := '(^|[^[:alnum:]_])' || v_escaped_other || '(?=$|[^[:alnum:]_])';

                      IF v_masked_desc ~ v_other_pattern THEN
                        v_idx := v_idx + 1;
                        v_mask_token := '__RS_NAME_' || v_mask_nonce || '_' || v_idx::TEXT || '__';
                        v_masked_desc := regexp_replace(v_masked_desc, v_other_pattern, '\1' || v_mask_token, 'g');
                        v_mask_tokens := array_append(v_mask_tokens, v_mask_token);
                        v_mask_values := array_append(v_mask_values, v_other_name);
                      END IF;
                    END LOOP;

                    v_new_desc := regexp_replace(v_masked_desc, v_name_pattern, '\1Former Member', 'g');

                    IF v_idx > 0 THEN
                      FOR i IN 1..v_idx LOOP
                        v_new_desc := replace(v_new_desc, v_mask_tokens[i], v_mask_values[i]);
                      END LOOP;
                    END IF;
                  END IF;

                  IF v_act_row.actor_name = v_orig_display_name
                     OR v_act_row.target_name = v_orig_display_name
                     OR v_new_desc IS DISTINCT FROM v_act_row.description THEN
                    UPDATE public.activities
                    SET actor_name = CASE WHEN actor_name = v_orig_display_name THEN 'Former Member' ELSE actor_name END,
                        target_name = CASE WHEN target_name = v_orig_display_name THEN 'Former Member' ELSE target_name END,
                        description = v_new_desc
                    WHERE id = v_act_row.id;
                  END IF;
                END LOOP;
              END IF;
            END IF;

            -- 9. Opening snapshots: anonymize departed user UUID to v_former_member_id
            --    while preserving every snapshot amount and checking for PK conflicts.
            IF EXISTS (
              SELECT 1
              FROM public.member_ledger_opening_snapshots src
              JOIN public.member_ledger_opening_snapshots dst
                ON dst.group_id = src.group_id
               AND dst.member_id = v_former_member_id
              WHERE src.group_id = v_grp.id
                AND src.member_id = v_deleted_uid
            ) THEN
              RAISE EXCEPTION 'Primary-key conflict anonymizing member_ledger_opening_snapshots for group % and former member %.', v_grp.id, v_former_member_id;
            END IF;

            UPDATE public.member_ledger_opening_snapshots
            SET member_id = v_former_member_id,
                updated_at = NOW()
            WHERE group_id = v_grp.id
              AND member_id = v_deleted_uid;

            IF EXISTS (
              SELECT 1
              FROM public.member_fund_opening_snapshots src
              JOIN public.member_fund_opening_snapshots dst
                ON dst.group_id = src.group_id
               AND dst.fund_id = src.fund_id
               AND dst.member_id = v_former_member_id
              WHERE src.group_id = v_grp.id
                AND src.member_id = v_deleted_uid
            ) THEN
              RAISE EXCEPTION 'Primary-key conflict anonymizing member_fund_opening_snapshots for group % and former member %.', v_grp.id, v_former_member_id;
            END IF;

            UPDATE public.member_fund_opening_snapshots
            SET member_id = v_former_member_id,
                updated_at = NOW()
            WHERE group_id = v_grp.id
              AND member_id = v_deleted_uid;

            IF EXISTS (
              SELECT 1
              FROM public.member_settlement_pair_opening_snapshots src
              JOIN public.member_settlement_pair_opening_snapshots dst
                ON dst.group_id = src.group_id
               AND dst.from_member_id = CASE WHEN src.from_member_id = v_deleted_uid THEN v_former_member_id ELSE src.from_member_id END
               AND dst.to_member_id = CASE WHEN src.to_member_id = v_deleted_uid THEN v_former_member_id ELSE src.to_member_id END
              WHERE src.group_id = v_grp.id
                AND (src.from_member_id = v_deleted_uid OR src.to_member_id = v_deleted_uid)
            ) THEN
              RAISE EXCEPTION 'Primary-key conflict anonymizing member_settlement_pair_opening_snapshots for group % and former member %.', v_grp.id, v_former_member_id;
            END IF;

            UPDATE public.member_settlement_pair_opening_snapshots
            SET from_member_id = CASE WHEN from_member_id = v_deleted_uid THEN v_former_member_id ELSE from_member_id END,
                to_member_id = CASE WHEN to_member_id = v_deleted_uid THEN v_former_member_id ELSE to_member_id END,
                updated_at = NOW()
            WHERE group_id = v_grp.id
              AND (from_member_id = v_deleted_uid OR to_member_id = v_deleted_uid);
          END IF;
        END LOOP;
      END IF;
    END IF;

    IF NOT v_dry_run AND v_grp_nonce IS NOT NULL THEN
      DELETE FROM roomsplit_internal.archive_operation_contexts
      WHERE nonce = v_grp_nonce;
      PERFORM pg_catalog.set_config('roomsplit.operation_nonce', '', true);
      v_grp_nonce := NULL;
    END IF;
  END LOOP;

  -- Step 3: Delete expired & 5-month inactive profiles and queue permanent Clerk account deletions (Execute mode ONLY)
  IF NOT v_dry_run AND array_length(v_all_deleted_user_ids, 1) IS NOT NULL THEN
    INSERT INTO public.pending_auth_deletions (user_id, clerk_user_id, deletion_reason, expired_on)
    SELECT
      (elem->>'user_id')::UUID,
      nullif(elem->>'clerk_user_id', ''),
      elem->>'reason',
      v_as_of
    FROM jsonb_array_elements(v_pending_auth_rows) AS elem
    ON CONFLICT (user_id) DO UPDATE SET
      clerk_user_id = coalesce(EXCLUDED.clerk_user_id, public.pending_auth_deletions.clerk_user_id),
      deletion_reason = coalesce(EXCLUDED.deletion_reason, public.pending_auth_deletions.deletion_reason);

    DELETE FROM public.group_members
    WHERE user_id = ANY(v_all_deleted_user_ids);

    DELETE FROM public.profiles
    WHERE id = ANY(v_all_deleted_user_ids);
  END IF;

  v_summary := jsonb_build_object(
    'success', TRUE,
    'dry_run', v_dry_run,
    'as_of_date', v_as_of,
    'expired_accounts', v_expired_accounts,
    'inactive_accounts', v_inactive_accounts,
    'ownership_transfers', v_ownership_transfers,
    'membership_removals', v_membership_removals,
    'groups_to_delete', v_groups_to_delete,
    'inactive_groups_to_delete', v_inactive_groups_to_delete,
    'logged_out_users', v_logged_out_users,
    'preserved_groups', v_preserved_groups,
    'write_offs_recorded', v_write_offs_recorded,
    'auth_user_ids_to_delete', to_jsonb(coalesce(v_all_deleted_user_ids, ARRAY[]::UUID[])),
    'counts', jsonb_build_object(
      'expired_accounts', v_expired_count,
      'inactive_accounts', v_inactive_user_count,
      'ownership_transfers', v_transfer_count,
      'membership_removals', v_removal_count,
      'groups_deleted', v_deleted_group_count,
      'inactive_groups_deleted', v_inactive_group_count,
      'logged_out_users', v_logged_out_count,
      'groups_preserved', v_preserved_group_count,
      'write_offs_recorded', v_write_off_count
    )
  );

  INSERT INTO public.lifecycle_cleanup_runs (as_of_date, dry_run, summary)
  VALUES (v_as_of, v_dry_run, v_summary);

  RETURN v_summary;
END;
$$;

ALTER FUNCTION public.process_roomsplit_account_lifecycle(BOOLEAN, DATE) OWNER TO postgres;

REVOKE ALL ON FUNCTION
  public.process_roomsplit_account_lifecycle(BOOLEAN, DATE)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.process_roomsplit_account_lifecycle(BOOLEAN, DATE)
TO service_role;

COMMIT;
