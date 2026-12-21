#!/usr/bin/env bash
# From a clean backend checkout: bash tests/docker/pubchi-app-smoke.sh
# Requires Docker Buildx and Git. PUBCHI_APP_CHECKOUT may point at a local clone containing the pinned App revision.
# Docker keeps the pulled Postgres and testnet images and the pubchi-app-npm BuildKit cache for later runs.
set -euo pipefail
cd "$(dirname "$0")/../.."
# PR checks use the pinned signer. The independent compatibility workflow supplies an upstream commit.
app_rev=${PUBCHI_APP_REV:-d3b382b1361559aabc631461b5ea5bfded2aa890}
if [[ ! $app_rev =~ ^[0-9a-f]{40}$ ]]; then
  echo 'PUBCHI_APP_REV must be a full commit SHA' >&2
  exit 1
fi
echo "Checking Pubchi with pubky/pubky-app@$app_rev"
testnet_image=synonymsoft/homeserver-testnet:v0.18.0@sha256:ad78b50665a47bb381a3c3168d7ef9cfd36db5da327b66aa3e59d0338ad25457
postgres_image=postgres:16@sha256:f9a7b9ebf6f56201f949db745e47bc423c0f0f8294bafe991cc10bf74b029657
tmp=$(mktemp -d)
prefix="pubchi-smoke-$$"
db="$prefix-db"; net="$prefix-net"; testnet="$prefix-testnet"; api="$prefix-api"
runtime="$prefix-runtime:local"; migrate="$prefix-migrate:local"; client="$prefix-client:local"; compiled="$prefix-compiled:local"
cleanup() {
  result=$?
  trap - ERR
  if (( result != 0 )); then
    for service in "$db" "$testnet" "$api"; do
      docker container inspect --format '{{.Name}}: {{.State.Status}} (exit {{.State.ExitCode}}, OOMKilled={{.State.OOMKilled}})' \
        "$service" >&2 2>/dev/null || continue
      if [[ $service == "$api" ]]; then
        docker logs --tail 8 "$api" >&2 || true
      fi
    done
  fi
  docker rm -fv "$api" "$testnet" "$db" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  docker image rm "$runtime" "$migrate" "$client" "$compiled" >/dev/null 2>&1 || true
  rm -rf "$tmp"
  exit "$result"
}
trap cleanup EXIT
trap 'printf "Pubchi smoke failed at line %s (exit %s).\n" "$LINENO" "$?" >&2' ERR

expect_equal() {
  if [[ $2 != "$3" ]]; then
    printf '%s: expected %s, got %s\n' "$1" "$2" "$3" >&2
    return 1
  fi
}

mkdir "$tmp/app" "$tmp/probe"
# App modules imported by the signer, answer parser and their dependencies at this revision.
app_paths=(package.json package-lock.json tsconfig.json patches src/libs src/config src/app/routes.ts
  src/core/database src/core/models src/hooks/useInlineMediaUpload)
if [[ -n ${PUBCHI_APP_CHECKOUT:-} ]]; then
  git -C "$PUBCHI_APP_CHECKOUT" archive "$app_rev" "${app_paths[@]}" | tar -x -C "$tmp/app"
else
  git -C "$tmp/app" init -q
  git -C "$tmp/app" remote add origin https://github.com/pubky/pubky-app.git
  git -C "$tmp/app" sparse-checkout init --no-cone
  printf '/%s\n' "${app_paths[@]}" |
    git -C "$tmp/app" sparse-checkout set --no-cone --stdin
  fetch_app() {
    git -C "$tmp/app" -c http.version=HTTP/1.1 fetch -q --depth 1 --filter=blob:none origin "$app_rev"
  }
  if ! fetch_app; then
    echo "Fetch of pinned App revision $app_rev failed. Retrying once." >&2
    sleep 2
    fetch_app
  fi
  git -C "$tmp/app" -c http.version=HTTP/1.1 checkout -q --detach FETCH_HEAD
fi
echo .git > "$tmp/app/.dockerignore"
cp tests/docker/pubchi-app-request.ts "$tmp/probe/"
cp packages/pubchi-schemas/fixtures/valid/config__app-cross-repo.json "$tmp/probe/config.json"
node_version=$(bash scripts/node-version.sh)
printf '%s\n' "$node_version" > "$tmp/probe/node-version"
cp package-lock.json "$tmp/probe/backend-lock.json"

docker build -q -t "$runtime" -f Dockerfile.pubchi .
docker build -q -t "$migrate" -f Dockerfile.pubchi-migrate .
migrations=(apps/pubchi/src/infrastructure/database/pubchi-migrations/*.sql)
check_image() {
  docker run --rm -i --network none --entrypoint node "$1" --input-type=module - \
    "$2" "$(cat "$tmp/probe/config.json")" "${migrations[@]##*/}" < tests/docker/assert-pubchi-image.mjs
}
check_image "$runtime" pubchi
check_image "$migrate" pubchi-migrate
# The SDK writer test needs Jeb's compiled transport, which neither Pubchi image ships.
docker build -q --target compiled -t "$compiled" .
# Build the actual App signer and parser on Linux using its lockfile and the backend's pinned bundler.
node_image=$(bash scripts/node-version.sh --image)
docker buildx build --load --progress=plain --build-context "nodebase=docker-image://$node_image" --build-context "probe=$tmp/probe" \
  -t "$client" -f - "$tmp/app" <<'DOCKER'
FROM nodebase AS build
WORKDIR /probe
COPY --from=probe /backend-lock.json .
RUN npm install --no-audit --no-fund --no-save "esbuild@$(node -p "require('./backend-lock.json').packages['node_modules/esbuild'].version")"
WORKDIR /app
COPY package.json package-lock.json ./
COPY patches ./patches
RUN --mount=type=cache,id=pubchi-app-npm,target=/root/.npm npm ci --ignore-scripts --prefer-offline --omit=optional --include=dev --no-audit --no-fund && npm run postinstall
COPY tsconfig.json .
COPY src ./src
COPY --from=probe /pubchi-app-request.ts .
RUN /probe/node_modules/.bin/esbuild pubchi-app-request.ts --bundle --platform=node --format=cjs --outfile=smoke.cjs
FROM nodebase
WORKDIR /probe
COPY --from=build /app/smoke.cjs /app/node_modules/@synonymdev/pubky/pubky_bg.wasm ./
COPY --from=probe /config.json /node-version ./
ENV NEXT_PUBLIC_APP_VERSION=0.0.1
USER node
CMD ["node", "smoke.cjs"]
DOCKER

wait_for() {
  local description=$1
  shift
  for (( i=0; i<60; i++ )); do
    if "$@" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  echo "Timed out after 60 seconds waiting for $description." >&2
  return 1
}

docker network create --internal "$net" >/dev/null
docker run -d --name "$db" --network "$net" -e POSTGRES_HOST_AUTH_METHOD=trust "$postgres_image" >/dev/null
sql() { docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 "$@"; }
wait_for "Postgres to accept connections" docker exec "$db" pg_isready -h 127.0.0.1 -U postgres
# The isolated test database uses trust authentication. Leave both login passwords unset.
sql -U postgres -v migrator_password= -v runtime_password= < ops/sql/bootstrap-pubchi-init.sql
sql -U postgres -c 'CREATE DATABASE homeserver'
public_tables=$(sql -U postgres -d pubchi -qAtc "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")
expect_equal "Table count before migration" 0 "$public_tables"
run_migration() {
  docker run --rm --network "$net" -e "DATABASE_URL=postgres://pubchi_migrator@${db}/pubchi" "$migrate"
}
ledger() {
  sql -U postgres -d pubchi -qAtc 'SELECT * FROM pubchi_migrations ORDER BY version'
}
run_migration
ledger > "$tmp/first"
ledger_rows=$(awk 'END {print NR}' "$tmp/first")
expect_equal "Migration ledger row count" "${#migrations[@]}" "$ledger_rows"
run_migration
ledger > "$tmp/second"
if ! cmp "$tmp/first" "$tmp/second"; then
  echo "Rerunning the Pubchi migrations changed the migration ledger." >&2
  exit 1
fi
echo "Pubchi migrated a fresh database; rerun preserved $ledger_rows ledger rows."
sql -U pubchi_migrator -d pubchi < ops/sql/bootstrap-pubchi-grants.sql
runtime_url="postgres://pubchi_runtime@${db}/pubchi"
docker run --rm -i --network "$net" -e "DATABASE_URL=$runtime_url" --entrypoint node "$runtime" \
  --input-type=module < tests/docker/pubchi-runtime-grants.mjs
# Inspect the charge as the table owner because the runtime has insert-only access.
charge=$(sql -U pubchi_migrator -d pubchi -qAtc "SELECT total_tokens FROM token_usage WHERE public_key = 'runtime-probe'")
expect_equal "Runtime token charge" 1 "$charge"

# Disable external Scout calls for the signed request after exercising the real reservation path.
sql -U pubchi_migrator -d pubchi <<'SQL'
INSERT INTO switches(name,on_flag) VALUES ('scout', true) ON CONFLICT(name) DO UPDATE SET on_flag=true;
SQL

docker run -d --name "$testnet" --network "$net" \
  -e "TEST_PUBKY_CONNECTION_STRING=postgres://postgres@${db}/homeserver" "$testnet_image" >/dev/null
testnet_ready() { docker logs "$testnet" 2>&1 | grep 'Testnet running' >/dev/null; }
wait_for "the homeserver testnet to start" testnet_ready
# Share only the disposable account's public identifier with the packaged Pubchi reader.
bot_pk=$(docker run --rm -i --network "container:$testnet" --entrypoint node "$compiled" --input-type=module < tests/docker/pubky-sdk.mjs)
docker run --rm -i --network "container:$testnet" --entrypoint node "$runtime" --input-type=module - "$bot_pk" < tests/docker/pubchi-reader.mjs
# The SDK's testnet relay uses localhost. All three processes share the same isolated network namespace.
docker run -d --name "$api" --network "container:$testnet" \
  -e "DATABASE_URL=$runtime_url" -e JEB_TESTNET=1 -e JEB_BRAIN=ollama \
  -e JEB_NEXUS_URL=https://nexus.test.invalid -e JEB_SCOUT_URL=https://scout.test.invalid \
  -e PUBCHI_ALLOWED_ORIGINS=https://app.test -e PUBCHI_AUDIENCE_ORIGINS=https://pubchi.test \
  -e PUBCHI_REQUIRE_DEVICE_SIGNER=1 -e PUBCHI_PORT=3015 "$runtime" >/dev/null
runtime_node=$(docker exec "$api" node --version)
expect_equal "Pubchi runtime Node version" "v$node_version" "$runtime_node"
wait_for "the Pubchi health endpoint" docker exec "$api" node -e "fetch('http://127.0.0.1:3015/healthz').then(r => process.exit(r.ok ? 0 : 1))"
docker run --rm --network "container:$testnet" "$client"
