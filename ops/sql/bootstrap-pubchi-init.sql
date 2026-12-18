-- Portable, idempotent PostgreSQL 16+ bootstrap for the Pubchi database
-- (Phase 1: roles and database, run before starting the dedicated Pubchi migrator image).
--
-- Run as the PostgreSQL server admin (superuser or managed-DB admin):
--   psql "$ADMIN_DATABASE_URL" \
--     -v pubchi_db=pubchi \
--     -v migrator_role=pubchi_migrator \
--     -v runtime_role=pubchi_runtime \
--     -v migrator_password='<generated-secret>' \
--     -v runtime_password='<generated-secret>' \
--     -f ops/sql/bootstrap-pubchi-init.sql
--
-- Next steps:
--   1. Run the one-shot migrator (`node dist/pubchi-migrate.js`)
--      with DATABASE_URL connecting as migrator_role.
--   2. Run ops/sql/bootstrap-pubchi-grants.sql against pubchi_db as
--      migrator_role (or admin) to grant least-privilege runtime access.

\set ON_ERROR_STOP on

\if :{?pubchi_db}
\else
\set pubchi_db pubchi
\endif

\if :{?migrator_role}
\else
\set migrator_role pubchi_migrator
\endif

\if :{?runtime_role}
\else
\set runtime_role pubchi_runtime
\endif

\if :{?migrator_password}
\else
DO $$ BEGIN RAISE EXCEPTION 'bootstrap-pubchi-init.sql requires -v migrator_password=...'; END $$;
\endif

\if :{?runtime_password}
\else
DO $$ BEGIN RAISE EXCEPTION 'bootstrap-pubchi-init.sql requires -v runtime_password=...'; END $$;
\endif

SELECT format(
  'CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L',
  :'migrator_role',
  :'migrator_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'migrator_role')
\gexec

SELECT format(
  'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L',
  :'migrator_role',
  :'migrator_password'
)
\gexec

SELECT format(
  'CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L',
  :'runtime_role',
  :'runtime_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'runtime_role')
\gexec

SELECT format(
  'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L',
  :'runtime_role',
  :'runtime_password'
)
\gexec

SELECT format('GRANT %I TO %I', :'migrator_role', current_user)
WHERE NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
  AND current_user <> :'migrator_role'
\gexec

SELECT format('CREATE DATABASE %I OWNER %I', :'pubchi_db', :'migrator_role')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'pubchi_db')
\gexec

SELECT format('ALTER DATABASE %I OWNER TO %I', :'pubchi_db', :'migrator_role')
\gexec

\connect :"pubchi_db"

REVOKE CONNECT, TEMP ON DATABASE :"pubchi_db" FROM PUBLIC;
REVOKE TEMP ON DATABASE :"pubchi_db" FROM :"runtime_role";
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM :"runtime_role";

GRANT CONNECT, TEMP ON DATABASE :"pubchi_db" TO :"migrator_role";
GRANT CONNECT ON DATABASE :"pubchi_db" TO :"runtime_role";

GRANT USAGE, CREATE ON SCHEMA public TO :"migrator_role";
GRANT USAGE ON SCHEMA public TO :"runtime_role";
