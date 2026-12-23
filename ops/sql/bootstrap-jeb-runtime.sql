-- Optional, after --role jeb-migrate, as the owner of a dedicated Jeb DB.
-- Supply three dedicated logins with psql -v ingest_role=... -v reason_role=...
-- -v publish_role=... . Reapply after migration or a --no-acl restore.
-- Keep the read-only policy in preflight-jeb-runtime.sql in sync with grants below.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL jeb.ingest_role = :'ingest_role';
SET LOCAL jeb.reason_role = :'reason_role';
SET LOCAL jeb.publish_role = :'publish_role';

DO $$
DECLARE
  workers text[] := ARRAY[current_setting('jeb.ingest_role'),
                          current_setting('jeb.reason_role'),
                          current_setting('jeb.publish_role')];
BEGIN
  IF (SELECT count(*) FROM pg_roles r
      WHERE r.rolname::text = ANY(workers)
        AND r.rolcanlogin AND r.rolname NOT IN (session_user, current_user)
        AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
        AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
        AND NOT has_database_privilege(r.oid, current_database(), 'CREATE, TEMP')
        AND NOT has_schema_privilege(r.oid, 'public', 'CREATE')
        AND NOT EXISTS (
          SELECT FROM pg_shdepend
          WHERE refclassid = 'pg_authid'::regclass AND refobjid = r.oid AND deptype = 'o'
        )
     ) <> 3 THEN
    RAISE EXCEPTION 'Expected three distinct unprivileged logins without memberships, ownership, CREATE or TEMP';
  END IF;
END $$;

-- Remove old grants before rebuilding the policy. Table revocation includes
-- column grants and, on PostgreSQL 17+, MAINTAIN. Never cascade to other logins.
REVOKE ALL ON DATABASE :"DBNAME" FROM :"ingest_role", :"reason_role", :"publish_role";
REVOKE ALL ON SCHEMA public FROM :"ingest_role", :"reason_role", :"publish_role";
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM :"ingest_role", :"reason_role", :"publish_role";
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM :"ingest_role", :"reason_role", :"publish_role";

-- Extension routines can belong to the server admin. Only touch routines
-- with direct worker grants. The audit below catches grants we cannot revoke.
SELECT format('REVOKE ALL ON ROUTINE %s FROM %I, %I, %I', p.oid::regprocedure,
              :'ingest_role', :'reason_role', :'publish_role')
FROM pg_proc p
WHERE p.pronamespace = 'public'::regnamespace AND EXISTS (
  SELECT FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
  WHERE r.rolname IN (:'ingest_role', :'reason_role', :'publish_role')
)
\gexec

-- Restores with --no-acl reinstate default PUBLIC EXECUTE.
REVOKE EXECUTE ON FUNCTION public.trip_scout_switch(),
  public.enqueue_interaction_tag(text, text, text) FROM PUBLIC;

DO $$
DECLARE
  db_id oid := (SELECT oid FROM pg_database WHERE datname = current_database());
BEGIN
  -- PostgreSQL may only warn when another grantor's privileges survive.
  -- Check for any remaining direct ACL, including grants in other schemas
  -- and on tablespaces or server parameters (dbid 0). Grants in other
  -- databases are an operator check, see deployment-topology.md.
  IF EXISTS (
    SELECT FROM pg_shdepend d JOIN pg_roles r ON r.oid = d.refobjid
    WHERE d.refclassid = 'pg_authid'::regclass AND d.deptype = 'a'
      AND (d.dbid = db_id OR (d.dbid = 0 AND (d.classid <> 'pg_database'::regclass OR d.objid = db_id)))
      AND r.rolname IN (current_setting('jeb.ingest_role'), current_setting('jeb.reason_role'),
                        current_setting('jeb.publish_role'))
  ) THEN
    RAISE EXCEPTION 'Unexpected worker privileges remain after reset';
  END IF;

  -- Only migrations 119 and 123 grant PUBLIC read access. Never silently
  -- accept inherited access or a partial GRANT on another owner's table.
  IF EXISTS (
    SELECT FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','f','S')
      AND (NOT pg_has_role(c.relowner, 'USAGE') OR EXISTS (
        SELECT FROM aclexplode(c.relacl) a WHERE a.grantee = 0
          AND (a.privilege_type <> 'SELECT' OR c.relname NOT IN ('maintenance_windows','publisher_history_cutover'))
      ) OR EXISTS (
        SELECT FROM pg_attribute col CROSS JOIN aclexplode(col.attacl) a
        WHERE col.attrelid = c.oid AND a.grantee = 0
      ))
  ) THEN
    RAISE EXCEPTION 'Unexpected table ownership or PUBLIC grants in the Jeb database';
  END IF;

  -- PUBLIC also reaches the workers through another schema or through
  -- default privileges on future objects. Schema USAGE gates every object
  -- inside, including default EXECUTE on SECURITY DEFINER routines. Global
  -- function and type defaults only restate the built-in PUBLIC privilege.
  IF EXISTS (
    SELECT FROM pg_namespace n
    WHERE n.nspname NOT IN ('public', 'information_schema') AND n.nspname !~ '^pg_'
      AND has_schema_privilege('public', n.oid, 'USAGE, CREATE')
  ) OR EXISTS (
    SELECT FROM pg_default_acl d CROSS JOIN aclexplode(d.defaclacl) a
    WHERE a.grantee = 0 AND NOT (d.defaclnamespace = 0 AND d.defaclobjtype IN ('f', 'T'))
  ) THEN
    RAISE EXCEPTION 'Unexpected PUBLIC access to another schema or PUBLIC default privileges';
  END IF;

  -- PostgreSQL grants PUBLIC nothing on tablespaces or server parameters.
  IF EXISTS (SELECT FROM pg_tablespace CROSS JOIN aclexplode(spcacl) a WHERE a.grantee = 0)
    OR EXISTS (SELECT FROM pg_parameter_acl CROSS JOIN aclexplode(paracl) a WHERE a.grantee = 0) THEN
    RAISE EXCEPTION 'Unexpected PUBLIC privileges on a tablespace or server parameter';
  END IF;
END $$;

GRANT CONNECT ON DATABASE :"DBNAME" TO :"ingest_role", :"reason_role", :"publish_role";
GRANT USAGE ON SCHEMA public TO :"ingest_role", :"reason_role", :"publish_role";
GRANT SELECT (id, filename) ON public.migrations TO :"ingest_role", :"reason_role", :"publish_role";
GRANT SELECT ON public.personas, public.persona_switches, public.switches, public.kill_switch,
  public.handled_mentions TO :"ingest_role", :"reason_role", :"publish_role";

-- Persona column defaults run on INSERT, including on databases where the
-- owner has revoked the default PUBLIC EXECUTE on these invoker functions.
GRANT EXECUTE ON FUNCTION public.persona_default_bot_pk(), public.persona_default_version(),
  public.persona_default_manifest_hash() TO :"ingest_role", :"reason_role", :"publish_role";

-- Ingest claims mentions and enqueues work. It cannot edit either queue.
GRANT SELECT ON public.maintenance_windows, public.publisher_history_cutover TO :"ingest_role";
GRANT SELECT, INSERT, UPDATE ON public.cursor_state TO :"ingest_role";
GRANT INSERT, UPDATE (status, root_uri, author, source_uri, updated_at)
  ON public.handled_mentions TO :"ingest_role";
GRANT SELECT (id, mention_key, status, claimed_at), INSERT ON public.work_queue TO :"ingest_role";
GRANT SELECT (mention_key, status) ON public.publish_requests TO :"ingest_role";
GRANT USAGE ON SEQUENCE public.work_queue_id_seq TO :"ingest_role";

-- Reason consumes work and enqueues replies and weekly articles. FOR UPDATE
-- in weekly admission needs UPDATE on at least one publication column.
GRANT SELECT, INSERT, UPDATE ON public.work_queue, public.user_optouts, public.evidence,
  public.debug_state, public.web_queries, public.weekly_posts, public.feedback_items TO :"reason_role";
-- Weekly admission inserts its own record. Workers never rewrite a reply URI.
GRANT INSERT (mention_key, status, author, bot_id, reply_uri),
  UPDATE (status, root_uri, skip_reason, fallback_reason, notice_suppressed, quota_notice, updated_at)
  ON public.handled_mentions TO :"reason_role";
GRANT SELECT, INSERT (mention_key, parent_uri, content, evidence_id, fail_first_attempt,
  categories, replace_post_id, standalone, post_kind, attachments, collection_id, approved_by)
  ON public.publish_requests TO :"reason_role", :"publish_role";
GRANT UPDATE (updated_at) ON public.publish_requests TO :"reason_role";
GRANT SELECT, INSERT ON public.rate_limit_events, public.operator_flags, public.tracked_projects TO :"reason_role";
GRANT INSERT ON public.routing_audit, public.scout_canary TO :"reason_role";
GRANT SELECT, INSERT, DELETE ON public.knowledge_answer_evidence, public.scout_queries TO :"reason_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON public.token_usage TO :"reason_role";
GRANT SELECT ON public.blacklist, public.knowledge_sources, public.knowledge_documents,
  public.knowledge_chunks, public.corrections TO :"reason_role";
GRANT USAGE ON SEQUENCE public.work_queue_id_seq, public.evidence_id_seq, public.web_queries_id_seq,
  public.feedback_items_id_seq, public.routing_audit_id_seq, public.scout_canary_id_seq,
  public.knowledge_answer_evidence_id_seq, public.scout_queries_id_seq, public.token_usage_id_seq
  TO :"reason_role";

-- Reason can only trip Scout and request automatic interaction tags.
GRANT EXECUTE ON FUNCTION public.trip_scout_switch(),
  public.enqueue_interaction_tag(text, text, text) TO :"reason_role";
-- The publisher serves the admin listener.
GRANT INSERT, UPDATE (on_flag, updated_at) ON public.switches TO :"publish_role";
GRANT UPDATE (disabled) ON public.kill_switch TO :"publish_role";

-- Publication, reconciliation, collection updates and draft approval.
GRANT UPDATE (status, attempts, reserving_claims, claim_token, claim_send_started, updated_at,
  write_target, recovery_action, last_error, next_attempt_at, scrubbed, categories,
  fail_first_attempt, tag_uris, tag_attempts, confirmed_reply_uri) ON public.publish_requests TO :"publish_role";
GRANT SELECT, INSERT, UPDATE ON public.published TO :"publish_role";
GRANT USAGE ON SEQUENCE public.publish_requests_id_seq TO :"reason_role", :"publish_role";
GRANT UPDATE (status, reply_uri, updated_at) ON public.handled_mentions TO :"publish_role";
GRANT SELECT, UPDATE (phase_ms, voice_violations) ON public.evidence TO :"publish_role";
GRANT SELECT, UPDATE (status, attempts, claim_token, claim_send_started, tag_uri,
  last_error, next_attempt_at, updated_at) ON public.artifact_tags TO :"publish_role";
GRANT SELECT, UPDATE ON public.drafts, public.weekly_posts, public.weekly_legacy_recoveries TO :"publish_role";
GRANT SELECT, UPDATE (included_in_post_uri) ON public.feedback_items TO :"publish_role";
-- Startup reconciliation and standalone completion both upsert the rule
-- metadata. Changes to membership use pending_items and collection_items.
GRANT SELECT, INSERT (collection_key, title, description, match_series, match_self_tag),
  UPDATE (title, description, match_series, match_self_tag, pending_items)
  ON public.collection_rules TO :"publish_role";
GRANT SELECT, INSERT, DELETE ON public.collection_items TO :"publish_role";
GRANT SELECT ON public.tracked_projects TO :"publish_role";

DO $$
DECLARE
  worker oid;
  reason oid := (SELECT oid FROM pg_roles WHERE rolname = current_setting('jeb.reason_role'));
  helpers oid[] := ARRAY['public.trip_scout_switch()'::regprocedure,
                          'public.enqueue_interaction_tag(text,text,text)'::regprocedure];
BEGIN
  FOR worker IN SELECT oid FROM pg_roles
                WHERE rolname IN (current_setting('jeb.ingest_role'), current_setting('jeb.reason_role'),
                                  current_setting('jeb.publish_role'))
  LOOP
    IF NOT has_database_privilege(worker, current_database(), 'CONNECT')
      OR NOT has_schema_privilege(worker, 'public', 'USAGE')
      OR has_database_privilege(worker, current_database(), 'CONNECT WITH GRANT OPTION')
      OR has_schema_privilege(worker, 'public', 'USAGE WITH GRANT OPTION') THEN
      RAISE EXCEPTION 'Missing or excessive worker database or schema grants';
    END IF;
  END LOOP;

  -- Ordinary invoker functions can retain default EXECUTE. Elevated
  -- functions must never be public, even when proacl is NULL.
  IF EXISTS (
    SELECT FROM pg_proc p
    CROSS JOIN aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    WHERE p.pronamespace = 'public'::regnamespace AND (
      (p.prosecdef AND a.grantee = 0)
      OR (p.oid = ANY(helpers) AND (
        NOT p.prosecdef OR NOT has_function_privilege(reason, p.oid, 'EXECUTE')
        OR (a.grantee <> p.proowner AND (a.grantee <> reason OR a.is_grantable))
      ))
    )
  ) THEN
    RAISE EXCEPTION 'Missing or excessive worker function privileges';
  END IF;
END $$;

COMMIT;
