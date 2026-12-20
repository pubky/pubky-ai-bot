-- Retire the writable view even on a database that already ran migration 125.
DROP VIEW public.scout_switch;

-- A successful write probe may only pause Scout. Only an operator can resume it.
CREATE FUNCTION public.trip_scout_switch()
RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $trip$
  INSERT INTO public.switches (name, on_flag) VALUES ('scout', TRUE)
  ON CONFLICT (name) DO UPDATE SET on_flag = TRUE, updated_at = now();
$trip$;
REVOKE EXECUTE ON FUNCTION public.trip_scout_switch() FROM PUBLIC;

-- Reason can request only interaction tags. The publisher still checks for a
-- published reply to the source mention. Reuse the owner path for its lock,
-- cross-epoch identity and cap. Keep the cap in sync with MAX_OPEN_TAGS.
CREATE FUNCTION public.enqueue_interaction_tag(target text, tag_label text, source_mention_uri text)
RETURNS boolean LANGUAGE sql VOLATILE STRICT SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $tag$
  SELECT public.approve_artifact_tag(target, tag_label, 'jeb-interaction:' || source_mention_uri, 5);
$tag$;
REVOKE EXECUTE ON FUNCTION public.enqueue_interaction_tag(text, text, text) FROM PUBLIC;
