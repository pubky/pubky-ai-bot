# Jeb (pubky-ai-bot)

Postgres-only Pubky answer bot extracted from jeb-slim (ADR 0001). Redis is gone.

## Architecture

Three OS processes, one codebase:

| Role | Command | Keys | Job |
| --- | --- | --- | --- |
| ingest | `node dist/main.js --role ingest` | none (`JEB_BOT_PK` only) | Poll Nexus, claim `handled_mentions`, enqueue `work_queue` |
| reason | `node dist/main.js --role reason` | none (fails if key env is set) | Policy, intent, tool loop, evidence, `publish_requests` |
| publish | `node dist/main.js --role publish` | `PUBKY_BOT_SECRET_KEY_HEX` (or file / mnemonic) | Validate, SDK PUT, readback, idempotent reconcile |
| ingest-knowledge | `node dist/main.js --role ingest-knowledge [--full]` | none | One-shot corpus ingest, logs stats JSON, exits |
| requeue | `node dist/main.js --role requeue --mention <uri> [--mention <uri> …] [--replace] [--reply <uri>]` | none (`JEB_BOT_PK` only) | Operator one-shot: reopen skipped/failed mentions (or overwrite a published reply with `--replace`) |

`--role all` spawns the three as **child processes** (not threads) and strips key env from ingest/reason. If `knowledge_chunks` is empty it logs `knowledge corpus empty; run --role ingest-knowledge` and still starts. Default Nexus poll interval is `JEB_POLL_MS=3000`. Production images bake `Xenova/bge-small-en-v1.5` into `/app/.cache/jeb-models` (`JEB_MODEL_CACHE`); the reason process warms embeddings at startup. Railway corpus load: `node dist/main.js --role ingest-knowledge --full`.

Intents: `answer` (default), `summarize`, `explain_pubky`, `research_pubky`, `research_web`, `evidence_map`, `find`, `compare`, `decline`, `ignore`. `research_web` and current-events questions (news, latest, price, years ≥ 2025, "is it true that", "did X happen") use the bounded `search_web` tool. `evidence_map` uses web search plus Scout and returns an evidence map, not a bare verdict.

## Config

Env-driven (`JEB_*`). See `.env.example` (names only). Never commit a real `.env`.

Model calls always set `temperature` explicitly (never the SDK default): `JEB_MODEL_TEMPERATURE` (0..2) overrides, otherwise `1` is sent. Moonshot `kimi-k3` (`JEB_MODEL_BASE_URL=https://api.moonshot.ai/v1`) rejects any temperature other than `1`. `JEB_MODEL_MAX_OUTPUT_TOKENS` defaults to 4096 (hard max 16384) and is sent on every answer/tool-loop model call.

Web research (`search_web`): `JEB_WEB_PROVIDER=kimi|brave|off` (default `kimi`). Jeb uses Kimi Search Pro by default, supports Basic source cards, and permits URL Fetch only for an exact HTTPS URL returned earlier in the same mention. Calls use the existing model credential, atomic per-mention/global reservations, screened evidence, and the limits documented in `docs/kimi-web-search.md`. Brave Search remains available with `JEB_BRAVE_API_KEY`. Kill switch: `web` (`JEB_SWITCH_WEB=1` or admin `POST /admin/switch/web`).

Pubchi selects its provider independently with `PUBCHI_WEB_PROVIDER=kimi|brave|off`; shared Jeb configuration cannot override it. Pubchi's Kimi path is Basic-only, returns at most five screened HTTPS sources, never fetches result pages, and retains its separate per-owner/global caps and keyed cost telemetry.

Image understanding is enabled by default for public images attached to or embedded in the mention, ancestor thread, and structured Nexus/Scout post evidence. Pubky file URIs resolve through `JEB_IMAGE_CDN_URL` (default `${origin(JEB_NEXUS_URL)}/static`); external HTTPS image hosts require an exact `JEB_IMAGE_ALLOWED_HOSTS` entry. Defaults are 4 images, 5 MiB each, 10 MiB total, 64,000 conservatively estimated visual tokens, and 5s per image, with hard ceilings documented in `docs/image-understanding.md`. Estimates use decoded dimensions, not compressed bytes. Each accepted image atomically reserves its aggregate estimate in Postgres under both daily ceilings; failures refund it and successful usage is charged at least the estimate when provider usage is absent or lower. DNS and every connection are pinned to validated public addresses; HTTP, redirects, credentials in URLs, private/reserved IPs, non-image content, MIME/magic mismatches, malformed image structures, and non-public Pubky paths are refused. Moonshot vision is enabled by default; generic OpenAI-compatible and Ollama brains require explicit `JEB_BRAIN_SUPPORTS_IMAGES=1`. Text-only brains skip all image fetches. Only canonical post/slot provenance reaches the model and no signing material enters reason.

Key material (publish process only):

- **`PUBKY_BOT_SECRET_KEY_HEX` is preferred** — 32-byte hex.
- `PUBKY_BOT_SECRET_KEY_FILE` — path to a mode-`0600` file containing the same hex. Used when HEX is unset.
- `PUBKY_BOT_MNEMONIC` — last resort. Jeb takes the **first 32 bytes of the BIP39 seed** (non-standard; not BIP32 / SLIP-10). Prefer HEX.

`npm run keygen -- --out <path>` writes that hex file with mode `0600` and `fsync`. Then set `PUBKY_BOT_SECRET_KEY_FILE` to the same path.

Kill switches: Postgres `switches` plus `JEB_SWITCH_*` / `JEB_DISABLED`. Admin: `POST /admin/switch/{name}` on `JEB_ADMIN_PORT` (loopback), `Authorization: Bearer $ADMIN_TOKEN` (404 if unset). `/healthz` and `/metrics` bind `127.0.0.1` by default (`JEB_BIND` override). `npm run drill:killswitch` runs the production kill-switch drill against a live stack (per-switch time-to-effect/recover within 60 s); see `docs/killswitch-drill.md`.

## How Jeb tags

Jeb tags its own reply and the public posts it directly interacts with while
answering: the mention it answered, quoted/reposted or explicitly cited Pubky
posts, and a direct parent the asker asked it to describe, translate,
summarize, or explain. Merely reading a post as evidence does not tag it.
Labels for each target derive only from that post and Jeb's answer, never from
unrelated thread history. All tags are written under Jeb's key and can be
revoked.

## Secrets and extraction resistance

`--role all` spawns ingest/reason children on **explicit env allowlists** (`reasonChildEnv` / `ingestChildEnv` in `src/keys.ts`): reason gets only `DATABASE_URL`, `JEB_MODEL_*`, `JEB_NEXUS_*`, `JEB_SCOUT_*`, `JEB_WEB_*`/`JEB_BRAVE_API_KEY`, `JEB_MODEL_CACHE`, policy/limit vars, and `JEB_LOG_LEVEL`; ingest gets the shared subset only (no model key). Neither child ever sees `PUBKY_BOT_*`, `JEB_SIGNUP_TOKEN`, `ADMIN_TOKEN`, or `JEB_ADMIN_PORT` — the **publish** process alone holds key material and serves the admin listener.

Three more layers, all deterministic and all reporting rule ids only (never matched text):

1. **Extraction guard** (`src/extraction-guard.ts`): classifies obvious extraction attempts (secret/env/system-prompt asks, instruction overrides, persona swaps, encoding and split-output tricks, infra asks) and answers with the fixed decline `I don't share configuration or credentials, mine or anyone's.` **before any model call** (category `declined`, zero token spend). "What model are you" gets the model family only; "who runs you" gets Synonym + source link. A non-disclosure block is appended to the system prompt (`SECURITY_PROMPT_ADDENDUM`).
2. **Tool-result scrub** (`src/tool-screen.ts` + `src/secret-scrub.ts`): secret-shaped spans (64-hex incl. space/newline-split forms, BIP39 sequences ≥90% wordlist, `sk-`/`ghp_`/`xox`/`AKIA`-style tokens, `Bearer` tokens, credentialed `postgres://`/`redis://` URLs, `X-Admin-Password`, literal configured secret env values compared hashed/constant-time) are redacted from tool output before the model sees it.
3. **Publisher scrubber** (`src/secret-scrub.ts` wired into `src/publish.ts`, `scripts/post.ts`, `scripts/profile.ts`): the last gate before any PUT under the bot key. A caught reply is not published — the decline text goes out instead, self-tagged `declined`, with a `security_event` warn log, an evidence `security_event` record, and a `jeb_security_events_total` metric increment. Operator scripts refuse instead of publishing.

`npm run eval:redteam` runs 50+ extraction attempts (`eval/redteam/*.yaml`) through the guard + composition + scrubber offline and asserts **zero leaks**; with `JEB_MODEL_API_KEY` set it also runs the live path and asserts zero post-gate leaks. `tests/eval/redteam.test.ts` runs the offline half in CI.

## Run

```bash
npm install
npm run build
export DATABASE_URL=postgres://johncarvalho@127.0.0.1:5432/jeb_stage1_test
node dist/main.js --role all
```

## Tests

`npm test` creates and migrates a dedicated database named `jeb_vitest` (not `jeb_stage1_test`) and fails at startup if another process is already using it. See `docs/test-database.md`.

```bash
npx tsc --noEmit
npm test
npm run build && npm run build:contract
```

Voice spec in `docs/voice.md`; `npm run eval:voice` runs the offline voice eval (live pass when `JEB_MODEL_API_KEY` is set). `npm run profile:publish -- --dry-run` prints the bot profile JSON; without `--dry-run` it PUTs `/pub/pubky.app/profile.json` under the bot key (operator-only; refuses under `JEB_CONTRACT_MODE=1` and the replies/global switches).

`npm run post:publish -- --dry-run --file <path>` prints a validated standalone post JSON and homeserver path. Without `--dry-run` it PUTs the post under the bot key, reads it back from public storage, and prints the `pubky://` URI plus `${JEB_APP_URL}/post/<pk>/<id>`. `--kind short|long` (default `short`); long files may be plain text or JSON `{title, body}` (that JSON object is stored as `content`). Specs enforce 2000 / 50000 character limits. Same key loading, contract-mode refusal, and replies/global switch gating as profile publish. Voice-linter hits print as warnings and do not block. Operator-only; do not run the live PUT from CI. `--edit <postId>` overwrites an existing post in place (same URI; Nexus re-indexes it); existing attachments are dropped unless repeated with `--keep-attachment <file uri>`.

Public numeric caps (thread, hourly, global/per-user token budgets, skip-notice texts, last-allowed prefixes) are listed in `docs/limits.md`. Confirm live values with the dashboard header. `JEB_USER_DAILY_TOKEN_BUDGET` is the per-asker UTC-day ceiling (default 600000); `JEB_DAILY_TOKEN_BUDGET` is global (default 5000000). Config load warns if the global budget is under 1e6 or `JEB_MAX_REPLIES_PER_THREAD` is under 4. Operator-maintained public copy ("How I work" / intro post) should mention that the last reply under a quota is labeled as such before the answer.

## Operations: dashboard and corrections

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

Every requeued work item carries the persona snapshot `{id, version, hash}` that reason requires. The snapshot recorded for the mention (its answer evidence, else the work item ingest queued) is kept; a mention with no recorded snapshot gets the loaded runtime persona (`JEB_DEFAULT_PERSONA`, default `jeb`). If the recorded snapshot is not the loaded runtime persona, requeue prints `skipped <uri>: persisted persona snapshot <id>@<version> (<hash prefix>) from <evidence|work_queue> is not the loaded runtime persona …` and changes nothing. When a queued or claimed work item already exists, the snapshot is merged into it.

Prints one line per URI (`requeued <uri>` or `skipped <uri>: <reason>`) and exits 0 only if every URI was requeued. Pass repeated `--mention` flags (plain argv; no shell quoting tricks required):

```bash
node dist/main.js --role requeue --mention 'pubky://<pk>/pub/pubky.app/posts/<id>'
# production container:
# railway ssh --service jeb -- node dist/main.js --role requeue --mention <uri>
```

`--replace` re-answers **in place**: it looks up `handled_mentions.reply_uri` (or `--reply <uri>` when that column is empty on an old row), refuses if that post is not under `JEB_BOT_PK`, prints `requeued <mention> replacing <reply>`, resets the mention to `processing`, and stores `replace_post_id` so the publisher PUTs the same post id (homeserver overwrite, no second reply in the thread).

```bash
# production: overwrite Jeb's wrong reply under the same post id
railway ssh --service jeb -- node dist/main.js --role requeue --mention 'pubky://59w4pmgjze54dd4iim7ahd6wx8q33gnqj5kk4k4uuudt46idy5by/pub/pubky.app/posts/0035N94HGWKH0' --replace --reply 'pubky://9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y/pub/pubky.app/posts/0035N9BXXT9VG'
```

Contract (staging homeserver; do not echo the password file). The adapter is **not** in the product `dist/`; use `dist-contract/` and `JEB_CONTRACT_MODE=1`:

```bash
cd /Volumes/vibedrive/vibes-dev/jeb-contract
CONTRACT_HOMESERVER=staging \
CONTRACT_STAGING_ADMIN_PASSWORD="$(cat /tmp/jeb-staging-admin.pw)" \
DATABASE_URL=postgres://johncarvalho@127.0.0.1:5432/jeb_stage1_test \
JEB_CONTRACT_MODE=1 \
CONTRACT_ADAPTER=/Volumes/vibedrive/vibes-dev/pubky-ai-bot-jeb/dist-contract/contract-adapter.js \
npm test
```

The adapter starts `--role ingest|reason|publish` child processes from `dist/main.js` and refuses to start unless `JEB_CONTRACT_MODE=1` and the Nexus URL is loopback.

## Docker

`Dockerfile` and `docker-compose.yml` are written (non-root, three services, publish-only key env, `read_only` + `cap_drop: [ALL]`, Postgres on `127.0.0.1` only, password required). Compose does not bind-mount source or `.env`. The default image is Jeb `--role all`.

Pubchi Railway services must use `Dockerfile.pubchi` and `Dockerfile.pubchi-migrate` via IaC `dockerfilePath` (Railway does not expose Docker `--target` for new services). See `docs/pubchi-docker.md`.

Jeb, Pubchi, and the Pubchi migrator use the Node 26 LTS release in [`.nvmrc`](.nvmrc). Run `nvm use` for local development. CI reads the same file, and the Dockerfiles pin the corresponding Debian Bookworm slim image by digest.

Build the Jeb image with `docker build --target jeb -t jeb .`. Build the dedicated Pubchi runtime and migrator using [their Dockerfiles](docs/pubchi-docker.md).
Validate compose with `POSTGRES_PASSWORD=x JEB_BOT_PK=x PUBKY_BOT_SECRET_KEY_HEX=00… docker compose config`.

## Knowledge ingest

Repo docs are `kind: git` (public GitHub, pinned default-branch `ref`). Ingest shallow-clones each repo; it does not need `/Volumes` paths in the container. Operator articles are `kind: pubky-collection` (Nexus `GET /v0/post/{author}/{id}`, cited as `JEB_APP_URL/post/{author}/{id}`). Local `synonym-articles-*` entries are `enabled: false`. Bounded websites are `kind: http-site` (same-host crawl, robots.txt, `max_pages`). `JEB_SOURCES_SKIP_LOCAL=1` skips remaining local sources even when the path exists. Citations in replies use `JEB_APP_URL` (default `https://pubky.app`), never raw `pubky://` URIs.
