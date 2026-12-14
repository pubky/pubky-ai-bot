# Publishing the announcement article (operator)

Parent-only. Do not run these from CI. Kill switches must be off (`JEB_SWITCH_REPLIES`, `JEB_SWITCH_GLOBAL`, `JEB_DISABLED`). Do not run under `JEB_CONTRACT_MODE=1`. Key loading is the publisher path (`src/keys.ts`); never print key material.

The live profile link title stays **How I work**; it points at this announcement post.

Regenerate the article from code before every publish:

```bash
cd $WORKSPACE/pubky-ai-bot-dashboard
npm run announcement
npm run content:check
```

Dry-run first (no network, key optional):

```bash
npm run post:publish -- --dry-run --kind long --file content/announcement.json
```

## (a) Publish the announcement article

```bash
npm run post:publish -- --kind long --file content/announcement.json
```

The command prints the `pubky://<bot>/pub/pubky.app/posts/<ID>` URI and the pubky.app post URL. Copy the `pubky://` URI (or the https post URL) into `JEB_HOW_I_WORK_POST_URI`. Do not commit the live URI if it is environment-specific.

## (b) Edit the article in place later

Use the timestamp-based Crockford post id from the URI (`0035N8NR4ATE0` in the example below):

```bash
npm run announcement
npm run content:check
npm run post:publish -- --kind long --file content/announcement.json --edit 0035N8NR4ATE0
```

`--edit` overwrites the same URI. Existing attachments are dropped unless you pass `--keep-attachment <file uri>` for each one to keep.

## (c) Republish the profile with the How I work link

The profile bio already includes the compact tag vocabulary. The How I work link is omitted unless a URI is provided. Requesting the link without a URI fails.

```bash
# dry-run
JEB_SOURCE_URL='https://github.com/BitcoinErrorLog/pubky-ai-bot' \
JEB_HOW_I_WORK_POST_URI='pubky://<botpk>/pub/pubky.app/posts/<ID>' \
  npm run profile:publish -- --dry-run --how-i-work "$JEB_HOW_I_WORK_POST_URI"

# live PUT
JEB_SOURCE_URL='https://github.com/BitcoinErrorLog/pubky-ai-bot' \
JEB_HOW_I_WORK_POST_URI='pubky://<botpk>/pub/pubky.app/posts/<ID>' \
  npm run profile:publish -- --how-i-work "$JEB_HOW_I_WORK_POST_URI"
```

`JEB_POLICY_URL` is accepted as an alias of `JEB_HOW_I_WORK_POST_URI`. Optional `--image ./avatar.png` is unchanged.

Replies/global switches must stay off for the PUT; the script refuses if they are on.

## Open tag vocabulary

Self-tags on Jeb's replies and artifact tags on other posts are an **open
vocabulary**. The model proposes labels; the only hard constraints are:

- style: lowercase `[a-z0-9-]`, at most 3 hyphenated words, at most 32
  characters (effective max is `pubky-app-specs` `tagLabelMaxLength`,
  currently 20)
- max 5 tags per post
- denylist: persons' names/handles/pubky ids, slurs, anything the secret
  scrubber flags
- prefer an existing Nexus hot/prefix-search tag when it means the same thing

There is **no operator-approval gate** for self-tags, or for artifact tags
on a post Jeb interacted with through an answer. Interaction means the
mention post Jeb answered, a quoted/reposted or explicitly cited Pubky post,
or a direct parent the asker asked Jeb to describe, translate, summarize, or
explain. Reading background evidence is not interaction. Each target's labels
derive only from that target post and Jeb's answer.

Those artifact rows still carry a nonempty `approved_by`: `jeb-answered` for
legacy mention-only rows, or `jeb-interaction:<source-mention-uri>` for an
answer interaction. A blank `approved_by` is failed at the publisher and
never PUT. The publisher accepts either auto form only after
`handled_mentions` shows that the source mention has a published Jeb reply.
Operator approval is still required for artifact tags on posts Jeb did not
interact with.

```bash
npm start -- --role tags apply <postUri> <label> --by <handle>
npm start -- --role tags list
npm start -- --role tags revoke <postUri> <label> --by <handle>
```

`approved_by` is required at enqueue **and** re-checked at the publisher
signing boundary (`applyArtifactTagOne`). A row with null/blank
`approved_by` is failed and never PUT. SQL enforces
`CHECK (btrim(approved_by) <> '')` (migration 102).

Both post addresses share the five-label limit and one approval per label.
Jeb keeps the originally approved URI to address legacy v0 tag files.
Migration keeps prior duplicate rows as `superseded` for audit and deletion.
Previously accepted labels above the cap retain their approvals. New approvals
resume when the active count falls below five.

During revoke, the approval shows `revoking` until its homeserver files have
been deleted. If deletion fails or the writer is paused, inspect `--role tags
list` and rerun the same revoke command after service resumes. Both post
addresses work. A completed deletion shows `revoked` and permits reapproval.
Publishers and operator commands serialize signed tag writes for the same post.

A kit `applyTags` call that includes a transport may PUT an artifact tag
while leaving the row `queued`. Finalization is the claiming publisher's
job; Jeb's CLI apply path does not pass a transport.

## Weekly articles (autonomous)

Sunday community-feedback and Monday pubky-weekly posts are long articles enqueued
by the reason-role scheduler (`approved_by=weekly`). There is no approval CLI for
those two series. See `docs/weekly.md`.

```bash
npm start -- --role weekly run feedback --dry-run
npm start -- --role weekly run updates --dry-run
npm start -- --role weekly run feedback --week 2026-W36
```

`--dry-run` prints Markdown only. A live run claims `weekly_posts(series, week_key)`
and enqueues via `enqueueStandalonePost`. The `weekly` kill switch refuses the PUT.
Do not republish a week by deleting the slot unless you intend a second article.

Published weekly articles carry self-tags `pubky-weekly` and, for Sunday,
`community-feedback`. The publisher's collections hook appends those posts
by tag rule (see below).

The enqueue stores the `replace_post_id` returned by `PubkySpecsBuilder` for
the standalone post. The SHA-256 content seed is used only for the
idempotency `mention_key`; it is never used as a post ID. Publisher retries
reuse that stored Crockford ID and therefore overwrite the same URI. Weekly
interval ticks are single-flight: overlapping ticks are skipped and logged,
and the guard is released after success, error, or cancellation.

If a legacy weekly W36 row contains a malformed hexadecimal post URI, use the
operator-only recovery CLI after deployment with `--dry-run` followed by
`--apply`. Never delete the old post or repair weekly/publish rows with raw
SQL; recovery preserves the old URI and the publisher records the replacement
URI only after the real PUT succeeds.

## Collections (Jeb-owned)

Jeb maintains public collections under his key: **Jeb's Blog** (every
Article/long post), **Pubky Weekly**, **Community Feedback**, **Pubky
Explained**, **Release Radar**, and one collection per tracked project.
Membership is `collection_rules(collection_key, match: {series?, self_tag?})`.
A published post carrying self-tag `pubky-weekly` lands in Pubky Weekly; a
post tagged `loopky` lands in Loopky. No code coupling to weekly series —
rules match tags alone.

After a standalone PUT succeeds, the publisher marks any matching weekly rows
published first. It stores the article in `published` and records pending URIs
for all matching collections in the same transaction. Each collection then
updates its membership and queues its revision together. The two public URI
formats for a migrated post count as one member, with the v1 URI preferred.

If a collection is in flight, reserved or held, other collections still
update. Its pending list keeps the newest additions up to the collection
limit. The publisher retries pending additions on startup, every minute and
when another matching article is published. A held request still requires
operator reconciliation before another revision can replace it.

The `collections` switch (`JEB_SWITCH_COLLECTIONS` or the DB switch) pauses
membership changes, reconciliation, rebuilds and collection PUTs. Articles
published during the pause retain their pending additions. The next retry
after the switch is cleared applies them without republishing the articles.

```bash
npm start -- --role collections list
npm start -- --role collections show <key>
npm start -- --role collections rebuild <key>
```

Use `rebuild` to repair a collection that was already out of sync before
migration 122. Once any outstanding reservation is resolved, it derives
membership from the rule and `published` rows and queues the update in the
same transaction.

## Drafts review

Pending drafts are listed on the loopback admin page `GET /admin/drafts`
(same bind and `ADMIN_TOKEN` as the rest of `/admin`). Approve / Reject /
Regenerate are POST-only, CSRF-protected, and call the same functions as
`npm run drafts`.

```bash
npm run drafts -- generate
npm run drafts -- list
npm run drafts -- render --all --out docs/drafts-review-YYYY-MM-DD/
npm run drafts -- approve <id> --by <handle>
```
