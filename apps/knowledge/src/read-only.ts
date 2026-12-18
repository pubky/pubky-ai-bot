import type pg from "pg";

// A read-only transaction default alone can be turned off by the client. Verify
// effective privileges as well, including grants inherited from PUBLIC.
export async function assertReadOnly(pool: pg.Pool): Promise<void> {
  const result = await pool.query<{ safe: boolean }>(`
    SELECT current_user = session_user
      AND current_setting('default_transaction_read_only') = 'on'
      AND current_setting('transaction_read_only') = 'on'
      AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
      AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
      AND NOT has_database_privilege(current_database(), 'CREATE')
      AND has_schema_privilege('public', 'USAGE')
      AND NOT has_schema_privilege('public', 'CREATE')
      AND has_table_privilege('public.knowledge_sources', 'SELECT')
      AND has_table_privilege('public.knowledge_documents', 'SELECT')
      AND has_table_privilege('public.knowledge_chunks', 'SELECT')
      AND NOT EXISTS (
        SELECT FROM pg_class AS c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND (has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
            OR has_any_column_privilege(c.oid, 'INSERT, UPDATE, REFERENCES')
            OR (has_any_column_privilege(c.oid, 'SELECT')
              AND c.relname NOT IN ('knowledge_sources', 'knowledge_documents', 'knowledge_chunks',
                'publisher_history_cutover', 'maintenance_windows')))
      ) AS safe
    FROM pg_roles AS r WHERE rolname = current_user
  `);
  if (result.rows[0]?.safe !== true) throw new Error("Knowledge requires a dedicated read-only corpus login");
}
