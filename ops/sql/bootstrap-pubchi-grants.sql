-- Portable, idempotent least-privilege grants for the Pubchi runtime role
-- (Phase 2: run AFTER `node dist/main.js --role pubchi-migrate` exits 0).
--
-- Connect directly to the Pubchi database as pubchi_migrator (the table owner)
-- or the server admin:
--   psql "$PUBCHI_MIGRATOR_DATABASE_URL" \
--     -v runtime_role=pubchi_runtime \
--     -f ops/sql/bootstrap-pubchi-grants.sql
--
-- Exact least-privilege matrix (matches runtime SQL in packages/pubchi and
-- packages/bot-kit/src/scout):
--   public.pubchi_migrations   SELECT
--   public.switches            SELECT
--   public.kill_switch         SELECT
--   public.pubchi_nonces       SELECT, INSERT, DELETE
--   public.pubchi_budget_day   SELECT, INSERT, UPDATE
--   public.token_usage         INSERT (runtime only inserts in budget.ts)
--   public.scout_queries       SELECT, INSERT, DELETE (never UPDATE)
--   public.scout_queries_id_seq  USAGE, SELECT
--   public.token_usage_id_seq    USAGE, SELECT

\set ON_ERROR_STOP on

\if :{?runtime_role}
\else
\set runtime_role pubchi_runtime
\endif

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM :"runtime_role";
GRANT USAGE ON SCHEMA public TO :"runtime_role";

-- Reset existing table and sequence grants on public so re-runs cannot leave
-- stale or over-broad privileges behind.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM :"runtime_role";
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM :"runtime_role";

GRANT SELECT ON TABLE
  public.pubchi_migrations,
  public.switches,
  public.kill_switch
TO :"runtime_role";

GRANT SELECT, INSERT, DELETE ON TABLE
  public.pubchi_nonces
TO :"runtime_role";

GRANT SELECT, INSERT, UPDATE ON TABLE
  public.pubchi_budget_day
TO :"runtime_role";

GRANT INSERT ON TABLE
  public.token_usage
TO :"runtime_role";

GRANT SELECT, INSERT, DELETE ON TABLE
  public.scout_queries
TO :"runtime_role";

GRANT USAGE, SELECT ON SEQUENCE
  public.scout_queries_id_seq,
  public.token_usage_id_seq
TO :"runtime_role";
