# Secret Re-issue Checklist

For [Jeb-only staging](jeb-staging.md), use rows 1, 4, 10 and 11. Add
row 8 for first registration and row 6 only if enabling loopback admin.
Jeb searches its own database directly. Omit the Pubchi and Knowledge
credentials and checks in rows 2, 3, 5 and 12.

1. Secret values move exclusively through the target platform's secret store.
   Never put a secret value in chat, email, an issue, a PR, a commit, a log
   line, or a screenshot.
2. Re-issue access tokens, API keys and database passwords. Copy a publisher
   key only when transferring the corresponding identity and database.
3. Each row is executed by its owner; the verifier confirms by runtime
   behaviour (health check, database probe, or functional smoke), never by
   reading the secret value back.
4. Keep rollback material in secure custody for seven days. Remove the old
   deployment's access to the signing key at cutover, before the replacement
   gets access. Revoke superseded service credentials after acceptance and
   the rollback window.

## Staging identity

Choose one path before the first Jeb migration. Keep staging separate from
production.

- **New account.** In a checkout with development dependencies installed, run
  `npm run keygen -- --out <new-private-file>`. Choose an unused private path
  outside the repository because keygen overwrites existing files. Use the
  printed public key for `JEB_BOT_PK` and store the file contents as
  `PUBKY_BOT_SECRET_KEY_HEX`. Use a fresh staging database. To register the
  account at first unpaused startup, set the staging `JEB_HOMESERVER` and
  supply a single-use `JEB_SIGNUP_TOKEN`. Remove the token from the deployment
  after signup and verify sign-in without it.
- **Existing account.** Stop the old Jeb instance and any other writers.
  Disable automatic restarts and [detach signing access](#transfer-publisher-access)
  on the old host. Take the final backup and
  [restore the matching Jeb database](deployment-topology.md#data-migration-rules)
  before starting the new publisher. Keep the same public key, signing key,
  homeserver, Nexus URL and writer epoch. Omit `JEB_SIGNUP_TOKEN`.

## Transfer publisher access

A queue claim protects one database. After a restore, two databases can each
claim the same mention. For a handover or rollback, follow this order.

1. Confirm the operator can restore the same key from secure custody. Stop the
   source publisher and any signing jobs. Disable restarts, scheduled runs and
   automatic redeploys. Stop already running processes before removing access
   because they can retain an authenticated session.
2. Detach all signing inputs from the source, including secret references,
   environment values, file mounts and mnemonic fallbacks. Check restart
   policies, previous revisions and operator jobs. Record the stopped
   deployment ID and access removal without recording secret values.
3. Keep both publishers stopped during the database transfer. If access
   removal cannot be verified, halt the handover. Once the matching database
   is ready, grant only the destination publisher access to the same key.
   Verify the expected public identity and writer epoch before resuming.

Reverse the source and destination for rollback. Keep the inactive service
unable to sign throughout the rollback window.

## Credentials and verification

Confirm the proposed owners before handoff. The plan assigns infrastructure to
`SpontaneousOverthrow`, key custody to `BitcoinErrorLog` and App integration to
`infin1t3`.

| # | Name | Consumed by | Action | Owner | Verifier / proof |
|---|---|---|---|---|---|
| 1 | Jeb database owner (`jeb_app`) and runtime logins | `jeb-migrate`, Jeb maintenance and runtime roles | Run `ops/sql/bootstrap-jeb.sql` to create a dedicated non-superuser owner role and pre-create `vector` (`>= 0.8`) and `pg_trgm`. For [separate database roles](deployment-topology.md#separate-jeb-database-roles), supply the owner `DATABASE_URL` only to `jeb-migrate` and maintenance jobs. Provision the ingest, reason and publish logins independently | `SpontaneousOverthrow` | `scripts/ops/preflight-handoff.sh` Jeb DB checks pass (`rolsuper=f`, `vector >= 0.8`, `migrations` head equals the highest-numbered file in `apps/jeb/src/infrastructure/database/migrations/`, `held_publishes=0`, `pending_collection_updates=0`) |
| 2 | `pubchi_migrator` role and migrator `DATABASE_URL` | `pubchi-migrate` (one-shot) | Run `ops/sql/bootstrap-pubchi-init.sql` so `pubchi_migrator` owns the dedicated Pubchi database; set `DATABASE_URL` on the migrator only | `SpontaneousOverthrow` | Migrator exits 0 with `"role":"pubchi-migrate","mode":"migration"`; preflight migrator checks pass (head = 2) |
| 3 | `pubchi_runtime` role and runtime `DATABASE_URL` | `pubchi` | After migration, run `ops/sql/bootstrap-pubchi-grants.sql` (`scout_queries` `SELECT/INSERT/DELETE`, `pubchi_nonces` `SELECT/INSERT/DELETE`, `pubchi_budget_day` `SELECT/INSERT/UPDATE`, `token_usage` `INSERT`, sequences `USAGE`, no `CREATE` on `public`, no Jeb tables) | `SpontaneousOverthrow` | `scripts/ops/preflight-handoff.sh` Pubchi runtime DB checks pass; `/healthz` reports `database:true, migrations:true` |
| 4 | `JEB_MODEL_API_KEY` | `jeb`, `pubchi` (and staging twins) | Issue new Moonshot API key(s) in the billing account (separate keys for Jeb and Pubchi recommended for cost attribution); revoke old key after rollback window | Account holder | `/healthz` `model_routing.lastAnsweredModel` populates after a staging ask; Jeb answers a staging mention |
| 5 | `PUBCHI_KNOWLEDGE_TOKEN` | Knowledge and Pubchi runtime only, when enabled | Generate at least 32 random bytes per environment. Use the same bearer on the reader and client. Keep it off Jeb and the migrator | `SpontaneousOverthrow` | Private probe returns HTTP 200 with public chunks and HTTP 401 for an invalid bearer. Signed `normal-ask` returns a knowledge citation |
| 6 | `ADMIN_TOKEN` | `jeb` loopback admin listener (active only when `JEB_ADMIN_PORT` is explicitly set) | Generate new random bearer token; store for authorized operators. Note `listenAdmin` unconditionally binds `127.0.0.1` | `SpontaneousOverthrow` | If `JEB_ADMIN_PORT` is enabled, loopback `POST http://127.0.0.1:$JEB_ADMIN_PORT/admin/switch/...` returns 200 with bearer and 401/404 without |
| 7 | `JEB_GITHUB_TOKEN` | standalone `drafts` CLI/job only (excluded from Knowledge, Pubchi and all Jeb runtime roles. `--role publish` refuses to boot if set) | Issue a fine-grained read-only public-repo token for the drafts job only, or omit until the drafts CLI is needed | `BitcoinErrorLog` | `npm run drafts` evidence fetch succeeds on drafts job; preflight confirms the name is absent from Jeb, Knowledge and Pubchi inventories |
| 8 | `JEB_SIGNUP_TOKEN` | Jeb at first registration only | Obtain a single-use token from the staging homeserver operator for a new account. Remove after signup | `BitcoinErrorLog` | Publisher signs in after restart with token absent |
| 9 | `PUBKY_BOT_SECRET_KEY_HEX` + `JEB_BOT_PK` (production) | Jeb parent and publish child | **Copy, never rotate.** Use workload-only secret access where supported. Stop legacy Jeb and restore its matching database before starting the replacement | `BitcoinErrorLog` enters the key and `SpontaneousOverthrow` grants write access | Publisher verifies the key at boot, publish `/healthz` reports `publisher_auth: "ok"` and one test mention gets exactly one reply from that identity |
| 10 | `PUBKY_BOT_SECRET_KEY_HEX` + `JEB_BOT_PK` (staging) | Staging Jeb parent and publish child | Follow the [staging identity](#staging-identity) steps. Supply only the public key for knowledge import | `BitcoinErrorLog` | Publish `/healthz` reports `publisher_auth: "ok"` and `writer_epoch: "confirmed"`. Verify the reply author on staging Nexus |
| 11 | PostgreSQL server admin credentials | Bootstrap and backup/restore only (never injected into runtime containers) | Held by the platform operator for `ops/sql/` bootstrap, extensions, and `pg_restore` | `SpontaneousOverthrow` | Jeb and Pubchi preflight checks and Knowledge readiness verify non-superuser logins |
| 12 | `knowledge_reader` login and reader `DATABASE_URL` | Knowledge only, when enabled | Create a dedicated nonprivileged login per environment in the cluster hosting Jeb. After Jeb migrations or restore, run [the reader grants](../../ops/sql/bootstrap-knowledge-grants.sql) as an administrator in that Jeb database | `SpontaneousOverthrow` | New connection defaults to read-only. Knowledge `/readyz` returns 200 and the row 5 probes pass |

### Moving an existing private endpoint

Follow [Knowledge setup](knowledge.md) with the
[service template](../../ops/env/knowledge.env.example). Keep the old endpoint
available while provisioning the new reader against the existing Jeb database.
Probe the new private host using the new bearer. Update Pubchi’s URL and
bearer together, then verify a signed ask. If that fails, restore the previous
Pubchi URL and bearer while the old endpoint is available. Upgrade Jeb only
after Pubchi passes. Remove all old listener settings and the old bearer from
Jeb’s deployment configuration, retaining rollback material in the secret store.

The optional Compose `knowledge` profile maps `KNOWLEDGE_DATABASE_URL` to the reader’s
`DATABASE_URL`. Never substitute the Jeb owner URL. The default local model
needs no API key. If using a remote embedding provider, issue a dedicated
`JEB_EMBED_API_KEY` for the reader and verify retrieval against the same
embedding model used to index the corpus.

## After acceptance (order matters)

1. Keep replaced Jeb, Pubchi and Knowledge instances stopped throughout the
   seven-day rollback window. Keep signing access detached from the old host.
2. After the window closes, revoke the superseded Moonshot keys, retrieval
   bearer, embedding credentials and obsolete database logins. Check each
   current workload first to avoid revoking an active credential.
3. Do not rotate the production publisher identity (`PUBKY_BOT_SECRET_KEY_HEX`).
4. Export final archival `pg_dump -Fc` backups of the legacy databases to the
   platform archive, then decommission the legacy project and record the date.
