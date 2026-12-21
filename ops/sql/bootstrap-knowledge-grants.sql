-- Run as an administrator in the Jeb database after migrations.
-- Supply an existing, dedicated login. The default is knowledge_reader.
-- psql -X "$ADMIN_DATABASE_URL" -v knowledge_role=knowledge_reader -f ops/sql/bootstrap-knowledge-grants.sql
\set ON_ERROR_STOP on
\if :{?knowledge_role}
\else
\set knowledge_role knowledge_reader
\endif

BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL knowledge.reader = :'knowledge_role';

DO $$
DECLARE
  reader text := current_setting('knowledge.reader');
  reader_id oid;
  db_id oid := (SELECT oid FROM pg_database WHERE datname = current_database());
  corpus regclass[] := ARRAY[
    'public.knowledge_sources'::regclass,
    'public.knowledge_documents'::regclass,
    'public.knowledge_chunks'::regclass
  ];
  offending text;
BEGIN
  SELECT oid INTO reader_id FROM pg_roles
  WHERE rolname::text = reader AND rolcanlogin
    AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
    AND rolname NOT IN (current_user, session_user);
  IF reader_id IS NULL OR EXISTS (SELECT FROM pg_auth_members WHERE member = reader_id) THEN
    RAISE EXCEPTION 'knowledge_role must be a dedicated, nonprivileged login without role memberships';
  END IF;

  -- Never repurpose an owner or a login with other grants in this database.
  IF EXISTS (
    SELECT FROM pg_shdepend
    WHERE refclassid = 'pg_authid'::regclass AND refobjid = reader_id
      AND (deptype = 'o' OR (deptype = 'a' AND dbid = db_id AND NOT (
        (classid = 'pg_namespace'::regclass AND objid = 'public'::regnamespace)
        OR (classid = 'pg_class'::regclass AND objid = ANY(corpus) AND objsubid = 0)
      )))
  ) THEN
    RAISE EXCEPTION 'knowledge_role owns objects or has unrelated database grants';
  END IF;

  EXECUTE format('ALTER ROLE %I IN DATABASE %I SET default_transaction_read_only = on', reader, current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), reader);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', reader);
  EXECUTE format('GRANT SELECT ON TABLE public.knowledge_sources, public.knowledge_documents, public.knowledge_chunks TO %I', reader);

  -- GRANT can issue a warning instead of an error. Verify all five direct
  -- grants, including reruns, without altering any existing PUBLIC privileges.
  IF EXISTS (
    SELECT
    FROM (
      SELECT datacl AS acl, 'CONNECT' AS allowed FROM pg_database WHERE oid = db_id
      UNION ALL
      SELECT nspacl, 'USAGE' FROM pg_namespace WHERE nspname = 'public'
      UNION ALL
      SELECT relacl, 'SELECT' FROM pg_class WHERE oid = ANY(corpus)
    ) obj
    LEFT JOIN LATERAL aclexplode(obj.acl) a ON a.grantee = reader_id
    WHERE a.privilege_type IS DISTINCT FROM obj.allowed OR a.is_grantable
  ) OR has_schema_privilege(reader_id, 'public', 'CREATE')
    OR has_database_privilege(reader_id, db_id, 'CREATE') THEN
    RAISE EXCEPTION 'knowledge_role grants missing or excessive';
  END IF;

  -- The ACL check above sees direct grants only. Reject what the login would
  -- inherit from PUBLIC and the reader refuses at startup: table or column
  -- writes on the corpus, MAINTAIN, and EXECUTE on a SECURITY DEFINER function.
  SELECT string_agg(t::text, ', ' ORDER BY t::text) INTO offending
  FROM unnest(corpus) AS t
  WHERE has_table_privilege(reader_id, t, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
    OR has_any_column_privilege(reader_id, t, 'INSERT, UPDATE, REFERENCES');
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'knowledge_role can write the corpus through PUBLIC on %', offending;
  END IF;
  -- PostgreSQL 16 rejects the name MAINTAIN, so only a newer server evaluates it.
  IF current_setting('server_version_num')::int >= 170000 THEN
    SELECT string_agg(t::text, ', ' ORDER BY t::text) INTO offending
    FROM unnest(corpus) AS t WHERE has_table_privilege(reader_id, t, 'MAINTAIN');
    IF offending IS NOT NULL THEN
      RAISE EXCEPTION 'knowledge_role can maintain the corpus through PUBLIC on %', offending;
    END IF;
  END IF;
  -- A SECURITY DEFINER function runs with its owner's privileges, so EXECUTE on
  -- one in a user schema is a write path.
  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text) INTO offending
  FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
  WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
    AND p.prosecdef AND has_function_privilege(reader_id, p.oid, 'EXECUTE');
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'knowledge_role can execute SECURITY DEFINER functions through PUBLIC: %', offending;
  END IF;
END $$;

COMMIT;
