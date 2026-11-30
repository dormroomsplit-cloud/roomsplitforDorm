-- ============================================================================
-- Migration 019: Safe Activity Description Anonymization
-- Forward migration on top of Migrations 001-018.
-- Updates public.process_roomsplit_account_lifecycle(BOOLEAN, DATE) so
-- activities.description scrubbing replaces only exact standalone occurrences
-- of the departed user's full display name (with safely escaped regex
-- metacharacters), guards against exact-name collisions across group members,
-- and masks longer known member full names before replacing so short names
-- (e.g. "Ali") are not replaced inside another person's name (e.g. "Ali Reza").
--
-- Preserves all existing lifecycle, financial, write-off, deletion, and
-- permission logic identically to Migration 014.
-- Does NOT modify Migrations 001-018.
-- ============================================================================

BEGIN;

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
  v_fair_share_sum NUMERIC(14,2);
  v_sent_settle_sum NUMERIC(14,2);
  v_recv_settle_sum NUMERIC(14,2);
  v_fund_net NUMERIC(14,2);
  v_personal_net NUMERIC(14,2);
  v_net_balance NUMERIC(14,2);
  v_write_off_type TEXT;

  -- Expense anonymization helpers
  v_new_shared UUID[];
  v_sid UUID;
  v_new_allocs JSONB;
  v_alloc JSONB;
  v_alloc_amt NUMERIC(14,2);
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

  -- Serialize lifecycle runs to guard against concurrent duplicate execution
  PERFORM pg_advisory_xact_lock(70072026);
  PERFORM set_config('roomsplit.lifecycle_running', 'true', true);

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

  -- Step 2: Evaluate every group affected by 3-month group inactivity, 5-month user inactivity, or stage expiry
  FOR v_grp IN
    SELECT g.id, g.name, g.code, g.main_admin_id, g.currency,
           coalesce(g.last_activity_at, g.created_at) AS effective_last_activity
    FROM public.groups g
    WHERE (coalesce(g.last_activity_at, g.created_at) AT TIME ZONE 'UTC')::DATE <= v_group_cutoff_date
       OR (
         array_length(v_all_deleted_user_ids, 1) IS NOT NULL
         AND (
           g.main_admin_id = ANY(v_all_deleted_user_ids)
           OR EXISTS (
             SELECT 1 FROM public.group_members gm
             WHERE gm.group_id = g.id AND gm.user_id = ANY(v_all_deleted_user_ids)
           )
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
    FOR UPDATE
  LOOP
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
          IF EXISTS (
            SELECT 1 FROM public.group_members WHERE group_id = v_grp.id AND user_id = v_deleted_uid
            UNION ALL
            SELECT 1 FROM public.contributions WHERE group_id = v_grp.id AND member_id = v_deleted_uid
            UNION ALL
            SELECT 1 FROM public.fund_requests WHERE group_id = v_grp.id AND member_id = v_deleted_uid
            UNION ALL
            SELECT 1 FROM public.fund_adjustments WHERE group_id = v_grp.id AND (recipient_id = v_deleted_uid OR target_member_id = v_deleted_uid OR created_by_id = v_deleted_uid)
            UNION ALL
            SELECT 1 FROM public.personal_loans WHERE group_id = v_grp.id AND (borrower_id = v_deleted_uid OR lender_id = v_deleted_uid)
            UNION ALL
            SELECT 1 FROM public.settlement_transfers WHERE group_id = v_grp.id AND (from_member_id = v_deleted_uid OR to_member_id = v_deleted_uid OR recorded_by_id = v_deleted_uid)
            UNION ALL
            SELECT 1 FROM public.expenses WHERE group_id = v_grp.id AND (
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
            UNION ALL
            SELECT 1 FROM public.group_funds WHERE group_id = v_grp.id AND (
              member_targets ? v_deleted_uid::TEXT
              OR created_by_id = v_deleted_uid
              OR updated_by_id = v_deleted_uid
            )
            UNION ALL
            SELECT 1 FROM public.departed_member_write_offs WHERE group_id = v_grp.id AND affected_member_id = v_deleted_uid
          ) THEN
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

            SELECT coalesce(sum(amount), 0)
            INTO v_returns_sum
            FROM public.fund_adjustments
            WHERE group_id = v_grp.id
              AND adjustment_type = 'return'
              AND recipient_id = v_deleted_uid;

            SELECT coalesce(sum(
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
            ), 0)
            INTO v_personal_paid_sum
            FROM public.expenses
            WHERE group_id = v_grp.id;

            SELECT coalesce(sum(
              amount / NULLIF(array_length(shared_member_ids, 1), 0)::NUMERIC
            ), 0)
            INTO v_fair_share_sum
            FROM public.expenses
            WHERE group_id = v_grp.id
              AND v_deleted_uid = ANY(shared_member_ids);

            SELECT coalesce(sum(amount), 0)
            INTO v_sent_settle_sum
            FROM public.settlement_transfers
            WHERE group_id = v_grp.id AND from_member_id = v_deleted_uid;

            SELECT coalesce(sum(amount), 0)
            INTO v_recv_settle_sum
            FROM public.settlement_transfers
            WHERE group_id = v_grp.id AND to_member_id = v_deleted_uid;

            v_fund_net := round(v_contrib_sum - v_returns_sum, 2);
            v_personal_net := round(v_personal_paid_sum - v_fair_share_sum + v_sent_settle_sum - v_recv_settle_sum, 2);
            v_net_balance := round(v_fund_net + v_personal_net, 2);

            v_write_off_type := CASE
              WHEN v_net_balance < -0.5 THEN 'uncollectible_debt'
              WHEN v_net_balance > 0.5 THEN 'forfeited_credit'
              ELSE 'settled_cleanly'
            END;

            IF abs(v_net_balance) >= 0.5 OR v_contrib_sum > 0 OR v_personal_paid_sum > 0 OR v_fair_share_sum > 0 OR v_sent_settle_sum > 0 OR v_recv_settle_sum > 0 THEN
              INSERT INTO public.departed_member_write_offs (
                group_id, former_member_id, display_name, write_off_type,
                net_balance_at_departure, fund_net_at_departure, personal_net_at_departure,
                loan_write_off_amount, departure_reason, notes, departed_at
              )
              VALUES (
                v_grp.id, v_former_member_id, 'Former Member', v_write_off_type,
                v_net_balance, v_fund_net, v_personal_net,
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
            -- (covers both earlier iterations in the same lifecycle run and prior lifecycle runs)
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
                  v_alloc_amt := round(coalesce((v_alloc->>'amount')::NUMERIC, 0), 2);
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
              -- Check whether another member in this group shares the same display name.
              -- Because public.activities rows do not carry a user_id, exact-name collisions
              -- are ambiguous and left unchanged rather than anonymizing the wrong member.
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

                -- Collect other known full names in this group that contain v_trimmed_name
                -- as a standalone phrase (e.g. "Ali Reza" when departed name is "Ali"),
                -- excluding historical financial records belonging to the departing user
                -- wherever a reliable member ID exists, ordered longest-first.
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
          END IF;
        END LOOP;
      END IF;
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

REVOKE ALL ON FUNCTION
  public.process_roomsplit_account_lifecycle(BOOLEAN, DATE)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.process_roomsplit_account_lifecycle(BOOLEAN, DATE)
TO service_role;

COMMIT;
