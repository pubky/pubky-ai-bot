-- Counts the claims made by a publisher that reserves its write target before the first PUT.
-- A release without reservations advances attempts alone, and that mismatch keeps the
-- homeserver history check on for the row.
ALTER TABLE publish_requests ADD COLUMN IF NOT EXISTS reserving_claims integer NOT NULL DEFAULT 0;
