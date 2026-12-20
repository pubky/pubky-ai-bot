# Weekly articles and feedback

Jeb can publish two weekly series without operator approval. The reason role
checks the schedule at startup and every minute, including under `--role all`.
The publisher sends queued articles separately. See [pause controls](#pause-controls)
to stop new issues or pause delivery.

## Schedule

Timezone: `JEB_WEEKLY_TZ` (default `Europe/London`). Fire hour: 09:00 local.

| Day | Series | Title | Week key |
| --- | --- | --- | --- |
| Sunday 09:00+ | `feedback` | Community feedback, week of \<Monday of that ISO week\> | ISO week containing that Sunday. Window: 7 days ending at Sunday 09:00 in `JEB_WEEKLY_TZ`. |
| Monday 09:00+ | `updates` | Pubky weekly, \<Monday of the previous ISO week\> | Previous ISO week, Monday 00:00 through the end of Sunday in `JEB_WEEKLY_TZ`. |

Catch-up: if the process was down at 09:00, the next tick on the **same weekday** after 09:00 still fires. Monday does not publish a missed Sunday. Idempotency is `(series, week_key)` in `weekly_posts` — never twice for the same week.

A compose/enqueue throw retries once after 2 seconds. A second failure latches `status=skipped` (no `post_uri`) so the week does not refire. Health `/healthz` exposes `lastSkippedWeekly` (latest unpublished skipped week per series) and `staleWeeklyQueued` (queued rows with no `post_uri` older than today's start).

Zero feedback rows → log and write `status=skipped`. No post.

The queue allocates a 13-character Crockford timestamp ID for
`replace_post_id`. Retries reuse that ID. The separate `mention_key`
uses a content hash to deduplicate requests. A `queued` week can already
have a `post_uri`. Check for `status=published` to confirm delivery.
Overlapping scheduler ticks are skipped and logged.

### Recover a skipped week

Use `--force` only for a `skipped` slot without a `post_uri`. It reclaims the
slot and runs the issue again. It cannot be combined with `--dry-run`.
This example retries the feedback issue for week 37 of 2026.

```
node dist/main.js --role weekly run --force feedback 2026-W37
```

### Recover legacy W36 post IDs

After deployment, set `JEB_BOT_PK` and use the operator-only recovery CLI
for malformed IDs from 2026-W36 only. Never delete homeserver
posts, weekly rows, publish rows, or repair this state with raw SQL.

```bash
node dist/main.js --recover-legacy-post-ids --series feedback --week 2026-W36 --dry-run
node dist/main.js --recover-legacy-post-ids --series feedback --week 2026-W36 --apply
node dist/main.js --recover-legacy-post-ids --series updates --week 2026-W36 --dry-run
node dist/main.js --recover-legacy-post-ids --series updates --week 2026-W36 --apply
```

Inspect the dry run before applying. Apply is idempotent. The publisher
performs the replacement PUT and records the actual URI on success.

## Feedback skill

On every mention the reason path processes (after ancestor assembly, never awaited on the answer), a cheap model call classifies the incoming post into zero or more of: `advice`, `complaint`, `feature_request`, `bug_report`, `praise`. Hits go in `feedback_items` (`source=classifier`). Failure is logged and ignored; the reply is unchanged.

Once an hour the same loop collects posts tagged `pubky-feedback`, `ask-pubky`, or `pubky-questions` from Nexus (last 8 days, skip Jeb). Those rows use `source=tag`. Nexus stream-by-tag only honours the first tag, so each label is queried separately.

`quote` is ≤280 characters and is run through tool-output screening plus the draft sanitizer plus instruction-phrase stripping before it is stored. Quoted text cannot carry instructions into the Monday/Sunday model or article body.

Live classification and Sunday catch-up share the `JEB_WEEKLY_TOKEN_CAP` allowance for `phase=feedback`. It resets at Monday 00:00 in `JEB_WEEKLY_TZ`. The time of the model call determines the week, including when an operator reruns an older issue.

## Sunday article

The Sunday issue groups eligible, previously unused feedback from the seven-day
window by kind. It excludes blocked or opted-out authors, deduplicates migrated
posts and omits posts that Nexus reports as deleted. Each entry includes a
short quote and, for valid post URIs, profile and post links.

"What Jeb changed this week" includes corrections recorded since the start of the window.

The long article carries `approved_by=weekly` and self-tags `community-feedback`
and `pubky-weekly`. The queue sets `included_in_post_uri` when the article URI
is available, which can be before publication.

## Monday article

Tracked projects live in `tracked_projects` (seeded: Pubky App, Pubky Ring, Pubky Core / homeserver, Pkarr, Nexus, Nexus Scout, Homegate, Paykit, Locks, Loopky, Hypercolor, Jeb, Pubky Bot Kit). `pubky_ids` for Jeb is the production key `9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y` (README / pubky-app-specs). Jeb's own posts are excluded as sources; mentions of and replies to that key count. No other official project social pubkys were verified in the knowledge base.

Candidates come from Nexus tag search, author streams (not Jeb's own), Scout `mentions_of` / Nexus notifications for project pubkys, and Scout `search_posts` when the scout switch is off. Each hit is fetched from the Nexus post endpoint and kept only if its timestamp (post-id Crockford µs, else `created_at`/`indexed_at`) is in the week window, content is not deleted, the author is not Jeb, and the post's tags, full body (whole-word name/alias), author, or mentioned pubkys actually name the project. A cheap relevance judgement then drops remaining mismatches before the summariser sees the full body (≤2,000 chars) plus tags/author/timestamp/counts. Bullets that say the source does not mention the project are dropped. Projects with nothing confirmed are one line: `No public updates this week: …`.

A capitalised name that co-occurs with pubky/homeserver/pkarr/pkdns at least 3 times from at least 2 authors, and is not a tracked alias, is inserted as `status=candidate` and listed under "New on the radar". Promote it with the projects CLI.

The Jeb section excludes posts already used in Sunday feedback and posts classified as feedback that are still waiting for a Sunday issue. Both public addresses of a migrated post count as the same source.

Jeb publishes at most five self-tags on each weekly article. Monday's article starts with `pubky-weekly` and takes up to four more eligible labels in section order. The full set of project labels stays in the database so the article can appear in every matching collection.

Model spend is recorded as `phase=weekly` against the global daily budget, with a per-article cap `JEB_WEEKLY_TOKEN_CAP` (default 400_000). Bodies go through the secret scrubber and voice linter like every other publish.

## CLI

Use a built checkout, the Jeb database (`JEB_DB_URL_REASON` or `DATABASE_URL`),
`JEB_BOT_PK` and the same writer epoch and endpoints as the running service.
The weekly role needs no signing key. With [separate database roles](ops/deployment-topology.md#separate-jeb-database-roles),
use a dedicated operator `DATABASE_URL` for `--force`, legacy recovery and
project edits. Unset the worker URL overrides, including `JEB_DB_URL_REASON`,
and set `JEB_SKIP_MIGRATIONS=1` after migration.

```
npm start -- --role weekly run feedback|updates [--week YYYY-Www] [--dry-run]
npm start -- --role weekly run --force feedback|updates YYYY-Www
npm start -- --role projects list
npm start -- --role projects promote <id>
npm start -- --role projects add --name <name> [--id <id>] [--aliases a,b] [--tags t] [--pubky pk]
npm start -- --role projects remove <id>
```

**Previews can spend tokens.** `weekly run … --dry-run` prints the issue and
window without migrating the database, saving new feedback or candidate
projects, claiming a slot or queueing a post. It can query Nexus and Scout,
call the model and write usage records. Feedback classification counts against
the current week's allowance. Updates count against the selected issue's
allowance. Both count against the daily budget, so repeated previews can
leave fewer tokens for the live run.

`--week` selects the ISO week to cover. By default, feedback uses the current
week. Updates use the previous week on Monday and the current week on other
days. A live run that prints `published=queued` has queued the issue.

## Tables

- `feedback_items(id, post_uri unique, author_pk, kinds, quote, detected_at, week_key, source, included_in_post_uri)`
- `weekly_posts(series, week_key, post_uri, mention_key, status, tags)` — primary key `(series, week_key)`
- `tracked_projects(id, name, aliases, tags, pubky_ids, status)`

## Add a project

1. `npm start -- --role projects add --name "Example" --tags example --aliases ExampleApp`
2. Or promote a candidate: `npm start -- --role projects promote example`
3. Optional `--pubky` only for a verified 52-character public key.

## Pause controls

| Control | Scheduled issues and live `weekly run` | `weekly run … --dry-run` | Queued weekly PUTs |
| --- | --- | --- | --- |
| `JEB_WEEKLY_ENABLED=0` (default is enabled) | Disabled | Disabled | Can drain |
| `JEB_SWITCH_WEEKLY_SCHEDULE=1` or DB `weekly_schedule` | Paused | Allowed | Can drain |
| `JEB_SWITCH_WEEKLY=1` or DB `weekly` | Paused | Allowed | Paused |
| `JEB_SWITCH_REPLIES=1` or DB `replies` | Allowed | Allowed | Paused |

The table assumes other switches are clear. A global pause or `JEB_DISABLED=1`
blocks scheduling and publishing. The `proactive` switch does not stop weekly
articles. Weekly controls also leave the live mention classifier active when
reason processes replies. To drain queued articles, pause `weekly_schedule`
and keep `weekly` and `replies` clear.
