-- ============================================================================
-- Migration 018: Enable Lifecycle Realtime Subscriptions
-- Forward migration on top of Migrations 001-017.
-- Adds public.profiles and public.departed_member_write_offs to the existing
-- supabase_realtime publication safely and idempotently so live forced-logout
-- updates and departed-member write-off changes propagate via Realtime.
--
-- Does NOT modify Migrations 001-017 or frontend files.
-- Does NOT alter RLS policies, table permissions, or financial logic.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_tbl TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    FOREACH v_tbl IN ARRAY ARRAY[
      'profiles',
      'departed_member_write_offs'
    ]
    LOOP
      IF to_regclass(format('public.%I', v_tbl)) IS NOT NULL
         AND NOT EXISTS (
           SELECT 1
           FROM pg_publication_tables
           WHERE pubname = 'supabase_realtime'
             AND schemaname = 'public'
             AND tablename = v_tbl
         ) THEN
        EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', v_tbl);
      END IF;
    END LOOP;
  END IF;
END $$;

COMMIT;
