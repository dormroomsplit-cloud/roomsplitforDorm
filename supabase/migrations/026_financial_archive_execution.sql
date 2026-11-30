-- ============================================================================
-- Migration 026: Stage 3B Financial Archive Execution & Lifecycle Protection
-- Forward migration on top of Migrations 001-025 (never modifies 001-025).
--
-- Scope & Safety Guarantees:
--   1. Protects archived meaningful financial activity from the 3-month group
--      inactivity deletion rule via public.groups.archived_meaningful_activity_at
--      and updated effective_last_activity in process_roomsplit_account_lifecycle().
--   2. Preserves Migration 025 lifecycle behavior (no forced logout on 3-month
--      inactive group deletion; full 019 anonymization & 014 write-offs).
--   3. Implements public.process_roomsplit_financial_archive(
--        p_dry_run BOOLEAN DEFAULT TRUE,
--        p_cutoff_date DATE DEFAULT NULL,
--        p_target_group_id UUID DEFAULT NULL
--      ) strictly for service_role, defaulting to dry-run.
--   4. Coordinates execution with existing lifecycle advisory lock 70072026
--      and Migration 023 'financial_archive' operation nonces.
--   5. Keeps active loans, pending repayments, loans with post-cutoff
--      repayments, all fund_requests, departed_member_write_offs, and all
--      active-member contributions live; prevents double-counting former-member
--      contributions; folds fund_id IS NULL records into the primary fund.
--   6. Verifies exact parity across group fund balances, individual fund
--      balances, member ledgers, loans, and settlement pairs BEFORE mutation
--      (in both dry-run and execute mode) AND AFTER mutation (execute mode),
--      rolling back atomically via RAISE EXCEPTION on any discrepancy.
--   7. Records every archive run in public.financial_archive_runs.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. Protected Meaningful Activity Timestamp on public.groups
-- ============================================================================
ALTER TABLE public.groups
  ADD COLUMN IF NOT EXISTS archived_meaningful_activity_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION public.trg_protect_groups_archive_state()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, roomsplit_internal
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF (NEW.archived_through_date IS NOT NULL OR NEW.archived_meaningful_activity_at IS NOT NULL)
       AND NOT roomsplit_internal.is_valid_operation_context(
                 NEW.id,
                 ARRAY['financial_archive', 'account_lifecycle']
               ) THEN
      RAISE EXCEPTION 'Cannot insert a group with archive state already set without a valid archive or lifecycle operation context.';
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

    IF NEW.archived_meaningful_activity_at IS DISTINCT FROM OLD.archived_meaningful_activity_at THEN
      IF NOT roomsplit_internal.is_valid_operation_context(
               OLD.id,
               ARRAY['financial_archive']
             ) THEN
        RAISE EXCEPTION 'groups.archived_meaningful_activity_at can only be modified by an authorized financial_archive operation.';
      END IF;

      IF OLD.archived_meaningful_activity_at IS NOT NULL
         AND (
           NEW.archived_meaningful_activity_at IS NULL
           OR NEW.archived_meaningful_activity_at < OLD.archived_meaningful_activity_at
         ) THEN
        RAISE EXCEPTION 'groups.archived_meaningful_activity_at cannot be cleared or moved backward (current timestamp: %).', OLD.archived_meaningful_activity_at;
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

-- ============================================================================
-- 2. Lifecycle Processor Fix: Preserve Archived Meaningful Activity Floor
--    (Based identically on Migration 025; updates only effective_last_activity)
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
        coalesce(g.archived_meaningful_activity_at, g.created_at),
        CASE
          WHEN g.archived_through_date IS NOT NULL
               AND g.archived_meaningful_activity_at IS NULL
            THEN least(
              coalesce(g.last_activity_at, g.created_at),
              ((g.archived_through_date + 1)::TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '1 microsecond'
            )
          ELSE g.created_at
        END,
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

-- ============================================================================
-- 3. Private Financial State & Parity Verification Helpers (roomsplit_internal)
-- ============================================================================
CREATE OR REPLACE FUNCTION roomsplit_internal.compute_group_financial_state(
  p_group_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, roomsplit_internal
AS $$
DECLARE
  v_grp public.groups%ROWTYPE;
  v_gls public.group_ledger_opening_snapshots%ROWTYPE;
  v_primary_id UUID;
  v_available_fund NUMERIC(14,2);
  v_group_ledger JSONB;
  v_funds JSONB;
  v_members JSONB;
  v_settlement_pairs JSONB;
BEGIN
  SELECT * INTO v_grp FROM public.groups WHERE id = p_group_id;
  IF v_grp.id IS NULL THEN
    RAISE EXCEPTION 'Group % not found during financial state capture.', p_group_id;
  END IF;

  SELECT * INTO v_gls FROM public.group_ledger_opening_snapshots WHERE group_id = p_group_id;

  SELECT id INTO v_primary_id
  FROM public.group_funds
  WHERE group_id = p_group_id AND is_primary = TRUE
  LIMIT 1;

  v_available_fund := public.get_roomsplit_available_fund(p_group_id);

  v_group_ledger := jsonb_build_object(
    'initial_fund', round(coalesce(v_grp.initial_fund, 0), 2),
    'total_contributions', round(
      coalesce(v_gls.opening_former_member_contributions, 0) +
      coalesce((SELECT sum(c.confirmed_amount) FROM public.contributions c WHERE c.group_id = p_group_id), 0),
      2
    ),
    'total_fund_added', round(
      coalesce(v_gls.opening_fund_added, 0) +
      coalesce((SELECT sum(fa.amount) FROM public.fund_adjustments fa WHERE fa.group_id = p_group_id AND fa.adjustment_type = 'add'), 0),
      2
    ),
    'total_fund_deducted', round(
      coalesce(v_gls.opening_fund_deducted, 0) +
      coalesce((SELECT sum(fa.amount) FROM public.fund_adjustments fa WHERE fa.group_id = p_group_id AND fa.adjustment_type = 'deduct'), 0),
      2
    ),
    'total_fund_returned', round(
      coalesce(v_gls.opening_fund_returned, 0) +
      coalesce((SELECT sum(fa.amount) FROM public.fund_adjustments fa WHERE fa.group_id = p_group_id AND fa.adjustment_type = 'return'), 0),
      2
    ),
    'total_expenses', round(
      coalesce(v_gls.opening_total_expenses, 0) +
      coalesce((SELECT sum(e.amount) FROM public.expenses e WHERE e.group_id = p_group_id), 0),
      2
    ),
    'total_paid_from_fund', round(
      coalesce(v_gls.opening_paid_from_fund, 0) +
      coalesce((SELECT sum(e.paid_from_group_fund) FROM public.expenses e WHERE e.group_id = p_group_id), 0),
      2
    ),
    'total_paid_personally', round(
      coalesce(v_gls.opening_total_paid_personally, 0) +
      coalesce((
        SELECT sum(
          CASE
            WHEN e.personal_allocations IS NOT NULL
                 AND jsonb_typeof(e.personal_allocations) = 'array'
                 AND jsonb_array_length(e.personal_allocations) > 0 THEN
              coalesce((
                SELECT sum(greatest(0, coalesce((elem->>'amount')::NUMERIC, 0)))
                FROM jsonb_array_elements(e.personal_allocations) elem
              ), 0)
            ELSE coalesce(e.paid_personally, 0)
          END
        )
        FROM public.expenses e
        WHERE e.group_id = p_group_id
      ), 0),
      2
    ),
    'loan_total_issued', round(
      coalesce(v_gls.opening_loan_total_issued, 0) +
      coalesce((SELECT sum(l.original_amount) FROM public.personal_loans l WHERE l.group_id = p_group_id), 0),
      2
    ),
    'loan_total_repaid', round(
      coalesce(v_gls.opening_loan_total_repaid, 0) +
      coalesce((
        SELECT sum(
          greatest(
            0,
            round(
              (
                coalesce(l.original_amount, 0)
                - greatest(0, coalesce(l.remaining_amount, 0))
                - CASE WHEN l.status = 'written_off' THEN greatest(0, coalesce(l.written_off_amount, 0)) ELSE 0 END
              )::NUMERIC,
              2
            )
          )
        )
        FROM public.personal_loans l
        WHERE l.group_id = p_group_id
      ), 0),
      2
    ),
    'loan_total_written_off_debt', round(
      coalesce(v_gls.opening_loan_total_written_off_debt, 0) +
      coalesce((
        SELECT sum(greatest(0, coalesce(l.written_off_amount, 0)))
        FROM public.personal_loans l
        WHERE l.group_id = p_group_id AND l.status = 'written_off'
      ), 0),
      2
    ),
    'loan_active_debt', round(
      coalesce((
        SELECT sum(greatest(0, coalesce(l.remaining_amount, 0)))
        FROM public.personal_loans l
        WHERE l.group_id = p_group_id
          AND l.status NOT IN ('settled', 'written_off')
          AND l.remaining_amount >= 0.01
      ), 0),
      2
    ),
    'loan_active_count', coalesce((
      SELECT count(*)::INT
      FROM public.personal_loans l
      WHERE l.group_id = p_group_id
        AND l.status NOT IN ('settled', 'written_off')
        AND greatest(0, coalesce(l.remaining_amount, 0)) >= 0.01
    ), 0),
    'loan_settled_count', coalesce(v_gls.opening_loan_settled_count, 0) + coalesce((
      SELECT count(*)::INT
      FROM public.personal_loans l
      WHERE l.group_id = p_group_id
        AND l.status <> 'written_off'
        AND (l.status = 'settled' OR greatest(0, coalesce(l.remaining_amount, 0)) < 0.01)
    ), 0),
    'loan_written_off_count', coalesce(v_gls.opening_loan_written_off_count, 0) + coalesce((
      SELECT count(*)::INT
      FROM public.personal_loans l
      WHERE l.group_id = p_group_id
        AND l.status = 'written_off'
    ), 0)
  );

  SELECT coalesce(
    jsonb_object_agg(
      gf.id::TEXT,
      jsonb_build_object(
        'is_primary', gf.is_primary,
        'available_balance', public.get_roomsplit_single_fund_balance(p_group_id, gf.id),
        'total_added', round(
          coalesce((SELECT s.opening_added FROM public.group_fund_opening_snapshots s WHERE s.group_id = p_group_id AND s.fund_id = gf.id), 0) +
          coalesce((
            SELECT sum(fa.amount)
            FROM public.fund_adjustments fa
            WHERE fa.group_id = p_group_id
              AND fa.adjustment_type = 'add'
              AND (fa.fund_id = gf.id OR (gf.is_primary AND fa.fund_id IS NULL))
          ), 0),
          2
        ),
        'total_member_added', CASE
          WHEN gf.is_primary THEN 0::NUMERIC(14,2)
          ELSE round(
            coalesce((SELECT s.opening_member_added FROM public.group_fund_opening_snapshots s WHERE s.group_id = p_group_id AND s.fund_id = gf.id), 0) +
            coalesce((
              SELECT sum(fa.amount)
              FROM public.fund_adjustments fa
              WHERE fa.group_id = p_group_id AND fa.adjustment_type = 'member_add' AND fa.fund_id = gf.id
            ), 0),
            2
          )
        END,
        'total_member_deducted', round(
          coalesce((SELECT s.opening_member_deducted FROM public.group_fund_opening_snapshots s WHERE s.group_id = p_group_id AND s.fund_id = gf.id), 0) +
          coalesce((
            SELECT sum(fa.amount)
            FROM public.fund_adjustments fa
            WHERE fa.group_id = p_group_id
              AND fa.adjustment_type = 'member_deduct'
              AND (fa.fund_id = gf.id OR (gf.is_primary AND fa.fund_id IS NULL))
          ), 0),
          2
        ),
        'total_deducted', round(
          coalesce((SELECT s.opening_deducted FROM public.group_fund_opening_snapshots s WHERE s.group_id = p_group_id AND s.fund_id = gf.id), 0) +
          coalesce((
            SELECT sum(fa.amount)
            FROM public.fund_adjustments fa
            WHERE fa.group_id = p_group_id
              AND fa.adjustment_type = 'deduct'
              AND (fa.fund_id = gf.id OR (gf.is_primary AND fa.fund_id IS NULL))
          ), 0),
          2
        ),
        'total_returned', round(
          coalesce((SELECT s.opening_returned FROM public.group_fund_opening_snapshots s WHERE s.group_id = p_group_id AND s.fund_id = gf.id), 0) +
          coalesce((
            SELECT sum(fa.amount)
            FROM public.fund_adjustments fa
            WHERE fa.group_id = p_group_id
              AND fa.adjustment_type = 'return'
              AND (fa.fund_id = gf.id OR (gf.is_primary AND fa.fund_id IS NULL))
          ), 0),
          2
        ),
        'total_spent', round(
          coalesce((SELECT s.opening_spent FROM public.group_fund_opening_snapshots s WHERE s.group_id = p_group_id AND s.fund_id = gf.id), 0) +
          coalesce((
            SELECT sum(e.paid_from_group_fund)
            FROM public.expenses e
            WHERE e.group_id = p_group_id
              AND (e.fund_id = gf.id OR (gf.is_primary AND e.fund_id IS NULL))
          ), 0),
          2
        ),
        'member_net_contributions', coalesce((
          SELECT jsonb_object_agg(
            gm.user_id::TEXT,
            CASE
              WHEN gf.is_primary THEN round(
                greatest(
                  0,
                  coalesce((SELECT sum(c.confirmed_amount) FROM public.contributions c WHERE c.group_id = p_group_id AND c.member_id = gm.user_id), 0) -
                  coalesce((
                    SELECT sum(greatest(
                      0,
                      coalesce((SELECT mf.opening_member_added - mf.opening_member_deducted FROM public.member_fund_opening_snapshots mf WHERE mf.group_id = p_group_id AND mf.fund_id = ogf.id AND mf.member_id = gm.user_id), 0) +
                      coalesce((
                        SELECT sum(CASE WHEN fa.adjustment_type = 'member_add' THEN fa.amount WHEN fa.adjustment_type = 'member_deduct' THEN -fa.amount ELSE 0 END)
                        FROM public.fund_adjustments fa
                        WHERE fa.group_id = p_group_id AND fa.fund_id = ogf.id AND fa.target_member_id = gm.user_id
                      ), 0)
                    ))
                    FROM public.group_funds ogf
                    WHERE ogf.group_id = p_group_id AND ogf.is_primary = FALSE
                  ), 0)
                ),
                2
              )
              ELSE round(
                greatest(
                  0,
                  coalesce((SELECT mf.opening_member_added - mf.opening_member_deducted FROM public.member_fund_opening_snapshots mf WHERE mf.group_id = p_group_id AND mf.fund_id = gf.id AND mf.member_id = gm.user_id), 0) +
                  coalesce((
                    SELECT sum(CASE WHEN fa.adjustment_type = 'member_add' THEN fa.amount WHEN fa.adjustment_type = 'member_deduct' THEN -fa.amount ELSE 0 END)
                    FROM public.fund_adjustments fa
                    WHERE fa.group_id = p_group_id AND fa.fund_id = gf.id AND fa.target_member_id = gm.user_id
                  ), 0)
                ),
                2
              )
            END
          )
          FROM public.group_members gm
          WHERE gm.group_id = p_group_id
        ), '{}'::jsonb)
      )
    ),
    '{}'::jsonb
  )
  INTO v_funds
  FROM public.group_funds gf
  WHERE gf.group_id = p_group_id;

  WITH all_member_ids AS (
    SELECT gm.user_id AS member_id, TRUE AS is_active
    FROM public.group_members gm
    WHERE gm.group_id = p_group_id
    UNION
    SELECT member_id, FALSE AS is_active
    FROM (
      SELECT mlos.member_id FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id
      UNION
      SELECT mfos.member_id FROM public.member_fund_opening_snapshots mfos WHERE mfos.group_id = p_group_id
      UNION
      SELECT msp.from_member_id FROM public.member_settlement_pair_opening_snapshots msp WHERE msp.group_id = p_group_id
      UNION
      SELECT msp.to_member_id FROM public.member_settlement_pair_opening_snapshots msp WHERE msp.group_id = p_group_id
      UNION
      SELECT c.member_id FROM public.contributions c WHERE c.group_id = p_group_id
      UNION
      SELECT fa.recipient_id FROM public.fund_adjustments fa WHERE fa.group_id = p_group_id AND fa.adjustment_type = 'return' AND fa.recipient_id IS NOT NULL
      UNION
      SELECT l.lender_id FROM public.personal_loans l WHERE l.group_id = p_group_id
      UNION
      SELECT l.borrower_id FROM public.personal_loans l WHERE l.group_id = p_group_id
      UNION
      SELECT st.from_member_id FROM public.settlement_transfers st WHERE st.group_id = p_group_id
      UNION
      SELECT st.to_member_id FROM public.settlement_transfers st WHERE st.group_id = p_group_id
      UNION
      SELECT sid FROM public.expenses e, unnest(coalesce(e.shared_member_ids, ARRAY[]::UUID[])) AS sid WHERE e.group_id = p_group_id
      UNION
      SELECT e.personal_payer_id FROM public.expenses e WHERE e.group_id = p_group_id AND e.personal_payer_id IS NOT NULL AND e.paid_personally > 0
      UNION
      SELECT (elem->>'memberId')::UUID
      FROM public.expenses e, jsonb_array_elements(
        CASE WHEN e.personal_allocations IS NOT NULL AND jsonb_typeof(e.personal_allocations) = 'array' THEN e.personal_allocations ELSE '[]'::jsonb END
      ) elem
      WHERE e.group_id = p_group_id AND nullif(elem->>'memberId', '') IS NOT NULL
    ) extra_m
    WHERE NOT EXISTS (
      SELECT 1 FROM public.group_members gm2
      WHERE gm2.group_id = p_group_id AND gm2.user_id = extra_m.member_id
    )
  ),
  member_metrics AS (
    SELECT
      am.member_id,
      bool_or(am.is_active) AS is_active,
      round(coalesce((SELECT sum(c.confirmed_amount) FROM public.contributions c WHERE c.group_id = p_group_id AND c.member_id = am.member_id), 0), 2) AS confirmed_contributions,
      round(
        coalesce((SELECT mlos.opening_personal_payments FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((
          SELECT sum(
            CASE
              WHEN e.personal_allocations IS NOT NULL
                   AND jsonb_typeof(e.personal_allocations) = 'array'
                   AND jsonb_array_length(e.personal_allocations) > 0 THEN
                coalesce((
                  SELECT sum(greatest(0, coalesce((elem->>'amount')::NUMERIC, 0)))
                  FROM jsonb_array_elements(e.personal_allocations) elem
                  WHERE elem->>'memberId' = am.member_id::TEXT
                ), 0)
              WHEN e.personal_payer_id = am.member_id AND e.paid_personally > 0 THEN
                e.paid_personally
              ELSE 0
            END
          )
          FROM public.expenses e
          WHERE e.group_id = p_group_id
        ), 0),
        2
      ) AS personal_payments,
      (
        coalesce((SELECT mlos.opening_fair_share FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0)::NUMERIC(20,8) +
        coalesce((
          SELECT sum(e.amount / NULLIF(array_length(e.shared_member_ids, 1), 0)::NUMERIC)
          FROM public.expenses e
          WHERE e.group_id = p_group_id
            AND am.member_id = ANY(e.shared_member_ids)
        ), 0)::NUMERIC(20,8)
      ) AS fair_share,
      round(
        coalesce((SELECT mlos.opening_fund_returns_received FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((SELECT sum(fa.amount) FROM public.fund_adjustments fa WHERE fa.group_id = p_group_id AND fa.adjustment_type = 'return' AND fa.recipient_id = am.member_id), 0),
        2
      ) AS fund_returns_received,
      round(
        coalesce((SELECT sum(msp.opening_amount) FROM public.member_settlement_pair_opening_snapshots msp WHERE msp.group_id = p_group_id AND msp.from_member_id = am.member_id), 0) +
        coalesce((SELECT sum(st.amount) FROM public.settlement_transfers st WHERE st.group_id = p_group_id AND st.from_member_id = am.member_id), 0),
        2
      ) AS sent_settlements,
      round(
        coalesce((SELECT sum(msp.opening_amount) FROM public.member_settlement_pair_opening_snapshots msp WHERE msp.group_id = p_group_id AND msp.to_member_id = am.member_id), 0) +
        coalesce((SELECT sum(st.amount) FROM public.settlement_transfers st WHERE st.group_id = p_group_id AND st.to_member_id = am.member_id), 0),
        2
      ) AS received_settlements,
      round(
        coalesce((SELECT mlos.opening_lent_original FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((SELECT sum(l.original_amount) FROM public.personal_loans l WHERE l.group_id = p_group_id AND l.lender_id = am.member_id), 0),
        2
      ) AS lent_original,
      round(
        coalesce((SELECT mlos.opening_lent_repaid FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((
          SELECT sum(greatest(0, round((coalesce(l.original_amount, 0) - greatest(0, coalesce(l.remaining_amount, 0)) - CASE WHEN l.status = 'written_off' THEN greatest(0, coalesce(l.written_off_amount, 0)) ELSE 0 END)::NUMERIC, 2)))
          FROM public.personal_loans l WHERE l.group_id = p_group_id AND l.lender_id = am.member_id
        ), 0),
        2
      ) AS lent_repaid,
      round(
        coalesce((
          SELECT sum(greatest(0, coalesce(l.remaining_amount, 0)))
          FROM public.personal_loans l
          WHERE l.group_id = p_group_id AND l.lender_id = am.member_id AND l.status NOT IN ('settled', 'written_off')
        ), 0),
        2
      ) AS lent_remaining,
      round(
        coalesce((SELECT mlos.opening_lent_written_off FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((SELECT sum(greatest(0, coalesce(l.written_off_amount, 0))) FROM public.personal_loans l WHERE l.group_id = p_group_id AND l.lender_id = am.member_id AND l.status = 'written_off'), 0),
        2
      ) AS lent_written_off,
      round(
        coalesce((SELECT mlos.opening_borrowed_original FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((SELECT sum(l.original_amount) FROM public.personal_loans l WHERE l.group_id = p_group_id AND l.borrower_id = am.member_id), 0),
        2
      ) AS borrowed_original,
      round(
        coalesce((SELECT mlos.opening_borrowed_repaid FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((
          SELECT sum(greatest(0, round((coalesce(l.original_amount, 0) - greatest(0, coalesce(l.remaining_amount, 0)) - CASE WHEN l.status = 'written_off' THEN greatest(0, coalesce(l.written_off_amount, 0)) ELSE 0 END)::NUMERIC, 2)))
          FROM public.personal_loans l WHERE l.group_id = p_group_id AND l.borrower_id = am.member_id
        ), 0),
        2
      ) AS borrowed_repaid,
      round(
        coalesce((
          SELECT sum(greatest(0, coalesce(l.remaining_amount, 0)))
          FROM public.personal_loans l
          WHERE l.group_id = p_group_id AND l.borrower_id = am.member_id AND l.status NOT IN ('settled', 'written_off')
        ), 0),
        2
      ) AS borrowed_remaining,
      round(
        coalesce((SELECT mlos.opening_borrowed_written_off FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((SELECT sum(greatest(0, coalesce(l.written_off_amount, 0))) FROM public.personal_loans l WHERE l.group_id = p_group_id AND l.borrower_id = am.member_id AND l.status = 'written_off'), 0),
        2
      ) AS borrowed_written_off
    FROM all_member_ids am
    GROUP BY am.member_id
  )
  SELECT coalesce(
    jsonb_object_agg(
      mm.member_id::TEXT,
      jsonb_build_object(
        'is_active', mm.is_active,
        'confirmed_contributions', mm.confirmed_contributions,
        'personal_payments', mm.personal_payments,
        'fair_share', mm.fair_share,
        'fund_returns_received', mm.fund_returns_received,
        'sent_settlements', mm.sent_settlements,
        'received_settlements', mm.received_settlements,
        'raw_balance', (
          mm.confirmed_contributions
          + mm.personal_payments
          - mm.fair_share
          + mm.sent_settlements
          - mm.received_settlements
          - mm.fund_returns_received
        ),
        'lent_original', mm.lent_original,
        'lent_repaid', mm.lent_repaid,
        'lent_remaining', mm.lent_remaining,
        'lent_written_off', mm.lent_written_off,
        'borrowed_original', mm.borrowed_original,
        'borrowed_repaid', mm.borrowed_repaid,
        'borrowed_remaining', mm.borrowed_remaining,
        'borrowed_written_off', mm.borrowed_written_off
      )
    ),
    '{}'::jsonb
  )
  INTO v_members
  FROM member_metrics mm;

  SELECT coalesce(
    jsonb_object_agg(
      pair_key,
      round(total_amount, 2)
    ),
    '{}'::jsonb
  )
  INTO v_settlement_pairs
  FROM (
    SELECT
      (from_member_id::TEXT || '->' || to_member_id::TEXT) AS pair_key,
      sum(amount) AS total_amount
    FROM (
      SELECT msp.from_member_id, msp.to_member_id, msp.opening_amount AS amount
      FROM public.member_settlement_pair_opening_snapshots msp
      WHERE msp.group_id = p_group_id
      UNION ALL
      SELECT st.from_member_id, st.to_member_id, st.amount
      FROM public.settlement_transfers st
      WHERE st.group_id = p_group_id
    ) combined_pairs
    GROUP BY from_member_id, to_member_id
  ) pairs_agg;

  RETURN jsonb_build_object(
    'available_fund', v_available_fund,
    'group_ledger', v_group_ledger,
    'funds', v_funds,
    'members', v_members,
    'settlement_pairs', v_settlement_pairs
  );
END;
$$;

ALTER FUNCTION roomsplit_internal.compute_group_financial_state(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION roomsplit_internal.compute_group_financial_state(UUID)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION roomsplit_internal.compute_projected_archive_state(
  p_group_id UUID,
  p_cutoff_date DATE,
  p_primary_fund_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, roomsplit_internal
AS $$
DECLARE
  v_grp public.groups%ROWTYPE;
  v_gls public.group_ledger_opening_snapshots%ROWTYPE;
  v_proj_former_contribs NUMERIC(14,2);
  v_proj_open_added NUMERIC(14,2);
  v_proj_open_deducted NUMERIC(14,2);
  v_proj_open_returned NUMERIC(14,2);
  v_proj_open_expenses NUMERIC(14,2);
  v_proj_open_paid_from_fund NUMERIC(14,2);
  v_proj_open_paid_personally NUMERIC(14,2);
  v_proj_open_loan_issued NUMERIC(14,2);
  v_proj_open_loan_repaid NUMERIC(14,2);
  v_proj_open_loan_written_off NUMERIC(14,2);
  v_proj_open_loan_settled_cnt INT;
  v_proj_open_loan_written_off_cnt INT;
  v_live_contribs NUMERIC(14,2);
  v_live_added NUMERIC(14,2);
  v_live_deducted NUMERIC(14,2);
  v_live_returned NUMERIC(14,2);
  v_live_paid_from_fund NUMERIC(14,2);
  v_available_fund NUMERIC(14,2);
  v_additional_sum NUMERIC(14,2);
  v_group_ledger JSONB;
  v_funds JSONB;
  v_members JSONB;
  v_settlement_pairs JSONB;
BEGIN
  SELECT * INTO v_grp FROM public.groups WHERE id = p_group_id;
  SELECT * INTO v_gls FROM public.group_ledger_opening_snapshots WHERE group_id = p_group_id;

  -- Contributions: ONLY departed members with confirmed_at <= cutoff and no live/pending requests archive
  SELECT
    coalesce(sum(c.confirmed_amount) FILTER (
      WHERE NOT EXISTS (
        SELECT 1 FROM public.group_members gm
        WHERE gm.group_id = p_group_id AND gm.user_id = c.member_id
      )
      AND coalesce((c.confirmed_at AT TIME ZONE 'UTC')::DATE, (v_grp.created_at AT TIME ZONE 'UTC')::DATE) <= p_cutoff_date
      AND NOT EXISTS (
        SELECT 1 FROM public.fund_requests fr
        WHERE fr.group_id = p_group_id
          AND fr.member_id = c.member_id
          AND (fr.status = 'pending' OR fr.request_date > p_cutoff_date)
      )
    ), 0),
    coalesce(sum(c.confirmed_amount) FILTER (
      WHERE EXISTS (
        SELECT 1 FROM public.group_members gm
        WHERE gm.group_id = p_group_id AND gm.user_id = c.member_id
      )
      OR coalesce((c.confirmed_at AT TIME ZONE 'UTC')::DATE, (v_grp.created_at AT TIME ZONE 'UTC')::DATE) > p_cutoff_date
      OR EXISTS (
        SELECT 1 FROM public.fund_requests fr
        WHERE fr.group_id = p_group_id
          AND fr.member_id = c.member_id
          AND (fr.status = 'pending' OR fr.request_date > p_cutoff_date)
      )
    ), 0)
  INTO v_proj_former_contribs, v_live_contribs
  FROM public.contributions c
  WHERE c.group_id = p_group_id;

  v_proj_former_contribs := round(coalesce(v_gls.opening_former_member_contributions, 0) + v_proj_former_contribs, 2);

  SELECT
    round(coalesce(v_gls.opening_fund_added, 0) + coalesce(sum(fa.amount) FILTER (WHERE fa.adjustment_date <= p_cutoff_date AND fa.adjustment_type = 'add'), 0), 2),
    round(coalesce(v_gls.opening_fund_deducted, 0) + coalesce(sum(fa.amount) FILTER (WHERE fa.adjustment_date <= p_cutoff_date AND fa.adjustment_type = 'deduct'), 0), 2),
    round(coalesce(v_gls.opening_fund_returned, 0) + coalesce(sum(fa.amount) FILTER (WHERE fa.adjustment_date <= p_cutoff_date AND fa.adjustment_type = 'return'), 0), 2),
    coalesce(sum(fa.amount) FILTER (WHERE fa.adjustment_date > p_cutoff_date AND fa.adjustment_type = 'add'), 0),
    coalesce(sum(fa.amount) FILTER (WHERE fa.adjustment_date > p_cutoff_date AND fa.adjustment_type = 'deduct'), 0),
    coalesce(sum(fa.amount) FILTER (WHERE fa.adjustment_date > p_cutoff_date AND fa.adjustment_type = 'return'), 0)
  INTO
    v_proj_open_added, v_proj_open_deducted, v_proj_open_returned,
    v_live_added, v_live_deducted, v_live_returned
  FROM public.fund_adjustments fa
  WHERE fa.group_id = p_group_id;

  SELECT
    round(coalesce(v_gls.opening_total_expenses, 0) + coalesce(sum(e.amount) FILTER (WHERE e.expense_date <= p_cutoff_date), 0), 2),
    round(coalesce(v_gls.opening_paid_from_fund, 0) + coalesce(sum(e.paid_from_group_fund) FILTER (WHERE e.expense_date <= p_cutoff_date), 0), 2),
    round(
      coalesce(v_gls.opening_total_paid_personally, 0) +
      coalesce(sum(
        CASE
          WHEN e.personal_allocations IS NOT NULL
               AND jsonb_typeof(e.personal_allocations) = 'array'
               AND jsonb_array_length(e.personal_allocations) > 0 THEN
            coalesce((
              SELECT sum(greatest(0, coalesce((elem->>'amount')::NUMERIC, 0)))
              FROM jsonb_array_elements(e.personal_allocations) elem
            ), 0)
          ELSE coalesce(e.paid_personally, 0)
        END
      ) FILTER (WHERE e.expense_date <= p_cutoff_date), 0),
      2
    ),
    coalesce(sum(e.paid_from_group_fund) FILTER (WHERE e.expense_date > p_cutoff_date), 0)
  INTO
    v_proj_open_expenses, v_proj_open_paid_from_fund, v_proj_open_paid_personally,
    v_live_paid_from_fund
  FROM public.expenses e
  WHERE e.group_id = p_group_id;

  WITH closed_eligible_loans AS (
    SELECT l.*
    FROM public.personal_loans l
    WHERE l.group_id = p_group_id
      AND l.status IN ('settled', 'written_off')
      AND l.remaining_amount = 0
      AND l.loan_date <= p_cutoff_date
      AND NOT EXISTS (
        SELECT 1 FROM public.loan_repayments lr
        WHERE lr.loan_id = l.id
          AND (lr.status = 'pending' OR lr.repayment_date > p_cutoff_date)
      )
  )
  SELECT
    round(coalesce(v_gls.opening_loan_total_issued, 0) + coalesce(sum(cl.original_amount), 0), 2),
    round(coalesce(v_gls.opening_loan_total_repaid, 0) + coalesce(sum(
      greatest(0, round((coalesce(cl.original_amount, 0) - greatest(0, coalesce(cl.remaining_amount, 0)) - CASE WHEN cl.status = 'written_off' THEN greatest(0, coalesce(cl.written_off_amount, 0)) ELSE 0 END)::NUMERIC, 2))
    ), 0), 2),
    round(coalesce(v_gls.opening_loan_total_written_off_debt, 0) + coalesce(sum(CASE WHEN cl.status = 'written_off' THEN greatest(0, coalesce(cl.written_off_amount, 0)) ELSE 0 END), 0), 2),
    coalesce(v_gls.opening_loan_settled_count, 0) + coalesce(count(*) FILTER (WHERE cl.status = 'settled'), 0)::INT,
    coalesce(v_gls.opening_loan_written_off_count, 0) + coalesce(count(*) FILTER (WHERE cl.status = 'written_off'), 0)::INT
  INTO
    v_proj_open_loan_issued,
    v_proj_open_loan_repaid,
    v_proj_open_loan_written_off,
    v_proj_open_loan_settled_cnt,
    v_proj_open_loan_written_off_cnt
  FROM closed_eligible_loans cl;

  v_available_fund := round(
    coalesce(v_grp.initial_fund, 0)
    + v_proj_former_contribs + v_live_contribs
    + v_proj_open_added + v_live_added
    - (v_proj_open_paid_from_fund + v_live_paid_from_fund)
    - (v_proj_open_deducted + v_live_deducted)
    - (v_proj_open_returned + v_live_returned),
    2
  );

  v_group_ledger := jsonb_build_object(
    'initial_fund', round(coalesce(v_grp.initial_fund, 0), 2),
    'total_contributions', round(v_proj_former_contribs + v_live_contribs, 2),
    'total_fund_added', round(v_proj_open_added + v_live_added, 2),
    'total_fund_deducted', round(v_proj_open_deducted + v_live_deducted, 2),
    'total_fund_returned', round(v_proj_open_returned + v_live_returned, 2),
    'total_expenses', round(
      v_proj_open_expenses +
      coalesce((SELECT sum(e.amount) FROM public.expenses e WHERE e.group_id = p_group_id AND e.expense_date > p_cutoff_date), 0),
      2
    ),
    'total_paid_from_fund', round(v_proj_open_paid_from_fund + v_live_paid_from_fund, 2),
    'total_paid_personally', round(
      v_proj_open_paid_personally +
      coalesce((
        SELECT sum(
          CASE
            WHEN e.personal_allocations IS NOT NULL
                 AND jsonb_typeof(e.personal_allocations) = 'array'
                 AND jsonb_array_length(e.personal_allocations) > 0 THEN
              coalesce((
                SELECT sum(greatest(0, coalesce((elem->>'amount')::NUMERIC, 0)))
                FROM jsonb_array_elements(e.personal_allocations) elem
              ), 0)
            ELSE coalesce(e.paid_personally, 0)
          END
        )
        FROM public.expenses e
        WHERE e.group_id = p_group_id AND e.expense_date > p_cutoff_date
      ), 0),
      2
    ),
    'loan_total_issued', round(
      v_proj_open_loan_issued +
      coalesce((
        SELECT sum(l.original_amount)
        FROM public.personal_loans l
        WHERE l.group_id = p_group_id
          AND NOT (
            l.status IN ('settled', 'written_off')
            AND l.remaining_amount = 0
            AND l.loan_date <= p_cutoff_date
            AND NOT EXISTS (
              SELECT 1 FROM public.loan_repayments lr
              WHERE lr.loan_id = l.id AND (lr.status = 'pending' OR lr.repayment_date > p_cutoff_date)
            )
          )
      ), 0),
      2
    ),
    'loan_total_repaid', round(
      v_proj_open_loan_repaid +
      coalesce((
        SELECT sum(
          greatest(0, round((coalesce(l.original_amount, 0) - greatest(0, coalesce(l.remaining_amount, 0)) - CASE WHEN l.status = 'written_off' THEN greatest(0, coalesce(l.written_off_amount, 0)) ELSE 0 END)::NUMERIC, 2))
        )
        FROM public.personal_loans l
        WHERE l.group_id = p_group_id
          AND NOT (
            l.status IN ('settled', 'written_off')
            AND l.remaining_amount = 0
            AND l.loan_date <= p_cutoff_date
            AND NOT EXISTS (
              SELECT 1 FROM public.loan_repayments lr
              WHERE lr.loan_id = l.id AND (lr.status = 'pending' OR lr.repayment_date > p_cutoff_date)
            )
          )
      ), 0),
      2
    ),
    'loan_total_written_off_debt', round(
      v_proj_open_loan_written_off +
      coalesce((
        SELECT sum(greatest(0, coalesce(l.written_off_amount, 0)))
        FROM public.personal_loans l
        WHERE l.group_id = p_group_id
          AND l.status = 'written_off'
          AND NOT (
            l.remaining_amount = 0
            AND l.loan_date <= p_cutoff_date
            AND NOT EXISTS (
              SELECT 1 FROM public.loan_repayments lr
              WHERE lr.loan_id = l.id AND (lr.status = 'pending' OR lr.repayment_date > p_cutoff_date)
            )
          )
      ), 0),
      2
    ),
    'loan_active_debt', round(
      coalesce((
        SELECT sum(greatest(0, coalesce(l.remaining_amount, 0)))
        FROM public.personal_loans l
        WHERE l.group_id = p_group_id
          AND l.status NOT IN ('settled', 'written_off')
          AND l.remaining_amount >= 0.01
      ), 0),
      2
    ),
    'loan_active_count', coalesce((
      SELECT count(*)::INT
      FROM public.personal_loans l
      WHERE l.group_id = p_group_id
        AND l.status NOT IN ('settled', 'written_off')
        AND greatest(0, coalesce(l.remaining_amount, 0)) >= 0.01
    ), 0),
    'loan_settled_count', v_proj_open_loan_settled_cnt + coalesce((
      SELECT count(*)::INT
      FROM public.personal_loans l
      WHERE l.group_id = p_group_id
        AND l.status <> 'written_off'
        AND (l.status = 'settled' OR greatest(0, coalesce(l.remaining_amount, 0)) < 0.01)
        AND NOT (
          l.status = 'settled'
          AND l.remaining_amount = 0
          AND l.loan_date <= p_cutoff_date
          AND NOT EXISTS (
            SELECT 1 FROM public.loan_repayments lr
            WHERE lr.loan_id = l.id AND (lr.status = 'pending' OR lr.repayment_date > p_cutoff_date)
          )
        )
    ), 0),
    'loan_written_off_count', v_proj_open_loan_written_off_cnt + coalesce((
      SELECT count(*)::INT
      FROM public.personal_loans l
      WHERE l.group_id = p_group_id
        AND l.status = 'written_off'
        AND NOT (
          l.remaining_amount = 0
          AND l.loan_date <= p_cutoff_date
          AND NOT EXISTS (
            SELECT 1 FROM public.loan_repayments lr
            WHERE lr.loan_id = l.id AND (lr.status = 'pending' OR lr.repayment_date > p_cutoff_date)
          )
        )
    ), 0)
  );

  SELECT coalesce(sum(
    coalesce((SELECT s.opening_added + s.opening_member_added - s.opening_member_deducted - s.opening_deducted - s.opening_returned - s.opening_spent FROM public.group_fund_opening_snapshots s WHERE s.group_id = p_group_id AND s.fund_id = gf.id), 0) +
    coalesce((SELECT sum(CASE WHEN fa.adjustment_type IN ('add', 'member_add') THEN fa.amount WHEN fa.adjustment_type IN ('deduct', 'return', 'member_deduct') THEN -fa.amount ELSE 0 END) FROM public.fund_adjustments fa WHERE fa.group_id = p_group_id AND fa.fund_id = gf.id), 0) -
    coalesce((SELECT sum(e.paid_from_group_fund) FROM public.expenses e WHERE e.group_id = p_group_id AND e.fund_id = gf.id), 0)
  ), 0)
  INTO v_additional_sum
  FROM public.group_funds gf
  WHERE gf.group_id = p_group_id AND gf.is_primary = FALSE;

  SELECT coalesce(
    jsonb_object_agg(
      gf.id::TEXT,
      jsonb_build_object(
        'is_primary', gf.is_primary,
        'available_balance', CASE
          WHEN gf.is_primary THEN round(v_available_fund - v_additional_sum, 2)
          ELSE round(
            coalesce((SELECT s.opening_added + s.opening_member_added - s.opening_member_deducted - s.opening_deducted - s.opening_returned - s.opening_spent FROM public.group_fund_opening_snapshots s WHERE s.group_id = p_group_id AND s.fund_id = gf.id), 0) +
            coalesce((SELECT sum(CASE WHEN fa.adjustment_type IN ('add', 'member_add') THEN fa.amount WHEN fa.adjustment_type IN ('deduct', 'return', 'member_deduct') THEN -fa.amount ELSE 0 END) FROM public.fund_adjustments fa WHERE fa.group_id = p_group_id AND fa.fund_id = gf.id), 0) -
            coalesce((SELECT sum(e.paid_from_group_fund) FROM public.expenses e WHERE e.group_id = p_group_id AND e.fund_id = gf.id), 0),
            2
          )
        END,
        'total_added', round(
          coalesce((SELECT s.opening_added FROM public.group_fund_opening_snapshots s WHERE s.group_id = p_group_id AND s.fund_id = gf.id), 0) +
          coalesce((
            SELECT sum(fa.amount)
            FROM public.fund_adjustments fa
            WHERE fa.group_id = p_group_id
              AND fa.adjustment_type = 'add'
              AND coalesce(fa.fund_id, p_primary_fund_id) = gf.id
          ), 0),
          2
        ),
        'total_member_added', CASE
          WHEN gf.is_primary THEN 0::NUMERIC(14,2)
          ELSE round(
            coalesce((SELECT s.opening_member_added FROM public.group_fund_opening_snapshots s WHERE s.group_id = p_group_id AND s.fund_id = gf.id), 0) +
            coalesce((
              SELECT sum(fa.amount)
              FROM public.fund_adjustments fa
              WHERE fa.group_id = p_group_id AND fa.adjustment_type = 'member_add' AND fa.fund_id = gf.id
            ), 0),
            2
          )
        END,
        'total_member_deducted', round(
          coalesce((SELECT s.opening_member_deducted FROM public.group_fund_opening_snapshots s WHERE s.group_id = p_group_id AND s.fund_id = gf.id), 0) +
          coalesce((
            SELECT sum(fa.amount)
            FROM public.fund_adjustments fa
            WHERE fa.group_id = p_group_id
              AND fa.adjustment_type = 'member_deduct'
              AND coalesce(fa.fund_id, p_primary_fund_id) = gf.id
          ), 0),
          2
        ),
        'total_deducted', round(
          coalesce((SELECT s.opening_deducted FROM public.group_fund_opening_snapshots s WHERE s.group_id = p_group_id AND s.fund_id = gf.id), 0) +
          coalesce((
            SELECT sum(fa.amount)
            FROM public.fund_adjustments fa
            WHERE fa.group_id = p_group_id
              AND fa.adjustment_type = 'deduct'
              AND coalesce(fa.fund_id, p_primary_fund_id) = gf.id
          ), 0),
          2
        ),
        'total_returned', round(
          coalesce((SELECT s.opening_returned FROM public.group_fund_opening_snapshots s WHERE s.group_id = p_group_id AND s.fund_id = gf.id), 0) +
          coalesce((
            SELECT sum(fa.amount)
            FROM public.fund_adjustments fa
            WHERE fa.group_id = p_group_id
              AND fa.adjustment_type = 'return'
              AND coalesce(fa.fund_id, p_primary_fund_id) = gf.id
          ), 0),
          2
        ),
        'total_spent', round(
          coalesce((SELECT s.opening_spent FROM public.group_fund_opening_snapshots s WHERE s.group_id = p_group_id AND s.fund_id = gf.id), 0) +
          coalesce((
            SELECT sum(e.paid_from_group_fund)
            FROM public.expenses e
            WHERE e.group_id = p_group_id
              AND coalesce(e.fund_id, p_primary_fund_id) = gf.id
          ), 0),
          2
        ),
        'member_net_contributions', coalesce((
          SELECT jsonb_object_agg(
            gm.user_id::TEXT,
            CASE
              WHEN gf.is_primary THEN round(
                greatest(
                  0,
                  coalesce((SELECT sum(c.confirmed_amount) FROM public.contributions c WHERE c.group_id = p_group_id AND c.member_id = gm.user_id), 0) -
                  coalesce((
                    SELECT sum(greatest(
                      0,
                      coalesce((SELECT mf.opening_member_added - mf.opening_member_deducted FROM public.member_fund_opening_snapshots mf WHERE mf.group_id = p_group_id AND mf.fund_id = ogf.id AND mf.member_id = gm.user_id), 0) +
                      coalesce((
                        SELECT sum(CASE WHEN fa.adjustment_type = 'member_add' THEN fa.amount WHEN fa.adjustment_type = 'member_deduct' THEN -fa.amount ELSE 0 END)
                        FROM public.fund_adjustments fa
                        WHERE fa.group_id = p_group_id AND fa.fund_id = ogf.id AND fa.target_member_id = gm.user_id
                      ), 0)
                    ))
                    FROM public.group_funds ogf
                    WHERE ogf.group_id = p_group_id AND ogf.is_primary = FALSE
                  ), 0)
                ),
                2
              )
              ELSE round(
                greatest(
                  0,
                  coalesce((SELECT mf.opening_member_added - mf.opening_member_deducted FROM public.member_fund_opening_snapshots mf WHERE mf.group_id = p_group_id AND mf.fund_id = gf.id AND mf.member_id = gm.user_id), 0) +
                  coalesce((
                    SELECT sum(CASE WHEN fa.adjustment_type = 'member_add' THEN fa.amount WHEN fa.adjustment_type = 'member_deduct' THEN -fa.amount ELSE 0 END)
                    FROM public.fund_adjustments fa
                    WHERE fa.group_id = p_group_id AND fa.fund_id = gf.id AND fa.target_member_id = gm.user_id
                  ), 0)
                ),
                2
              )
            END
          )
          FROM public.group_members gm
          WHERE gm.group_id = p_group_id
        ), '{}'::jsonb)
      )
    ),
    '{}'::jsonb
  )
  INTO v_funds
  FROM public.group_funds gf
  WHERE gf.group_id = p_group_id;

  WITH all_member_ids AS (
    SELECT gm.user_id AS member_id, TRUE AS is_active
    FROM public.group_members gm
    WHERE gm.group_id = p_group_id
    UNION
    SELECT member_id, FALSE AS is_active
    FROM (
      SELECT mlos.member_id FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id
      UNION
      SELECT mfos.member_id FROM public.member_fund_opening_snapshots mfos WHERE mfos.group_id = p_group_id
      UNION
      SELECT msp.from_member_id FROM public.member_settlement_pair_opening_snapshots msp WHERE msp.group_id = p_group_id
      UNION
      SELECT msp.to_member_id FROM public.member_settlement_pair_opening_snapshots msp WHERE msp.group_id = p_group_id
      UNION
      SELECT c.member_id FROM public.contributions c WHERE c.group_id = p_group_id
      UNION
      SELECT fa.recipient_id FROM public.fund_adjustments fa WHERE fa.group_id = p_group_id AND fa.adjustment_type = 'return' AND fa.recipient_id IS NOT NULL
      UNION
      SELECT l.lender_id FROM public.personal_loans l WHERE l.group_id = p_group_id
      UNION
      SELECT l.borrower_id FROM public.personal_loans l WHERE l.group_id = p_group_id
      UNION
      SELECT st.from_member_id FROM public.settlement_transfers st WHERE st.group_id = p_group_id
      UNION
      SELECT st.to_member_id FROM public.settlement_transfers st WHERE st.group_id = p_group_id
      UNION
      SELECT sid FROM public.expenses e, unnest(coalesce(e.shared_member_ids, ARRAY[]::UUID[])) AS sid WHERE e.group_id = p_group_id
      UNION
      SELECT e.personal_payer_id FROM public.expenses e WHERE e.group_id = p_group_id AND e.personal_payer_id IS NOT NULL AND e.paid_personally > 0
      UNION
      SELECT (elem->>'memberId')::UUID
      FROM public.expenses e, jsonb_array_elements(
        CASE WHEN e.personal_allocations IS NOT NULL AND jsonb_typeof(e.personal_allocations) = 'array' THEN e.personal_allocations ELSE '[]'::jsonb END
      ) elem
      WHERE e.group_id = p_group_id AND nullif(elem->>'memberId', '') IS NOT NULL
    ) extra_m
    WHERE NOT EXISTS (
      SELECT 1 FROM public.group_members gm2
      WHERE gm2.group_id = p_group_id AND gm2.user_id = extra_m.member_id
    )
  ),
  archived_fair_share_deltas AS (
    SELECT
      sm.member_id,
      round(sum(e.amount / array_length(e.shared_member_ids, 1)::NUMERIC), 8) AS delta_fair_share
    FROM public.expenses e
    CROSS JOIN LATERAL (
      SELECT DISTINCT s AS member_id
      FROM unnest(coalesce(e.shared_member_ids, ARRAY[]::UUID[])) AS s
    ) sm
    WHERE e.group_id = p_group_id
      AND e.expense_date <= p_cutoff_date
      AND array_length(e.shared_member_ids, 1) > 0
    GROUP BY sm.member_id
  ),
  member_metrics AS (
    SELECT
      am.member_id,
      bool_or(am.is_active) AS is_active,
      round(coalesce((
        SELECT sum(c.confirmed_amount)
        FROM public.contributions c
        WHERE c.group_id = p_group_id
          AND c.member_id = am.member_id
          AND (
            EXISTS (
              SELECT 1 FROM public.group_members gm
              WHERE gm.group_id = p_group_id AND gm.user_id = c.member_id
            )
            OR coalesce((c.confirmed_at AT TIME ZONE 'UTC')::DATE, (v_grp.created_at AT TIME ZONE 'UTC')::DATE) > p_cutoff_date
            OR EXISTS (
              SELECT 1 FROM public.fund_requests fr
              WHERE fr.group_id = p_group_id
                AND fr.member_id = c.member_id
                AND (fr.status = 'pending' OR fr.request_date > p_cutoff_date)
            )
          )
      ), 0), 2) AS confirmed_contributions,
      round(
        coalesce((SELECT mlos.opening_personal_payments FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((
          SELECT sum(
            CASE
              WHEN e.personal_allocations IS NOT NULL
                   AND jsonb_typeof(e.personal_allocations) = 'array'
                   AND jsonb_array_length(e.personal_allocations) > 0 THEN
                coalesce((
                  SELECT sum(greatest(0, coalesce((elem->>'amount')::NUMERIC, 0)))
                  FROM jsonb_array_elements(e.personal_allocations) elem
                  WHERE elem->>'memberId' = am.member_id::TEXT
                ), 0)
              WHEN e.personal_payer_id = am.member_id AND e.paid_personally > 0 THEN
                e.paid_personally
              ELSE 0
            END
          )
          FROM public.expenses e
          WHERE e.group_id = p_group_id
        ), 0),
        2
      ) AS personal_payments,
      (
        round(
          coalesce((SELECT mlos.opening_fair_share FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0)::NUMERIC(20,8) +
          coalesce((SELECT afs.delta_fair_share FROM archived_fair_share_deltas afs WHERE afs.member_id = am.member_id), 0)::NUMERIC(20,8),
          8
        )::NUMERIC(20,8) +
        coalesce((
          SELECT sum(e.amount / NULLIF(array_length(e.shared_member_ids, 1), 0)::NUMERIC)
          FROM public.expenses e
          WHERE e.group_id = p_group_id
            AND e.expense_date > p_cutoff_date
            AND am.member_id = ANY(e.shared_member_ids)
        ), 0)::NUMERIC(20,8)
      ) AS fair_share,
      round(
        coalesce((SELECT mlos.opening_fund_returns_received FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((SELECT sum(fa.amount) FROM public.fund_adjustments fa WHERE fa.group_id = p_group_id AND fa.adjustment_type = 'return' AND fa.recipient_id = am.member_id), 0),
        2
      ) AS fund_returns_received,
      round(
        coalesce((SELECT sum(msp.opening_amount) FROM public.member_settlement_pair_opening_snapshots msp WHERE msp.group_id = p_group_id AND msp.from_member_id = am.member_id), 0) +
        coalesce((SELECT sum(st.amount) FROM public.settlement_transfers st WHERE st.group_id = p_group_id AND st.from_member_id = am.member_id), 0),
        2
      ) AS sent_settlements,
      round(
        coalesce((SELECT sum(msp.opening_amount) FROM public.member_settlement_pair_opening_snapshots msp WHERE msp.group_id = p_group_id AND msp.to_member_id = am.member_id), 0) +
        coalesce((SELECT sum(st.amount) FROM public.settlement_transfers st WHERE st.group_id = p_group_id AND st.to_member_id = am.member_id), 0),
        2
      ) AS received_settlements,
      round(
        coalesce((SELECT mlos.opening_lent_original FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((SELECT sum(l.original_amount) FROM public.personal_loans l WHERE l.group_id = p_group_id AND l.lender_id = am.member_id), 0),
        2
      ) AS lent_original,
      round(
        coalesce((SELECT mlos.opening_lent_repaid FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((
          SELECT sum(greatest(0, round((coalesce(l.original_amount, 0) - greatest(0, coalesce(l.remaining_amount, 0)) - CASE WHEN l.status = 'written_off' THEN greatest(0, coalesce(l.written_off_amount, 0)) ELSE 0 END)::NUMERIC, 2)))
          FROM public.personal_loans l WHERE l.group_id = p_group_id AND l.lender_id = am.member_id
        ), 0),
        2
      ) AS lent_repaid,
      round(
        coalesce((
          SELECT sum(greatest(0, coalesce(l.remaining_amount, 0)))
          FROM public.personal_loans l
          WHERE l.group_id = p_group_id AND l.lender_id = am.member_id AND l.status NOT IN ('settled', 'written_off')
        ), 0),
        2
      ) AS lent_remaining,
      round(
        coalesce((SELECT mlos.opening_lent_written_off FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((SELECT sum(greatest(0, coalesce(l.written_off_amount, 0))) FROM public.personal_loans l WHERE l.group_id = p_group_id AND l.lender_id = am.member_id AND l.status = 'written_off'), 0),
        2
      ) AS lent_written_off,
      round(
        coalesce((SELECT mlos.opening_borrowed_original FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((SELECT sum(l.original_amount) FROM public.personal_loans l WHERE l.group_id = p_group_id AND l.borrower_id = am.member_id), 0),
        2
      ) AS borrowed_original,
      round(
        coalesce((SELECT mlos.opening_borrowed_repaid FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((
          SELECT sum(greatest(0, round((coalesce(l.original_amount, 0) - greatest(0, coalesce(l.remaining_amount, 0)) - CASE WHEN l.status = 'written_off' THEN greatest(0, coalesce(l.written_off_amount, 0)) ELSE 0 END)::NUMERIC, 2)))
          FROM public.personal_loans l WHERE l.group_id = p_group_id AND l.borrower_id = am.member_id
        ), 0),
        2
      ) AS borrowed_repaid,
      round(
        coalesce((
          SELECT sum(greatest(0, coalesce(l.remaining_amount, 0)))
          FROM public.personal_loans l
          WHERE l.group_id = p_group_id AND l.borrower_id = am.member_id AND l.status NOT IN ('settled', 'written_off')
        ), 0),
        2
      ) AS borrowed_remaining,
      round(
        coalesce((SELECT mlos.opening_borrowed_written_off FROM public.member_ledger_opening_snapshots mlos WHERE mlos.group_id = p_group_id AND mlos.member_id = am.member_id), 0) +
        coalesce((SELECT sum(greatest(0, coalesce(l.written_off_amount, 0))) FROM public.personal_loans l WHERE l.group_id = p_group_id AND l.borrower_id = am.member_id AND l.status = 'written_off'), 0),
        2
      ) AS borrowed_written_off
    FROM all_member_ids am
    GROUP BY am.member_id
  )
  SELECT coalesce(
    jsonb_object_agg(
      mm.member_id::TEXT,
      jsonb_build_object(
        'is_active', mm.is_active,
        'confirmed_contributions', mm.confirmed_contributions,
        'personal_payments', mm.personal_payments,
        'fair_share', mm.fair_share,
        'fund_returns_received', mm.fund_returns_received,
        'sent_settlements', mm.sent_settlements,
        'received_settlements', mm.received_settlements,
        'raw_balance', (
          mm.confirmed_contributions
          + mm.personal_payments
          - mm.fair_share
          + mm.sent_settlements
          - mm.received_settlements
          - mm.fund_returns_received
        ),
        'lent_original', mm.lent_original,
        'lent_repaid', mm.lent_repaid,
        'lent_remaining', mm.lent_remaining,
        'lent_written_off', mm.lent_written_off,
        'borrowed_original', mm.borrowed_original,
        'borrowed_repaid', mm.borrowed_repaid,
        'borrowed_remaining', mm.borrowed_remaining,
        'borrowed_written_off', mm.borrowed_written_off
      )
    ),
    '{}'::jsonb
  )
  INTO v_members
  FROM member_metrics mm;

  SELECT coalesce(
    jsonb_object_agg(
      pair_key,
      round(total_amount, 2)
    ),
    '{}'::jsonb
  )
  INTO v_settlement_pairs
  FROM (
    SELECT
      (from_member_id::TEXT || '->' || to_member_id::TEXT) AS pair_key,
      sum(amount) AS total_amount
    FROM (
      SELECT msp.from_member_id, msp.to_member_id, msp.opening_amount AS amount
      FROM public.member_settlement_pair_opening_snapshots msp
      WHERE msp.group_id = p_group_id
      UNION ALL
      SELECT st.from_member_id, st.to_member_id, st.amount
      FROM public.settlement_transfers st
      WHERE st.group_id = p_group_id
    ) combined_pairs
    GROUP BY from_member_id, to_member_id
  ) pairs_agg;

  RETURN jsonb_build_object(
    'available_fund', v_available_fund,
    'group_ledger', v_group_ledger,
    'funds', v_funds,
    'members', v_members,
    'settlement_pairs', v_settlement_pairs
  );
END;
$$;

ALTER FUNCTION roomsplit_internal.compute_projected_archive_state(UUID, DATE, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION roomsplit_internal.compute_projected_archive_state(UUID, DATE, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION roomsplit_internal.find_financial_state_mismatch(
  p_before JSONB,
  p_after JSONB
)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_key TEXT;
  v_sub_key TEXT;
  v_b JSONB;
  v_a JSONB;
  v_diff NUMERIC;
  v_is_active BOOLEAN;
BEGIN
  IF coalesce((p_before->>'available_fund')::NUMERIC(14,2), 0)
     IS DISTINCT FROM coalesce((p_after->>'available_fund')::NUMERIC(14,2), 0) THEN
    RETURN format(
      'available_fund mismatch (before=%s, after=%s)',
      p_before->>'available_fund', p_after->>'available_fund'
    );
  END IF;

  -- Check group_ledger keys (exact equality across every numeric/integer metric)
  FOR v_key IN
    SELECT k FROM jsonb_object_keys(coalesce(p_before->'group_ledger', '{}'::jsonb)) AS k
    UNION
    SELECT k FROM jsonb_object_keys(coalesce(p_after->'group_ledger', '{}'::jsonb)) AS k
  LOOP
    IF coalesce((p_before->'group_ledger'->>v_key)::NUMERIC(14,2), 0)
       IS DISTINCT FROM coalesce((p_after->'group_ledger'->>v_key)::NUMERIC(14,2), 0) THEN
      RETURN format(
        'group_ledger.%s mismatch (before=%s, after=%s)',
        v_key, p_before->'group_ledger'->>v_key, p_after->'group_ledger'->>v_key
      );
    END IF;
  END LOOP;

  -- Check every fund balance, fund breakdown column, and per-member fund cap
  FOR v_key IN
    SELECT k FROM jsonb_object_keys(coalesce(p_before->'funds', '{}'::jsonb)) AS k
    UNION
    SELECT k FROM jsonb_object_keys(coalesce(p_after->'funds', '{}'::jsonb)) AS k
  LOOP
    v_b := coalesce(p_before->'funds'->v_key, '{}'::jsonb);
    v_a := coalesce(p_after->'funds'->v_key, '{}'::jsonb);

    FOREACH v_sub_key IN ARRAY ARRAY[
      'available_balance',
      'total_added',
      'total_member_added',
      'total_member_deducted',
      'total_deducted',
      'total_returned',
      'total_spent'
    ]
    LOOP
      IF coalesce((v_b->>v_sub_key)::NUMERIC(14,2), 0)
         IS DISTINCT FROM coalesce((v_a->>v_sub_key)::NUMERIC(14,2), 0) THEN
        RETURN format(
          'fund[%s].%s mismatch (before=%s, after=%s)',
          v_key, v_sub_key, v_b->>v_sub_key, v_a->>v_sub_key
        );
      END IF;
    END LOOP;

    FOR v_sub_key IN
      SELECT k FROM jsonb_object_keys(coalesce(v_b->'member_net_contributions', '{}'::jsonb)) AS k
      UNION
      SELECT k FROM jsonb_object_keys(coalesce(v_a->'member_net_contributions', '{}'::jsonb)) AS k
    LOOP
      IF coalesce((v_b->'member_net_contributions'->>v_sub_key)::NUMERIC(14,2), 0)
         IS DISTINCT FROM coalesce((v_a->'member_net_contributions'->>v_sub_key)::NUMERIC(14,2), 0) THEN
        RETURN format(
          'fund[%s].member_net_contributions[%s] mismatch (before=%s, after=%s)',
          v_key, v_sub_key,
          v_b->'member_net_contributions'->>v_sub_key,
          v_a->'member_net_contributions'->>v_sub_key
        );
      END IF;
    END LOOP;
  END LOOP;

  -- Check every member's ledger & loan stats (active + former members)
  FOR v_key IN
    SELECT k FROM jsonb_object_keys(coalesce(p_before->'members', '{}'::jsonb)) AS k
    UNION
    SELECT k FROM jsonb_object_keys(coalesce(p_after->'members', '{}'::jsonb)) AS k
  LOOP
    v_b := coalesce(p_before->'members'->v_key, '{}'::jsonb);
    v_a := coalesce(p_after->'members'->v_key, '{}'::jsonb);
    v_is_active := coalesce((v_b->>'is_active')::BOOLEAN, (v_a->>'is_active')::BOOLEAN, FALSE);

    -- Active members' live contributions & raw_balance must remain identical
    IF v_is_active THEN
      IF coalesce((v_b->>'confirmed_contributions')::NUMERIC(14,2), 0)
         IS DISTINCT FROM coalesce((v_a->>'confirmed_contributions')::NUMERIC(14,2), 0) THEN
        RETURN format(
          'active_member[%s].confirmed_contributions mismatch (before=%s, after=%s)',
          v_key, v_b->>'confirmed_contributions', v_a->>'confirmed_contributions'
        );
      END IF;

      v_diff := abs(
        coalesce((v_b->>'raw_balance')::NUMERIC(20,8), 0) -
        coalesce((v_a->>'raw_balance')::NUMERIC(20,8), 0)
      );
      IF v_diff > 0.00001 THEN
        RETURN format(
          'active_member[%s].raw_balance mismatch (before=%s, after=%s, diff=%s)',
          v_key, v_b->>'raw_balance', v_a->>'raw_balance', v_diff
        );
      END IF;
    END IF;

    v_diff := abs(
      coalesce((v_b->>'fair_share')::NUMERIC(20,8), 0) -
      coalesce((v_a->>'fair_share')::NUMERIC(20,8), 0)
    );
    IF v_diff > 0.00001 THEN
      RETURN format(
        'member[%s].fair_share mismatch (before=%s, after=%s, diff=%s)',
        v_key, v_b->>'fair_share', v_a->>'fair_share', v_diff
      );
    END IF;

    FOREACH v_sub_key IN ARRAY ARRAY[
      'personal_payments',
      'fund_returns_received',
      'sent_settlements',
      'received_settlements',
      'lent_original',
      'lent_repaid',
      'lent_remaining',
      'lent_written_off',
      'borrowed_original',
      'borrowed_repaid',
      'borrowed_remaining',
      'borrowed_written_off'
    ]
    LOOP
      IF coalesce((v_b->>v_sub_key)::NUMERIC(14,2), 0)
         IS DISTINCT FROM coalesce((v_a->>v_sub_key)::NUMERIC(14,2), 0) THEN
        RETURN format(
          'member[%s].%s mismatch (before=%s, after=%s)',
          v_key, v_sub_key, v_b->>v_sub_key, v_a->>v_sub_key
        );
      END IF;
    END LOOP;
  END LOOP;

  -- Check every directed pairwise settlement total
  FOR v_key IN
    SELECT k FROM jsonb_object_keys(coalesce(p_before->'settlement_pairs', '{}'::jsonb)) AS k
    UNION
    SELECT k FROM jsonb_object_keys(coalesce(p_after->'settlement_pairs', '{}'::jsonb)) AS k
  LOOP
    IF coalesce((p_before->'settlement_pairs'->>v_key)::NUMERIC(14,2), 0)
       IS DISTINCT FROM coalesce((p_after->'settlement_pairs'->>v_key)::NUMERIC(14,2), 0) THEN
      RETURN format(
        'settlement_pair[%s] mismatch (before=%s, after=%s)',
        v_key, p_before->'settlement_pairs'->>v_key, p_after->'settlement_pairs'->>v_key
      );
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;

ALTER FUNCTION roomsplit_internal.find_financial_state_mismatch(JSONB, JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION roomsplit_internal.find_financial_state_mismatch(JSONB, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;

-- ============================================================================
-- 4. Archive Execution RPC (service_role Only, Dry-Run Default, Parity-Verified)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.process_roomsplit_financial_archive(
  p_dry_run BOOLEAN DEFAULT TRUE,
  p_cutoff_date DATE DEFAULT NULL,
  p_target_group_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, roomsplit_internal
AS $$
DECLARE
  v_dry_run BOOLEAN := coalesce(p_dry_run, TRUE);
  v_cutoff DATE := coalesce(p_cutoff_date, (CURRENT_DATE - INTERVAL '6 months')::DATE);
  v_cutoff_text TEXT := pg_catalog.to_char(v_cutoff, 'YYYY-MM-DD');

  v_grp public.groups%ROWTYPE;
  v_primary_fund_id UUID;
  v_grp_nonce UUID;
  v_found_target BOOLEAN := FALSE;

  v_elig_contrib_ids UUID[];
  v_elig_adj_ids UUID[];
  v_elig_exp_ids UUID[];
  v_elig_loan_ids UUID[];
  v_elig_settle_ids UUID[];
  v_elig_act_ids UUID[];

  v_elig_contrib_cnt INT := 0;
  v_elig_adj_cnt INT := 0;
  v_elig_exp_cnt INT := 0;
  v_elig_loan_cnt INT := 0;
  v_elig_repay_cnt INT := 0;
  v_elig_settle_cnt INT := 0;
  v_elig_act_cnt INT := 0;
  v_total_elig INT := 0;

  v_pre_state JSONB;
  v_proj_state JSONB;
  v_post_state JSONB;
  v_parity_error TEXT;

  v_archived_meaningful_ts TIMESTAMPTZ;

  v_delta_former_contribs NUMERIC(14,2) := 0;
  v_delta_added NUMERIC(14,2) := 0;
  v_delta_deducted NUMERIC(14,2) := 0;
  v_delta_returned NUMERIC(14,2) := 0;
  v_delta_expenses NUMERIC(14,2) := 0;
  v_delta_paid_fund NUMERIC(14,2) := 0;
  v_delta_paid_personally NUMERIC(14,2) := 0;
  v_delta_loan_issued NUMERIC(14,2) := 0;
  v_delta_loan_repaid NUMERIC(14,2) := 0;
  v_delta_loan_written_off NUMERIC(14,2) := 0;
  v_delta_loan_settled_cnt INT := 0;
  v_delta_loan_written_off_cnt INT := 0;

  v_groups_processed JSONB := '[]'::jsonb;
  v_groups_skipped JSONB := '[]'::jsonb;

  v_archived_group_count INT := 0;
  v_skipped_group_count INT := 0;
  v_total_contrib_archived INT := 0;
  v_total_adj_archived INT := 0;
  v_total_exp_archived INT := 0;
  v_total_loan_archived INT := 0;
  v_total_repay_archived INT := 0;
  v_total_settle_archived INT := 0;
  v_total_act_archived INT := 0;
  v_summary JSONB;
BEGIN
  -- Fail-closed authorization: strictly service_role only
  IF public.try_current_jwt_role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Permission denied: financial archive processor requires service_role.';
  END IF;

  -- Cutoff must be strictly in the past (default: 6 months ago)
  IF v_cutoff >= CURRENT_DATE THEN
    RAISE EXCEPTION 'Invalid p_cutoff_date (%): archive cutoff must be strictly before CURRENT_DATE (%).', v_cutoff, CURRENT_DATE;
  END IF;

  -- Coordinate with lifecycle processor via shared advisory lock 70072026
  PERFORM pg_catalog.pg_advisory_xact_lock(70072026);
  PERFORM pg_catalog.set_config('roomsplit.operation_nonce', '', true);

  FOR v_grp IN
    SELECT g.*
    FROM public.groups g
    WHERE (p_target_group_id IS NULL OR g.id = p_target_group_id)
    ORDER BY g.id ASC
    FOR UPDATE OF g
  LOOP
    v_found_target := TRUE;

    IF v_grp.archived_through_date IS NOT NULL AND v_cutoff < v_grp.archived_through_date THEN
      IF p_target_group_id IS NOT NULL THEN
        RAISE EXCEPTION 'Cutoff date (%) cannot be earlier than existing archived_through_date (%) for group %.', v_cutoff, v_grp.archived_through_date, v_grp.id;
      END IF;
      v_skipped_group_count := v_skipped_group_count + 1;
      v_groups_skipped := v_groups_skipped || jsonb_build_array(
        jsonb_build_object(
          'group_id', v_grp.id,
          'group_name', v_grp.name,
          'reason', 'cutoff_before_existing_archive',
          'archived_through_date', v_grp.archived_through_date
        )
      );
      CONTINUE;
    END IF;

    IF v_grp.archived_through_date IS NOT NULL AND v_cutoff <= v_grp.archived_through_date THEN
      v_skipped_group_count := v_skipped_group_count + 1;
      v_groups_skipped := v_groups_skipped || jsonb_build_array(
        jsonb_build_object(
          'group_id', v_grp.id,
          'group_name', v_grp.name,
          'reason', 'already_archived_through_or_past_cutoff',
          'archived_through_date', v_grp.archived_through_date
        )
      );
      CONTINUE;
    END IF;

    SELECT gf.id INTO v_primary_fund_id
    FROM public.group_funds gf
    WHERE gf.group_id = v_grp.id AND gf.is_primary = TRUE
    LIMIT 1;

    -- Collect exact eligible row IDs per ledger table:
    --   * Contributions: NEVER archive active members; only departed members with
    --     confirmed_at <= cutoff and zero pending or post-cutoff fund_requests.
    SELECT coalesce(array_agg(c.id ORDER BY c.id), ARRAY[]::UUID[])
    INTO v_elig_contrib_ids
    FROM public.contributions c
    WHERE c.group_id = v_grp.id
      AND NOT EXISTS (
        SELECT 1 FROM public.group_members gm
        WHERE gm.group_id = v_grp.id AND gm.user_id = c.member_id
      )
      AND coalesce((c.confirmed_at AT TIME ZONE 'UTC')::DATE, (v_grp.created_at AT TIME ZONE 'UTC')::DATE) <= v_cutoff
      AND NOT EXISTS (
        SELECT 1 FROM public.fund_requests fr
        WHERE fr.group_id = v_grp.id
          AND fr.member_id = c.member_id
          AND (fr.status = 'pending' OR fr.request_date > v_cutoff)
      );

    SELECT coalesce(array_agg(fa.id ORDER BY fa.id), ARRAY[]::UUID[])
    INTO v_elig_adj_ids
    FROM public.fund_adjustments fa
    WHERE fa.group_id = v_grp.id
      AND fa.adjustment_date <= v_cutoff;

    SELECT coalesce(array_agg(e.id ORDER BY e.id), ARRAY[]::UUID[])
    INTO v_elig_exp_ids
    FROM public.expenses e
    WHERE e.group_id = v_grp.id
      AND e.expense_date <= v_cutoff;

    --   * Personal loans: NEVER archive active/partially_repaid loans, loans with pending
    --     repayments, or closed loans that still have repayments dated after v_cutoff.
    SELECT coalesce(array_agg(l.id ORDER BY l.id), ARRAY[]::UUID[])
    INTO v_elig_loan_ids
    FROM public.personal_loans l
    WHERE l.group_id = v_grp.id
      AND l.status IN ('settled', 'written_off')
      AND l.remaining_amount = 0
      AND l.loan_date <= v_cutoff
      AND NOT EXISTS (
        SELECT 1 FROM public.loan_repayments lr
        WHERE lr.loan_id = l.id
          AND (lr.status = 'pending' OR lr.repayment_date > v_cutoff)
      );

    SELECT coalesce(array_agg(st.id ORDER BY st.id), ARRAY[]::UUID[])
    INTO v_elig_settle_ids
    FROM public.settlement_transfers st
    WHERE st.group_id = v_grp.id
      AND st.transfer_date <= v_cutoff;

    SELECT coalesce(array_agg(act.id ORDER BY act.id), ARRAY[]::UUID[])
    INTO v_elig_act_ids
    FROM public.activities act
    WHERE act.group_id = v_grp.id
      AND (act.created_at AT TIME ZONE 'UTC')::DATE <= v_cutoff
      AND (
        act.activity_date !~ '^\d{4}-\d{2}-\d{2}$'
        OR act.activity_date <= v_cutoff_text
      );

    v_elig_contrib_cnt := coalesce(array_length(v_elig_contrib_ids, 1), 0);
    v_elig_adj_cnt := coalesce(array_length(v_elig_adj_ids, 1), 0);
    v_elig_exp_cnt := coalesce(array_length(v_elig_exp_ids, 1), 0);
    v_elig_loan_cnt := coalesce(array_length(v_elig_loan_ids, 1), 0);
    v_elig_settle_cnt := coalesce(array_length(v_elig_settle_ids, 1), 0);
    v_elig_act_cnt := coalesce(array_length(v_elig_act_ids, 1), 0);

    SELECT count(*)::INT
    INTO v_elig_repay_cnt
    FROM public.loan_repayments lr
    WHERE lr.group_id = v_grp.id
      AND lr.loan_id = ANY(v_elig_loan_ids);

    v_total_elig :=
      v_elig_contrib_cnt + v_elig_adj_cnt + v_elig_exp_cnt +
      v_elig_loan_cnt + v_elig_settle_cnt + v_elig_act_cnt;

    IF v_total_elig = 0 THEN
      v_skipped_group_count := v_skipped_group_count + 1;
      v_groups_skipped := v_groups_skipped || jsonb_build_array(
        jsonb_build_object(
          'group_id', v_grp.id,
          'group_name', v_grp.name,
          'reason', 'no_eligible_records_before_cutoff',
          'archived_through_date', v_grp.archived_through_date
        )
      );
      CONTINUE;
    END IF;

    IF (v_elig_exp_cnt > 0 OR v_elig_adj_cnt > 0) AND v_primary_fund_id IS NULL THEN
      RAISE EXCEPTION 'Cannot archive expenses or fund adjustments for group % without a primary group_funds record.', v_grp.id;
    END IF;

    -- Stage A: Pre-Mutation Parity Verification (runs in BOTH dry-run and execute mode)
    v_pre_state := roomsplit_internal.compute_group_financial_state(v_grp.id);
    v_proj_state := roomsplit_internal.compute_projected_archive_state(v_grp.id, v_cutoff, v_primary_fund_id);
    v_parity_error := roomsplit_internal.find_financial_state_mismatch(v_pre_state, v_proj_state);
    IF v_parity_error IS NOT NULL THEN
      RAISE EXCEPTION 'Pre-archive parity check failed for group % (%): %', v_grp.id, v_grp.name, v_parity_error;
    END IF;

    -- Capture exact max meaningful financial timestamp from records being archived
    SELECT GREATEST(
      v_grp.created_at,
      coalesce(v_grp.archived_meaningful_activity_at, v_grp.created_at),
      coalesce((
        SELECT max(fa.created_at)
        FROM public.fund_adjustments fa
        WHERE fa.id = ANY(v_elig_adj_ids)
          AND fa.adjustment_type IN ('add', 'deduct', 'return', 'member_add', 'member_deduct')
      ), v_grp.created_at),
      coalesce((
        SELECT max(c.confirmed_at)
        FROM public.contributions c
        WHERE c.id = ANY(v_elig_contrib_ids)
          AND c.confirmed_at IS NOT NULL
          AND c.confirmed_amount > 0
      ), v_grp.created_at),
      coalesce((
        SELECT max(e.created_at)
        FROM public.expenses e
        WHERE e.id = ANY(v_elig_exp_ids)
      ), v_grp.created_at),
      coalesce((
        SELECT max(act.created_at)
        FROM public.activities act
        WHERE act.id = ANY(v_elig_act_ids)
          AND act.type IN ('contribution', 'shared_expense', 'personal_loan', 'loan_repayment')
          AND NOT (
            act.type = 'loan_repayment'
            AND act.title IN ('Loan Repayment Rejected', 'Loan Repayment Submitted (Pending)', 'Repayment Pending Confirmation')
          )
      ), v_grp.created_at),
      coalesce((
        SELECT max(l.created_at)
        FROM public.personal_loans l
        WHERE l.id = ANY(v_elig_loan_ids)
      ), v_grp.created_at),
      coalesce((
        SELECT max(greatest(lr.created_at, coalesce(lr.reviewed_at, lr.created_at)))
        FROM public.loan_repayments lr
        WHERE lr.loan_id = ANY(v_elig_loan_ids)
          AND lr.status = 'confirmed'
      ), v_grp.created_at),
      coalesce((
        SELECT max(st.created_at)
        FROM public.settlement_transfers st
        WHERE st.id = ANY(v_elig_settle_ids)
      ), v_grp.created_at)
    ) INTO v_archived_meaningful_ts;

    IF NOT v_dry_run THEN
      v_grp_nonce := gen_random_uuid();
      INSERT INTO roomsplit_internal.archive_operation_contexts (
        nonce, operation_type, target_group_id, backend_pid, txid
      )
      VALUES (
        v_grp_nonce,
        'financial_archive',
        v_grp.id,
        pg_catalog.pg_backend_pid(),
        pg_catalog.txid_current()
      );
      PERFORM pg_catalog.set_config('roomsplit.operation_nonce', v_grp_nonce::TEXT, true);

      -- 1. Compute group-level deltas & upsert group_ledger_opening_snapshots
      SELECT coalesce(round(sum(c.confirmed_amount), 2), 0)
      INTO v_delta_former_contribs
      FROM public.contributions c
      WHERE c.id = ANY(v_elig_contrib_ids);

      SELECT
        coalesce(round(sum(CASE WHEN fa.adjustment_type = 'add' THEN fa.amount ELSE 0 END), 2), 0),
        coalesce(round(sum(CASE WHEN fa.adjustment_type = 'deduct' THEN fa.amount ELSE 0 END), 2), 0),
        coalesce(round(sum(CASE WHEN fa.adjustment_type = 'return' THEN fa.amount ELSE 0 END), 2), 0)
      INTO v_delta_added, v_delta_deducted, v_delta_returned
      FROM public.fund_adjustments fa
      WHERE fa.id = ANY(v_elig_adj_ids);

      SELECT
        coalesce(round(sum(e.amount), 2), 0),
        coalesce(round(sum(e.paid_from_group_fund), 2), 0),
        coalesce(round(sum(
          CASE
            WHEN e.personal_allocations IS NOT NULL
                 AND jsonb_typeof(e.personal_allocations) = 'array'
                 AND jsonb_array_length(e.personal_allocations) > 0 THEN
              coalesce((
                SELECT sum(greatest(0, coalesce((elem->>'amount')::NUMERIC, 0)))
                FROM jsonb_array_elements(e.personal_allocations) elem
              ), 0)
            ELSE coalesce(e.paid_personally, 0)
          END
        ), 2), 0)
      INTO v_delta_expenses, v_delta_paid_fund, v_delta_paid_personally
      FROM public.expenses e
      WHERE e.id = ANY(v_elig_exp_ids);

      SELECT
        coalesce(round(sum(l.original_amount), 2), 0),
        coalesce(round(sum(
          greatest(0, round((coalesce(l.original_amount, 0) - greatest(0, coalesce(l.remaining_amount, 0)) - CASE WHEN l.status = 'written_off' THEN greatest(0, coalesce(l.written_off_amount, 0)) ELSE 0 END)::NUMERIC, 2))
        ), 2), 0),
        coalesce(round(sum(CASE WHEN l.status = 'written_off' THEN greatest(0, coalesce(l.written_off_amount, 0)) ELSE 0 END), 2), 0),
        coalesce(count(*) FILTER (WHERE l.status = 'settled')::INT, 0),
        coalesce(count(*) FILTER (WHERE l.status = 'written_off')::INT, 0)
      INTO
        v_delta_loan_issued,
        v_delta_loan_repaid,
        v_delta_loan_written_off,
        v_delta_loan_settled_cnt,
        v_delta_loan_written_off_cnt
      FROM public.personal_loans l
      WHERE l.id = ANY(v_elig_loan_ids);

      INSERT INTO public.group_ledger_opening_snapshots (
        group_id,
        archived_through_date,
        opening_former_member_contributions,
        opening_fund_added,
        opening_fund_deducted,
        opening_fund_returned,
        opening_total_expenses,
        opening_paid_from_fund,
        opening_total_paid_personally,
        opening_loan_total_issued,
        opening_loan_total_repaid,
        opening_loan_total_written_off_debt,
        opening_loan_settled_count,
        opening_loan_written_off_count,
        created_at,
        updated_at
      )
      VALUES (
        v_grp.id,
        v_cutoff,
        v_delta_former_contribs,
        v_delta_added,
        v_delta_deducted,
        v_delta_returned,
        v_delta_expenses,
        v_delta_paid_fund,
        v_delta_paid_personally,
        v_delta_loan_issued,
        v_delta_loan_repaid,
        v_delta_loan_written_off,
        v_delta_loan_settled_cnt,
        v_delta_loan_written_off_cnt,
        NOW(),
        NOW()
      )
      ON CONFLICT (group_id) DO UPDATE SET
        archived_through_date = greatest(public.group_ledger_opening_snapshots.archived_through_date, EXCLUDED.archived_through_date),
        opening_former_member_contributions = round(public.group_ledger_opening_snapshots.opening_former_member_contributions + EXCLUDED.opening_former_member_contributions, 2),
        opening_fund_added = round(public.group_ledger_opening_snapshots.opening_fund_added + EXCLUDED.opening_fund_added, 2),
        opening_fund_deducted = round(public.group_ledger_opening_snapshots.opening_fund_deducted + EXCLUDED.opening_fund_deducted, 2),
        opening_fund_returned = round(public.group_ledger_opening_snapshots.opening_fund_returned + EXCLUDED.opening_fund_returned, 2),
        opening_total_expenses = round(public.group_ledger_opening_snapshots.opening_total_expenses + EXCLUDED.opening_total_expenses, 2),
        opening_paid_from_fund = round(public.group_ledger_opening_snapshots.opening_paid_from_fund + EXCLUDED.opening_paid_from_fund, 2),
        opening_total_paid_personally = round(public.group_ledger_opening_snapshots.opening_total_paid_personally + EXCLUDED.opening_total_paid_personally, 2),
        opening_loan_total_issued = round(public.group_ledger_opening_snapshots.opening_loan_total_issued + EXCLUDED.opening_loan_total_issued, 2),
        opening_loan_total_repaid = round(public.group_ledger_opening_snapshots.opening_loan_total_repaid + EXCLUDED.opening_loan_total_repaid, 2),
        opening_loan_total_written_off_debt = round(public.group_ledger_opening_snapshots.opening_loan_total_written_off_debt + EXCLUDED.opening_loan_total_written_off_debt, 2),
        opening_loan_settled_count = public.group_ledger_opening_snapshots.opening_loan_settled_count + EXCLUDED.opening_loan_settled_count,
        opening_loan_written_off_count = public.group_ledger_opening_snapshots.opening_loan_written_off_count + EXCLUDED.opening_loan_written_off_count,
        updated_at = NOW();

      -- 2. Upsert group_fund_opening_snapshots (folding fund_id IS NULL into v_primary_fund_id)
      INSERT INTO public.group_fund_opening_snapshots (
        group_id,
        fund_id,
        archived_through_date,
        opening_added,
        opening_member_added,
        opening_member_deducted,
        opening_deducted,
        opening_returned,
        opening_spent,
        created_at,
        updated_at
      )
      SELECT
        v_grp.id,
        fund_id,
        v_cutoff,
        round(sum(opening_added), 2),
        round(sum(opening_member_added), 2),
        round(sum(opening_member_deducted), 2),
        round(sum(opening_deducted), 2),
        round(sum(opening_returned), 2),
        round(sum(opening_spent), 2),
        NOW(),
        NOW()
      FROM (
        SELECT
          coalesce(fa.fund_id, v_primary_fund_id) AS fund_id,
          CASE WHEN fa.adjustment_type = 'add' THEN fa.amount ELSE 0 END AS opening_added,
          CASE WHEN fa.adjustment_type = 'member_add' THEN fa.amount ELSE 0 END AS opening_member_added,
          CASE WHEN fa.adjustment_type = 'member_deduct' THEN fa.amount ELSE 0 END AS opening_member_deducted,
          CASE WHEN fa.adjustment_type = 'deduct' THEN fa.amount ELSE 0 END AS opening_deducted,
          CASE WHEN fa.adjustment_type = 'return' THEN fa.amount ELSE 0 END AS opening_returned,
          0::NUMERIC AS opening_spent
        FROM public.fund_adjustments fa
        WHERE fa.id = ANY(v_elig_adj_ids)
        UNION ALL
        SELECT
          coalesce(e.fund_id, v_primary_fund_id) AS fund_id,
          0::NUMERIC,
          0::NUMERIC,
          0::NUMERIC,
          0::NUMERIC,
          0::NUMERIC,
          e.paid_from_group_fund AS opening_spent
        FROM public.expenses e
        WHERE e.id = ANY(v_elig_exp_ids)
          AND e.paid_from_group_fund > 0
      ) fund_rows
      WHERE fund_id IS NOT NULL
      GROUP BY fund_id
      ON CONFLICT (group_id, fund_id) DO UPDATE SET
        archived_through_date = greatest(public.group_fund_opening_snapshots.archived_through_date, EXCLUDED.archived_through_date),
        opening_added = round(public.group_fund_opening_snapshots.opening_added + EXCLUDED.opening_added, 2),
        opening_member_added = round(public.group_fund_opening_snapshots.opening_member_added + EXCLUDED.opening_member_added, 2),
        opening_member_deducted = round(public.group_fund_opening_snapshots.opening_member_deducted + EXCLUDED.opening_member_deducted, 2),
        opening_deducted = round(public.group_fund_opening_snapshots.opening_deducted + EXCLUDED.opening_deducted, 2),
        opening_returned = round(public.group_fund_opening_snapshots.opening_returned + EXCLUDED.opening_returned, 2),
        opening_spent = round(public.group_fund_opening_snapshots.opening_spent + EXCLUDED.opening_spent, 2),
        updated_at = NOW();

      -- 3. Upsert member_fund_opening_snapshots (unclamped per period to preserve max(0, mAdd - mDed))
      INSERT INTO public.member_fund_opening_snapshots (
        group_id,
        fund_id,
        member_id,
        archived_through_date,
        opening_member_added,
        opening_member_deducted,
        created_at,
        updated_at
      )
      SELECT
        v_grp.id,
        coalesce(fa.fund_id, v_primary_fund_id),
        fa.target_member_id,
        v_cutoff,
        round(sum(CASE WHEN fa.adjustment_type = 'member_add' THEN fa.amount ELSE 0 END), 2),
        round(sum(CASE WHEN fa.adjustment_type = 'member_deduct' THEN fa.amount ELSE 0 END), 2),
        NOW(),
        NOW()
      FROM public.fund_adjustments fa
      WHERE fa.id = ANY(v_elig_adj_ids)
        AND fa.adjustment_type IN ('member_add', 'member_deduct')
        AND fa.target_member_id IS NOT NULL
        AND coalesce(fa.fund_id, v_primary_fund_id) IS NOT NULL
      GROUP BY coalesce(fa.fund_id, v_primary_fund_id), fa.target_member_id
      ON CONFLICT (group_id, fund_id, member_id) DO UPDATE SET
        archived_through_date = greatest(public.member_fund_opening_snapshots.archived_through_date, EXCLUDED.archived_through_date),
        opening_member_added = round(public.member_fund_opening_snapshots.opening_member_added + EXCLUDED.opening_member_added, 2),
        opening_member_deducted = round(public.member_fund_opening_snapshots.opening_member_deducted + EXCLUDED.opening_member_deducted, 2),
        updated_at = NOW();

      -- 4. Upsert member_ledger_opening_snapshots (personal payments, NUMERIC(20,8) fair share, returns, closed loans)
      WITH member_deltas AS (
        -- Personal payments from multi-payer personal_allocations
        SELECT
          (elem->>'memberId')::UUID AS member_id,
          greatest(0, coalesce((elem->>'amount')::NUMERIC, 0)) AS d_personal,
          0::NUMERIC AS d_fair_share,
          0::NUMERIC AS d_returns,
          0::NUMERIC AS d_lent_orig,
          0::NUMERIC AS d_lent_rep,
          0::NUMERIC AS d_lent_wo,
          0::NUMERIC AS d_borr_orig,
          0::NUMERIC AS d_borr_rep,
          0::NUMERIC AS d_borr_wo
        FROM public.expenses e
        CROSS JOIN LATERAL jsonb_array_elements(e.personal_allocations) AS elem
        WHERE e.id = ANY(v_elig_exp_ids)
          AND e.personal_allocations IS NOT NULL
          AND jsonb_typeof(e.personal_allocations) = 'array'
          AND jsonb_array_length(e.personal_allocations) > 0
          AND nullif(elem->>'memberId', '') IS NOT NULL
          AND coalesce((elem->>'amount')::NUMERIC, 0) > 0
        UNION ALL
        -- Legacy single-payer personal payments
        SELECT
          e.personal_payer_id AS member_id,
          e.paid_personally AS d_personal,
          0::NUMERIC, 0::NUMERIC, 0::NUMERIC, 0::NUMERIC, 0::NUMERIC, 0::NUMERIC, 0::NUMERIC, 0::NUMERIC
        FROM public.expenses e
        WHERE e.id = ANY(v_elig_exp_ids)
          AND NOT (
            e.personal_allocations IS NOT NULL
            AND jsonb_typeof(e.personal_allocations) = 'array'
            AND jsonb_array_length(e.personal_allocations) > 0
          )
          AND e.personal_payer_id IS NOT NULL
          AND e.paid_personally > 0
        UNION ALL
        -- Equal expense shares (high-precision NUMERIC(20,8))
        SELECT
          sm.member_id,
          0::NUMERIC,
          (e.amount / array_length(e.shared_member_ids, 1)::NUMERIC) AS d_fair_share,
          0::NUMERIC, 0::NUMERIC, 0::NUMERIC, 0::NUMERIC, 0::NUMERIC, 0::NUMERIC, 0::NUMERIC
        FROM public.expenses e
        CROSS JOIN LATERAL (
          SELECT DISTINCT s AS member_id
          FROM unnest(coalesce(e.shared_member_ids, ARRAY[]::UUID[])) AS s
        ) sm
        WHERE e.id = ANY(v_elig_exp_ids)
          AND array_length(e.shared_member_ids, 1) > 0
        UNION ALL
        -- Group fund returns received
        SELECT
          fa.recipient_id AS member_id,
          0::NUMERIC,
          0::NUMERIC,
          fa.amount AS d_returns,
          0::NUMERIC, 0::NUMERIC, 0::NUMERIC, 0::NUMERIC, 0::NUMERIC, 0::NUMERIC
        FROM public.fund_adjustments fa
        WHERE fa.id = ANY(v_elig_adj_ids)
          AND fa.adjustment_type = 'return'
          AND fa.recipient_id IS NOT NULL
        UNION ALL
        -- Closed loans (lender stats)
        SELECT
          l.lender_id AS member_id,
          0::NUMERIC,
          0::NUMERIC,
          0::NUMERIC,
          l.original_amount AS d_lent_orig,
          greatest(0, round((coalesce(l.original_amount, 0) - greatest(0, coalesce(l.remaining_amount, 0)) - CASE WHEN l.status = 'written_off' THEN greatest(0, coalesce(l.written_off_amount, 0)) ELSE 0 END)::NUMERIC, 2)) AS d_lent_rep,
          CASE WHEN l.status = 'written_off' THEN greatest(0, coalesce(l.written_off_amount, 0)) ELSE 0 END AS d_lent_wo,
          0::NUMERIC, 0::NUMERIC, 0::NUMERIC
        FROM public.personal_loans l
        WHERE l.id = ANY(v_elig_loan_ids)
        UNION ALL
        -- Closed loans (borrower stats)
        SELECT
          l.borrower_id AS member_id,
          0::NUMERIC,
          0::NUMERIC,
          0::NUMERIC, 0::NUMERIC, 0::NUMERIC, 0::NUMERIC,
          l.original_amount AS d_borr_orig,
          greatest(0, round((coalesce(l.original_amount, 0) - greatest(0, coalesce(l.remaining_amount, 0)) - CASE WHEN l.status = 'written_off' THEN greatest(0, coalesce(l.written_off_amount, 0)) ELSE 0 END)::NUMERIC, 2)) AS d_borr_rep,
          CASE WHEN l.status = 'written_off' THEN greatest(0, coalesce(l.written_off_amount, 0)) ELSE 0 END AS d_borr_wo
        FROM public.personal_loans l
        WHERE l.id = ANY(v_elig_loan_ids)
      )
      INSERT INTO public.member_ledger_opening_snapshots (
        group_id,
        member_id,
        archived_through_date,
        opening_personal_payments,
        opening_fair_share,
        opening_fund_returns_received,
        opening_lent_original,
        opening_lent_repaid,
        opening_lent_written_off,
        opening_borrowed_original,
        opening_borrowed_repaid,
        opening_borrowed_written_off,
        created_at,
        updated_at
      )
      SELECT
        v_grp.id,
        md.member_id,
        v_cutoff,
        round(sum(md.d_personal), 2),
        round(sum(md.d_fair_share), 8),
        round(sum(md.d_returns), 2),
        round(sum(md.d_lent_orig), 2),
        round(sum(md.d_lent_rep), 2),
        round(sum(md.d_lent_wo), 2),
        round(sum(md.d_borr_orig), 2),
        round(sum(md.d_borr_rep), 2),
        round(sum(md.d_borr_wo), 2),
        NOW(),
        NOW()
      FROM member_deltas md
      GROUP BY md.member_id
      ON CONFLICT (group_id, member_id) DO UPDATE SET
        archived_through_date = greatest(public.member_ledger_opening_snapshots.archived_through_date, EXCLUDED.archived_through_date),
        opening_personal_payments = round(public.member_ledger_opening_snapshots.opening_personal_payments + EXCLUDED.opening_personal_payments, 2),
        opening_fair_share = round(public.member_ledger_opening_snapshots.opening_fair_share + EXCLUDED.opening_fair_share, 8),
        opening_fund_returns_received = round(public.member_ledger_opening_snapshots.opening_fund_returns_received + EXCLUDED.opening_fund_returns_received, 2),
        opening_lent_original = round(public.member_ledger_opening_snapshots.opening_lent_original + EXCLUDED.opening_lent_original, 2),
        opening_lent_repaid = round(public.member_ledger_opening_snapshots.opening_lent_repaid + EXCLUDED.opening_lent_repaid, 2),
        opening_lent_written_off = round(public.member_ledger_opening_snapshots.opening_lent_written_off + EXCLUDED.opening_lent_written_off, 2),
        opening_borrowed_original = round(public.member_ledger_opening_snapshots.opening_borrowed_original + EXCLUDED.opening_borrowed_original, 2),
        opening_borrowed_repaid = round(public.member_ledger_opening_snapshots.opening_borrowed_repaid + EXCLUDED.opening_borrowed_repaid, 2),
        opening_borrowed_written_off = round(public.member_ledger_opening_snapshots.opening_borrowed_written_off + EXCLUDED.opening_borrowed_written_off, 2),
        updated_at = NOW();

      -- 5. Upsert member_settlement_pair_opening_snapshots
      INSERT INTO public.member_settlement_pair_opening_snapshots (
        group_id,
        from_member_id,
        to_member_id,
        archived_through_date,
        opening_amount,
        created_at,
        updated_at
      )
      SELECT
        v_grp.id,
        st.from_member_id,
        st.to_member_id,
        v_cutoff,
        round(sum(st.amount), 2),
        NOW(),
        NOW()
      FROM public.settlement_transfers st
      WHERE st.id = ANY(v_elig_settle_ids)
        AND st.from_member_id <> st.to_member_id
      GROUP BY st.from_member_id, st.to_member_id
      ON CONFLICT (group_id, from_member_id, to_member_id) DO UPDATE SET
        archived_through_date = greatest(public.member_settlement_pair_opening_snapshots.archived_through_date, EXCLUDED.archived_through_date),
        opening_amount = round(public.member_settlement_pair_opening_snapshots.opening_amount + EXCLUDED.opening_amount, 2),
        updated_at = NOW();

      -- 6. Delete archived raw records in child-safe order (never touching active loans,
      --    pending repayments, fund_requests, departed_member_write_offs, or active contributions)
      IF v_elig_loan_cnt > 0 THEN
        DELETE FROM public.loan_repayments
        WHERE group_id = v_grp.id
          AND loan_id = ANY(v_elig_loan_ids);

        DELETE FROM public.personal_loans
        WHERE group_id = v_grp.id
          AND id = ANY(v_elig_loan_ids);
      END IF;

      IF v_elig_settle_cnt > 0 THEN
        DELETE FROM public.settlement_transfers
        WHERE group_id = v_grp.id
          AND id = ANY(v_elig_settle_ids);
      END IF;

      IF v_elig_exp_cnt > 0 THEN
        DELETE FROM public.expenses
        WHERE group_id = v_grp.id
          AND id = ANY(v_elig_exp_ids);
      END IF;

      IF v_elig_adj_cnt > 0 THEN
        DELETE FROM public.fund_adjustments
        WHERE group_id = v_grp.id
          AND id = ANY(v_elig_adj_ids);
      END IF;

      IF v_elig_contrib_cnt > 0 THEN
        DELETE FROM public.contributions
        WHERE group_id = v_grp.id
          AND id = ANY(v_elig_contrib_ids);
      END IF;

      IF v_elig_act_cnt > 0 THEN
        DELETE FROM public.activities
        WHERE group_id = v_grp.id
          AND id = ANY(v_elig_act_ids);
      END IF;

      -- 7. Advance archived_through_date & protected archived_meaningful_activity_at under active nonce
      UPDATE public.groups
      SET archived_through_date = greatest(coalesce(archived_through_date, v_cutoff), v_cutoff),
          archived_meaningful_activity_at = greatest(coalesce(archived_meaningful_activity_at, created_at), v_archived_meaningful_ts)
      WHERE id = v_grp.id;

      -- Stage B: Post-Mutation Parity Verification against live database & Migration 022 RPCs
      v_post_state := roomsplit_internal.compute_group_financial_state(v_grp.id);
      v_parity_error := roomsplit_internal.find_financial_state_mismatch(v_pre_state, v_post_state);
      IF v_parity_error IS NOT NULL THEN
        RAISE EXCEPTION 'Post-archive parity verification failed for group % (%): %', v_grp.id, v_grp.name, v_parity_error;
      END IF;

      DELETE FROM roomsplit_internal.archive_operation_contexts
      WHERE nonce = v_grp_nonce;
      PERFORM pg_catalog.set_config('roomsplit.operation_nonce', '', true);
      v_grp_nonce := NULL;
    END IF;

    v_archived_group_count := v_archived_group_count + 1;
    v_total_contrib_archived := v_total_contrib_archived + v_elig_contrib_cnt;
    v_total_adj_archived := v_total_adj_archived + v_elig_adj_cnt;
    v_total_exp_archived := v_total_exp_archived + v_elig_exp_cnt;
    v_total_loan_archived := v_total_loan_archived + v_elig_loan_cnt;
    v_total_repay_archived := v_total_repay_archived + v_elig_repay_cnt;
    v_total_settle_archived := v_total_settle_archived + v_elig_settle_cnt;
    v_total_act_archived := v_total_act_archived + v_elig_act_cnt;

    v_groups_processed := v_groups_processed || jsonb_build_array(
      jsonb_build_object(
        'group_id', v_grp.id,
        'group_name', v_grp.name,
        'previous_archived_through_date', v_grp.archived_through_date,
        'new_archived_through_date', v_cutoff,
        'archived_meaningful_activity_at', v_archived_meaningful_ts,
        'parity_verified', TRUE,
        'counts', jsonb_build_object(
          'departed_contributions', v_elig_contrib_cnt,
          'fund_adjustments', v_elig_adj_cnt,
          'expenses', v_elig_exp_cnt,
          'closed_loans', v_elig_loan_cnt,
          'loan_repayments', v_elig_repay_cnt,
          'settlement_transfers', v_elig_settle_cnt,
          'activities', v_elig_act_cnt
        )
      )
    );
  END LOOP;

  IF p_target_group_id IS NOT NULL AND NOT v_found_target THEN
    RAISE EXCEPTION 'Target group % not found.', p_target_group_id;
  END IF;

  v_summary := jsonb_build_object(
    'success', TRUE,
    'dry_run', v_dry_run,
    'cutoff_date', v_cutoff,
    'target_group_id', p_target_group_id,
    'groups_processed', v_groups_processed,
    'groups_skipped', v_groups_skipped,
    'counts', jsonb_build_object(
      'groups_archived', v_archived_group_count,
      'groups_skipped', v_skipped_group_count,
      'departed_contributions', v_total_contrib_archived,
      'fund_adjustments', v_total_adj_archived,
      'expenses', v_total_exp_archived,
      'closed_loans', v_total_loan_archived,
      'loan_repayments', v_total_repay_archived,
      'settlement_transfers', v_total_settle_archived,
      'activities', v_total_act_archived
    )
  );

  INSERT INTO public.financial_archive_runs (cutoff_date, target_group_id, dry_run, summary)
  VALUES (v_cutoff, p_target_group_id, v_dry_run, v_summary);

  RETURN v_summary;
END;
$$;

ALTER FUNCTION public.process_roomsplit_financial_archive(BOOLEAN, DATE, UUID) OWNER TO postgres;

REVOKE ALL ON FUNCTION
  public.process_roomsplit_financial_archive(BOOLEAN, DATE, UUID)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.process_roomsplit_financial_archive(BOOLEAN, DATE, UUID)
TO service_role;

COMMIT;
