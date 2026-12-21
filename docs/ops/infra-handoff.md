# Infrastructure Handoff Plan (Jeb, Pubchi and Knowledge)

**Staging Jeb alone?** Follow the [Jeb staging guide](jeb-staging.md).
Jeb imports and searches its own PostgreSQL corpus. It needs no private
retrieval service, enable flag, bearer, Pubchi deployment or App preview.

This plan covers a **joint handoff** with private retrieval enabled.
[Knowledge](knowledge.md) is an optional service that reads Jeb’s database
for Pubchi. The plan describes the target architecture. Confirm which
services and databases exist before planning a transfer. See the
[deployment topology](deployment-topology.md), [environment reference](env-manifest.md)
and [credential checklist](secret-reissue-checklist.md).

## Build source and deployment

The canonical source for all four images is [pubky/pubky-ai-bot on main](https://github.com/pubky/pubky-ai-bot/tree/main).
Build staging from a revision that passed CI. Promote the tested images to
production only after staging verification. Run `bash scripts/node-version.sh` at the
repository root to read the Node version from the pinned base image.
Record the commit and each image digest with the deployment.

Verify the running repository, revision and image digests on the active host.
Record them for rollback. A merge alone gives no evidence of what is running.
Keep the hosting change and the bot account migration separate.

For a transfer, this procedure assumes the existing Jeb database starts with
`001_jeb_foundation.sql` and Pubchi already has its own database. Preserve
any original application database using `001_initial_schema.sql` separately.
Confirm both migration histories before rehearsal. See the
[database and role requirements](deployment-topology.md#3-databases-roles-and-bootstrap-sql).

Confirm the proposed owners and dates before scheduling work. The plan assigns
infrastructure to `SpontaneousOverthrow`, key custody to `BitcoinErrorLog`
and App integration to `infin1t3`. All dates are UTC.

## 1. What moves

| Component | Build | Must move together with |
|---|---|---|
| Jeb (`--role all` runs ingest, reason, publish and the optional weekly job) | `Dockerfile` | Its PostgreSQL database (`vector >= 0.8` + `pg_trgm`), because `handled_mentions`, `publish_requests`, `work_queue`, `cursor_state`, `user_optouts`, and `published` preserve idempotency and user preferences |
| Knowledge (`node apps/knowledge/dist/main.js`) | `Dockerfile.knowledge` | Dedicated read-only login to Jeb’s database, private DNS and a bearer shared only with the Pubchi runtime |
| Pubchi runtime (`node dist/pubchi-main.js`) | `Dockerfile.pubchi` | Its own PostgreSQL database and a private route to Knowledge when retrieval is enabled |
| Pubchi migrator (`node dist/pubchi-migrate.js`, one-shot) | `Dockerfile.pubchi-migrate` | The Pubchi database, run once before the runtime starts |
| Staging services (`jeb-staging`, `knowledge-staging`, `pubchi-staging`, `pubchi-staging-migrate`) and staging databases | Same four Dockerfiles | Use separate staging credentials and complete staging acceptance before production |
| Production publisher identity (`PUBKY_BOT_SECRET_KEY_HEX`, public `JEB_BOT_PK`) | Secret store entry | Jeb parent and publish child only. See [§6](#6-publisher-key-custody) |

Jeb can run without a Pubky App release. Pubchi can also be deployed and
tested before the App integration ships. For an App deployment that already
uses Pubchi, switch the API origin at cutover. For a first rollout, keep
`PUBKY_RUNTIME_PUBCHI_ENABLED=false` until the signed requests pass against
the target service. See [the App integration](https://github.com/pubky/pubky-app/pull/3044).

### Upgrading an existing retrieval endpoint in place

If Pubchi already calls Jeb for retrieval, change the endpoint **before
upgrading Jeb**. The new publisher has no retrieval listener.

1. Leave the current publisher and its endpoint available. Follow the
   [Knowledge runbook](knowledge.md) to provision a reader on the existing
   Jeb database. Deploy Knowledge under its own private hostname.
2. From Pubchi’s network, verify `/readyz` and the valid and invalid bearer
   probes in [§7](#7-acceptance-proofs). Switch Pubchi’s retrieval URL and
   bearer together and verify a signed `normal-ask` with a knowledge citation.
3. On failure, restore Pubchi’s previous URL and token while its old endpoint
   is available. After success, remove the listener settings and token from
   Jeb’s configuration. Stop the old publisher before starting the upgraded
   Jeb. Leave Knowledge running across publisher restarts.

A host transfer also requires the database and writer cutover in §4. Use the
reader on the restored target database for the target deployment.

## 2. Prerequisites

| # | Prerequisite | Owner | Done when |
|---|---|---|---|
| P1 | Target runtime for a long-running single-replica Jeb container (multi-port, child processes, outbound internet) and managed PostgreSQL 16+ with `pgvector >= 0.8` and `pg_trgm` | `SpontaneousOverthrow` | Platform, region, and PostgreSQL offering chosen (see [§9](#9-open-questions-for-the-platform-operator)) |
| P2 | Verify the active revision and select the target revision | `BitcoinErrorLog`, `infin1t3` | Current revision recorded for rollback and target build pinned to a tested tag from `pubky/pubky-ai-bot:main` |
| P3 | Build pipeline producing all four images (`Dockerfile`, `Dockerfile.knowledge`, `Dockerfile.pubchi`, `Dockerfile.pubchi-migrate`) with pinned base digests and commit SHA labels | `SpontaneousOverthrow` | Images built for `linux/amd64` from a tagged commit, digests recorded |
| P4 | Secret store entries from the [credential checklist](secret-reissue-checklist.md) | per row | Applicable staging rows ready, including the staging identity in row 10 |
| P5 | Private DNS and network access for Knowledge on `8091` | `SpontaneousOverthrow` | Pubchi can reach the reader and the reader can reach the Jeb database. No public ingress to Knowledge |
| P6 | Public hostname and TLS for the Pubchi API. Keep Jeb health checks private | `SpontaneousOverthrow`, `BitcoinErrorLog` | TLS certificates issued and origins configured as in [§5](#5-dns-and-domains) |
| P7 | Arrange encrypted transfer of production backups for Stages B and C | `BitcoinErrorLog` produces and `SpontaneousOverthrow` receives | Transfer method agreed. Verify checksums at each restore |
| P8 | Alert on [Jeb readiness](jeb-staging.md#check-readiness), Knowledge `/readyz` and Pubchi `/healthz`, `model_routing` and 5xx rates | `SpontaneousOverthrow` | Confirm delivery of test alerts for each deployed service |

## 3. Artefacts provided in this repository

- [Deployment topology](deployment-topology.md) covers services, private ports, images, database roles, local Compose upgrades and network dependencies.
- [Environment reference](env-manifest.md) covers Jeb, Knowledge, Pubchi and its migrator.
- The [Knowledge template](../../ops/env/knowledge.env.example) accompanies the [reader setup instructions](knowledge.md). Other [environment templates](../../ops/env/) cover Jeb and Pubchi (`jeb.prod.env.example`, `pubchi.prod.env.example`, `jeb.staging.env.example`, `pubchi.staging.env.example`, `pubchi-migrate.env.example`).
- [Database scripts](../../ops/sql/) include PostgreSQL bootstrap SQL (`bootstrap-jeb.sql`, `bootstrap-jeb-grants.sql`, `bootstrap-jeb-runtime.sql`, `bootstrap-knowledge-grants.sql`, `bootstrap-pubchi-init.sql`, `bootstrap-pubchi-grants.sql`) and maintenance-window SQL (`maintenance-pause-drain.sql`, `maintenance-global-pause.sql`, `maintenance-restore-switches.sql`).
- [secret-reissue-checklist.md](secret-reissue-checklist.md): per-credential ownership, action, and behavioural verification.
- `scripts/ops/preflight-handoff.sh`: read-only health (all three Jeb `/healthz` processes plus `publisher_auth: "ok"`, with no silent skips), ledger, extension, least-privilege grant, env-name, and private knowledge endpoint checks (never prints raw `psql`/`libpq` stderr; maps errors to safe categories).
- `scripts/ops/pubchi-probe.ts`: signed end-to-end acceptance probe enforcing [§7](#7-acceptance-proofs) semantic assertions (fail-closed `inconclusive` verdict when `c6-draft` routing evidence is missing or ambiguous).
- `scripts/ops/maintenance-window.ts`: operator CLI helper for switch snapshot + intake pause + queue drain, global pause, pre-maintenance notification accounting + `maintenance_windows` / `cursor_state` advance, and exact switch restoration.
- `docker-compose.yml`: local end-to-end reference stack (`pgvector/pgvector:pg17`, dedicated `postgres:17-alpine` for Pubchi, `user: postgres` with `cap_drop: [ALL]` and `no-new-privileges:true`, TCP `pg_isready` healthchecks, migrations and optional `knowledge` profile). [Standalone Pubchi](../pubchi-docker.md#local-pubchi-without-jeb) applies the managed table grants locally.
- Supporting runbooks: [pubchi-railway.md](../pubchi-railway.md), [pubchi-docker.md](../pubchi-docker.md), [pubchi-phase0-service.md](../pubchi-phase0-service.md), [knowledge.md](../knowledge.md), [publishing.md](../publishing.md), [killswitch-drill.md](../killswitch-drill.md), [persona-migrations.md](../persona-migrations.md).
- Transfer encrypted `pg_dump -Fc` archives privately to the platform operator at G2 and G3.

## 4. Sequence

### Stage A: joint staging

Use this sequence when testing Jeb, Knowledge and Pubchi together. Run operator scripts
from a checkout matching the images with development dependencies installed.
The Jeb image already runs `node dist/main.js`, so pass only the role arguments
when overriding its default command.

| Step | Action | Owner |
|---|---|---|
| A1 | Build all four `linux/amd64` images from the tested revision selected in P2 and record commit SHA and image digests | `SpontaneousOverthrow` |
| A2 | Provision staging PostgreSQL 16+; run `ops/sql/bootstrap-jeb.sql` (non-superuser `jeb_app`, `vector >= 0.8`, `pg_trgm`) and `ops/sql/bootstrap-pubchi-init.sql` (`pubchi_migrator` + `pubchi_runtime`) | `SpontaneousOverthrow` |
| A3 | Choose the [staging identity](secret-reissue-checklist.md#staging-identity). For a new account, prepare its keypair, registration token and fresh database. To transfer an existing account, stop the old Jeb instance and all writers, prevent restarts and restore its matching database **before starting the replacement**. | `BitcoinErrorLog`, `SpontaneousOverthrow` |
| A4 | Configure the [staging templates](../../ops/env/). Set the matching `JEB_BOT_PK`, homeserver, writer epoch and Nexus URL. Give Knowledge its own private DNS name. Set the matching retrieval URL on Pubchi and share the staging bearer only between Knowledge and Pubchi. Set the Pubchi API audience and allowed browser origins separately. | `SpontaneousOverthrow`, `BitcoinErrorLog` |
| A5 | Prepare the Jeb database with no signing key. For a new database follow [staging preparation](jeb-staging.md#prepare-the-service), including the migration job and worker grants for separate roles. Check refusals and record nonzero document and chunk counts. On a restored database follow steps 1 and 2 of [C3](#step-c3-database-migrations-and-grants) with staging values and check the existing corpus first. | `SpontaneousOverthrow` |
| A5a | After Jeb migrations, apply the [reader grants](../../ops/sql/bootstrap-knowledge-grants.sql) as an administrator for a dedicated staging login. Start Knowledge with its own `DATABASE_URL`. Probe readiness and retrieval from the private network before enabling Pubchi’s client. | `SpontaneousOverthrow` |
| A6 | If transferring Pubchi state, close old intake, drain, stop the old runtime and restore its dedicated backup. Run `pubchi-migrate` once with only the migrator’s `DATABASE_URL`. Confirm exit 0 and ledger head 2, then apply `ops/sql/bootstrap-pubchi-grants.sql`. Check both databases with `scripts/ops/preflight-handoff.sh --db-only` using the [staging logins](#7-acceptance-proofs), including all three worker URLs for separate roles. | `SpontaneousOverthrow` |
| A7 | Start one staging Jeb with `--role all`. For first registration, supply `JEB_SIGNUP_TOKEN` at startup, then remove it, [verify the profile](jeb-staging.md#prepare-the-service) and check sign-in after restart. Start Pubchi with `PUBCHI_KNOWLEDGE_ENABLED=1`. Run [§7](#7-acceptance-proofs), including the paused-reply restart, private retrieval and signed probes. | `BitcoinErrorLog`, `SpontaneousOverthrow` |
| A8 | For App integration, point a preview at the staging Pubchi origin and verify one signed ask and one C5 tag suggestion from the browser. | `infin1t3` |

Record service results and App integration separately. Joint service acceptance
requires the applicable [§7 checks](#7-acceptance-proofs) on staging. A8 applies
when testing the App. Keep any replaced staging instances stopped.

### Stage B: production build and rehearsal (disposable rehearsal databases)

To keep the final production target databases (`jeb`, `pubchi`) completely clean
for Step C3 (avoiding restore collisions on already-populated tables), Stage B
uses dedicated **disposable rehearsal databases** (`jeb_rehearsal`,
`pubchi_rehearsal`) and stops all rehearsal workloads before Stage C begins.

Use a separate cluster for rehearsal or set distinct `jeb_role`,
`migrator_role`, `runtime_role` and `knowledge_role` alongside the database names in B1.
Bootstrap resets passwords for matching roles across the cluster. Carry
the rehearsal roles through restore, migrations, grants and service URLs.
Keep rehearsal Pubchi private with a rehearsal-only audience until shutdown.
Apply B4 to the production configurations only. Each database keeps its own
nonce history, so rehearsal must never accept production signatures.

| Step | Action | Owner |
|---|---|---|
| B1 | Provision production PostgreSQL 16+. Bootstrap clean empty production target databases (`jeb`, `pubchi`) via `ops/sql/bootstrap-jeb.sql` (`jeb_app`) and `ops/sql/bootstrap-pubchi-init.sql` (`pubchi_migrator`, `pubchi_runtime`). Separately bootstrap **disposable rehearsal databases** (`jeb_rehearsal`, `pubchi_rehearsal`) using `-v jeb_db=jeb_rehearsal` and `-v pubchi_db=pubchi_rehearsal` | `SpontaneousOverthrow` |
| B2 | Rehearse the data copy against the disposable databases only. Export both production databases with `pg_dump -Fc` and follow the [restore rules](deployment-topology.md#data-migration-rules). Before migrations, compare row counts for `handled_mentions`, `publish_requests`, `published`, `work_queue`, `cursor_state`, `user_optouts`, `knowledge_chunks` and `pubchi_migrations`. Apply the [C3 migrations and grants](#step-c3-database-migrations-and-grants) on the rehearsal copies using the original public bot key without the signing key. | `BitcoinErrorLog` dumps, `SpontaneousOverthrow` restores |
| B3 | Rehearse the production images and networking against `jeb_rehearsal` and `pubchi_rehearsal`. Verify the reader from B2 uses a dedicated rehearsal login on `jeb_rehearsal`. Start Pubchi with the rehearsal reader URL and a bearer shared only with rehearsal Knowledge. Start Jeb with `--role all`, a **throwaway rehearsal keypair** (`npm run keygen -- --out <new-private-file>`), its matching `JEB_BOT_PK`, `JEB_SWITCH_GLOBAL=1` and `JEB_DISABLED=1`. Never use the production identity. The publisher verifies the key locally and defers homeserver sign-in and signup while paused. This rehearsal needs no registered account or `JEB_SIGNUP_TOKEN`. Check all three Jeb `/healthz` endpoints (`JEB_PORT`, `+1`, `+2`) and Pubchi health. Expect `publisher_auth` and `writer_epoch` to be `paused` on `+2`. Verify Pubchi reaches Knowledge over the private network on port `8091`. Keep both switches on throughout rehearsal. Full preflight requires an authenticated publisher after resume. | `SpontaneousOverthrow` |
| B4 | Add the new production Pubchi origin as the first entry of `PUBCHI_AUDIENCE_ORIGINS` on both the legacy and target Pubchi configurations so both origins remain valid audiences during the App switch | `BitcoinErrorLog`, `SpontaneousOverthrow` |
| B5 | Stop rehearsal Jeb, Pubchi and Knowledge. Drop `jeb_rehearsal` and `pubchi_rehearsal`, confirm the production target databases (`jeb`, `pubchi`) remain clean and empty, and confirm the App continues working against the legacy origin | `SpontaneousOverthrow`, `BitcoinErrorLog`, `infin1t3` |

### Stage C: cutover (one evening, outside a weekly-job window)

**Before C1, check the running legacy scheduler.** If its build predates
`weekly_schedule`, record the current `JEB_WEEKLY_ENABLED` setting and restart
the legacy reason process with `JEB_WEEKLY_ENABLED=0`. For a combined service,
stop the old instance before starting its replacement. Confirm the scheduler
is off and let any manual weekly runs finish before taking the snapshot.
Keep the publisher running so accepted weekly posts can drain. Leave the
`weekly` send switch at its original value. Restore the recorded environment
setting on the active service after the switch restore, including on rollback.

**Maintenance pause policy:** mentions authored during the cutover or rollback
maintenance window are **skipped** (not answered retroactively when ingest
resumes). See [Maintenance pause semantics and cursor verification](#maintenance-pause-semantics-and-cursor-verification) below.

| Step | Action | Owner |
|---|---|---|
| C1 | **Snapshot switches, stop intake, drain queues, then pause legacy Jeb and close legacy Pubchi intake:** (a) Run `ops/sql/maintenance-pause-drain.sql` (or `npx tsx scripts/ops/maintenance-window.ts snapshot-and-drain`) on the legacy Jeb database to snapshot exact pre-cutover `switches` + `kill_switch` into `public.maintenance_switch_snapshot`, pause only new mention intake and new weekly scheduling (`consumption`, `weekly_schedule`) while keeping `weekly`/`generation`/`replies` running so already-queued weekly posts and replies drain, record `window_start_ms` derived from the snapshot's persisted `captured_at`, and wait until `work_queue`, `publish_requests`, `held_publishes`, `artifact_tags`, and `pending_collection_updates` all reach `0`. If a queue is already blocked by a prior operator pause (for example `proactive`, `weekly`, or `collections` was enabled before cutover), inspect those rows before pausing globally: either lift that specific operator switch briefly to drain them (re-enabling it afterward), or explicitly supersede/cancel them after operator sign-off. (b) Once all active queues, holds, and pending collection updates are `0`, run `ops/sql/maintenance-global-pause.sql` (or `maintenance-window.ts global-pause`) to assert full global pause. (c) **Close legacy Pubchi public intake** (block external ingress / return 503) and wait for all in-flight Pubchi requests to finish so `pubchi_nonces` and `pubchi_budget_day` stop changing and both deployments cannot accept the same signed request against separate nonce stores. | `BitcoinErrorLog` |
| C2 | Stop legacy Jeb, any corpus import jobs and legacy Pubchi. Prevent automatic restarts and [detach signing access](secret-reissue-checklist.md#transfer-publisher-access) from every legacy job. Verify both databases have no active writers before the snapshot. Stop any separate legacy Knowledge service to release reader connections. Confirm all Stage B rehearsal services remain stopped. | `BitcoinErrorLog` |
| C3 | **Final snapshots, clean restore with `--exit-on-error`, post-restore grants, schema upgrade, and DB preflight:** Export final `pg_dump -Fc` archives of both stopped legacy databases. Confirm target production databases (`jeb`, `pubchi`) are clean/empty (re-bootstrap via `ops/sql/bootstrap-jeb.sql` and `ops/sql/bootstrap-pubchi-init.sql` if needed). Restore Jeb with `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=jeb_app` and Pubchi with `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=pubchi_migrator`. Compare row counts before migrations and confirm `public.maintenance_switch_snapshot` carried over. Apply the [C3 migration and grant steps](#step-c3-database-migrations-and-grants). For split Jeb roles, run `JEB_DATABASE_URL="${TARGET_JEB_DATABASE_URL:?}" JEB_DB_URL_INGEST="${TARGET_JEB_DB_URL_INGEST:?}" JEB_DB_URL_REASON="${TARGET_JEB_DB_URL_REASON:?}" JEB_DB_URL_PUBLISH="${TARGET_JEB_DB_URL_PUBLISH:?}" PUBCHI_RUNTIME_DATABASE_URL="${TARGET_PUBCHI_RUNTIME_DATABASE_URL:?}" PUBCHI_MIGRATOR_DATABASE_URL="${TARGET_PUBCHI_MIGRATOR_DATABASE_URL:?}" scripts/ops/preflight-handoff.sh --db-only` and require a pass for each worker. For a single Jeb login, run the same command with all three `JEB_DB_URL_*` overrides omitted and unset. Verify `migrations` head `128`, `PUBLIC SELECT` grants on `maintenance_windows` and `publisher_history_cutover`, `held_publishes=0`, and `pending_collection_updates=0`. | `BitcoinErrorLog`, `SpontaneousOverthrow` |
| C4 | Confirm legacy Jeb is stopped and cannot access the signing key. Grant only the target publisher deployment access to the same key and remove the rehearsal `JEB_SWITCH_GLOBAL=1` and `JEB_DISABLED=1` overrides. Run the [C4 verification and restore](#step-c4-verify-the-cursor-and-restore-switches). Only after both commands succeed, start one target Jeb and check all three private health endpoints against [§7](#7-acceptance-proofs). | `BitcoinErrorLog` enters the key and `SpontaneousOverthrow` starts Jeb |
| C5 | After the [Knowledge checks in C3](#step-c3-database-migrations-and-grants), start target Pubchi with the target private HTTP URL and matching bearer. Run full preflight and the signed probes against the new origin as described in [§7](#7-acceptance-proofs). | `BitcoinErrorLog` |
| C6 | Switch the App configuration (`PUBKY_RUNTIME_PUBCHI_API_URL` and any frontend deployment env) to the new Pubchi origin and redeploy. | `infin1t3`, `BitcoinErrorLog` |
| C7 | Keep legacy Jeb, Pubchi and any legacy Knowledge service stopped and available for the seven-day rollback window. | `BitcoinErrorLog` |
| C8 | Observe for 30 minutes. Save the [§7](#7-acceptance-proofs) health samples, check for unexpected 5xx responses and verify one reply to a live mention from a test account. | `BitcoinErrorLog`, `SpontaneousOverthrow` |

### Step C1 SQL: snapshot prior switches, drain queues, then pause

Run the two SQL files separately. First snapshot the switches, pause intake
and pause weekly scheduling. Retrying this step preserves the original
snapshot time.

```bash
psql "$LEGACY_JEB_DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/sql/maintenance-pause-drain.sql
```

Continue only after success and once `active_work`, `active_publish`,
`held_publishes`, `active_artifact_tags` and `pending_collection_updates`
are all zero. Before upgrading from a schema older than 127, check outstanding
self-tags on published replies separately on the legacy Jeb database.

```sql
SELECT count(*) AS pending_reply_tags
FROM public.publish_requests p
JOIN public.handled_mentions h USING (mention_key)
WHERE p.status = 'published' AND NOT p.standalone AND h.reply_uri IS NOT NULL
  AND p.tag_uris IS NULL AND p.tag_attempts < 3 AND p.categories <> '[]'::jsonb;
```

Let the legacy publisher finish these tags before pausing. If self-tags are
disabled, record any deliberately skipped tags. Migration 127 leaves historical
replies unconfirmed, so the new publisher will skip their pending self-tags.
Never copy legacy mention records into the publisher confirmation column.

Then assert the global pause and stop if the check fails.

```bash
psql "$LEGACY_JEB_DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/sql/maintenance-global-pause.sql
```

Both files guard `collection_rules.pending_items` against schema-116 legacy
databases (prior to migration `122_publish_holds.sql`) while enforcing it
strictly from migration `122` onward.

### Step C3 database migrations and grants

Keep all writers stopped. Use the same image versions as the target services.

On the restored Jeb database, check for repeated publication request IDs
before the upgrade.

```sql
SELECT publish_request_id, array_agg(uri ORDER BY uri) AS addresses
FROM public.published
WHERE publish_request_id IS NOT NULL
GROUP BY publish_request_id HAVING count(*) > 1;
```

Migration 124 keeps both addresses of the same author's migrated post and
links the request to its v1 address. If an ID refers to distinct posts, stop
and reconcile it against the publish history before continuing. The unique
index rejects unresolved duplicates and the migration rolls back.

1. Run a one-shot job from the target Jeb image. Pass only the owner
   `DATABASE_URL` and the public `JEB_BOT_PK` of the restored database.
   Leave `JEB_SKIP_MIGRATIONS` unset and keep the signing key out of the
   job. Migration 125 moves the remaining runtime DDL into the ledger.
   Migration 126 restricts interaction tag requests and Scout switch access.
   Migration 127 limits each interaction to the mention and three other posts.
   Migration 128 replaces that function to validate tag labels and to store
   legacy post addresses without padding. It changes no existing data.

   ```bash
   DATABASE_URL="$TARGET_JEB_DATABASE_URL" JEB_BOT_PK="$JEB_BOT_PK" \
     node dist/main.js --role jeb-migrate
   ```

2. Apply `ops/sql/bootstrap-jeb-grants.sql` on the Jeb database. Restoring
   without ACLs strips the public read grants from `publisher_history_cutover`
   and `maintenance_windows` even if the ledger already records migration 123.
   When using [separate database roles](deployment-topology.md#separate-jeb-database-roles),
   reapply `ops/sql/bootstrap-jeb-runtime.sql` as owner after the upgrade.
   Inject the **target** `JEB_DB_URL_INGEST`, `JEB_DB_URL_REASON` and
   `JEB_DB_URL_PUBLISH` into the C3 preflight process. Require a pass for
   each worker before C4. Use distinct rehearsal logins in B2. Keep owner
   credentials out of worker environments and enable `JEB_SKIP_MIGRATIONS=1`
   for those workers.
3. For private retrieval, use a dedicated reader login for the target
   environment. Apply `ops/sql/bootstrap-knowledge-grants.sql` as an
   administrator in the restored Jeb database. Follow the
   [Knowledge runbook](knowledge.md) to start the reader, verify `/readyz` and test
   retrieval with valid and invalid bearers. The `--db-only` preflight
   does not test this login. Keep the bearer and reader URL out of Jeb.
4. Run the dedicated Pubchi migrator image once. Supply only the Pubchi
   owner's connection string as `DATABASE_URL`. After exit 0, apply
   `ops/sql/bootstrap-pubchi-grants.sql` on Pubchi. Verify ledger version 2
   with the runtime role. The preflight URL names belong to the operator
   shell and must stay out of both Pubchi containers.

### Maintenance pause semantics and cursor verification

Jeb skips mentions authored during maintenance, including those indexed
after resume. If the post ID has no usable timestamp, Jeb uses the notification
timestamp.

Verified codebase behaviour (`apps/jeb/src/engine/ingest.ts`,
`apps/jeb/src/engine/queue/ingest-store.ts`, and
`apps/jeb/src/engine/maintenance.ts`):

- Ingest persists its notification cursor in `public.cursor_state (bot_id, nexus_url, last_ts, first_boot_done)` where `last_ts` is a `BIGINT` Unix timestamp in **milliseconds**.
- Use the exact ingest values for `JEB_BOT_PK` and `JEB_NEXUS_URL`, including any trailing slash, on cutover and rollback. `verify-and-advance` exits with code 2 if the matching cursor is missing, has not finished first boot, or changes during verification. Check the restored database and settings before retrying.
- A poll that starts while ingest is blocked exits before reading notifications or writing the cursor. An in-flight poll can still record progress. Stop the old service before copying the final cursor.
- Both pre-maintenance accounting and delayed-indexing edge cases are enforced in code (`apps/jeb/src/engine/maintenance.ts` and `apps/jeb/src/engine/ingest.ts`):
  1. **Saved-pause verification and pre-maintenance accounting (fail-closed):** `scripts/ops/maintenance-window.ts verify-and-advance` derives `window_start_ms` directly from the persisted `maintenance_switch_snapshot.captured_at` (rejecting mismatched, stale, or Unix-seconds starts), strictly paginates Nexus notifications since `cursor_state.last_ts`, verifies zero active `work_queue`/`publish_requests`/`artifact_tags` rows plus zero `held` publishes and zero `pending_items` collection updates, rejects malformed known `mention`/`reply` events while ignoring unrelated types, honors prior recorded `maintenance_windows` for the same `(bot_id, nexus_url)` during rollback (recording intentional skips atomically with `postIdentityKey` and original `source_uri`), clamps `nextCursorTs` if clock skew places a post-maintenance mention behind `window_end_ms`, and rechecks the same snapshot, active global pause, and drained queues under `pg_advisory_xact_lock(2026121001)` inside an active transaction before committing. Any verification violation fails closed with zero database mutations: exit `2` when verification returns `advanced: false` (unaccounted mentions, active queues/holds/pending collections, inactive global pause, malformed actionable notifications, or pagination truncation), and exit `1` on invalid arguments, missing/mismatched preconditions (such as missing snapshot, Unix-seconds timestamp, or non-transactional call), or DB/Nexus transport errors.
  2. **Delayed Nexus indexing guard:** When verification succeeds, `verify-and-advance` atomically inserts `[window_start_ms, window_end_ms]` into `public.maintenance_windows` and advances `public.cursor_state.last_ts`. After resume, the poller loads the latest 100 matching windows before refreshing `lastPollAt`. `ingestOne` checks the decoded Crockford post timestamp against those windows. A new late-indexed mention authored during `[window_start_ms, window_end_ms]` is recorded in `handled_mentions` under `postIdentityKey` (preserving `source_uri`) as `status = 'skipped', skip_reason = 'maintenance_window'` with zero work enqueued, while mentions authored before `window_start_ms` or after `window_end_ms` are processed normally.

### Step C4: verify the cursor and restore switches

Confirm the old instance is stopped and the target has no writers. Run the
following in a dedicated Bash script with the restored **target** database
and the original ingest identity and Nexus URL. `restore-switches` consumes
the saved snapshot. Run it only after `verify-and-advance` exits 0.

```bash
DATABASE_URL="$TARGET_JEB_DATABASE_URL" \
JEB_BOT_PK="$JEB_BOT_PK" \
JEB_NEXUS_URL="$JEB_NEXUS_URL" \
  npx tsx scripts/ops/maintenance-window.ts verify-and-advance &&
DATABASE_URL="$TARGET_JEB_DATABASE_URL" \
  npx tsx scripts/ops/maintenance-window.ts restore-switches || exit "$?"
```

**Stop on any nonzero exit.** Keep both instances stopped. If verification
failed, preserve the pause and snapshot, investigate the cursor, Nexus and
queue state, then retry verification. If restoration failed after verification,
check the recorded window and snapshot before retrying restoration. Confirm
the original `switches` and `kill_switch` flags before starting Jeb.

### Rollback (any time inside the 7-day window)

Here "legacy" identifies the old host. Run a build compatible with the restored
database (schema head `128`) and Jeb's current writer epoch there. A
pre-Social-v1 binary requires the pre-upgrade snapshot, stopped writers, and a
still-v0 account. Once the account migrates to v1, use only v1-capable builds.
See the [Jeb rollback guidance](../../README.md) before starting.

All writers on both environments must be stopped before synchronizing state;
never restart legacy services against stale pre-cutover databases or rely on
partial table copies.

1. **Snapshot switches, drain queues, and stop ALL writers first:** Run
   `ops/sql/maintenance-pause-drain.sql` on `$TARGET_JEB_DATABASE_URL`, drain
   `work_queue`, `publish_requests`, `held_publishes`, `artifact_tags`, and
   `pending_collection_updates` to `0`, then run
   `ops/sql/maintenance-global-pause.sql` on `$TARGET_JEB_DATABASE_URL`. Close
   target Pubchi intake and drain in-flight requests; stop target Jeb
   (single-publisher invariant) and target Pubchi. Confirm legacy Jeb and
   legacy Pubchi are also stopped (zero active writers anywhere). Stop any
   Knowledge instances on both hosts before replacing databases. Disable restarts
   and [detach signing access](secret-reissue-checklist.md#transfer-publisher-access)
   from the target deployment before restoring any legacy access.
2. **Synchronize authoritative database state in full:** Take clean
   `pg_dump -Fc` snapshots of both target production databases (`jeb` and
   `pubchi`) so every created and updated row (`handled_mentions`,
   `publish_requests`, `published`, `work_queue`, `cursor_state`,
   `maintenance_windows`, `maintenance_switch_snapshot`, `user_optouts`,
   `switches`, `pubchi_nonces`, `pubchi_budget_day`, and related tables) is
   preserved intact. Recreate/clean the legacy Jeb and legacy Pubchi databases,
   restore both archives with
   `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=<legacy-jeb-owner>`
   and
   `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=<legacy-pubchi-migrator>`
   (or connect directly as those owning roles), re-apply post-restore read
   grants on the legacy Jeb database (`psql "$LEGACY_JEB_DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/sql/bootstrap-jeb-grants.sql`)
   and least-privilege grants on the legacy Pubchi database
   (`ops/sql/bootstrap-pubchi-grants.sql`). Compare table row counts.

   **If the legacy deployment uses separate Jeb roles**, the restore also
   removed worker grants. Check the [database restrictions](deployment-topology.md#separate-jeb-database-roles)
   and reapply `ops/sql/bootstrap-jeb-runtime.sql` as the legacy owner with
   the actual legacy login names. Use the legacy worker URLs for preflight,
   clearing any target overrides. For a single-login deployment leave all
   three worker overrides unset and skip this block.

   ```bash
   psql -X "${LEGACY_JEB_DATABASE_URL:?}" -v ON_ERROR_STOP=1 \
     -v ingest_role="${LEGACY_INGEST_ROLE:?}" -v reason_role="${LEGACY_REASON_ROLE:?}" \
     -v publish_role="${LEGACY_PUBLISH_ROLE:?}" -f ops/sql/bootstrap-jeb-runtime.sql || exit "$?"
   export JEB_DB_URL_INGEST="${LEGACY_JEB_DB_URL_INGEST:?}"
   export JEB_DB_URL_REASON="${LEGACY_JEB_DB_URL_REASON:?}"
   export JEB_DB_URL_PUBLISH="${LEGACY_JEB_DB_URL_PUBLISH:?}"
   ```

   Run the following in the same dedicated Bash script for either deployment.
   Keep writers stopped until preflight passes, including a pass for each
   configured worker. Do not carry these overrides into maintenance jobs.

   ```bash
   JEB_DATABASE_URL="${LEGACY_JEB_DATABASE_URL:?}" \
   PUBCHI_RUNTIME_DATABASE_URL="${LEGACY_PUBCHI_RUNTIME_DATABASE_URL:?}" \
   PUBCHI_MIGRATOR_DATABASE_URL="${LEGACY_PUBCHI_MIGRATOR_DATABASE_URL:?}" \
     scripts/ops/preflight-handoff.sh --db-only || exit "$?"
   unset JEB_DB_URL_INGEST JEB_DB_URL_REASON JEB_DB_URL_PUBLISH
   ```

   For private retrieval, reapply the [reader grants](../../ops/sql/bootstrap-knowledge-grants.sql)
   on the restored Jeb database with the legacy environment’s reader login.
   Start Knowledge with the restored reader login, check `/readyz` and probe
   the private URL before enabling the Pubchi client.

3. **Verify the cursor before restoring switches.** Run this as a dedicated
   Bash script against the restored **legacy** database. Verification accounts
   for prior cutover windows, including mentions first indexed during rollback.

   ```bash
   DATABASE_URL="$LEGACY_JEB_DATABASE_URL" \
   JEB_BOT_PK="$JEB_BOT_PK" \
   JEB_NEXUS_URL="$JEB_NEXUS_URL" \
     npx tsx scripts/ops/maintenance-window.ts verify-and-advance &&
   DATABASE_URL="$LEGACY_JEB_DATABASE_URL" \
     npx tsx scripts/ops/maintenance-window.ts restore-switches || exit "$?"
   ```

   **Stop rollback on any nonzero exit.** Keep all writers stopped and follow
   the [C4 failure guidance](#step-c4-verify-the-cursor-and-restore-switches)
   on the legacy database. A failed verification must leave the global pause
   and saved snapshot in place. Continue only after both commands succeed.

4. **Restart legacy services (compatible build) and repoint the App:** Verify
   the target still cannot start or sign. Restore access to the original key
   only for the legacy deployment using the synchronized database. Start
   legacy Jeb (confirm all three `/healthz` roles healthy plus
   `publisher_auth: "ok"`, `writer_epoch: "confirmed"`, `held_publishes: 0`)
   and legacy Pubchi. Verify `/healthz` and a signed ask against the restored
   Knowledge service before pointing the App back at the
   legacy Pubchi origin (both origins remain valid audiences in
   `PUBCHI_AUDIENCE_ORIGINS`).

After the rollback window closes, complete the "After acceptance" steps in
[secret-reissue-checklist.md](secret-reissue-checklist.md).

## 5. DNS and domains

Use stable hostnames on organization-controlled DNS, for example
`https://pubchi.pubky.app` for the public Pubchi API and an internal-only DNS
name (`<knowledge-private-host>`) for the reader on `8091`. Set
`JEB_KNOWLEDGE_PRIVATE_HOST` on Knowledge to the hostname alone. Set
`PUBCHI_KNOWLEDGE_URL` on Pubchi to the full private retrieval URL.
Keep the reader off public ingress and out of the App configuration.

Configure the API and browser origins separately.

1. The Pubky App's configured Pubchi API URL.
2. `PUBCHI_AUDIENCE_ORIGINS` on Pubchi (comma-separated; list the canonical
   new origin first and keep the legacy origin second during transition).
3. `PUBCHI_ALLOWED_ORIGINS` lists the exact browser app origins for CORS. Use the frontend URLs here and avoid wildcards.

Jeb's health hostname is internal/monitoring-only; nothing in the Pubky App
calls Jeb directly.

## 6. Publisher key custody

- The production key (`PUBKY_BOT_SECRET_KEY_HEX`, public `JEB_BOT_PK`) is Jeb's
  public identity on `pubky.app`. Rotating it creates a new account; the
  standing policy is that it is never rotated.
- Custody stays with `BitcoinErrorLog`, who enters the secret directly into the
  target secret store (checklist row 9). Where the target platform supports
  workload-only secret access, grant read access exclusively to the Jeb
  workload identity without a platform-operator read path.
- Process isolation in `apps/jeb/src/engine/security/keys.ts` (`ingestChildEnv`, `reasonChildEnv`, `publishChildEnv`) strips key material from the `ingest` and `reason` children (`--role all`), strips `JEB_GITHUB_TOKEN`/`GITHUB_TOKEN`/`GH_TOKEN` from `publish` as well, and the dedicated Pubchi runtime and migrator refuse to boot if any publisher key variable is present. Keep `PUBKY_BOT_*` out of Knowledge and Pubchi workloads. Keep `PUBCHI_KNOWLEDGE_TOKEN` out of Jeb.
- Publisher boot verifies that the public key derived from `PUBKY_BOT_SECRET_KEY_HEX` matches `JEB_BOT_PK` (`assertSigningKeyMatchesBotPk`) and refuses to start on any mismatch.
- Exactly one publisher process per identity may run at any time (Step C2
  before Step C4; Rollback step 1).
- For a [staging identity](secret-reissue-checklist.md#staging-identity),
  register a new account or transfer its matching database with the key.

## 7. Acceptance proofs

For a joint deployment, run these checks on staging before production. Keep
the restart test on staging. Use the [Jeb-only checks](jeb-staging.md#check-readiness)
for standalone Jeb.

Run [preflight](../../scripts/ops/preflight-handoff.sh) with Bash, curl, jq
and psql. For `--db-only`, supply `JEB_DATABASE_URL`, `PUBCHI_RUNTIME_DATABASE_URL`
and `PUBCHI_MIGRATOR_DATABASE_URL` in the operator shell. For separate Jeb
roles, also supply the actual `JEB_DB_URL_INGEST`, `JEB_DB_URL_REASON` and
`JEB_DB_URL_PUBLISH` for this environment for both database and service
checks. Require three [worker login and grant checks](jeb-staging.md#deployment-preflight)
to pass before resuming. For service checks
add `JEB_HEALTHZ_URL`, `JEB_REASON_HEALTHZ_URL`, `JEB_PUBLISH_HEALTHZ_URL`
and `PUBCHI_HEALTHZ_URL`.

For private retrieval, run the probe inside the private network. Set
`KNOWLEDGE_PROBE_URL` to the full reader URL and supply `PUBCHI_KNOWLEDGE_TOKEN`
in the operator shell. When probing by IP, set `KNOWLEDGE_PRIVATE_HOST` to
override the HTTP Host header. Check Knowledge `/readyz` separately.
Before Jeb starts or while it is paused, run the direct HTTP requests
in the table below. Full preflight always requires healthy Jeb processes.

Supply `JEB_ENV_NAMES_FILE`, `KNOWLEDGE_ENV_NAMES_FILE`, `PUBCHI_ENV_NAMES_FILE`
and `PUBCHI_MIGRATOR_ENV_NAMES_FILE` for the optional
[name inventories](env-manifest.md#preflight-inventories). Record every
`SKIP`. Exit 0 can include skipped checks. If private retrieval is disabled,
record the omitted probes explicitly. The signed `normal-ask` case requires
a knowledge citation.

From the root of the installed checkout, run `npm run build:workspaces` before
using `npx tsx scripts/ops/pubchi-probe.ts` with the signed request inputs
listed in the script. Set `PROBE_C5_URI` and
`PROBE_IMAGE_ONLY_URI` to public, indexed Social v1 posts of the form
`pubky://<owner>/pub/social/v1/posts/<post-id>`. Use the versionless post
address without an edit filename. Select an image-only post for the latter.

| Proof | How | Pass |
|---|---|---|
| Pubchi health | `GET /healthz` | HTTP 200; `ok`, `config`, `database`, `migrations` all `true`; `role: "pubchi"`, `mode: "runtime"`; `model_routing.primary` = `kimi-k3.1-pro`, `fallback` = `kimi-k3`, `fallbackAfterMs` = `15000` |
| Jeb readiness | `GET /readyz` on `JEB_PORT` under `--role all` | HTTP 200 during normal operation. Expect HTTP 503 during the paused rehearsal. |
| Jeb health | `GET /healthz` on all three Jeb processes (`JEB_PORT` ingest, `JEB_PORT+1` reason, `JEB_PORT+2` publish) via `scripts/ops/preflight-handoff.sh` | All three return HTTP 200, `ok: true`, and their distinct `role` (`"ingest"`, `"reason"`, `"publish"`); ingest `lastPollAgeMs` at most `JEB_MAX_POLL_AGE_MS` (default 30,000); publish returns `publisher_auth: "ok"`, `writer_epoch: "confirmed"`, and `held_publishes: 0`. Missing any URL, mismatched `role`, or unhealthy field fails preflight (no silent skips) |
| Normal ask (knowledge) | `pubchi-probe.ts` case `normal-ask` ("In one sentence, what is Pubky?") | HTTP 200, non-empty `summary`, `citations` contains at least 1 `kind: "knowledge"` entry |
| C5 tag suggestions | `pubchi-probe.ts` case `c5-tags` with `PROBE_C5_URI` | HTTP 200, `section: "tag_suggestions"`, `tag_suggestions` is a non-empty top-level array |
| C6 draft | `pubchi-probe.ts` case `c6-draft` | HTTP 200 within 30 s, `section: "draft_post"`, `draft_post.kind` is `"short"` or `"long"`, non-empty `draft_post.content`, and verified single-request `/healthz` routing evidence (`primaryDelta === 1`, `totalAnsweredDelta === 1`, `fallbackDelta === 0`, `lastAnsweredRole === "primary"`). Missing, regressed, concurrent, or mixed primary + fallback traffic is reported as `inconclusive` (non-passing, exit 2), never a green pass |
| Web search | `pubchi-probe.ts` case `web` | HTTP 200, non-empty `summary`, `basis: "web"` or at least one `kind: "web"` citation present |
| Scout and thread | `pubchi-probe.ts` cases `rank-users` and `image-only-thread` (with `PROBE_IMAGE_ONLY_URI`) | HTTP 200 with evidence/summary (requires `DELETE` on `scout_queries` and `USAGE` on `scout_queries_id_seq`) |
| Knowledge health | On the private reader, check `GET /healthz` and `GET /readyz` | Both return HTTP 200 with `ok: true`. Readiness verifies the database login and privileges |
| Knowledge endpoint | From inside the private network, `POST http://<knowledge-private-host>:8091/internal/knowledge/retrieve` with bearer and `{"query":"what is Pubky","k":3}` | HTTP 200, JSON `audience: "public"` and 1 to 3 chunks; invalid bearer returns 401 |
| Jeb reply | Mention the bot from a v1 test account | Exactly one reply on Nexus from the expected bot. Match it against `handled_mentions.reply_uri` and one published request using the [reply query](jeb-staging.md#restart-with-replies-paused) |
| Restart on staging | [Pause only replies](jeb-staging.md#restart-with-replies-paused), send a fresh mention, wait for a queued request and restart on the same database | No reply until resume, then exactly one even after another restart. Repeat after migrating the disposable test bot |
| Health samples | Save 21 samples over roughly 11 minutes for each of the three Jeb roles, Knowledge and Pubchi during normal operation | 21/21 HTTP 200 per endpoint with the health fields above |
| Unexpected errors | Check logs or equivalent request telemetry over the same interval | Zero unexpected 5xx responses. Record this as unverified if only basic alerts or health samples are available |

The [maintenance pause](#maintenance-pause-semantics-and-cursor-verification)
intentionally skips mentions authored during the window. The
[full switch drill](../killswitch-drill.md) publishes four real posts and
expects recovery of `proactive` and `weekly`, which the staging template
keeps paused. Exclude that drill from this sequence.

Save each run's `PROBE_OUT` JSON, preflight output, and `/healthz` snapshots in
the operator's evidence store. Never record tokens or database URLs in evidence.

## 8. Original proposed timeline

These targets record the original joint plan. Confirm the schedule and
freeze with the operators. A target date gives no evidence of completion.
Count the seven-day rollback window from the actual cutover.

| Gate | Target (UTC) | Content |
|---|---|---|
| G0 decisions | by 2026-12-12 | P1 and P2 answered; plan reviewed by `SpontaneousOverthrow` and `infin1t3` |
| G1 staging live | by 2026-12-19 | Stage A complete; legacy staging stopped |
| G2 production rehearsed | by 2027-01-08 | Stage B complete on disposable rehearsal databases (no live traffic touched) |
| G3 cutover | 2027-01-09 to 2027-01-12 | Stage C complete with a seven-day rollback window |
| Freeze | 2027-01-15 | If G3 slips, legacy hosting stays live through the freeze and cutover resumes afterward |

## 9. Open questions for the platform operator

1. **Compute platform.** Which runtime supports one Jeb replica with
   stop-before-start replacement and three private health ports (`JEB_PORT`,
   `+1` and `+2`)? Knowledge runs separately on `JEB_KNOWLEDGE_PORT`
   (default `8091`). Admin is optional and loopback-only. Jeb ignores
   `PORT`, while Pubchi can use it. What CPU and memory limits apply?
2. **PostgreSQL offering:** Managed PostgreSQL 16+ with `pgvector >= 0.8` and
   `pg_trgm` (for example Cloud SQL); one server with two databases or two
   separate instances? What backup and PITR retention policy applies?
3. **Private networking.** How will Pubchi reach Knowledge on port `8091`?
   Which private hostname will `JEB_KNOWLEDGE_PRIVATE_HOST` carry, and how
   will the reader connect to the Jeb database?
4. **Public ingress and proxy:** Custom domains, TLS termination, and whether
   `PUBCHI_TRUST_PROXY=1` matches the ingress proxy's `X-Forwarded-For`
   behaviour.
5. **Image builds and registry:** Who runs builds, from which branch, and which
   private container registry stores the four images?
6. **Secret store isolation:** Can the production `PUBKY_BOT_SECRET_KEY_HEX`
   secret be readable only by the Jeb workload identity?
7. **Monitoring and on-call:** Health probes, log retention, and who receives
   alerts when Jeb or Knowledge fails readiness or Pubchi fails `/healthz`.
8. **Nexus and Scout routing:** Keep public HTTPS endpoints
   (`https://nexus.pubky.app`, `https://nexus-scout.pubky.app`) or route via
   internal endpoints?
9. **Staging connectivity:** Confirm new staging workloads can reach
   `https://nexus.staging.pubky.app` and the staging homeserver.
10. **Inference billing:** Which Moonshot account owns the re-issued
    `JEB_MODEL_API_KEY` entries (one key per service is recommended for cost
    attribution)?
