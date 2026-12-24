# Private Knowledge service

Jeb owns ingestion and migrations. It queries its own corpus directly. Pubchi
can query the same corpus through a separate, keyless HTTP service. Skip this
service for Jeb-only deployments. No data copy, new database or reindex is
required.

## Database access

Run Jeb's migrations first. Create a dedicated PostgreSQL login such as
`knowledge_reader` through your usual provisioning system. Use a fresh login
without role memberships, administrative privileges or owned objects.
As an administrator connected to the **Jeb database**, apply the
[reader grants](../../ops/sql/bootstrap-knowledge-grants.sql).

```bash
psql -X "$ADMIN_DATABASE_URL" -v knowledge_role=knowledge_reader -f ops/sql/bootstrap-knowledge-grants.sql
```

The script sets the login's transaction default to read-only in this
database and grants `CONNECT`, schema `USAGE` and `SELECT` on
`knowledge_sources`, `knowledge_documents` and `knowledge_chunks`. Migrations
119 and 123 already grant `PUBLIC` read access to `publisher_history_cutover`
and `maintenance_windows`. The script preserves those grants. Reapply it
after a restore that omits ACLs, then reconnect the reader.

Startup and readiness check effective privileges, including grants through
`PUBLIC`. Keep the reader out of other user schemas. It must have no sequence
privileges and no table or column privileges beyond the reads listed above.
The reader cannot hold grant options for database, schema, table or
column access. On PostgreSQL 17 and later the checks also reject table
`MAINTAIN` privileges.
The reader must not be able to execute a `SECURITY DEFINER` function in a
user schema, because such a function runs with its owner's privileges. It
must hold no grant option on any function there. Other functions stay
executable through `PUBLIC`. Search needs that for the pgvector and pg_trgm
operators.
The grant script verifies its own direct grants. It also fails if the login
would inherit from `PUBLIC` a table or column write privilege on a corpus
table, `MAINTAIN` on one on PostgreSQL 17 and later, or `EXECUTE` on a
`SECURITY DEFINER` function in a user schema. It leaves `PUBLIC` grants as
they are. The error names the tables or functions. Revoke those `PUBLIC`
privileges (`\dp public.knowledge_*` and `\df+` list them) and run the
script again.
The checks allow PostgreSQL's default database `TEMP` privilege. Revoke it
from `PUBLIC` separately if your database policy requires that restriction.

The login can read the full corpus tables. Keep private material out of the
index. The HTTP response further restricts results to public sources with
status `canonical` or `released`. The wire field `audience: "public"` denotes
visibility. Both user and developer sources can qualify.

## Run the reader

Build [Dockerfile.knowledge](../../Dockerfile.knowledge) or run
`npm run build:knowledge` followed by `npm run knowledge` from the repository root.
Configure the [reader environment](../../ops/env/knowledge.env.example)
separately in each environment.

- Set `DATABASE_URL` to the dedicated reader login. Never give this URL to Pubchi.
- Set `JEB_KNOWLEDGE_PRIVATE_HOST` to the hostname used by Pubchi, without
  a scheme, port or path. Bind only on a private network. The process
  defaults to loopback and the container listens on `0.0.0.0:8091`.
  Set `JEB_KNOWLEDGE_BIND` to `localhost` or an IPv4 or IPv6 address
  without brackets or a zone identifier. The container probes the same
  address and port, using loopback for `0.0.0.0` or `::`.
- Generate a random bearer with at least 32 bytes of entropy and encode it
  for HTTP. Supply the same `PUBCHI_KNOWLEDGE_TOKEN` to Knowledge and Pubchi.
  Keep signing, signup, GitHub, chat model and administrator secrets out of
  the reader. Omit unrelated credentials and database URLs entirely,
  since even empty values fail startup. Use a different token in each environment.
- Use the same embedding model and dimensions as the indexed chunks.
  The image includes the local model and runs offline. A local checkout
  needs a populated model cache. For an existing OpenAI-compatible index
  set `JEB_EMBED_PROVIDER=openai-compatible`, `JEB_EMBED_MODEL`,
  `JEB_EMBED_API_KEY` and the corresponding `JEB_EMBED_BASE_URL`.

The service checks the login before opening its listener. The local embedding
model warms up during startup. Use `GET /healthz` for liveness and
`GET /readyz` to recheck database privileges. Both probes are private and
do not require the bearer. A readiness failure returns 503. Routing must
respect this signal. Also verify an authenticated retrieval so that the
corpus and embedding provider are exercised.

If startup fails, check the `reason` field in the `Knowledge startup failed`
log. `forbidden_credentials` includes empty variables. `database_check` means
the connection or privilege query failed. `unsafe_database_role` means the
query ran and rejected the login. For `embedding_config`, check the provider
settings. For `embedding_warmup`, verify the local model cache. For
`listener`, check that the configured address and port are available.
The service omits credentials, file paths and driver messages from these logs.

## Rollout

1. If Pubchi currently calls Jeb's legacy endpoint, keep it running while
   deploying the reader on a separate private hostname. Do not start a
   second Jeb publisher.
2. From the private network, check readiness and send a known query to
   `POST /internal/knowledge/retrieve` with a JSON body such as
   `{"query":"Pubky homeserver"}` and a bearer token. Verify the returned
   sources and confirm a missing or invalid bearer returns 401. If Jeb is
   already running with an authenticated publisher, the
   [handoff preflight](../../scripts/ops/preflight-handoff.sh) also supports
   this probe. Supply all three Jeb health URLs as documented in the script,
   plus `KNOWLEDGE_PROBE_URL` and `PUBCHI_KNOWLEDGE_TOKEN`. Use
   `KNOWLEDGE_PRIVATE_HOST` for a Host override when probing by IP.
3. Set `PUBCHI_KNOWLEDGE_ENABLED=1`, the new token and
   `PUBCHI_KNOWLEDGE_URL=http://<knowledge-private-host>:8091/internal/knowledge/retrieve`
   on Pubchi. Verify a real retrieval through Pubchi. Keep port 8091 private.
4. Upgrade Jeb and remove the legacy listener settings and shared token from
   its environment. The new publisher has no Knowledge listener.
5. To disable the integration, set `PUBCHI_KNOWLEDGE_ENABLED=0` and restart
   Pubchi before stopping the reader. Jeb continues to use its local corpus.

## Local Compose

After provisioning the login and grants, export `KNOWLEDGE_DATABASE_URL`
using the Compose host `postgres`, set `PUBCHI_KNOWLEDGE_TOKEN` and set
`PUBCHI_KNOWLEDGE_ENABLED=1`. Start the reader with
`docker compose --profile knowledge up -d --wait knowledge`, then start
or recreate Pubchi. The reader listens on the internal hostname `knowledge`.
The default Compose configuration leaves this integration off.

## Local verification

The required `verify` job builds the Jeb and Knowledge images, checks their
contents without network access and runs an offline embedding probe.
Run the same commands locally from the repository root.

CI runs the same image pair against PostgreSQL 16 and 17. Each smoke test
creates an isolated Docker network and a disposable database. It applies
real Jeb migrations, applies grants twice,
checks unauthenticated and authenticated requests, verifies public results
from both full-text and vector search, and checks readiness after granting
and revoking schema, sequence, table, column and function privileges and
grant options. It also checks that the grant script rejects table and column
write privileges on the corpus and `EXECUTE` on a `SECURITY DEFINER`
function granted to `PUBLIC`.
Pass `17` as the third argument to check the Compose database version and
the `MAINTAIN` privilege, granted directly and through `PUBLIC`. The test removes its containers and network on exit.

```bash
docker build --target jeb -t jeb-check .
docker build -f Dockerfile.knowledge -t knowledge-check .
bash tests/docker/check-jeb-image.sh jeb-check
docker run --rm -i --network none --entrypoint node knowledge-check --input-type=module < tests/docker/assert-knowledge-image.mjs
bash tests/knowledge/reader-smoke.sh jeb-check knowledge-check 16
bash tests/knowledge/reader-smoke.sh jeb-check knowledge-check 17
```
