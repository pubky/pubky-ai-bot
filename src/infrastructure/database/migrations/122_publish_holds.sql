-- Run with the previous writers stopped. A held request must continue to
-- occupy both active slots, even when a legacy client tries to enqueue.
-- The migration transaction keeps the index swap and backfill atomic.
DROP INDEX IF EXISTS publish_requests_active_mention_key;
DROP INDEX IF EXISTS publish_requests_active_persona_mention;
CREATE UNIQUE INDEX publish_requests_active_mention_key ON publish_requests (mention_key)
  WHERE status IN ('queued', 'retry', 'publishing', 'published', 'held');
CREATE UNIQUE INDEX publish_requests_active_persona_mention ON publish_requests (persona_id, mention_key)
  WHERE status IN ('queued', 'retry', 'publishing', 'published', 'held');

UPDATE publish_requests
SET status = 'held', updated_at = now()
WHERE status = 'retry' AND recovery_action = 'hold';

-- Collect additions that arrive while a previous collection revision is busy.
ALTER TABLE collection_rules ADD COLUMN IF NOT EXISTS pending_items text[] NOT NULL DEFAULT '{}';
