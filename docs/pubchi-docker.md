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
Build context copies `package.json`, `package-lock.json`, `tsconfig.json`,
`tsconfig.build.json`, `packages/bot-kit`, `packages/pubchi`,
`packages/pubchi-schemas`, and `src`. After copy, the build replaces the
`src/bot-kit`, `src/pubchi`, and `src/pubchi-schemas` host symlinks with real
trees from `packages/*/src` so `tsc` does not depend on symlink resolution.

`npm run build` still compiles `src/main.ts`. That file statically imports the
Jeb ingest/reason/publish/knowledge graph, so omitting those `src/` modules
would fail the typecheck even though the container default command never
starts those roles. The build omits the `packages/jeb` stub, `sources.yaml`,
embedding warmup, kill-switch drill compile and `/app/.cache/jeb-models`.

Runtime stages run as uid `10001` (`jeb`), copy production `node_modules` +
`dist` + `package.json` only, set `NODE_ENV=production`, and do not set or
copy credentials.

Static check (no Docker daemon):

```bash
node tests/docker/assert-pubchi-dockerfiles.mjs
```
