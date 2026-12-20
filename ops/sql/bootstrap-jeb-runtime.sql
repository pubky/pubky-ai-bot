-- Optional, after --role jeb-migrate, as the owner of a dedicated Jeb DB.
-- Supply three fresh logins with psql -v ingest_role=... -v reason_role=...
-- -v publish_role=... . Reapply after migration or a --no-acl restore.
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
        AND NOT EXISTS (SELECT FROM pg_class WHERE relowner = r.oid)
     ) <> 3 THEN
    RAISE EXCEPTION 'Expected three distinct unprivileged logins without memberships, ownership, CREATE or TEMP';
  END IF;
END $$;

GRANT CONNECT ON DATABASE :"DBNAME" TO :"ingest_role", :"reason_role", :"publish_role";
GRANT USAGE ON SCHEMA public TO :"ingest_role", :"reason_role", :"publish_role";
GRANT SELECT (id, filename) ON public.migrations TO :"ingest_role", :"reason_role", :"publish_role";
GRANT SELECT ON public.personas, public.persona_switches, public.switches, public.kill_switch,
  public.handled_mentions TO :"ingest_role", :"reason_role", :"publish_role";

-- Ingest claims mentions and enqueues work. It cannot edit either queue.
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
GRANT INSERT, UPDATE ON public.handled_mentions TO :"reason_role";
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

-- The Scout canary trips the scout switch. The publisher serves the admin listener.
GRANT SELECT, INSERT (name, on_flag), UPDATE (on_flag, updated_at) ON public.scout_switch TO :"reason_role";
GRANT INSERT, UPDATE (on_flag, updated_at) ON public.switches TO :"publish_role";
GRANT UPDATE (disabled) ON public.kill_switch TO :"publish_role";

-- Publication, reconciliation, collection updates and draft approval.
GRANT UPDATE (status, attempts, reserving_claims, claim_token, claim_send_started, updated_at,
  write_target, recovery_action, last_error, next_attempt_at, scrubbed, categories,
  fail_first_attempt, tag_uris, tag_attempts) ON public.publish_requests TO :"publish_role";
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

COMMIT;
