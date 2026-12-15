-- A migrated article may have two public addresses. Keep both records for
-- collection history, but credit the request only to the same author's v1 post.
UPDATE public.published AS legacy
SET publish_request_id = NULL
FROM public.published AS social
WHERE legacy.publish_request_id = social.publish_request_id
  AND legacy.post_id = social.post_id
  AND legacy.uri = 'pubky://' || split_part(legacy.uri, '/', 3) || '/pub/pubky.app/posts/' || legacy.post_id
  AND social.uri = replace(legacy.uri, '/pub/pubky.app/posts/', '/pub/social/v1/posts/');

-- Other duplicates are ambiguous. Let PostgreSQL abort the migration (including
-- the change above) so the operator can reconcile them before retrying.
CREATE UNIQUE INDEX published_request_id_unique
  ON public.published (publish_request_id)
  WHERE publish_request_id IS NOT NULL;
