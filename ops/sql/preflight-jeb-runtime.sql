-- Read-only companion to bootstrap-jeb-runtime.sql. Run as the actual worker
-- with psql -v worker=ingest|reason|publish. Only return fixed status codes.
-- Workers use unqualified table names. Capture their actual visibility
-- before pinning the catalog search path for the privilege checks.
SELECT ARRAY(
  SELECT oid FROM pg_catalog.pg_class
  WHERE relnamespace = 'public'::pg_catalog.regnamespace
    AND pg_catalog.pg_table_is_visible(oid)
) AS worker_visible
\gset
SET search_path = pg_catalog;

-- Reject memberships (including SET ROLE), ownership and elevated attributes
-- before comparing direct grants plus PUBLIC. Check the login, not a SET ROLE.
WITH login AS (
  SELECT oid FROM pg_roles
  WHERE rolname = session_user AND current_user = session_user AND rolcanlogin
    AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
    AND NOT current_setting('transaction_read_only')::boolean
    AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = pg_roles.oid)
    AND NOT EXISTS (
      SELECT FROM pg_shdepend
      WHERE refclassid = 'pg_authid'::regclass AND refobjid = pg_roles.oid AND deptype = 'o'
    )
    AND NOT has_database_privilege(current_database(), 'CONNECT WITH GRANT OPTION')
    AND NOT has_schema_privilege('public', 'USAGE WITH GRANT OPTION')
    AND NOT has_database_privilege(current_database(), 'CREATE, TEMP')
    AND NOT has_schema_privilege('public', 'CREATE')
    AND has_schema_privilege('public', 'USAGE')
),
-- A NULL column list means a whole-table, view or sequence grant.
policy(worker, objects, privileges, columns) AS (VALUES
  ('ingest', 'maintenance_windows publisher_history_cutover', 'SELECT', NULL),
  ('all', 'migrations', 'SELECT', 'id filename'),
  ('all', 'personas persona_switches switches kill_switch handled_mentions', 'SELECT', NULL),

  ('ingest', 'cursor_state', 'SELECT INSERT UPDATE', NULL),
  ('ingest', 'handled_mentions work_queue', 'INSERT', NULL),
  ('ingest', 'handled_mentions', 'UPDATE', 'status root_uri author source_uri updated_at'),
  ('ingest', 'work_queue', 'SELECT', 'id mention_key status claimed_at'),
  ('ingest', 'publish_requests', 'SELECT', 'mention_key status'),
  ('ingest', 'work_queue_id_seq', 'USAGE', NULL),

  ('reason', 'work_queue user_optouts evidence debug_state web_queries weekly_posts feedback_items', 'SELECT INSERT UPDATE', NULL),
  ('reason', 'handled_mentions', 'INSERT', 'mention_key status author bot_id reply_uri'),
  ('reason', 'handled_mentions', 'UPDATE', 'status root_uri skip_reason fallback_reason notice_suppressed quota_notice updated_at'),
  ('reason', 'publish_requests', 'UPDATE', 'updated_at'),
  ('reason', 'rate_limit_events operator_flags tracked_projects', 'SELECT INSERT', NULL),
  ('reason', 'routing_audit scout_canary', 'INSERT', NULL),
  ('reason', 'knowledge_answer_evidence scout_queries', 'SELECT INSERT DELETE', NULL),
  ('reason', 'token_usage', 'SELECT INSERT UPDATE DELETE', NULL),
  ('reason', 'blacklist knowledge_sources knowledge_documents knowledge_chunks corrections', 'SELECT', NULL),
  ('reason', 'work_queue_id_seq evidence_id_seq web_queries_id_seq feedback_items_id_seq routing_audit_id_seq', 'USAGE', NULL),
  ('reason', 'scout_canary_id_seq knowledge_answer_evidence_id_seq scout_queries_id_seq token_usage_id_seq', 'USAGE', NULL),

  ('reason publish', 'publish_requests', 'SELECT', NULL),
  ('reason publish', 'publish_requests', 'INSERT',
    'mention_key parent_uri content evidence_id fail_first_attempt categories replace_post_id standalone post_kind attachments collection_id approved_by'),
  ('reason publish', 'publish_requests_id_seq', 'USAGE', NULL),

  ('publish', 'switches', 'INSERT', NULL),
  ('publish', 'switches', 'UPDATE', 'on_flag updated_at'),
  ('publish', 'kill_switch', 'UPDATE', 'disabled'),
  ('publish', 'publish_requests', 'UPDATE',
    'status attempts reserving_claims claim_token claim_send_started updated_at write_target recovery_action last_error next_attempt_at scrubbed categories fail_first_attempt tag_uris tag_attempts confirmed_reply_uri'),
  ('publish', 'published', 'SELECT INSERT UPDATE', NULL),
  ('publish', 'handled_mentions', 'UPDATE', 'status reply_uri updated_at'),
  ('publish', 'evidence artifact_tags feedback_items collection_rules tracked_projects', 'SELECT', NULL),
  ('publish', 'evidence', 'UPDATE', 'phase_ms voice_violations'),
  ('publish', 'artifact_tags', 'UPDATE', 'status attempts claim_token claim_send_started tag_uri last_error next_attempt_at updated_at'),
  ('publish', 'drafts weekly_posts weekly_legacy_recoveries', 'SELECT UPDATE', NULL),
  ('publish', 'feedback_items', 'UPDATE', 'included_in_post_uri'),
  ('publish', 'collection_rules', 'INSERT', 'collection_key title description match_series match_self_tag'),
  ('publish', 'collection_rules', 'UPDATE', 'title description match_series match_self_tag pending_items'),
  ('publish', 'collection_items', 'SELECT INSERT DELETE', NULL)
),
expected AS (
  SELECT obj, priv, col
  FROM policy
  CROSS JOIN string_to_table(objects, ' ') obj
  CROSS JOIN string_to_table(privileges, ' ') priv
  LEFT JOIN string_to_table(columns, ' ') col ON true
  WHERE worker = 'all' OR :'worker' = ANY(string_to_array(worker, ' '))
),
objects AS (
  SELECT oid, relname::text, relacl FROM pg_class WHERE relnamespace = 'public'::regnamespace
),
actual AS (
  SELECT relname, a.privilege_type, col, a.grantee, a.is_grantable
  FROM (
    SELECT relname, NULL::text AS col, relacl AS acl FROM objects
    UNION ALL
    SELECT relname, attname::text, attacl FROM objects JOIN pg_attribute ON attrelid = objects.oid
    WHERE NOT attisdropped
  ) grants
  CROSS JOIN aclexplode(acl) a
  -- The operator checks the two PUBLIC reads separately. Every other
  -- PUBLIC grant is excessive even if the login has the same direct grant.
  WHERE a.grantee = (SELECT oid FROM login)
    OR (a.grantee = 0 AND NOT (
      relname IN ('maintenance_windows', 'publisher_history_cutover')
      AND privilege_type = 'SELECT' AND col IS NULL
    ))
),
-- Each direct routine grant should match its intended execution context.
helpers(signature, elevated) AS (VALUES
  ('public.persona_default_bot_pk()', false),
  ('public.persona_default_version()', false),
  ('public.persona_default_manifest_hash()', false),
  ('public.trip_scout_switch()', true),
  ('public.enqueue_interaction_tag(text,text,text)', true)
),
expected_routines AS (
  SELECT to_regprocedure(signature)::oid AS oid, elevated
  FROM helpers WHERE NOT elevated OR :'worker' = 'reason'
),
routine_grants AS (
  SELECT p.oid, p.prosecdef, a.grantee, a.is_grantable
  FROM pg_proc p
  CROSS JOIN aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
  WHERE p.pronamespace = 'public'::regnamespace
    AND (a.grantee = (SELECT oid FROM login) OR (a.grantee = 0 AND p.prosecdef))
),
-- Catch direct grants outside the objects audited above, including other
-- schemas and ALTER DEFAULT PRIVILEGES. pg_shdepend spans the cluster, so
-- also catch tablespaces and server parameters (dbid 0). Privileges on this
-- database are checked in login. Other databases are an operator check.
other_grants AS (
  SELECT FROM pg_shdepend d
  WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = (SELECT oid FROM login) AND d.deptype = 'a'
    AND CASE d.dbid
      WHEN 0 THEN d.classid <> 'pg_database'::regclass
      WHEN (SELECT oid FROM pg_database WHERE datname = current_database()) THEN NOT (
        (d.classid = 'pg_namespace'::regclass AND d.objid = 'public'::regnamespace)
        OR (d.classid = 'pg_class'::regclass AND d.objid IN (SELECT oid FROM objects))
        OR (d.classid = 'pg_proc'::regclass AND d.objid IN (SELECT oid FROM routine_grants))
      )
      ELSE false
    END
),
-- PUBLIC leaves no pg_shdepend entry. Schema USAGE gates every object in
-- another schema, including the default EXECUTE on its SECURITY DEFINER
-- routines, so any reachable user schema is excessive. Global function and
-- type defaults only restate PostgreSQL's built-in PUBLIC privilege.
public_grants AS (
  SELECT FROM pg_namespace n
  WHERE n.nspname NOT IN ('public', 'information_schema') AND n.nspname !~ '^pg_'
    AND has_schema_privilege(n.oid, 'USAGE, CREATE')
  UNION ALL
  SELECT FROM pg_default_acl d CROSS JOIN aclexplode(d.defaclacl) a
  WHERE a.grantee = 0 AND NOT (d.defaclnamespace = 0 AND d.defaclobjtype IN ('f', 'T'))
  UNION ALL
  -- PostgreSQL grants PUBLIC nothing on tablespaces or server parameters.
  SELECT FROM pg_tablespace CROSS JOIN aclexplode(spcacl) a WHERE a.grantee = 0
  UNION ALL
  SELECT FROM pg_parameter_acl CROSS JOIN aclexplode(paracl) a WHERE a.grantee = 0
)
SELECT CASE
  WHEN NOT EXISTS (SELECT FROM login)
    OR EXISTS (
      SELECT FROM expected JOIN objects ON objects.relname = expected.obj
      WHERE NOT (objects.oid = ANY(:'worker_visible'::oid[]))
    ) THEN 'unsafe_login'
  WHEN EXISTS (TABLE expected EXCEPT SELECT relname, privilege_type, col FROM actual WHERE grantee <> 0)
    OR EXISTS (TABLE expected_routines EXCEPT SELECT oid, prosecdef FROM routine_grants WHERE grantee <> 0)
    THEN 'privilege_missing'
  WHEN EXISTS (SELECT FROM other_grants) OR EXISTS (SELECT FROM public_grants)
    OR EXISTS (SELECT FROM actual WHERE is_grantable OR grantee = 0)
    OR EXISTS (SELECT FROM routine_grants WHERE is_grantable OR grantee = 0)
    OR EXISTS (SELECT oid, prosecdef FROM routine_grants EXCEPT TABLE expected_routines)
    OR EXISTS (SELECT relname, privilege_type, col FROM actual EXCEPT TABLE expected) THEN 'privilege_excessive'
  ELSE 'ok'
END;
