-- A work item can time out between claim and enqueue. Persist its actual parent
-- at claim time, alongside the historical, epoch-independent mention key.
ALTER TABLE handled_mentions ADD COLUMN IF NOT EXISTS source_uri TEXT;

-- Keep the address on which a post was seen while merging tag and mention
-- discoveries of the same post before and after its author migrates.
ALTER TABLE feedback_items ADD COLUMN IF NOT EXISTS post_key TEXT
  GENERATED ALWAYS AS (replace(post_uri, '/pub/social/v1/posts/', '/pub/pubky.app/posts/')) STORED;
-- Imports can already contain both public addresses. Keep the v1 row as the
-- live item and retain the original rows (including previous article links)
-- on it for provenance. No schema-wide rewrite of historical keys is needed.
ALTER TABLE feedback_items ADD COLUMN IF NOT EXISTS prior_sources JSONB;
WITH aliases AS (
  SELECT post_key,
         (array_agg(id ORDER BY (post_uri <> post_key) DESC, id))[1] AS keeper,
         min(detected_at) AS detected_at,
         (array_agg(week_key ORDER BY detected_at, id))[1] AS week_key,
         (array_agg(source ORDER BY detected_at, id))[1] AS source,
         (array_agg(included_in_post_uri ORDER BY detected_at, id)
           FILTER (WHERE included_in_post_uri IS NOT NULL))[1] AS included_in,
         (array_agg(quote ORDER BY length(quote) DESC, id)
           FILTER (WHERE btrim(quote) NOT IN ('', '[filtered]')))[1] AS quote,
         jsonb_agg(to_jsonb(f) - 'post_key' - 'prior_sources' ORDER BY id) AS originals
  FROM feedback_items f
  GROUP BY post_key HAVING count(*) > 1
), merged AS (
  UPDATE feedback_items f
  SET kinds = ARRAY(SELECT DISTINCT label FROM feedback_items original,
                      unnest(original.kinds) AS label WHERE original.post_key = a.post_key ORDER BY label),
      detected_at = a.detected_at, week_key = a.week_key, source = a.source,
      included_in_post_uri = a.included_in, quote = COALESCE(a.quote, f.quote), prior_sources = a.originals
  FROM aliases a WHERE f.id = a.keeper
  RETURNING f.post_key, f.id
)
DELETE FROM feedback_items duplicate USING merged
  WHERE duplicate.post_key = merged.post_key AND duplicate.id <> merged.id;

CREATE UNIQUE INDEX IF NOT EXISTS feedback_items_post_key ON feedback_items (post_key);
