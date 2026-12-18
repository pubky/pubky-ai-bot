#!/usr/bin/env bash
# Uses two locally built images and a disposable database on an isolated network.
set -euo pipefail
cd "$(dirname "$0")/../.."
jeb=${1:?supply Jeb image}
reader=${2:?supply Knowledge image}
network=$(docker network create --internal "knowledge-test-$$-$RANDOM")
db=
api=
cleanup() {
  if [[ -n "$api" ]]; then docker rm -fv "$api" >/dev/null; fi
  if [[ -n "$db" ]]; then docker rm -fv "$db" >/dev/null; fi
  docker network rm "$network" >/dev/null
}
trap cleanup EXIT
db=$(docker run -d --network "$network" --network-alias db \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=jeb pgvector/pgvector:pg16@sha256:e6d8e5e37ceb25639628e11ca011b90ff6f2b7beb9c2698b2575f3b0038a4c30)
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
FROM (VALUES ('visible','public'),('hidden','internal')) AS fixtures(id,visibility);
INSERT INTO knowledge_documents (source_id,path,source_url,version,content_hash)
SELECT id,'guide.md','https://example.org/guide','1',id FROM knowledge_sources;
INSERT INTO knowledge_chunks (document_id,content,content_hash)
SELECT id,'A Pubky homeserver guide for ' || source_id,source_id FROM knowledge_documents;
SQL
for _ in 1 2; do sql < ops/sql/bootstrap-knowledge-grants.sql; done
if sql -v knowledge_role=postgres < ops/sql/bootstrap-knowledge-grants.sql 2>/dev/null; then
  echo "Grant script accepted a privileged account" >&2; exit 1
fi
# Even if a client overrides its transaction default, the ACL must deny writes.
if docker exec "$db" psql -X -v ON_ERROR_STOP=1 -U knowledge_reader -d jeb \
  -c 'SET default_transaction_read_only = off' -c 'DELETE FROM knowledge_sources WHERE false' 2>/dev/null; then
  echo "Reader may delete corpus entries" >&2; exit 1
fi

token=local-only-knowledge-reader-smoke-test
api=$(docker run -d --network "$network" --network-alias knowledge --read-only --tmpfs /tmp \
  -e DATABASE_URL=postgres://knowledge_reader@db/jeb -e PUBCHI_KNOWLEDGE_TOKEN="$token" \
  -e JEB_KNOWLEDGE_PRIVATE_HOST=knowledge "$reader")
probe() {
  docker exec "$api" node -e "fetch('http://127.0.0.1:8091/readyz').then(r => process.exit(r.status === $1 ? 0 : 1))"
}
for _ in {1..30}; do
  if probe 200 2>/dev/null; then break; fi
  sleep 1
done
probe 200 || { docker logs "$api"; exit 1; }
docker run --rm -i --network "$network" --entrypoint node -e PUBCHI_KNOWLEDGE_TOKEN="$token" \
  "$jeb" --input-type=module <<'JS'
import assert from "node:assert/strict";
import { createRemoteKnowledgeClient } from "@pubky/bot-kit/knowledge/remote-client";
const baseUrl = "http://knowledge:8091/internal/knowledge/retrieve";
const token = process.env.PUBCHI_KNOWLEDGE_TOKEN;
assert.equal((await fetch(baseUrl, { method: "POST" })).status, 401);
const client = createRemoteKnowledgeClient({ baseUrl, token });
const { chunks } = await client.search("Pubky homeserver");
assert.deepEqual(chunks.map(chunk => chunk.source_id), ["visible"]);
JS
sql -c 'GRANT UPDATE ON knowledge_chunks TO knowledge_reader'
probe 503
sql -c 'REVOKE UPDATE ON knowledge_chunks FROM knowledge_reader'
probe 200
docker stop -t 15 "$api" >/dev/null
test "$(docker inspect --format '{{.State.ExitCode}}' "$api")" = 0
echo 'PASS: read-only grants, authentication, public-only results, privilege drift and shutdown'
