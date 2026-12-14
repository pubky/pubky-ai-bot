-- Maintenance-window tracking, least-privilege ingest access, and claim-token
-- fencing for cutover and rollback pause semantics:
-- 1. maintenance_switch_snapshot preserves exact pre-maintenance switches and
--    kill_switch state across pause/restore and pg_dump/pg_restore.
-- 2. maintenance_windows records verified [started_at_ms, ended_at_ms] windows
--    so ingest skips late-indexed Nexus notifications whose post timestamp
--    falls inside a completed maintenance window without skipping
--    pre-maintenance or post-maintenance mentions. Public SELECT mirrors
--    119_publish_recovery.sql so least-privilege ingest roles can read it.
-- 3. claim_token and claim_send_started fence deferrals strictly to the owning
--    claim and distinguish unstarted claims from actual homeserver send
--    attempts on both publish_requests and artifact_tags.

CREATE TABLE IF NOT EXISTS public.maintenance_switch_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  captured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  kill_switch_disabled BOOLEAN NOT NULL,
  switch_flags JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS public.maintenance_windows (
  id BIGSERIAL PRIMARY KEY,
  bot_id TEXT NOT NULL,
  nexus_url TEXT NOT NULL,
  started_at_ms BIGINT NOT NULL,
  ended_at_ms BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (started_at_ms >= 0 AND ended_at_ms >= started_at_ms)
);

CREATE INDEX IF NOT EXISTS idx_maintenance_windows_bot_nexus_end
  ON public.maintenance_windows (bot_id, nexus_url, ended_at_ms DESC);

GRANT SELECT ON public.maintenance_windows TO PUBLIC;

ALTER TABLE public.publish_requests
  ADD COLUMN IF NOT EXISTS claim_token BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS claim_send_started BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE public.artifact_tags
  ADD COLUMN IF NOT EXISTS claim_token BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS claim_send_started BOOLEAN NOT NULL DEFAULT TRUE;
