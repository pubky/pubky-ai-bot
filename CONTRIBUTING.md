# Contributing to Pubky AI Bot

[Jeb](apps/jeb/src/jeb-main.ts) publishes public replies. [Pubchi](apps/pubchi/README.md) verifies signed App requests and
returns results for the App to use. They share [Bot Kit](packages/bot-kit/src) and run independently with
[separate databases, migrations and credentials](docs/ops/deployment-topology.md).
The optional [Knowledge reader](docs/ops/knowledge.md) searches Jeb's corpus with
a restricted read-only connection.

## Check a change

From the repository root, install the exact Node version used by CI. These checks need no signing key or database.

```sh
nvm install "$(bash scripts/node-version.sh)"
ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci
npm run typecheck:standalone
npm run check:workspaces
npm run lint
npm run format:check
npm run build
npm run test:docker
```

Use the root lockfile for all installs. [Jeb](apps/jeb), [Pubchi](apps/pubchi), [Knowledge](apps/knowledge), [Bot Kit](packages/bot-kit) and the
[Pubchi schemas](packages/pubchi-schemas/README.md) are private npm workspaces.
Use the public `@pubky/bot-kit` subpaths in runtime code and the
`@pubky/pubchi-schemas` entry point for the App contract.
The build, type checks, Vitest, `npm run drafts` and `npm run pubchi` build the workspaces first.
Lint, precommit and content commands run `npm run build:shared` for Bot Kit and the schemas.
CI also checks workflows with actionlint and tracked shell scripts with ShellCheck.
Use `npm run build:knowledge` to compile the optional reader. See the [read-only database smoke test](docs/ops/knowledge.md#local-verification).
Use `npm run build:jeb` for the standalone Jeb runtime and its SQL migrations.
To check the final Linux image, including model assets and the operator entry point, run

```bash
docker build --target jeb -t jeb-check .
bash tests/docker/check-jeb-image.sh jeb-check
bash tests/docker/jeb-boot-smoke.sh jeb-check
```

The second script starts the image with its default `--role all` command on an internal Docker
network. It uses a disposable database, the pinned homeserver testnet and a Nexus stand-in,
waits for ingest, reason and publish to report ready, then checks a clean exit on SIGTERM.

The isolated builds `npm run build:pubchi` and `npm run build:pubchi-migrate`
compile from the [runtime](apps/pubchi/src/pubchi-main.ts) and [migrator](apps/pubchi/src/pubchi-migrate.ts)
entry points. See the [image checks](docs/pubchi-docker.md#verification).
Run `npm run build:workspaces` before using a standalone `tsx` consumer after a fresh
install or after editing either package.

`npm run check:workspaces` checks production imports against each package's own
dependencies and compares shared version pins across the root and the listed
workspaces. It also type-checks a standalone consumer with strict declaration
checks and runs it in Node against the compiled package and the App fixture.
Neither check needs a database.

Oxlint and Oxfmt check the full contents of changed TypeScript and JavaScript files, including untracked files.
Oxlint uses type information to catch unhandled promises and async callbacks in synchronous APIs.
Vitest rules catch focused tests. The Pubchi import boundary test also walks indirect imports with the Oxc parser. After committing, use `npm run quality:changed -- origin/main`
with an up-to-date base to check the branch.
Use `npm run lint:fix` and `npm run format` to apply fixes. CI uses `npm run quality:changed -- <base-commit>`
to check files changed since the merge base with `HEAD`. On creation or a force push, the deployment branch
uses `origin/main` as its base. Keep unrelated formatting out of your PR.
Run `npm run content:check` after editing the announcement.

The standalone typecheck covers the build, the operations scripts and the test files of Pubchi, Knowledge,
Jeb and `tests/integration`. Jeb test files listed under `exclude` in
[`apps/jeb/tsconfig.test.json`](apps/jeb/tsconfig.test.json) are not checked yet. The full
`npm run typecheck` also compiles the contract adapter and needs `../jeb-contract/types.d.ts`.

The Husky hook runs `npm run precommit` to fix and format staged TypeScript and JavaScript files and run the
standalone typecheck. Automatic setup skips linked worktrees to preserve shared Git settings.
Run that command manually if the hook is inactive.

## Test the affected service

Use [disposable test databases](docs/test-database.md) because tests clear data. Follow the [test setup](README.md#tests)
for the CI suite and the [evaluation setup](docs/evaluation.md#how-to-run) for the full `npm test` run.
For changes to Bot Kit, check both services.

## Open a pull request

Branch from `main` using a short name like `fix/jeb-retry`. Keep each PR focused on one change and
use a conventional title like `fix(jeb): preserve the reply on retry`. Open a draft while work is in progress.

Target `main`. In the [PR template](.github/PULL_REQUEST_TEMPLATE.md), describe the behaviour change, report what
you tested and flag any migration, configuration or App compatibility changes. Keep credentials, signed requests and
private content out of commits, issues and pull requests.

Dependabot updates the Node tag and digest in all four Dockerfiles together. The first `FROM` in
[`Dockerfile`](Dockerfile) supplies the exact version to CI and the App smoke test.
For a minor, patch or digest update, review the image changes and run `npm run test:docker`.
Keep [`.nvmrc`](.nvmrc) on the supported major. Raise the minimum in `package.json` and
`package-lock.json` when an older runtime must be excluded. Major upgrades require a separate review.
