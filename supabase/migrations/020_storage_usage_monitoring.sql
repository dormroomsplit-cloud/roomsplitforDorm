-- ============================================================================
-- Migration 020: Read-Only Database & Storage Usage Monitoring
-- Forward migration on top of Migrations 001-019.
--
-- Scope & Safety Guarantees:
--   - Adds ONLY public.storage_usage_snapshots and service_role-only
--     measurement/recording RPCs.
--   - Keeps PostgreSQL database usage and Supabase Storage usage strictly
--     separate; the 900,000,000-byte warning threshold applies ONLY to
--     Supabase Storage usage (no combined_bytes / combined quota logic).
--   - Does NOT modify any existing helper functions (including
--     public.try_current_jwt_role()), lifecycle functions, tables, triggers,
--     pg_cron jobs, or Vault secrets.
--   - Does NOT delete, archive, truncate, or modify any financial data.
-- ============================================================================

BEGIN;

-- 1. Daily Usage History Table (service_role append-only SELECT/INSERT)
CREATE TABLE IF NOT EXISTS public.storage_usage_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  snapshot_date DATE NOT NULL DEFAULT (NOW() AT TIME ZONE 'UTC')::DATE,
  database_name TEXT NOT NULL,
  db_total_bytes BIGINT NOT NULL CHECK (db_total_bytes >= 0),
  public_tables_bytes BIGINT NOT NULL CHECK (public_tables_bytes >= 0),
  public_table_count INT NOT NULL DEFAULT 0 CHECK (public_table_count >= 0),
  storage_bucket_bytes BIGINT NOT NULL DEFAULT 0 CHECK (storage_bucket_bytes >= 0),
  storage_warning_threshold_bytes BIGINT NOT NULL DEFAULT 900000000 CHECK (storage_warning_threshold_bytes > 0),
  storage_warning_triggered BOOLEAN NOT NULL DEFAULT FALSE,
  top_tables JSONB NOT NULL DEFAULT '[]'::jsonb,
  alert_dispatched BOOLEAN NOT NULL DEFAULT FALSE,
  notes TEXT
);

CREATE INDEX IF NOT EXISTS idx_storage_usage_snapshots_date_recorded
  ON public.storage_usage_snapshots (snapshot_date DESC, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_storage_usage_snapshots_storage_warning
  ON public.storage_usage_snapshots (storage_warning_triggered, snapshot_date DESC);

ALTER TABLE public.storage_usage_snapshots ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.storage_usage_snapshots FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.storage_usage_snapshots TO service_role;

-- 2. Read-Only Database Size & Top-10 Public Table Metrics RPC (service_role only)
CREATE OR REPLACE FUNCTION public.get_roomsplit_storage_metrics()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_db_name TEXT;
  v_db_total_bytes BIGINT := 0;
  v_public_tables_bytes BIGINT := 0;
  v_public_table_count INT := 0;
  v_top_tables JSONB := '[]'::jsonb;
BEGIN
  -- Fail-closed authorization using existing public.try_current_jwt_role()
  IF public.try_current_jwt_role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Permission denied: database usage metrics require service_role.';
  END IF;

  v_db_name := pg_catalog.current_database();
  v_db_total_bytes := pg_catalog.pg_database_size(v_db_name)::BIGINT;

  -- Sum physical storage once per physical relation in public:
  --   'r' = ordinary tables + physical leaf partitions residing in public
  --   'm' = materialized views (physical heap + TOAST + indexes)
  -- Excludes 'p' (0-byte partitioned parents), 't' (TOAST), 'i'/'I' (indexes),
  -- 'v' (views), 'f' (foreign tables), and 'S' (sequences) to prevent double-counting.
  SELECT
    coalesce(sum(pg_catalog.pg_total_relation_size(c.oid)), 0)::BIGINT,
    count(*)::INT
  INTO v_public_tables_bytes, v_public_table_count
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'm');

  -- Top 10 logical public tables/materialized views (NOT c.relispartition):
  -- Partitioned parents ('p') aggregate strictly over pt.isleaf via pg_partition_tree(),
  -- so partition data is included accurately without double-counting leaf partitions.
  SELECT coalesce(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'table_name', t.table_name,
        'relation_kind', t.relation_kind,
        'is_partitioned', t.is_partitioned,
        'total_bytes', t.total_bytes,
        'table_bytes', t.table_bytes,
        'index_bytes', t.index_bytes,
        'estimated_live_rows', t.estimated_live_rows,
        'estimated_dead_rows', t.estimated_dead_rows,
        'last_vacuum', t.last_vacuum,
        'last_autovacuum', t.last_autovacuum
      )
      ORDER BY t.total_bytes DESC, t.table_name ASC
    ),
    '[]'::jsonb
  )
  INTO v_top_tables
  FROM (
    SELECT
      c.relname::TEXT AS table_name,
      c.relkind::TEXT AS relation_kind,
      (c.relkind = 'p') AS is_partitioned,
      CASE
        WHEN c.relkind = 'p' THEN coalesce((
          SELECT sum(pg_catalog.pg_total_relation_size(pt.relid))::BIGINT
          FROM pg_catalog.pg_partition_tree(c.oid) pt
          WHERE pt.isleaf
        ), 0)::BIGINT
        ELSE pg_catalog.pg_total_relation_size(c.oid)::BIGINT
      END AS total_bytes,
      CASE
        WHEN c.relkind = 'p' THEN coalesce((
          SELECT sum(pg_catalog.pg_table_size(pt.relid))::BIGINT
          FROM pg_catalog.pg_partition_tree(c.oid) pt
          WHERE pt.isleaf
        ), 0)::BIGINT
        ELSE pg_catalog.pg_table_size(c.oid)::BIGINT
      END AS table_bytes,
      CASE
        WHEN c.relkind = 'p' THEN coalesce((
          SELECT sum(pg_catalog.pg_indexes_size(pt.relid))::BIGINT
          FROM pg_catalog.pg_partition_tree(c.oid) pt
          WHERE pt.isleaf
        ), 0)::BIGINT
        ELSE pg_catalog.pg_indexes_size(c.oid)::BIGINT
      END AS index_bytes,
      CASE
        WHEN c.relkind = 'p' THEN coalesce((
          SELECT sum(coalesce(ls.n_live_tup, greatest(0, coalesce(lc.reltuples, 0))::BIGINT))::BIGINT
          FROM pg_catalog.pg_partition_tree(c.oid) pt
          JOIN pg_catalog.pg_class lc ON lc.oid = pt.relid
          LEFT JOIN pg_catalog.pg_stat_user_tables ls ON ls.relid = pt.relid
          WHERE pt.isleaf
        ), 0)::BIGINT
        ELSE coalesce(s.n_live_tup, greatest(0, coalesce(c.reltuples, 0))::BIGINT)
      END AS estimated_live_rows,
      CASE
        WHEN c.relkind = 'p' THEN coalesce((
          SELECT sum(coalesce(ls.n_dead_tup, 0))::BIGINT
          FROM pg_catalog.pg_partition_tree(c.oid) pt
          LEFT JOIN pg_catalog.pg_stat_user_tables ls ON ls.relid = pt.relid
          WHERE pt.isleaf
        ), 0)::BIGINT
        ELSE coalesce(s.n_dead_tup, 0)::BIGINT
      END AS estimated_dead_rows,
      CASE
        WHEN c.relkind = 'p' THEN (
          SELECT max(ls.last_vacuum)
          FROM pg_catalog.pg_partition_tree(c.oid) pt
          LEFT JOIN pg_catalog.pg_stat_user_tables ls ON ls.relid = pt.relid
          WHERE pt.isleaf
        )
        ELSE s.last_vacuum
      END AS last_vacuum,
      CASE
        WHEN c.relkind = 'p' THEN (
          SELECT max(ls.last_autovacuum)
          FROM pg_catalog.pg_partition_tree(c.oid) pt
          LEFT JOIN pg_catalog.pg_stat_user_tables ls ON ls.relid = pt.relid
          WHERE pt.isleaf
        )
        ELSE s.last_autovacuum
      END AS last_autovacuum
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_stat_user_tables s ON s.relid = c.oid
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'm')
      AND NOT c.relispartition
    ORDER BY total_bytes DESC, c.relname ASC
    LIMIT 10
  ) t;

  RETURN pg_catalog.jsonb_build_object(
    'measured_at', pg_catalog.now(),
    'database_name', v_db_name,
    'db_total_bytes', v_db_total_bytes,
    'public_tables_bytes', v_public_tables_bytes,
    'public_table_count', v_public_table_count,
    'top_10_public_tables', v_top_tables
  );
END;
$$;

-- 3. Snapshot Recorder RPC (tracks DB size + Supabase Storage bucket bytes separately)
CREATE OR REPLACE FUNCTION public.record_roomsplit_storage_usage_snapshot(
  p_storage_bucket_bytes BIGINT DEFAULT 0,
  p_storage_warning_threshold_bytes BIGINT DEFAULT 900000000,
  p_alert_dispatched BOOLEAN DEFAULT FALSE,
  p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_storage_bytes BIGINT := coalesce(p_storage_bucket_bytes, 0);
  v_threshold BIGINT := coalesce(p_storage_warning_threshold_bytes, 900000000);
  v_metrics JSONB;
  v_db_total_bytes BIGINT;
  v_public_tables_bytes BIGINT;
  v_public_table_count INT;
  v_storage_warning BOOLEAN;
  v_snapshot_id UUID;
  v_recorded_at TIMESTAMPTZ;
  v_snapshot_date DATE;
BEGIN
  IF public.try_current_jwt_role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Permission denied: recording storage snapshots requires service_role.';
  END IF;

  IF v_storage_bytes < 0 THEN
    RAISE EXCEPTION 'Invalid storage byte count: expected non-negative integer.';
  END IF;

  IF v_threshold <= 0 THEN
    RAISE EXCEPTION 'Invalid Storage warning threshold: expected positive byte count.';
  END IF;

  v_metrics := public.get_roomsplit_storage_metrics();
  v_db_total_bytes := (v_metrics->>'db_total_bytes')::BIGINT;
  v_public_tables_bytes := (v_metrics->>'public_tables_bytes')::BIGINT;
  v_public_table_count := (v_metrics->>'public_table_count')::INT;

  -- 900,000,000-byte warning applies strictly to Supabase Storage bucket usage
  v_storage_warning := (v_storage_bytes >= v_threshold);

  INSERT INTO public.storage_usage_snapshots (
    database_name,
    db_total_bytes,
    public_tables_bytes,
    public_table_count,
    storage_bucket_bytes,
    storage_warning_threshold_bytes,
    storage_warning_triggered,
    top_tables,
    alert_dispatched,
    notes
  )
  VALUES (
    v_metrics->>'database_name',
    v_db_total_bytes,
    v_public_tables_bytes,
    v_public_table_count,
    v_storage_bytes,
    v_threshold,
    v_storage_warning,
    coalesce(v_metrics->'top_10_public_tables', '[]'::jsonb),
    coalesce(p_alert_dispatched, FALSE),
    nullif(left(trim(coalesce(p_notes, '')), 500), '')
  )
  RETURNING id, recorded_at, snapshot_date
  INTO v_snapshot_id, v_recorded_at, v_snapshot_date;

  RETURN v_metrics || pg_catalog.jsonb_build_object(
    'snapshot_id', v_snapshot_id,
    'recorded_at', v_recorded_at,
    'snapshot_date', v_snapshot_date,
    'storage_bucket_bytes', v_storage_bytes,
    'storage_warning_threshold_bytes', v_threshold,
    'storage_warning_triggered', v_storage_warning,
    'storage_utilization_pct', round((v_storage_bytes::NUMERIC / v_threshold::NUMERIC) * 100, 2),
    'alert_dispatched', coalesce(p_alert_dispatched, FALSE)
  );
END;
$$;

-- 4. Strict Least-Privilege Function Grants
REVOKE ALL ON FUNCTION public.get_roomsplit_storage_metrics() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_roomsplit_storage_metrics() TO service_role;

REVOKE ALL ON FUNCTION public.record_roomsplit_storage_usage_snapshot(BIGINT, BIGINT, BOOLEAN, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_roomsplit_storage_usage_snapshot(BIGINT, BIGINT, BOOLEAN, TEXT) TO service_role;

COMMIT;
