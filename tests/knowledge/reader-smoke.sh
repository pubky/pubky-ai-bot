#!/usr/bin/env bash
# Uses two locally built images and a disposable database on an isolated network.
set -euo pipefail
cd "$(dirname "$0")/../.."
jeb=${1:?supply Jeb image}
reader=${2:?supply Knowledge image}
major=${3:-16}
case "$major" in
  16) database_image=pgvector/pgvector:pg16@sha256:e6d8e5e37ceb25639628e11ca011b90ff6f2b7beb9c2698b2575f3b0038a4c30 ;;
  17) database_image=pgvector/pgvector:pg17@sha256:5b07d56d9dff59b4dcfa6bb385f1870c9c4a2f30389bab4444e8d361e0739061 ;;
  *) echo 'Choose PostgreSQL 16 or 17' >&2; exit 1 ;;
esac
network=$(docker network create --internal "knowledge-test-$$-$RANDOM")
db=
api=
cleanup() {
  local status=$?
  set +e
  if (( status != 0 )); then
    if [[ -n "$api" ]]; then docker logs --tail 80 "$api" >&2; fi
    if [[ -n "$db" ]]; then docker logs --tail 80 "$db" >&2; fi
  fi
  if [[ -n "$api" ]]; then docker rm -fv "$api" >/dev/null; fi
  if [[ -n "$db" ]]; then docker rm -fv "$db" >/dev/null; fi
  docker network rm "$network" >/dev/null
  exit "$status"
}
trap cleanup EXIT
db=$(docker run -d --network "$network" --network-alias db \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=jeb "$database_image")
sql() {
  docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 -U postgres -d jeb "$@"
}
for _ in {1..60}; do
  if docker exec "$db" pg_isready -q -h 127.0.0.1 -U postgres -d jeb; then break; fi
  sleep 1
done
if ! docker exec "$db" pg_isready -q -h 127.0.0.1 -U postgres -d jeb; then
  echo "Knowledge test database did not become ready within 60 attempts" >&2
  exit 1
fi
docker run --rm -i --network "$network" --entrypoint node "$jeb" --input-type=module <<'JS'
import { Store } from "./apps/jeb/dist/db.js";
const store = new Store("postgres://postgres@db/jeb");
try { await store.migrate("a".repeat(52)); } finally { await store.close(); }
JS
sql <<'SQL'
REVOKE CONNECT, TEMP ON DATABASE jeb FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE ROLE knowledge_reader LOGIN;
INSERT INTO knowledge_sources (id,product,component,kind,location,status,audience,confidentiality,owner)
SELECT id,'Pubky','test','git','fixture','canonical','developer',visibility,'test'
FROM (VALUES ('visible','public'),('semantic','public'),('hidden','internal')) AS fixtures(id,visibility);
INSERT INTO knowledge_documents (source_id,path,source_url,version,content_hash)
SELECT id,'guide.md','https://example.org/' || id,'1',id FROM knowledge_sources;
-- The semantic row can only match through pgvector. The hidden row matches both channels.
INSERT INTO knowledge_chunks (document_id,content,content_hash,embedding)
SELECT id, CASE WHEN source_id = 'semantic' THEN 'Network architecture' ELSE 'A Pubky homeserver guide' END,
  source_id, CASE WHEN source_id <> 'visible' THEN array_fill(1::real, ARRAY[384])::vector END
FROM knowledge_documents;
CREATE SCHEMA other;
CREATE SEQUENCE other.seq;
CREATE TABLE other.knowledge_sources (id text);
SQL
for _ in 1 2; do sql < ops/sql/bootstrap-knowledge-grants.sql; done
if sql -v knowledge_role=postgres < ops/sql/bootstrap-knowledge-grants.sql 2>/dev/null; then
  echo "Grant script accepted a privileged account" >&2; exit 1
fi
# The grant script must also reject what the login inherits from PUBLIC and the reader refuses.
public_writes=(
  'UPDATE ON knowledge_chunks'
  'UPDATE (content) ON knowledge_chunks'
  'INSERT (content), REFERENCES (id) ON knowledge_chunks'
  'EXECUTE ON FUNCTION enqueue_interaction_tag(text, text, text)'
)
if [[ "$major" == 17 ]]; then public_writes+=('MAINTAIN ON knowledge_documents'); fi
for permission in "${public_writes[@]}"; do
  sql -c "GRANT $permission TO PUBLIC"
  if sql < ops/sql/bootstrap-knowledge-grants.sql 2>/dev/null; then
    echo "Grant script accepted $permission through PUBLIC" >&2; exit 1
  fi
  sql -c "REVOKE $permission FROM PUBLIC"
done
sql < ops/sql/bootstrap-knowledge-grants.sql
# Even if a client overrides its transaction default, the ACL must deny writes.
if docker exec "$db" psql -X -v ON_ERROR_STOP=1 -U knowledge_reader -d jeb \
  -c 'SET default_transaction_read_only = off' -c 'DELETE FROM knowledge_sources WHERE false' 2>/dev/null; then
  echo "Reader may delete corpus entries" >&2; exit 1
fi

token=local-only-knowledge-reader-smoke-test
api=$(docker run -d --network "$network" --network-alias knowledge --read-only --tmpfs /tmp \
  --health-interval 1s --health-retries 1 \
  -e DATABASE_URL=postgres://knowledge_reader@db/jeb -e PUBCHI_KNOWLEDGE_TOKEN="$token" \
  -e JEB_KNOWLEDGE_PRIVATE_HOST=knowledge "$reader")
probe() {
  docker exec "$api" node --input-type=module -e "
    const r = await fetch('http://127.0.0.1:8091/readyz', { signal: AbortSignal.timeout(4000) });
    if (r.status !== $1) throw new Error('Expected /readyz $1, got ' + r.status);
  "
}
# Exercise the image's own HEALTHCHECK command, including recovery after privilege drift.
wait_for_health() {
  local expected=$1
  for _ in {1..30}; do
    if [[ $(docker inspect --format '{{.State.Health.Status}}' "$api") == "$expected" ]]; then return; fi
    sleep 1
  done
  echo "Knowledge container did not become $expected" >&2
  docker inspect --format '{{json .State.Health}}' "$api" >&2
  return 1
}
wait_for_health healthy
probe 200
sql -c 'GRANT UPDATE ON knowledge_chunks TO knowledge_reader'
probe 503
wait_for_health unhealthy
sql -c 'REVOKE UPDATE ON knowledge_chunks FROM knowledge_reader'
probe 200
wait_for_health healthy
docker run --rm -i --network "$network" --entrypoint node -e PUBCHI_KNOWLEDGE_TOKEN="$token" \
  "$jeb" --input-type=module <<'JS'
import assert from "node:assert/strict";
import { createRemoteKnowledgeClient } from "@pubky/bot-kit/knowledge/remote-client";
const baseUrl = "http://knowledge:8091/internal/knowledge/retrieve";
const token = process.env.PUBCHI_KNOWLEDGE_TOKEN;
assert.equal((await fetch(baseUrl, { method: "POST", signal: AbortSignal.timeout(4000) })).status, 401);
const client = createRemoteKnowledgeClient({ baseUrl, token });
const { chunks } = await client.search("Pubky homeserver");
assert.deepEqual(chunks.map(chunk => chunk.source_id).sort(), ["semantic", "visible"]);
const vectorOnly = await client.search("routing");
assert.deepEqual(vectorOnly.chunks.map(chunk => chunk.source_id), ["semantic"]);
JS
check_grant() {
  local permission=$1 role=$2
  echo "Checking $permission granted to $role"
  sql -c "GRANT $permission TO $role"
  probe 503
  sql -c "REVOKE $permission FROM $role"
  probe 200
}
check_grant_option() {
  local permission=$1
  echo "Checking grant option for $permission"
  sql -c "GRANT $permission TO knowledge_reader WITH GRANT OPTION"
  probe 503
  sql -c "REVOKE GRANT OPTION FOR $permission FROM knowledge_reader"
  probe 200
}
check_grant_option 'CONNECT ON DATABASE jeb'
check_grant_option 'USAGE ON SCHEMA public'
check_grant_option 'SELECT ON knowledge_chunks'
check_grant_option 'SELECT (content) ON knowledge_chunks'
if [[ "$major" == 17 ]]; then
  check_grant 'MAINTAIN ON knowledge_documents' knowledge_reader
  check_grant 'MAINTAIN ON knowledge_documents' PUBLIC
fi
# A SECURITY DEFINER function runs as its owner. Other functions stay executable through PUBLIC.
check_grant 'EXECUTE ON FUNCTION trip_scout_switch()' knowledge_reader
check_grant 'EXECUTE ON FUNCTION enqueue_interaction_tag(text, text, text)' PUBLIC
check_grant_option 'EXECUTE ON FUNCTION artifact_post_key(text)'
check_grant 'USAGE ON SEQUENCE knowledge_chunks_id_seq' knowledge_reader
check_grant 'SELECT ON SEQUENCE knowledge_documents_id_seq' PUBLIC
check_grant 'UPDATE ON SEQUENCE other.seq' PUBLIC
check_grant 'CREATE ON SCHEMA other' PUBLIC
check_grant 'USAGE ON SCHEMA other' knowledge_reader
check_grant 'SELECT (id) ON other.knowledge_sources' PUBLIC
check_grant 'UPDATE ON other.knowledge_sources' knowledge_reader
docker stop -t 15 "$api" >/dev/null
test "$(docker inspect --format '{{.State.ExitCode}}' "$api")" = 0
echo 'PASS: read-only grants, authentication, public-only results, privilege drift and shutdown'
