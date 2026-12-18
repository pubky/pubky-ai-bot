# Service and Deployment Topology (Jeb and Pubchi)

For [Jeb-only staging](jeb-staging.md), deploy the Jeb image and its
PostgreSQL database. Jeb searches that database directly. Leave
`JEB_KNOWLEDGE_ENDPOINT_ENABLED=0` and omit the private DNS name and
`PUBCHI_KNOWLEDGE_TOKEN`.

For a joint deployment, see the [handoff plan](infra-handoff.md) and
[environment reference](env-manifest.md). The proposed topology below
does not establish which services, revisions or hosts are live.

## 1. Container images

Three dedicated Dockerfiles sit at the repository root. All three pin the same
Node base image digest and set `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` during
`npm ci` so `linux/amd64` builds do not attempt to download the retired CUDA
tarball. `npm run test:docker` (`tests/docker/assert-pubchi-dockerfiles.mjs`)
checks the pinned image digest, CUDA-skip setting and dedicated Pubchi image
defaults. Each Pubchi image starts its own entry point. Remove legacy
`dist/main.js` overrides before deploying these images. See the
[image guide](../pubchi-docker.md) for details.

| Service | Dockerfile | Default command | Role |
|---|---|---|---|
| Jeb | `Dockerfile` (final stage `jeb`) | `node dist/main.js --role all` | Single replica spawning `ingest`, `reason` and `publish` children. The knowledge HTTP server and weekly job are optional |
| Pubchi runtime | `Dockerfile.pubchi` | `node dist/pubchi-main.js` | Stateless, keyless HTTP gateway serving `/healthz`, `/v1/query`, and `/v1/feed` |
| Pubchi migrator | `Dockerfile.pubchi-migrate` | `node dist/pubchi-migrate.js` | One-shot migration runner (`restart: never`); applies `pubchi-migrations/*.sql` and exits 0 |

By default, the `--role all` parent runs Jeb migrations before spawning the
children with `JEB_SKIP_MIGRATIONS=1`. An unexpected child exit causes the
parent to stop the other children and exit with an error. Configure the
platform to restart the whole service. Stop the old instance before starting
any replacement, including during redeploys. Keep one publisher per identity.

Jeb and Pubchi containers are stateless at the filesystem level. `Dockerfile`
bakes the `Xenova/bge-small-en-v1.5` embedding cache into `/app/.cache/jeb-models`
during the build (`scripts/warm-embeddings.ts`), along with `sources.yaml` and
`personas/`. Only PostgreSQL requires persistent storage.

## 2. Port architecture and `PORT` handling

Jeb and Pubchi handle port configuration differently. This distinction matters
on platforms that inject `PORT` or expose only one port per service (such as
Cloud Run).

| Service / child | Port variable | Default | Bind variable / host | Endpoints |
|---|---|---|---|---|
| Jeb `ingest` child | `JEB_PORT` (fallback `JEB_HEALTH_PORT`); **ignores `PORT`** | unset (disabled) | `JEB_BIND` (default `127.0.0.1`) | `GET /readyz`, `GET /healthz` (`ok`, `role: "ingest"`, `lastPollAgeMs`), `GET /metrics` |
| Jeb `reason` child | `JEB_PORT + 1` | unset | `JEB_BIND` (default `127.0.0.1`) | `GET /readyz`, `GET /healthz` (`ok`, `role: "reason"`, `lastPollAgeMs`), `GET /metrics` |
| Jeb `publish` child (health) | `JEB_PORT + 2` | unset | `JEB_BIND` (default `127.0.0.1`) | `GET /readyz`, `GET /healthz` (`ok`, `role: "publish"`, `lastPollAgeMs`, `publisher_auth: "ok"\|"failed"\|"paused"\|"checking"`, `writer_epoch: "confirmed"\|"checking"\|"paused"`, `held_publishes`), `GET /metrics` |
| Jeb `publish` child (knowledge) | `JEB_KNOWLEDGE_PORT` | `8091` | `JEB_KNOWLEDGE_BIND` (default `::`) | `POST /internal/knowledge/retrieve` (private network only; checks `Host` == `JEB_KNOWLEDGE_PRIVATE_HOST` + bearer token) |
| Jeb `publish` child (admin, optional) | `JEB_ADMIN_PORT` | **none** (disabled when unset) | Always **`127.0.0.1`** (`listenAdmin` refuses non-loopback hosts regardless of `JEB_BIND`) | `POST /admin/switch/{name}` (`Authorization: Bearer $ADMIN_TOKEN`) |
| Pubchi runtime | `PUBCHI_PORT`, falling back to `PORT` | `3015` | `PUBCHI_BIND` (default `127.0.0.1`; non-loopback requires `PUBCHI_BIND_DANGEROUS=1`) | `GET /healthz`, `POST /v1/query`, `POST /v1/feed` |

Key operational consequences:

1. Under `--role all` with `JEB_PORT=8080`, Jeb uses **three private health
   ports** (`8080`, `8081`, `8082`). For routine monitoring,
   [`GET /readyz`](jeb-staging.md#check-readiness) on `8080` checks all
   three. The other two listeners must be reachable inside the container.
   Enabling `JEB_KNOWLEDGE_ENDPOINT_ENABLED=1`
   adds a fourth port (`8091` by default) for Pubchi.
2. Jeb never reads `PORT`. Always set `JEB_PORT` explicitly when health probes
   are required.
3. Because `JEB_ADMIN_PORT` has no default, admin HTTP endpoints are off unless
   explicitly enabled. When enabled, `listenAdmin` enforces loopback-only
   binding (`127.0.0.1`, `::1`, or `localhost`).
4. Never expose port `8091` to the public internet. Keep it on a private
   network reachable only by the Pubchi runtime service.

## 3. Databases, roles, and bootstrap SQL

When deploying both services, use separate databases on the same PostgreSQL
16+ server or separate servers with distinct non-superuser roles.

| Database | Extensions required | Schema ledger | Roles | Bootstrap SQL |
|---|---|---|---|---|
| Jeb (`jeb`) | `vector` (`>= 0.8`), `pg_trgm` | `public.migrations` (44 files in `apps/jeb/src/infrastructure/database/migrations/`, head `124_published_request_id.sql`) | `jeb_app` (non-superuser owner of `jeb`; optional `JEB_DB_URL_INGEST` / `JEB_DB_URL_REASON` for split read/write roles) | `ops/sql/bootstrap-jeb.sql` |
| Pubchi (`pubchi`) | none (`plpgsql` only) | `public.pubchi_migrations` (2 files in `apps/pubchi/src/infrastructure/database/pubchi-migrations/`, head version `2`) | `pubchi_migrator` (non-superuser owner, used only by `--role pubchi-migrate`); `pubchi_runtime` (least-privilege DML only, no DDL, no `CREATE` on `public`) | `ops/sql/bootstrap-pubchi-init.sql`, then `--role pubchi-migrate`, then `ops/sql/bootstrap-pubchi-grants.sql` |

Jeb uses the `001_jeb_foundation.sql` migration history. Preserve any original
application database with `001_initial_schema.sql` separately. Jeb checks the
recorded filenames and rejects conflicting migration IDs. A fresh Jeb
database requires `JEB_BOT_PK` for the persona registry in migration 110.

Jeb migrations 108 and 109 created earlier Pubchi tables in the Jeb schema.
The dedicated Pubchi service uses its own database and migration ledger.
Run `node dist/pubchi-migrate.js` with only the Pubchi owner's `DATABASE_URL` as
application configuration. The runtime verifies migration versions,
filenames, checksums and required tables before listening.

### Exact Pubchi runtime least-privilege grant matrix

`ops/sql/bootstrap-pubchi-grants.sql` applies (and `scripts/ops/preflight-handoff.sh`
verifies as `current_user`):

| Object | Granted to `pubchi_runtime` | Rationale |
|---|---|---|
| Schema `public` | `USAGE` only (`CREATE` revoked from `PUBLIC` and `pubchi_runtime`) | Runtime never executes DDL |
| `public.pubchi_migrations`, `public.switches`, `public.kill_switch` | `SELECT` | Readiness check and kill-switch enforcement |
| `public.pubchi_nonces` | `SELECT`, `INSERT`, `DELETE` | Nonce replay check and expiry sweep (`apps/pubchi/src/nonce.ts`) |
| `public.pubchi_budget_day` | `SELECT`, `INSERT`, `UPDATE` | Atomic reservation, resize, and refund (`apps/pubchi/src/budget.ts`) |
| `public.token_usage` | `INSERT` only | Runtime only inserts settlement rows (`apps/pubchi/src/budget.ts`) |
| `public.scout_queries` | `SELECT`, `INSERT`, `DELETE` (never `UPDATE`) | Budget counts, audit inserts, and reservation cleanup (`packages/bot-kit/src/scout/budget.ts`) |
| `public.scout_queries_id_seq`, `public.token_usage_id_seq` | `USAGE`, `SELECT` | Required for `BIGSERIAL` inserts |

### Data migration rules

- **Jeb bootstrap.** Create extensions `vector` (`>= 0.8`) and `pg_trgm` as
  server admin via `ops/sql/bootstrap-jeb.sql` before first boot or restore.
- **New staging identity.** [Prepare the account](secret-reissue-checklist.md#staging-identity)
  and set its public `JEB_BOT_PK`. Before starting Jeb, run
  `node dist/main.js --role ingest-knowledge --full` with the staging owner
  `DATABASE_URL`, migrations enabled and no signing key. When using the image
  entrypoint, pass only `--role ingest-knowledge --full`. Check the report for
  refusals and nonzero document and chunk counts.
- **Existing Jeb identity.** Stop all writers and prevent automatic restarts
  before taking the final `pg_dump -Fc` of its matching Jeb database.
  Restore into a clean non-superuser-owned database with
  `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=jeb_app`
  so extension comments owned by the server admin do not cause restore errors
  and any real restore error halts immediately. Run the Jeb migrations with
  the original public key and reapply `ops/sql/bootstrap-jeb-grants.sql`
  before starting a single publisher.
- **Pubchi:** Start with a clean database. To transfer an existing service,
  restore its dedicated Pubchi archive first with
  `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=pubchi_migrator`
  then run the Pubchi migrator. For a fresh install run the same migrator
  on the empty database. After a successful exit apply
  `ops/sql/bootstrap-pubchi-grants.sql` before starting the runtime.

## 4. Network dependencies

| From | To | Purpose |
|---|---|---|
| Jeb, Pubchi | `https://api.moonshot.ai/v1` | Kimi model inference and Kimi web search (`JEB_MODEL_API_KEY`) |
| Jeb, Pubchi | `JEB_NEXUS_URL`, `JEB_SCOUT_URL` | Pubky Nexus reads and Nexus Scout graph queries |
| Jeb (`publish` child) | Pubky relays and bot homeserver | Sign in and publish posts, replies and tags. `JEB_HOMESERVER` selects the server at signup |
| Jeb (`ingest-knowledge`, `drafts` CLI) | Public Git repositories and configured `sources.yaml` HTTP sites | Knowledge corpus ingest and optional draft evidence |
| Pubchi runtime | `http://<jeb-private-host>:8091/internal/knowledge/retrieve` | Bounded public-corpus retrieval over the private network (`PUBCHI_KNOWLEDGE_TOKEN`) |
| Pubky App browsers | `https://<pubchi-api-origin>` | Signed owner requests (`PUBCHI_AUDIENCE_ORIGINS`, `PUBCHI_ALLOWED_ORIGINS`) |

## 5. Local reference stack

`docker-compose.yml` provides a complete local reference topology with:

- `postgres` (`pgvector/pgvector:pg17`) for Jeb, bound on `127.0.0.1:5432`,
  running as `user: postgres` under `read_only: true`, `cap_drop: [ALL]`, and
  `no-new-privileges:true` with a TCP `pg_isready` healthcheck.
- `pubchi-postgres` (`postgres:17-alpine`) for Pubchi, bound on
  `127.0.0.1:5433`, with the same non-root restrictions and TCP `pg_isready`
  healthcheck.
- Separate `ingest`, `reason`, and `publish` Jeb containers (waiting for
  `postgres: service_healthy`, with `ADMIN_TOKEN` and `JEB_ADMIN_PORT` wired
  exclusively to `publish`, plus the internal `8091` knowledge server on
  `publish`).
- One-shot `pubchi-migrate` (waiting for `pubchi-postgres: service_healthy`)
  followed by `pubchi` (waiting for `pubchi-postgres: service_healthy` and
  `pubchi-migrate: service_completed_successfully`), bound on `127.0.0.1:3015`
  and calling `http://publish:8091/internal/knowledge/retrieve`. Compose defaults
  to the Pubchi owner for local use. Set `PUBCHI_RUNTIME_DB_URL` in Compose to
  test the restricted runtime role after provisioning its grants.

Start and wait for both databases with
`docker compose up -d --wait postgres pubchi-postgres`.

**Upgrading existing local PG16 volumes:** PostgreSQL major-version data
directories are not binary-compatible across PG16 and PG17/PG18. If a local
`pgdata` volume was created with the older `postgres:16-alpine` compose file,
either recreate disposable local volumes (`docker compose down -v`) or export
from PG16 with `pg_dump -Fc`, remove the old volume, start the new `pgvector`
container, and restore with
`pg_restore --no-owner --no-acl --no-comments --exit-on-error`. If switching
Compose to PG18 images (`pgvector/pgvector:pg18` / `postgres:18-alpine`),
update the volume mount target from `/var/lib/postgresql/data` to
`/var/lib/postgresql` (PG18 stores `PGDATA` in `/var/lib/postgresql/18/docker`).

## 6. Clean-clone repo artefacts vs platform-managed state

What lives in the repository:

- All three Dockerfiles and `tests/docker/assert-pubchi-dockerfiles.mjs`.
- Both SQL migration directories (`migrations/` and `pubchi-migrations/`),
  copied into `dist/` by `npm run build`.
- `sources.yaml` (29 entries; 27 enabled, 2 disabled local entries) and `personas/`.
- Non-secret env templates (`ops/env/`), DB bootstrap SQL (`ops/sql/`), and
  verification scripts (`scripts/ops/`).

What the target platform supplies:

- Service build/deploy wiring (Dockerfile path, command, health check, single
  replica for Jeb, private DNS for `8091` if enabled).
- Secret store entries (see [secret-reissue-checklist.md](secret-reissue-checklist.md)).
- Managed PostgreSQL instances, backups/PITR, and database restores at cutover.
- Public TLS domains, ingress proxy config, monitoring, and alerting.
