#!/usr/bin/env bash
# Exercise the local startup path on a fresh volume and again with the existing login.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
project="pubchi-smoke-$(basename "$tmp" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9')"
# Avoid local port collisions and external network access during the smoke.
cat > "$tmp/test.yml" <<'YAML'
services:
  pubchi-postgres:
    ports: !reset []
  pubchi:
    ports: !reset []
networks:
  default:
    internal: true
YAML
compose() {
  env -i HOME="$HOME" PATH="$PATH" PUBCHI_POSTGRES_PASSWORD=localowner PUBCHI_RUNTIME_PASSWORD=localservice \
    JEB_MODEL_API_KEY=unused docker compose --env-file /dev/null --project-name "$project" \
    -f compose.pubchi.yml -f "$tmp/test.yml" "$@"
}
cleanup() {
  compose down -v --rmi local >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

env -i HOME="$HOME" PATH="$PATH" POSTGRES_PASSWORD=localjeb JEB_BOT_PK=unused PUBKY_BOT_SECRET_KEY_HEX=unused \
  docker compose --env-file /dev/null -f compose.jeb.yml config -q
env -i HOME="$HOME" PATH="$PATH" POSTGRES_PASSWORD=localjeb JEB_BOT_PK=unused PUBKY_BOT_SECRET_KEY_HEX=unused \
  PUBCHI_POSTGRES_PASSWORD=localowner PUBCHI_RUNTIME_PASSWORD=localservice JEB_MODEL_API_KEY=unused \
  docker compose --env-file /dev/null --profile knowledge config -q

compose build --quiet pubchi pubchi-migrate
for pass in fresh existing; do
  compose up -d --no-build --force-recreate pubchi
  ready=false
  for _ in {1..30}; do
    if compose exec -T pubchi node --input-type=module - 2>/dev/null <<'JS'
import assert from "node:assert/strict";
import pg from "pg";
const health = await fetch("http://127.0.0.1:3015/healthz");
assert.equal(health.status, 200);
assert.equal((await health.json()).role, "pubchi");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  const { rows } = await client.query("SELECT current_user, has_table_privilege('token_usage', 'SELECT') AS can_read");
  assert.deepEqual(rows, [{ current_user: "pubchi_runtime", can_read: false }]);
} finally {
  await client.end();
}
JS
    then
      ready=true
      break
    fi
    sleep 1
  done
  if [[ $ready != true ]]; then
    echo "Standalone Pubchi failed readiness or login checks ($pass volume)" >&2
    compose logs --tail 8 pubchi pubchi-grants >&2
    exit 1
  fi
  echo "PASS: standalone Pubchi without Jeb credentials ($pass volume)"
done
