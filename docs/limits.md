# Jeb public limits

These defaults come from `apps/jeb/src/config.ts`. Check the running service's
environment and the reason startup log. `npm run dashboard` reads the
environment of the shell running the command. Jeb's
[persona budgets](personas-platform.md#persona-budgets) also apply to answer
calls. Increasing a fleet limit alone cannot raise a persona ceiling.
Config load warns below four replies per thread or one million daily tokens.

| Limit | Env | Default | What it does |
| --- | --- | --- | --- |
| Thread cap | `JEB_MAX_REPLIES_PER_THREAD` | 12 | Maximum Jeb replies (`published` or still `processing`) in one thread (`root_uri`). Further addressed turns are **skipped** (`skip_reason=thread_cap`) and get one public notice unless anti-spam suppresses it. |
| Per-user thread turns | `JEB_MAX_TURNS_PER_USER_PER_THREAD` | 6 | Uses the larger of the ancestor count and the number of published or processing turns for this asker and thread. Further turns hit `user_turn_cap`. |
| Per-user hourly cap | `JEB_MAX_PER_USER_PER_HOUR` | 5 | Checks published replies and admission events separately over the last hour. Either count can trigger `user_hourly_cap` before further answers are generated. |
| Daily token budget (global) | `JEB_DAILY_TOKEN_BUDGET` | 5_000_000 | UTC-day global token ceiling. The check adds a typical-answer estimate (p50 of `token_usage.total_tokens` over 7 days, fallback 20_000) before spending. Exceeding it **skips** (`budget`) with a notice. Mid-turn exhaustion still **publishes a fallback** (`fallback_reason=budget`). |
| Daily token budget (per user) | `JEB_USER_DAILY_TOKEN_BUDGET` | 600_000 | Same estimate-before-spend check, per asker public key. |
| Model input list price | `JEB_MODEL_PRICE_PER_MTOK_IN` | 0.6 | USD per 1M input tokens (Kimi K3 family list). Dashboard cost metrics and `docs/cost-bounds.md`. |
| Model output list price | `JEB_MODEL_PRICE_PER_MTOK_OUT` | 2.5 | USD per 1M output tokens (Kimi K3 family list). Unsplit `total_tokens` are costed at this output price. |
| Model step timeout | `JEB_MODEL_TIMEOUT_MS` | 30_000 | Per model-call abort. Timeout → **fallback** (`timeout`), not skip. |
| Model fallback | `JEB_MODEL_FALLBACK` / `JEB_MODEL_FALLBACK_AFTER_MS` | unset / 60_000 | Same-provider second model (same key and base URL). On 429/overloaded, 5xx, transport error, or no response within the window, the same request is retried once on it before the canned **fallback** applies. This covers answers, tag proposals, weekly classification and articles, and drafts. When the model layer has settled a failure (fallback tried, a 4xx other than 408/429, or a refused redirect), neither the final answer nor the whole answer is repeated. That holds without a fallback model too. Without one, 408, 429, 5xx and transport errors may get the second attempt. While a fallback is configured the per-step abort is `JEB_MODEL_TIMEOUT_MS` plus the window. The final answer gets two attempts that share the time left, and the second one goes straight to the fallback model. `/healthz` reports `modelRouting` (names and counters only); `/metrics` has `jeb_model_answers_total{model,role}` and `jeb_model_fallbacks_total{reason}`. |
| Model output cap | `JEB_MODEL_MAX_OUTPUT_TOKENS` | 4,096 | Provider-enforced maximum on every answer/tool-loop call; hard configuration maximum 16,384. This comfortably covers the existing 2,000-character reply limit. |
| Answer budget | `JEB_ANSWER_BUDGET_MS` | 180_000 | Overall reason-loop wall clock. Exhaustion composes from evidence or **fallback**. |
| Reply deadline | `JEB_REPLY_DEADLINE_MS` | 240_000 | The watchdog can queue a timeout fallback for an admitted mention. A held publish blocks a second reply. Paused writes can delay delivery. |
| Tool loop steps | `JEB_TOOL_MAX_STEPS` | 4 | Max model steps that may invoke tools in one answer. |
| Images per answer | `JEB_IMAGE_MAX_COUNT` | 4 | Maximum public mention/thread/tool-evidence images sent through the same budgeted model calls. `JEB_IMAGE_ENABLED=0` disables image fetching. |
| Bytes per image | `JEB_IMAGE_MAX_BYTES` | 5,242,880 | Enforced on `Content-Length` and the streamed body. |
| Image bytes per answer | `JEB_IMAGE_TOTAL_MAX_BYTES` | 10,485,760 | Combined streamed-byte ceiling across accepted images. |
| Estimated visual tokens per answer | `JEB_IMAGE_MAX_ESTIMATED_TOKENS` | 64,000 | Conservative decoded-dimension estimate (`1024 + ceil(width/512) × ceil(height/512) × 512`), hard maximum 500,000. Before every image-bearing provider call, Jeb atomically adds a complete-call hard bound (UTF-8 request bytes, visual estimate, fixed framing allowance, and bounded output) under both token ceilings. |
| Image fetch timeout | `JEB_IMAGE_TIMEOUT_MS` | 5,000 | Per-image timeout. Failures omit that optional image without exposing its URL or post body. |
| Poll interval | `JEB_POLL_MS` | 3_000 | Ingest Nexus poll period. |
| Mention age (first boot) | `JEB_MAX_AGE_MINUTES` | 30 | First-boot ingest drops older notifications. |
| Known bots | `JEB_KNOWN_BOTS` | empty | Public keys treated as automated repliers → **silent skip** `bot_author`. |
| Blocklist | `JEB_BLOCKLIST` | empty | Plus Postgres `blacklist` table → **silent skip** `blocklist`. |
| Weekly articles | `JEB_WEEKLY_ENABLED` | on (`0` disables) | Sunday community-feedback and Monday pubky-weekly autonomous articles. See `docs/weekly.md`. |
| Weekly timezone | `JEB_WEEKLY_TZ` | `Europe/London` | Local calendar for the 09:00 Sunday/Monday fire and ISO `week_key`. Invalid IANA names fail config load. |
| Weekly article token cap | `JEB_WEEKLY_TOKEN_CAP` | 400_000 | Live and scheduled classifiers share one allowance (`phase=feedback`) that resets each Monday at 00:00 in `JEB_WEEKLY_TZ`. Monday project sections share a separate allowance per issue (`phase=weekly`). Both count toward `JEB_DAILY_TOKEN_BUDGET`. |

## Skip vs fallback vs notice

**Silent skip** (`handled_mentions.status=skipped`, no publish request)
covers `blocklist`, `bot_author`, `unaddressed`, `bot_loop`, `self` and `optout`.
A confirmed missing source also skips publication (`post_deleted`).

**Notified skip** (`status=processing` until the publisher PUTs, then `published`; `skip_reason` preserved; exactly one `publish_requests` row, category `declined`, evidence `kind=policy_notice`, `fallback_reason` = the skip reason, tokens 0): `budget`, `user_hourly_cap`, `user_turn_cap`, `thread_cap`. A suppressed hit is `skipped` with `notice_suppressed=true` and no publish row.

**Anti-spam:** at most one notice per `(author, skip reason)` in a rolling 6 hours, and at most one notice per thread (`root_uri`) per skip reason. Further hits are silent skips with `notice_suppressed=true`. Suppression is a Postgres query on `evidence` + `handled_mentions`, not process memory. A `thread_cap` skip is also suppressed when a reply in that thread already stored `quota_notice=thread_cap` (the last-reply prefix already told the user).

Notice texts (voice-linted, no model call):

- `budget`: I've used my answer budget for today; it resets at 00:00 UTC. Mention me again after that.
- `user_hourly_cap`: I've answered you a few times this hour; I'll pick up again in a bit.
- `user_turn_cap`: That's my limit for one thread with one person. Start a new post if you want to keep going.
- `thread_cap`: This thread has hit my reply cap. Start a new post and I'll answer there.

**Last-allowed prefix:** when an accepted mention is the final one a quota still permits, Jeb prefixes the reply (model answer or fallback) with one sentence, then `Here's your answer:` on its own line. First matching rule wins; prefixes never stack. The prefix is applied outside the model text and counts toward the 2000-character short-post cap (the answer is trimmed, never the prefix). Evidence stores `quota_notice` = the rule id. Category tags are unchanged.

- `user_daily_budget`: This is my last reply to you today; my budget for you resets at 00:00 UTC (in about {h}h {m}m).
- `global_daily_budget`: This is my last reply for today; my budget resets at 00:00 UTC (in about {h}h {m}m).
- `user_hourly_cap`: This is my last reply to you this hour; I'll pick up again in about {m} minutes.
- `user_turn_cap`: This is my last reply to you in this thread; start a new post if you want to keep going.
- `thread_cap`: This is my last reply in this thread; start a new post and I'll answer there.

**Fallback** (`status=published` or still processing toward publish, `fallback_reason` on the mention): Jeb still posts a short deterministic reply (timeout, model error, tool unavailable, mid-turn budget). A last-allowed quota prefix is kept if policy already decided one. History of the mention is not rewritten later.

Fleet and persona switches pause work without changing numeric limits.
`weekly_schedule` lets the existing weekly queue drain. `weekly` also pauses
weekly PUTs. See the [weekly controls](weekly.md#pause-controls).
`collections` stops collection reconciliation, appends, rebuilds and PUTs.

## Tags

Open vocabulary. Jeb writes at most **5** public labels per post, including weekly articles. Series labels come first. Weekly articles retain all project labels locally for collection membership. Style: lowercase `[a-z0-9-]`, ≤ 3 hyphenated words, ≤ 32 characters (homeserver spec `tagLabelMaxLength` is the tighter cap, currently 20). Denied: person names/handles/pubky ids, slurs, secret-scrubber hits. Prefer an existing Nexus tag when it means the same thing. Jeb automatically tags its reply and each post it directly answers, quotes/reposts, explicitly cites, or is asked to describe/translate/summarize; background evidence is excluded. Labels derive only from that target post and Jeb's answer. Operator approval is required for any other artifact tag. All tags are attributable to Jeb's key. `--role tags revoke` applies to artifact tags.
`JEB_SELF_TAGS=0` pauses self-tag publication. `JEB_SWITCH_PROACTIVE=1`
pauses artifact tag publication. See [publishing](publishing.md#open-tag-vocabulary).

## User opt-out

Anyone can tell Jeb to stop, permanently, in public: mention Jeb with a first-person opt-out ("stop replying to me", "don't reply to me", "leave me alone", "unsubscribe", "mute me", "opt out", and close variants). Jeb replies once:

`Understood — I won't reply to you again. Mention me with 'you can reply to me again' to undo.`

Later mentions from that key are a **silent skip** (`skip_reason=optout`) — no notice, no model call, no policy-cap notice. Opt-out is stored in `user_optouts` until the same key opts back in ("you can reply to me again", "opt in", "unmute me"); that also gets one confirmation. Repeated opt-out/opt-in requests while already in that state do not get another confirmation.

Confirmations bypass policy caps by design (fixed text, zero model tokens, always a reply to the requester's own mention), but they are **one per actual state transition**: repeats while already in the target state are silent skips, so flapping cannot produce more than one confirm per change.

Opt-outs are public as an aggregate: the dashboard shows a **count**, and `--role optouts` prints the keys for the operator. Jeb never posts other people's pubkys as an opt-out list.

Questions about the mechanism for other people ("how do I stop Jeb replying to others?") are not treated as opt-out.


## Requeue and replace a reply

`--role requeue --mention <uri>` reopens a skipped or failed mention.
Add `--replace` to reuse Jeb's original reply ID. This overwrites the v0
object or adds a v1 revision. If the stored reply URI is missing, provide
`--reply <uri>` for a single mention. The reply must belong to Jeb. Both
forms preserve the recorded persona snapshot, default to the runtime
persona when none was recorded and refuse a mismatch before changing rows.

When a replacement hits a **notified policy skip** (budget, hourly, turn or
thread cap), the notice goes out as a separate reply. A blocklisted author
gets no notice. The original reply stays in place.

Opt-out and opt-in confirmations also use separate replies. Repeating a
request when the key is already in that state produces no new confirmation.
