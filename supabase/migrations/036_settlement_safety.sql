-- ============================================================================
-- Migration 036: Settlement Correctness & Concurrency Protection
-- Forward migration on top of Migrations 001-035.
-- Does NOT modify existing migration files 001-035.
--
-- Scope:
--   1. Adds private helpers in roomsplit_internal:
--        - roomsplit_internal.allocate_proportionally_bounded(JSONB, NUMERIC)
--          (exact Hamilton / largest-remainder bounded proportional integer
--           allocator matching src/utils/calculations.ts)
--        - roomsplit_internal.calculate_group_settlement_caps(UUID)
--          (exact snapshot-aware member balance, departed write-off fairness,
--           and pre-cap / remaining-share allocation matching
--           calculateGroupFinancialSummary + calculateSimplifiedSettlements)
--   2. Updates public.record_roomsplit_settlement(UUID, UUID, UUID, NUMERIC) to:
--        - Validate caller authentication & input sanity without pre-lock child reads.
--        - Acquire public.groups FOR UPDATE FIRST before reading or modifying
--          any membership, ledger, snapshot, write-off, or settlement records.
--        - Revalidate caller membership, authorization (Admin/Co-Admin or
--          receiving creditor), active debtor & creditor membership, and archive /
--          archive-cutoff state after locking.
--        - Reject zero/non-pending balances, overpayments, concurrent/duplicate
--          settlements, and transfers exceeding departed-member proportional caps.
--        - Preserve existing function signature, return shape, permissions,
--          and activity-log behavior.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. Private Helper: Bounded Largest-Remainder (Hamilton) Proportional Allocator
--    Matches allocateProportionallyBounded() in src/utils/calculations.ts.
-- ============================================================================
CREATE OR REPLACE FUNCTION roomsplit_internal.allocate_proportionally_bounded(
  p_items JSONB,
  p_target_total NUMERIC
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, roomsplit_internal
AS $$
DECLARE
  v_n INT := coalesce(pg_catalog.jsonb_array_length(p_items), 0);
  v_i INT;
  v_item JSONB;
  v_ids TEXT[] := ARRAY[]::TEXT[];
  v_max_caps NUMERIC[] := ARRAY[]::NUMERIC[];
  v_weights NUMERIC[] := ARRAY[]::NUMERIC[];
  v_allocs NUMERIC[] := ARRAY[]::NUMERIC[];
  v_fracs NUMERIC[] := ARRAY[]::NUMERIC[];
  v_max_cap NUMERIC;
  v_pos_weight NUMERIC;
  v_total_max_cap NUMERIC := 0;
  v_total_weight NUMERIC := 0;
  v_goal NUMERIC := 0;
  v_exact NUMERIC;
  v_alloc_sum NUMERIC := 0;
  v_remaining NUMERIC := 0;
  v_ranked_idxs INT[];
  v_idx INT;
  v_progress BOOLEAN;
  v_result JSONB := '{}'::jsonb;
BEGIN
  IF v_n = 0 THEN
    RETURN v_result;
  END IF;

  IF coalesce(p_target_total, 0) <= 0 THEN
    FOR v_i IN 0 .. v_n - 1 LOOP
      v_item := p_items->v_i;
      v_result := v_result || pg_catalog.jsonb_build_object(v_item->>'id', 0);
    END LOOP;
    RETURN v_result;
  END IF;

  FOR v_i IN 0 .. v_n - 1 LOOP
    v_item := p_items->v_i;
    v_ids := pg_catalog.array_append(v_ids, v_item->>'id');

    v_max_cap := greatest(
      0::NUMERIC,
      floor(coalesce((v_item->>'maxCap')::NUMERIC, 0) + 0.000000001::NUMERIC)
    );
    v_max_caps := pg_catalog.array_append(v_max_caps, v_max_cap);
    v_total_max_cap := v_total_max_cap + v_max_cap;

    v_pos_weight := CASE
      WHEN v_max_cap > 0 THEN greatest(0::NUMERIC, coalesce((v_item->>'weight')::NUMERIC, 0))
      ELSE 0::NUMERIC
    END;
    v_weights := pg_catalog.array_append(v_weights, v_pos_weight);
    v_total_weight := v_total_weight + v_pos_weight;

    v_allocs := pg_catalog.array_append(v_allocs, 0::NUMERIC);
    v_fracs := pg_catalog.array_append(v_fracs, 0::NUMERIC);
  END LOOP;

  v_goal := least(
    greatest(0::NUMERIC, floor(coalesce(p_target_total, 0) + 0.5::NUMERIC)),
    v_total_max_cap
  );

  IF v_goal <= 0 OR v_total_weight <= 0 THEN
    FOR v_i IN 1 .. v_n LOOP
      v_result := v_result || pg_catalog.jsonb_build_object(v_ids[v_i], 0);
    END LOOP;
    RETURN v_result;
  END IF;

  FOR v_i IN 1 .. v_n LOOP
    IF v_weights[v_i] > 0 THEN
      v_exact := (v_weights[v_i] / v_total_weight) * v_goal;
      v_allocs[v_i] := least(v_max_caps[v_i], floor(v_exact + 0.000000001::NUMERIC));
      v_fracs[v_i] := greatest(0::NUMERIC, v_exact - floor(v_exact + 0.000000001::NUMERIC));
      v_alloc_sum := v_alloc_sum + v_allocs[v_i];
    END IF;
  END LOOP;

  v_remaining := v_goal - v_alloc_sum;

  IF v_remaining > 0 THEN
    SELECT pg_catalog.array_agg(
      g.idx
      ORDER BY round(v_fracs[g.idx], 9) DESC, round(v_weights[g.idx], 9) DESC, g.idx ASC
    )
    INTO v_ranked_idxs
    FROM pg_catalog.generate_series(1, v_n) AS g(idx);

    FOREACH v_idx IN ARRAY v_ranked_idxs LOOP
      EXIT WHEN v_remaining <= 0;
      IF v_allocs[v_idx] < v_max_caps[v_idx] THEN
        v_allocs[v_idx] := v_allocs[v_idx] + 1;
        v_remaining := v_remaining - 1;
      END IF;
    END LOOP;

    v_progress := TRUE;
    WHILE v_remaining > 0 AND v_progress LOOP
      v_progress := FALSE;
      FOREACH v_idx IN ARRAY v_ranked_idxs LOOP
        EXIT WHEN v_remaining <= 0;
        IF v_allocs[v_idx] < v_max_caps[v_idx] THEN
          v_allocs[v_idx] := v_allocs[v_idx] + 1;
          v_remaining := v_remaining - 1;
          v_progress := TRUE;
        END IF;
      END LOOP;
    END LOOP;
  END IF;

  FOR v_i IN 1 .. v_n LOOP
    v_result := v_result || pg_catalog.jsonb_build_object(v_ids[v_i], v_allocs[v_i]);
  END LOOP;

  RETURN v_result;
END;
$$;

ALTER FUNCTION roomsplit_internal.allocate_proportionally_bounded(JSONB, NUMERIC) OWNER TO postgres;
REVOKE ALL ON FUNCTION roomsplit_internal.allocate_proportionally_bounded(JSONB, NUMERIC)
  FROM PUBLIC, anon, authenticated, service_role;

-- ============================================================================
-- 2. Private Helper: Snapshot- & Write-Off-Aware Group Settlement Caps
--    Must ONLY be invoked AFTER acquiring public.groups FOR UPDATE.
--    Mirrors calculateGroupFinancialSummary() + calculateSimplifiedSettlements()
--    in src/utils/calculations.ts.
-- ============================================================================
CREATE OR REPLACE FUNCTION roomsplit_internal.calculate_group_settlement_caps(
  p_group_id UUID
)
RETURNS TABLE (
  user_id UUID,
  raw_balance NUMERIC,
  current_balance NUMERIC,
  allocated_owed NUMERIC,
  allocated_receivable NUMERIC
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, roomsplit_internal
AS $$
DECLARE
  v_m RECORD;
  v_uids UUID[] := ARRAY[]::UUID[];
  v_raw_bals NUMERIC[] := ARRAY[]::NUMERIC[];
  v_curr_bals NUMERIC[] := ARRAY[]::NUMERIC[];
  v_base_bals NUMERIC[] := ARRAY[]::NUMERIC[];
  v_net_active_paid NUMERIC[] := ARRAY[]::NUMERIC[];
  v_alloc_owed NUMERIC[] := ARRAY[]::NUMERIC[];
  v_alloc_recv NUMERIC[] := ARRAY[]::NUMERIC[];
  v_max_curr_owed NUMERIC[] := ARRAY[]::NUMERIC[];
  v_max_curr_recv NUMERIC[] := ARRAY[]::NUMERIC[];
  v_mcount INT := 0;
  v_i INT;

  v_total_contrib NUMERIC;
  v_personal_paid NUMERIC;
  v_fair_share NUMERIC;
  v_sent_all NUMERIC;
  v_recv_all NUMERIC;
  v_sent_active NUMERIC;
  v_recv_active NUMERIC;
  v_fund_returns NUMERIC;
  v_raw_bal NUMERIC;
  v_net_paid NUMERIC;
  v_raw_base NUMERIC;
  v_curr_bal NUMERIC;
  v_base_bal NUMERIC;

  v_forfeited NUMERIC := 0;
  v_uncollectible NUMERIC := 0;
  v_sum_debtors NUMERIC := 0;
  v_sum_creditors NUMERIC := 0;
  v_target_total NUMERIC := 0;

  v_base_items JSONB := '[]'::jsonb;
  v_base_sum_debtors NUMERIC := 0;
  v_base_sum_creditors NUMERIC := 0;
  v_pre_caps JSONB;
  v_handled_from_base BOOLEAN := FALSE;
  v_rem_share NUMERIC;
  v_alloc_sum NUMERIC := 0;
  v_scale_items JSONB := '[]'::jsonb;
  v_scaled JSONB;
  v_deficit NUMERIC := 0;
  v_headroom NUMERIC := 0;
  v_headroom_items JSONB := '[]'::jsonb;
  v_top_up JSONB;
  v_fallback_items JSONB := '[]'::jsonb;
  v_alloc JSONB;
  v_uid_text TEXT;
BEGIN
  -- 1. Compute per-member balances in deterministic joined_at order
  FOR v_m IN
    SELECT gm.user_id
    FROM public.group_members gm
    WHERE gm.group_id = p_group_id
    ORDER BY gm.joined_at ASC, gm.id ASC
  LOOP
    SELECT coalesce(sum(c.confirmed_amount), 0)
    INTO v_total_contrib
    FROM public.contributions c
    WHERE c.group_id = p_group_id
      AND c.member_id = v_m.user_id;

    v_personal_paid := round(
      coalesce((
        SELECT mlos.opening_personal_payments
        FROM public.member_ledger_opening_snapshots mlos
        WHERE mlos.group_id = p_group_id
          AND mlos.member_id = v_m.user_id
      ), 0)
      + coalesce((
        SELECT sum(
          CASE
            WHEN e.personal_allocations IS NOT NULL
                 AND pg_catalog.jsonb_typeof(e.personal_allocations) = 'array'
                 AND pg_catalog.jsonb_array_length(e.personal_allocations) > 0 THEN
              coalesce((
                SELECT sum(greatest(0::NUMERIC, coalesce((elem->>'amount')::NUMERIC, 0)))
                FROM pg_catalog.jsonb_array_elements(e.personal_allocations) elem
                WHERE pg_catalog.jsonb_typeof(elem) = 'object'
                  AND lower(coalesce(elem->>'memberId', '')) = lower(v_m.user_id::TEXT)
              ), 0)
            WHEN e.personal_payer_id = v_m.user_id AND e.paid_personally > 0 THEN
              e.paid_personally
            ELSE 0
          END
        )
        FROM public.expenses e
        WHERE e.group_id = p_group_id
      ), 0),
      2
    );

    -- Preserve full unrounded NUMERIC(20,8) + live division precision into v_raw_bal
    v_fair_share :=
      coalesce((
        SELECT mlos.opening_fair_share
        FROM public.member_ledger_opening_snapshots mlos
        WHERE mlos.group_id = p_group_id
          AND mlos.member_id = v_m.user_id
      ), 0)
      + coalesce((
        SELECT sum(
          e.amount / NULLIF(pg_catalog.array_length(e.shared_member_ids, 1), 0)::NUMERIC
        )
        FROM public.expenses e
        WHERE e.group_id = p_group_id
          AND v_m.user_id = ANY(e.shared_member_ids)
      ), 0);

    v_sent_all :=
      coalesce((
        SELECT sum(p.opening_amount)
        FROM public.member_settlement_pair_opening_snapshots p
        WHERE p.group_id = p_group_id
          AND p.from_member_id = v_m.user_id
      ), 0)
      + coalesce((
        SELECT sum(st.amount)
        FROM public.settlement_transfers st
        WHERE st.group_id = p_group_id
          AND st.from_member_id = v_m.user_id
      ), 0);

    v_recv_all :=
      coalesce((
        SELECT sum(p.opening_amount)
        FROM public.member_settlement_pair_opening_snapshots p
        WHERE p.group_id = p_group_id
          AND p.to_member_id = v_m.user_id
      ), 0)
      + coalesce((
        SELECT sum(st.amount)
        FROM public.settlement_transfers st
        WHERE st.group_id = p_group_id
          AND st.to_member_id = v_m.user_id
      ), 0);

    v_sent_active :=
      coalesce((
        SELECT sum(p.opening_amount)
        FROM public.member_settlement_pair_opening_snapshots p
        WHERE p.group_id = p_group_id
          AND p.from_member_id = v_m.user_id
          AND EXISTS (
            SELECT 1 FROM public.group_members gm2
            WHERE gm2.group_id = p_group_id AND gm2.user_id = p.to_member_id
          )
      ), 0)
      + coalesce((
        SELECT sum(st.amount)
        FROM public.settlement_transfers st
        WHERE st.group_id = p_group_id
          AND st.from_member_id = v_m.user_id
          AND EXISTS (
            SELECT 1 FROM public.group_members gm2
            WHERE gm2.group_id = p_group_id AND gm2.user_id = st.to_member_id
          )
      ), 0);

    v_recv_active :=
      coalesce((
        SELECT sum(p.opening_amount)
        FROM public.member_settlement_pair_opening_snapshots p
        WHERE p.group_id = p_group_id
          AND p.to_member_id = v_m.user_id
          AND EXISTS (
            SELECT 1 FROM public.group_members gm2
            WHERE gm2.group_id = p_group_id AND gm2.user_id = p.from_member_id
          )
      ), 0)
      + coalesce((
        SELECT sum(st.amount)
        FROM public.settlement_transfers st
        WHERE st.group_id = p_group_id
          AND st.to_member_id = v_m.user_id
          AND EXISTS (
            SELECT 1 FROM public.group_members gm2
            WHERE gm2.group_id = p_group_id AND gm2.user_id = st.from_member_id
          )
      ), 0);

    v_fund_returns := round(
      coalesce((
        SELECT mlos.opening_fund_returns_received
        FROM public.member_ledger_opening_snapshots mlos
        WHERE mlos.group_id = p_group_id
          AND mlos.member_id = v_m.user_id
      ), 0)
      + coalesce((
        SELECT sum(fa.amount)
        FROM public.fund_adjustments fa
        WHERE fa.group_id = p_group_id
          AND fa.adjustment_type = 'return'
          AND fa.recipient_id = v_m.user_id
      ), 0),
      2
    );

    v_raw_bal :=
      v_total_contrib + v_personal_paid - v_fair_share + v_sent_all - v_recv_all - v_fund_returns;
    v_net_paid := v_sent_active - v_recv_active;
    v_raw_base := v_raw_bal - v_net_paid;

    -- Match JS Math.abs(x) < 0.5 ? 0 : Math.round(x) identically via floor(x + 0.5)
    v_curr_bal := CASE
      WHEN abs(v_raw_bal) < 0.5 THEN 0::NUMERIC
      ELSE floor(v_raw_bal + 0.5::NUMERIC)
    END;
    v_base_bal := CASE
      WHEN abs(v_raw_base) < 0.5 THEN 0::NUMERIC
      ELSE floor(v_raw_base + 0.5::NUMERIC)
    END;

    v_mcount := v_mcount + 1;
    v_uids := pg_catalog.array_append(v_uids, v_m.user_id);
    v_raw_bals := pg_catalog.array_append(v_raw_bals, v_raw_bal);
    v_curr_bals := pg_catalog.array_append(v_curr_bals, v_curr_bal);
    v_base_bals := pg_catalog.array_append(v_base_bals, v_base_bal);
    v_net_active_paid := pg_catalog.array_append(v_net_active_paid, v_net_paid);
    v_alloc_owed := pg_catalog.array_append(
      v_alloc_owed,
      CASE WHEN v_curr_bal < -0.5 THEN abs(v_curr_bal) ELSE 0::NUMERIC END
    );
    v_alloc_recv := pg_catalog.array_append(
      v_alloc_recv,
      CASE WHEN v_curr_bal > 0.5 THEN v_curr_bal ELSE 0::NUMERIC END
    );
    v_max_curr_owed := pg_catalog.array_append(
      v_max_curr_owed,
      CASE WHEN v_curr_bal < -0.5 THEN abs(v_curr_bal) ELSE 0::NUMERIC END
    );
    v_max_curr_recv := pg_catalog.array_append(
      v_max_curr_recv,
      CASE WHEN v_curr_bal > 0.5 THEN v_curr_bal ELSE 0::NUMERIC END
    );

    IF v_curr_bal < -0.5 THEN
      v_sum_debtors := v_sum_debtors + abs(v_curr_bal);
    ELSIF v_curr_bal > 0.5 THEN
      v_sum_creditors := v_sum_creditors + v_curr_bal;
    END IF;
  END LOOP;

  IF v_mcount = 0 THEN
    RETURN;
  END IF;

  -- 2. Departed-member write-off totals
  SELECT round(coalesce(sum(abs(coalesce(w.net_balance_at_departure, 0))), 0), 2)
  INTO v_uncollectible
  FROM public.departed_member_write_offs w
  WHERE w.group_id = p_group_id
    AND w.write_off_type = 'uncollectible_debt';

  SELECT round(coalesce(sum(greatest(0, coalesce(w.net_balance_at_departure, 0))), 0), 2)
  INTO v_forfeited
  FROM public.departed_member_write_offs w
  WHERE w.group_id = p_group_id
    AND w.write_off_type = 'forfeited_credit';

  -- 3. Align debtor/creditor proportional allocation with calculateSimplifiedSettlements()
  IF v_forfeited > 0.5 AND v_sum_debtors > v_sum_creditors + 0.5 AND v_sum_debtors > 0 THEN
    v_target_total := floor(v_sum_creditors + 0.5::NUMERIC);

    FOR v_i IN 1 .. v_mcount LOOP
      IF v_base_bals[v_i] < -0.5 THEN
        v_base_items := v_base_items || pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object(
            'id', v_uids[v_i]::TEXT,
            'weight', abs(v_base_bals[v_i]),
            'maxCap', abs(v_base_bals[v_i])
          )
        );
        v_base_sum_debtors := v_base_sum_debtors + abs(v_base_bals[v_i]);
      ELSIF v_base_bals[v_i] > 0.5 THEN
        v_base_sum_creditors := v_base_sum_creditors + v_base_bals[v_i];
      END IF;
    END LOOP;

    IF v_base_sum_debtors > v_base_sum_creditors + 0.5
       AND v_base_sum_debtors > 0
       AND v_base_sum_creditors > 0.5 THEN
      v_pre_caps := roomsplit_internal.allocate_proportionally_bounded(
        v_base_items,
        floor(v_base_sum_creditors + 0.5::NUMERIC)
      );

      FOR v_i IN 1 .. v_mcount LOOP
        IF v_curr_bals[v_i] < -0.5 THEN
          v_uid_text := v_uids[v_i]::TEXT;
          IF v_pre_caps ? v_uid_text THEN
            v_rem_share := greatest(
              0::NUMERIC,
              round((v_pre_caps->>v_uid_text)::NUMERIC - v_net_active_paid[v_i], 2)
            );
            v_alloc_owed[v_i] := least(v_alloc_owed[v_i], v_rem_share);
          END IF;
          v_alloc_sum := v_alloc_sum + v_alloc_owed[v_i];
        END IF;
      END LOOP;

      IF v_alloc_sum > v_target_total + 0.5 THEN
        FOR v_i IN 1 .. v_mcount LOOP
          IF v_curr_bals[v_i] < -0.5 THEN
            v_scale_items := v_scale_items || pg_catalog.jsonb_build_array(
              pg_catalog.jsonb_build_object(
                'id', v_uids[v_i]::TEXT,
                'weight', v_alloc_owed[v_i],
                'maxCap', v_alloc_owed[v_i]
              )
            );
          END IF;
        END LOOP;
        v_scaled := roomsplit_internal.allocate_proportionally_bounded(v_scale_items, v_target_total);
        FOR v_i IN 1 .. v_mcount LOOP
          IF v_curr_bals[v_i] < -0.5 THEN
            v_alloc_owed[v_i] := coalesce((v_scaled->>(v_uids[v_i]::TEXT))::NUMERIC, 0);
          END IF;
        END LOOP;
      ELSIF v_alloc_sum < v_target_total - 0.5 THEN
        v_deficit := floor((v_target_total - v_alloc_sum) + 0.5::NUMERIC);
        FOR v_i IN 1 .. v_mcount LOOP
          IF v_curr_bals[v_i] < -0.5 THEN
            v_headroom := greatest(0::NUMERIC, v_max_curr_owed[v_i] - v_alloc_owed[v_i]);
            v_headroom_items := v_headroom_items || pg_catalog.jsonb_build_array(
              pg_catalog.jsonb_build_object(
                'id', v_uids[v_i]::TEXT,
                'weight', v_headroom,
                'maxCap', v_headroom
              )
            );
          END IF;
        END LOOP;
        v_top_up := roomsplit_internal.allocate_proportionally_bounded(v_headroom_items, v_deficit);
        FOR v_i IN 1 .. v_mcount LOOP
          IF v_curr_bals[v_i] < -0.5 THEN
            v_alloc_owed[v_i] := least(
              v_max_curr_owed[v_i],
              v_alloc_owed[v_i] + coalesce((v_top_up->>(v_uids[v_i]::TEXT))::NUMERIC, 0)
            );
          END IF;
        END LOOP;
      END IF;

      v_handled_from_base := TRUE;
    END IF;

    IF NOT v_handled_from_base THEN
      FOR v_i IN 1 .. v_mcount LOOP
        IF v_curr_bals[v_i] < -0.5 THEN
          v_fallback_items := v_fallback_items || pg_catalog.jsonb_build_array(
            pg_catalog.jsonb_build_object(
              'id', v_uids[v_i]::TEXT,
              'weight', v_alloc_owed[v_i],
              'maxCap', v_alloc_owed[v_i]
            )
          );
        END IF;
      END LOOP;
      v_alloc := roomsplit_internal.allocate_proportionally_bounded(v_fallback_items, v_target_total);
      FOR v_i IN 1 .. v_mcount LOOP
        IF v_curr_bals[v_i] < -0.5 THEN
          v_alloc_owed[v_i] := coalesce((v_alloc->>(v_uids[v_i]::TEXT))::NUMERIC, 0);
        END IF;
      END LOOP;
    END IF;

  ELSIF v_uncollectible > 0.5 AND v_sum_creditors > v_sum_debtors + 0.5 AND v_sum_creditors > 0 THEN
    v_target_total := floor(v_sum_debtors + 0.5::NUMERIC);

    FOR v_i IN 1 .. v_mcount LOOP
      IF v_base_bals[v_i] > 0.5 THEN
        v_base_items := v_base_items || pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object(
            'id', v_uids[v_i]::TEXT,
            'weight', v_base_bals[v_i],
            'maxCap', v_base_bals[v_i]
          )
        );
        v_base_sum_creditors := v_base_sum_creditors + v_base_bals[v_i];
      ELSIF v_base_bals[v_i] < -0.5 THEN
        v_base_sum_debtors := v_base_sum_debtors + abs(v_base_bals[v_i]);
      END IF;
    END LOOP;

    IF v_base_sum_creditors > v_base_sum_debtors + 0.5
       AND v_base_sum_creditors > 0
       AND v_base_sum_debtors > 0.5 THEN
      v_pre_caps := roomsplit_internal.allocate_proportionally_bounded(
        v_base_items,
        floor(v_base_sum_debtors + 0.5::NUMERIC)
      );

      FOR v_i IN 1 .. v_mcount LOOP
        IF v_curr_bals[v_i] > 0.5 THEN
          v_uid_text := v_uids[v_i]::TEXT;
          IF v_pre_caps ? v_uid_text THEN
            v_rem_share := greatest(
              0::NUMERIC,
              round((v_pre_caps->>v_uid_text)::NUMERIC - (-v_net_active_paid[v_i]), 2)
            );
            v_alloc_recv[v_i] := least(v_alloc_recv[v_i], v_rem_share);
          END IF;
          v_alloc_sum := v_alloc_sum + v_alloc_recv[v_i];
        END IF;
      END LOOP;

      IF v_alloc_sum > v_target_total + 0.5 THEN
        FOR v_i IN 1 .. v_mcount LOOP
          IF v_curr_bals[v_i] > 0.5 THEN
            v_scale_items := v_scale_items || pg_catalog.jsonb_build_array(
              pg_catalog.jsonb_build_object(
                'id', v_uids[v_i]::TEXT,
                'weight', v_alloc_recv[v_i],
                'maxCap', v_alloc_recv[v_i]
              )
            );
          END IF;
        END LOOP;
        v_scaled := roomsplit_internal.allocate_proportionally_bounded(v_scale_items, v_target_total);
        FOR v_i IN 1 .. v_mcount LOOP
          IF v_curr_bals[v_i] > 0.5 THEN
            v_alloc_recv[v_i] := coalesce((v_scaled->>(v_uids[v_i]::TEXT))::NUMERIC, 0);
          END IF;
        END LOOP;
      ELSIF v_alloc_sum < v_target_total - 0.5 THEN
        v_deficit := floor((v_target_total - v_alloc_sum) + 0.5::NUMERIC);
        FOR v_i IN 1 .. v_mcount LOOP
          IF v_curr_bals[v_i] > 0.5 THEN
            v_headroom := greatest(0::NUMERIC, v_max_curr_recv[v_i] - v_alloc_recv[v_i]);
            v_headroom_items := v_headroom_items || pg_catalog.jsonb_build_array(
              pg_catalog.jsonb_build_object(
                'id', v_uids[v_i]::TEXT,
                'weight', v_headroom,
                'maxCap', v_headroom
              )
            );
          END IF;
        END LOOP;
        v_top_up := roomsplit_internal.allocate_proportionally_bounded(v_headroom_items, v_deficit);
        FOR v_i IN 1 .. v_mcount LOOP
          IF v_curr_bals[v_i] > 0.5 THEN
            v_alloc_recv[v_i] := least(
              v_max_curr_recv[v_i],
              v_alloc_recv[v_i] + coalesce((v_top_up->>(v_uids[v_i]::TEXT))::NUMERIC, 0)
            );
          END IF;
        END LOOP;
      END IF;

      v_handled_from_base := TRUE;
    END IF;

    IF NOT v_handled_from_base THEN
      FOR v_i IN 1 .. v_mcount LOOP
        IF v_curr_bals[v_i] > 0.5 THEN
          v_fallback_items := v_fallback_items || pg_catalog.jsonb_build_array(
            pg_catalog.jsonb_build_object(
              'id', v_uids[v_i]::TEXT,
              'weight', v_alloc_recv[v_i],
              'maxCap', v_alloc_recv[v_i]
            )
          );
        END IF;
      END LOOP;
      v_alloc := roomsplit_internal.allocate_proportionally_bounded(v_fallback_items, v_target_total);
      FOR v_i IN 1 .. v_mcount LOOP
        IF v_curr_bals[v_i] > 0.5 THEN
          v_alloc_recv[v_i] := coalesce((v_alloc->>(v_uids[v_i]::TEXT))::NUMERIC, 0);
        END IF;
      END LOOP;
    END IF;
  END IF;

  FOR v_i IN 1 .. v_mcount LOOP
    user_id := v_uids[v_i];
    raw_balance := v_raw_bals[v_i];
    current_balance := v_curr_bals[v_i];
    allocated_owed := v_alloc_owed[v_i];
    allocated_receivable := v_alloc_recv[v_i];
    RETURN NEXT;
  END LOOP;
END;
$$;

ALTER FUNCTION roomsplit_internal.calculate_group_settlement_caps(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION roomsplit_internal.calculate_group_settlement_caps(UUID)
  FROM PUBLIC, anon, authenticated, service_role;

-- ============================================================================
-- 3. Public RPC: record_roomsplit_settlement(UUID, UUID, UUID, NUMERIC)
--    Canonical group-first lock order + post-lock membership/auth/balance/cap
--    revalidation preventing overpayments, duplicates, and concurrent races.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.record_roomsplit_settlement(
  p_group_id UUID,
  p_from_member_id UUID,
  p_to_member_id UUID,
  p_amount NUMERIC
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
  v_from public.group_members%ROWTYPE;
  v_to public.group_members%ROWTYPE;
  v_amount NUMERIC;
  v_cap RECORD;
  v_from_found BOOLEAN := FALSE;
  v_to_found BOOLEAN := FALSE;
  v_from_curr_bal NUMERIC := 0;
  v_to_curr_bal NUMERIC := 0;
  v_from_alloc_owed NUMERIC := 0;
  v_to_alloc_recv NUMERIC := 0;
  v_from_payable NUMERIC := 0;
  v_to_receivable NUMERIC := 0;
  v_max_payable NUMERIC := 0;
BEGIN
  -- Pre-lock input sanity checks ONLY (zero child-table or financial reads before FOR UPDATE)
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF p_group_id IS NULL
     OR p_from_member_id IS NULL
     OR p_to_member_id IS NULL
     OR p_from_member_id = p_to_member_id THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid settlement transfer.');
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 OR p_amount > 1000000000 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid settlement amount.');
  END IF;

  v_amount := round(p_amount, 2);
  IF v_amount <= 0 OR v_amount > 1000000000 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Invalid settlement amount.');
  END IF;

  -- Canonical lock order: acquire public.groups FOR UPDATE FIRST before reading
  -- group_members, settlement_transfers, ledger records, snapshots, or write-offs.
  SELECT *
  INTO v_group
  FROM public.groups
  WHERE id = p_group_id
  FOR UPDATE;

  IF v_group.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Group not found.');
  END IF;

  -- Revalidate authentication, archive state, membership, and authorization under lock
  v_uid := public.try_current_roomsplit_user_id();
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
  END IF;

  IF coalesce(v_group.is_archived, FALSE) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'This room is archived and settlements cannot be recorded.');
  END IF;

  IF v_group.archived_through_date IS NOT NULL AND CURRENT_DATE <= v_group.archived_through_date THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Cannot record a settlement transfer on or before the group archive cutoff (' || v_group.archived_through_date || ').'
    );
  END IF;

  IF NOT public.is_group_member(v_group.id) THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  SELECT *
  INTO v_actor
  FROM public.group_members
  WHERE group_id = v_group.id
    AND user_id = v_uid;

  IF v_actor.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Permission denied.');
  END IF;

  IF NOT (
    (
      v_actor.role IN ('main_admin', 'co_admin')
      AND public.is_group_admin_or_co_admin(v_group.id)
    )
    OR v_uid = p_to_member_id
  ) THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Only the receiving member or an Admin/Co-Admin can mark this settlement as paid.'
    );
  END IF;

  SELECT *
  INTO v_from
  FROM public.group_members
  WHERE group_id = v_group.id
    AND user_id = p_from_member_id;

  IF v_from.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Member not found in this group.');
  END IF;

  SELECT *
  INTO v_to
  FROM public.group_members
  WHERE group_id = v_group.id
    AND user_id = p_to_member_id;

  IF v_to.id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Member not found in this group.');
  END IF;

  -- Compute settlement balances & departed write-off proportional caps under lock (single scan)
  FOR v_cap IN
    SELECT c.user_id, c.current_balance, c.allocated_owed, c.allocated_receivable
    FROM roomsplit_internal.calculate_group_settlement_caps(v_group.id) c
    WHERE c.user_id IN (v_from.user_id, v_to.user_id)
  LOOP
    IF v_cap.user_id = v_from.user_id THEN
      v_from_found := TRUE;
      v_from_curr_bal := v_cap.current_balance;
      v_from_alloc_owed := v_cap.allocated_owed;
    END IF;
    IF v_cap.user_id = v_to.user_id THEN
      v_to_found := TRUE;
      v_to_curr_bal := v_cap.current_balance;
      v_to_alloc_recv := v_cap.allocated_receivable;
    END IF;
  END LOOP;

  IF NOT v_from_found
     OR NOT v_to_found
     OR v_from_curr_bal >= -0.5
     OR v_to_curr_bal <= 0.5 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'No pending settlement balance exists between these members.');
  END IF;

  v_from_payable := CASE
    WHEN round(v_from_alloc_owed, 2) < 0.5 THEN 0::NUMERIC
    ELSE least(abs(v_from_curr_bal), floor(v_from_alloc_owed + 0.5::NUMERIC))
  END;

  v_to_receivable := CASE
    WHEN round(v_to_alloc_recv, 2) < 0.5 THEN 0::NUMERIC
    ELSE least(v_to_curr_bal, floor(v_to_alloc_recv + 0.5::NUMERIC))
  END;

  v_max_payable := least(v_from_payable, v_to_receivable);

  IF v_max_payable <= 0 THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'No pending settlement balance exists between these members.');
  END IF;

  IF v_amount > v_max_payable THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Settlement amount exceeds the legitimately payable balance (' || v_max_payable::TEXT || ' ' || v_group.currency || ').'
    );
  END IF;

  INSERT INTO public.settlement_transfers (
    group_id, from_member_id, to_member_id, amount, recorded_by_id
  )
  VALUES (
    v_group.id, v_from.user_id, v_to.user_id, v_amount, v_uid
  );

  INSERT INTO public.activities (
    group_id, type, title, description, amount, actor_name, target_name, activity_date
  )
  VALUES (
    v_group.id,
    'settlement',
    'Peer Group Settlement Paid',
    v_from.display_name || ' paid ' || v_amount::TEXT || ' ' || v_group.currency || ' to ' || v_to.display_name || ' to settle balance',
    v_amount,
    v_from.display_name,
    v_to.display_name,
    CURRENT_DATE::TEXT
  );

  RETURN jsonb_build_object(
    'success', TRUE,
    'message', 'Recorded ' || v_amount::TEXT || ' ' || v_group.currency || ' settlement.'
  );
END;
$$;

ALTER FUNCTION public.record_roomsplit_settlement(UUID, UUID, UUID, NUMERIC) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.record_roomsplit_settlement(UUID, UUID, UUID, NUMERIC) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_roomsplit_settlement(UUID, UUID, UUID, NUMERIC) TO authenticated;

COMMIT;
