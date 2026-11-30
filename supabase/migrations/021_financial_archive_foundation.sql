-- ============================================================================
-- Migration 021: Financial Archiving Foundation (Stage 1 Only)
-- Forward migration on top of Migrations 001-020.
--
-- Scope & Safety Guarantees:
--   - Adds ONLY the group archive cutoff column (public.groups.archived_through_date),
--     a supporting unique key (group_id, id) on public.group_funds for composite FKs,
--     and the five opening-balance snapshot tables:
--       1. public.group_ledger_opening_snapshots
--       2. public.group_fund_opening_snapshots
--       3. public.member_fund_opening_snapshots
--       4. public.member_ledger_opening_snapshots
--       5. public.member_settlement_pair_opening_snapshots
--   - Enables RLS and grants read-only (SELECT) access strictly to active members
--     of each snapshot's group via public.is_group_member(group_id).
--   - Blocks all direct client INSERT, UPDATE, DELETE, and TRUNCATE access.
--   - Does NOT modify, move, or delete any existing financial records.
--   - Does NOT implement archive execution RPCs or alter existing financial
--     calculation functions, triggers, or lifecycle behavior yet.
-- ============================================================================

BEGIN;

-- 1. Group Archive Cutoff Column & Composite Key Prerequisite
ALTER TABLE public.groups
  ADD COLUMN IF NOT EXISTS archived_through_date DATE;

CREATE INDEX IF NOT EXISTS idx_groups_archived_through_date
  ON public.groups(archived_through_date)
  WHERE archived_through_date IS NOT NULL;

-- Ensure group_funds has an equivalent valid, non-partial unique constraint or
-- unique index on exactly (group_id, id) for composite (group_id, fund_id) FKs,
-- without failing or creating duplicate indexes if one already exists under any name.
DO $$
DECLARE
  v_relid REGCLASS := to_regclass('public.group_funds');
  v_group_attnum SMALLINT;
  v_id_attnum SMALLINT;
  v_has_equiv_key BOOLEAN := FALSE;
BEGIN
  SELECT attnum INTO v_group_attnum
  FROM pg_attribute
  WHERE attrelid = v_relid AND attname = 'group_id' AND NOT attisdropped;

  SELECT attnum INTO v_id_attnum
  FROM pg_attribute
  WHERE attrelid = v_relid AND attname = 'id' AND NOT attisdropped;

  SELECT (
    EXISTS (
      SELECT 1
      FROM pg_constraint c
      JOIN pg_index i ON i.indexrelid = c.conindid
      WHERE c.conrelid = v_relid
        AND c.contype IN ('u', 'p')
        AND c.convalidated
        AND NOT c.condeferrable
        AND c.conkey = ARRAY[v_group_attnum, v_id_attnum]::SMALLINT[]
        AND i.indisunique
        AND i.indisvalid
        AND i.indpred IS NULL
        AND i.indexprs IS NULL
    )
    OR EXISTS (
      SELECT 1
      FROM pg_index i
      WHERE i.indrelid = v_relid
        AND i.indisunique
        AND i.indisvalid
        AND i.indisready
        AND i.indimmediate
        AND i.indpred IS NULL
        AND i.indexprs IS NULL
        AND i.indnkeyatts = 2
        AND i.indkey[0] = v_group_attnum
        AND i.indkey[1] = v_id_attnum
    )
  )
  INTO v_has_equiv_key;

  IF NOT coalesce(v_has_equiv_key, FALSE) THEN
    ALTER TABLE public.group_funds
      ADD CONSTRAINT group_funds_group_id_id_unique UNIQUE (group_id, id);
  END IF;
END
$$;

-- 2. Group-Level Opening Ledger & Closed-Loan Totals (1 row per archived group)
CREATE TABLE IF NOT EXISTS public.group_ledger_opening_snapshots (
  group_id UUID PRIMARY KEY REFERENCES public.groups(id) ON DELETE CASCADE,
  archived_through_date DATE NOT NULL,
  opening_former_member_contributions NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_former_member_contributions >= 0),
  opening_fund_added NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_fund_added >= 0),
  opening_fund_deducted NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_fund_deducted >= 0),
  opening_fund_returned NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_fund_returned >= 0),
  opening_total_expenses NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_total_expenses >= 0),
  opening_paid_from_fund NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_paid_from_fund >= 0),
  opening_total_paid_personally NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_total_paid_personally >= 0),
  opening_loan_total_issued NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_loan_total_issued >= 0),
  opening_loan_total_repaid NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_loan_total_repaid >= 0),
  opening_loan_total_written_off_debt NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_loan_total_written_off_debt >= 0),
  opening_loan_settled_count INT NOT NULL DEFAULT 0 CHECK (opening_loan_settled_count >= 0),
  opening_loan_written_off_count INT NOT NULL DEFAULT 0 CHECK (opening_loan_written_off_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Per-Fund Opening Cash & Adjustment Totals (1 row per (group_id, fund_id))
CREATE TABLE IF NOT EXISTS public.group_fund_opening_snapshots (
  group_id UUID NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  fund_id UUID NOT NULL,
  archived_through_date DATE NOT NULL,
  opening_added NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_added >= 0),
  opening_member_added NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_member_added >= 0),
  opening_member_deducted NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_member_deducted >= 0),
  opening_deducted NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_deducted >= 0),
  opening_returned NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_returned >= 0),
  opening_spent NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_spent >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (group_id, fund_id),
  CONSTRAINT group_fund_opening_snapshots_fund_fk
    FOREIGN KEY (group_id, fund_id)
    REFERENCES public.group_funds(group_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_group_fund_opening_snapshots_fund
  ON public.group_fund_opening_snapshots(fund_id);

-- 4. Per-Fund, Per-Member Opening Contribution Adjustments (preserves non-linear max(0, ...) clamp)
-- Note: member_id intentionally has no FK to profiles/group_members so anonymized
--       'Former Member' UUIDs and departed members remain preserved.
CREATE TABLE IF NOT EXISTS public.member_fund_opening_snapshots (
  group_id UUID NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  fund_id UUID NOT NULL,
  member_id UUID NOT NULL,
  archived_through_date DATE NOT NULL,
  opening_member_added NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_member_added >= 0),
  opening_member_deducted NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_member_deducted >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (group_id, fund_id, member_id),
  CONSTRAINT member_fund_opening_snapshots_fund_fk
    FOREIGN KEY (group_id, fund_id)
    REFERENCES public.group_funds(group_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_member_fund_opening_snapshots_group_member
  ON public.member_fund_opening_snapshots(group_id, member_id);

CREATE INDEX IF NOT EXISTS idx_member_fund_opening_snapshots_fund
  ON public.member_fund_opening_snapshots(fund_id);

-- 5. Per-Member Opening Personal Payments, High-Precision Fair Share, Fund Returns & Closed Loan History
-- Note: opening_fair_share uses NUMERIC(20,8) to avoid 0.5 boundary rounding drift across periods.
CREATE TABLE IF NOT EXISTS public.member_ledger_opening_snapshots (
  group_id UUID NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  member_id UUID NOT NULL,
  archived_through_date DATE NOT NULL,
  opening_personal_payments NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_personal_payments >= 0),
  opening_fair_share NUMERIC(20,8) NOT NULL DEFAULT 0 CHECK (opening_fair_share >= 0),
  opening_fund_returns_received NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_fund_returns_received >= 0),
  opening_lent_original NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_lent_original >= 0),
  opening_lent_repaid NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_lent_repaid >= 0),
  opening_lent_written_off NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_lent_written_off >= 0),
  opening_borrowed_original NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_borrowed_original >= 0),
  opening_borrowed_repaid NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_borrowed_repaid >= 0),
  opening_borrowed_written_off NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_borrowed_written_off >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (group_id, member_id)
);

CREATE INDEX IF NOT EXISTS idx_member_ledger_opening_snapshots_member
  ON public.member_ledger_opening_snapshots(member_id);

-- 6. Directed Pairwise Settlement Opening Totals (preserves dynamic activeMemberIds filtering)
CREATE TABLE IF NOT EXISTS public.member_settlement_pair_opening_snapshots (
  group_id UUID NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  from_member_id UUID NOT NULL,
  to_member_id UUID NOT NULL,
  archived_through_date DATE NOT NULL,
  opening_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (opening_amount >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (group_id, from_member_id, to_member_id),
  CONSTRAINT member_settlement_pair_opening_no_self CHECK (from_member_id <> to_member_id)
);

CREATE INDEX IF NOT EXISTS idx_member_settlement_pair_opening_to
  ON public.member_settlement_pair_opening_snapshots(group_id, to_member_id);

CREATE INDEX IF NOT EXISTS idx_member_settlement_pair_opening_members
  ON public.member_settlement_pair_opening_snapshots(from_member_id, to_member_id);

-- 7. Row Level Security & Strict Least-Privilege Permissions
ALTER TABLE public.group_ledger_opening_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_fund_opening_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_fund_opening_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_ledger_opening_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_settlement_pair_opening_snapshots ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  public.group_ledger_opening_snapshots,
  public.group_fund_opening_snapshots,
  public.member_fund_opening_snapshots,
  public.member_ledger_opening_snapshots,
  public.member_settlement_pair_opening_snapshots
FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE
  public.group_ledger_opening_snapshots,
  public.group_fund_opening_snapshots,
  public.member_fund_opening_snapshots,
  public.member_ledger_opening_snapshots,
  public.member_settlement_pair_opening_snapshots
TO authenticated;

GRANT ALL ON TABLE
  public.group_ledger_opening_snapshots,
  public.group_fund_opening_snapshots,
  public.member_fund_opening_snapshots,
  public.member_ledger_opening_snapshots,
  public.member_settlement_pair_opening_snapshots
TO service_role;

DROP POLICY IF EXISTS group_ledger_opening_snapshots_select_group_only
  ON public.group_ledger_opening_snapshots;
CREATE POLICY group_ledger_opening_snapshots_select_group_only
  ON public.group_ledger_opening_snapshots
  FOR SELECT
  TO authenticated
  USING (public.is_group_member(group_id));

DROP POLICY IF EXISTS group_fund_opening_snapshots_select_group_only
  ON public.group_fund_opening_snapshots;
CREATE POLICY group_fund_opening_snapshots_select_group_only
  ON public.group_fund_opening_snapshots
  FOR SELECT
  TO authenticated
  USING (public.is_group_member(group_id));

DROP POLICY IF EXISTS member_fund_opening_snapshots_select_group_only
  ON public.member_fund_opening_snapshots;
CREATE POLICY member_fund_opening_snapshots_select_group_only
  ON public.member_fund_opening_snapshots
  FOR SELECT
  TO authenticated
  USING (public.is_group_member(group_id));

DROP POLICY IF EXISTS member_ledger_opening_snapshots_select_group_only
  ON public.member_ledger_opening_snapshots;
CREATE POLICY member_ledger_opening_snapshots_select_group_only
  ON public.member_ledger_opening_snapshots
  FOR SELECT
  TO authenticated
  USING (public.is_group_member(group_id));

DROP POLICY IF EXISTS member_settlement_pair_opening_snapshots_select_group_only
  ON public.member_settlement_pair_opening_snapshots;
CREATE POLICY member_settlement_pair_opening_snapshots_select_group_only
  ON public.member_settlement_pair_opening_snapshots
  FOR SELECT
  TO authenticated
  USING (public.is_group_member(group_id));

COMMIT;
