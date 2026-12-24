# Service and Deployment Topology (Jeb, Pubchi and Knowledge)

For [Jeb-only staging](jeb-staging.md), deploy Jeb and PostgreSQL. Jeb
imports its corpus and searches the database directly. It has no HTTP
retrieval listener and needs no Knowledge settings or bearer.

Private retrieval is optional for Pubchi. When enabled, Pubchi calls
[Knowledge](knowledge.md), a separate reader on the Jeb database.
Pubchi keeps its own database. Expose only the Pubchi API to public traffic.

For a joint deployment, see the [handoff plan](infra-handoff.md) and
[environment reference](env-manifest.md). The proposed topology below
does not establish which services, revisions or hosts are live.

## 1. Container images

Four dedicated Dockerfiles sit at the repository root. They pin the same
Node base image digest and set `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` during
`npm ci` so `linux/amd64` builds do not attempt to download the retired CUDA
tarball. `npm run test:docker` (`tests/docker/assert-pubchi-dockerfiles.mjs`)
checks the pinned image digest, CUDA-skip setting and dedicated Pubchi image
defaults. Each Pubchi image starts its own entry point. Remove legacy
`dist/main.js` overrides before deploying these images. See the
[image guide](../pubchi-docker.md) for details.

| Service | Dockerfile | Default command | Role |
|---|---|---|---|
| Jeb | `Dockerfile` (final stage `jeb`) | `node dist/main.js --role all` | One replica runs `ingest`, `reason` and `publish` children and the optional weekly job |
| Knowledge (optional) | `Dockerfile.knowledge` | `node apps/knowledge/dist/main.js` | Private HTTP reader for Pubchi. No migrations, corpus ingestion or signing keys |
| Pubchi runtime | `Dockerfile.pubchi` | `node dist/pubchi-main.js` | Stateless, keyless HTTP gateway serving `/healthz`, `/v1/query`, and `/v1/feed` |
| Pubchi migrator | `Dockerfile.pubchi-migrate` | `node dist/pubchi-migrate.js` | One-shot migration runner (`restart: never`); applies `pubchi-migrations/*.sql` and exits 0 |

By default, the `--role all` parent runs Jeb migrations before spawning the
children with `JEB_SKIP_MIGRATIONS=1`. An unexpected child exit causes the
parent to stop the other children and exit with an error. Configure the
platform to restart the whole service. Stop the old instance before starting
any replacement, including during redeploys. Keep one publisher per identity.

Jeb and Knowledge each ship the local embedding model in
`/app/.cache/jeb-models`. Jeb also ships `sources.yaml` and `personas/`.
Knowledge reads the indexed corpus in place and needs no separate volume or
database backup. PostgreSQL holds the persistent state.

## 2. Port architecture and `PORT` handling

Only Pubchi falls back to a platform-injected `PORT`. Configure Jeb’s health
ports and the separate Knowledge listener explicitly when needed.

| Service / child | Port variable | Default | Bind variable / host | Endpoints |
|---|---|---|---|---|
| Jeb `ingest` child | `JEB_PORT` (fallback `JEB_HEALTH_PORT`); **ignores `PORT`** | unset (disabled) | `JEB_BIND` (default `127.0.0.1`) | `GET /readyz`, `GET /healthz` (`ok`, `role: "ingest"`, `lastPollAgeMs`), `GET /metrics` |
| Jeb `reason` child | `JEB_PORT + 1` | unset | `JEB_BIND` (default `127.0.0.1`) | `GET /readyz`, `GET /healthz` (`ok`, `role: "reason"`, `lastPollAgeMs`), `GET /metrics` |
| Jeb `publish` child (health) | `JEB_PORT + 2` | unset | `JEB_BIND` (default `127.0.0.1`) | `GET /readyz`, `GET /healthz` (`ok`, `role: "publish"`, `lastPollAgeMs`, `publisher_auth: "ok"\|"failed"\|"paused"\|"checking"`, `writer_epoch: "confirmed"\|"checking"\|"paused"`, `held_publishes`), `GET /metrics` |
| Knowledge | `JEB_KNOWLEDGE_PORT` | `8091` | `JEB_KNOWLEDGE_BIND` defaults to `127.0.0.1` in code and `0.0.0.0` in the image | `GET /healthz` for liveness, `GET /readyz` for database access and `POST /internal/knowledge/retrieve` with the private hostname and bearer |
| Jeb `publish` child (admin, optional) | `JEB_ADMIN_PORT` | **none** (disabled when unset) | Always **`127.0.0.1`** (`listenAdmin` refuses non-loopback hosts regardless of `JEB_BIND`) | `POST /admin/switch/{name}` (`Authorization: Bearer $ADMIN_TOKEN`) |
| Pubchi runtime | `PUBCHI_PORT`, falling back to `PORT` | `3015` | `PUBCHI_BIND` (default `127.0.0.1`; non-loopback requires `PUBCHI_BIND_DANGEROUS=1`) | `GET /healthz`, `POST /v1/query`, `POST /v1/feed` |

### Listener configuration

1. Under `--role all` with `JEB_PORT=8080`, Jeb uses **three private health
   ports** (`8080`, `8081`, `8082`). For routine monitoring,
   [`GET /readyz`](jeb-staging.md#check-readiness) on `8080` checks all
   three. The other two listeners must be reachable inside the container.
2. Jeb never reads `PORT`. Always set `JEB_PORT` explicitly when health probes
   are required.
3. Because `JEB_ADMIN_PORT` has no default, admin HTTP endpoints are off unless
   explicitly enabled. When enabled, `listenAdmin` enforces loopback-only
   binding (`127.0.0.1`, `::1`, or `localhost`).
4. Keep Knowledge on a private network. Allow access from Pubchi and
   authorized probes. Match `JEB_KNOWLEDGE_PRIVATE_HOST` to the hostname in
   `PUBCHI_KNOWLEDGE_URL`. Only the retrieval path checks the host and bearer,
   so keep the health endpoints private too.

## 3. Databases, roles, and bootstrap SQL

Use separate Jeb and Pubchi databases on the same PostgreSQL 16+ server or
different servers. Use a distinct non-superuser login for each workload.

| Database | Extensions required | Schema ledger | Roles | Bootstrap SQL |
|---|---|---|---|---|
| Jeb (`jeb`) | `vector` (`>= 0.8`), `pg_trgm` | `public.migrations` (48 files in `apps/jeb/src/infrastructure/database/migrations/`, head `128_interaction_tag_hygiene.sql`) | `jeb_app` (non-superuser owner) and optional [separate worker logins](#separate-jeb-database-roles) | `ops/sql/bootstrap-jeb.sql` |
| Pubchi (`pubchi`) | none (`plpgsql` only) | `public.pubchi_migrations` (2 files in `apps/pubchi/src/infrastructure/database/pubchi-migrations/`, head version `2`) | `pubchi_migrator` (non-superuser owner, used only by `node dist/pubchi-migrate.js`) and `pubchi_runtime` (least-privilege DML only, no DDL, no `CREATE` on `public`) | `ops/sql/bootstrap-pubchi-init.sql`, then `node dist/pubchi-migrate.js`, then `ops/sql/bootstrap-pubchi-grants.sql` |

Jeb uses the `001_jeb_foundation.sql` migration history. Preserve any original
application database with `001_initial_schema.sql` separately. Jeb checks the
recorded filenames and rejects conflicting migration IDs. A fresh Jeb
database requires `JEB_BOT_PK` for the persona registry in migration 110.

Jeb migrations 108 and 109 created earlier Pubchi tables in the Jeb schema.
The dedicated Pubchi service uses its own database and migration ledger.
From the repository root, run `npm run pubchi-migrate` with the Pubchi
owner's `DATABASE_URL`. After applying the runtime grants, start `npm run pubchi`
with the restricted runtime connection. The two Docker images supply their
own commands. The runtime verifies migration versions,
filenames, checksums and required tables before listening.

### Separate Jeb database roles

Single-URL installations still migrate at startup. To separate schema ownership
from the three workers, stop the writers, take a backup and use the following
steps on the same Jeb database.

1. Use the existing schema owner for migrations. For a new database, run
   [bootstrap-jeb.sql](../../ops/sql/bootstrap-jeb.sql) first. Use a dedicated
   job with only the owner's `DATABASE_URL` and the actual public `JEB_BOT_PK`.
   Run `node dist/main.js --role jeb-migrate` or pass `--role jeb-migrate` to
   the Jeb image. Wait for exit 0. Migration 125 preserves existing debug
   data and moves the last worker schema changes into the migration ledger.
   Migration 126 replaces the writable Scout view and adds a restricted
   function for interaction tags. Migration 127 validates post addresses and
   reserves one of four target slots for the source mention. Migration 128
   replaces the same function to reject malformed tag labels and to store
   legacy post addresses without padding. It changes no data and keeps the
   existing grants. Keep workers offline until grants are reapplied.
2. As a database administrator, create three dedicated logins without
   memberships or existing privileges. Assign passwords through your secret
   manager. Use the database restrictions from the bootstrap script, including
   revoking `TEMP` on the database and `CREATE` on the public schema from
   `PUBLIC`. As the owner, run the following after migrations and repeat it
   after a restore that omits grants. The script rebuilds the three logins'
   direct privileges in the public schema. It rejects unsafe logins and
   unexpected grants. That includes `PUBLIC` access to any other schema,
   `PUBLIC` default privileges beyond PostgreSQL's built-in global function
   and type defaults, and privileges on tablespaces or server parameters
   held by a worker or by `PUBLIC`. An extension or provider schema that `PUBLIC` can use
   also stops the script: revoke it with
   `REVOKE ALL ON SCHEMA <name> FROM PUBLIC` or move the extension, then
   run the script again. Use dedicated logins and check any reported drift
   before restarting. Run `bootstrap-jeb-grants.sql` even for single-login
   restores to remove default public access to the worker functions.

   ```sh
   psql -X "$DATABASE_URL" -v ingest_role=jeb_ingest -v reason_role=jeb_reason \
     -v publish_role=jeb_publish -f ops/sql/bootstrap-jeb-runtime.sql
   ```

3. In the service, set `JEB_SKIP_MIGRATIONS=1`. Give the supervisor the reason
   login as `DATABASE_URL` for identity and corpus checks. Set
   `JEB_DB_URL_INGEST`, `JEB_DB_URL_REASON` and `JEB_DB_URL_PUBLISH` to the
   three worker URLs. Each child receives just its own URL as `DATABASE_URL`.
   A missing or blank override falls back to the supervisor URL. Standalone
   workers need only their own `DATABASE_URL` and the same skip setting.
   Each process verifies the migration IDs and filenames before starting.
   Existing restricted logins need `SELECT (id, filename)` on `public.migrations`.

Neither script judges other databases on the same server. A restored copy
can share the three logins, and the privileges inside another database,
including its `PUBLIC` grants, are only visible from a connection to it.
By default `PUBLIC` can connect to every database. As an administrator,
list what each worker login can reach, from any database:

```sql
SELECT r.rolname, d.datname,
       has_database_privilege(r.oid, d.oid, 'CONNECT') AS can_connect,
       EXISTS (SELECT FROM pg_shdepend s
               WHERE s.refclassid = 'pg_authid'::regclass AND s.refobjid = r.oid
                 AND s.dbid = d.oid) AS has_grants
FROM pg_roles r CROSS JOIN pg_database d
WHERE r.rolname IN ('jeb_ingest', 'jeb_reason', 'jeb_publish') AND d.datallowconn
ORDER BY 1, 2;
```

Expect `can_connect` only for Jeb databases. Revoke `CONNECT` from `PUBLIC`
on the others, or deny these logins in `pg_hba.conf`. Where `has_grants`
is true for a database that is not a Jeb copy, connect to it and revoke them.

The [worker grants](../../ops/sql/bootstrap-jeb-runtime.sql) cover ingest,
reason (including the weekly scheduler) and publish (including loopback admin).
Reason can enqueue standalone articles with approval fields. Treat it as a trusted
producer even when weekly scheduling is disabled. Both the supervised and
standalone Scout canaries use the reason login. They can pause Scout through
`public.trip_scout_switch()`. Resuming Scout requires an operator action.
Reason can request interaction tags through `public.enqueue_interaction_tag`
without writing to the tag table or setting an operator approval. The publisher
checks its own reply confirmation and verifies any additional target against
the source post in Nexus and the published answer. Allow the publisher to
read from the configured Nexus endpoint. See [tag rules](../publishing.md).

Before upgrading to migration 127, pause new work and drain pending reply
and interaction tags. Historical replies have no publisher confirmation.
Outstanding self-tags on those replies will be skipped and automatic
interaction tags will time out. Do not backfill confirmations from
`handled_mentions`. Reapply the worker grants before restarting the services.

Use a separate operator `DATABASE_URL` scoped to each job for corpus imports,
project editing, tag approval, requeue, maintenance, `--role weekly run --force`
and `--recover-legacy-post-ids`. A forced run deletes a skipped slot from
`weekly_posts`. Legacy recovery also needs access to `weekly_legacy_recoveries`.
Omit all three worker URL overrides from operator jobs and set
`JEB_SKIP_MIGRATIONS=1` after migration. For [deployment preflight](jeb-staging.md#deployment-preflight)
supply the operator URL as `JEB_DATABASE_URL` in the preflight process only.
Include the three worker overrides in that process to verify their logins
and privileges before starting or resuming workers.

### Knowledge reader on the Jeb database

After Jeb migrations, create a dedicated login (default `knowledge_reader`)
without elevated attributes, memberships or owned objects. As an administrator
in the Jeb database, apply [the reader grants](../../ops/sql/bootstrap-knowledge-grants.sql).
They set a read-only transaction default for that login in this database,
grant `CONNECT` and schema `USAGE`, and grant `SELECT` on `knowledge_sources`,
`knowledge_documents` and `knowledge_chunks`. The existing `PUBLIC` reads of
`publisher_history_cutover` and `maintenance_windows` remain in place.

Use the reader database URL only on Knowledge. Startup and `/readyz` check effective
access. Verify a retrieval as well to confirm the corpus contains usable
public results. See [setup and probes](knowledge.md) and the
[reader environment template](../../ops/env/knowledge.env.example).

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
  refusals and nonzero document and chunk counts. Exit status 2 means some
  content could not be read (`ingest.unavailable`). Run it again.
- **Existing Jeb identity.** Stop all writers and prevent automatic restarts
  before taking the final `pg_dump -Fc` of its matching Jeb database.
  Restore into a clean non-superuser-owned database with
  `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=jeb_app`
  so extension comments owned by the server admin do not cause restore errors
  and any real restore error halts immediately. Run the Jeb migrations with
  the original public key and reapply `ops/sql/bootstrap-jeb-grants.sql`
  before starting a single publisher. For separate roles reapply
  `ops/sql/bootstrap-jeb-runtime.sql` and verify the three worker logins.
- **Knowledge.** The corpus travels with the Jeb backup. Reapply
  `ops/sql/bootstrap-knowledge-grants.sql` after migrations on the restored
  Jeb database before starting the reader. Use the same embedding model as
  the corpus importer.
- **Pubchi.** Start with a clean database. To transfer an existing service,
  restore its dedicated Pubchi archive first with
  `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=pubchi_migrator`
  then run the Pubchi migrator. For a fresh install run the same migrator
  on the empty database. After a successful exit apply
  `ops/sql/bootstrap-pubchi-grants.sql` before starting the runtime.

### Replacing the endpoint in place

If Pubchi already calls a legacy Jeb listener, keep that publisher running
while you deploy Knowledge on its own private hostname against the same
Jeb database. Check `/readyz`, a valid retrieval and rejection of an invalid
bearer from Pubchi’s network. Switch Pubchi’s URL and bearer together and
verify a signed ask with a knowledge citation. If the check fails, return
Pubchi to the previous URL and bearer while the old endpoint is available.
After success, upgrade Jeb with the listener settings and bearer removed.
Stop the old publisher before starting its replacement.

## 4. Network dependencies

| From | To | Purpose |
|---|---|---|
| Jeb, Pubchi | `https://api.moonshot.ai/v1` | Kimi model inference and Kimi web search (`JEB_MODEL_API_KEY`) |
| Jeb, Pubchi | `JEB_NEXUS_URL`, `JEB_SCOUT_URL` | Pubky Nexus reads and Nexus Scout graph queries |
| Jeb (`publish` child) | Pubky relays and bot homeserver | Sign in and publish posts, replies and tags. `JEB_HOMESERVER` selects the server at signup |
| Jeb (`ingest-knowledge`, `drafts` CLI) | Public Git repositories and configured `sources.yaml` HTTP sites | Knowledge corpus ingest and optional draft evidence |
| Pubchi runtime | `http://<knowledge-private-host>:8091/internal/knowledge/retrieve` | Optional private retrieval with `PUBCHI_KNOWLEDGE_TOKEN` |
| Knowledge | Jeb PostgreSQL database | Read the corpus using the dedicated reader login |
| Knowledge, when using remote embeddings | `JEB_EMBED_BASE_URL` | Embed queries using the same model as ingestion. The default image uses local embeddings |
| Pubky App browsers | `https://<pubchi-api-origin>` | Signed owner requests (`PUBCHI_AUDIENCE_ORIGINS`, `PUBCHI_ALLOWED_ORIGINS`) |

## 5. Local reference stack

The default [Compose stack](../../docker-compose.yml) leaves private
retrieval disabled. It includes these services.

- `postgres` (`pgvector/pgvector:pg17`) for Jeb, bound on `127.0.0.1:5432`,
  running as `user: postgres` under `read_only: true`, `cap_drop: [ALL]`, and
  `no-new-privileges:true` with a TCP `pg_isready` healthcheck.
- `pubchi-postgres` (`postgres:17-alpine`) for Pubchi, bound on
  `127.0.0.1:5433`, with the same non-root restrictions and TCP `pg_isready`
  healthcheck.
- A keyless `jeb-migrate` job waits for healthy `postgres`. The `ingest`,
  `reason` and `publish` containers wait for the job to succeed. Compose
  defaults to the local owner URL. Supply all three worker URL overrides to
  exercise restricted grants. Only `publish` receives the admin settings.
- `pubchi-migrate` waits for a healthy database. After migration, the local
  `pubchi-grants` job creates the restricted login and applies the deployment
  grants. `pubchi` waits for the job to succeed before serving on `127.0.0.1:3015`.

To run one application, use `-f compose.jeb.yml` or follow the
[standalone Pubchi instructions](../pubchi-docker.md#local-pubchi-without-jeb).
The combined stack also requires distinct `PUBCHI_POSTGRES_PASSWORD` and
`PUBCHI_RUNTIME_PASSWORD` values. Set `PUBCHI_POSTGRES_PORT` if 5433 is busy.

Start and wait for both databases with
`docker compose up -d --wait postgres pubchi-postgres`.

### Restricted Jeb logins on a fresh volume

Leave `JEB_DB_URL_INGEST`, `JEB_DB_URL_REASON` and `JEB_DB_URL_PUBLISH` unset
until you have provisioned all three logins.

1. Run `docker compose up -d --wait postgres` and `docker compose run --rm jeb-migrate`.
2. Provision the logins and apply the [worker grants](#separate-jeb-database-roles)
   to the migrated database.
3. Set all three worker URLs and run `docker compose up -d ingest reason publish`.

### Optional Knowledge profile

1. After Jeb migrations and corpus import, follow the [reader setup](knowledge.md)
   on database `jeb` in the Compose `postgres` service. Set `KNOWLEDGE_DATABASE_URL` to the
   reader login URL using `postgres:5432/jeb` and supply `PUBCHI_KNOWLEDGE_TOKEN`.
2. Run `docker compose --profile knowledge up -d --wait knowledge`.
   Compose maps the URL to `DATABASE_URL` in the reader, sets the private
   hostname to `knowledge` and keeps port `8091` inside the Compose network.
   Probe `http://knowledge:8091/internal/knowledge/retrieve` there.
3. Set `PUBCHI_KNOWLEDGE_ENABLED=1` and run
   `docker compose --profile knowledge up -d pubchi`. Verify a signed
   ask. Pubchi does not wait for Knowledge on startup, so check the reader
   before enabling the client. To disable retrieval, set
   `PUBCHI_KNOWLEDGE_ENABLED=0` and recreate Pubchi before stopping Knowledge.

### Upgrading existing local PG16 volumes

PostgreSQL data directories are specific to a major version. If a local
`pgdata` volume was created with the older `postgres:16-alpine` compose file,
either recreate disposable local volumes (`docker compose down -v`) or export
from PG16 with `pg_dump -Fc`, remove the old volume, start the new `pgvector`
container, and restore with
`pg_restore --no-owner --no-acl --no-comments --exit-on-error`. If switching
Compose to PG18 images (`pgvector/pgvector:pg18` / `postgres:18-alpine`),
update the volume mount target from `/var/lib/postgresql/data` to
`/var/lib/postgresql` (PG18 stores `PGDATA` in `/var/lib/postgresql/18/docker`).

## 6. Clean-clone repo artefacts vs platform-managed state

### Repository contents

- All four Dockerfiles and `tests/docker/assert-pubchi-dockerfiles.mjs`.
- Both SQL migration directories (`migrations/` and `pubchi-migrations/`),
  packaged with the respective migration runners.
- `sources.yaml` (29 entries; 27 enabled, 2 disabled local entries) and `personas/`.
- Non-secret env templates (`ops/env/`), DB bootstrap SQL (`ops/sql/`), and
  verification scripts (`scripts/ops/`).

### Platform configuration

- Service build/deploy wiring (Dockerfile path, command, health check, single
  replica for Jeb, private DNS and port `8091` for optional Knowledge).
- Secret store entries (see [secret-reissue-checklist.md](secret-reissue-checklist.md)).
- Managed PostgreSQL instances, backups/PITR, and database restores at cutover.
- Public TLS domains, ingress proxy config, monitoring, and alerting.
