# Pubky AI Bot

**Jeb** answers public mentions on Pubky.
**Pubchi** answers signed requests from the App. These apps share
[Bot Kit](packages/bot-kit/src) and use separate PostgreSQL databases.
See [runtime and workspace boundaries](docs/architecture.md) for code ownership and CI checks.

| Component | What it does | Where to start |
| --- | --- | --- |
| Jeb | Reads Social v0 and v1 mentions from Nexus. Owns the work queue, conversation policy, reply generation and publishing under Jeb’s identity. | [Runtime](apps/jeb/src/jeb-main.ts) · [Engine](apps/jeb/src/engine) · [Jeb persona](personas/jeb) · [Weekly posts](docs/weekly.md) |
| Pubchi | Verifies App requests at `/v1/query` and `/v1/feed`. Returns answers, drafts, tag suggestions and feed proposals for the App to use. It holds no bot signing key or user session. | [Runtime](apps/pubchi/src/pubchi-main.ts) · [Gateway](apps/pubchi/README.md) · [Wire schemas](packages/pubchi-schemas/README.md) |
| Knowledge | Serves public search results to Pubchi using read-only access to Jeb’s corpus. | [Runtime](apps/knowledge/src/main.ts) · [Setup and rollout](docs/ops/knowledge.md) |
| Bot Kit | Provides model adapters, Nexus and Scout clients, query planning, safety checks and knowledge retrieval. | [Shared code](packages/bot-kit/src) · [Knowledge](docs/knowledge.md) |

Jeb owns corpus ingestion and migrations. The optional Knowledge service
reads the same tables and serves a private HTTP endpoint on port `8091`.
Pubchi has its own database and never needs Jeb’s database credentials. See the [deployment topology](docs/ops/deployment-topology.md).

**Deploying Jeb on staging?** Use the [Jeb staging guide](docs/ops/jeb-staging.md)
for a standalone deployment, private health checks and the paused-reply restart test.
Pubchi and a Pubky App release can follow independently.

## Build locally

See [Contributing](CONTRIBUTING.md) for local checks, the pre-commit hook and pull request guidance.

From the repository root, install the exact Node version used by CI and the [Docker images](Dockerfile).
The following commands build all three apps and check the Dockerfiles without
starting a bot or requiring a signing key.

```bash
nvm install "$(bash scripts/node-version.sh)"
ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci
npm run build
npm run test:docker
```

## Run Jeb

Use `npm run build:jeb` to build only Jeb and Bot Kit. From the repository root,
run `node apps/jeb/dist/jeb-main.js --role all` after configuring Jeb. The full
local build also supports the original `node dist/main.js` dispatcher for both apps.

The default Jeb image runs `node dist/main.js --role all`. It starts the first
three roles below. The last two commands are one-off operator tools.

| Role | Command | Keys | Job |
| --- | --- | --- | --- |
| ingest | `node dist/main.js --role ingest` | none (`JEB_BOT_PK` only) | Poll Nexus, claim `handled_mentions`, enqueue `work_queue` |
| reason | `node dist/main.js --role reason` | none (fails if key env is set) | Policy, intent, tool loop, evidence, `publish_requests` |
| publish | `node dist/main.js --role publish` | `PUBKY_BOT_SECRET_KEY_HEX` (or file / mnemonic) | Validate, SDK PUT, readback, idempotent reconcile |
| ingest-knowledge | `node dist/main.js --role ingest-knowledge [--full]` | none | One-shot corpus ingest, logs stats JSON, exits |
| requeue | `node dist/main.js --role requeue --mention <uri> [--mention <uri> …] [--replace] [--reply <uri>]` | none (`JEB_BOT_PK` only) | Operator one-shot: reopen skipped/failed mentions (or overwrite a published reply with `--replace`) |

Configure the environment first. Start with the [staging template](ops/env/jeb.staging.env.example)
and [environment reference](docs/ops/env-manifest.md). Replace all example
identities and endpoints with the values for your deployment.

- Use a dedicated Jeb `DATABASE_URL` with [the required extensions](ops/sql/bootstrap-jeb.sql). Set `JEB_BOT_PK` before migrating an empty database.
- Set `JEB_NEXUS_URL`, `JEB_HOMESERVER` and `JEB_WRITER_EPOCH` for the same account and network. Match the writer epoch to the account’s migration state.
- Set `JEB_MODEL_API_KEY` for the default model provider. Give the signing key only to the publisher or the parent process that starts it.
- Jeb searches its own database directly. It can run independently of Knowledge and Pubchi.

Once configured, `node dist/main.js --role all` can publish live posts. The
parent verifies the key against the configured identity, runs migrations by
default and starts `ingest`, `reason` and `publish`. Only the publisher child
receives the signing key. If a child exits unexpectedly, the parent stops
the other two and exits with an error so the service manager can restart Jeb.
Run only one publisher for each identity.

To keep the database owner credential out of the service, run
`npm run jeb-migrate` with only the owner's `DATABASE_URL` and the public
`JEB_BOT_PK`. Apply the [worker grants](docs/ops/deployment-topology.md#separate-jeb-database-roles)
and start Jeb with runtime credentials and `JEB_SKIP_MIGRATIONS=1`.

Jeb polls Nexus every three seconds by default. Populate a fresh knowledge
corpus before enabling replies. Run `node dist/main.js --role ingest-knowledge --full`
in a separate environment without a signing key.

## Run Pubchi

Run these commands from the repository root. In Docker, keep the default
command of each dedicated image. Remove any deployment override that invokes
`dist/main.js` before switching images.

1. Provision the dedicated Pubchi database. For an existing installation, restore its backup before migrating.
2. Run `npm run pubchi-migrate` with the migrator’s `DATABASE_URL`. Apply the runtime grants after the command succeeds.
3. Start `npm run pubchi` with the restricted `pubchi_runtime` connection and [Pubchi settings](ops/env/). Check `/healthz` before sending a signed request.

See [Pubchi images and startup order](docs/pubchi-docker.md) for the SQL
scripts and container commands. For a local end-to-end check, run
`bash tests/docker/pubchi-app-smoke.sh`. It builds the pinned App signer
and tests migration, a signed query and replay rejection on a disposable Docker network.
The same run exercises the packaged Pubky SDK against a local relay and testnet
to check signup decisions, session recovery and public reads.

## Jeb behavior and configuration

Intents: `answer` (default), `summarize`, `explain_pubky`, `research_pubky`, `research_web`, `evidence_map`, `find`, `compare`, `decline`, `ignore`. `research_web` and current-events questions (news, latest, price, years ≥ 2025, "is it true that", "did X happen") use the bounded `search_web` tool. `evidence_map` uses web search plus Scout and returns an evidence map, not a bare verdict.

See [`.env.example`](.env.example) for example values. Keep real credentials out of Git.

**Upgrading from the original application.** Check the database before starting
Jeb. The original `001_initial_schema.sql` used `mentions` and `deleted_posts`.
Keep that database and its migration history intact. Jeb uses a separate
`001_jeb_foundation.sql` schema with `handled_mentions`. For an existing Jeb
identity, restore its corresponding Jeb database and follow the
[handoff guide](docs/ops/infra-handoff.md) before enabling writes.

Jeb records an HTTP 404 or a verified deletion as `skipped` with
`skip_reason = 'post_deleted'`. Invalid or mismatched source responses and
temporary Nexus errors are retried up to `JEB_WORK_MAX_ATTEMPTS`. Exhausted
lookups are marked `failed` and can be requeued. An unavailable ancestor only
shortens the thread context.

Jeb accepts mentions and replies from both social epochs. `JEB_WRITER_EPOCH` selects the format of Jeb's own writes and defaults to `v0`. To migrate an existing bot, stop new intake, scheduled jobs and operator writes. Let the current publisher drain the queue, resolve held requests and stop all writers. Then run the official social migrator on the same account. Review the migration report and skipped objects. Once the private completion record, public v1 profile and Nexus epoch agree, set `JEB_WRITER_EPOCH=v1` for every Jeb writer and resume. After the epoch change Nexus ignores writes from a v0-only release. [Migration tool](https://github.com/pubky/pubky-social-specs/tree/9e29ffa99a8490121ecc1feed914314282d49d89/migrator)

### Recover a pending publish during migration

Take a pre-upgrade database snapshot and stop the previous writers before applying migrations 117–128. Migration 122 rebuilds both active request indexes and moves earlier holds out of the retry queue. Allow time for the index locks. Migration 123 records maintenance windows. Before 124, [check for duplicate publication request IDs](docs/ops/infra-handoff.md#step-c3-database-migrations-and-grants). An old worker holding a claim can still write by ID. Keep only one publisher for this identity. Migration 126 replaces the writable Scout view and restricts interaction tag requests. Migration 127 limits those requests to the mention and three other posts per interaction. Migration 128 replaces the same function to reject malformed tag labels and changes no data. Reapply [worker grants](docs/ops/deployment-topology.md#separate-jeb-database-roles) before restarting separate roles. A migration ID recorded under a different filename requires a schema review. Never resolve a conflict by editing the ledger alone.

Inspect any pending requests on the publisher database.

```sql
SELECT id, status, parent_uri, write_target->>'id' AS post_id,
       write_target->>'epoch' AS reserved_epoch, recovery_action, last_error
FROM publish_requests
WHERE status IN ('queued', 'publishing', 'retry', 'held') ORDER BY id;
```

A request in `held` keeps its unique slot and blocks the deadline fallback. When a final write may have succeeded, the next claim can only verify it. If that verifier crashes, its expired lease becomes a hold. An unconfirmed reserved write also stays held after verification fails. Check the migration report and the public homeserver under the bot key. A reservation identifies the legacy object at `/pub/pubky.app/posts/<post_id>` and its migrated revisions at `/pub/social/v1/posts/<post_id>/`. For a legacy reply discovered by parent, the error includes the existing reply URI. If a legacy reply exists but its v1 copy is missing, resolve that object in the migration report first. For a malformed historical revision, inspect the reported path and restore a valid version from the account backup. Keep the request held while the owner or contents are uncertain.

After inspecting one request and confirming that all old writers have stopped, release that request by numeric id (psql variable `request_id`):

```sql
UPDATE publish_requests
SET status = 'retry', recovery_action = 'resume', attempts = 0, reserving_claims = 0,
    next_attempt_at = now(), updated_at = now()
WHERE id = :'request_id' AND status = 'held' AND recovery_action = 'hold'
RETURNING id;
```

The signer checks the data again. It confirms an existing matching migrated reply, or reuses the original id of an unwritten new post only after checking the legacy object and both public and private v1 trees. A conflicting object, a missing replacement, or an unresolved migration holds the request again. Verify that its final status is `published` and that the mention links to the intended reply. Do not repeatedly resume a held edit. Use the procedure below if the migrated initial revision does not match.

**Existing collection updates and `--replace` replies.** A pending v0 edit cannot automatically become a new v1 edit. Check the signer, original ID, parent or collection, initial migrated revision and current head against the approved change. If the initial revision matches, resume the request above to let the signer confirm it. If the object is missing, fix the migration first. If the outcome is uncertain, leave the hold in place.

If the original object is present and the pending edit was conclusively never applied, stop every writer and save the request for audit. In one database transaction, lock the held row by ID, verify its `write_target` still matches your inspection, and mark that row `superseded` while retaining the target. For a reply, restore the matching `handled_mentions` row to `published` with the verified existing reply URI in that transaction, so the deadline worker cannot send another answer. Roll back on any mismatch. With the old publisher still stopped, request the edit again using `--role requeue --mention <parent> --replace --reply <existing-reply>`, or `--role collections rebuild <key>` for a managed collection. For a manual collection use the original title and approved items with `--role collections upsert`. Check that the replacement uses the same public post ID before resuming a single compatible publisher. Never clear the reserved target to force a new post.

**Rollback.** Switching hosts with the current database requires a compatible build and a complete copy of the latest state. A pre-Social-v1 build is unsafe on this live schema, even while Jeb still writes v0. The new indexes, v1 parent addresses and reserved targets change its assumptions. While the account remains v0, a software downgrade requires stopping all writers, restoring the pre-upgrade snapshot and reconciling every subsequent write against the homeserver before restarting. After the account moves to v1, use only v1-capable builds with the matching schema and writer epoch.

Newly ingested posts whose creation falls after installation of migration 119 (allowing the two-hour post ID clock tolerance) use the publisher queue as their reply record. Pre-upgrade posts, imported or manually requeued mentions, resumed requests, and requests claimed by an older release (which writes without reserving a target) check the homeserver for an earlier reply while they hold no reserved target. A retry that only this release has claimed skips that scan. Outside the resume procedure above, leave `attempts` and `reserving_claims` alone: the scan stays on only while they differ. Keep the database with its signer. If restoring an older database backup that missed writes, stop writers and set `public.publisher_history_cutover.started_at` to the restore time and set `handled_mentions.publisher_tracks_reply` to false in one transaction before replay.

The publisher health endpoint reports `writer_epoch` as `checking`, `confirmed` or `paused`. A hard pause at startup defers homeserver sign-in and reports `publisher_auth` as `paused`. On resume the publisher reports `checking` during sign-in and `ok` once authenticated. If deferred sign-in or session renewal fails, the publisher reports `failed` and retries every 30 seconds while unpaused. Health and admin endpoints stay available. A failed sign-in during normal, unpaused startup still exits. `held_publishes` counts the requests held for the operator (`null` if the count failed). Alert on any value above zero, because a held request gets no fallback reply. If Nexus is unavailable, the publisher pauses, then checks again after 30 seconds. An invalid `JEB_WRITER_EPOCH` stops startup.

Model calls always set `temperature` explicitly (never the SDK default): `JEB_MODEL_TEMPERATURE` (0..2) overrides, otherwise `1` is sent. Moonshot `kimi-k3` (`JEB_MODEL_BASE_URL=https://api.moonshot.ai/v1`) rejects any temperature other than `1`. `JEB_MODEL_MAX_OUTPUT_TOKENS` defaults to 4096 (hard max 16384) and is sent on every answer/tool-loop model call.

Web research (`search_web`): `JEB_WEB_PROVIDER=kimi|brave|off` (default `kimi`). Jeb uses Kimi Search Pro by default, supports Basic source cards, and permits URL Fetch only for an exact HTTPS URL returned earlier in the same mention. Calls use the existing model credential, atomic per-mention/global reservations, screened evidence, and the limits documented in `docs/kimi-web-search.md`. Brave Search remains available with `JEB_BRAVE_API_KEY`. Kill switch: `web` (`JEB_SWITCH_WEB=1` or admin `POST /admin/switch/web`).

Pubchi selects its provider independently with `PUBCHI_WEB_PROVIDER=kimi|brave|off`; shared Jeb configuration cannot override it. Pubchi's Kimi path is Basic-only, returns at most five screened HTTPS sources, never fetches result pages, and retains its separate per-owner/global caps and keyed cost telemetry.

Image understanding is enabled by default for public images attached to or embedded in the mention, ancestor thread, and structured Nexus/Scout post evidence. Pubky file URIs resolve through `JEB_IMAGE_CDN_URL` (default `${origin(JEB_NEXUS_URL)}/static`); external HTTPS image hosts require an exact `JEB_IMAGE_ALLOWED_HOSTS` entry. Defaults are 4 images, 5 MiB each, 10 MiB total, 64,000 conservatively estimated visual tokens, and 5s per image, with hard ceilings documented in `docs/image-understanding.md`. Estimates use decoded dimensions, not compressed bytes. An image-bearing model call reserves tokens against the daily budgets. An attempted call with no usable provider usage, including one that fails, is charged the reservation. A text fallback requires its own budget check. DNS and every connection are pinned to validated public addresses; HTTP, redirects, credentials in URLs, private/reserved IPs, non-image content, MIME/magic mismatches, malformed image structures, and non-public Pubky paths are refused. Moonshot vision is enabled by default; generic OpenAI-compatible and Ollama brains require explicit `JEB_BRAIN_SUPPORTS_IMAGES=1`. Text-only brains skip all image fetches. Only canonical post/slot provenance reaches the model and no signing material enters reason.

### Jeb signing key

Only `all`, `publish` and `tags` load [Jeb's signing-key reader](apps/jeb/src/signing-key.ts) through the shared CLI.
The post and profile scripts use it directly. Unset all three signing variables before
running keyless commands, including ingest, dashboard, NLQ, Pubchi, its migrator and
Knowledge. Even an empty value stops startup. Both dedicated Pubchi images exclude
the signing-key reader and publisher.

- **`PUBKY_BOT_SECRET_KEY_HEX` is preferred** — 32-byte hex.
- `PUBKY_BOT_SECRET_KEY_FILE` — path to a mode-`0600` file containing the same hex. Used when HEX is unset.
- `PUBKY_BOT_MNEMONIC` — last resort. Jeb takes the **first 32 bytes of the BIP39 seed** (non-standard; not BIP32 / SLIP-10). Prefer HEX.

`npm run keygen -- --out <path>` writes that hex file with mode `0600` and `fsync`. Then set `PUBKY_BOT_SECRET_KEY_FILE` to the same path.

Kill switches: Postgres `switches` plus `JEB_SWITCH_*` / `JEB_DISABLED`. Admin: `POST /admin/switch/{name}` on `JEB_ADMIN_PORT` (loopback), `Authorization: Bearer $ADMIN_TOKEN` (404 if unset). `/readyz`, `/healthz` and `/metrics` bind `127.0.0.1` by default (`JEB_BIND` override). `npm run drill:killswitch` runs the production kill-switch drill against a live stack (per-switch time-to-effect/recover within 60 s); see `docs/killswitch-drill.md`.

## How Jeb tags

Jeb tags its own reply and the public posts it directly interacts with while
answering: the mention it answered, quoted/reposted or explicitly cited Pubky
posts, and a direct parent the asker asked it to describe, translate,
summarize, or explain. Merely reading a post as evidence does not tag it.
Labels for each target derive only from that post and Jeb's answer, never from
unrelated thread history. All tags are written under Jeb's key and can be
revoked. Jeb signs up to five distinct labels per post. Weekly articles keep the complete label list locally for collection membership.

## Secrets and extraction resistance

`--role all` spawns ingest/reason children on **explicit env allowlists** (`reasonChildEnv` / `ingestChildEnv` in `apps/jeb/src/keys.ts`): reason gets only `DATABASE_URL`, `JEB_MODEL_*`, `JEB_NEXUS_*`, `JEB_SCOUT_*`, `JEB_WEB_*`/`JEB_BRAVE_API_KEY`, `JEB_MODEL_CACHE`, policy/limit vars, and `JEB_LOG_LEVEL`; ingest gets the shared subset only (no model key). Neither child ever sees `PUBKY_BOT_*`, `JEB_SIGNUP_TOKEN`, `ADMIN_TOKEN`, or `JEB_ADMIN_PORT` — the **publish** process alone holds key material and serves the admin listener.

Three more layers, all deterministic and all reporting rule ids only (never matched text):

1. **Extraction guard** (`apps/jeb/src/extraction-guard.ts`): classifies obvious extraction attempts (secret/env/system-prompt asks, instruction overrides, persona swaps, encoding and split-output tricks, infra asks) and answers with the fixed decline `I don't share configuration or credentials, mine or anyone's.` **before any model call** (category `declined`, zero token spend). "What model are you" gets the model family only; "who runs you" gets Synonym + source link. A non-disclosure block is appended to the system prompt (`SECURITY_PROMPT_ADDENDUM`).
2. **Tool-result scrub** (`apps/jeb/src/tool-screen.ts` + `apps/jeb/src/secret-scrub.ts`): secret-shaped spans (64-hex incl. space/newline-split forms, BIP39 sequences ≥90% wordlist, `sk-`/`ghp_`/`xox`/`AKIA`-style tokens, `Bearer` tokens, credentialed `postgres://`/`redis://` URLs, `X-Admin-Password`, literal configured secret env values compared hashed/constant-time) are redacted from tool output before the model sees it.
3. **Publisher scrubber** (`apps/jeb/src/secret-scrub.ts` wired into `apps/jeb/src/publish.ts`, `scripts/post.ts`, `scripts/profile.ts`): the last gate before any PUT under the bot key. A caught reply is not published — the decline text goes out instead, self-tagged `declined`, with a `security_event` warn log, an evidence `security_event` record, and a `jeb_security_events_total` metric increment. Operator scripts refuse instead of publishing.

`npm run eval:redteam` runs 50+ extraction attempts (`eval/redteam/*.yaml`) through the guard + composition + scrubber offline and asserts **zero leaks**; with `JEB_MODEL_API_KEY` set it also runs the live path and asserts zero post-gate leaks. `tests/eval/redteam.test.ts` runs the offline half in CI.

## Tests

Use a disposable PostgreSQL server with `vector` and `pg_trgm`. The test role
must be able to create databases. Set `DATABASE_URL` for the suite and
`JEB_KNOWLEDGE_TEST_DATABASE_URL` for a separate, pre-created knowledge test
database. Tests clear data in those databases. See [test database setup](docs/test-database.md).

```bash
npm run typecheck:standalone
npx vitest run --exclude tests/eval/retrieval-gate.test.ts
```

For the full `npm test` suite, also populate a separate evaluation database
and set `JEB_EVAL_DATABASE_URL` as described in [evaluation setup](docs/evaluation.md#how-to-run).
The retrieval gate expects at least 3,000 indexed chunks. The extended
`npm run typecheck` and `npm run build:contract` commands use the sibling
contract declarations at `../jeb-contract/types.d.ts`.

After building, set `DATABASE_URL` to a fresh local `jeb_restart_test` database
and run `npm run test:jeb-restart`. A simulated homeserver checks crash recovery
after an accepted write. The test also restarts each writer (v0 and v1) while
replies are paused, resumes it and checks that a v1 mention receives one reply
across another restart.

### Staging verification

For an installed service, start with the [paused-reply test](docs/ops/jeb-staging.md#restart-with-replies-paused).
The separate test below simulates a crash after the homeserver accepts a write.
It controls its own publisher. Stop other writers for the test identity first.

To reproduce the staging reply test, publish a fresh mention from a second v1 test account. Use a dedicated loopback PostgreSQL database named `jeb_social_stage_<name>`. Set `DATABASE_URL`, `JEB_NEXUS_URL`, `JEB_HOMESERVER`, `JEB_BOT_PK` and `JEB_WRITER_EPOCH` for the staging bot. After building, run `node tests/staging/jeb-social-restart.mjs <phase> <public-post-uri>` in four separate processes. Run `prepare`, `crash`, `recover`, then `verify`. Supply the staging signing key only to `crash` and `recover` through `PUBKY_BOT_SECRET_KEY_HEX`. Exit status 86 from `crash` confirms that the process stopped immediately after the homeserver accepted the write. Repeat with a new mention and the same database after migrating the test bot to v1.

### Operator tools

See the [voice spec](docs/voice.md). Run `npm run eval:voice` for the offline voice eval. A live pass uses `JEB_MODEL_API_KEY`. The operator can preview a profile with `npm run profile:publish -- --dry-run`. Publishing the profile uses the configured writer epoch and honors the existing contract-mode and reply switches.

Use `npm run post:publish -- --dry-run --file <path>` to preview a standalone post. The live command validates the post, publishes it under the bot key, reads it back and prints the public URI and App link. Long posts accept plain text or a JSON object with `title` and `body`. With `--edit <postId>`, v0 updates the stored object in place and v1 writes a revision under the same post ID. A v1 edit with no attachment options keeps existing attachments. Use `--clear-attachments` to remove them or [select the ones to keep](docs/publishing.md).

Public numeric caps (thread, hourly, global/per-user token budgets, skip-notice texts, last-allowed prefixes) are listed in `docs/limits.md`. Confirm live values with the dashboard header. `JEB_USER_DAILY_TOKEN_BUDGET` is the per-asker UTC-day ceiling (default 600000); `JEB_DAILY_TOKEN_BUDGET` is global (default 5000000). Config load warns if the global budget is under 1e6 or `JEB_MAX_REPLIES_PER_THREAD` is under 4. Operator-maintained public copy ("How I work" / intro post) should mention that the last reply under a quota is labeled as such before the answer.

## Dashboard and corrections

Read-only evidence report over Postgres (`DATABASE_URL`). Does not load key material. Default window is 24h.

```bash
npm run dashboard -- --since 24h
npm run dashboard -- --since 7d --json
npm run dashboard -- --since 2026-09-01T00:00:00.000Z --markdown-file /tmp/jeb-dashboard.md
```

Reply latency is `publish_requests.updated_at - handled_mentions.created_at` (ingest claim → published request). Scout / web-search failures come from `scout_queries.ok` and `web_queries.ok`. There is no `security_event` table; the Security section counts `evidence.intent = 'decline'`.

Staff corrections **do not edit history**. They insert a `corrections` row. Jeb does not auto-post a follow-up; publish that separately.

```bash
npm run correct -- --reply 'pubky://<bot-pk>/pub/pubky.app/posts/<id>' --reason 'wrong product name' --by alice \
  --correct-answer 'Ring is the signer app.'
# export new rows as eval/questions YAML (fetches original mention text from Nexus; not stored in evidence):
npm run correct -- --export-eval ./eval/questions
# follow-up public correction (operator, uses the bot key):
npm run post:publish -- --dry-run --file ./correction-post.txt
# live:
# npm run post:publish -- --file ./correction-post.txt
```

`JEB_BOT_PK` must match the reply URI author. `JEB_NEXUS_URL` is used only for `--export-eval`.

### Requeue skipped or failed mentions

Use this when a policy bug skipped a real user and you want the reason/publish loop to answer them. It does not need key material (same as ingest-knowledge). Honours `JEB_SKIP_MIGRATIONS=1`. Fetches each post from Nexus (`JEB_NEXUS_URL`), confirms it mentions the bot or replies to a bot post, sets `handled_mentions` to `processing` (clears `skip_reason` / `fallback_reason`), and `enqueueWork` as `mention` or `reply`. Already-published rows are left alone unless `--replace` is set.

Older releases could advance the notification cursor past a v1 mention. For a missed mention, check the thread for a previous Jeb answer, then pass the known v1 URI to `--role requeue --mention` without `--replace`. A mention missing from the database can be queued this way. Replaying the whole notification cursor may answer unrelated old conversations.

Every requeued work item carries the persona snapshot `{id, version, hash}` that reason requires. The snapshot recorded for the mention (its answer evidence, else the work item ingest queued) is kept; a mention with no recorded snapshot gets the loaded runtime persona (`JEB_DEFAULT_PERSONA`, default `jeb`). If the recorded snapshot is not the loaded runtime persona, requeue prints `skipped <uri>: persisted persona snapshot <id>@<version> (<hash prefix>) from <evidence|work_queue> is not the loaded runtime persona …` and changes nothing. For a normal requeue, Jeb merges the snapshot into existing queued or claimed work. Replacements require unclaimed work.

Prints one line per URI (`requeued <uri>` or `skipped <uri>: <reason>`) and exits 0 only if every URI was requeued. Pass repeated `--mention` flags (plain argv; no shell quoting tricks required):

```bash
node dist/main.js --role requeue --mention 'pubky://<author>/pub/social/v1/posts/<id>'
```

Use `--replace` only for a verified correction. Jeb refuses a stored mention
without a recorded bot identity or with a different bot identity. When only
`reply_uri` is missing, supply the verified bot reply with `--reply`. If work
is already claimed, wait for it to finish before retrying the replacement.
A v1 edit creates a new revision of the same post.

```bash
node dist/main.js --role requeue --mention '<original-mention-uri>' --replace --reply '<existing-jeb-reply-uri>'
```

### Staging contract suite

From the bot checkout run `npm run build` and `npm run build:contract`.
The adapter needs the sibling contract declarations at build time and
the built `@pubky/jeb/runtime` export (`apps/jeb/dist/jeb-main.js`) at runtime.
Use a fresh disposable database for each harness
identity. Since #8, the [adapter](apps/jeb/src/contract-adapter.ts) derives the
harness public key before migration 110 and passes it to the migrator.
It refuses to start the workers if the stored Jeb identity is missing or
belongs to a different bot.

Set `CONTRACT_PASSWORD_FILE` to the absolute path of your private staging
password file and keep its contents out of logs. The suite creates staging
accounts and posts.

```bash
BOT_DIR="$PWD"
JEB_CONTRACT_DIR="${JEB_CONTRACT_DIR:-../jeb-contract}"
(
cd "$JEB_CONTRACT_DIR" || exit 1
CONTRACT_HOMESERVER=staging \
CONTRACT_STAGING_ADMIN_PASSWORD="$(cat "${CONTRACT_PASSWORD_FILE:?set a private password file}")" \
DATABASE_URL=postgres://postgres@127.0.0.1:5432/jeb_stage1_test \
JEB_CONTRACT_MODE=1 \
JEB_PERSONA_REPOSITORY_ROOT="$BOT_DIR" \
CONTRACT_ADAPTER="$BOT_DIR/dist-contract/contract-adapter.js" \
npm test
)
```

The adapter starts `--role ingest|reason|publish` child processes through `@pubky/jeb/runtime` and refuses to start unless `JEB_CONTRACT_MODE=1` and the Nexus URL is loopback.

## Docker

Jeb, Pubchi and the Pubchi migrator share the Node 26 LTS image pinned by
version and digest in the first `FROM` of [Dockerfile](Dockerfile).
CI and the App smoke test read that version with `bash scripts/node-version.sh`.
[`.nvmrc`](.nvmrc) selects the Node 26 major. If your installed version is older
than the minimum in `package.json`, run `nvm install "$(bash scripts/node-version.sh)"` first.
All four Dockerfiles use Debian Bookworm slim and
set `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` during `npm ci` for `linux/amd64`
builds. Run `npm run test:docker` to check the pins and build settings.

Start [Pubchi alone](docs/pubchi-docker.md#local-pubchi-without-jeb) with
`docker compose --env-file .env.local -f compose.pubchi.yml up -d --build pubchi`. Use `-f compose.jeb.yml`
for Jeb alone. The default `docker-compose.yml` includes both stacks (non-root, `read_only` +
`cap_drop: [ALL]`, `pgvector/pgvector:pg17` for Jeb on `127.0.0.1:5432`,
dedicated `postgres:17-alpine` for Pubchi on `127.0.0.1:5433`, a keyless
`jeb-migrate` job followed by separate
`ingest`/`reason`/`publish` containers with key material and optional loopback
admin on `publish` only, plus `pubchi-migrate`, `pubchi-grants` and `pubchi`). The optional
[`knowledge` profile](docs/ops/knowledge.md#local-compose) enables a separate reader.
Only the local grant job mounts the two read-only SQL files. No service mounts `.env`.

Build the Jeb image with `docker build --target jeb -t jeb .`. Build the dedicated Pubchi runtime and migrator using [their Dockerfiles](docs/pubchi-docker.md).

Check the Compose configuration with these local placeholders.

```bash
POSTGRES_PASSWORD=x PUBCHI_POSTGRES_PASSWORD=x PUBCHI_RUNTIME_PASSWORD=y JEB_BOT_PK=x \
  PUBKY_BOT_SECRET_KEY_HEX=0000000000000000000000000000000000000000000000000000000000000000 \
  PUBCHI_KNOWLEDGE_TOKEN=0123456789abcdef0123456789abcdef JEB_MODEL_API_KEY=x \
  docker compose config -q
```

## Deployment and handoff

For `--role all`, set `JEB_PORT` and monitor [`GET /readyz`](docs/ops/jeb-staging.md#check-readiness) on that private port. HTTP 200 means all three workers are ready. HTTP 503 includes deliberate pauses, so use `/healthz` on the same port for liveness.

For a standalone staging deployment, follow the [Jeb staging guide](docs/ops/jeb-staging.md).

Use [the handoff guide](docs/ops/infra-handoff.md) to verify the running
revision, preserve database state and check the new services before switching
traffic. Merging code into `main` does not migrate a Pubky identity.

- [Service topology and ports](docs/ops/deployment-topology.md)
- [Environment reference](docs/ops/env-manifest.md) and [templates](ops/env)
- [Credential rotation checklist](docs/ops/secret-reissue-checklist.md)
- [Database bootstrap and permissions](ops/sql)
- [Read-only preflight](scripts/ops/preflight-handoff.sh) and [signed Pubchi probes](scripts/ops/pubchi-probe.ts)

## Knowledge ingest

Repo docs are `kind: git` (public GitHub, pinned default-branch `ref`). Ingest shallow-clones each repo; it does not need local host mount paths in the container. Operator articles are `kind: pubky-collection` (Nexus `GET /v0/post/{author}/{id}`, cited as `JEB_APP_URL/post/{author}/{id}`). Local `synonym-articles-*` entries are `enabled: false`. Bounded websites are `kind: http-site` (same-host crawl, robots.txt, `max_pages`). `JEB_SOURCES_SKIP_LOCAL=1` skips remaining local sources even when the path exists. Citations in replies use `JEB_APP_URL` (default `https://pubky.app`), never raw `pubky://` URIs.

## License

[MIT](LICENSE)
