-- Stage C1a/C1b: Snapshot pre-maintenance switch state and stop new mention
-- intake + new weekly scheduling (`consumption`, `weekly_schedule`) while
-- keeping `weekly`, `generation`, `replies`, `global`, and `kill_switch`
-- untouched so already-accepted work_queue, publish_requests (including queued
-- weekly posts), and artifact_tags rows drain cleanly BEFORE global pause.
--
-- Serialized with maintenance-global-pause.sql and
-- maintenance-restore-switches.sql via pg_advisory_xact_lock(2026121001).
-- Before C1 on a legacy scheduler without weekly_schedule, disable scheduling
-- with JEB_WEEKLY_ENABLED=0 as described in docs/ops/infra-handoff.md.
-- Idempotent: re-running preserves the original pre-maintenance snapshot
-- (`ON CONFLICT (id) DO NOTHING`) and derives `window_start_ms` from the
-- persisted `captured_at` timestamp so retries return the exact same start.
--
-- Usage:
--   psql "$JEB_DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/sql/maintenance-pause-drain.sql

BEGIN;

SELECT pg_advisory_xact_lock(2026121001);

CREATE TABLE IF NOT EXISTS public.maintenance_switch_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  captured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  kill_switch_disabled BOOLEAN NOT NULL,
  switch_flags JSONB NOT NULL
);

INSERT INTO public.maintenance_switch_snapshot (id, kill_switch_disabled, switch_flags)
SELECT
  1,
  COALESCE((SELECT disabled FROM public.kill_switch WHERE id = 1), FALSE),
  COALESCE((SELECT jsonb_object_agg(name, on_flag) FROM public.switches), '{}'::jsonb)
ON CONFLICT (id) DO NOTHING;

-- Stop new mention intake and new weekly scheduling only. Leave `weekly`,
-- `global`, `generation`, `replies`, and `kill_switch` untouched so in-flight
-- queues (including already-queued weekly posts) drain to zero.
INSERT INTO public.switches (name, on_flag, updated_at)
SELECT n, TRUE, now()
FROM unnest(ARRAY['consumption', 'weekly_schedule']) AS n
ON CONFLICT (name) DO UPDATE SET on_flag = TRUE, updated_at = now();

SELECT
  FLOOR(EXTRACT(EPOCH FROM captured_at) * 1000)::bigint AS window_start_ms,
  captured_at,
  kill_switch_disabled,
  switch_flags
FROM public.maintenance_switch_snapshot
WHERE id = 1;

SELECT
  (SELECT COUNT(*) FROM public.work_queue WHERE status IN ('queued', 'claimed')) AS active_work,
  (SELECT COUNT(*) FROM public.publish_requests WHERE status IN ('queued', 'retry', 'publishing')) AS active_publish,
  (SELECT COUNT(*) FROM public.publish_requests WHERE status = 'held') AS held_publishes,
  (SELECT COUNT(*) FROM public.artifact_tags WHERE status IN ('queued', 'retry', 'publishing', 'revoking')) AS active_artifact_tags,
  CASE
    WHEN EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'collection_rules' AND column_name = 'pending_items'
    ) THEN (
      SELECT COUNT(*) FROM public.collection_rules
      WHERE CASE
        WHEN jsonb_typeof(to_jsonb(collection_rules)->'pending_items') = 'array'
          THEN jsonb_array_length(to_jsonb(collection_rules)->'pending_items')
        ELSE 0
      END > 0
    )
    ELSE 0
  END AS pending_collection_updates;

COMMIT;
