-- Portable, idempotent PostgreSQL 16+ bootstrap for the Jeb database.
-- Run as the PostgreSQL server admin (superuser or managed-DB admin such as
-- Cloud SQL postgres) BEFORE starting Jeb or running pg_restore.
--
-- Usage:
--   psql "$ADMIN_DATABASE_URL" \
--     -v jeb_db=jeb \
--     -v jeb_role=jeb_app \
--     -v jeb_password='<generated-secret>' \
--     -f ops/sql/bootstrap-jeb.sql
--
-- After bootstrap, either:
--   1. Start Jeb with DATABASE_URL pointing at jeb_role (runs migrations at boot), or
--   2. Restore an existing dump with:
--      pg_restore --no-owner --no-acl --no-comments --role=jeb_app -d "$JEB_APP_DATABASE_URL" jeb.dump

\set ON_ERROR_STOP on

\if :{?jeb_db}
\else
\set jeb_db jeb
\endif

\if :{?jeb_role}
\else
\set jeb_role jeb_app
\endif

\if :{?jeb_password}
\else
DO $$ BEGIN RAISE EXCEPTION 'bootstrap-jeb.sql requires -v jeb_password=...'; END $$;
\endif

SELECT format(
  'CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L',
  :'jeb_role',
  :'jeb_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'jeb_role')
\gexec

SELECT format(
  'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L',
  :'jeb_role',
  :'jeb_password'
)
\gexec

-- Managed Postgres admins (e.g. cloudsqlsuperuser) need membership in the target
-- role before assigning database ownership.
SELECT format('GRANT %I TO %I', :'jeb_role', current_user)
WHERE NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
  AND current_user <> :'jeb_role'
\gexec

SELECT format('CREATE DATABASE %I OWNER %I', :'jeb_db', :'jeb_role')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'jeb_db')
\gexec

SELECT format('ALTER DATABASE %I OWNER TO %I', :'jeb_db', :'jeb_role')
\gexec

\connect :"jeb_db"

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

REVOKE CONNECT, TEMP ON DATABASE :"jeb_db" FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CONNECT, TEMP ON DATABASE :"jeb_db" TO :"jeb_role";
GRANT USAGE, CREATE ON SCHEMA public TO :"jeb_role";

-- Verify pgvector >= 0.8 is installed.
DO $$
DECLARE
  v text;
  parts int[];
BEGIN
  SELECT extversion INTO v FROM pg_extension WHERE extname = 'vector';
  IF v IS NULL THEN
    RAISE EXCEPTION 'vector extension missing';
  END IF;
  parts := string_to_array(regexp_replace(v, '[^0-9.].*$', ''), '.')::int[];
  IF coalesce(parts[1], 0) < 0 OR (coalesce(parts[1], 0) = 0 AND coalesce(parts[2], 0) < 8) THEN
    RAISE EXCEPTION 'pgvector >= 0.8 is required, found %', v;
  END IF;
END $$;
