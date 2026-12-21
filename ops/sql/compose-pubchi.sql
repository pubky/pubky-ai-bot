-- Local Compose only. The Postgres image creates the database and its owner.
-- Reuse the managed deployment's grants without changing an existing password.
\set ON_ERROR_STOP on
\getenv runtime_password PUBCHI_RUNTIME_PASSWORD
\getenv owner_password PGPASSWORD
SELECT :'runtime_password' ~ '^[A-Za-z0-9_-]+$'
   AND :'runtime_password' <> :'owner_password' AS valid_password
\gset
\if :valid_password
\else
  DO $$ BEGIN RAISE EXCEPTION 'Use a distinct URL-safe Pubchi runtime password (letters, digits, _ or -)'; END $$;
\endif

SELECT format('CREATE ROLE pubchi_runtime LOGIN NOINHERIT PASSWORD %L', :'runtime_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pubchi_runtime')
\gexec

-- An existing volume keeps its role; only the attribute is normalized.
ALTER ROLE pubchi_runtime NOINHERIT;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'pubchi_runtime'
             AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR NOT rolcanlogin))
     OR EXISTS (SELECT FROM pg_auth_members WHERE member = 'pubchi_runtime'::regrole) THEN
    RAISE EXCEPTION 'Expected an unprivileged pubchi_runtime login';
  END IF;
  -- Grants cannot contain a role that owns the database or anything in it.
  IF EXISTS (SELECT FROM pg_shdepend d JOIN pg_database db ON db.datname = current_database()
             WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = 'pubchi_runtime'::regrole
               AND d.deptype = 'o'
               AND (d.dbid = db.oid OR (d.classid = 'pg_database'::regclass AND d.objid = db.oid))) THEN
    RAISE EXCEPTION 'pubchi_runtime must not own the pubchi database or any object in it';
  END IF;
END $$;

REVOKE ALL ON DATABASE pubchi FROM PUBLIC;
REVOKE ALL ON DATABASE pubchi FROM pubchi_runtime;
GRANT CONNECT ON DATABASE pubchi TO pubchi_runtime;
\ir bootstrap-pubchi-grants.sql
