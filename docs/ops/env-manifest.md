# Environment Variable Manifest

For [Jeb-only staging](jeb-staging.md), use §1. Set
`JEB_KNOWLEDGE_ENDPOINT_ENABLED=0` and omit `JEB_KNOWLEDGE_PRIVATE_HOST` and
`PUBCHI_KNOWLEDGE_TOKEN`. Jeb still searches the corpus in its own database.
The templates below assume a joint deployment with private retrieval enabled.
Verify the example identities and endpoints and replace angle-bracket
placeholders before use. Supply secrets through the platform secret store.

- Jeb [staging](../../ops/env/jeb.staging.env.example) and [production](../../ops/env/jeb.prod.env.example)
- Pubchi [staging](../../ops/env/pubchi.staging.env.example), [production](../../ops/env/pubchi.prod.env.example) and [migrator](../../ops/env/pubchi-migrate.env.example)

By default, the optional `JEB_ENV_NAMES_FILE` check in `scripts/ops/preflight-handoff.sh`
requires `ADMIN_TOKEN`, `JEB_KNOWLEDGE_PRIVATE_HOST` and `PUBCHI_KNOWLEDGE_TOKEN`
even when their listeners are off. For standalone Jeb use
[`--jeb-only` when available](jeb-staging.md#check-readiness). If any of the
three names are intentionally absent and that option is unavailable, leave
`JEB_ENV_NAMES_FILE` unset, check the names manually and record the skip.

Legend for "On migration":

- **re-issue**: generate or obtain a new value in the target environment; never
  copy the old secret.
- **copy**: public and signing keys of the identity being transferred (see
  [infra-handoff.md](infra-handoff.md#6-publisher-key-custody)).
- **re-derive**: platform-dependent value (hostname, origin, proxy, port)
  derived from target topology.
- **template**: non-secret setting; copy the concrete value from the matching
  `ops/env/*.env.example` template (or use the documented code default).

## 1. Jeb (`--role all` / `Dockerfile`)

### Core identity, database, and endpoints

For an existing identity, stop the old instance and restore its matching
database before starting a replacement. For a fresh staging account, run
`npm run keygen -- --out <new-private-file>` outside the runtime image. Use a
new path outside the checkout. Set `JEB_BOT_PK` to the printed public key
before migrating the empty database. Follow the
[registration steps](secret-reissue-checklist.md#staging-identity).

| Name | Purpose | Secret | Default / prod template | On migration |
|---|---|---|---|---|
| `PUBKY_BOT_SECRET_KEY_HEX` | 32-byte hex signing key for the `all` parent and `publish` child. Omit from `ingest-knowledge` and other keyless jobs | **yes (identity)** | Secret store | **copy** with matching database. Never rotate the production identity |
| `PUBKY_BOT_SECRET_KEY_FILE` | Alternative mode-`0600` hex key file path (unused when `HEX` is set) | **yes (identity)** | Unset | Omit in container deployments |
| `PUBKY_BOT_MNEMONIC` | Fallback BIP39 mnemonic (first 32 seed bytes; non-standard). Avoid in production | **yes (identity)** | Unset | Omit |
| `JEB_BOT_PK` | Public z32 key matching the signing key | no | `9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y` (prod); see staging template | **copy** with key |
| `DATABASE_URL` | Jeb PostgreSQL URL (`pgvector >= 0.8` + `pg_trgm` required) | **yes** | Secret store | **re-issue** as dedicated non-superuser `jeb_app` role (`ops/sql/bootstrap-jeb.sql`) |
| `JEB_DB_URL_INGEST`, `JEB_DB_URL_REASON` | Optional per-child least-privilege Postgres URLs (fallback to `DATABASE_URL`) | **yes** | Unset | Optional; omit unless using split Jeb DB roles |
| `JEB_SKIP_MIGRATIONS` | Set `1` only when Jeb migrations are executed externally before boot | no | Unset (`0`) | Template |
| `JEB_HOMESERVER` | Homeserver public key for signup. Existing accounts sign in through their published record | no | `8um71us3fyw6h8wbcxb5ar3rwusy1a6u49956ikzojg3gcwd1dty` (prod example) | Verify the staging or production homeserver |
| `JEB_SIGNUP_TOKEN` | Single-use homeserver signup token for first registration by the publisher | **yes** | Unset | Remove after registration. Omit for existing accounts |
| `JEB_WRITER_EPOCH` | Social format for Jeb's own writes. Match the account epoch on every writer and the weekly producer. | no | `v0` until the account is migrated, then `v1` | **verify** against the [migration checklist](../../README.md#recover-a-pending-publish-during-migration) |
| `JEB_NEXUS_URL` | Pubky Nexus HTTPS base URL | no | `https://nexus.pubky.app` (prod), `https://nexus.staging.pubky.app` (staging) | **template** |
| `JEB_NEXUS_TIMEOUT_MS` | Nexus HTTP request timeout (ms) | no | `10000` | **template** |
| `JEB_TESTNET` | `1` for local Pubky testnet only; `0` in staging/production | no | `0` | **template** |
| `JEB_APP_URL` | Public Pubky App origin used for citation links in replies | no | `https://pubky.app` | **template** |
| `JEB_CONTRACT_MODE` | Contract-test safety mode (`1` refuses operator profile/post scripts and requires loopback Nexus) | no | Unset | Keep unset in production/staging |
| `JEB_KNOWLEDGE_TEST_DATABASE_URL`, `JEB_EVAL_DATABASE_URL` | Local test/eval database URLs (never set in production containers) | local only | Unset | Omit |

### Network, ports, admin, and private knowledge endpoint

| Name | Purpose | Secret | Default / prod template | On migration |
|---|---|---|---|---|
| `JEB_BIND` | Bind address for `/readyz`, `/healthz` and `/metrics` across `ingest`/`reason`/`publish` | no | `127.0.0.1` default; `0.0.0.0` in prod template | **re-derive** to platform health probe model |
| `JEB_MAX_POLL_AGE_MS` | Maximum age of a successful ingest poll for readiness and handoff preflight | no | `30000` | Set the same positive integer for both if overriding the default |
| `JEB_PORT`, `JEB_HEALTH_PORT` | Base health/metrics port (`JEB_PORT` wins; `JEB_HEALTH_PORT` is fallback alias). **Jeb ignores `PORT`.** `--role all` binds `JEB_PORT` (ingest), `+1` (reason), `+2` (publish) | no | `8080` in prod/staging templates (code default unset) | **re-derive** explicitly |
| `JEB_ADMIN_PORT` | Optional HTTP admin listener port on `publish`. **No code default; unset disables the listener.** When set, `listenAdmin` unconditionally binds `127.0.0.1` regardless of `JEB_BIND` | no | Unset | Optional; leave unset unless loopback HTTP admin is needed |
| `ADMIN_TOKEN` | Bearer token for `POST /admin/switch/{name}` on the loopback admin listener | **yes** | Unset | **re-issue** only when enabling `JEB_ADMIN_PORT` |
| `JEB_LOG_LEVEL` | Pino log level | no | `info` | **template** |
| `JEB_KNOWLEDGE_ENDPOINT_ENABLED` | Enable Jeb's private HTTP retrieval endpoint for Pubchi | no | `1` in joint templates (code default `0`) | Set `0` for Jeb alone |
| `JEB_KNOWLEDGE_BIND`, `JEB_KNOWLEDGE_PORT` | Listen address and port for `/internal/knowledge/retrieve` | no | `::` / `8091` | **template** |
| `JEB_KNOWLEDGE_PRIVATE_HOST` | Required when `JEB_KNOWLEDGE_ENDPOINT_ENABLED=1`. Set the internal DNS hostname only, without a scheme, port or path | no | `<jeb-private-host>` | **re-derive** to target private DNS name |
| `PUBCHI_KNOWLEDGE_TOKEN` | Shared 32+ byte bearer token for private retrieval over HTTP | **yes** | Unset | When enabled, **re-issue** identically on Jeb and Pubchi. Restart Jeb first |

### Brain, models, embeddings, and budgets

| Name | Purpose | Secret | Default / prod template | On migration |
|---|---|---|---|---|
| `JEB_BRAIN` | Brain adapter: `moonshot`, `openai-compatible`, or `ollama` | no | `moonshot` | **template** |
| `JEB_MODEL_API_KEY` | Moonshot (or OpenAI-compatible) API key; also used by Kimi web search | **yes** | Secret store | **re-issue** |
| `JEB_MODEL`, `JEB_MODEL_BASE_URL`, `JEB_MODEL_FALLBACK`, `JEB_MODEL_FALLBACK_AFTER_MS`, `JEB_MODEL_TIMEOUT_MS` | Primary model (`kimi-k3.1-pro`), base URL (`https://api.moonshot.ai/v1`), fallback model (`kimi-k3`), fallback timeout (`60000`), request timeout (`60000` prod / `30000` staging) | no | See `ops/env/jeb.*.env.example` | **template** |
| `JEB_MODEL_MAX_OUTPUT_TOKENS`, `JEB_MODEL_TEMPERATURE`, `JEB_MODEL_DELAY_MS`, `JEB_CANNED_REPLY` | Output token cap (`4096`, max `16384`), explicit temperature (default `1`; Moonshot `kimi-k3` requires `1`), test delay (`0`), canned test reply (unset) | no | Code defaults | **template** |
| `JEB_BRAIN_SUPPORTS_IMAGES`, `JEB_BRAIN_EGRESS_DANGEROUS` | Vision opt-in for non-Moonshot brains; dangerous egress allowlist override (keep unset) | no | Unset | Keep unset |
| `JEB_DAILY_TOKEN_BUDGET`, `JEB_USER_DAILY_TOKEN_BUDGET`, `JEB_MODEL_PRICE_PER_MTOK_IN`, `JEB_MODEL_PRICE_PER_MTOK_OUT` | Global and per-user daily token ceilings (`5000000` / `600000` prod; `500000` / `100000` staging) and USD/1M list prices (`0.6` / `2.5`) | no | See `ops/env/jeb.*.env.example` | **template** |
| `JEB_MODEL_CACHE`, `JEB_MODEL_LOCAL_ONLY`, `JEB_EMBED_PROVIDER`, `JEB_EMBED_DTYPE`, `JEB_EMBED_MODEL`, `JEB_EMBED_BASE_URL` | Local embedding cache baked into `Dockerfile` (`/app/.cache/jeb-models`, `JEB_MODEL_LOCAL_ONLY=1`, `q8`) or optional remote embedder settings | no | Baked in `Dockerfile` | **template** |
| `JEB_EMBED_API_KEY` | Optional API key when `JEB_EMBED_PROVIDER` uses a remote embedding endpoint | **yes** | Unset | Omit for local embeddings |

### Policy, polling, queues, personas, and kill switches

| Name | Purpose | Secret | Default / prod template | On migration |
|---|---|---|---|---|
| `JEB_MAX_REPLIES_PER_THREAD`, `JEB_MAX_TURNS_PER_USER_PER_THREAD`, `JEB_MAX_PER_USER_PER_HOUR`, `JEB_MAX_AGE_MINUTES` | Thread and rate caps (`12`, `6`, `5` prod / `3` staging, `30`) | no | See `ops/env/jeb.*.env.example` | **template** |
| `JEB_POLL_MS`, `JEB_ANSWER_BUDGET_MS`, `JEB_REPLY_DEADLINE_MS`, `JEB_REASON_CONCURRENCY`, `JEB_TOOL_MAX_STEPS` | Poll interval (`3000`), answer budget (`180000`), reply deadline (`240000`), reason concurrency (`2`), tool steps (`4`) | no | Code defaults | **template** |
| `JEB_MAX_PUBLISH_ATTEMPTS`, `JEB_PUBLISH_STALE_MS`, `JEB_WORK_MAX_ATTEMPTS`, `JEB_WORK_STALE_MS` | Queue retry and lease reap windows (`5`, `120000`, `3`, `270000`) | no | Code defaults | **template** |
| `JEB_BLOCKLIST`, `JEB_KNOWN_BOTS`, `JEB_SELF_TAGS`, `JEB_SCRUB_DISABLED_RULES` | Comma-separated blocked/bot pubkeys, category self-tagging (`1`), emergency scrubber rule valve (keep unset) | no | Code defaults | **template** |
| `JEB_PERSONA_REPOSITORY_ROOT`, `JEB_PERSONA_MANIFEST_DIR`, `JEB_ENABLED_PERSONAS`, `JEB_DEFAULT_PERSONA` | Persona bundle config (defaults to bundled `personas/` and `jeb`) | no | Code defaults | **template** |
| `JEB_DISABLED`, `JEB_SWITCH_GLOBAL`, `JEB_SWITCH_CONSUMPTION`, `JEB_SWITCH_GENERATION`, `JEB_SWITCH_REPLIES`, `JEB_SWITCH_SCOUT`, `JEB_SWITCH_FEED`, `JEB_SWITCH_WEB`, `JEB_SWITCH_PROACTIVE`, `JEB_SWITCH_WEEKLY`, `JEB_SWITCH_WEEKLY_SCHEDULE`, `JEB_SWITCH_COLLECTIONS` | Env-level kill switches (`1` = forced on). Set `JEB_DISABLED=1` and `JEB_SWITCH_GLOBAL=1` during Stage B3 rehearsal; staging template enables conservative switches | no | `0` (prod); see staging template | **template** |
| `JEB_WEEKLY_ENABLED`, `JEB_WEEKLY_TZ`, `JEB_WEEKLY_TOKEN_CAP` | Weekly summary job (`1` prod / `0` staging, `Europe/London`, `400000`) | no | See templates | **template** |

### Scout, web research, images, knowledge ingest, NLQ, profile, and drafts

| Name | Purpose | Secret | Default / prod template | On migration |
|---|---|---|---|---|
| `JEB_SCOUT_URL`, `JEB_SCOUT_ENABLED`, `JEB_SCOUT_RAW_ENABLED`, `JEB_SCOUT_TIMEOUT_MS`, `JEB_SCOUT_LIMIT_MAX`, `JEB_SCOUT_PER_MENTION_CAP`, `JEB_SCOUT_DAILY_CEILING`, `JEB_SCOUT_RAW_PER_USER_DAILY`, `JEB_SCOUT_RAW_GLOBAL_DAILY`, `JEB_SCOUT_PROFILE_PROP_MAX`, `JEB_SCOUT_CLAIMANT_CAP`, `JEB_SCOUT_CANARY_ENABLED`, `JEB_SCOUT_CANARY_INTERVAL_MS`, `JEB_SCOUT_CANARY_UNKNOWN_THRESHOLD`, `JEB_SCOUT_MAX_QPS`, `JEB_SCOUT_SCHEMA_REFRESH_MS`, `JEB_SCOUT_BREAKER_FAILURES`, `JEB_SCOUT_BREAKER_WINDOW_MS`, `JEB_SCOUT_BREAKER_COOLDOWN_MS` | Nexus Scout endpoint (`https://nexus-scout.pubky.app`), switches (`JEB_SCOUT_ENABLED=1`, `JEB_SCOUT_RAW_ENABLED=0` on Jeb), caps, canary, schema refresh, and circuit breaker thresholds | no | See `ops/env/jeb.*.env.example` and `.env.example` | **template** |
| `JEB_WEB_PROVIDER`, `JEB_WEB_TIMEOUT_MS`, `JEB_WEB_PER_MENTION_CAP`, `JEB_WEB_DAILY_CEILING`, `JEB_WEB_ALLOWED_AUTHORITIES`, `JEB_WEB_PREFERRED_DOMAINS`, `JEB_WEB_FETCH_MAX_CHARS`, `JEB_WEB_PRICE_BASIC_USD`, `JEB_WEB_PRICE_PRO_USD`, `JEB_WEB_PRICE_FETCH_USD` | Jeb web research provider (`kimi`), caps, authority filter (`S,A,B`), preferred domains, fetch limit (`12000`), and list prices | no | See `ops/env/jeb.*.env.example` | **template** |
| `JEB_BRAVE_API_KEY` | Brave Search key (unused when `JEB_WEB_PROVIDER=kimi`) | **yes** | Unset | Omit unless switching to Brave |
| `JEB_IMAGE_ENABLED`, `JEB_IMAGE_MAX_COUNT`, `JEB_IMAGE_MAX_BYTES`, `JEB_IMAGE_TOTAL_MAX_BYTES`, `JEB_IMAGE_MAX_ESTIMATED_TOKENS`, `JEB_IMAGE_TIMEOUT_MS`, `JEB_IMAGE_CDN_URL`, `JEB_IMAGE_ALLOWED_HOSTS` | Multimodal image fetch limits and allowlist (`1`, `4`, `5242880`, `10485760`, `64000`, `5000`, CDN defaults to `origin(JEB_NEXUS_URL)/static`) | no | Code defaults | **template** |
| `JEB_SOURCES_YAML`, `JEB_SOURCES_SKIP_LOCAL`, `JEB_COLLECTION_MAX_ITEMS` | Knowledge manifest path override, skip `kind:local` entries, collection item cap (`50`) | no | Code defaults | **template** |
| `JEB_NLQ_PORT`, `JEB_NLQ_BIND`, `JEB_NLQ_BIND_DANGEROUS`, `JEB_NLQ_DAILY_QUERIES` | Standalone `--role nlq` process settings (not used in `--role all`) | no | `3014`, `127.0.0.1`, unset, `200` | Omit unless running `--role nlq` |
| `JEB_NLQ_TOKEN` | Shared secret for standalone `--role nlq` | **yes** | Unset | Omit unless running `--role nlq` |
| `JEB_SOURCE_URL`, `JEB_HOW_I_WORK_POST_URI`, `JEB_POLICY_URL` | Profile links for `scripts/profile.ts`. Name, bio and status come from the loaded persona. Legacy `JEB_PROFILE_NAME`, `JEB_PROFILE_BIO` and `JEB_PROFILE_STATUS` have no effect here. | no | See `.env.example` | **template** |
| `JEB_DRAFTS_ENABLED`, `JEB_PROACTIVE_MAX_PER_DAY`, `JEB_DRAFT_WINDOW_DAYS`, `JEB_DRAFT_WHAT_CHANGED_ENABLED`, `JEB_DRAFT_THREAD_WORTH_READING_ENABLED`, `JEB_DRAFT_THE_DISAGREEMENT_ENABLED`, `JEB_DRAFT_NEW_CONNECTION_ENABLED`, `JEB_DRAFT_PUBKY_EXPLAINED_ENABLED`, `JEB_DRAFT_RELEASE_RADAR_ENABLED` | Proactive draft generator toggles and lookback window (all disabled by default) | no | `0` / `1` / `7` | **template** |
| `JEB_GITHUB_TOKEN` | Read-only public-repo GitHub token scoped exclusively to the standalone `drafts` CLI/job (strictly excluded from `ingest`, `reason`, `publish`, and Jeb runtime containers; `--role publish` refuses to start if set) | **yes** | Unset on Jeb runtime/publisher | **re-issue** on drafts job only, or omit |

## 2. Pubchi runtime (`--role pubchi` / `Dockerfile.pubchi`)

| Name | Purpose | Secret | Default / prod template | On migration |
|---|---|---|---|---|
| `DATABASE_URL` | Least-privilege `pubchi_runtime` PostgreSQL URL (dedicated Pubchi DB; never Jeb's DB) | **yes** | Secret store | **re-issue** (`ops/sql/bootstrap-pubchi-init.sql` + `bootstrap-pubchi-grants.sql`) |
| `JEB_BRAIN` | **Required at boot** by `assertPubchiProductionConfig` (`moonshot`, `openai-compatible`, or `ollama`) | no | `moonshot` | **template** |
| `JEB_MODEL_API_KEY` | Moonshot key for hosted brain and Pubchi Kimi web search (required unless `JEB_BRAIN=ollama`) | **yes** | Secret store | **re-issue** |
| `JEB_MODEL`, `JEB_MODEL_BASE_URL`, `PUBCHI_MODEL_FALLBACK`, `PUBCHI_MODEL_FALLBACK_AFTER_MS` | `--role pubchi` pins primary model `PHASE0_BRAIN.model_id` (`kimi-k3.1-pro`) with fallback `kimi-k3` after `15000` ms (`PUBCHI_MODEL_FALLBACK=off` disables fallback); `JEB_MODEL_BASE_URL` required only for `openai-compatible` | no | See `ops/env/pubchi.*.env.example` | **template** |
| `PUBCHI_SELF_HOSTED_BRAIN_API_KEY` | Optional API key for self-hosted brain endpoints | **yes** | Unset | Omit for hosted Moonshot |
| `JEB_NEXUS_URL`, `JEB_SCOUT_URL`, `JEB_SCOUT_RAW_ENABLED`, `JEB_TESTNET` | Required HTTPS Nexus/Scout URLs (`JEB_SCOUT_RAW_ENABLED=1` on Pubchi) | no | See `ops/env/pubchi.*.env.example` | **template** |
| `PORT`, `PUBCHI_PORT`, `PUBCHI_BIND`, `PUBCHI_BIND_DANGEROUS`, `PUBCHI_TRUST_PROXY` | `PUBCHI_PORT` overrides platform-injected `PORT` (default `3015`). Non-loopback `PUBCHI_BIND=0.0.0.0` requires `PUBCHI_BIND_DANGEROUS=1`. Set `PUBCHI_TRUST_PROXY=1` only behind a trusted proxy | no | `0.0.0.0`, `1`, `1` (leave `PUBCHI_PORT` unset when platform injects `PORT`) | **re-derive** to target proxy/port |
| `PUBCHI_AUDIENCE_ORIGINS`, `PUBCHI_ALLOW_LOOPBACK_AUDIENCE` | **Required** comma-separated exact HTTPS origins of this Pubchi API (first is canonical). Keep `PUBCHI_ALLOW_LOOPBACK_AUDIENCE` unset in production/staging | no | `https://<pubchi-api-origin>` | **re-derive** (list new origin first, legacy second during transition) |
| `PUBCHI_ALLOWED_ORIGINS` | **Required** for public bind: comma-separated exact browser origins for CORS (never `*`) | no | `https://pubky.app,https://bots.pubky.app` | **template** (add any preview/new App origins) |
| `PUBCHI_V1_SUNSET`, `PUBCHI_DELEGATION_CAP_AT` | Optional ISO-8601 instants with explicit zone offset. The optional `PUBCHI_ENV_NAMES_FILE` preflight check requires both names | no | Unset in code. Templates include example dates | Confirm the [protocol cutover policy](../pubchi-railway.md) before using the dates |
| `PUBCHI_REQUIRE_DEVICE_SIGNER` | Optional device-signer enforcement | no | `0` | **template** |
| `PUBCHI_KNOWLEDGE_ENABLED`, `PUBCHI_KNOWLEDGE_URL`, `PUBCHI_KNOWLEDGE_PER_OWNER_DAY` | Private HTTP knowledge retrieval client (`1`, `http://<jeb-private-host>:8091/internal/knowledge/retrieve`, default `20`) | no | See `ops/env/pubchi.*.env.example` | **re-derive** `PUBCHI_KNOWLEDGE_URL` to target private host |
| `PUBCHI_KNOWLEDGE_TOKEN` | Shared 32+ byte bearer token matching Jeb's knowledge endpoint | **yes** | Secret store | **re-issue** identically with Jeb; restart Jeb first |
| `PUBCHI_DAILY_TOKEN_CEILING`, `PUBCHI_PER_REQUEST_TOKEN_CAP`, `PUBCHI_BODY_MAX_BYTES`, `PUBCHI_REQUEST_TIMEOUT_MS`, `PUBCHI_BUCKET_RATE_PER_SEC`, `PUBCHI_BUCKET_BURST`, `PUBCHI_PREAUTH_RPS`, `PUBCHI_PREAUTH_BURST`, `PUBCHI_PREAUTH_IP_RPS`, `PUBCHI_PREAUTH_IP_BURST` | Budgets and rate limits (`PUBCHI_DAILY_TOKEN_CEILING=1000000` in prod/staging templates vs `200000` code default; remaining vars use `.env.example` defaults) | no | See `ops/env/pubchi.*.env.example` | **template** |
| `PUBCHI_BASIS_V2`, `PUBCHI_FEED_PROPOSAL_V2`, `PUBCHI_PLANNER_ENABLED`, `PUBCHI_PLANNER_COHORT_PERCENT`, `PUBCHI_COMPOSED_CYPHER_ENABLED`, `PUBCHI_COMPOSED_CYPHER_COHORT_PERCENT` | Rollout feature flags (all enabled at `100`% in prod/staging templates) | no | `1` / `100` | **template** |
| `PUBCHI_COHORT_SALT`, `PUBCHI_LOG_HASH_KEY` | Optional cohort hashing salt (required only when a cohort percent is strictly between `0` and `100`) and optional log-hashing HMAC key | **yes** | Unset | Re-issue if partial cohorts or keyed log hashing are enabled |
| `PUBCHI_WEB_ENABLED`, `PUBCHI_WEB_PROVIDER`, `PUBCHI_WEB_PER_OWNER_DAY`, `PUBCHI_WEB_GLOBAL_DAY` | Search-only web action (`1`, `kimi`, `5`, `500`; independent from `JEB_WEB_PROVIDER`) | no | See `ops/env/pubchi.*.env.example` | **template** |

### Boot-forbidden variables on `--role pubchi` (all 14)

`assertPubchiProductionConfig` (`apps/pubchi/src/pubchi-production.ts`) and
`assertPubchiRuntimeDatabaseConfig` (`apps/pubchi/src/pubchi-database.ts`) refuse to start
if **any** of these 14 names is present (even empty):

`JEB_SKIP_MIGRATIONS`, `PUBKY_BOT_SECRET_KEY_HEX`, `PUBKY_BOT_SECRET_KEY_FILE`,
`PUBKY_BOT_MNEMONIC`, `JEB_SIGNUP_TOKEN`, `ADMIN_TOKEN`, `JEB_HOMESERVER`,
`JEB_GITHUB_TOKEN`, `GITHUB_TOKEN`, `GH_TOKEN`, `JEB_DB_URL_INGEST`,
`JEB_DB_URL_REASON`, `PUBCHI_RUNTIME_DATABASE_URL`,
`PUBCHI_MIGRATOR_DATABASE_URL`.

## 3. Pubchi migrator (`--role pubchi-migrate` / `Dockerfile.pubchi-migrate`)

| Name | Purpose | Secret | Default / template | On migration |
|---|---|---|---|---|
| `DATABASE_URL` | `pubchi_migrator` owner URL for the dedicated Pubchi database | **yes** | Secret store | **re-issue** (`ops/sql/bootstrap-pubchi-init.sql`) |

### Boot-forbidden variables on `--role pubchi-migrate` (all 18)

`assertPubchiMigrationConfig` (`apps/pubchi/src/pubchi-database.ts`) refuses to start if
**any** of these 18 names is present:

`PUBCHI_RUNTIME_DATABASE_URL`, `PUBCHI_MIGRATOR_DATABASE_URL`,
`JEB_DB_URL_INGEST`, `JEB_DB_URL_REASON`, `JEB_SKIP_MIGRATIONS`,
`PUBKY_BOT_SECRET_KEY_HEX`, `PUBKY_BOT_SECRET_KEY_FILE`, `PUBKY_BOT_MNEMONIC`,
`JEB_SIGNUP_TOKEN`, `ADMIN_TOKEN`, `JEB_HOMESERVER`, `JEB_GITHUB_TOKEN`,
`GITHUB_TOKEN`, `GH_TOKEN`, `JEB_MODEL_API_KEY`, `JEB_BRAVE_API_KEY`,
`PUBCHI_BIND`, `PUBCHI_PORT`.

## 4. Summary of secrets

| Secret | Set on | Disposition |
|---|---|---|
| `PUBKY_BOT_SECRET_KEY_HEX` (+ public `JEB_BOT_PK`) | Jeb, separate identity per environment | Copy with the matching database or register a fresh staging identity |
| `JEB_MODEL_API_KEY` | `jeb`, `pubchi`, `jeb-staging`, `pubchi-staging` | Re-issue (separate keys per service recommended) |
| `PUBCHI_KNOWLEDGE_TOKEN` | Jeb and Pubchi when private retrieval is enabled | Re-issue identically per environment. Restart Jeb before Pubchi |
| `ADMIN_TOKEN` | Jeb with loopback admin enabled | Re-issue |
| `JEB_GITHUB_TOKEN` | standalone `drafts` job only (never on `jeb` runtime/publisher or `pubchi`) | Re-issue on drafts job only, or omit |
| `JEB_SIGNUP_TOKEN` | Jeb publisher at first registration only | Remove after signup |
| `DATABASE_URL` | all services (distinct role per service) | Re-issue per role via `ops/sql/` |

Step-by-step ownership and verification live in
[secret-reissue-checklist.md](secret-reissue-checklist.md).
