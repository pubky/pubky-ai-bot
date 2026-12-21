# `@pubky/pubchi`

[Start Pubchi locally without Jeb](../../docs/pubchi-docker.md#local-pubchi-without-jeb) using the dedicated Compose stack.

Pubchi verifies App-signed requests against public homeserver state. It can
answer questions, suggest tags and return drafts and feed proposals. The App
decides what to publish or save. The gateway holds no Pubky signing key or
user session. See the [wire contracts](../../packages/pubchi-schemas/README.md),
[database startup order](../../docs/pubchi-docker.md#database-startup-order)
and [required settings](../../docs/pubchi-phase0-service.md#staging-vs-production).

Send a signed `RequestObjectV2` with its hashed body to `/v1/query` or
`/v1/feed`. The gateway checks the API audience and, when available, the
enrolled bot's key generation. At `PUBCHI_V1_SUNSET` it starts rejecting V1
requests. The endpoint paths and feed proposal versions are independent of
the signed request version.

For requests such as “build a feed of bitcoin posts from people I follow”,
`/v1/query` returns the proposal directly, using the same validation as
`/v1/feed`. Ask returns `FeedProposalV2` when `PUBCHI_FEED_PROPOSAL_V2=1`
and `FeedProposalV1` otherwise. Direct `/v1/feed` requests also need
`body.proposal_version: 2` to receive V2. Both paths return `FEED_DISABLED`
when feed generation is paused. The App opens the proposal in its feed builder.
The service never writes or installs the feed.

## Tag suggestion snapshots

Pubchi reads the current public Social v1 object on the owner's homeserver before suggesting tags. It hashes the decoded profile or latest post version using the App's projection. For articles this includes the stored article envelope. Nexus supplies tag and graph metadata. A missing public target yields an empty suggestion list and a null snapshot. A failed homeserver read yields `UPSTREAM_UNAVAILABLE`.

Two opt-in checks run in `apps/pubchi/src/tags-golden.test.ts`.

- `C5_NEXUS_CHECK=1` compares the 50 index projections in `fixtures/c5-golden-manifest.json` with their staging Nexus v1 responses.
- `C5_GOLDEN=1` evaluates the same cohort plus three migrated Social v1 objects in `fixtures/c5-homeserver-snapshots.json`, including an article, a note and a profile. It reports verified, unavailable and updated targets separately in `/tmp/pubchi-c5/svc/golden-report.json`. A legacy-only or deleted target contributes zero suggestions. If a migrated target has changed, any new suggestions carry its current homeserver hash. Transport or decoding failures make the live check fail.

## Threat model notes (device delegation)

### Authorization model (location, not owner signature)

A `DeviceDelegationV1` is authorized because it is published at
`pubky://U/pub/app.pubchi/v1/devices/<D>.json`. Only a session that can write
U's `/pub/app.pubchi/v1/` path can put it there. The gateway never checks an
owner signature and never opens a session; it only `GET`s that public URI
(`homeserver-read.ts`) and then:

- compares the `owner` *claim* to the URI owner (`DELEGATION_OWNER_MISMATCH`)
- verifies the `signature` as a **device self-signature** over the canonical
  unsigned object (`verifyPubkySignature(signer, …)` — D, not U)

Possession of the file on U's homeserver is the authorization. The device
signature only binds the bytes to D so a swapped document cannot name a
different key than the one that signed it.

### Enrollment-state oracle and fetch amplification (signer-bearing requests)

A request may carry an attacker-minted `signer` naming an arbitrary victim
`asker`. The signature verifies against the attacker's own key, so everything
after signature verification is attacker-reachable work.

- **One opaque code.** Until the signer is proven authorized by a verified
  `DeviceDelegationV1`, every post-signature authorization failure — not
  enrolled, wrong bot, asker/bot mismatch, missing/expired/forbidden/invalid
  delegation — returns the same `UNAUTHORIZED` (403) with a body of exactly
  `{ "error": "UNAUTHORIZED" }`. The precise reason is kept only in the
  server-side structured log (`cause`, e.g. `enrollment:TENANT_NOT_ENROLLED`,
  `delegation:DELEGATION_NOT_FOUND`). `UPSTREAM_UNAVAILABLE` (503) stays
  distinct because it reveals nothing about the victim. Root-signed callers
  (no `signer`, key ownership proven by the signature) keep the legacy codes.
- **Per-owner fetch budget.** The [tenant resolver](src/tenant.ts) allows a
  burst of 24 homeserver GETs per owner per process and refills at 30 GETs
  per minute. A cold request can use four tokens for `bot.json`, the binding,
  config and device delegation. Cache hits cost no tokens.
- **Caching.** Both enrollment and delegation cache successful reads for
  15 seconds after completion, authoritative misses for 3 seconds and
  upstream failures for 5 seconds.
- **Memory caps.** Delegation cache: 1024 entries
  (`DELEGATION_CACHE_MAX_ENTRIES`); enrollment cache: 4096
  (`TENANT_CACHE_MAX_ENTRIES`); fetch-bucket key space: 10 000 keys. Expired
  entries are dropped on insert and the oldest entries are evicted beyond the
  cap, so attacker-chosen keys cannot pin memory.

### Revocation bound

The gateway rechecks owner, bot, purpose and expiry on every delegation cache
hit. A read already in progress at revocation can take up to 5 seconds before
the 15-second cache window begins. Allow **up to 20 seconds** for a device
revocation. Delegations have 60 seconds of expiry tolerance. V2 requests
expire at their signed deadline without that grace period.

### Cutover switch

`PUBCHI_REQUIRE_DEVICE_SIGNER=1` rejects requests lacking a `signer`
(`UNAUTHORIZED`, 403). This defaults to off for both request versions.
`PUBCHI_DELEGATION_CAP_AT` limits delegations created from that instant
onward to seven days. The schema itself allows up to 30 days.

### Fail-closed library path

`verifyRequestObjectV1` (schemas package) has no delegation context and
rejects signer-bearing requests with `DELEGATION_INVALID`; only the
delegation-aware gateway path in this package authorizes device signers.
