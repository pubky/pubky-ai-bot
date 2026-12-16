# Stage Jeb independently

This procedure exercises the Jeb image on staging. It needs one registered
bot, a separate v1 author and an isolated Jeb database. Pubchi, the App
integration and public HTTP ingress can wait. For a production transfer,
use the [handoff plan](infra-handoff.md).

## Choose an identity

- **New staging bot.** Generate a disposable key with
  `npm run keygen -- --out <new-private-file>`. It prints the public key.
  Register the account on the staging homeserver. If Jeb performs first
  signup, supply the homeserver public key and a single-use `JEB_SIGNUP_TOKEN`
  for that boot only. Signup alone does not create a profile. Use a
  registered v0 bot for the two-epoch test.
- **Existing staging bot.** Record its key identity, Nexus URL, writer epoch
  and migration history. Drain and stop its current writers before taking
  the final backup. Restore its [complete database and grants](deployment-topology.md#data-migration-rules)
  so cursors, queued work, prior replies and opt-outs stay with the identity.
  If the account is already v1, use a different v0 account for the first pass.

Keep production keys out of staging. Never run two publishers for one
identity, including a standalone test harness and a deployed service.

## Prepare the service

1. Build `docker build --target jeb -t jeb-staging .` from a reviewed revision.
   Record the commit and image digest. The image entrypoint runs
   `node dist/main.js`. Its default arguments are `--role all`. Restart on
   unexpected exit and wait for the old instance to stop before replacing it.
2. Prepare a dedicated PostgreSQL 16+ database with a non-superuser owner.
   [Bootstrap](../../ops/sql/bootstrap-jeb.sql) installs `vector` 0.8+ and
   `pg_trgm` with administrator privileges. Use a direct connection or
   session pooling for [migration locks](../../src/infrastructure/database/migrator.ts)
   and [tag writes](../../src/db.ts). Budget for three pools of up to eight
   connections each, plus any simultaneous operator jobs.
3. Adapt the [staging template](../../ops/env/jeb.staging.env.example).
   Set the actual `JEB_BOT_PK` before migration 110. Match `JEB_HOMESERVER`,
   `JEB_NEXUS_URL` and `JEB_WRITER_EPOCH` to the staging identity. Existing
   accounts sign in through their published homeserver record. Verify that
   staging can reach the relays, homeserver, Nexus, Scout and model provider.
4. Set `JEB_KNOWLEDGE_ENDPOINT_ENABLED=0`. Omit the private knowledge host,
   shared Pubchi token and unused admin settings. Jeb still searches its own
   database. Keep scheduled posts off with `JEB_WEEKLY_ENABLED=0`.
5. For a new database, run the image once with arguments
   `--role ingest-knowledge --full`, the owner `DATABASE_URL`, public bot
   key and access to the [sources](../../sources.yaml). Leave
   `JEB_SKIP_MIGRATIONS` unset. Omit the signing key and signup token.
   Inspect the report for indexed documents, chunks and refusals.
6. Start one service with the default command, the same database,
   `JEB_MODEL_API_KEY` and the [staging signing key](../../README.md#jeb-signing-key).
   Supply secrets through the deployment environment. Keep probes private.
7. For a new v0 account, remove any signup token and check the profile.
   If missing, stop all writers. From the same revision with the staging
   key, database and writer settings, run `npm run profile:publish -- --dry-run`.
   Review the preview before running `npm run profile:publish`. Restart the
   service. Confirm the expected profile is indexed on staging Nexus.

## Check readiness

Run [preflight](../../scripts/ops/preflight-handoff.sh) from a checkout of
the deployed commit with Bash, curl, jq and psql. Set `JEB_DATABASE_URL` to
the staging database connection through your secret store. Use the actual
private addresses if the probes run outside the service network namespace.
For `JEB_PORT=8080` on the same host or in the same network namespace:

```bash
JEB_HEALTHZ_URL=http://127.0.0.1:8080/healthz \
JEB_REASON_HEALTHZ_URL=http://127.0.0.1:8081/healthz \
JEB_PUBLISH_HEALTHZ_URL=http://127.0.0.1:8082/healthz \
  scripts/ops/preflight-handoff.sh
```

Check that the database section actually ran, including schema head 124.
A skipped check gives no evidence. On revisions that support `--jeb-only`,
add that flag to require the database check and optionally pass
`JEB_ENV_NAMES_FILE` with one variable name per line. Otherwise omit the
inventory, which assumes a combined deployment. During normal operation require
HTTP 200, `ok` and the correct role on each endpoint, ingest
`lastPollAgeMs <= 30000`, publish `publisher_auth=ok`,
`writer_epoch=confirmed` and `held_publishes=0`.

Record 21 samples over roughly 11 minutes, the revision, start times and
any alerts. When only basic alerts are available, mark the unexpected 5xx
log check as unverified. Health samples cannot establish the error rate
between probes. Keep credentials and connection strings out of evidence.

## Restart with replies paused

Use an isolated test account. Record initial switch values. Start with
intake and generation running, no outstanding work and no global pause.
Keep the template's proactive pause. Turn on the test persona's
[`tags` switch](../personas-platform.md#persona-switches) before the first
mention so new tag jobs cannot accumulate behind that pause. Keep it on
for both passes and restore its original value at the end.

1. Pause only the database `replies` switch using the operator controls.
   If using the [loopback admin endpoint](../../README.md#jeb-signing-key),
   enable it explicitly and send `POST /admin/switch/replies` with
   `{"on":true}` and admin authentication.
2. From the v1 author, mention Jeb in a fresh public post that asks a
   question. Record its canonical URI. Wait for one pending request and
   no public answer. Restart against the same database while paused.
   Confirm the switch remains on, the request remains pending and there
   are still zero replies.
3. Restore the initial switch value. Wait for publication, then restart
   once more. Confirm exactly one answer from this bot under the original
   parent on Nexus and the same reply URI after the restart. With the
   author’s post URI set as the psql variable `parent_uri`, expect one row
   with both statuses `published`. Match the parent, reserved post ID and
   `reply_uri` to Nexus. The `published` table tracks standalone posts.

```sql
SELECT h.status AS mention_status, h.reply_uri, r.id AS request_id,
       r.status AS request_status, r.attempts, r.parent_uri,
       r.write_target->>'id' AS reserved_post_id
FROM handled_mentions h
LEFT JOIN publish_requests r ON r.mention_key = h.mention_key
WHERE h.source_uri = :'parent_uri';
```

4. Stop intake and scheduling, drain work (including `artifact_tags`) and
   stop all writers. Investigate any pending tags before proceeding. Follow
   the [Social v1 migration procedure](../../README.md#jeb-behavior-and-configuration)
   for the disposable bot. Confirm completion, profile and Nexus agree
   before setting `JEB_WRITER_EPOCH=v1`. Resume with the same database
   and repeat with a new mention. Keep the results for both epochs.

The [post-write crash test](../../README.md#staging-verification) uses a
separate loopback database and controls its own publisher. The
[maintenance rehearsal](infra-handoff.md#maintenance-pause-semantics-and-cursor-verification)
intentionally skips mentions authored during the pause. Neither test
replaces the queued-reply check above.
