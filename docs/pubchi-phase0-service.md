# Pubchi Phase 0 service

Read-only hosted Pubchi. Two trust domains only: **Gateway/API** and **Reason/NLQ**. No scheduler, no publisher, no session broker, no bot key.

Run `npm run pubchi` at the repository root or use the runtime image's
default command. The local workspace entry point is `apps/pubchi/dist/pubchi-main.js`.
Follow the [database startup order](pubchi-docker.md#database-startup-order)
first. Only the migrator (`npm run pubchi-migrate`) applies Pubchi migrations. The runtime checks
the ledger and required tables before listening.

## Staging vs production

Both commands run [production configuration validation](../apps/pubchi/src/pubchi-production.ts)
even on loopback. Set `DATABASE_URL`, `JEB_BRAIN`, `PUBCHI_AUDIENCE_ORIGINS`
and both HTTPS upstream URLs explicitly. The shared Jeb defaults cannot satisfy
these checks. Use the [staging](../ops/env/pubchi.staging.env.example) or
[production](../ops/env/pubchi.prod.env.example) template for the intended environment.

| Dependency | Staging template | Production template |
| --- | --- | --- |
| Nexus (`JEB_NEXUS_URL`) | `https://nexus.staging.pubky.app` | `https://nexus.pubky.app` |
| Scout (`JEB_SCOUT_URL`) | `https://nexus-scout.pubky.app` | `https://nexus-scout.pubky.app` |

Pubchi uses Nexus Social v1 regardless of Jeb's writer setting. It resolves
public homeserver data with Pubky `publicStorage`. Omit `JEB_HOMESERVER` and
all [forbidden variables](pubchi-railway.md#variables-to-omit), even when empty.

## Endpoints

| Method | Path | Success | Notes |
| --- | --- | --- | --- |
| `GET` | `/healthz` or `/health` | HTTP 200 with `ok: true`, role, mode, readiness and model routing | HTTP 503 when unready. No pre-auth rate limit. |
| `POST` | `/v1/query` | `QueryResultV1` | `who-tagged-me` reads the verified owner's Nexus tags directly. |
| `POST` | `/v1/query` | `PubchiAnswerV1` or a feed proposal | `ask` can return a feed proposal directly. |
| `POST` | `/v1/feed` | `FeedProposalV1` or `FeedProposalV2` | `build-feed` generates a proposal for the App to validate and apply. |

Feed generation treats a feed as posts filtered by tags, reach, sort, layout, and
content. Requests for “people tagged X” are translated to posts tagged X, with
that clarification preserved in the proposal name. If the first model response
has a JSON or schema error, the service retries once. A second invalid output
can return `FEED_SPECS_INVALID`. V1 rejects unsupported likes and followers
reach with `FEED_UNSUPPORTED_LIKES` and `FEED_UNSUPPORTED_REACH` respectively.
Stage and cause appear in logs only.

### FeedProposalV2 catalog and mapping

| Flag | `/v1/feed` | `/v1/query` when `ask` returns a proposal |
| --- | --- | --- |
| `PUBCHI_FEED_PROPOSAL_V2` unset or `0` | V1 | V1 |
| `PUBCHI_FEED_PROPOSAL_V2=1` | V2 only with `proposal_version: 2` in the hashed body, otherwise V1 | V2 |

The request signature version is independent of the proposal version.
The App edits, validates and applies proposals. Pubchi never writes a feed.
Update mode is emitted only when the body contains both an App-loaded
`target_feed_id` and `current_feed`; the model cannot choose an identifier.

| Field | Values and limits |
| --- | --- |
| `name` | Required string, max 100 characters |
| `icon` | Required string, max 50 characters |
| `tags` | Optional; max 5 strings, each max 20 characters |
| `domain_tags` | Optional; max 5 strings, each max 20 characters |
| `reach` | `following`, `followers`, `friends`, `all`, `wot`, `me`; `wot` is two hops; `followers` is not authorable by this App |
| `sort` | `recent` or `popularity` (tags, reposts, and replies) |
| `layout` | `columns`, `wide`, `visual`, or `list` |
| `content` | `short`, `long`, `image`, `video`, `link`, `file`, `collection`, or `unknown`; omit for all content |

`mapping.status` is computed after model output: `exact` means all requested values
were represented; `adjusted` means a value was safely changed or a request was
ambiguous; `unsupported` means an unsupported request remains in the proposal.
`mapping.unmapped` preserves each unrepresented request with one of
`likes_unavailable`, `followers_not_authorable`, `unknown_content`, or `ambiguous`,
plus a suggestion. Likes use the exact capability copy: “Feeds can’t filter or sort
by likes because Pubky does not model likes. Closest options: Popularity
(tags/reposts/replies) or Recent.” A proposal containing `followers` reach or
`unknown` content is always flagged and must not be applied by the App.

### Query body

Send a JSON object with both `request` (the signed [request object](#request-v2))
and `body` (the exact value covered by `body_sha256`). A missing `body` returns
`SCHEMA_INVALID`. The gateway takes owner identity from the verified request
and enrollment. Client-supplied `body.asker` and `body.scope` cannot override it.

For `who-tagged-me`, Pubchi reads `GET /v1/user/<verified-owner>/tags` from Nexus
and maps each tagger to the owner's profile URI. This path is deterministic so a
natural-language planner cannot select unrelated Scout tools for a question with
a direct upstream answer. Nexus 404 is an honest empty result; upstream failures
return `UPSTREAM_UNAVAILABLE`.

For `purpose: "ask"`, the body is `{ "question": "..." }` with a trimmed question of 1–500
characters. Unless returning a feed proposal, the service responds with a strict
version-1 `pubchi-answer` containing a non-empty `summary`,
up to 50 evidence items, source URIs and the tool
trace summary. C3 `what did I miss` answers may additionally include `continuation`:
`since` is inclusive, `until` is exclusive and uses the server clock, `complete` reports
whether the source window was complete, and `skipped` counts deleted or unreadable events.
The field is absent for all other routes. Unsupported questions and refusals return HTTP 200 with an empty evidence
array and a plain-language summary. Routing covers graph-shaped requests with typed tools:
follower rankings use `rank_users(metric: followers)`, tag questions use
`get_tag_landscape` or `get_emerging_topics`, topic/thread questions use
`get_topic_brief` or `top_posts`, and follow recommendations, stale follows, paths, and
trust questions use their corresponding graph tools. The asker is supplied as the graph
scope for owner-relative requests.

C3 evidence items additionally carry the optional `section` value
`followed_posts`, `replies_to_you`, or `tags_on_you`. The service emits these values
only for C3 items, according to their source; all other answer routes omit the field.

### Conversational planner

Free-form planning is documented in [pubchi-intelligence-planner.md](pubchi-intelligence-planner.md).
Composed read-only Cypher safety, tenant injection, and daily cost controls are documented in
[pubchi-intelligence-composer.md](pubchi-intelligence-composer.md). Both capabilities remain
disabled by default behind `PUBCHI_PLANNER_ENABLED` and `PUBCHI_COMPOSED_CYPHER_ENABLED`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PUBCHI_PLANNER_ENABLED` | `0` | Enables conversational planning. |
| `PUBCHI_PLANNER_COHORT_PERCENT` | `100` when planner is enabled, otherwise `0` | Deterministic owner cohort percentage. |
| `PUBCHI_COMPOSED_CYPHER_ENABLED` | `0` | Enables composed read-only Cypher. |
| `PUBCHI_COMPOSED_CYPHER_COHORT_PERCENT` | `0` | Deterministic owner cohort percentage. |
| `PUBCHI_COHORT_SALT` | unset | Required when either cohort percentage is strictly between `0` and `100`; full-cohort rollouts do not hash owners. Never log it. |

For a partial cohort, take the first four bytes of `sha256(owner_pubky + PUBCHI_COHORT_SALT)`
as an unsigned big-endian integer. The owner is enrolled if its remainder modulo 100
is below the configured percentage. Roll out flags in order: flags off, planner
at 100%, then composer at 10%, 50%, and 100%. Out-of-cohort owners receive the
composer-disabled copy, and telemetry records only `cohort_planner` and
`cohort_composer` booleans.

Graph answers may include the optional strict `scope` field on `PubchiAnswerV1`.
It records the executed time window (`since_ms`, `until_ms`, bounded `label`, and
`source` of `explicit`, `default`, or `tool`), graph kind and optional hop count,
up to ten bounded filters, and whether the result is complete. A no-lookup
conversational answer uses `graph.kind: "none"` when scope is present; the service
does not infer scope from the question after execution.

Answers accept optional `basis` (`graph`, `knowledge`, `model`, `mixed` or `web`)
and up to eight HTTPS `citations`. Knowledge, web and model answers use
`scope.graph.kind = "none"`, while mixed answers may include graph evidence and its executed scope. Model-only
answers do not carry citations. The signed ask body may include a client-held
conversation window of up to eight alternating turns, 600 Unicode code points
per turn and 4,800 total. Invalid windows return `SCHEMA_INVALID`. The service
screens conversation text as untrusted input and keeps it only for the request.

#### C3 and C4 routes

C3 utterances include `what did I miss`, `catch me up`, and `anything new since yesterday`.
It reads followed-account posts, replies to the owner's posts, and tags on the owner or
owner's posts. Results are capped at 15 posts, 10 replies, and 10 tags, with an `and N
more` count. The window clamps to 30 days; future `since` clamps to `until`, which is
exclusive, and an omitted `since` means the previous 24 hours. Empty windows use a
deterministic no-evidence summary without a brain call. Partial pages or source failures
set `complete=false` while still returning HTTP 200 and the server-clock `until`, so the
App must not advance its cursor; unreadable rows are excluded and counted in `skipped`.

C4 accepts `summarize this thread <ref>`, `summarize <ref>`, and `what's this thread
about <ref>` for `pubky://` post URIs and `pubky.app`/`bots.pubky.app` post URLs. It
returns root-first evidence and asks the brain for the main claim, strongest reply, and
minority position when present. Invalid references are not routed.

#### Routing

Deterministic routes run first. For unmatched questions in the enabled cohort,
Pubchi uses the [conversational planner](pubchi-intelligence-planner.md).
Otherwise it can fall back to the legacy model planner described below.
The fallback receives a catalog rendered from the served tool definitions (purpose and
the live JSON argument schemas), excluding `query_graph` and any tool not registered on
the service. Its strict response is either
`{"tool":"<catalog name>","args":{},"confidence":0..1}` or `{"tool":null}`.
Zod validates the selected tool and rejects unknown tools, arguments, and enum values
before the existing parameterized execution path runs. Invalid JSON, timeout, and
unsupported selections return the honest no-route response. Telemetry records only
`route_source` (`regex`, `model`, or `none`) and the selected tool; question text is
not logged. The fallback adds roughly 1–3 seconds only when regex routing misses.

Graph summarization calls the brain only when screened evidence exists. Its JSON may be prose-wrapped or
fenced, but must contain only `{ "summary": string }`; summaries naming a Pubky absent from
the evidence are rejected. Deterministic summaries receive the same check and fall back
when rejected. If output is invalid, times out, or errors, Pubchi returns a
deterministic summary from the screened evidence. With no evidence, it names the lookup
that was attempted and suggests actionable rephrasings without claiming facts. The
`pubchi_ask` log records `summary_source` as `deterministic`, `deterministic_rejected`, `brain`,
`fallback_invalid_json`, `fallback_empty`, `fallback_brain_error`, `fallback_timeout`,
or `skipped_no_evidence`, or `no_route`. `summary_source` is telemetry only and is
not part of the frozen response schema. When no typed tool matches, the response
keeps an empty tool trace, settles one token, and names the supported graph lookups.
Structured homogeneous routes use deterministic summaries: `nexus_influencers` and
follower `rank_users` map to follower counts, tag-ranking `rank_users` maps to the
selected tag count, `tag_landscape` to tag claimant counts,
`recommend` to mutual-follower counts, `stale_follows` to inactive accounts,
and `top_posts` to authors and reply counts. Mixed or heterogeneous routes
continue to use the brain. The App should map `tool_trace_summary.tools` to evidence
labels as follows: planned `nexus_influencers` (trace `nexus_influencer`) and
follower `rank_users` (trace `rank_users`) → “Followers”; tag-received
`rank_users` (trace `rank_tags_recv`) → “Tags received”; tag-applied `rank_users`
(trace `rank_tags_apply`) → “Tags applied”; planned `get_tag_landscape` (trace
`tag_landscape`) → “Tagged by”; planned `recommend_follows` (trace `recommend`) →
“Claimants”;
`top_posts` → “Replies”; `stale_follows` → “Claimants”; and all other tools →
“Claimants”. Post evidence labels shown by the App use the format
`<author_name> — <excerpt> [<up to three tag labels>]` when the labels fit
within the evidence label cap; otherwise the labels are omitted. The excerpt
is whitespace-collapsed and screened post content.

Canonical App quick-question utterances:

| Route | Utterance |
| --- | --- |
| who-tagged-me | `Who tagged me?` |
| influencers | `Who are the most followed users on Pubky?` |
| rank_users (`tags_received`) | `Who has the most tags?` |
| rank_users (`tags_applied`) | `Who are the top taggers?` |
| top_posts | `What are the most active threads right now?` |
| emerging_topics | `What tags are trending this week?` |
| recommend_follows | `Who should I follow?` |
| stale_follows | `Which accounts I follow have gone quiet?` |
| get_what_changed | `What changed in my network this week?` |
| build-feed | `Build me a feed.` |

### Owner context

Owner context is stored privately at `/priv/app.pubchi/v1/context.json`, behind the owner's
homeserver access control. The App reads it with the user's session and delivers it inside a
signed request field defined by the version-2 request-object design. The keyless service is
stateless with respect to this context: it does not store or log the text. Telemetry records
only context lengths and a rejection reason.

The context shape is `{ about?: string, instructions?: string }`. `about` is capped at 1,500
characters and `instructions` at 1,000 characters. Secret-shaped values and Pubky identifiers
are rejected and dropped; imperative text is screened as untrusted input. The rendered block is
capped at 2,600 characters and is delimited with `<owner_context>` and `</owner_context>`.
System rules (evidence-only, no verdict words, no Pubkys absent from evidence, and a 1,200
character answer limit) take precedence over owner context, which takes precedence over
evidence. Owner context may steer interpretation, emphasis, language, and tone, but may not add
facts.

### Request v2

The strict signed V2 request object contains
`schema: "pubchi-request-object-v2"`, `version: 2`, normalized `audience`, `asker`,
optional `signer`, `bot`, `key_generation`, `purpose` (`ask`, `who-tagged-me` or `build-feed`),
`body_sha256`, `issued_at`, `expires_at`, `nonce`, optional signed `context`, and
`signature`. Canonical form is UTF-8 JSON with recursively sorted object keys, no whitespace,
and undefined fields omitted; the signature covers every unsigned field.

The gateway checks the request schema, timestamps, signature, body hash,
audience and route before any enrollment or delegation read. Both versions
allow `issued_at` up to 60 seconds ahead and a lifetime of up to 600 seconds.
V2 rejects `now > expires_at`. V1 rejects `now > expires_at + 60s`.

The gateway can fetch a device delegation in parallel with enrollment.
It checks the request bot and, for V2, the enrolled key generation when
available. It requires both enrollment and any device authorization before
consuming the nonce and reserving the owner and signer budgets.

`PUBCHI_AUDIENCE_ORIGINS` lists the API deployment origins. The first is
canonical and requests may name any listed origin. It is independent of
`PUBCHI_ALLOWED_ORIGINS`, which controls browser CORS.
The App derives `audience` from the origin of its configured Pubchi API URL.
At or after `PUBCHI_V1_SUNSET`, the gateway returns `VERSION_UNSUPPORTED`
for signed V1 requests. Both HTTP paths remain under `/v1/`.

Delegations created at or after `PUBCHI_DELEGATION_CAP_AT` are limited to
seven days. Earlier delegations may last up to 30 days and must expire by
`PUBCHI_DELEGATION_CAP_AT + 30 days`.

Scout mention keys are logged as HMAC pseudonyms, using `PUBCHI_LOG_HASH_KEY` when
configured. If unset, a random per-process key is used; pseudonyms are linkable only
within that key lifetime and are not a substitute for access control.

Query and feed errors contain only `{ "error": "<CODE>" }`. See the
[schema codes](../packages/pubchi-schemas/src/codes.ts) and
[HTTP status mapping](../apps/pubchi/src/codes.ts).

| Status | Typical codes |
| --- | --- |
| 400 | Schema or verification errors, including `AUDIENCE_MISMATCH` and `PURPOSE_UNSUPPORTED` |
| 403 | `UNAUTHORIZED`, including failed device authorization |
| 404 | `TENANT_NOT_ENROLLED` for root-signed requests |
| 429 | `BUDGET_EXCEEDED`, `RATE_LIMITED` |
| 503 | `UPSTREAM_UNAVAILABLE`, `BRAIN_UNAVAILABLE`, `FEED_DISABLED` |

### CORS

Browser callers (Pubky App on `http://localhost:3001`) need an explicit origin allowlist. Set `PUBCHI_ALLOWED_ORIGINS` to a comma-separated list of exact origins.

| Request | Allowlisted `Origin` | Unknown `Origin` or empty env |
| --- | --- | --- |
| `OPTIONS` preflight | `204` + `Access-Control-Allow-Origin: <that origin>`, `Vary: Origin`, `Access-Control-Allow-Methods: POST, OPTIONS`, `Access-Control-Allow-Headers: content-type, accept`, `Access-Control-Max-Age: 600` | `204` with **no** ACAO headers (browser blocks; this is not auth) |
| `POST` success or error | same `Access-Control-Allow-Origin` + `Vary: Origin` | no CORS headers; the handler still runs |

Never `*`. Never reflect an unknown origin. Never `Access-Control-Allow-Credentials`. An empty allowlist is permitted only on loopback and sends no CORS headers. App `fetch` sends `content-type` and `accept`.

## Trust domains

Present in Phase 0:

1. **Gateway/API** — bind, body cap, timeout, pre-auth rate limit, request-object verify, tenant resolve, token bucket, response codes. No session, no provider key in this module.
2. **Reason/NLQ** — Bot Kit NLQ uses the verified owner as `asker` and keys Scout budgets by `pubchi:<U>`. The deployment brain uses `PHASE0_BRAIN.model_id` (`kimi-k3.1-pro`) and ignores `JEB_MODEL`. For eligible errors (HTTP 408, 429, 5xx, overload, timeout or transport failure), a configured fallback retries once on the same provider. C6 drafts use the primary model only. Model requests refuse redirects.

Absent until later phases: scheduler, publisher, session broker, homeserver PUT,
`PUBKY_BOT_SECRET_KEY*`, and bot write credentials. Budgets remain keyed by owner,
not bot.

Tenant resolution uses public GETs through Pubky `publicStorage` (no session,
5 s timeout), keyed and cached by owner U:

The canonical, binding, config, and signer-delegation reads share one per-owner
fetch bucket: at most 24 homeserver GETs immediately, then 30 more per 60 seconds.
Thus a signed request that misses both caches is bounded by the remaining owner
budget, never by the attacker's supply of rotated signers.

1. Read `pubky://U/pub/app.pubchi/v1/bot.json` and derive canonical bot B and
   `key_generation`.
2. Require the signed request to name B. A different request bot is rejected
   before the binding and config reads. Device-signed requests receive
   `UNAUTHORIZED` for this mismatch.
3. Fetch `pubky://U/pub/app.pubchi/v1/bots/<B>.json` and
   `pubky://U/pub/app.pubchi/v1/config.json` in parallel.
4. Require an active binding with the same generation. A config 404 selects
   the read-only default. Other read or parse failures fail closed.
5. Compute the effective tier as the minimum of the configured preference,
   verified credential ceiling, active switches, and budget capability. The v1
   build ceiling is `assisted`, because the service holds no B credential.
   Configuring `autonomous` therefore logs
   `autonomous_tier_capped_at_assisted` and resolves as assisted.

For existing shared-bot enrollments only, a missing `bot.json` falls back to the
request-named `bots/<B>.json`. An active legacy binding resolves read-only and
logs `legacy_binding_without_bot_json` once per owner per cache window. A
present canonical `bot.json` never falls back; without `bot.json` there is no
canonical key-generation value to enforce, so legacy bindings remain coherent
and read-only rather than being rejected for missing metadata.

Both caches retain successes for 15 seconds after resolution, authoritative
misses for 3 seconds and upstream failures for 5 seconds. Allow up to 25 seconds
for a tenant change (two rounds of 5-second reads plus the cache) and 20 seconds
for a device revocation (one read plus the cache). The gateway rechecks owner,
bot, purpose and expiry on every delegation hit.

`config.brain` is served per tenant. A synonym-hosted Moonshot descriptor
(`execution = synonym-hosted`, `endpoint = null`) uses the deployment brain and
`JEB_MODEL_API_KEY`. A self-hosted descriptor (`execution = self-hosted` iff
`endpoint` is non-null) is constructed through the existing Brain adapters.
Tenant endpoints are exact loopback hosts only (`127.0.0.1`, `localhost`,
`::1`) on http or https. `api.moonshot.ai` is not a tenant host: an
`openai-compatible` descriptor pointing there is `BRAIN_FORBIDDEN` and never
receives `PUBCHI_SELF_HOSTED_BRAIN_API_KEY`. `JEB_BRAIN_EGRESS_DANGEROUS` applies
only to the deployment Moonshot adapter; it is not inherited onto tenant URLs.
A serving failure is `BRAIN_FORBIDDEN` (policy/descriptor) or
`BRAIN_UNAVAILABLE` (runtime/credentials) with no fallback to the deployment
brain. Hosted credentials are never forwarded to a self-hosted endpoint.

**Self-hosted trust model (v1).** `PUBCHI_SELF_HOSTED_BRAIN_API_KEY` is one
process-wide bearer for every `openai-compatible` tenant. It is attached only
after the descriptor is proven `provider_id=openai-compatible` and the URL
hostname is one of `127.0.0.1`, `localhost`, or `::1`. Ollama never receives
that key (dummy `"ollama"` only). Any TCP port on those three hosts is accepted:
the key is therefore visible to whatever is bound on the Pubchi host's loopback.
That is the ops-local / single-tenant contract, not a per-tenant secret.
Multi-tenant Synonym production should leave the variable unset unless the
operator is running a local brain on that same host. Remote user endpoints stay
unconnected (`docs/pubchi-design.md` L605–606). After WHATWG parse, decimal,
hex, and octal IPv4 that canonicalize to `127.0.0.1` are that host.
IPv4-mapped IPv6 (`::ffff:7f00:1`), unspecified (`0.0.0.0`, `[::]`), and
`localhost.` are refused. The shared key is never passed into `createBrain`
unless `provider_id` is `openai-compatible` and that loopback check passed.

All currently served purposes (`ask`, `who-tagged-me`, and `build-feed`) require
at least read-only. Assisted publication remains client-side after explicit
approval; no served v1 endpoint requires assisted server authority. The
purpose-to-endpoint and purpose-to-minimum-tier tables are exhaustive schema
constants, so a new served purpose must declare both.

[Migration 001](../apps/pubchi/src/infrastructure/database/pubchi-migrations/001_pubchi_foundation.sql)
creates `pubchi_nonces` and `pubchi_budget_day`. The gateway consumes each
nonce once per `(bot, asker)` across both versions. A sweeper runs every
minute and retains rows through the V1 expiry grace period.

For `ask` and `build-feed`, the gateway reserves the tier's input and output
allowances, subject to the per-request cap. `who-tagged-me` reserves one token.
Settlement returns unused tokens to the original UTC day even after midnight.
Device signers share the owner limit and also have a per-signer limit that
defaults to the owner's full daily ceiling.

## Environment

| Variable | Default | Role |
| --- | --- | --- |
| `PUBCHI_PORT` | `PORT`, then `3015` | Explicit port overrides the platform port. |
| `PUBCHI_BIND` | `127.0.0.1` | Loopback unless `PUBCHI_BIND_DANGEROUS=1` |
| `PUBCHI_BIND_DANGEROUS` | unset | Required for a non-loopback bind |
| `PUBCHI_MODEL_FALLBACK` | `kimi-k3` for Moonshot, otherwise unset | Same-provider fallback model. `off` disables it. Ignored when equal to the primary model. |
| `PUBCHI_MODEL_FALLBACK_AFTER_MS` | `15000` | First-response window before the fallback; clamped to half the fixed 30 s request wall clock. Not applied to C6 drafts. |
| `PUBCHI_DAILY_TOKEN_CEILING` | `200000` | Per-**owner** UTC-day tokens (`mention_key = pubchi:<U>`). The window is `date_trunc` in UTC, not the Postgres session timezone. |
| `PUBCHI_PER_REQUEST_TOKEN_CAP` | `10000` | Caps each reservation and charge. The default caps both the read-only allowance (8,000 input + 2,000 output) and assisted allowance (8,000 + 4,000) at 10,000. |
| `PUBCHI_BODY_MAX_BYTES` | `65536` | Request body cap |
| `PUBCHI_REQUEST_TIMEOUT_MS` | `30000` | Slowloris bound |
| `PUBCHI_BUCKET_RATE_PER_SEC` | `2` | Per-**owner** token bucket refill |
| `PUBCHI_BUCKET_BURST` | `10` | Per-**owner** burst |
| `PUBCHI_PREAUTH_RPS` | `20` | Global pre-auth bucket (before parse/verify) |
| `PUBCHI_PREAUTH_BURST` | `40` | Global pre-auth burst |
| `PUBCHI_PREAUTH_IP_RPS` | `5` | Per-remote-address pre-auth refill |
| `PUBCHI_PREAUTH_IP_BURST` | `10` | Per-remote-address burst |
| `PUBCHI_TRUST_PROXY` | unset | Honour `X-Forwarded-For` **only** when set to `1`. The service binds loopback and is expected behind a proxy. |
| `PUBCHI_AUDIENCE_ORIGINS` | — | **Required.** Comma-separated exact API deployment origins; first is canonical. The service's own API origins are listed here. HTTPS only, except loopback HTTP when `PUBCHI_ALLOW_LOOPBACK_AUDIENCE=1`; normalized and without paths, credentials, queries, fragments, or wildcards. |
| `PUBCHI_V1_SUNSET` | unset | **Optional.** ISO instant with an explicit zone; when set, v1 returns `VERSION_UNSUPPORTED` at or after this instant. |
| `PUBCHI_DELEGATION_CAP_AT` | unset | **Optional.** ISO instant with an explicit zone; when set, delegations created at or after this instant are capped at seven days for v1 and v2. |
| `PUBCHI_ALLOW_LOOPBACK_AUDIENCE` | unset | Optional, development only. Set to `1` to allow loopback HTTP audience origins; production API origins remain HTTPS. |
| `DATABASE_URL` | — | Use the restricted runtime Postgres URL for `npm run pubchi`. Give only `npm run pubchi-migrate` the owner URL. `JEB_DB_URL_REASON` is forbidden. |
| `JEB_BRAIN` | required | `moonshot`, `openai-compatible` or `ollama`. Hosted tenant descriptors naming `kimi-k3.1-pro` or `kimi-k3` use the deployment brain. Other hosted model IDs select a separate Moonshot adapter. |
| `JEB_MODEL_API_KEY` | unset | Required unless using Ollama. Kimi web search always requires it. |
| `JEB_MODEL_BASE_URL` | adapter default | Required for `openai-compatible`. Explicit values must use HTTPS and pass the adapter's egress checks. |
| `PUBCHI_REQUIRE_DEVICE_SIGNER` | `0` | Set to `1` to reject requests without a device signer. |
| `PUBCHI_SELF_HOSTED_BRAIN_API_KEY` | unset | Optional key for `provider_id=openai-compatible` self-hosted brains only, and only after the endpoint hostname is `127.0.0.1`, `localhost`, or `::1`. Never sent to Ollama, Moonshot, or any remote host. Never substituted with `JEB_MODEL_API_KEY`. Missing key → `BRAIN_UNAVAILABLE`. Shared across tenants in this process; see self-hosted trust model above. |
| `PUBCHI_PLANNER_ENABLED` | unset (`0`) | Enables the conversational planner. When off, ask keeps the existing deterministic/template and legacy model-routing behavior. |
| `PUBCHI_COMPOSED_CYPHER_ENABLED` | unset (`0`) | Enables composed read-only Cypher after planner validation and the owner/global daily budgets (60 per owner, 2,000 global). Cost denial returns a friendly answer and does not return HTTP 429. |
| `PUBCHI_FEED_PROPOSAL_V2` | `0` | Enables V2 proposals for ask and for direct feed requests that opt in. |
| `PUBCHI_BASIS_V2` | `0` | Set to `1` to emit `basis: "web"`. Otherwise the service maps it to `knowledge`. |
| `PUBCHI_KNOWLEDGE_ENABLED` | `0` | Set to `1` for [private retrieval](pubchi-railway.md#internal-knowledge-retrieval). Requires `PUBCHI_KNOWLEDGE_URL` and a shared `PUBCHI_KNOWLEDGE_TOKEN` of at least 32 bytes. |
| `PUBCHI_KNOWLEDGE_PER_OWNER_DAY` | `20` | Knowledge searches per owner per UTC day. |
| `PUBCHI_WEB_ENABLED` | unset (`0`) | Enables Pubchi's search-only web action. Disabled requests do not contact a provider. |
| `PUBCHI_WEB_PROVIDER` | `off` | Web provider (`kimi`, `brave`, or `off`). `kimi` reuses `JEB_MODEL_API_KEY` and is pinned to `https://api.moonshot.ai/v1/tools/search`. Brave requires `JEB_BRAVE_API_KEY`. Provider configuration is validated at boot. |
| `PUBCHI_WEB_PER_OWNER_DAY` | `5` | Maximum web searches for one owner per UTC day. |
| `PUBCHI_WEB_GLOBAL_DAY` | `500` | Maximum web searches across Pubchi per UTC day. |
| `JEB_SCOUT_URL` / `JEB_NEXUS_URL` | required | HTTPS URLs. Pubchi refreshes Scout's `/v1/schema` at startup unless Scout is paused. |
| `PUBCHI_ALLOWED_ORIGINS` | empty on loopback | Required for non-loopback binds. Use exact HTTPS browser origins, with HTTP allowed only for local development origins. |

## Web search

Pubchi's web action searches the provider selected by `PUBCHI_WEB_PROVIDER` for current facts and
returns at most five screened title, HTTPS URL, and snippet results. It never
fetches a result page, follows a user-supplied URL, opens a browser, or passes
result text into planning. Provider egress is pinned to `api.moonshot.ai` for
Kimi Web Search Basic and `api.search.brave.com` for Brave; redirects are
rejected. Kimi receives only the literal query, a maximum of five results,
`include_content: false`, and a 7-second provider timeout beneath a 7.5-second
HTTP timeout and the existing 8-second outer deadline. Pubchi never calls
Search Pro or URL Fetch. Pubchi records an estimated $0.002 for an HTTP 200 Kimi response with
non-empty results, including a billed response later rejected by strict parsing
or local screening. Brave retains its 2.5-second provider HTTP timeout beneath
the same 8-second outer deadline. `PUBCHI_WEB_PROVIDER` is authoritative for
this role and is never inherited from `JEB_WEB_PROVIDER`.

Web budget reservations use `scout_queries` with `tool = 'web_search'` and the
shared `pubchi:<owner>` key. Generic telemetry records only the provider, query
hash, result count, duration, cost, and keyed owner pseudonym. Billed Kimi cost
logs use the existing eight-character HMAC pseudonym; query text, result text,
raw owner identifiers, and credentials are never logged.

## Ops notes

Each process caps tenant entries at 4,096, delegations at 1,024 and
homeserver fetch buckets at 10,000 owners. The separate pre-auth IP and
owner request buckets have no eviction. Restarting clears in-memory limits.

## Latency

Requests that reach the query or feed handler emit a `pubchi_request_timing` log with monotonic millisecond stages:
`body_parse_schema`, `signature_verify`, `tenant_resolve`, `delegation_resolve`, `nonce_consume`,
`budget_reserve`, `handler`, handler sub-stages (`nexus_ms`, `nlq_ms`, `brain_ms` when applicable),
`response_serialize`, and `total`. The log also records tenant/delegation cache hit or miss without
including request text or owner identifiers. The response exposes the same names
through `Server-Timing` durations only on 2xx responses so the App can attribute
its visible request timer; the full breakdown and cache hit/miss remain
server-side only for failures.

The production observation was 3398 ms total for `who-tagged-me`; no per-stage log was available before
instrumentation, so the dominant service stage could not be named from that request. The in-process
happy-path harness after instrumentation measured 3 ms total with mocked verification, budget, and
Nexus dependencies; it is not a production comparison. A live public homeserver reader reused one
`Pubky` client for two consecutive reads: 591 ms then 185 ms (the second read benefits from warmed
resolution). The service already constructs this reader once per process, and the Scout schema is
refreshed periodically.

## Telemetry

Use `run_id` to correlate logs. Answer and query result envelopes include it.
Feed proposals and error bodies omit it. Owner telemetry uses `owner_hash`,
the first eight hexadecimal characters of the HMAC pseudonym. A homeserver
failure can include the owner's public identifier in `upstream_host`. Redact
that field before sharing logs.

- `pubchi_ask` reports model usage by stage in `cost_breakdown` and the
  requested charge in `budget_requested`. A deterministic answer can use
  zero model tokens and still incur the one-token minimum. Feed retries
  share the original ask deadline and count toward feed usage.
- `pubchi_planner_interrupted` distinguishes `completed_tokens` from
  `estimated_prompt_tokens` for calls that may have reached the provider.
  A late completion cannot trigger another charge.
- `pubchi_budget` and `pubchi_feed` report `budget_reserved`, `budget_requested`
  and `budget_settled`. The last field records the confirmed charge, capped
  at the reservation. A null value means settlement could not be confirmed.
  A single SQL statement releases owner and signer tokens together. Reservation
  handles belong to the issuing process and cannot be replayed after a restart.
  A lost database acknowledgement blocks further writes on that reservation.
  The daily balance may retain a hold until the next UTC day.
- `planner_outcome`: `attempt`, `tokens_prompt`, `tokens_completion`, `tokens`,
  and `estimated`; `estimated` is true when provider usage was unavailable and
  the bounded character estimator was used.
- `pubchi_feed` also includes provider `tokens_prompt` and `tokens_completion`
  with `estimated`.
- `pubchi_request_timing`: monotonic stage durations and cache hit/miss data.
- `pubchi non-2xx`: sanitized code/stage/status/cause, request correlation,
  and `owner_hash` after owner resolution; upstream host/status are included
  only when known.

The staging and production templates set `PUBCHI_DAILY_TOKEN_CEILING=1000000`.
The code default is `200000`.

## Proof commands

```bash
npm run build
npx vitest run apps/pubchi/src packages/pubchi-schemas/src packages/bot-kit/src/nlq tests/integration/bot-kit/nlq
```

Vitest needs a disposable PostgreSQL server with pgvector for the
[shared test database](test-database.md), even for the filtered tests above.
Keep deployment credentials out of the test environment.

Live smoke (parent): if `JEB_MODEL_API_KEY` is unset, mark live smoke **unverified**. Do not hunt for keys.

## What Phase 1 adds

Real bot enrollment and reciprocal ownership in App, portable public-state schemas and export/import. `config.brain` is served per tenant through the existing Brain adapters. Self-hosted endpoints are exact loopback (`127.0.0.1`, `localhost`, `::1`); Moonshot is hosted-only. Complete Brain negotiation/input/output schemas remain a later package. Still no hosted session in the default read-only path.
