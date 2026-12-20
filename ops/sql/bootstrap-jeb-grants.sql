-- Idempotent post-restore grants for the Jeb database.
--
-- Restoring a head-119+ or head-123+ dump with `pg_restore --no-acl` preserves
-- public.migrations ledger rows while stripping table ACLs. Run this as the
-- Jeb schema owner (e.g. jeb_app) right after `pg_restore --no-acl` during
-- cutover (Stage C3) or rollback (Step 2) so least-privilege ingest and reason
-- roles retain SELECT access on public.maintenance_windows (migration 123) and
-- public.publisher_history_cutover (migration 119).
--
-- Usage:
--   psql "$JEB_DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/sql/bootstrap-jeb-grants.sql

BEGIN;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['publisher_history_cutover', 'maintenance_windows'] LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL
       AND NOT has_table_privilege('public', 'public.' || tbl, 'SELECT') THEN
      EXECUTE format('GRANT SELECT ON public.%I TO PUBLIC', tbl);
    END IF;
  END LOOP;
  -- A restore without ACLs also resets function privileges to PUBLIC EXECUTE.
  IF to_regprocedure('public.trip_scout_switch()') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.trip_scout_switch() FROM PUBLIC;
  END IF;
  IF to_regprocedure('public.enqueue_interaction_tag(text,text,text)') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.enqueue_interaction_tag(text,text,text) FROM PUBLIC;
  END IF;
END $$;

SELECT
  tbl AS table_name,
  CASE WHEN to_regclass('public.' || tbl) IS NOT NULL
       THEN has_table_privilege('public', 'public.' || tbl, 'SELECT')
       ELSE NULL
  END AS public_select_granted
FROM unnest(ARRAY['publisher_history_cutover', 'maintenance_windows']) AS tbl;

COMMIT;
