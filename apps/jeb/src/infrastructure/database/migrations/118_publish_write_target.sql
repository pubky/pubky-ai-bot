-- Rows queued by an older publisher have no target until recovery checks their prior write.
ALTER TABLE publish_requests ADD COLUMN IF NOT EXISTS write_target jsonb;
