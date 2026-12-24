# Dedicated Pubchi Dockerfiles

Select a dedicated Dockerfile for each service. These builds work without a
Docker `--target` setting.

| Service | IaC `dockerfilePath` | Final image default |
| --- | --- | --- |
| Public Pubchi runtime | `Dockerfile.pubchi` | `node dist/pubchi-main.js` |
| Pubchi migrator | `Dockerfile.pubchi-migrate` | `node dist/pubchi-migrate.js` |

Use the image defaults. **Remove or update any external startup command that
calls `dist/main.js` before deployment.** Each image accepts its own legacy
`--role` argument and rejects other roles. The combined local build keeps
`node dist/main.js --role pubchi` and `--role pubchi-migrate` as aliases.

The root `Dockerfile` builds only Jeb and defaults to `--role all`. It has no
Pubchi target. A build setting that still passes `--target pubchi` fails, so
point it at `Dockerfile.pubchi` instead.

`railway.pubchi.toml` and `railway.pubchi-migrator.toml` are legacy/dev
references. Check the actual service build and startup settings against the
table before deploying.

## Local Pubchi without Jeb

Use Docker Compose 2.24.4+ from the repository root. In a local, ignored
`.env.local` file, set `PUBCHI_POSTGRES_PASSWORD` and `PUBCHI_RUNTIME_PASSWORD`
to **different** values. Generate each once with `openssl rand -hex 24`. Keep them
stable across restarts. Provide `JEB_MODEL_API_KEY` for the default hosted model.
The `JEB_MODEL_*` settings are shared provider configuration. No bot identity,
signing key, Jeb database or Knowledge reader is required.

```sh
docker compose --env-file .env.local -f compose.pubchi.yml up -d --build pubchi
curl --fail http://127.0.0.1:3015/healthz
```

Wait for `/healthz` to return HTTP 200 before sending a request. The default
App origins are `http://localhost:3000` and `http://localhost:3001`. The database
listens on `127.0.0.1:5433`. Set `PUBCHI_POSTGRES_PORT` to another free port if needed.

The local Postgres image creates `pubchi_migrator` as its bootstrap administrator.
After migration the one-shot `pubchi-grants` job creates `pubchi_runtime` if absent
and applies the same table grants as a managed deployment. The service receives
only that restricted URL. This replaces the old `PUBCHI_RUNTIME_DB_URL` override.
For an existing volume keep the original owner password and use the existing
runtime password if that role is already present. Startup does not rotate passwords.

To stop just these services run
`docker compose --env-file .env.local -f compose.pubchi.yml down`. This keeps
the database volume. The root Compose file includes both stacks and retains their
service names and volumes. Use `-f compose.jeb.yml` to start Jeb separately.

## Database startup order

1. Provision a dedicated Pubchi database with `ops/sql/bootstrap-pubchi-init.sql`.
   Restore any existing Pubchi archive before running the migrator.
2. Run the migrator once with the `pubchi_migrator` owner's `DATABASE_URL`
   as its only application setting. It applies `pubchi-migrations/*.sql`
   and records filenames and checksums in `public.pubchi_migrations`.
3. After exit 0, apply `ops/sql/bootstrap-pubchi-grants.sql`. Start the runtime
   with the `pubchi_runtime` user's `DATABASE_URL` and its own service settings.
   It checks the ledger and required tables before accepting requests.

Keep both Pubchi roles separate from Jeb's database and signing keys.
See [deployment topology](ops/deployment-topology.md) for the grants and
restore procedure.

## What the images contain

Both builds use the root Node digest, npm lockfile and private workspaces.
Each TypeScript project starts at one entry point and compiles its imports.
The final images run as `pubchi` (UID 10001). They include the Pubchi SQL
files and pruned dependencies. Only the runtime ships the compiled
schemas. Both processes verify SQL checksums against the ledger. Only the
migrator applies migrations.

Neither image includes Jeb's CLI, signing-key loader, publisher, worker loops,
personas, SQL migrations or local embedding model. The migrator also omits
the HTTP gateway, Scout schema and AI SDK.

## Verification

Run the static checks without a Docker daemon.

```bash
npm run test:docker
```

Run the isolated builds to inspect the local output.

```bash
npm run build:pubchi
npm run build:pubchi-migrate
```

The outputs are `apps/pubchi/dist/` and `apps/pubchi/dist-migrate/` respectively.
Each Dockerfile copies its own output into `/app/dist/`.

Run `bash tests/docker/pubchi-app-smoke.sh` to inspect both final images,
exercise the migration and grants, then verify an App-signed request and
replay rejection. The SDK writer test uses a disposable build stage. The
Pubchi reader receives only the test account's public identifier.
