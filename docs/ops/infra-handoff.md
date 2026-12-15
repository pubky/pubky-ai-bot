# Infrastructure Handoff Plan (Jeb and Pubchi)

Use this guide to set up Jeb and Pubchi on staging and move each service to
production when ready. Confirm the current deployment and database for each
service before planning a transfer. See
[deployment-topology.md](deployment-topology.md) for the service, port, and
database architecture, [env-manifest.md](env-manifest.md) for the full variable
reference (with pre-filled non-secret templates under `ops/env/`), and
[secret-reissue-checklist.md](secret-reissue-checklist.md) for credential
ownership and verification.

## Build source and deployment

The canonical source for all three images is [pubky/pubky-ai-bot on main](https://github.com/pubky/pubky-ai-bot/tree/main).
Use a tagged commit that has passed CI and staging verification. The Node version
comes from `.nvmrc`. Record the commit and each image digest with the deployment.

Verify the running repository, revision and image digests on the active host.
Record them for rollback. A merge alone gives no evidence of what is running.
Keep the hosting change and the bot account migration separate.

This procedure assumes the existing Jeb database starts with
`001_jeb_foundation.sql` and Pubchi already has its own database. Preserve
any original application database using `001_initial_schema.sql` separately.
Confirm both migration histories before rehearsal. See the
[database and role requirements](deployment-topology.md#3-databases-roles-and-bootstrap-sql).

Owners by handle: `SpontaneousOverthrow` (target infrastructure),
`BitcoinErrorLog` (current operator, repository, key custody), `infin1t3`
(Pubky App and upstream `pubky-ai-bot`). All dates are UTC.

## 1. What moves

| Component | Build | Must move together with |
|---|---|---|
| Jeb (`--role all`: ingest, reason, publish children; weekly job; private knowledge endpoint on `8091`) | `Dockerfile` | Its PostgreSQL database (`vector >= 0.8` + `pg_trgm`), because `handled_mentions`, `publish_requests`, `work_queue`, `cursor_state`, `user_optouts`, and `published` preserve idempotency and user preferences |
| Pubchi runtime (`--role pubchi`) | `Dockerfile.pubchi` | Private network reach to Jeb's `8091` knowledge endpoint, plus its own dedicated PostgreSQL database (no extensions required) |
| Pubchi migrator (`--role pubchi-migrate`, one-shot) | `Dockerfile.pubchi-migrate` | The Pubchi database, run once before the runtime starts |
| Staging twins (`jeb-staging`, `pubchi-staging`, `pubchi-staging-migrate`, staging databases) | Same three Dockerfiles | Moves first; staging acceptance gates production |
| Production publisher identity (`PUBKY_BOT_SECRET_KEY_HEX`, public `JEB_BOT_PK`) | Secret store entry | Jeb publish process only; see [§6](#6-publisher-key-custody) |

Jeb can run without a Pubky App release. Pubchi can also be deployed and
tested before the App integration ships. For an App deployment that already
uses Pubchi, switch the API origin at cutover. For a first rollout, keep
`PUBKY_RUNTIME_PUBCHI_ENABLED=false` until the signed requests pass against
the target service. See [the App integration](https://github.com/pubky/pubky-app/pull/3044).

## 2. Prerequisites

| # | Prerequisite | Owner | Done when |
|---|---|---|---|
| P1 | Target runtime for a long-running single-replica Jeb container (multi-port, child processes, outbound internet, private network to Pubchi) and managed PostgreSQL 16+ with `pgvector >= 0.8` and `pg_trgm` | `SpontaneousOverthrow` | Platform, region, and PostgreSQL offering chosen (see [§9](#9-open-questions-for-the-platform-operator)) |
| P2 | Verify the active revision and select the target revision | `BitcoinErrorLog`, `infin1t3` | Current revision recorded for rollback and target build pinned to a tested tag from `pubky/pubky-ai-bot:main` |
| P3 | Build pipeline producing all three images (`Dockerfile`, `Dockerfile.pubchi`, `Dockerfile.pubchi-migrate`) with pinned base digests and commit SHA labels | `SpontaneousOverthrow` | Images built for `linux/amd64` from a tagged commit, digests recorded |
| P4 | Secret store entries for [secret-reissue-checklist.md](secret-reissue-checklist.md) | per row | Checklist rows 1 to 8 and 10 ready for staging |
| P5 | Private DNS name for Jeb's `8091` knowledge endpoint (`JEB_KNOWLEDGE_PRIVATE_HOST`) | `SpontaneousOverthrow` | Name resolves only inside the target private network |
| P6 | Public hostname and TLS for the Pubchi API (and optionally Jeb `/healthz`), preferably stable custom domains under `pubky.app` | `SpontaneousOverthrow`, `BitcoinErrorLog` | TLS certificates issued; origins listed in [§5](#5-dns-and-domains) |
| P7 | Database dump handoff (`pg_dump -Fc` of Jeb and Pubchi production databases) | `BitcoinErrorLog` produces; `SpontaneousOverthrow` receives | Encrypted transfer complete and checksums verified |
| P8 | Monitoring and alerting for `/healthz`, Jeb `lastPollAgeMs`, and Pubchi `model_routing` / 5xx rates | `SpontaneousOverthrow` | Alert routes live for both services |

## 3. Artefacts provided in this repository

- [deployment-topology.md](deployment-topology.md): services, 4-port Jeb layout, `JEB_PORT` vs `PORT`, images, database roles, local Compose PG16 upgrade path, and network dependencies.
- [env-manifest.md](env-manifest.md): full config-parity variable reference across all three services.
- `ops/env/`: pre-filled non-secret environment templates (`jeb.prod.env.example`, `pubchi.prod.env.example`, `jeb.staging.env.example`, `pubchi.staging.env.example`, `pubchi-migrate.env.example`).
- `ops/sql/`: idempotent, tested PostgreSQL bootstrap SQL (`bootstrap-jeb.sql`, `bootstrap-jeb-grants.sql`, `bootstrap-pubchi-init.sql`, `bootstrap-pubchi-grants.sql`) and maintenance-window SQL (`maintenance-pause-drain.sql`, `maintenance-global-pause.sql`, `maintenance-restore-switches.sql`).
- [secret-reissue-checklist.md](secret-reissue-checklist.md): per-credential ownership, action, and behavioural verification.
- `scripts/ops/preflight-handoff.sh`: read-only health (all three Jeb `/healthz` processes plus `publisher_auth: "ok"`, with no silent skips), ledger, extension, least-privilege grant, env-name, and private knowledge endpoint checks (never prints raw `psql`/`libpq` stderr; maps errors to safe categories).
- `scripts/ops/pubchi-probe.ts`: signed end-to-end acceptance probe enforcing [§7](#7-acceptance-proofs) semantic assertions (fail-closed `inconclusive` verdict when `c6-draft` routing evidence is missing or ambiguous).
- `scripts/ops/maintenance-window.ts`: operator CLI helper for switch snapshot + intake pause + queue drain, global pause, pre-maintenance notification accounting + `maintenance_windows` / `cursor_state` advance, and exact switch restoration.
- `docker-compose.yml`: local end-to-end reference stack (`pgvector/pgvector:pg17`, dedicated `postgres:17-alpine` for Pubchi, `user: postgres` with `cap_drop: [ALL]` and `no-new-privileges:true`, TCP `pg_isready` healthchecks, migrator, and private knowledge networking).
- Supporting runbooks: [pubchi-railway.md](../pubchi-railway.md), [pubchi-docker.md](../pubchi-docker.md), [pubchi-phase0-service.md](../pubchi-phase0-service.md), [knowledge.md](../knowledge.md), [publishing.md](../publishing.md), [killswitch-drill.md](../killswitch-drill.md), [persona-migrations.md](../persona-migrations.md).
- Out-of-repo artefacts delivered privately to the platform operator: encrypted `pg_dump -Fc` archives at G2/G3.

## 4. Sequence

### Stage A: staging on the target platform (gate for everything else)

| Step | Action | Owner |
|---|---|---|
| A1 | Build all three `linux/amd64` images from the tested revision selected in P2 and record commit SHA and image digests | `SpontaneousOverthrow` |
| A2 | Provision staging PostgreSQL 16+; run `ops/sql/bootstrap-jeb.sql` (non-superuser `jeb_app`, `vector >= 0.8`, `pg_trgm`) and `ops/sql/bootstrap-pubchi-init.sql` (`pubchi_migrator` + `pubchi_runtime`) | `SpontaneousOverthrow` |
| A3 | Run `pubchi-migrate` once with `pubchi_migrator`'s `DATABASE_URL`; confirm exit 0 and ledger head 2; then run `ops/sql/bootstrap-pubchi-grants.sql` | `SpontaneousOverthrow` |
| A4 | Configure staging env from `ops/env/jeb.staging.env.example` and `ops/env/pubchi.staging.env.example` plus secret store entries (checklist row 10); set `PUBCHI_AUDIENCE_ORIGINS` to the new staging origin | `SpontaneousOverthrow`, `BitcoinErrorLog` |
| A5 | Start staging Jeb with its matching public `JEB_BOT_PK` for first-boot migrations. Run `node dist/main.js --role ingest-knowledge --full` against the staging database. Check the report for rejected sources and record actual document and chunk counts. The manifest has 27 enabled sources. | `SpontaneousOverthrow` |
| A6 | Start staging Pubchi; run `scripts/ops/preflight-handoff.sh` (including the private knowledge probe from inside the network) and `scripts/ops/pubchi-probe.ts` against the staging origin | `BitcoinErrorLog` |
| A7 | Mention the staging bot from a staging account on `nexus.staging.pubky.app`; confirm exactly one reply; run the kill-switch drill ([killswitch-drill.md](../killswitch-drill.md)) | `BitcoinErrorLog` |
| A8 | Point a Pubky App preview at the staging Pubchi origin; verify one signed ask and one C5 tag suggestion round-trip from the browser | `infin1t3` |

Stage A passes when every proof in [§7](#7-acceptance-proofs) is green on the
new staging environment and the legacy staging environment can be stopped.

### Stage B: production build and rehearsal (disposable rehearsal databases)

To keep the final production target databases (`jeb`, `pubchi`) completely clean
for Step C3 (avoiding restore collisions on already-populated tables), Stage B
uses dedicated **disposable rehearsal databases** (`jeb_rehearsal`,
`pubchi_rehearsal`) and stops all rehearsal workloads before Stage C begins.

| Step | Action | Owner |
|---|---|---|
| B1 | Provision production PostgreSQL 16+. Bootstrap clean empty production target databases (`jeb`, `pubchi`) via `ops/sql/bootstrap-jeb.sql` (`jeb_app`) and `ops/sql/bootstrap-pubchi-init.sql` (`pubchi_migrator`, `pubchi_runtime`). Separately bootstrap **disposable rehearsal databases** (`jeb_rehearsal`, `pubchi_rehearsal`) using `-v jeb_db=jeb_rehearsal` and `-v pubchi_db=pubchi_rehearsal` | `SpontaneousOverthrow` |
| B2 | Rehearse the data copy against the **disposable rehearsal databases only**: `BitcoinErrorLog` exports `pg_dump -Fc` of both production databases; `SpontaneousOverthrow` restores into `jeb_rehearsal` with `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=jeb_app` and into `pubchi_rehearsal` with `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=pubchi_migrator`. Compare row counts before migrations for `handled_mentions`, `publish_requests`, `published`, `work_queue`, `cursor_state`, `user_optouts`, `knowledge_chunks`, and `pubchi_migrations`. Run the dedicated Pubchi migrator on `pubchi_rehearsal` before applying `ops/sql/bootstrap-pubchi-grants.sql` | `BitcoinErrorLog` dumps, `SpontaneousOverthrow` restores |
| B3 | Rehearse the production images and networking against `jeb_rehearsal` and `pubchi_rehearsal`. Set `JEB_KNOWLEDGE_ENDPOINT_ENABLED=1` on Jeb and use the same rehearsal `PUBCHI_KNOWLEDGE_TOKEN` on both services. Start Jeb with `--role all`, a **throwaway rehearsal keypair** (`npm run keygen -- --out <new-private-file>`), its matching `JEB_BOT_PK`, `JEB_SWITCH_GLOBAL=1` and `JEB_DISABLED=1`. Never use the production identity. The publisher verifies the key locally and defers homeserver sign-in and signup while paused. This rehearsal needs no registered account or `JEB_SIGNUP_TOKEN`. Check all three Jeb `/healthz` endpoints (`JEB_PORT`, `+1`, `+2`) and Pubchi health. Expect `publisher_auth` and `writer_epoch` to be `paused` on `+2`. From Pubchi, probe `/internal/knowledge/retrieve` on the publish child’s private port `8091`. Keep both switches on throughout rehearsal. Full preflight requires an authenticated publisher after resume. | `SpontaneousOverthrow` |
| B4 | Add the new production Pubchi origin as the first entry of `PUBCHI_AUDIENCE_ORIGINS` on both the legacy and target Pubchi configurations so both origins remain valid audiences during the App switch | `BitcoinErrorLog`, `SpontaneousOverthrow` |
| B5 | Rollback rehearsal and rehearsal teardown: stop all rehearsal services (both rehearsal Jeb and rehearsal Pubchi), drop `jeb_rehearsal` and `pubchi_rehearsal`, confirm the production target databases (`jeb`, `pubchi`) remain clean and empty, and confirm the App continues working against the legacy origin | `SpontaneousOverthrow`, `BitcoinErrorLog`, `infin1t3` |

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
| C2 | **Stop all legacy writers completely:** Stop legacy Jeb (single-publisher invariant: never run two publishers with the same identity) AND stop legacy Pubchi so zero writes occur to either legacy database before snapshot. Confirm all Stage B rehearsal services remain stopped. | `BitcoinErrorLog` |
| C3 | **Final snapshots, clean restore with `--exit-on-error`, post-restore grants, schema upgrade, and DB preflight:** Export final `pg_dump -Fc` archives of both stopped legacy databases. Confirm target production databases (`jeb`, `pubchi`) are clean/empty (re-bootstrap via `ops/sql/bootstrap-jeb.sql` and `ops/sql/bootstrap-pubchi-init.sql` if needed). Restore Jeb with `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=jeb_app` and Pubchi with `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=pubchi_migrator`. Compare row counts before migrations and confirm `public.maintenance_switch_snapshot` carried over. Apply the [C3 migration and grant steps](#step-c3-database-migrations-and-grants). Then run `JEB_DATABASE_URL="$TARGET_JEB_DATABASE_URL" PUBCHI_RUNTIME_DATABASE_URL="$TARGET_PUBCHI_RUNTIME_DATABASE_URL" PUBCHI_MIGRATOR_DATABASE_URL="$TARGET_PUBCHI_MIGRATOR_DATABASE_URL" scripts/ops/preflight-handoff.sh --db-only` and verify `migrations` head `124`, `PUBLIC SELECT` grants on `maintenance_windows` and `publisher_history_cutover`, `held_publishes=0`, and `pending_collection_updates=0`. | `BitcoinErrorLog`, `SpontaneousOverthrow` |
| C4 | **Verify pre-maintenance accounting, advance cursor, restore exact switches, enter identity, and start target Jeb:** Enter the production identity (`PUBKY_BOT_SECRET_KEY_HEX`) into the target secret store (checklist row 9; boot fails fast if derived key disagrees with `JEB_BOT_PK`) and remove rehearsal `JEB_SWITCH_GLOBAL=1` / `JEB_DISABLED=1` overrides. On the restored target Jeb database, run `DATABASE_URL="$TARGET_JEB_DATABASE_URL" JEB_BOT_PK="$JEB_BOT_PK" JEB_NEXUS_URL="$JEB_NEXUS_URL" npx tsx scripts/ops/maintenance-window.ts verify-and-advance` (derives `window_start_ms` from the saved snapshot's `captured_at`, rechecks the snapshot, global pause, and drained queues/holds/pending collections under the maintenance advisory lock, verifies all pre-maintenance Nexus notifications, records `[window_start_ms, window_end_ms]` in `public.maintenance_windows`, and advances `public.cursor_state.last_ts`). Then run `ops/sql/maintenance-restore-switches.sql` (or `maintenance-window.ts restore-switches`) against `$TARGET_JEB_DATABASE_URL` to restore exact pre-cutover `switches` and `kill_switch` flags. Start target Jeb and confirm boot identity verification plus all three `/healthz` ports (`JEB_PORT` `role: "ingest"`, `+1` `role: "reason"`, `+2` `role: "publish"` with `publisher_auth: "ok"`, `writer_epoch: "confirmed"`, `held_publishes: 0`). | `BitcoinErrorLog` enters key, `SpontaneousOverthrow` starts |
| C5 | Start target production Pubchi; run `scripts/ops/preflight-handoff.sh` (with `JEB_HEALTHZ_URL`, `JEB_REASON_HEALTHZ_URL`, `JEB_PUBLISH_HEALTHZ_URL`, `PUBCHI_HEALTHZ_URL`, `JEB_DATABASE_URL`, `PUBCHI_RUNTIME_DATABASE_URL`, `PUBCHI_MIGRATOR_DATABASE_URL`, and private knowledge probe) and `scripts/ops/pubchi-probe.ts` against the new production origin. | `BitcoinErrorLog` |
| C6 | Switch the App configuration (`PUBKY_RUNTIME_PUBCHI_API_URL` and any frontend deployment env) to the new Pubchi origin and redeploy. | `infin1t3`, `BitcoinErrorLog` |
| C7 | Confirm legacy Jeb and legacy Pubchi remain stopped (not deleted) for the 7-day rollback window. | `BitcoinErrorLog` |
| C8 | Observe for 30 minutes: 21 health samples on both services, Pubchi logs clean of unexpected 5xx, and one live mention answered by Jeb from a test account. | `BitcoinErrorLog`, `SpontaneousOverthrow` |

### Step C1 SQL: snapshot prior switches, drain queues, then pause

Run the authoritative schema-116-safe SQL files (do not duplicate or hand-edit them):

```bash
# 1. Snapshot exact pre-maintenance switches + kill_switch idempotently
#    (ON CONFLICT DO NOTHING preserves the original baseline and captured_at
#    window_start_ms across retries) and pause ONLY consumption + weekly_schedule
#    so active replies and already-queued weekly posts drain cleanly:
psql "$LEGACY_JEB_DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/sql/maintenance-pause-drain.sql

# 2. Wait until active_work = 0, active_publish = 0, held_publishes = 0,
#    active_artifact_tags = 0, and pending_collection_updates = 0, then assert
#    full global pause (fails closed if snapshot is missing or queues remain):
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

1. In the Jeb image, use the Jeb owner URL and the actual public key for the
   restored identity. Leave `JEB_SKIP_MIGRATIONS` unset. The `optouts` role runs
   Jeb migrations before it reads user preferences. Discard its
   output to keep those preferences out of the handoff logs.

   ```bash
   DATABASE_URL="$TARGET_JEB_DATABASE_URL" JEB_BOT_PK="$JEB_BOT_PK" \
     node dist/main.js --role optouts >/dev/null
   ```

2. Apply `ops/sql/bootstrap-jeb-grants.sql` on the Jeb database. Restoring
   without ACLs strips the public read grants from `publisher_history_cutover`
   and `maintenance_windows` even if the ledger already records migration 123.
3. Run the dedicated Pubchi migrator image once. Supply only the Pubchi
   owner's connection string as `DATABASE_URL`. After exit 0, apply
   `ops/sql/bootstrap-pubchi-grants.sql` on Pubchi. Verify ledger version 2
   with the runtime role. The preflight URL names belong to the operator
   shell and must stay out of both Pubchi containers.

### Maintenance pause semantics and cursor verification

Jeb skips mentions authored during maintenance, including those indexed
after resume. If the post ID has no usable timestamp, Jeb uses the notification
timestamp.

Verified codebase behaviour (`packages/bot-kit/src/ingest.ts`,
`packages/bot-kit/src/queue/ingest-store.ts`, and
`packages/bot-kit/src/maintenance.ts`):

- Ingest persists its notification cursor in `public.cursor_state (bot_id, nexus_url, last_ts, first_boot_done)` where `last_ts` is a `BIGINT` Unix timestamp in **milliseconds**.
- Use the exact ingest values for `JEB_BOT_PK` and `JEB_NEXUS_URL`, including any trailing slash, on cutover and rollback. `verify-and-advance` exits with code 2 if the matching cursor is missing, has not finished first boot, or changes during verification. Check the restored database and settings before retrying.
- A poll that starts while ingest is blocked exits before reading notifications or writing the cursor. An in-flight poll can still record progress. Stop the old service before copying the final cursor.
- Both pre-maintenance accounting and delayed-indexing edge cases are enforced in code (`packages/bot-kit/src/maintenance.ts` and `packages/bot-kit/src/ingest.ts`):
  1. **Saved-pause verification and pre-maintenance accounting (fail-closed):** `scripts/ops/maintenance-window.ts verify-and-advance` derives `window_start_ms` directly from the persisted `maintenance_switch_snapshot.captured_at` (rejecting mismatched, stale, or Unix-seconds starts), strictly paginates Nexus notifications since `cursor_state.last_ts`, verifies zero active `work_queue`/`publish_requests`/`artifact_tags` rows plus zero `held` publishes and zero `pending_items` collection updates, rejects malformed known `mention`/`reply` events while ignoring unrelated types, honors prior recorded `maintenance_windows` for the same `(bot_id, nexus_url)` during rollback (recording intentional skips atomically with `postIdentityKey` and original `source_uri`), clamps `nextCursorTs` if clock skew places a post-maintenance mention behind `window_end_ms`, and rechecks the same snapshot, active global pause, and drained queues under `pg_advisory_xact_lock(2026121001)` inside an active transaction before committing. Any verification violation fails closed with zero database mutations: exit `2` when verification returns `advanced: false` (unaccounted mentions, active queues/holds/pending collections, inactive global pause, malformed actionable notifications, or pagination truncation), and exit `1` on invalid arguments, missing/mismatched preconditions (such as missing snapshot, Unix-seconds timestamp, or non-transactional call), or DB/Nexus transport errors.
  2. **Delayed Nexus indexing guard:** When verification succeeds, `verify-and-advance` atomically inserts `[window_start_ms, window_end_ms]` into `public.maintenance_windows` and advances `public.cursor_state.last_ts`. After resume, the poller loads the latest 100 matching windows before refreshing `lastPollAt`. `ingestOne` checks the decoded Crockford post timestamp against those windows. A new late-indexed mention authored during `[window_start_ms, window_end_ms]` is recorded in `handled_mentions` under `postIdentityKey` (preserving `source_uri`) as `status = 'skipped', skip_reason = 'maintenance_window'` with zero work enqueued, while mentions authored before `window_start_ms` or after `window_end_ms` are processed normally.

Command at **Step C4** on the restored **target** Jeb database (before restoring switches and starting target Jeb):

```bash
DATABASE_URL="$TARGET_JEB_DATABASE_URL" \
JEB_BOT_PK="$JEB_BOT_PK" \
JEB_NEXUS_URL="$JEB_NEXUS_URL" \
  npx tsx scripts/ops/maintenance-window.ts verify-and-advance
```

### Step C4 SQL: restore exact prior switch flags

Only after confirming legacy Jeb is stopped and `verify-and-advance` exited `0`,
run `ops/sql/maintenance-restore-switches.sql` (or
`DATABASE_URL="$TARGET_JEB_DATABASE_URL" npx tsx scripts/ops/maintenance-window.ts restore-switches`)
against the restored target database to restore the exact pre-maintenance
`switches` rows and `kill_switch.disabled` flag:

```sql
BEGIN;

SELECT pg_advisory_xact_lock(2026121001);

DO $$
DECLARE
  snap RECORD;
BEGIN
  SELECT kill_switch_disabled, switch_flags
    INTO snap
    FROM public.maintenance_switch_snapshot
   WHERE id = 1
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'maintenance_switch_snapshot row missing; refusing to blindly clear switches';
  END IF;

  DELETE FROM public.switches s
   WHERE NOT (snap.switch_flags ? s.name);

  INSERT INTO public.switches (name, on_flag, updated_at)
  SELECT key, (value)::boolean, now()
    FROM jsonb_each_text(snap.switch_flags)
  ON CONFLICT (name) DO UPDATE
    SET on_flag = EXCLUDED.on_flag,
        updated_at = now();

  UPDATE public.kill_switch
     SET disabled = snap.kill_switch_disabled
   WHERE id = 1;

  DELETE FROM public.maintenance_switch_snapshot WHERE id = 1;
END $$;

SELECT name, on_flag FROM public.switches ORDER BY name;
SELECT id, disabled FROM public.kill_switch WHERE id = 1;

COMMIT;
```

### Rollback (any time inside the 7-day window)

Here "legacy" identifies the old host. Run a build compatible with the restored
database (schema head `124`) and Jeb's current writer epoch there. A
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
   legacy Pubchi are also stopped (zero active writers anywhere).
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
   (`ops/sql/bootstrap-pubchi-grants.sql`), and verify table row counts and DB
   preflight passing both DB URLs explicitly
   (`JEB_DATABASE_URL="$LEGACY_JEB_DATABASE_URL" PUBCHI_RUNTIME_DATABASE_URL="$LEGACY_PUBCHI_RUNTIME_DATABASE_URL" PUBCHI_MIGRATOR_DATABASE_URL="$LEGACY_PUBCHI_MIGRATOR_DATABASE_URL" scripts/ops/preflight-handoff.sh --db-only`).
3. **Verify pre-rollback mentions, skip rollback-window mentions, and restore exact switches on the restored legacy DB (with a compatible build):**

```bash
DATABASE_URL="$LEGACY_JEB_DATABASE_URL" \
JEB_BOT_PK="$JEB_BOT_PK" \
JEB_NEXUS_URL="$JEB_NEXUS_URL" \
  npx tsx scripts/ops/maintenance-window.ts verify-and-advance

DATABASE_URL="$LEGACY_JEB_DATABASE_URL" \
  npx tsx scripts/ops/maintenance-window.ts restore-switches
```

   Prior cutover windows in `public.maintenance_windows` are honored
   automatically so cutover-window mentions first surfacing during rollback do
   not block verification.
4. **Restart legacy services (compatible build) and repoint the App:** Start
   legacy Jeb (confirm all three `/healthz` roles healthy plus
   `publisher_auth: "ok"`, `writer_epoch: "confirmed"`, `held_publishes: 0`)
   and legacy Pubchi (confirm `/healthz`), then point the App back at the
   legacy Pubchi origin (both origins remain valid audiences in
   `PUBCHI_AUDIENCE_ORIGINS`).

After the rollback window closes, complete the "After acceptance" steps in
[secret-reissue-checklist.md](secret-reissue-checklist.md).

## 5. DNS and domains

Use stable hostnames on organization-controlled DNS, for example
`https://pubchi.pubky.app` for the public Pubchi API and an internal-only DNS
name (`<jeb-private-host>`) for Jeb's `8091` knowledge endpoint.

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
- Process isolation in `packages/bot-kit/src/security/keys.ts` (`ingestChildEnv`, `reasonChildEnv`, `publishChildEnv`) strips key material from the `ingest` and `reason` children (`--role all`), strips `JEB_GITHUB_TOKEN`/`GITHUB_TOKEN`/`GH_TOKEN` from `publish` as well, and `--role pubchi` / `--role pubchi-migrate` refuse to boot if any publisher key variable is present. Never inject `PUBKY_BOT_*` into Pubchi workloads.
- Publisher boot verifies that the public key derived from `PUBKY_BOT_SECRET_KEY_HEX` matches `JEB_BOT_PK` (`assertSigningKeyMatchesBotPk`) and refuses to start on any mismatch.
- Exactly one publisher process per identity may run at any time (Step C2
  before Step C4; Rollback step 1).
- Staging uses a separate identity; minting a fresh staging keypair with
  `npm run keygen -- --out <new-private-file>` is acceptable.

## 7. Acceptance proofs

Every production deployment must pass these checks on staging first; the same
set accepts the target production environment. See `scripts/ops/pubchi-probe.ts`
for signed request inputs and semantic validation. Set `PROBE_C5_URI` and
`PROBE_IMAGE_ONLY_URI` to public, indexed Social v1 posts of the form
`pubky://<owner>/pub/social/v1/posts/<post-id>`. Use the versionless post
address without an edit filename. Select an image-only post for the latter.

| Proof | How | Pass |
|---|---|---|
| Pubchi health | `GET /healthz` | HTTP 200; `ok`, `config`, `database`, `migrations` all `true`; `role: "pubchi"`, `mode: "runtime"`; `model_routing.primary` = `kimi-k3.1-pro`, `fallback` = `kimi-k3`, `fallbackAfterMs` = `15000` |
| Jeb health | `GET /healthz` on all three Jeb processes (`JEB_PORT` ingest, `JEB_PORT+1` reason, `JEB_PORT+2` publish) via `scripts/ops/preflight-handoff.sh` | All three return HTTP 200, `ok: true`, and their distinct `role` (`"ingest"`, `"reason"`, `"publish"`); ingest `lastPollAgeMs` at most `JEB_MAX_POLL_AGE_MS` (default 30,000); publish returns `publisher_auth: "ok"`, `writer_epoch: "confirmed"`, and `held_publishes: 0`. Missing any URL, mismatched `role`, or unhealthy field fails preflight (no silent skips) |
| Normal ask (knowledge) | `pubchi-probe.ts` case `normal-ask` ("In one sentence, what is Pubky?") | HTTP 200, non-empty `summary`, `citations` contains at least 1 `kind: "knowledge"` entry |
| C5 tag suggestions | `pubchi-probe.ts` case `c5-tags` with `PROBE_C5_URI` | HTTP 200, `section: "tag_suggestions"`, `tag_suggestions` is a non-empty top-level array |
| C6 draft | `pubchi-probe.ts` case `c6-draft` | HTTP 200 within 30 s, `section: "draft_post"`, `draft_post.kind` is `"short"` or `"long"`, non-empty `draft_post.content`, and verified single-request `/healthz` routing evidence (`primaryDelta === 1`, `totalAnsweredDelta === 1`, `fallbackDelta === 0`, `lastAnsweredRole === "primary"`). Missing, regressed, concurrent, or mixed primary + fallback traffic is reported as `inconclusive` (non-passing, exit 2), never a green pass |
| Web search | `pubchi-probe.ts` case `web` | HTTP 200, non-empty `summary`, `basis: "web"` or at least one `kind: "web"` citation present |
| Scout and thread | `pubchi-probe.ts` cases `rank-users` and `image-only-thread` (with `PROBE_IMAGE_ONLY_URI`) | HTTP 200 with evidence/summary (requires `DELETE` on `scout_queries` and `USAGE` on `scout_queries_id_seq`) |
| Knowledge endpoint | From inside the private network, `POST http://<jeb-private-host>:8091/internal/knowledge/retrieve` with bearer and `{"query":"what is Pubky","k":3}` | HTTP 200, JSON `audience: "public"` and 1 to 3 chunks; invalid bearer returns 401 |
| Jeb reply | Mention the bot from a test account | Exactly one reply within poll interval plus model latency; `handled_mentions` gains one row |
| Kill switch | Snapshot switches + stop intake (`ops/sql/maintenance-pause-drain.sql`), drain queues, enable global pause (`ops/sql/maintenance-global-pause.sql`), mention, run `scripts/ops/maintenance-window.ts verify-and-advance`, then restore exact prior switches (`ops/sql/maintenance-restore-switches.sql`) | No reply while enabled; paused jobs do not burn retry counts to `failed`; maintenance-window mentions (including late-indexed mentions) are skipped on resume while prior switches are preserved |
| Soak | 21 health samples over roughly 11 minutes on both services | 21/21 HTTP 200, zero unexpected 5xx in logs |

Save each run's `PROBE_OUT` JSON, preflight output, and `/healthz` snapshots in
the operator's evidence store. Never record tokens or database URLs in evidence.

## 8. Timeline against the 15 January 2027 code freeze

| Gate | Target (UTC) | Content |
|---|---|---|
| G0 decisions | by 2026-12-12 | P1 and P2 answered; plan reviewed by `SpontaneousOverthrow` and `infin1t3` |
| G1 staging live | by 2026-12-19 | Stage A complete; legacy staging stopped |
| G2 production rehearsed | by 2027-01-08 | Stage B complete on disposable rehearsal databases (no live traffic touched) |
| G3 cutover | 2027-01-09 to 2027-01-12 | Stage C complete; rollback window closes 2027-01-19 |
| Freeze | 2027-01-15 | If G3 slips, legacy hosting stays live through the freeze and cutover resumes afterward |

## 9. Open questions for the platform operator

1. **Compute platform for Jeb (port and single-instance constraints):**
   Jeb `--role all` is a long-running single-replica process that spawns three
   children and opens **four listening ports** simultaneously: `JEB_PORT`
   (ingest `/healthz` and `/metrics`), `JEB_PORT+1` (reason), `JEB_PORT+2`
   (publish), and `JEB_KNOWLEDGE_PORT` (`8091` on `::` for
   `/internal/knowledge/retrieve`), plus optional loopback `JEB_ADMIN_PORT`.
   Furthermore, Jeb reads `JEB_PORT` (or `JEB_HEALTH_PORT`) and **ignores `PORT`**.
   Because single-service Cloud Run routes traffic to only one container port
   and scales horizontally unless tightly constrained, Jeb `--role all` fits a
   **VM or Kubernetes Deployment (replicas=1, Recreate strategy)** much better
   than single-service Cloud Run (unless the read-only knowledge endpoint is
   split into its own service first). Pubchi (`--role pubchi`) is a stateless
   single-port HTTP service honoring `PORT`, so it runs cleanly on either
   Cloud Run or Kubernetes. Which runtime is preferred for each service, and
   what CPU/memory limits should be set?
2. **PostgreSQL offering:** Managed PostgreSQL 16+ with `pgvector >= 0.8` and
   `pg_trgm` (for example Cloud SQL); one server with two databases or two
   separate instances? What backup and PITR retention policy applies?
3. **Private networking:** How does Pubchi reach Jeb's `8091` endpoint, and
   what internal DNS hostname will `JEB_KNOWLEDGE_PRIVATE_HOST` carry?
4. **Public ingress and proxy:** Custom domains, TLS termination, and whether
   `PUBCHI_TRUST_PROXY=1` matches the ingress proxy's `X-Forwarded-For`
   behaviour.
5. **Image builds and registry:** Who runs builds, from which branch, and which
   private container registry stores the three images?
6. **Secret store isolation:** Can the production `PUBKY_BOT_SECRET_KEY_HEX`
   secret be readable only by the Jeb workload identity?
7. **Monitoring and on-call:** Health probes, log retention, and who receives
   alerts when `lastPollAgeMs` grows or `/healthz` degrades.
8. **Nexus and Scout routing:** Keep public HTTPS endpoints
   (`https://nexus.pubky.app`, `https://nexus-scout.pubky.app`) or route via
   internal endpoints?
9. **Staging connectivity:** Confirm new staging workloads can reach
   `https://nexus.staging.pubky.app` and the staging homeserver.
10. **Inference billing:** Which Moonshot account owns the re-issued
    `JEB_MODEL_API_KEY` entries (one key per service is recommended for cost
    attribution)?
