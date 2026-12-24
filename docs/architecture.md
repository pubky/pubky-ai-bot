# Runtime and workspace boundaries

This repository uses npm workspaces and one lockfile. The release scope for
Jeb is independent of Pubchi and Knowledge. A Jeb rollout requires its own
database, a bot identity and one active publisher. Start with the
[Jeb staging guide](ops/jeb-staging.md). The [deployment topology](ops/deployment-topology.md)
covers process configuration, database permissions and network access.

## Who owns each operation?

| Operation | Owner | Persistence and authority |
| --- | --- | --- |
| Discover a mention | [Jeb ingest](../apps/jeb/src) | Reads Nexus and records the cursor, deduplication claim and work item in Jeb's database. |
| Generate a reply or schedule a weekly post | [Jeb engine](../apps/jeb/src/engine) and [weekly scheduler](../apps/jeb/src/weekly) | Reasoning records evidence and queues publication. Jeb owns its persona, prompts and retry policy. |
| Publish and reconcile | Jeb publisher | Uses the bot identity and durable write targets. The account's writer epoch controls the output format. Both v0 and v1 inputs are supported. |
| Answer an App request | [Pubchi](../apps/pubchi/README.md) | Checks the signature and replay protection, charges its own budgets and returns a response. The App controls user actions. Pubchi has no bot signing key. |
| Index and search the corpus | Jeb and the optional [Knowledge reader](ops/knowledge.md) | Jeb ingests documents and searches its own tables. Knowledge uses a dedicated read-only login and exposes public results through an authenticated private HTTP endpoint. Pubchi can use that endpoint without access to Jeb's database. |

Jeb and Pubchi own separate migration histories and separate databases.
The Knowledge reader uses Jeb's database.

Of Jeb's three workers, the publisher alone signs with the bot key. Under the
supervisor (`--role all`) the parent process reads the key as well: it checks
it against `JEB_BOT_PK` and passes it to the publish child. Ingest and reason
receive no key material and refuse to start if any is present. Operator
commands that write as the bot also read the key: the standalone `--role tags`
command, [`scripts/post.ts`](../scripts/post.ts) and
[`scripts/profile.ts`](../scripts/profile.ts). The
[`jeb-main.ts`](../apps/jeb/src/jeb-main.ts) entry point decides which roles
load it. See the [handover runbook](ops/infra-handoff.md) before moving an
identity between deployments.

## Where does a change belong?

- Keep application configuration, orchestration and deployment policy in
  `apps/`. The autonomous mention engine belongs to Jeb. Pubchi has its own
  request lifecycle and entry point.
- Put reusable clients, model adapters and query logic in
  [Bot Kit](../packages/bot-kit/README.md). Applications supply settings,
  limits, switches and database access. Kit owns no database. When shared SQL
  changes, exercise it against each applicable app's migrated schema in the
  [SQL contract tests](../tests/integration/bot-kit/sql-contract.test.ts).
- Keep wire types and parsers in the private
  [Pubchi schemas workspace](../packages/pubchi-schemas/README.md).
  The App lives in a separate repository and has its own browser implementation.
  Check the shared signing vectors and the App smoke test when changing the wire format.

## How CI checks the boundaries

[Import checks](../apps/pubchi/src/import-boundary.test.ts) cover application
code and tests. Keep cross-application scenarios in `tests/integration/`.
[Dockerfile checks](../tests/docker/assert-pubchi-dockerfiles.mjs) compare
each image's workspace dependencies with its allowed set. Container tests
also check installed files, startup and the Knowledge reader's permissions.

Pull requests use a pinned App revision for the [signed request smoke test](../tests/docker/pubchi-app-smoke.sh).
A separate [weekly and manual workflow](../.github/workflows/pubchi-app-compatibility.yml)
checks the current head of [App #3044](https://github.com/pubky/pubky-app/pull/3044)
while it is open in the official repository. After merge it checks the App's
default branch. It skips a closed, unmerged PR or a head from a fork.
