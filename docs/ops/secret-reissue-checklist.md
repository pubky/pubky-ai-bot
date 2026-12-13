# Secret Re-issue Checklist

Rules that apply to every row:

1. Secret values move exclusively through the target platform's secret store.
   Never put a secret value in chat, email, an issue, a PR, a commit, a log
   line, or a screenshot.
2. Re-issue every credential that can be re-issued (access tokens, API keys,
   database passwords); copy only the production publisher identity key.
3. Each row is executed by its owner; the verifier confirms by runtime
   behaviour (health check, database probe, or functional smoke), never by
   reading the secret value back.
4. Revoke old credentials only after the production cutover is accepted and the
   7-day rollback window has closed.

Owners by handle: `SpontaneousOverthrow` (target infrastructure),
`BitcoinErrorLog` (current operator, repository, key custody), `infin1t3`
(Pubky App and upstream integration).

| # | Name | Consumed by | Action | Owner | Verifier / proof |
|---|---|---|---|---|---|
| 1 | Jeb database role (`jeb_app`) and `DATABASE_URL` | `jeb` (`--role all`: ingest, reason, publish children) | Run `ops/sql/bootstrap-jeb.sql` to create a dedicated non-superuser owner role and pre-create `vector` (`>= 0.8`) and `pg_trgm`. Set `DATABASE_URL` on Jeb only | `SpontaneousOverthrow` | `scripts/ops/preflight-handoff.sh` Jeb DB checks pass (`rolsuper=f`, `vector >= 0.8`, `migrations` head = 123, `held_publishes=0`, `pending_collection_updates=0`) |
| 2 | `pubchi_migrator` role and migrator `DATABASE_URL` | `pubchi-migrate` (one-shot) | Run `ops/sql/bootstrap-pubchi-init.sql` so `pubchi_migrator` owns the dedicated Pubchi database; set `DATABASE_URL` on the migrator only | `SpontaneousOverthrow` | Migrator exits 0 with `"role":"pubchi-migrate","mode":"migration"`; preflight migrator checks pass (head = 2) |
| 3 | `pubchi_runtime` role and runtime `DATABASE_URL` | `pubchi` | After migration, run `ops/sql/bootstrap-pubchi-grants.sql` (`scout_queries` `SELECT/INSERT/DELETE`, `pubchi_nonces` `SELECT/INSERT/DELETE`, `pubchi_budget_day` `SELECT/INSERT/UPDATE`, `token_usage` `INSERT`, sequences `USAGE`, no `CREATE` on `public`, no Jeb tables) | `SpontaneousOverthrow` | `scripts/ops/preflight-handoff.sh` Pubchi runtime DB checks pass; `/healthz` reports `database:true, migrations:true` |
| 4 | `JEB_MODEL_API_KEY` | `jeb`, `pubchi` (and staging twins) | Issue new Moonshot API key(s) in the billing account (separate keys for Jeb and Pubchi recommended for cost attribution); revoke old key after rollback window | Account holder | `/healthz` `model_routing.lastAnsweredModel` populates after a staging ask; Jeb answers a staging mention |
| 5 | `PUBCHI_KNOWLEDGE_TOKEN` | `jeb` (knowledge endpoint), `pubchi` (client) | Generate 32+ random bytes; set the identical value on Jeb and Pubchi; always start or restart Jeb before Pubchi | `SpontaneousOverthrow` | Preflight knowledge probe returns HTTP 200 (`audience:"public"`, chunks >= 1) and HTTP 401 for an invalid bearer; `normal-ask` returns knowledge citations |
| 6 | `ADMIN_TOKEN` | `jeb` loopback admin listener (active only when `JEB_ADMIN_PORT` is explicitly set) | Generate new random bearer token; store for authorized operators. Note `listenAdmin` unconditionally binds `127.0.0.1` | `SpontaneousOverthrow` | If `JEB_ADMIN_PORT` is enabled, loopback `POST http://127.0.0.1:$JEB_ADMIN_PORT/admin/switch/...` returns 200 with bearer and 401/404 without |
| 7 | `JEB_GITHUB_TOKEN` | standalone `drafts` CLI/job only (strictly excluded from `jeb` runtime/publisher, `ingest`, `reason`, and `pubchi`; `--role publish` refuses to boot if set) | Issue a fine-grained read-only public-repo token for the drafts job only, or omit until the drafts CLI is needed | `BitcoinErrorLog` | `npm run drafts` evidence fetch succeeds on drafts job; preflight confirms variable absent from Jeb and Pubchi runtime envs |
| 8 | `JEB_SIGNUP_TOKEN` | None (single-use token spent at account creation) | Do not copy; omit unless provisioning a brand-new bot account | n/a | Variable absent |
| 9 | `PUBKY_BOT_SECRET_KEY_HEX` + `JEB_BOT_PK` (production) | `jeb` publish child only | **Copy, never rotate.** Holder enters it directly into the target secret store with workload-only read access where supported. Publisher boot verifies derived pubky matches `JEB_BOT_PK` and fails fast on mismatch. Legacy Jeb must be stopped before starting the new publisher | `BitcoinErrorLog` enters; `SpontaneousOverthrow` grants write access | Publisher boots cleanly (`verified_bot_pk: true`), publish `/healthz` reports `publisher_auth: "ok"`, and post-cutover mention gets exactly one reply |
| 10 | Staging publisher key (`jeb-staging`) | Staging Jeb publish child only | Copy existing staging key or mint a new one with `npm run keygen` (re-minting is fine for staging) | `BitcoinErrorLog` | Staging Jeb boot log confirms chosen `JEB_BOT_PK` |
| 11 | PostgreSQL server admin credentials | Bootstrap and backup/restore only (never injected into runtime containers) | Held by the platform operator for `ops/sql/` bootstrap, extensions, and `pg_restore` | `SpontaneousOverthrow` | Runtime `DATABASE_URL` roles confirmed non-superuser by preflight |

## After acceptance (order matters)

1. Confirm legacy Jeb and Pubchi services are stopped (not yet deleted during
   the 7-day rollback window).
2. Revoke the old Moonshot API key(s) once the rollback window closes.
3. Do not rotate the production publisher identity (`PUBKY_BOT_SECRET_KEY_HEX`).
4. Export final archival `pg_dump -Fc` backups of the legacy databases to the
   platform archive, then decommission the legacy project and record the date.
