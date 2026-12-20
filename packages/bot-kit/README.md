# Bot Kit runtime contracts

Applications read their own environment and pass settings to the shared tools. Each process sets its log level at startup. A process that screens text must register its live credential source with `registerScrubEnvironment` or supply `env` for each scan. Scanning fails closed without a source. Keyless processes also call `assertNoKeyMaterial` with their own environment.

Scout and web tools consult the application's switch callback for every call. Pubchi supplies its existing `pubchi:` owner prefix, C5 and composed-query limits, planner policy and log hash key. Jeb supplies NLQ listener and authentication settings. The NLQ-wide daily counter still counts only `nlq:` keys. Persistent owner keys use their own daily counter instead of an all-time per-mention limit.

## SQL ownership

Each application passes its own database pool and owns its migrations, privileges and rollout. Bot Kit creates no tables. Shared SQL changes must work against each applicable migration history independently.

| Bot Kit operation | Schema owner and migration |
| --- | --- |
| Read `kill_switch` and `switches` | Jeb `001_jeb_foundation` and Pubchi `001_pubchi_foundation`. Only callers with write privileges can set switches. |
| Record Scout queries, reserve and release calls, check daily budgets | Jeb `030_scout` and Pubchi `002_pubchi_scout_queries` own independent copies of the base `scout_queries` columns. Pubchi stores C5 and composed-query reservations in its own copy. |
| Attribute calls to a persona and check raw queries by author | Jeb extends its own Scout and web ledgers in migrations 110–114. Only Jeb supplies a persona or joins `handled_mentions` for author quotas. |
| Web search ledger and Scout canary | Jeb `060_web_queries` and `100_scout_canary`. Pubchi uses its own web budget implementation. |
| Corpus ingestion, retrieval and answer evidence | Jeb `020_knowledge` owns the current corpus tables. The Knowledge reader uses a read-only connection. Pubchi uses the HTTP client. |

[SQL contract tests](../../tests/integration/bot-kit/sql-contract.test.ts) migrate separate empty PostgreSQL databases and exercise both shared and application-specific paths. Run them with `npx vitest run tests/integration/bot-kit/sql-contract.test.ts` using the repository's test database setup.
