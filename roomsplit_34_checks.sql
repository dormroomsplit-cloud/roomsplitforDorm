-- ============================================================================
-- RoomSplit Live Database Read-Only Verification Script (34 Checks)
-- Target Migrations:
--   - 019_safe_activity_description_anonymization.sql
--   - 021_financial_archive_foundation.sql
--   - 022_financial_archive_calculations.sql
--
-- Safety Guarantees:
--   - Strictly READ-ONLY: executes a single SELECT statement against live
--     PostgreSQL catalogs (pg_class, pg_attribute, pg_constraint, pg_index,
--     pg_policies, pg_proc, pg_roles) and safe catalog metadata functions.
--   - Zero INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, GRANT, REVOKE, DO,
--     or data-mutating function calls.
--   - Safe to run in Supabase SQL Editor or psql on any RoomSplit database.
--   - Does NOT assume any migration has been applied; reports PASS/FAIL with
--     exact catalog evidence for every check plus a final summary row.
-- ============================================================================

WITH
role_flags AS (
  SELECT
    EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AS has_anon,
    EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') AS has_authenticated,
    EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') AS has_service_role
),
snapshot_tables_expected(tbl_name) AS (
  VALUES
    ('group_ledger_opening_snapshots'),
    ('group_fund_opening_snapshots'),
    ('member_fund_opening_snapshots'),
    ('member_ledger_opening_snapshots'),
    ('member_settlement_pair_opening_snapshots')
),
snapshot_relids AS (
  SELECT
    e.tbl_name,
    c.oid AS relid,
    c.relrowsecurity,
    c.relacl
  FROM snapshot_tables_expected e
  LEFT JOIN pg_namespace n
    ON n.nspname = 'public'
  LEFT JOIN pg_class c
    ON c.relnamespace = n.oid
   AND c.relname = e.tbl_name
   AND c.relkind IN ('r', 'p')
),
actual_snapshot_cols AS (
  SELECT
    sr.tbl_name,
    a.attname::TEXT AS col_name,
    pg_catalog.format_type(a.atttypid, a.atttypmod) AS col_type,
    a.attnotnull AS is_not_null
  FROM snapshot_relids sr
  JOIN pg_attribute a
    ON a.attrelid = sr.relid
   AND a.attnum > 0
   AND NOT a.attisdropped
),
expected_snapshot_cols(tbl_name, col_name, expected_type, expected_not_null) AS (
  VALUES
    -- 1. group_ledger_opening_snapshots (16 columns)
    ('group_ledger_opening_snapshots', 'group_id', 'uuid', true),
    ('group_ledger_opening_snapshots', 'archived_through_date', 'date', true),
    ('group_ledger_opening_snapshots', 'opening_former_member_contributions', 'numeric(14,2)', true),
    ('group_ledger_opening_snapshots', 'opening_fund_added', 'numeric(14,2)', true),
    ('group_ledger_opening_snapshots', 'opening_fund_deducted', 'numeric(14,2)', true),
    ('group_ledger_opening_snapshots', 'opening_fund_returned', 'numeric(14,2)', true),
    ('group_ledger_opening_snapshots', 'opening_total_expenses', 'numeric(14,2)', true),
    ('group_ledger_opening_snapshots', 'opening_paid_from_fund', 'numeric(14,2)', true),
    ('group_ledger_opening_snapshots', 'opening_total_paid_personally', 'numeric(14,2)', true),
    ('group_ledger_opening_snapshots', 'opening_loan_total_issued', 'numeric(14,2)', true),
    ('group_ledger_opening_snapshots', 'opening_loan_total_repaid', 'numeric(14,2)', true),
    ('group_ledger_opening_snapshots', 'opening_loan_total_written_off_debt', 'numeric(14,2)', true),
    ('group_ledger_opening_snapshots', 'opening_loan_settled_count', 'integer', true),
    ('group_ledger_opening_snapshots', 'opening_loan_written_off_count', 'integer', true),
    ('group_ledger_opening_snapshots', 'created_at', 'timestamp with time zone', true),
    ('group_ledger_opening_snapshots', 'updated_at', 'timestamp with time zone', true),
    -- 2. group_fund_opening_snapshots (11 columns)
    ('group_fund_opening_snapshots', 'group_id', 'uuid', true),
    ('group_fund_opening_snapshots', 'fund_id', 'uuid', true),
    ('group_fund_opening_snapshots', 'archived_through_date', 'date', true),
    ('group_fund_opening_snapshots', 'opening_added', 'numeric(14,2)', true),
    ('group_fund_opening_snapshots', 'opening_member_added', 'numeric(14,2)', true),
    ('group_fund_opening_snapshots', 'opening_member_deducted', 'numeric(14,2)', true),
    ('group_fund_opening_snapshots', 'opening_deducted', 'numeric(14,2)', true),
    ('group_fund_opening_snapshots', 'opening_returned', 'numeric(14,2)', true),
    ('group_fund_opening_snapshots', 'opening_spent', 'numeric(14,2)', true),
    ('group_fund_opening_snapshots', 'created_at', 'timestamp with time zone', true),
    ('group_fund_opening_snapshots', 'updated_at', 'timestamp with time zone', true),
    -- 3. member_fund_opening_snapshots (8 columns)
    ('member_fund_opening_snapshots', 'group_id', 'uuid', true),
    ('member_fund_opening_snapshots', 'fund_id', 'uuid', true),
    ('member_fund_opening_snapshots', 'member_id', 'uuid', true),
    ('member_fund_opening_snapshots', 'archived_through_date', 'date', true),
    ('member_fund_opening_snapshots', 'opening_member_added', 'numeric(14,2)', true),
    ('member_fund_opening_snapshots', 'opening_member_deducted', 'numeric(14,2)', true),
    ('member_fund_opening_snapshots', 'created_at', 'timestamp with time zone', true),
    ('member_fund_opening_snapshots', 'updated_at', 'timestamp with time zone', true),
    -- 4. member_ledger_opening_snapshots (14 columns; fair share is numeric(20,8))
    ('member_ledger_opening_snapshots', 'group_id', 'uuid', true),
    ('member_ledger_opening_snapshots', 'member_id', 'uuid', true),
    ('member_ledger_opening_snapshots', 'archived_through_date', 'date', true),
    ('member_ledger_opening_snapshots', 'opening_personal_payments', 'numeric(14,2)', true),
    ('member_ledger_opening_snapshots', 'opening_fair_share', 'numeric(20,8)', true),
    ('member_ledger_opening_snapshots', 'opening_fund_returns_received', 'numeric(14,2)', true),
    ('member_ledger_opening_snapshots', 'opening_lent_original', 'numeric(14,2)', true),
    ('member_ledger_opening_snapshots', 'opening_lent_repaid', 'numeric(14,2)', true),
    ('member_ledger_opening_snapshots', 'opening_lent_written_off', 'numeric(14,2)', true),
    ('member_ledger_opening_snapshots', 'opening_borrowed_original', 'numeric(14,2)', true),
    ('member_ledger_opening_snapshots', 'opening_borrowed_repaid', 'numeric(14,2)', true),
    ('member_ledger_opening_snapshots', 'opening_borrowed_written_off', 'numeric(14,2)', true),
    ('member_ledger_opening_snapshots', 'created_at', 'timestamp with time zone', true),
    ('member_ledger_opening_snapshots', 'updated_at', 'timestamp with time zone', true),
    -- 5. member_settlement_pair_opening_snapshots (7 columns)
    ('member_settlement_pair_opening_snapshots', 'group_id', 'uuid', true),
    ('member_settlement_pair_opening_snapshots', 'from_member_id', 'uuid', true),
    ('member_settlement_pair_opening_snapshots', 'to_member_id', 'uuid', true),
    ('member_settlement_pair_opening_snapshots', 'archived_through_date', 'date', true),
    ('member_settlement_pair_opening_snapshots', 'opening_amount', 'numeric(14,2)', true),
    ('member_settlement_pair_opening_snapshots', 'created_at', 'timestamp with time zone', true),
    ('member_settlement_pair_opening_snapshots', 'updated_at', 'timestamp with time zone', true)
),
snapshot_col_diffs AS (
  SELECT
    coalesce(e.tbl_name, a.tbl_name) AS tbl_name,
    coalesce(e.col_name, a.col_name) AS col_name,
    CASE
      WHEN sr.relid IS NULL THEN 'table_missing'
      WHEN a.col_name IS NULL THEN format('missing_column(expected %s NOT NULL=%s)', e.expected_type, e.expected_not_null)
      WHEN e.col_name IS NULL THEN format('unexpected_column(actual %s NOT NULL=%s)', a.col_type, a.is_not_null)
      WHEN a.col_type IS DISTINCT FROM e.expected_type OR a.is_not_null IS DISTINCT FROM e.expected_not_null THEN
        format('type_or_null_mismatch(expected=%s/NN=%s, actual=%s/NN=%s)', e.expected_type, e.expected_not_null, a.col_type, a.is_not_null)
      ELSE 'ok'
    END AS issue
  FROM expected_snapshot_cols e
  FULL OUTER JOIN actual_snapshot_cols a
    ON a.tbl_name = e.tbl_name
   AND a.col_name = e.col_name
  JOIN snapshot_relids sr
    ON sr.tbl_name = coalesce(e.tbl_name, a.tbl_name)
),
pk_actual AS (
  SELECT
    sr.tbl_name,
    sr.relid,
    c.conname,
    (
      SELECT array_agg(att.attname::TEXT ORDER BY u.ord)
      FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
      JOIN pg_attribute att
        ON att.attrelid = c.conrelid
       AND att.attnum = u.attnum
    ) AS pk_cols
  FROM snapshot_relids sr
  LEFT JOIN pg_constraint c
    ON c.conrelid = sr.relid
   AND c.contype = 'p'
   AND c.convalidated
),
fk_actual AS (
  SELECT
    sr.tbl_name,
    c.conname,
    rn.nspname || '.' || rc.relname AS ref_table,
    c.confdeltype,
    (
      SELECT array_agg(att.attname::TEXT ORDER BY u.ord)
      FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
      JOIN pg_attribute att
        ON att.attrelid = c.conrelid
       AND att.attnum = u.attnum
    ) AS local_cols,
    (
      SELECT array_agg(att.attname::TEXT ORDER BY u.ord)
      FROM unnest(c.confkey) WITH ORDINALITY AS u(attnum, ord)
      JOIN pg_attribute att
        ON att.attrelid = c.confrelid
       AND att.attnum = u.attnum
    ) AS ref_cols
  FROM snapshot_relids sr
  JOIN pg_constraint c
    ON c.conrelid = sr.relid
   AND c.contype = 'f'
   AND c.convalidated
  JOIN pg_class rc
    ON rc.oid = c.confrelid
  JOIN pg_namespace rn
    ON rn.oid = rc.relnamespace
),
check_actual AS (
  SELECT
    sr.tbl_name,
    c.conname,
    pg_get_constraintdef(c.oid) AS condef,
    (
      pg_get_constraintdef(c.oid) ~* '^CHECK\s*\(\s*\(?\s*[a-z_][a-z0-9_]*\s*>=\s*(\(\s*0(\.0+)?\s*\)(::numeric)?|0(\.0+)?(::numeric)?)\s*\)?\s*\)$'
    ) AS is_non_neg_check,
    (
      sr.tbl_name = 'member_settlement_pair_opening_snapshots'
      AND pg_get_constraintdef(c.oid) ~* '^CHECK\s*\(\s*\(?\s*(from_member_id\s*<>\s*to_member_id|to_member_id\s*<>\s*from_member_id)\s*\)?\s*\)$'
    ) AS is_no_self_pair_check
  FROM snapshot_relids sr
  JOIN pg_constraint c
    ON c.conrelid = sr.relid
   AND c.contype = 'c'
   AND c.convalidated
),
idx_actual AS (
  SELECT
    sr.tbl_name,
    ic.relname AS index_name,
    i.indisvalid,
    i.indisready,
    i.indpred IS NOT NULL AS is_partial,
    (
      SELECT array_agg(att.attname::TEXT ORDER BY u.ord)
      FROM unnest(i.indkey::SMALLINT[]) WITH ORDINALITY AS u(attnum, ord)
      JOIN pg_attribute att
        ON att.attrelid = i.indrelid
       AND att.attnum = u.attnum
      WHERE u.ord <= i.indnkeyatts
    ) AS idx_cols
  FROM snapshot_relids sr
  JOIN pg_index i
    ON i.indrelid = sr.relid
  JOIN pg_class ic
    ON ic.oid = i.indexrelid
),
rpc_candidates AS (
  SELECT
    p.oid,
    n.nspname::TEXT AS schema_name,
    p.proname::TEXT AS proname,
    pg_get_function_identity_arguments(p.oid) AS identity_args,
    -- Normalize 0-based oidvector (proargtypes) into a standard 1-based OID[]
    -- so array_eq (= ARRAY[...]) matches reliably without lower-bound mismatch.
    coalesce(
      (
        SELECT array_agg(u.arg_oid ORDER BY u.ord)
        FROM unnest(p.proargtypes) WITH ORDINALITY AS u(arg_oid, ord)
      ),
      ARRAY[]::OID[]
    ) AS arg_oids,
    p.prorettype AS ret_type_oid,
    pg_catalog.format_type(p.prorettype, NULL) AS ret_type,
    p.provolatile::TEXT AS provolatile,
    p.prosecdef,
    p.proconfig,
    p.proacl,
    pg_get_functiondef(p.oid) AS fn_def
  FROM pg_proc p
  JOIN pg_namespace n
    ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.prokind = 'f'
    AND p.proname IN (
      'get_roomsplit_available_fund',
      'get_roomsplit_single_fund_balance',
      'manage_roomsplit_member_fund',
      'process_roomsplit_account_lifecycle',
      'create_roomsplit_fund_adjustment',
      'create_roomsplit_expense',
      'update_roomsplit_expense'
    )
),
rpc_target_avail AS (
  SELECT *
  FROM rpc_candidates
  WHERE schema_name = 'public'
    AND proname = 'get_roomsplit_available_fund'
    AND arg_oids = ARRAY['uuid'::regtype::oid]
),
rpc_target_single AS (
  SELECT *
  FROM rpc_candidates
  WHERE schema_name = 'public'
    AND proname = 'get_roomsplit_single_fund_balance'
    AND arg_oids = ARRAY['uuid'::regtype::oid, 'uuid'::regtype::oid]
),
rpc_target_member_fund AS (
  SELECT *
  FROM rpc_candidates
  WHERE schema_name = 'public'
    AND proname = 'manage_roomsplit_member_fund'
    AND arg_oids = ARRAY[
      'uuid'::regtype::oid,
      'uuid'::regtype::oid,
      'uuid'::regtype::oid,
      'text'::regtype::oid,
      'numeric'::regtype::oid,
      'text'::regtype::oid,
      'date'::regtype::oid
    ]
),
rpc_target_create_fund_adj AS (
  SELECT *
  FROM rpc_candidates
  WHERE schema_name = 'public'
    AND proname = 'create_roomsplit_fund_adjustment'
    AND arg_oids = ARRAY[
      'uuid'::regtype::oid,
      'text'::regtype::oid,
      'numeric'::regtype::oid,
      'text'::regtype::oid,
      'uuid'::regtype::oid,
      'date'::regtype::oid,
      'uuid'::regtype::oid
    ]
),
rpc_target_create_expense AS (
  SELECT *
  FROM rpc_candidates
  WHERE schema_name = 'public'
    AND proname = 'create_roomsplit_expense'
    AND arg_oids = ARRAY[
      'uuid'::regtype::oid,
      'numeric'::regtype::oid,
      'text'::regtype::oid,
      'date'::regtype::oid,
      'uuid[]'::regtype::oid,
      'text'::regtype::oid,
      'numeric'::regtype::oid,
      'uuid'::regtype::oid,
      'numeric'::regtype::oid,
      'uuid'::regtype::oid,
      'jsonb'::regtype::oid,
      'uuid'::regtype::oid
    ]
),
rpc_target_update_expense AS (
  SELECT *
  FROM rpc_candidates
  WHERE schema_name = 'public'
    AND proname = 'update_roomsplit_expense'
    AND arg_oids = ARRAY[
      'uuid'::regtype::oid,
      'numeric'::regtype::oid,
      'text'::regtype::oid,
      'date'::regtype::oid,
      'uuid[]'::regtype::oid,
      'text'::regtype::oid,
      'numeric'::regtype::oid,
      'uuid'::regtype::oid,
      'numeric'::regtype::oid,
      'uuid'::regtype::oid,
      'jsonb'::regtype::oid,
      'uuid'::regtype::oid
    ]
),
rpc_target_lifecycle AS (
  SELECT *
  FROM rpc_candidates
  WHERE schema_name = 'public'
    AND proname = 'process_roomsplit_account_lifecycle'
    AND arg_oids = ARRAY['boolean'::regtype::oid, 'date'::regtype::oid]
),
checks AS (
  -- ==========================================================================
  -- Check 1: public.groups.archived_through_date column & type
  -- ==========================================================================
  SELECT
    1 AS check_no,
    'Foundation Prerequisites' AS category,
    'public.groups.archived_through_date exists as nullable DATE' AS description,
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid
        WHERE n.nspname = 'public'
          AND c.relname = 'groups'
          AND a.attname = 'archived_through_date'
          AND NOT a.attisdropped
          AND pg_catalog.format_type(a.atttypid, a.atttypmod) = 'date'
          AND NOT a.attnotnull
      ) THEN 'PASS'
      ELSE 'FAIL'
    END AS status,
    coalesce((
      SELECT format('column=%s, type=%s, not_null=%s', a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull)
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname = 'public'
        AND c.relname = 'groups'
        AND a.attname = 'archived_through_date'
        AND NOT a.attisdropped
    ), 'public.groups.archived_through_date NOT FOUND') AS evidence

  UNION ALL

  -- ==========================================================================
  -- Check 2: idx_groups_archived_through_date partial index on public.groups
  -- ==========================================================================
  SELECT
    2,
    'Foundation Prerequisites',
    'Valid partial index idx_groups_archived_through_date on public.groups(archived_through_date) WHERE archived_through_date IS NOT NULL',
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM pg_class tc
        JOIN pg_namespace tn ON tn.oid = tc.relnamespace
        JOIN pg_index i ON i.indrelid = tc.oid
        JOIN pg_class ic ON ic.oid = i.indexrelid
        JOIN pg_attribute a ON a.attrelid = tc.oid AND a.attnum = i.indkey[0]
        WHERE tn.nspname = 'public'
          AND tc.relname = 'groups'
          AND ic.relname = 'idx_groups_archived_through_date'
          AND i.indisvalid
          AND i.indisready
          AND i.indnkeyatts = 1
          AND a.attname = 'archived_through_date'
          AND coalesce(pg_get_expr(i.indpred, i.indrelid), '') ~* 'archived_through_date\s+is\s+not\s+null'
      ) THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(
        format('%s(valid=%s, ready=%s, pred=%s)', ic.relname, i.indisvalid, i.indisready, coalesce(pg_get_expr(i.indpred, i.indrelid), '<none>')),
        '; '
      )
      FROM pg_class tc
      JOIN pg_namespace tn ON tn.oid = tc.relnamespace
      JOIN pg_index i ON i.indrelid = tc.oid
      JOIN pg_class ic ON ic.oid = i.indexrelid
      WHERE tn.nspname = 'public'
        AND tc.relname = 'groups'
        AND ic.relname = 'idx_groups_archived_through_date'
    ), 'Index idx_groups_archived_through_date NOT FOUND on public.groups')

  UNION ALL

  -- ==========================================================================
  -- Check 3: public.group_funds has valid non-partial unique key on (group_id, id)
  -- ==========================================================================
  SELECT
    3,
    'Foundation Prerequisites',
    'public.group_funds has valid, immediate, non-partial unique key on (group_id, id)',
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM pg_class tc
        JOIN pg_namespace tn ON tn.oid = tc.relnamespace
        JOIN pg_index i ON i.indrelid = tc.oid
        JOIN pg_attribute a1 ON a1.attrelid = tc.oid AND a1.attnum = i.indkey[0]
        JOIN pg_attribute a2 ON a2.attrelid = tc.oid AND a2.attnum = i.indkey[1]
        WHERE tn.nspname = 'public'
          AND tc.relname = 'group_funds'
          AND i.indisunique
          AND i.indisvalid
          AND i.indisready
          AND i.indimmediate
          AND i.indpred IS NULL
          AND i.indexprs IS NULL
          AND i.indnkeyatts = 2
          AND a1.attname = 'group_id'
          AND a2.attname = 'id'
      ) THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(
        format('%s(unique=%s, valid=%s, cols=%s)', ic.relname, i.indisunique, i.indisvalid, (
          SELECT string_agg(att.attname::TEXT, ',' ORDER BY u.ord)
          FROM unnest(i.indkey::SMALLINT[]) WITH ORDINALITY AS u(attnum, ord)
          JOIN pg_attribute att ON att.attrelid = tc.oid AND att.attnum = u.attnum
          WHERE u.ord <= i.indnkeyatts
        )),
        '; '
      )
      FROM pg_class tc
      JOIN pg_namespace tn ON tn.oid = tc.relnamespace
      JOIN pg_index i ON i.indrelid = tc.oid
      JOIN pg_class ic ON ic.oid = i.indexrelid
      WHERE tn.nspname = 'public'
        AND tc.relname = 'group_funds'
        AND i.indisunique
    ), 'No unique indexes/constraints found on public.group_funds')

  UNION ALL

  -- ==========================================================================
  -- Checks 4-8: Five Snapshot Tables — Existence, Columns & Exact Data Types
  -- ==========================================================================
  SELECT
    4,
    'Snapshot Schemas',
    'public.group_ledger_opening_snapshots exists with all 16 exact columns/types/NOT NULL',
    CASE
      WHEN EXISTS (SELECT 1 FROM snapshot_relids WHERE tbl_name = 'group_ledger_opening_snapshots' AND relid IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM snapshot_col_diffs WHERE tbl_name = 'group_ledger_opening_snapshots' AND issue <> 'ok')
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(col_name || ': ' || issue, '; ' ORDER BY col_name)
      FROM snapshot_col_diffs
      WHERE tbl_name = 'group_ledger_opening_snapshots' AND issue <> 'ok'
    ), 'All 16 columns match expected types and NOT NULL constraints')

  UNION ALL

  SELECT
    5,
    'Snapshot Schemas',
    'public.group_fund_opening_snapshots exists with all 11 exact columns/types/NOT NULL',
    CASE
      WHEN EXISTS (SELECT 1 FROM snapshot_relids WHERE tbl_name = 'group_fund_opening_snapshots' AND relid IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM snapshot_col_diffs WHERE tbl_name = 'group_fund_opening_snapshots' AND issue <> 'ok')
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(col_name || ': ' || issue, '; ' ORDER BY col_name)
      FROM snapshot_col_diffs
      WHERE tbl_name = 'group_fund_opening_snapshots' AND issue <> 'ok'
    ), 'All 11 columns match expected types and NOT NULL constraints')

  UNION ALL

  SELECT
    6,
    'Snapshot Schemas',
    'public.member_fund_opening_snapshots exists with all 8 exact columns/types/NOT NULL',
    CASE
      WHEN EXISTS (SELECT 1 FROM snapshot_relids WHERE tbl_name = 'member_fund_opening_snapshots' AND relid IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM snapshot_col_diffs WHERE tbl_name = 'member_fund_opening_snapshots' AND issue <> 'ok')
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(col_name || ': ' || issue, '; ' ORDER BY col_name)
      FROM snapshot_col_diffs
      WHERE tbl_name = 'member_fund_opening_snapshots' AND issue <> 'ok'
    ), 'All 8 columns match expected types and NOT NULL constraints')

  UNION ALL

  SELECT
    7,
    'Snapshot Schemas',
    'public.member_ledger_opening_snapshots exists with all 14 exact columns/types/NOT NULL (opening_fair_share numeric(20,8))',
    CASE
      WHEN EXISTS (SELECT 1 FROM snapshot_relids WHERE tbl_name = 'member_ledger_opening_snapshots' AND relid IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM snapshot_col_diffs WHERE tbl_name = 'member_ledger_opening_snapshots' AND issue <> 'ok')
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(col_name || ': ' || issue, '; ' ORDER BY col_name)
      FROM snapshot_col_diffs
      WHERE tbl_name = 'member_ledger_opening_snapshots' AND issue <> 'ok'
    ), 'All 14 columns match expected types (including opening_fair_share numeric(20,8)) and NOT NULL constraints')

  UNION ALL

  SELECT
    8,
    'Snapshot Schemas',
    'public.member_settlement_pair_opening_snapshots exists with all 7 exact columns/types/NOT NULL',
    CASE
      WHEN EXISTS (SELECT 1 FROM snapshot_relids WHERE tbl_name = 'member_settlement_pair_opening_snapshots' AND relid IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM snapshot_col_diffs WHERE tbl_name = 'member_settlement_pair_opening_snapshots' AND issue <> 'ok')
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(col_name || ': ' || issue, '; ' ORDER BY col_name)
      FROM snapshot_col_diffs
      WHERE tbl_name = 'member_settlement_pair_opening_snapshots' AND issue <> 'ok'
    ), 'All 7 columns match expected types and NOT NULL constraints')

  UNION ALL

  -- ==========================================================================
  -- Checks 9-14: Primary Keys, Foreign Keys, Checks & Supporting Indexes
  -- ==========================================================================
  SELECT
    9,
    'Constraints & Indexes',
    'All 5 snapshot tables have exact expected Primary Keys',
    CASE
      WHEN (SELECT count(*) FROM snapshot_relids WHERE relid IS NOT NULL) = 5
       AND EXISTS (SELECT 1 FROM pk_actual WHERE tbl_name = 'group_ledger_opening_snapshots' AND pk_cols = ARRAY['group_id'])
       AND EXISTS (SELECT 1 FROM pk_actual WHERE tbl_name = 'group_fund_opening_snapshots' AND pk_cols = ARRAY['group_id', 'fund_id'])
       AND EXISTS (SELECT 1 FROM pk_actual WHERE tbl_name = 'member_fund_opening_snapshots' AND pk_cols = ARRAY['group_id', 'fund_id', 'member_id'])
       AND EXISTS (SELECT 1 FROM pk_actual WHERE tbl_name = 'member_ledger_opening_snapshots' AND pk_cols = ARRAY['group_id', 'member_id'])
       AND EXISTS (SELECT 1 FROM pk_actual WHERE tbl_name = 'member_settlement_pair_opening_snapshots' AND pk_cols = ARRAY['group_id', 'from_member_id', 'to_member_id'])
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(format('%s(pk=%s)', tbl_name, coalesce(array_to_string(pk_cols, ','), '<MISSING>')), '; ' ORDER BY tbl_name)
      FROM pk_actual
    ), 'Snapshot tables missing')

  UNION ALL

  SELECT
    10,
    'Constraints & Indexes',
    'All 5 snapshot tables have FK group_id -> public.groups(id) ON DELETE CASCADE',
    CASE
      WHEN (
        SELECT count(DISTINCT f.tbl_name)
        FROM fk_actual f
        WHERE f.ref_table = 'public.groups'
          AND f.confdeltype = 'c'
          AND f.local_cols = ARRAY['group_id']
          AND f.ref_cols = ARRAY['id']
      ) = 5 THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(
        format('%s: %s', sr.tbl_name, coalesce((
          SELECT string_agg(format('%s->%s(%s, del=%s)', f.conname, f.ref_table, array_to_string(f.local_cols, ','), f.confdeltype), ', ')
          FROM fk_actual f
          WHERE f.tbl_name = sr.tbl_name AND f.ref_table = 'public.groups'
        ), '<NO groups FK>')),
        '; ' ORDER BY sr.tbl_name
      )
      FROM snapshot_relids sr
    ), 'No snapshot tables found')

  UNION ALL

  SELECT
    11,
    'Constraints & Indexes',
    'group_fund_opening_snapshots and member_fund_opening_snapshots have composite FK (group_id, fund_id) -> public.group_funds(group_id, id) ON DELETE RESTRICT',
    CASE
      WHEN EXISTS (
        SELECT 1 FROM fk_actual
        WHERE tbl_name = 'group_fund_opening_snapshots'
          AND ref_table = 'public.group_funds'
          AND confdeltype = 'r'
          AND local_cols = ARRAY['group_id', 'fund_id']
          AND ref_cols = ARRAY['group_id', 'id']
      ) AND EXISTS (
        SELECT 1 FROM fk_actual
        WHERE tbl_name = 'member_fund_opening_snapshots'
          AND ref_table = 'public.group_funds'
          AND confdeltype = 'r'
          AND local_cols = ARRAY['group_id', 'fund_id']
          AND ref_cols = ARRAY['group_id', 'id']
      ) THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(format('%s.%s -> %s (%s->%s, del=%s)', tbl_name, conname, ref_table, array_to_string(local_cols, ','), array_to_string(ref_cols, ','), confdeltype), '; ')
      FROM fk_actual
      WHERE tbl_name IN ('group_fund_opening_snapshots', 'member_fund_opening_snapshots')
        AND ref_table = 'public.group_funds'
    ), 'Composite group_funds FKs NOT FOUND')

  UNION ALL

  SELECT
    12,
    'Constraints & Indexes',
    'Member snapshot tables have NO FKs to profiles, group_members, or auth.users (preserves Former Member UUIDs)',
    CASE
      WHEN (SELECT count(*) FROM snapshot_relids WHERE relid IS NOT NULL) = 5
       AND NOT EXISTS (
        SELECT 1
        FROM fk_actual
        WHERE tbl_name IN (
          'member_fund_opening_snapshots',
          'member_ledger_opening_snapshots',
          'member_settlement_pair_opening_snapshots'
        )
          AND ref_table IN ('public.profiles', 'public.group_members', 'auth.users')
      ) THEN 'PASS'
      ELSE 'FAIL'
    END,
    CASE
      WHEN (SELECT count(*) FROM snapshot_relids WHERE relid IS NOT NULL) < 5
        THEN 'One or more snapshot tables missing'
      ELSE coalesce((
        SELECT string_agg(format('%s.%s -> %s', tbl_name, conname, ref_table), '; ')
        FROM fk_actual
        WHERE tbl_name IN (
          'member_fund_opening_snapshots',
          'member_ledger_opening_snapshots',
          'member_settlement_pair_opening_snapshots'
        )
      ), 'Only expected FKs absent (no profiles/group_members/auth.users FKs)')
    END

  UNION ALL

  SELECT
    13,
    'Constraints & Indexes',
    'All 5 snapshot tables enforce non-negative CHECK (>= 0) constraints and settlement no-self-pair CHECK',
    CASE
      WHEN (SELECT count(*) FROM check_actual WHERE tbl_name = 'group_ledger_opening_snapshots' AND is_non_neg_check) >= 12
       AND (SELECT count(*) FROM check_actual WHERE tbl_name = 'group_fund_opening_snapshots' AND is_non_neg_check) >= 6
       AND (SELECT count(*) FROM check_actual WHERE tbl_name = 'member_fund_opening_snapshots' AND is_non_neg_check) >= 2
       AND (SELECT count(*) FROM check_actual WHERE tbl_name = 'member_ledger_opening_snapshots' AND is_non_neg_check) >= 9
       AND (SELECT count(*) FROM check_actual WHERE tbl_name = 'member_settlement_pair_opening_snapshots' AND is_non_neg_check) >= 1
       AND EXISTS (
         SELECT 1
         FROM check_actual
         WHERE tbl_name = 'member_settlement_pair_opening_snapshots'
           AND is_no_self_pair_check
       )
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    format(
      '%s; settlement_no_self_pair=%s',
      coalesce((
        SELECT string_agg(
          format(
            '%s: non_neg=%s (total=%s)',
            sr.tbl_name,
            (SELECT count(*) FROM check_actual ca WHERE ca.tbl_name = sr.tbl_name AND ca.is_non_neg_check),
            (SELECT count(*) FROM check_actual ca WHERE ca.tbl_name = sr.tbl_name)
          ),
          '; ' ORDER BY sr.tbl_name
        )
        FROM snapshot_relids sr
      ), 'No snapshot tables found'),
      EXISTS (
        SELECT 1
        FROM check_actual
        WHERE tbl_name = 'member_settlement_pair_opening_snapshots'
          AND is_no_self_pair_check
      )
    )

  UNION ALL

  SELECT
    14,
    'Constraints & Indexes',
    'All 6 supporting indexes on snapshot tables exist, are valid, and cover expected columns',
    CASE
      WHEN EXISTS (SELECT 1 FROM idx_actual WHERE tbl_name = 'group_fund_opening_snapshots' AND index_name = 'idx_group_fund_opening_snapshots_fund' AND indisvalid AND indisready AND idx_cols = ARRAY['fund_id'])
       AND EXISTS (SELECT 1 FROM idx_actual WHERE tbl_name = 'member_fund_opening_snapshots' AND index_name = 'idx_member_fund_opening_snapshots_group_member' AND indisvalid AND indisready AND idx_cols = ARRAY['group_id', 'member_id'])
       AND EXISTS (SELECT 1 FROM idx_actual WHERE tbl_name = 'member_fund_opening_snapshots' AND index_name = 'idx_member_fund_opening_snapshots_fund' AND indisvalid AND indisready AND idx_cols = ARRAY['fund_id'])
       AND EXISTS (SELECT 1 FROM idx_actual WHERE tbl_name = 'member_ledger_opening_snapshots' AND index_name = 'idx_member_ledger_opening_snapshots_member' AND indisvalid AND indisready AND idx_cols = ARRAY['member_id'])
       AND EXISTS (SELECT 1 FROM idx_actual WHERE tbl_name = 'member_settlement_pair_opening_snapshots' AND index_name = 'idx_member_settlement_pair_opening_to' AND indisvalid AND indisready AND idx_cols = ARRAY['group_id', 'to_member_id'])
       AND EXISTS (SELECT 1 FROM idx_actual WHERE tbl_name = 'member_settlement_pair_opening_snapshots' AND index_name = 'idx_member_settlement_pair_opening_members' AND indisvalid AND indisready AND idx_cols = ARRAY['from_member_id', 'to_member_id'])
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(format('%s.%s(%s, valid=%s)', tbl_name, index_name, array_to_string(idx_cols, ','), indisvalid), '; ' ORDER BY tbl_name, index_name)
      FROM idx_actual
      WHERE index_name LIKE 'idx_%opening%'
    ), 'Expected snapshot secondary indexes NOT FOUND')

  UNION ALL

  -- ==========================================================================
  -- Checks 15-19: RLS Status, Policies & Table Privileges on Snapshot Tables
  -- ==========================================================================
  SELECT
    15,
    'RLS & Table Privileges',
    'Row-Level Security (relrowsecurity = true) is enabled on all 5 snapshot tables',
    CASE
      WHEN (SELECT count(*) FROM snapshot_relids WHERE relid IS NOT NULL AND relrowsecurity) = 5 THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(format('%s(rls=%s)', tbl_name, coalesce(relrowsecurity::TEXT, '<MISSING>')), '; ' ORDER BY tbl_name)
      FROM snapshot_relids
    ), 'Snapshot tables missing')

  UNION ALL

  SELECT
    16,
    'RLS & Table Privileges',
    'All 5 snapshot tables have SELECT-only authenticated RLS policy via public.is_group_member(group_id) and zero permissive write policies',
    CASE
      WHEN (SELECT count(*) FROM snapshot_relids WHERE relid IS NOT NULL) = 5
       AND (
         SELECT count(DISTINCT sr.tbl_name)
         FROM snapshot_relids sr
         JOIN pg_policies pol
           ON pol.schemaname = 'public'
          AND pol.tablename = sr.tbl_name
         WHERE pol.cmd = 'SELECT'
           AND pol.permissive = 'PERMISSIVE'
           AND 'authenticated' = ANY(pol.roles::TEXT[])
           AND coalesce(pol.qual, '') ~* 'is_group_member\s*\(\s*group_id\s*\)'
       ) = 5
       AND NOT EXISTS (
         SELECT 1
         FROM snapshot_relids sr
         JOIN pg_policies pol
           ON pol.schemaname = 'public'
          AND pol.tablename = sr.tbl_name
         WHERE pol.cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
           AND pol.permissive = 'PERMISSIVE'
       )
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(format('%s:%s(%s, roles=%s, qual=%s)', pol.tablename, pol.policyname, pol.cmd, array_to_string(pol.roles, ','), coalesce(pol.qual, '<null>')), '; ' ORDER BY pol.tablename, pol.policyname)
      FROM snapshot_relids sr
      JOIN pg_policies pol
        ON pol.schemaname = 'public'
       AND pol.tablename = sr.tbl_name
    ), 'No RLS policies found on snapshot tables')

  UNION ALL

  SELECT
    17,
    'RLS & Table Privileges',
    'PUBLIC and anon have ZERO table privileges on all 5 snapshot tables',
    CASE
      WHEN (SELECT count(*) FROM snapshot_relids WHERE relid IS NOT NULL) = 5
       AND (SELECT has_anon FROM role_flags)
       AND NOT EXISTS (
         SELECT 1
         FROM snapshot_relids sr
         CROSS JOIN LATERAL aclexplode(coalesce(sr.relacl, ARRAY[]::ACLITEM[])) a
         WHERE a.grantee = 0
       )
       AND NOT EXISTS (
         SELECT 1
         FROM snapshot_relids sr
         WHERE sr.relid IS NOT NULL
           AND (
             has_table_privilege('anon', sr.relid, 'SELECT')
             OR has_table_privilege('anon', sr.relid, 'INSERT')
             OR has_table_privilege('anon', sr.relid, 'UPDATE')
             OR has_table_privilege('anon', sr.relid, 'DELETE')
             OR has_table_privilege('anon', sr.relid, 'TRUNCATE')
           )
       )
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    CASE
      WHEN NOT (SELECT has_anon FROM role_flags) THEN 'Role anon does not exist in pg_roles'
      ELSE coalesce((
        SELECT string_agg(
          format('%s(anon_sel=%s, anon_ins=%s, pub_acl=%s)',
            sr.tbl_name,
            has_table_privilege('anon', sr.relid, 'SELECT'),
            has_table_privilege('anon', sr.relid, 'INSERT'),
            EXISTS (SELECT 1 FROM aclexplode(coalesce(sr.relacl, ARRAY[]::ACLITEM[])) a WHERE a.grantee = 0)
          ), '; ' ORDER BY sr.tbl_name
        )
        FROM snapshot_relids sr
        WHERE sr.relid IS NOT NULL
      ), 'Snapshot tables missing')
    END

  UNION ALL

  SELECT
    18,
    'RLS & Table Privileges',
    'authenticated holds ONLY SELECT (no INSERT/UPDATE/DELETE/TRUNCATE) on all 5 snapshot tables',
    CASE
      WHEN (SELECT count(*) FROM snapshot_relids WHERE relid IS NOT NULL) = 5
       AND (SELECT has_authenticated FROM role_flags)
       AND (
         SELECT count(*)
         FROM snapshot_relids sr
         WHERE has_table_privilege('authenticated', sr.relid, 'SELECT')
           AND NOT has_table_privilege('authenticated', sr.relid, 'INSERT')
           AND NOT has_table_privilege('authenticated', sr.relid, 'UPDATE')
           AND NOT has_table_privilege('authenticated', sr.relid, 'DELETE')
           AND NOT has_table_privilege('authenticated', sr.relid, 'TRUNCATE')
       ) = 5
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    CASE
      WHEN NOT (SELECT has_authenticated FROM role_flags) THEN 'Role authenticated does not exist in pg_roles'
      ELSE coalesce((
        SELECT string_agg(
          format('%s(S=%s,I=%s,U=%s,D=%s,T=%s)',
            sr.tbl_name,
            has_table_privilege('authenticated', sr.relid, 'SELECT'),
            has_table_privilege('authenticated', sr.relid, 'INSERT'),
            has_table_privilege('authenticated', sr.relid, 'UPDATE'),
            has_table_privilege('authenticated', sr.relid, 'DELETE'),
            has_table_privilege('authenticated', sr.relid, 'TRUNCATE')
          ), '; ' ORDER BY sr.tbl_name
        )
        FROM snapshot_relids sr
        WHERE sr.relid IS NOT NULL
      ), 'Snapshot tables missing')
    END

  UNION ALL

  SELECT
    19,
    'RLS & Table Privileges',
    'service_role holds SELECT/INSERT/UPDATE/DELETE on all 5 snapshot tables',
    CASE
      WHEN (SELECT count(*) FROM snapshot_relids WHERE relid IS NOT NULL) = 5
       AND (SELECT has_service_role FROM role_flags)
       AND (
         SELECT count(*)
         FROM snapshot_relids sr
         WHERE has_table_privilege('service_role', sr.relid, 'SELECT')
           AND has_table_privilege('service_role', sr.relid, 'INSERT')
           AND has_table_privilege('service_role', sr.relid, 'UPDATE')
           AND has_table_privilege('service_role', sr.relid, 'DELETE')
       ) = 5
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    CASE
      WHEN NOT (SELECT has_service_role FROM role_flags) THEN 'Role service_role does not exist in pg_roles'
      ELSE coalesce((
        SELECT string_agg(
          format('%s(S=%s,I=%s,U=%s,D=%s,T=%s)',
            sr.tbl_name,
            has_table_privilege('service_role', sr.relid, 'SELECT'),
            has_table_privilege('service_role', sr.relid, 'INSERT'),
            has_table_privilege('service_role', sr.relid, 'UPDATE'),
            has_table_privilege('service_role', sr.relid, 'DELETE'),
            has_table_privilege('service_role', sr.relid, 'TRUNCATE')
          ), '; ' ORDER BY sr.tbl_name
        )
        FROM snapshot_relids sr
        WHERE sr.relid IS NOT NULL
      ), 'Snapshot tables missing')
    END

  UNION ALL

  -- ==========================================================================
  -- Checks 20-27: Migration 022 RPC Signatures, Security & Calculation Logic
  -- ==========================================================================
  SELECT
    20,
    'RPC Definitions & Security',
    'public.get_roomsplit_available_fund(UUID) exists as STABLE SECURITY DEFINER returning numeric with pinned search_path',
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM rpc_target_avail r
        WHERE r.ret_type_oid = 'numeric'::regtype::oid
          AND r.provolatile = 's'
          AND r.prosecdef
          AND EXISTS (
            SELECT 1 FROM unnest(coalesce(r.proconfig, ARRAY[]::TEXT[])) cfg
            WHERE cfg ~* '^search_path=' AND cfg ~* '\mpublic\M'
          )
      ) THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT format('args=(%s), ret=%s, vol=%s, secdef=%s, config=%s',
        identity_args, ret_type, provolatile, prosecdef, coalesce(array_to_string(proconfig, ', '), '<none>'))
      FROM rpc_target_avail
    ), 'Function public.get_roomsplit_available_fund(UUID) NOT FOUND')

  UNION ALL

  SELECT
    21,
    'RPC Definitions & Security',
    'public.get_roomsplit_single_fund_balance(UUID, UUID) exists as STABLE SECURITY DEFINER returning numeric with pinned search_path',
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM rpc_target_single r
        WHERE r.ret_type_oid = 'numeric'::regtype::oid
          AND r.provolatile = 's'
          AND r.prosecdef
          AND EXISTS (
            SELECT 1 FROM unnest(coalesce(r.proconfig, ARRAY[]::TEXT[])) cfg
            WHERE cfg ~* '^search_path=' AND cfg ~* '\mpublic\M'
          )
      ) THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT format('args=(%s), ret=%s, vol=%s, secdef=%s, config=%s',
        identity_args, ret_type, provolatile, prosecdef, coalesce(array_to_string(proconfig, ', '), '<none>'))
      FROM rpc_target_single
    ), 'Function public.get_roomsplit_single_fund_balance(UUID, UUID) NOT FOUND')

  UNION ALL

  SELECT
    22,
    'RPC Definitions & Security',
    'public.manage_roomsplit_member_fund(UUID, UUID, UUID, TEXT, NUMERIC, TEXT, DATE) exists as VOLATILE SECURITY DEFINER returning jsonb with pinned search_path',
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM rpc_target_member_fund r
        WHERE r.ret_type_oid = 'jsonb'::regtype::oid
          AND r.provolatile = 'v'
          AND r.prosecdef
          AND EXISTS (
            SELECT 1 FROM unnest(coalesce(r.proconfig, ARRAY[]::TEXT[])) cfg
            WHERE cfg ~* '^search_path=' AND cfg ~* '\mpublic\M'
          )
      ) THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT format('args=(%s), ret=%s, vol=%s, secdef=%s, config=%s',
        identity_args, ret_type, provolatile, prosecdef, coalesce(array_to_string(proconfig, ', '), '<none>'))
      FROM rpc_target_member_fund
    ), 'Function public.manage_roomsplit_member_fund(7 args) NOT FOUND')

  UNION ALL

  SELECT
    23,
    'RPC Definitions & Security',
    'Zero unexpected duplicate overloads for the 3 Migration 022 RPCs in public',
    CASE
      WHEN (SELECT count(*) FROM rpc_candidates WHERE proname = 'get_roomsplit_available_fund') = 1
       AND EXISTS (SELECT 1 FROM rpc_target_avail)
       AND (SELECT count(*) FROM rpc_candidates WHERE proname = 'get_roomsplit_single_fund_balance') = 1
       AND EXISTS (SELECT 1 FROM rpc_target_single)
       AND (SELECT count(*) FROM rpc_candidates WHERE proname = 'manage_roomsplit_member_fund') = 1
       AND EXISTS (SELECT 1 FROM rpc_target_member_fund)
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(format('%s(%s)', proname, identity_args), '; ' ORDER BY proname, identity_args)
      FROM rpc_candidates
      WHERE proname IN ('get_roomsplit_available_fund', 'get_roomsplit_single_fund_balance', 'manage_roomsplit_member_fund')
    ), 'No Migration 022 RPCs found')

  UNION ALL

  SELECT
    24,
    'Snapshot-Aware Calculations',
    'get_roomsplit_available_fund integrates group_ledger_opening_snapshots and enforces membership/service_role guard without current_user',
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM rpc_target_avail r
        WHERE r.fn_def ~* 'group_ledger_opening_snapshots'
          AND r.fn_def ~* 'opening_former_member_contributions'
          AND r.fn_def ~* 'opening_fund_added'
          AND r.fn_def ~* 'opening_paid_from_fund'
          AND r.fn_def ~* 'opening_fund_deducted'
          AND r.fn_def ~* 'opening_fund_returned'
          AND r.fn_def ~* 'is_group_member\s*\(\s*p_group_id\s*\)'
          AND r.fn_def !~* '\mcurrent_user\M'
      ) THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT format(
        'has_snapshot=%s, has_contrib=%s, has_added=%s, has_spent=%s, has_deduct=%s, has_return=%s, has_guard=%s, has_unsafe_current_user=%s',
        (fn_def ~* 'group_ledger_opening_snapshots'),
        (fn_def ~* 'opening_former_member_contributions'),
        (fn_def ~* 'opening_fund_added'),
        (fn_def ~* 'opening_paid_from_fund'),
        (fn_def ~* 'opening_fund_deducted'),
        (fn_def ~* 'opening_fund_returned'),
        (fn_def ~* 'is_group_member\s*\(\s*p_group_id\s*\)'),
        (fn_def ~* '\mcurrent_user\M')
      )
      FROM rpc_target_avail
    ), 'get_roomsplit_available_fund(UUID) NOT FOUND')

  UNION ALL

  SELECT
    25,
    'Snapshot-Aware Calculations',
    'get_roomsplit_single_fund_balance integrates group_fund_opening_snapshots and delegates total remaining fund to get_roomsplit_available_fund',
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM rpc_target_single r
        WHERE r.fn_def ~* 'group_fund_opening_snapshots'
          AND r.fn_def ~* 'opening_added'
          AND r.fn_def ~* 'opening_member_added'
          AND r.fn_def ~* 'opening_member_deducted'
          AND r.fn_def ~* 'opening_deducted'
          AND r.fn_def ~* 'opening_returned'
          AND r.fn_def ~* 'opening_spent'
          AND r.fn_def ~* 'get_roomsplit_available_fund\s*\(\s*p_group_id\s*\)'
          AND r.fn_def ~* 'is_group_member\s*\(\s*p_group_id\s*\)'
          AND r.fn_def !~* '\mcurrent_user\M'
      ) THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT format(
        'has_snapshot=%s, delegates_avail=%s, has_guard=%s, has_unsafe_current_user=%s',
        (fn_def ~* 'group_fund_opening_snapshots'),
        (fn_def ~* 'get_roomsplit_available_fund\s*\(\s*p_group_id\s*\)'),
        (fn_def ~* 'is_group_member\s*\(\s*p_group_id\s*\)'),
        (fn_def ~* '\mcurrent_user\M')
      )
      FROM rpc_target_single
    ), 'get_roomsplit_single_fund_balance(UUID, UUID) NOT FOUND')

  UNION ALL

  SELECT
    26,
    'Snapshot-Aware Calculations',
    'manage_roomsplit_member_fund integrates member_fund_opening_snapshots with non-linear max(0, ...) clamp and Main Admin guard',
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM rpc_target_member_fund r
        WHERE r.fn_def ~* 'member_fund_opening_snapshots'
          AND r.fn_def ~* 'opening_member_added'
          AND r.fn_def ~* 'opening_member_deducted'
          AND r.fn_def ~* 'greatest\s*\(\s*0\s*,'
          AND r.fn_def ~* 'is_group_main_admin\s*\(\s*p_group_id\s*\)'
          AND r.fn_def ~* 'get_roomsplit_single_fund_balance\s*\(\s*p_group_id\s*,\s*v_fund\.id\s*\)'
          AND r.fn_def !~* '\mcurrent_user\M'
      ) THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT format(
        'has_member_snap=%s, has_greatest_zero=%s, has_main_admin_guard=%s, checks_single_fund=%s, has_unsafe_current_user=%s',
        (fn_def ~* 'member_fund_opening_snapshots'),
        (fn_def ~* 'greatest\s*\(\s*0\s*,'),
        (fn_def ~* 'is_group_main_admin\s*\(\s*p_group_id\s*\)'),
        (fn_def ~* 'get_roomsplit_single_fund_balance\s*\(\s*p_group_id\s*,\s*v_fund\.id\s*\)'),
        (fn_def ~* '\mcurrent_user\M')
      )
      FROM rpc_target_member_fund
    ), 'manage_roomsplit_member_fund(7 args) NOT FOUND')

  UNION ALL

  SELECT
    27,
    'Snapshot-Aware Calculations',
    'Downstream RPCs (create_roomsplit_fund_adjustment, create_roomsplit_expense, update_roomsplit_expense) delegate to snapshot-aware fund balance helpers',
    CASE
      WHEN EXISTS (SELECT 1 FROM rpc_target_create_fund_adj WHERE fn_def ~* 'get_roomsplit_(available_fund|single_fund_balance)')
       AND EXISTS (SELECT 1 FROM rpc_target_create_expense WHERE fn_def ~* 'get_roomsplit_(available_fund|single_fund_balance)')
       AND EXISTS (SELECT 1 FROM rpc_target_update_expense WHERE fn_def ~* 'get_roomsplit_(available_fund|single_fund_balance)')
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT string_agg(
        format('%s(%s -> delegates=%s)', proname, identity_args, (fn_def ~* 'get_roomsplit_(available_fund|single_fund_balance)')),
        '; ' ORDER BY proname
      )
      FROM (
        SELECT * FROM rpc_target_create_fund_adj
        UNION ALL
        SELECT * FROM rpc_target_create_expense
        UNION ALL
        SELECT * FROM rpc_target_update_expense
      ) downstream_rpcs
    ), 'Downstream fund/expense RPCs NOT FOUND')

  UNION ALL

  -- ==========================================================================
  -- Checks 28-31: RPC EXECUTE Permissions (Including service_role Revocation)
  -- ==========================================================================
  SELECT
    28,
    'RPC EXECUTE Permissions',
    'get_roomsplit_available_fund(UUID) grants EXECUTE to authenticated & service_role and revokes PUBLIC & anon',
    CASE
      WHEN EXISTS (SELECT 1 FROM rpc_target_avail)
       AND (SELECT has_anon AND has_authenticated AND has_service_role FROM role_flags)
       AND EXISTS (
         SELECT 1
         FROM rpc_target_avail r
         WHERE r.proacl IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')
           AND NOT has_function_privilege('anon', r.oid, 'EXECUTE')
           AND has_function_privilege('authenticated', r.oid, 'EXECUTE')
           AND has_function_privilege('service_role', r.oid, 'EXECUTE')
       )
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT format('proacl=%s, anon=%s, authenticated=%s, service_role=%s',
        coalesce(proacl::TEXT, '<NULL: PUBLIC default!>'),
        CASE WHEN (SELECT has_anon FROM role_flags) THEN has_function_privilege('anon', oid, 'EXECUTE')::TEXT ELSE 'no_role' END,
        CASE WHEN (SELECT has_authenticated FROM role_flags) THEN has_function_privilege('authenticated', oid, 'EXECUTE')::TEXT ELSE 'no_role' END,
        CASE WHEN (SELECT has_service_role FROM role_flags) THEN has_function_privilege('service_role', oid, 'EXECUTE')::TEXT ELSE 'no_role' END
      )
      FROM rpc_target_avail
    ), 'get_roomsplit_available_fund(UUID) NOT FOUND')

  UNION ALL

  SELECT
    29,
    'RPC EXECUTE Permissions',
    'get_roomsplit_single_fund_balance(UUID, UUID) grants EXECUTE to authenticated & service_role and revokes PUBLIC & anon',
    CASE
      WHEN EXISTS (SELECT 1 FROM rpc_target_single)
       AND (SELECT has_anon AND has_authenticated AND has_service_role FROM role_flags)
       AND EXISTS (
         SELECT 1
         FROM rpc_target_single r
         WHERE r.proacl IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')
           AND NOT has_function_privilege('anon', r.oid, 'EXECUTE')
           AND has_function_privilege('authenticated', r.oid, 'EXECUTE')
           AND has_function_privilege('service_role', r.oid, 'EXECUTE')
       )
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT format('proacl=%s, anon=%s, authenticated=%s, service_role=%s',
        coalesce(proacl::TEXT, '<NULL: PUBLIC default!>'),
        CASE WHEN (SELECT has_anon FROM role_flags) THEN has_function_privilege('anon', oid, 'EXECUTE')::TEXT ELSE 'no_role' END,
        CASE WHEN (SELECT has_authenticated FROM role_flags) THEN has_function_privilege('authenticated', oid, 'EXECUTE')::TEXT ELSE 'no_role' END,
        CASE WHEN (SELECT has_service_role FROM role_flags) THEN has_function_privilege('service_role', oid, 'EXECUTE')::TEXT ELSE 'no_role' END
      )
      FROM rpc_target_single
    ), 'get_roomsplit_single_fund_balance(UUID, UUID) NOT FOUND')

  UNION ALL

  SELECT
    30,
    'RPC EXECUTE Permissions',
    'manage_roomsplit_member_fund(7 args) grants EXECUTE to authenticated and revokes PUBLIC & anon',
    CASE
      WHEN EXISTS (SELECT 1 FROM rpc_target_member_fund)
       AND (SELECT has_anon AND has_authenticated FROM role_flags)
       AND EXISTS (
         SELECT 1
         FROM rpc_target_member_fund r
         WHERE r.proacl IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')
           AND NOT has_function_privilege('anon', r.oid, 'EXECUTE')
           AND has_function_privilege('authenticated', r.oid, 'EXECUTE')
       )
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT format('proacl=%s, anon=%s, authenticated=%s',
        coalesce(proacl::TEXT, '<NULL: PUBLIC default!>'),
        CASE WHEN (SELECT has_anon FROM role_flags) THEN has_function_privilege('anon', oid, 'EXECUTE')::TEXT ELSE 'no_role' END,
        CASE WHEN (SELECT has_authenticated FROM role_flags) THEN has_function_privilege('authenticated', oid, 'EXECUTE')::TEXT ELSE 'no_role' END
      )
      FROM rpc_target_member_fund
    ), 'manage_roomsplit_member_fund(7 args) NOT FOUND')

  UNION ALL

  SELECT
    31,
    'RPC EXECUTE Permissions',
    'manage_roomsplit_member_fund(7 args) confirms service_role EXECUTE remains REVOKED (neither explicit ACL nor PUBLIC default)',
    CASE
      WHEN EXISTS (SELECT 1 FROM rpc_target_member_fund)
       AND (SELECT has_service_role FROM role_flags)
       AND EXISTS (
         SELECT 1
         FROM rpc_target_member_fund r
         WHERE r.proacl IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')
           AND NOT EXISTS (
             SELECT 1
             FROM aclexplode(r.proacl) a
             JOIN pg_roles rl ON rl.oid = a.grantee
             WHERE rl.rolname = 'service_role'
               AND a.privilege_type = 'EXECUTE'
           )
           AND NOT has_function_privilege('service_role', r.oid, 'EXECUTE')
       )
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT format('proacl=%s, has_function_privilege(service_role)=%s',
        coalesce(proacl::TEXT, '<NULL: PUBLIC default!>'),
        CASE WHEN (SELECT has_service_role FROM role_flags) THEN has_function_privilege('service_role', oid, 'EXECUTE')::TEXT ELSE 'no_role' END
      )
      FROM rpc_target_member_fund
    ), 'manage_roomsplit_member_fund(7 args) NOT FOUND')

  UNION ALL

  -- ==========================================================================
  -- Checks 32-34: Compatibility with Lifecycle Migration 019
  -- ==========================================================================
  SELECT
    32,
    'Lifecycle 019 Compatibility',
    'public.process_roomsplit_account_lifecycle(BOOLEAN, DATE) exists as SECURITY DEFINER returning jsonb with Migration 019 safe activity anonymization intact',
    CASE
      WHEN (SELECT count(*) FROM rpc_candidates WHERE proname = 'process_roomsplit_account_lifecycle') = 1
       AND EXISTS (
         SELECT 1
         FROM rpc_target_lifecycle r
         WHERE r.ret_type_oid = 'jsonb'::regtype::oid
           AND r.prosecdef
           AND r.fn_def ~* 'v_has_exact_name_collision'
           AND r.fn_def ~* '__RS_NAME_'
           AND r.fn_def ~* 'departed_member_write_offs'
       )
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT format('count=%s, args=(%s), ret=%s, secdef=%s, has_collision_guard=%s, has_mask=%s',
        (SELECT count(*) FROM rpc_candidates WHERE proname = 'process_roomsplit_account_lifecycle'),
        identity_args, ret_type, prosecdef,
        (fn_def ~* 'v_has_exact_name_collision'),
        (fn_def ~* '__RS_NAME_')
      )
      FROM rpc_target_lifecycle
    ), 'Function public.process_roomsplit_account_lifecycle(BOOLEAN, DATE) NOT FOUND')

  UNION ALL

  SELECT
    33,
    'Lifecycle 019 Compatibility',
    'process_roomsplit_account_lifecycle(BOOLEAN, DATE) enforces service_role-only EXECUTE and internal try_current_jwt_role() guard',
    CASE
      WHEN EXISTS (SELECT 1 FROM rpc_target_lifecycle)
       AND (SELECT has_anon AND has_authenticated AND has_service_role FROM role_flags)
       AND EXISTS (
         SELECT 1
         FROM rpc_target_lifecycle r
         WHERE r.proacl IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')
           AND NOT has_function_privilege('anon', r.oid, 'EXECUTE')
           AND NOT has_function_privilege('authenticated', r.oid, 'EXECUTE')
           AND has_function_privilege('service_role', r.oid, 'EXECUTE')
           AND r.fn_def ~* 'try_current_jwt_role\s*\(\s*\)\s+IS\s+DISTINCT\s+FROM\s+''service_role'''
       )
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    coalesce((
      SELECT format('proacl=%s, anon=%s, auth=%s, service_role=%s, has_jwt_guard=%s',
        coalesce(proacl::TEXT, '<NULL: PUBLIC default!>'),
        CASE WHEN (SELECT has_anon FROM role_flags) THEN has_function_privilege('anon', oid, 'EXECUTE')::TEXT ELSE 'no_role' END,
        CASE WHEN (SELECT has_authenticated FROM role_flags) THEN has_function_privilege('authenticated', oid, 'EXECUTE')::TEXT ELSE 'no_role' END,
        CASE WHEN (SELECT has_service_role FROM role_flags) THEN has_function_privilege('service_role', oid, 'EXECUTE')::TEXT ELSE 'no_role' END,
        (fn_def ~* 'try_current_jwt_role\s*\(\s*\)\s+IS\s+DISTINCT\s+FROM\s+''service_role''')
      )
      FROM rpc_target_lifecycle
    ), 'process_roomsplit_account_lifecycle(BOOLEAN, DATE) NOT FOUND')

  UNION ALL

  SELECT
    34,
    'Lifecycle 019 Compatibility',
    'Safe coexistence between Migration 019 lifecycle and 021/022 snapshots (either lifecycle cleans snapshots & reads opening balances, or 0 groups archived / 0 snapshot rows)',
    CASE
      WHEN NOT EXISTS (SELECT 1 FROM rpc_target_lifecycle) THEN 'FAIL'
      WHEN EXISTS (
        SELECT 1
        FROM rpc_target_lifecycle r
        WHERE r.fn_def ~* 'member_fund_opening_snapshots'
          AND r.fn_def ~* 'group_fund_opening_snapshots'
          AND r.fn_def ~* 'member_ledger_opening_snapshots'
          AND r.fn_def ~* 'member_settlement_pair_opening_snapshots'
      ) THEN 'PASS'
      WHEN (SELECT count(*) FROM snapshot_relids WHERE relid IS NOT NULL) < 5 THEN 'FAIL'
      WHEN NOT EXISTS (
        SELECT 1 FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'groups' AND a.attname = 'archived_through_date' AND NOT a.attisdropped
      ) THEN 'FAIL'
      WHEN (xpath(
        '//any_active/text()',
        pg_catalog.query_to_xml(
          'SELECT (
             EXISTS (SELECT 1 FROM public.groups WHERE archived_through_date IS NOT NULL)
             OR EXISTS (SELECT 1 FROM public.group_ledger_opening_snapshots)
             OR EXISTS (SELECT 1 FROM public.group_fund_opening_snapshots)
             OR EXISTS (SELECT 1 FROM public.member_fund_opening_snapshots)
             OR EXISTS (SELECT 1 FROM public.member_ledger_opening_snapshots)
             OR EXISTS (SELECT 1 FROM public.member_settlement_pair_opening_snapshots)
           ) AS any_active',
          false,
          true,
          ''
        )
      ))[1]::TEXT::BOOLEAN = FALSE
      THEN 'PASS'
      ELSE 'FAIL'
    END,
    CASE
      WHEN NOT EXISTS (SELECT 1 FROM rpc_target_lifecycle) THEN 'process_roomsplit_account_lifecycle NOT FOUND'
      WHEN (SELECT count(*) FROM snapshot_relids WHERE relid IS NOT NULL) < 5 THEN 'Cannot evaluate snapshot coexistence: one or more snapshot tables missing'
      WHEN NOT EXISTS (
        SELECT 1 FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'groups' AND a.attname = 'archived_through_date' AND NOT a.attisdropped
      ) THEN 'Cannot evaluate snapshot coexistence: public.groups.archived_through_date missing'
      ELSE format(
        'lifecycle_has_snapshot_compat=%s, %s',
        EXISTS (
          SELECT 1 FROM rpc_target_lifecycle r
          WHERE r.fn_def ~* 'member_fund_opening_snapshots'
            AND r.fn_def ~* 'group_fund_opening_snapshots'
            AND r.fn_def ~* 'member_ledger_opening_snapshots'
            AND r.fn_def ~* 'member_settlement_pair_opening_snapshots'
        ),
        (xpath(
          '//summary/text()',
          pg_catalog.query_to_xml(
            'SELECT format(
               ''archived_groups=%s, glos=%s, gfos=%s, mfos=%s, mlos=%s, msp=%s'',
               (SELECT count(*) FROM public.groups WHERE archived_through_date IS NOT NULL),
               (SELECT count(*) FROM public.group_ledger_opening_snapshots),
               (SELECT count(*) FROM public.group_fund_opening_snapshots),
               (SELECT count(*) FROM public.member_fund_opening_snapshots),
               (SELECT count(*) FROM public.member_ledger_opening_snapshots),
               (SELECT count(*) FROM public.member_settlement_pair_opening_snapshots)
             ) AS summary',
            false,
            true,
            ''
          )
        ))[1]::TEXT
      )
    END
)
SELECT
  check_no,
  category,
  description,
  status,
  evidence
FROM (
  SELECT
    check_no,
    category,
    description,
    status,
    evidence,
    check_no AS sort_key
  FROM checks

  UNION ALL

  SELECT
    NULL::INT AS check_no,
    'SUMMARY' AS category,
    'Final Total PASS/FAIL Count' AS description,
    CASE
      WHEN count(*) FILTER (WHERE status = 'FAIL') = 0 THEN 'PASS'
      ELSE 'FAIL'
    END AS status,
    format(
      'TOTAL=%s | PASS=%s | FAIL=%s',
      count(*),
      count(*) FILTER (WHERE status = 'PASS'),
      count(*) FILTER (WHERE status = 'FAIL')
    ) AS evidence,
    999 AS sort_key
  FROM checks
) final_report
ORDER BY sort_key ASC;
