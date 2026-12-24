#!/usr/bin/env bash
# Starts a locally built Jeb image with its default command (--role all) and checks that
# the supervisor's three workers become ready and stop cleanly on SIGTERM.
# Everything runs on an internal Docker network: a disposable database, the pinned
# homeserver testnet and a Nexus stand-in. No container can reach a real Pubky service.
set -euo pipefail
cd "$(dirname "$0")/../.."
jeb=${1:?provide a Jeb image}
database_image=pgvector/pgvector:pg16@sha256:e6d8e5e37ceb25639628e11ca011b90ff6f2b7beb9c2698b2575f3b0038a4c30
testnet_image=synonymsoft/homeserver-testnet:v0.18.0@sha256:ad78b50665a47bb381a3c3168d7ef9cfd36db5da327b66aa3e59d0338ad25457
prefix="jeb-boot-$$"
net="$prefix-net"; db="$prefix-db"; testnet="$prefix-testnet"; nexus="$prefix-nexus"; app="$prefix-app"
cleanup() {
  local status=$?
  set +e
  if (( status != 0 )); then
    for service in "$db" "$testnet" "$nexus" "$app"; do
      docker container inspect --format '{{.Name}}: {{.State.Status}} (exit {{.State.ExitCode}})' "$service" >&2 2>/dev/null || continue
      docker logs --tail 40 "$service" >&2
    done
  fi
  docker rm -fv "$app" "$nexus" "$testnet" "$db" >/dev/null 2>&1
  docker network rm "$net" >/dev/null 2>&1
  exit "$status"
}
trap cleanup EXIT

wait_for() {
  local description=$1
  shift
  for _ in {1..60}; do
    if "$@" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  echo "Timed out after 60 seconds waiting for $description." >&2
  return 1
}

docker network create --internal "$net" >/dev/null
docker run -d --name "$db" --network "$net" -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=jeb "$database_image" >/dev/null
sql() { docker exec "$db" psql -X -qAt -v ON_ERROR_STOP=1 -U postgres "$@"; }
wait_for "Postgres to accept connections" docker exec "$db" pg_isready -q -h 127.0.0.1 -U postgres -d jeb
sql -c 'CREATE DATABASE homeserver'
docker run -d --name "$testnet" --network "$net" \
  -e "TEST_PUBKY_CONNECTION_STRING=postgres://postgres@${db}/homeserver" "$testnet_image" >/dev/null
testnet_ready() { docker logs "$testnet" 2>&1 | grep 'Testnet running' >/dev/null; }
wait_for "the homeserver testnet to start" testnet_ready

# The SDK's testnet relay uses localhost, so every process shares the testnet's network namespace.
docker run -d --name "$nexus" --network "container:$testnet" --entrypoint node "$jeb" \
  --input-type=module -e "$(< tests/docker/jeb-boot-nexus.mjs)" >/dev/null
# The publisher exits at startup unless its account already exists on the homeserver.
PUBKY_BOT_SECRET_KEY_HEX=$(docker run --rm -i --network "container:$testnet" --entrypoint node "$jeb" \
  --input-type=module < tests/docker/jeb-boot-account.mjs)
export PUBKY_BOT_SECRET_KEY_HEX

# A paused reply switch reports "paused", never "ready". Pause instead the two things that act
# without a mention: collections, which a publisher writes on a fresh database, and the weekly
# schedule, which would make the result depend on the day of the week.
docker run -d --name "$app" --network "container:$testnet" --read-only --tmpfs /tmp \
  -e "DATABASE_URL=postgres://postgres@${db}/jeb" -e PUBKY_BOT_SECRET_KEY_HEX -e JEB_TESTNET=1 \
  -e JEB_NEXUS_URL=http://127.0.0.1:8099 -e JEB_SCOUT_URL=http://127.0.0.1:8099 -e JEB_SCOUT_CANARY_ENABLED=false \
  -e JEB_BRAIN=ollama -e JEB_SWITCH_COLLECTIONS=1 -e JEB_SWITCH_WEEKLY=1 -e JEB_PORT=8080 "$jeb" >/dev/null
expected='200 {"ok":true,"roles":{"ingest":"ready","reason":"ready","publish":"ready"}}'
report=
for _ in {1..60}; do
  if [[ $(docker container inspect --format '{{.State.Running}}' "$app") != true ]]; then
    echo "Jeb exited during startup" >&2
    exit 1
  fi
  # The ingest worker answers for all three on the private port.
  report=$(docker exec "$app" node --input-type=module -e "
    const response = await fetch('http://127.0.0.1:8080/readyz', { signal: AbortSignal.timeout(4000) });
    console.log(response.status, JSON.stringify(await response.json()));
  " 2>/dev/null || true)
  if [[ $report == "$expected" ]]; then break; fi
  sleep 1
done
if [[ $report != "$expected" ]]; then
  echo "Jeb did not become ready within 60 attempts. Last report: ${report:-none}" >&2
  exit 1
fi
if ! docker logs "$app" 2>&1 | grep -F '"role":"all"' | grep -F '"msg":"started"' >/dev/null; then
  echo "The supervisor did not log that it started its workers" >&2
  exit 1
fi
# Readiness must come from the stand-in: a notification poll and the writer epoch lookup.
requests=$(docker logs "$nexus" 2>&1)
for request in 'GET /v0/user/[a-z0-9]{52}/notifications' 'GET /v1/user/[a-z0-9]{52}'; do
  if ! grep -E "^$request\$" <<<"$requests" >/dev/null; then
    echo "The Nexus stand-in did not receive $request" >&2
    exit 1
  fi
done
queued=$(sql -d jeb -c 'SELECT count(*) FROM publish_requests')
if [[ $queued != 0 ]]; then
  echo "Expected an empty publish queue, found $queued rows" >&2
  exit 1
fi

# docker stop sends SIGTERM to the supervisor. Exit 137 would mean it needed SIGKILL.
docker stop -t 30 "$app" >/dev/null
status=$(docker container inspect --format '{{.State.ExitCode}}' "$app")
if [[ $status != 0 ]]; then
  echo "Jeb exited with status $status after SIGTERM" >&2
  exit 1
fi
echo 'PASS: Jeb image started all three workers with --role all, reported ready and stopped on SIGTERM'
