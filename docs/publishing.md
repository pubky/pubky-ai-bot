# Publishing the announcement article (operator)

Run these operator commands from the repository root, outside CI and contract
mode. Set `JEB_BOT_PK`, `JEB_NEXUS_URL`, `JEB_APP_URL` and `JEB_WRITER_EPOCH`
to match the deployment. The writer defaults to `v0`. Use `v1` for an account
already on Social v1. For live writes use the publisher's signing key and
`DATABASE_URL` for the same Jeb database. The scripts check database switches
only when that URL is present and may run migrations.

Both scripts refuse live writes when `replies` or `global` is paused or
`JEB_DISABLED=1`. Publishing and editing posts also require `proactive` to be
unpaused. The staging template pauses it by default. Keep the pause in place
for reply-only staging.

Regenerate and check the article before publishing.

```bash
npm run announcement
npm run content:check
```

Preview first. Both post and profile previews work offline with just the public
key. They do not fetch existing posts, attachments or profile fields. The
announcement can produce non-blocking `markdown_emphasis` voice warnings.

```bash
npm run post:publish -- --dry-run --kind long --file content/announcement.json
```

## (a) Publish the announcement article

```bash
npm run post:publish -- --kind long --file content/announcement.json
```

The command prints the post URI and the App URL. Save either for the profile
link. The URI is `pubky://<bot>/pub/social/v1/posts/<ID>` on v1 and
`pubky://<bot>/pub/pubky.app/posts/<ID>` on v0. Keep deployment-specific
URIs out of version control.

## (b) Edit the article later

Replace the example ID `0035N8NR4ATE0` with the 13-character post ID from the URI.

```bash
npm run announcement
npm run content:check
npm run post:publish -- --kind long --file content/announcement.json --edit 0035N8NR4ATE0
```

| Writer | What `--edit` does | Without attachment options |
| --- | --- | --- |
| v1 | Reads the current public revision and writes a new revision under the same post ID. | Keeps existing attachments. |
| v0 | Replaces the object at the same URI as a standalone post. Editing a reply this way drops its parent. | Drops existing attachments. |

To replace the attachment list, repeat `--keep-attachment <file-uri>` for
each existing file to retain and `--attach <path>` for each new file. To
remove all attachments, use `--clear-attachments` with `--edit` and no other
attachment options. A v1 dry run previews the supplied content only. The live
edit requires an existing post and checks that the current revision has not
changed.

## (c) Republish the profile with the How I work link

The profile uses the loaded persona's name, bio and status. Replace the
example URI below with the printed post URI or HTTPS URL. Inspect the dry
run before running the live command in the same shell.

```bash
export JEB_SOURCE_URL='https://github.com/pubky/pubky-ai-bot'
export JEB_HOW_I_WORK_POST_URI='pubky://<botpk>/pub/social/v1/posts/<ID>'
npm run profile:publish -- --dry-run
```

```bash
npm run profile:publish
```

`--how-i-work <uri>` overrides `JEB_HOW_I_WORK_POST_URI`. The script also
accepts `JEB_POLICY_URL` when the primary variable is unset. With no configured
link it falls back to the persona binding's `identity.policy_url`. A v1
profile converts a Pubky post URI to an App link. These options affect the
profile only. Jeb's identity answers still use the binding.

Use `--image ./avatar.png` to upload a new avatar or `--image-uri <file-uri>`
to reuse a public file owned by the bot. With neither option, v1 preserves
the existing avatar and v0 writes the profile without one.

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

Those artifact rows use `approved_by=jeb-answered` for
legacy mention-only rows, or `jeb-interaction:<source-mention-uri>` for an
answer interaction. A blank `approved_by` is failed at the publisher and
never PUT. Only the publisher can record `publish_requests.confirmed_reply_uri`.
The reply must belong to the signing bot and answer the source mention.
Closing a skipped request or updating `handled_mentions` grants no approval.

The publisher can tag the answered mention directly. For other targets it reads
the source from Nexus and checks the relationships and explicit citations in
the published answer. Generated source lists and unconfirmed draft text do
not count. A lookup error defers the tag without spending a send attempt, up
to the ten-minute deadline. An unrelated target requires operator approval.
The automatic limit is four posts per interaction including the mention, and
five labels per post across both URI spellings.

`JEB_SELF_TAGS=0` pauses self-tag publication only. The fleet `proactive`
switch pauses artifact tag PUTs. Fleet `replies` and the persona's `tags`
switch each pause both kinds of tag PUT. The `tags` CLI loads the signing
key even for `list` and `apply`.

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
those two series. See [weekly articles](weekly.md) for scheduling and recovery.

```bash
npm start -- --role weekly run feedback --dry-run
npm start -- --role weekly run updates --dry-run
npm start -- --role weekly run feedback --week 2026-W36
```

`--dry-run` can call the model and record token usage against the daily and
weekly budgets. It skips the week claim and enqueue. A live run claims
`weekly_posts(series, week_key)` and queues the article. Use `weekly_schedule`
to pause new issues while queued articles drain. Use `weekly` to pause both
new issues and weekly PUTs. Leave existing week slots intact.

Published weekly articles carry self-tags `pubky-weekly` and, for Sunday,
`community-feedback`. The publisher's collections hook appends those posts
by tag rule (see below).

The queue stores a timestamp-based Crockford ID in `replace_post_id` and
uses a content hash in `mention_key` for deduplication. Retries reuse the
stored post ID. A queued post URI alone does not confirm publication.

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

The loopback admin page `GET /admin/drafts` uses `ADMIN_TOKEN` and
CSRF-protected POSTs. **Regenerate** rejects the pending draft and displays
the CLI command to generate a new one. To update a pending draft in place,
use `npm run drafts -- regenerate <id>` before rejecting it. See
[proactive drafts](proactive.md) for generation switches and approval limits.

```bash
npm run drafts -- generate
npm run drafts -- list
npm run drafts -- render --all --out docs/drafts-review-YYYY-MM-DD/
npm run drafts -- approve <id> --by <handle>
```
