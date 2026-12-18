-- Match String.prototype.trim() for existing accepted addresses, including the
-- Unicode separators and BOM. PostgreSQL btrim(text) removes only ASCII space.
CREATE OR REPLACE FUNCTION artifact_post_key(target text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $key$
  SELECT replace(btrim(target, U&'\0009\000a\000b\000c\000d\0020\00a0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200a\2028\2029\202f\205f\3000\feff'),
                 '/pub/social/v1/posts/', '/pub/pubky.app/posts/');
$key$;

-- Keep the approved spelling: the v0 tag ID includes the original target URI.
ALTER TABLE artifact_tags ADD COLUMN IF NOT EXISTS post_key text
  GENERATED ALWAYS AS (artifact_post_key(post_uri)) STORED;

-- Preserve every source spelling and tag URI for audit and future deletion.
-- Prefer an existing published tag, then an in-flight approval.
WITH ranked AS (
  SELECT id, row_number() OVER (
    PARTITION BY post_key, label
    ORDER BY CASE status WHEN 'published' THEN 0 WHEN 'publishing' THEN 1 ELSE 2 END, id
  ) AS rank
  FROM artifact_tags WHERE status IN ('queued','retry','publishing','published')
)
UPDATE artifact_tags a SET status = 'superseded', updated_at = now()
  FROM ranked r WHERE a.id = r.id AND r.rank > 1;

CREATE UNIQUE INDEX IF NOT EXISTS artifact_tags_active_post_key_label
  ON artifact_tags (post_key, label)
  WHERE status IN ('queued','retry','publishing','published','revoking');
CREATE INDEX IF NOT EXISTS artifact_tags_post_key_history ON artifact_tags (post_key, label, id DESC);

-- Separate commands are important. Under READ COMMITTED a waiter must see
-- approvals committed while it waited for the lock before counting the cap.
CREATE OR REPLACE FUNCTION approve_artifact_tag(target text, tag_label text, approver text, cap integer)
RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  identity_key text := artifact_post_key(target);
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(identity_key, 0));
  IF (SELECT count(*) FROM artifact_tags WHERE post_key = identity_key
      AND status IN ('queued','retry','publishing','published','revoking')) >= cap THEN
    RETURN false;
  END IF;
  INSERT INTO artifact_tags (post_uri, label, approved_by) VALUES (target, tag_label, approver)
    ON CONFLICT (post_key,label) WHERE status IN ('queued','retry','publishing','published','revoking') DO NOTHING;
  RETURN FOUND;
END;
$$;
