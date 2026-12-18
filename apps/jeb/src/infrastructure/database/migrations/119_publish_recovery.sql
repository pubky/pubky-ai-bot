-- Existing or manually imported mentions still need the historical parent lookup.
ALTER TABLE handled_mentions ADD COLUMN IF NOT EXISTS publisher_tracks_reply boolean NOT NULL DEFAULT false;
-- Include terminal rows when checking for an older request for the same parent.
CREATE INDEX IF NOT EXISTS publish_requests_mention_history ON publish_requests (mention_key, id);
-- Held rows retain their active index slot and exclude the deadline fallback.
ALTER TABLE publish_requests ADD COLUMN IF NOT EXISTS recovery_action text
  CHECK (recovery_action IN ('hold', 'resume'));

-- Ingest only needs this public timestamp. Its role can keep migration history private.
CREATE TABLE IF NOT EXISTS public.publisher_history_cutover (
  singleton boolean PRIMARY KEY CHECK (singleton),
  started_at timestamptz NOT NULL
);
INSERT INTO public.publisher_history_cutover VALUES (true, now()) ON CONFLICT (singleton) DO NOTHING;
GRANT SELECT ON public.publisher_history_cutover TO PUBLIC;
