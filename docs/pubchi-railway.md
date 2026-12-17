# Dedicated Pubchi Railway service

This service is a separate public, keyless deployment from the same repository.
Railway IaC must set `dockerfilePath` to `Dockerfile.pubchi`. Do not set a
Docker build target: new services cannot use the legacy `railway.toml` target
field, and IaC does not expose `--target`. The dedicated image starts only:

```text
node dist/main.js --role pubchi
```

It never uses `--role all`, and it must not share Jeb's publisher service or
its environment.

## Create the service

Create a new Railway service from this repository and set IaC
`dockerfilePath` to `Dockerfile.pubchi` (see `docs/pubchi-docker.md`).
`railway.pubchi.toml` is a legacy/dev reference with the same path; it is not
a substitute for IaC. The image default command is the dedicated role, and
Railway should still check `GET /healthz`.
Railway supplies `PORT`; leave `PUBCHI_PORT` unset so the process uses it.
`PUBCHI_BIND=0.0.0.0` and `PUBCHI_BIND_DANGEROUS=1` are required for Railway's
public proxy.

Use a separate environment for each service. The runtime checks these settings
even in development. The dates below come from the [staging template](../ops/env/pubchi.staging.env.example).

```text
DATABASE_URL                 Railway Postgres connection string
JEB_NEXUS_URL                HTTPS base URL of the Nexus serving Social v1 at /v1
JEB_SCOUT_URL                exact https URL for the intended Scout
JEB_BRAIN                    moonshot, openai-compatible, or ollama
JEB_MODEL_API_KEY            Railway secret; required unless JEB_BRAIN=ollama
JEB_TESTNET                  optional; defaults to 0, and if set must be 0 or 1
JEB_MODEL_BASE_URL           allowlisted HTTPS endpoint, required for openai-compatible
PUBCHI_BIND                  0.0.0.0
PUBCHI_BIND_DANGEROUS        1
PUBCHI_ALLOWED_ORIGINS       comma-separated exact https origins; never *
PUBCHI_TRUST_PROXY           1
PUBCHI_AUDIENCE_ORIGINS      https://<pubchi-api-origin>
PUBCHI_V1_SUNSET             optional, e.g. 2026-10-09T00:00:00Z
PUBCHI_DELEGATION_CAP_AT     optional, e.g. 2026-09-09T18:00:00Z
JEB_SWITCH_FEED              optional 0 or 1; 1 stops feed model calls
PUBCHI_WEB_ENABLED           optional 0 or 1; keep 0 until staging gates pass
PUBCHI_WEB_PROVIDER          off, kimi, or brave; use kimi with existing model key
PUBCHI_WEB_PER_OWNER_DAY     optional; safe default 5
PUBCHI_WEB_GLOBAL_DAY        optional; safe default 500
```

See the [runtime defaults](pubchi-phase0-service.md#environment). The staging
and production templates enable web search and private knowledge retrieval.
Set `PUBCHI_WEB_ENABLED=0` and `PUBCHI_KNOWLEDGE_ENABLED=0` to start without
those integrations. Do not set
`JEB_DB_URL_REASON`: the Pubchi boot gate rejects it so this service cannot
silently select the Jeb reason role. `DATABASE_URL` must point to a dedicated
Pubchi database role, never the Jeb publisher role. `JEB_MODEL_BASE_URL`, when
set, and the required Nexus and Scout URLs must use `https://`. The Pubchi
tenant reader resolves homeserver public data from Pubky URIs and accepts no
homeserver URL or credential.

For Kimi web search, set `PUBCHI_WEB_ENABLED=1` and `PUBCHI_WEB_PROVIDER=kimi`.
It requires `JEB_MODEL_API_KEY` even with Ollama. For Brave, set the provider
to `brave` and supply `JEB_BRAVE_API_KEY`. The Kimi adapter calls only
`https://api.moonshot.ai/v1/tools/search` with `include_content=false`; it
never calls Search Pro, URL Fetch, result pages, or a Pubky write path.
`JEB_WEB_PROVIDER` configures Jeb only and cannot override Pubchi's provider.

`PUBCHI_AUDIENCE_ORIGINS` must list the service's own API origins, with the first
origin canonical. Use ISO instants with a time zone for both cutovers. Starting
at `PUBCHI_V1_SUNSET`, signed V1 requests return `VERSION_UNSUPPORTED`. The
HTTP paths stay at `/v1/query` and `/v1/feed`. Delegations created at or after
`PUBCHI_DELEGATION_CAP_AT` are capped at seven days for both request versions.

### Pause feed generation

Set `JEB_SWITCH_FEED=1` and restart the runtime, or use the database switch
without restarting. On the dedicated Pubchi database, run this as the table
owner or an authorized operator. The runtime has only `SELECT` on this table.
A fresh database has no `feed` row.

```sql
INSERT INTO public.switches (name, on_flag) VALUES ('feed', TRUE)
ON CONFLICT (name) DO UPDATE
SET on_flag = EXCLUDED.on_flag, updated_at = now()
RETURNING name, on_flag, updated_at;
```

Confirm one row with `name = feed` and `on_flag = true` and commit the change.
Allow 1.5 seconds for cached switch reads to expire. A fresh, authorized
`build-feed` request should return HTTP 503 `FEED_DISABLED`. The switch
blocks new feed generation. An `ask` request can still use the planner before
it identifies a feed request.

To resume, repeat the statement with `FALSE` and verify the returned row.
Check for an environment override or a global stop (`global` or `kill_switch`)
if the feed remains paused. Scout has its own switch.

### Variables to omit

The runtime rejects any of these variables, even when empty.

```text
PUBKY_BOT_SECRET_KEY_HEX
PUBKY_BOT_SECRET_KEY_FILE
PUBKY_BOT_MNEMONIC
JEB_SKIP_MIGRATIONS
JEB_SIGNUP_TOKEN
JEB_HOMESERVER
ADMIN_TOKEN
JEB_GITHUB_TOKEN
GITHUB_TOKEN
GH_TOKEN
JEB_DB_URL_INGEST
JEB_DB_URL_REASON
PUBCHI_RUNTIME_DATABASE_URL
PUBCHI_MIGRATOR_DATABASE_URL
```

Homeserver URL, signup, and publisher identity settings are deliberately not
part of this service. Tenant enrollment reads public homeserver data through
the Pubky SDK; no homeserver credential is accepted by the deployment.

## Database and health

Deploy the separate migration service first with IaC `dockerfilePath`
`Dockerfile.pubchi-migrate` (`railway.pubchi-migrator.toml` is legacy/dev
reference only). Its command is exactly:

```text
node dist/main.js --role pubchi-migrate
```

This explicit mode uses only `DATABASE_URL`, applies the checked-in
Pubchi-only source migration manifest under
`src/infrastructure/database/pubchi-migrations/`, which the build copies to
`dist/infrastructure/database/pubchi-migrations/` and which the packaged
runtime actually reads. It logs
`"role":"pubchi-migrate","mode":"migration"` in its JSON output, and exits
without starting HTTP. The public service command remains exactly:

```text
node dist/main.js --role pubchi
```

Before listening, the public runtime checks that the required tables exist and
`public.pubchi_migrations` matches the manifest exactly by version, filename and
checksum. It never runs DDL. Neither service accepts an alternate database URL.

`GET /healthz` reports `role: "pubchi"`, `mode: "runtime"`, readiness booleans
and model routing counters. It returns `200` when ready and `503` otherwise.
Pubchi caches successful table and ledger checks for 60 seconds and failures
for five seconds. It still runs `SELECT 1` on a cached success. Health checks
do not exercise write privileges, the model, Scout or Nexus.

### Database role prerequisite

Create a dedicated Pubchi database and two logins. The manifest uses the
PostgreSQL `public` schema; it does not create a separate schema. Do not reuse
the Jeb publisher's application role. The `pubchi_migrator` role should own
the dedicated database (or otherwise have `USAGE` and `CREATE` on schema
`public`) and have only the DDL privileges needed to apply the checked-in
Pubchi manifest. The `pubchi_runtime` role should have `CONNECT` on that database, `USAGE` on
schema `public`, `SELECT` on `pubchi_migrations`, `switches`, and
`kill_switch`, `SELECT`/`INSERT`/`DELETE` on `pubchi_nonces`,
`SELECT`/`INSERT`/`UPDATE` on `pubchi_budget_day`, and least-privilege `INSERT`
only on `token_usage` (the runtime only inserts settlement rows in
`packages/pubchi/src/budget.ts`). It also needs `SELECT`, `INSERT`, and
`DELETE` on `scout_queries` (NLQ daily budget counts, ScoutClient audit
inserts, and Scout budget reservation cleanup in
`packages/bot-kit/src/scout/budget.ts`; the runtime never `UPDATE`s that
table). It should have no privileges on publisher tables such as `posts`,
`drafts`, `publish_requests`, or `work_queue`.

Revoke `CREATE` on schema `public` from `PUBLIC` and from `pubchi_runtime`
after migration, and do not grant the runtime role ownership, `CREATE`,
`ALTER`, `DROP`, or sequence ownership. Grant the runtime role `USAGE` on
`public` and only the table privileges above. Because `token_usage.id` and
`scout_queries.id` are `BIGSERIAL`, grant `USAGE, SELECT` on
`public.token_usage_id_seq` and `public.scout_queries_id_seq` as well.
Apply the two bootstrap scripts through the database administration channel
in the order below. The two Railway services each receive their own
`DATABASE_URL`. Migrator credentials are set
only on the migration service, and runtime credentials only on the public
service. Never copy Jeb bot, signer, admin, signup, GitHub, or model secrets
into the migration service.

## CORS and proxy

`PUBCHI_ALLOWED_ORIGINS` is an exact comma-separated origin allowlist. Unknown
origins receive no CORS headers, and `*` is rejected. `PUBCHI_TRUST_PROXY=1`
allows the first `X-Forwarded-For` address to participate in the pre-auth
rate limiter; it must remain unset when the service is directly exposed
without a trusted proxy.

## Rollout and rollback

1. As database administrator, run [bootstrap-pubchi-init.sql](../ops/sql/bootstrap-pubchi-init.sql)
   to create the dedicated database and `pubchi_migrator` and `pubchi_runtime`
   roles. For a transfer, [restore the Pubchi archive](ops/deployment-topology.md)
   before migrating. The table grants must wait until the tables exist.
2. Create the Railway migration service with IaC `dockerfilePath`
   `Dockerfile.pubchi-migrate`. Set only its migrator `DATABASE_URL` and
   non-secret build/runtime values. Do not add a public domain or model,
   signer, bot, admin, signup, GitHub, or alternate database URL variables.
   The migrator must target the dedicated Pubchi database, never the Jeb
   publisher database. The Pubchi runner never reads or executes the
   historical Jeb migration directory and never creates extensions, vector
   types, or Jeb publisher/knowledge tables.
3. Run the migration service once and confirm logs show
   `"role":"pubchi-migrate","mode":"migration"` in its JSON log output, then
   confirm the process exited 0.
4. Only after exit 0, connect to the Pubchi database as the table owner or
   administrator and apply [bootstrap-pubchi-grants.sql](../ops/sql/bootstrap-pubchi-grants.sql).
   Stop if any grant fails.
5. Create the public service with IaC `dockerfilePath` `Dockerfile.pubchi`. Set its runtime
   `DATABASE_URL`, the required Nexus/Scout/model configuration, and the
   documented public bind values. Never set `JEB_DB_URL_REASON` or any
   migrator URL variable.
6. Confirm `/healthz` returns `200` with `role: "pubchi"` and
   `mode: "runtime"`; confirm logs contain
   `"role":"pubchi","mode":"runtime"` and no migration DDL activity.
7. Point the App integration at the public service only after readiness is
   green.

For a negative deployment check, temporarily omit one migration ledger row in
a disposable database or use a runtime role against a database that has not
run the migration service. The runtime must exit before listening; restore the
database state before traffic. Alternate database URL variable names are
rejected by the boot gate. Verify each connection's `current_database()` and
`current_user` independently. The boot gate cannot detect an overprivileged
login in `DATABASE_URL`.

Verify the dedicated database is empty or inspect only its migration ledger
before retrying a failed migration run. Do not grant extension or superuser
privileges. A failed run of the Pubchi runner is safely retryable: each
migration is transactional, the separate ledger records only committed
versions, and checksum/version mismatches fail closed instead of being
overwritten. Rerun the same migrator against the same database after correcting
role grants; do not manually insert ledger rows.

If the migration run fails, fix the database/grant issue and rerun the
dedicated migration service; it is idempotent. If the public service fails
readiness, keep it out of traffic and rerun the migration service against the
same database if migrations are missing. Roll back the public image only if
its entire migration manifest matches the ledger, including the row count.
Never roll back to the Jeb `--role all` service as a substitute.

Proof of keylessness is an environment inspection of the Railway service
variable names plus the boot gate's explicit rejection list. The dedicated
image contains the compiled `dist/` bundle needed to start `src/main.ts` plus
shared read-only Bot Kit / Pubchi / schema sources; it is started with the
fixed Pubchi entrypoint, and the boot gate rejects publisher key variables
before listening. It does not bake Jeb embedding cache or `sources.yaml`.

Every stage in `Dockerfile.pubchi` and `Dockerfile.pubchi-migrate` is pinned to
the same Node 26 Bookworm slim image digest as the Jeb [`Dockerfile`](../Dockerfile).
Run `bash scripts/node-version.sh` from the repository root to see the exact version.

### Internal knowledge retrieval

The Jeb publisher runtime may expose bounded retrieval on Railway's private
interface. The endpoint is disabled unless
`JEB_KNOWLEDGE_ENDPOINT_ENABLED=1`; when enabled, Jeb requires a
`PUBCHI_KNOWLEDGE_TOKEN` of at least 32 bytes and an explicit
`JEB_KNOWLEDGE_PRIVATE_HOST` without a scheme, port or path.
It listens on `::` by default.
Requests are accepted only when the `Host` header is the private hostname
(`<jeb-private-host>`) and carry the bearer token.

| Service | Variable | Value |
|---|---|---|
| `jeb` publisher | `JEB_KNOWLEDGE_ENDPOINT_ENABLED` | `1` |
| `jeb` publisher | `PUBCHI_KNOWLEDGE_TOKEN` | rotated secret, 32+ bytes |
| `jeb` publisher | `JEB_KNOWLEDGE_PRIVATE_HOST` | `<jeb-private-host>` |
| `jeb` publisher | `JEB_KNOWLEDGE_BIND` / `JEB_KNOWLEDGE_PORT` | `::` / `8091` |
| `pubchi` runtime | `PUBCHI_KNOWLEDGE_ENABLED` | `1` |
| `pubchi` runtime | `PUBCHI_KNOWLEDGE_URL` | `http://<jeb-private-host>:8091/internal/knowledge/retrieve` |
| `pubchi` runtime | `PUBCHI_KNOWLEDGE_TOKEN` | the same rotated secret |

The Pubchi runtime must not receive `DATABASE_URL` for Jeb's knowledge
database. It sends only a screened question and `k` (1–6); Jeb applies the
public-visibility policy (`confidentiality = 'public'` and status
`canonical`/`released`) regardless of the source's `audience` (`user` or
`developer`). The response keeps `audience: "public"` for wire compatibility;
that field means the public-visibility corpus, not the source `audience` column.
Jeb returns up to six chunks with HTTPS citations, one per source and up to
240 characters per snippet. The endpoint has a 2.5 second retrieval deadline
and a per-caller token bucket.
`JEB_KNOWLEDGE_BIND` defaults to `::`; the bearer token is the sole
authentication factor if this route is ever mapped publicly, so it must not
be exposed without an equivalent private-network boundary.

To rotate the credential, generate a new random value of at least 32 bytes,
update `PUBCHI_KNOWLEDGE_TOKEN` on both services, restart Jeb first, then
restart Pubchi, and remove the old value. There is no database migration or
database credential handoff. With the endpoint disabled, Jeb starts without
the listener and can still query its own knowledge database. Enabling it
requires a valid host and token at startup. Enabling Pubchi's client separately
requires its URL and token. For deployments without this integration, leave
both flags at `0` and omit the shared token.
