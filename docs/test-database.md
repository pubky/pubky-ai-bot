# Test database

`npm test` / `vitest` use a dedicated Postgres database whose base name is **`jeb_vitest`**. By default, the suite appends a six-character stable hash of the worktree root, for example `jeb_vitest_a1b2c3`, so parallel worktrees do not share rows or connections. Vitest rewrites the suite database name and clears `JEB_DB_URL_REASON`, `JEB_DB_URL_INGEST`, `JEB_DB_URL_PUBLISH` and `JEB_SKIP_MIGRATIONS`. The original server and credentials still apply. Use a disposable test server and keep live database URLs out of the test environment.

With no database URL configured, tests connect to `127.0.0.1:5432` using the default PostgreSQL client role. Set `JEB_SUITE_DATABASE_URL` to override the host and credentials for the suite, or use `DATABASE_URL` as a fallback. Set `JEB_SUITE_DATABASE_SUFFIX` to an explicit suffix matching `[a-z0-9_]{1,16}` when a stable custom name is needed. Set it to the empty string to retain the legacy shared `jeb_vitest` name; this is the CI-compatible path unless CI opts into per-worktree names.

## Create and migrate

`tests/global-setup.ts` (wired from `vitest.config.ts`) creates the selected suite database if it is missing by connecting to the `postgres` maintenance database with the same credentials, applies the same migrations as `Store.migrate()`, then runs the collision guard. If Postgres is down or the role cannot connect, the suite **fails** with a start/install hint. Database-backed tests are not skipped.

## Parallel workers

Test files run in up to four workers. No two files may write to one database at the same time, so each worker uses its own:

| Database | Name for worker 1 | Contents |
| --- | --- | --- |
| Suite | `jeb_vitest_a1b2c3_w1` | A fresh copy of the migrated suite database for every test file |
| Knowledge | `jeb_knowledge_unit_a1b2c3_w1` | Copied once per run from `JEB_KNOWLEDGE_TEST_DATABASE_URL` if that database exists, otherwise empty. The knowledge files of one worker share it and clean up themselves |

Inside a test, `DATABASE_URL` and `JEB_KNOWLEDGE_TEST_DATABASE_URL` already name the worker's databases. Tests do not write to the shared ones. Teardown drops the copies and their `jeb_vitest_a1b2c3_template` source, and the next run replaces any that a crashed run left behind. Use `npx vitest run --maxWorkers=1` to rule out a problem between files.

`JEB_KNOWLEDGE_TEST_DATABASE_URL` is optional. Without it the knowledge copies are created on the suite's server. Set `JEB_EVAL_DATABASE_URL` to an existing database with the public evaluation corpus. If omitted, Vitest can reuse the original `DATABASE_URL` for evaluation when its name differs from the suite database, otherwise it selects `jeb_eval`. See [evaluation setup](evaluation.md#how-to-run) for a complete example.

## Collision guard

At every suite start the setup process fails if:

- another test run holds the lock for this suite database, for example a second run in the same worktree,
- another client backend is connected to the selected suite database,
- a copy it would drop has the name of a configured database, such as `JEB_EVAL_DATABASE_URL` or the knowledge source, or
- work tables already have rows (`handled_mentions`, `work_queue`, `publish_requests`, `evidence`, `token_usage`, `scout_queries`, `web_queries`, `corrections`)

Migration seed rows (`kill_switch`, `collection_rules`, `tracked_projects`) are expected and do not trip the guard.

The error names a stray bot (for example `--role reason` from a sibling worktree) or a crashed previous suite. That is the same class of concurrent writer that previously produced scattered assertion failures and was dismissed as row pollution. Kill the extra process or clear leftover rows, then re-run.

Live bots and local `node dist/main.js` keep using whatever `DATABASE_URL` you set (commonly `jeb_stage1_test`). Do not point them at any `jeb_vitest_*` database. CI can set `JEB_SUITE_DATABASE_SUFFIX=""` for the legacy `jeb_vitest` database; local worktrees use the default hash suffix for isolation.
