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

### If signup is interrupted

Run the first registration as a single boot with automatic restarts
disabled. Jeb attempts registration once per publisher process. On resume
it can retry sign-in without sending the invitation again. A restart reloads
the deployment secrets, so remove `JEB_SIGNUP_TOKEN` before restarting.

If you see `signup_unconfirmed`, check with the homeserver operator whether
the account exists and verify its `_pubky` PKDNS record. Account creation
can succeed before record publication fails. For an existing account,
restore the record if necessary and sign in without a token. Only retry
registration after confirming that the account is absent and the invitation
is valid. Restore the normal restart policy after registration.

## Prepare the service

1. Build `docker build --target jeb -t jeb-staging .` from a reviewed revision.
   Record the commit and image digest. The image entrypoint runs
   `node dist/main.js`. Its default arguments are `--role all`. After
   registration, restart on unexpected exit and wait for the old instance
   to stop before replacing it.
2. Prepare a dedicated PostgreSQL 16+ database with a non-superuser owner.
   [Bootstrap](../../ops/sql/bootstrap-jeb.sql) installs `vector` 0.8+ and
   `pg_trgm` with administrator privileges. Use a direct connection or
   session pooling for [migration locks](../../apps/jeb/src/infrastructure/database/migrator.ts)
   and [tag writes](../../apps/jeb/src/db.ts). Budget for three pools of up to eight
   connections each, plus any simultaneous operator jobs.
3. Adapt the [staging template](../../ops/env/jeb.staging.env.example).
   Set the actual `JEB_BOT_PK` before migration 110. Match `JEB_HOMESERVER`,
   `JEB_NEXUS_URL` and `JEB_WRITER_EPOCH` to the staging identity. Existing
   accounts sign in through their published homeserver record. Verify that
   staging can reach the relays, homeserver, Nexus, Scout and model provider.
   On a restored database, compare the public key with
   `SELECT bot_pk FROM personas WHERE id = 'jeb'`. The supervisor and
   publisher reject a mismatch on normal startup. If that happens, restore
   the correct database or signing configuration. Never rewrite the stored
   identity to get past this check. The fully paused rehearsal in
   [Stage B3](infra-handoff.md) is the only exception.
4. Omit the private Knowledge service host,
   shared Pubchi token and unused admin settings. Jeb still searches its own
   database. Keep scheduled posts off with `JEB_WEEKLY_ENABLED=0`.
5. For [separate database roles](deployment-topology.md#separate-jeb-database-roles),
   run the migration job first. After a `--no-acl` restore reapply
   `ops/sql/bootstrap-jeb-grants.sql`. Apply `ops/sql/bootstrap-jeb-runtime.sql`
   as owner for all three staging logins. Import the corpus with a dedicated
   operator URL and `JEB_SKIP_MIGRATIONS=1`. Run the [database preflight](#deployment-preflight)
   before starting the supervisor. For the default single-URL setup on a
   new database, run the image once with arguments
   `--role ingest-knowledge --full`, the owner `DATABASE_URL`, public bot
   key and access to the [sources](../../sources.yaml). Leave
   `JEB_SKIP_MIGRATIONS` unset. Omit the signing key and signup token.
   Inspect the report for indexed documents, chunks and refusals. Exit
   status 2 means some content could not be read and kept its indexed
   copy. Run the command again before starting Jeb.
6. Start one service with the default command, the same database,
   `JEB_MODEL_API_KEY` and the [staging signing key](../../README.md#jeb-signing-key).
   Supply secrets through the deployment environment. Keep probes private.
7. For a new v0 account, remove any signup token and check the profile.
   If missing, stop all writers. From the same revision with the staging
   key, database and writer settings, run `npm run profile:publish -- --dry-run`.
   Review the preview before running `npm run profile:publish`. Restart the
   service. Confirm the expected profile is indexed on staging Nexus.

## Check readiness

### Routine alerting

With the default `--role all` command, monitor one private endpoint on
`JEB_PORT`. To inspect a response manually, use a host with curl in the same
network namespace as Jeb. The staging template uses port 8080.

```bash
curl -isS --max-time 3 http://127.0.0.1:8080/readyz
```

Use the HTTP status alone for alerts. Allow for startup and planned pauses.
HTTP 200 means all three workers are ready. A failed check returns HTTP 503
with a short reason per worker. A missing response also means Jeb is
unavailable. Use `/healthz` on the base port for liveness. **Do not restart
Jeb on a readiness failure**. A restart cannot clear a switch or reconcile
a held reply.

```json
{"ok":false,"roles":{"ingest":"ready","reason":"ready","publish":"writer_epoch"}}
```

- Each worker checks its database and must complete a poll after startup
  or resume. Idle polls count. The default freshness window is 30 seconds.
  During a long publish cycle, completed history reads and write verification
  steps refresh the publisher's progress timestamp. A stalled operation
  still becomes stale after 30 seconds without progress.
- `JEB_MAX_POLL_AGE_MS` changes the ingest threshold only. Use the same
  positive decimal integer for ingest and preflight. Omit the variable to
  use the default. An empty value, leading zero or invalid number fails
  the check.
- Allow 1 second for each local database probe and 1.5 seconds for each
  sibling request. Concurrent checks share pending probes.
- `starting` means there is no usable poll yet. `stale` means progress
  is outside the allowed window. `database` indicates a failed query and
  `unavailable` includes timeouts and unexpected worker responses.
- `paused` is expected when intake, generation or replies are suspended.
  The default proactive, collections and weekly pauses do not block replies.
- `publish` also needs a signed-in session, a confirmed Social writer epoch
  and zero held requests. Inspect `/healthz` on the publish port for
  `publisher_auth`, `writer_epoch` or `held_publishes` failures. A 401 or 403
  on a tag write invalidates the session. Earlier attempts use the normal
  retry schedule. On the final claim the worker can renew once, recheck
  the write gates and retry the tag without reposting the reply. The probe
  uses the worker's current session and epoch state without signing in,
  calling the model or posting a reply. The publisher normally checks the
  writer epoch every 30 seconds while idle.

Standalone roles check only their own readiness. Use the three private
`/healthz` endpoints for diagnostics and keep the staging mention test.

### Deployment preflight

Run [preflight](../../scripts/ops/preflight-handoff.sh) from a checkout of
the deployed commit with Bash, curl, jq and psql. Supply `JEB_DATABASE_URL`
through your secret store. With separate roles, use a dedicated non-superuser
operator login that can read the staging database tables checked by preflight.
These include `published` and `collection_rules.pending_items`, which the
supervisor's reason login cannot read.

For separate roles, also inject the service's actual `JEB_DB_URL_INGEST`,
`JEB_DB_URL_REASON` and `JEB_DB_URL_PUBLISH` into preflight. Set all three
or leave all three unset for single-login installations. Run
`scripts/ops/preflight-handoff.sh --jeb-only --db-only` before startup.
Require a pass for each worker login. Preflight connects to the same database
using each worker login. It checks that the session can write, that the worker
can resolve its tables by name and that the table, column, sequence and function
grants in the public schema match the [worker policy](../../ops/sql/preflight-jeb-runtime.sql).
It also fails when `PUBLIC` can use another schema, when default privileges
grant `PUBLIC` more than the global function `EXECUTE` and type `USAGE` that
PostgreSQL grants by default, or when the login or `PUBLIC` holds a tablespace
or server parameter privilege. Other databases on the server need the
[administrator query](deployment-topology.md#separate-jeb-database-roles).
Reapply missing grants as owner and investigate unexpected privileges before
proceeding. Keep the operator URL out of the service.

For the full check retain the same database inputs. Use the actual private addresses if
the probes run outside the service network namespace.
This example assumes `JEB_PORT=8080` in the same network namespace.

```bash
JEB_HEALTHZ_URL=http://127.0.0.1:8080/healthz \
JEB_REASON_HEALTHZ_URL=http://127.0.0.1:8081/healthz \
JEB_PUBLISH_HEALTHZ_URL=http://127.0.0.1:8082/healthz \
  scripts/ops/preflight-handoff.sh --jeb-only
```

Standalone preflight requires the database check, including schema head 128.
Unset all Pubchi and knowledge probe inputs, including model expectations,
the private host and the token. Optionally pass `JEB_ENV_NAMES_FILE` with
one variable name per line. During normal operation require
HTTP 200, `ok` and the correct role on each endpoint, ingest
`lastPollAgeMs <= JEB_MAX_POLL_AGE_MS` (default 30000), publish `publisher_auth=ok`,
`writer_epoch=confirmed` and `held_publishes=0`.

Record 21 samples over roughly 11 minutes, the revision, start times and
any alerts. When only basic alerts are available, mark the unexpected 5xx
log check as unverified. Health samples cannot establish the error rate
between probes. Keep credentials and connection strings out of evidence.

## Restart with replies paused

Use an isolated test account. Record initial switch values. Start with
intake and generation running, no outstanding work and no global pause.
Keep the template's proactive pause. Before the first mention, turn on the
test persona's [`tags` switch](../personas-platform.md#persona-switches)
so new tag jobs cannot accumulate behind that pause. Persona switches have
no CLI or admin route. Use one direct `psql` session on the isolated staging
database for both passes. Set `persona_id` to `JEB_DEFAULT_PERSONA` (default
`jeb`) and `actor` to your operator ID. Record the original row or its
absence in case the session closes.

```sql
\set persona_id jeb
\set actor staging-operator
BEGIN ISOLATION LEVEL REPEATABLE READ;
CREATE TEMP TABLE saved_tags AS
SELECT * FROM public.persona_switches
WHERE persona_id = :'persona_id' AND name = 'tags';
TABLE saved_tags;

INSERT INTO public.persona_switches (persona_id, name, on_flag, actor)
VALUES (:'persona_id', 'tags', true, :'actor')
ON CONFLICT (persona_id, name) DO UPDATE
SET on_flag = true, actor = EXCLUDED.actor, updated_at = now()
RETURNING updated_at AS paused_at \gset
COMMIT;
```

1. Pause only the database `replies` switch using the operator controls.
   Expect `/readyz` to return HTTP 503 with `publish` set to `paused` once
   the worker observes the switch.
   If using the [loopback admin endpoint](../../README.md#jeb-signing-key),
   enable it explicitly and send `POST /admin/switch/replies` with
   `{"on":true}` and admin authentication.
2. From the v1 author, mention Jeb in a fresh public post that asks a
   question. Record its canonical URI. Wait for one pending request and
   no public answer. Restart against the same database while paused.
   Confirm the switch remains on, the request remains pending and there
   are still zero replies.
3. Restore the initial switch value. Check that `/readyz` returns HTTP 200.
   Wait for publication, then restart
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

5. After both passes or on abort, restore the original flag, actor and
   timestamp in the same session. If there was no row, this removes the
   temporary switch. If the delete affects zero rows, investigate who
   changed it before proceeding.

```sql
BEGIN;
DELETE FROM public.persona_switches
WHERE persona_id = :'persona_id' AND name = 'tags'
  AND actor = :'actor' AND updated_at = :'paused_at';
\if :ROW_COUNT
  INSERT INTO public.persona_switches SELECT * FROM pg_temp.saved_tags;
  DROP TABLE pg_temp.saved_tags;
  COMMIT;
\else
  ROLLBACK;
\endif
```

The [post-write crash test](../../README.md#staging-verification) uses a
separate loopback database and controls its own publisher. The
[maintenance rehearsal](infra-handoff.md#maintenance-pause-semantics-and-cursor-verification)
intentionally skips mentions authored during the pause. Neither test
replaces the queued-reply check above.
