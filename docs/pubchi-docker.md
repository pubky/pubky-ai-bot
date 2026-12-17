# Dedicated Pubchi Dockerfiles

Select a dedicated Dockerfile for each service. These builds work without a
Docker `--target` setting.

| Service | IaC `dockerfilePath` | Final image default |
| --- | --- | --- |
| Public Pubchi runtime | `Dockerfile.pubchi` | `ENTRYPOINT ["node", "dist/main.js"]` `CMD ["--role", "pubchi"]` |
| Pubchi migrator | `Dockerfile.pubchi-migrate` | `ENTRYPOINT ["node", "dist/main.js"]` `CMD ["--role", "pubchi-migrate"]` |

The root `Dockerfile` defaults to Jeb with `--role all`.

`railway.pubchi.toml` and `railway.pubchi-migrator.toml` are legacy/dev
references. Check the actual service build and startup settings against the
table before deploying.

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

Both files pin every stage to the same verified Node digest as `Dockerfile`.
The build copies the root manifests and `packages/pubchi-schemas/package.json`
before `npm ci`. It then copies the sources and replaces the `src/bot-kit`
and `src/pubchi` symlinks with their source trees. TypeScript builds the
schema workspace before the application.

`npm run build` still compiles `src/main.ts`. That file statically imports the
Jeb ingest/reason/publish/knowledge graph, so omitting those `src/` modules
would fail the typecheck even though the container default command never
starts those roles. The build omits the `packages/jeb` stub, `sources.yaml`,
embedding warmup, kill-switch drill compile and `/app/.cache/jeb-models`.

Runtime stages run as uid `10001` (`jeb`) with `NODE_ENV=production`. They
include production dependencies, the compiled application and its manifest.
The schema manifest and compiled output stay under `/app/packages/pubchi-schemas`
so npm's workspace link in `node_modules` resolves after pruning. The images
contain no deployment credentials.

Static check (no Docker daemon):

```bash
node tests/docker/assert-pubchi-dockerfiles.mjs
```
