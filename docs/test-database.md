# Test database

`npm test` / `vitest` use a dedicated Postgres database whose base name is **`jeb_vitest`**. By default, the suite appends a six-character stable hash of the worktree root, for example `jeb_vitest_a1b2c3`, so parallel worktrees do not share rows or connections. Vitest rewrites the suite database name and clears `JEB_DB_URL_REASON`, `JEB_DB_URL_INGEST`, `JEB_DB_URL_PUBLISH` and `JEB_SKIP_MIGRATIONS`. The original server and credentials still apply. Use a disposable test server and keep live database URLs out of the test environment.

With no database URL configured, tests connect to `127.0.0.1:5432` using the default PostgreSQL client role. Set `JEB_SUITE_DATABASE_URL` to override the host and credentials for the suite, or use `DATABASE_URL` as a fallback. Set `JEB_SUITE_DATABASE_SUFFIX` to an explicit suffix matching `[a-z0-9_]{1,16}` when a stable custom name is needed. Set it to the empty string to retain the legacy shared `jeb_vitest` name; this is the CI-compatible path unless CI opts into per-worktree names.

## Create and migrate

`tests/global-setup.ts` (wired from `vitest.config.ts`) creates the selected suite database if it is missing by connecting to the `postgres` maintenance database with the same credentials, applies the same migrations as `Store.migrate()`, then runs the collision guard. If Postgres is down or the role cannot connect, the suite **fails** with a start/install hint. Database-backed tests are not skipped.

On normal teardown Vitest truncates the work tables listed below with `CASCADE`. It keeps the migration ledger and seed rows.

**Configure the other two databases separately.** The worktree suffix protects only the suite database. Set `JEB_KNOWLEDGE_TEST_DATABASE_URL` to an existing disposable database for knowledge tests, which truncate data. Give concurrent runs separate knowledge databases. Set `JEB_EVAL_DATABASE_URL` to an existing database with the public evaluation corpus. If omitted, Vitest can reuse the original `DATABASE_URL` for evaluation when its name differs from the suite database, otherwise it selects `jeb_eval`. See [evaluation setup](evaluation.md#how-to-run) for a complete example.

## Collision guard

At every suite start the setup process fails if:

- another client backend is connected to the selected suite database, or
- work tables already have rows (`handled_mentions`, `work_queue`, `publish_requests`, `evidence`, `token_usage`, `scout_queries`, `web_queries`, `corrections`)

Migration seed rows (`kill_switch`, `collection_rules`, `tracked_projects`) are expected and do not trip the guard.

The error names a stray bot (for example `--role reason` from a sibling worktree) or a crashed previous suite. That is the same class of concurrent writer that previously produced scattered assertion failures and was dismissed as row pollution. Kill the extra process or clear leftover rows, then re-run.

Live bots and local `node dist/main.js` keep using whatever `DATABASE_URL` you set (commonly `jeb_stage1_test`). Do not point them at any `jeb_vitest_*` database. CI can set `JEB_SUITE_DATABASE_SUFFIX=""` for the legacy `jeb_vitest` database; local worktrees use the default hash suffix for isolation.
