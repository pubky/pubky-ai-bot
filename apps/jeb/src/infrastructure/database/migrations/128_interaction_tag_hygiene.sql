-- Function only, no data change. The publisher already refuses an invalid
-- label before signing. Refuse it here as well, so a reason login cannot
-- park oversized or malformed labels in the queue until then.
-- CREATE OR REPLACE keeps the owner and the existing EXECUTE grants.
CREATE OR REPLACE FUNCTION public.enqueue_interaction_tag(target text, tag_label text, source_mention_uri text)
RETURNS boolean LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $tag$
DECLARE
  source_key text := public.artifact_post_key(source_mention_uri);
  target_key text := public.artifact_post_key(target);
  uri text;
BEGIN
  -- Both caps require a fresh snapshot after an advisory lock wait. A caller
  -- using REPEATABLE READ or SERIALIZABLE could otherwise count stale rows.
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RETURN false;
  END IF;

  -- Match isValidOpenTagLabel: TAG_MAX_HYPHEN_WORDS words within
  -- TAG_STYLE_MAX_CHARS. The publisher applies the shorter protocol limit.
  IF length(tag_label) > 32 OR tag_label COLLATE "C" !~ '^[a-z0-9]+(-[a-z0-9]+){0,2}$' THEN
    RETURN false;
  END IF;

  -- Match tryParsePostUri. Only legacy URIs allow surrounding whitespace.
  -- Social v1 requires canonical z-base32 owners and Crockford timestamp IDs,
  -- including zero padding bits in the final character of each.
  FOREACH uri IN ARRAY ARRAY[target, source_mention_uri] LOOP
    IF strpos(uri, '/pub/social/v1/') > 0 THEN
      IF uri COLLATE "C" !~ '^pubky://[ybndrfg8ejkmcpqxot1uwisza345h769]{51}[yo]/pub/social/v1/posts/[0-9A-HJKMNP-TV-Z]{12}[02468ACEGJMPRTWY]$' THEN
        RETURN false;
      END IF;
    ELSIF public.artifact_post_key(uri) COLLATE "C" !~ '^pubky://[a-z0-9]{52}/pub/pubky[.]app/posts/[A-Z0-9]{13}$' THEN
      RETURN false;
    END IF;
  END LOOP;

  -- A valid legacy URI equals its key once the padding is stripped. Store
  -- that, as the publisher hashes the stripped URI into the tag ID anyway.
  IF strpos(target, '/pub/social/v1/') = 0 THEN
    target := target_key;
  END IF;
  IF strpos(source_mention_uri, '/pub/social/v1/') = 0 THEN
    source_mention_uri := source_key;
  END IF;

  -- MAX_INTERACTION_TARGETS reserves one of four places for the mention.
  -- Lock the source first, in the two-int namespace separate from the bigint
  -- post lock in approve_artifact_tag. Labels on the same post share a slot.
  IF target_key <> source_key THEN
    PERFORM pg_advisory_xact_lock(hashtext('jeb-interaction:'), hashtext(source_key));
    IF (SELECT count(DISTINCT post_key) FROM public.artifact_tags
        WHERE starts_with(approved_by, 'jeb-interaction:')
          AND status IN ('queued','retry','publishing','published','revoking')
          AND public.artifact_post_key(substr(approved_by, length('jeb-interaction:') + 1)) = source_key
          AND post_key NOT IN (source_key, target_key)) >= 3 THEN
      RETURN false;
    END IF;
  END IF;

  -- Keep the v0 or v1 spelling for publication and the MAX_OPEN_TAGS limit.
  RETURN public.approve_artifact_tag(target, tag_label, 'jeb-interaction:' || source_mention_uri, 5);
END;
$tag$;
REVOKE EXECUTE ON FUNCTION public.enqueue_interaction_tag(text, text, text) FROM PUBLIC;
