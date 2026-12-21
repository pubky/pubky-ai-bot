import type pg from "pg";
import { KnowledgeStartupError } from "./startup-error.js";

// A read-only transaction default alone can be turned off by the client. Verify
// effective privileges as well, including grants inherited from PUBLIC.
export async function assertReadOnly(pool: pg.Pool): Promise<void> {
  const result = await pool.query<{ safe: boolean }>(`
    WITH user_schemas AS (
      SELECT oid FROM pg_namespace
      WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
    )
    SELECT current_user = session_user
      AND current_setting('default_transaction_read_only') = 'on'
      AND current_setting('transaction_read_only') = 'on'
      AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
      AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
      AND NOT has_database_privilege(current_database(), 'CREATE, CONNECT WITH GRANT OPTION, TEMP WITH GRANT OPTION')
      AND has_schema_privilege('public', 'USAGE')
      AND NOT has_schema_privilege('public', 'USAGE WITH GRANT OPTION')
      AND NOT EXISTS (
        SELECT FROM user_schemas
        WHERE has_schema_privilege(oid, 'CREATE')
          OR (oid <> 'public'::regnamespace AND has_schema_privilege(oid, 'USAGE'))
      )
      AND has_table_privilege('public.knowledge_sources', 'SELECT')
      AND has_table_privilege('public.knowledge_documents', 'SELECT')
      AND has_table_privilege('public.knowledge_chunks', 'SELECT')
      AND NOT EXISTS (
        SELECT FROM pg_class AS c JOIN user_schemas AS s ON s.oid = c.relnamespace
        WHERE CASE
          WHEN c.relkind = 'S' THEN has_sequence_privilege(c.oid, 'USAGE, SELECT, UPDATE')
          WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f') THEN
            has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
            -- PostgreSQL 16 rejects the name MAINTAIN even in a privilege list.
            OR CASE WHEN current_setting('server_version_num')::int >= 170000
              THEN has_table_privilege(c.oid, 'MAINTAIN') ELSE false END
            OR has_any_column_privilege(c.oid, 'INSERT, UPDATE, REFERENCES, SELECT WITH GRANT OPTION')
            OR (has_any_column_privilege(c.oid, 'SELECT')
              AND (s.oid <> 'public'::regnamespace OR c.relname NOT IN (
                'knowledge_sources', 'knowledge_documents', 'knowledge_chunks',
                'publisher_history_cutover', 'maintenance_windows')))
        END
      )
      -- A SECURITY DEFINER function runs with its owner's privileges, so EXECUTE
      -- on one is a write path. Other functions, including the pgvector and
      -- pg_trgm operators that search needs, run with the reader's privileges.
      AND NOT EXISTS (
        SELECT FROM pg_proc AS p JOIN user_schemas AS s ON s.oid = p.pronamespace
        WHERE (p.prosecdef AND has_function_privilege(p.oid, 'EXECUTE'))
          OR has_function_privilege(p.oid, 'EXECUTE WITH GRANT OPTION')
      ) AS safe
    FROM pg_roles AS r WHERE rolname = current_user
  `);
  if (result.rows[0]?.safe !== true) throw new KnowledgeStartupError("unsafe_database_role");
}
