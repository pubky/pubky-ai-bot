# Secret Re-issue Checklist

For [Jeb-only staging](jeb-staging.md), use rows 1, 4, 10 and 11. Add
row 8 for first registration and row 6 only if enabling loopback admin.
Omit Pubchi credentials and checks, including row 5.

1. Secret values move exclusively through the target platform's secret store.
   Never put a secret value in chat, email, an issue, a PR, a commit, a log
   line, or a screenshot.
2. Re-issue access tokens, API keys and database passwords. Copy a publisher
   key only when transferring the corresponding identity and database.
3. Each row is executed by its owner; the verifier confirms by runtime
   behaviour (health check, database probe, or functional smoke), never by
   reading the secret value back.
4. Revoke old credentials only after the production cutover is accepted and the
   7-day rollback window has closed.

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
  Disable automatic restarts on the old host. Take the final backup and
  [restore the matching Jeb database](deployment-topology.md#data-migration-rules)
  before starting the new publisher. Keep the same public key, signing key,
  homeserver, Nexus URL and writer epoch. Omit `JEB_SIGNUP_TOKEN`.

## Credentials and verification

Confirm the proposed owners before handoff. The plan assigns infrastructure to
`SpontaneousOverthrow`, key custody to `BitcoinErrorLog` and App integration to
`infin1t3`.

| # | Name | Consumed by | Action | Owner | Verifier / proof |
|---|---|---|---|---|---|
| 1 | Jeb database role (`jeb_app`) and `DATABASE_URL` | `jeb` (`--role all`: ingest, reason, publish children) | Run `ops/sql/bootstrap-jeb.sql` to create a dedicated non-superuser owner role and pre-create `vector` (`>= 0.8`) and `pg_trgm`. Set `DATABASE_URL` on Jeb only | `SpontaneousOverthrow` | `scripts/ops/preflight-handoff.sh` Jeb DB checks pass (`rolsuper=f`, `vector >= 0.8`, `migrations` head = 124, `held_publishes=0`, `pending_collection_updates=0`) |
| 2 | `pubchi_migrator` role and migrator `DATABASE_URL` | `pubchi-migrate` (one-shot) | Run `ops/sql/bootstrap-pubchi-init.sql` so `pubchi_migrator` owns the dedicated Pubchi database; set `DATABASE_URL` on the migrator only | `SpontaneousOverthrow` | Migrator exits 0 with `"role":"pubchi-migrate","mode":"migration"`; preflight migrator checks pass (head = 2) |
| 3 | `pubchi_runtime` role and runtime `DATABASE_URL` | `pubchi` | After migration, run `ops/sql/bootstrap-pubchi-grants.sql` (`scout_queries` `SELECT/INSERT/DELETE`, `pubchi_nonces` `SELECT/INSERT/DELETE`, `pubchi_budget_day` `SELECT/INSERT/UPDATE`, `token_usage` `INSERT`, sequences `USAGE`, no `CREATE` on `public`, no Jeb tables) | `SpontaneousOverthrow` | `scripts/ops/preflight-handoff.sh` Pubchi runtime DB checks pass; `/healthz` reports `database:true, migrations:true` |
| 4 | `JEB_MODEL_API_KEY` | `jeb`, `pubchi` (and staging twins) | Issue new Moonshot API key(s) in the billing account (separate keys for Jeb and Pubchi recommended for cost attribution); revoke old key after rollback window | Account holder | `/healthz` `model_routing.lastAnsweredModel` populates after a staging ask; Jeb answers a staging mention |
| 5 | `PUBCHI_KNOWLEDGE_TOKEN` | `jeb` (knowledge endpoint), `pubchi` (client) | Generate 32+ random bytes; set the identical value on Jeb and Pubchi; always start or restart Jeb before Pubchi | `SpontaneousOverthrow` | Preflight knowledge probe returns HTTP 200 (`audience:"public"`, chunks >= 1) and HTTP 401 for an invalid bearer; `normal-ask` returns knowledge citations |
| 6 | `ADMIN_TOKEN` | `jeb` loopback admin listener (active only when `JEB_ADMIN_PORT` is explicitly set) | Generate new random bearer token; store for authorized operators. Note `listenAdmin` unconditionally binds `127.0.0.1` | `SpontaneousOverthrow` | If `JEB_ADMIN_PORT` is enabled, loopback `POST http://127.0.0.1:$JEB_ADMIN_PORT/admin/switch/...` returns 200 with bearer and 401/404 without |
| 7 | `JEB_GITHUB_TOKEN` | standalone `drafts` CLI/job only (strictly excluded from `jeb` runtime/publisher, `ingest`, `reason`, and `pubchi`; `--role publish` refuses to boot if set) | Issue a fine-grained read-only public-repo token for the drafts job only, or omit until the drafts CLI is needed | `BitcoinErrorLog` | `npm run drafts` evidence fetch succeeds on drafts job; preflight confirms variable absent from Jeb and Pubchi runtime envs |
| 8 | `JEB_SIGNUP_TOKEN` | Jeb at first registration only | Obtain a single-use token from the staging homeserver operator for a new account. Remove after signup | `BitcoinErrorLog` | Publisher signs in after restart with token absent |
| 9 | `PUBKY_BOT_SECRET_KEY_HEX` + `JEB_BOT_PK` (production) | Jeb parent and publish child | **Copy, never rotate.** Use workload-only secret access where supported. Stop legacy Jeb and restore its matching database before starting the replacement | `BitcoinErrorLog` enters the key and `SpontaneousOverthrow` grants write access | Publisher verifies the key at boot, publish `/healthz` reports `publisher_auth: "ok"` and one test mention gets exactly one reply from that identity |
| 10 | `PUBKY_BOT_SECRET_KEY_HEX` + `JEB_BOT_PK` (staging) | Staging Jeb parent and publish child | Follow the [staging identity](#staging-identity) steps. Supply only the public key for knowledge import | `BitcoinErrorLog` | Publish `/healthz` reports `publisher_auth: "ok"` and `writer_epoch: "confirmed"`. Verify the reply author on staging Nexus |
| 11 | PostgreSQL server admin credentials | Bootstrap and backup/restore only (never injected into runtime containers) | Held by the platform operator for `ops/sql/` bootstrap, extensions, and `pg_restore` | `SpontaneousOverthrow` | Runtime `DATABASE_URL` roles confirmed non-superuser by preflight |

## After acceptance (order matters)

1. Confirm legacy Jeb and Pubchi services are stopped (not yet deleted during
   the 7-day rollback window).
2. Revoke the old Moonshot API key(s) once the rollback window closes.
3. Do not rotate the production publisher identity (`PUBKY_BOT_SECRET_KEY_HEX`).
4. Export final archival `pg_dump -Fc` backups of the legacy databases to the
   platform archive, then decommission the legacy project and record the date.
