# `@pubky/pubchi`

Pubchi verifies App-signed requests against public homeserver state. It can
answer questions, suggest tags and return drafts and feed proposals. The App
decides what to publish or save. The gateway holds no Pubky signing key or
user session. See the [wire contracts](../pubchi-schemas/src) and
[database and runtime setup](../../docs/pubchi-docker.md).

For requests such as “build a feed of bitcoin posts from people I follow”,
`/v1/query` returns the proposal directly, using the same validation as
`/v1/feed`. Ask returns `FeedProposalV2` when `PUBCHI_FEED_PROPOSAL_V2=1`
and `FeedProposalV1` otherwise. Both routes return `FEED_DISABLED` when
the feed switch is on. The App opens the proposal in its feed builder.
The service never writes or installs the feed.

## Tag suggestion snapshots

Pubchi reads the current public Social v1 object on the owner's homeserver before suggesting tags. It hashes the decoded profile or latest post version using the App's projection. For articles this includes the stored article envelope. Nexus supplies tag and graph metadata. A missing public target yields an empty suggestion list and a null snapshot. A failed homeserver read yields `UPSTREAM_UNAVAILABLE`.

Two opt-in checks run in `src/pubchi/tags-golden.test.ts`.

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
- **Per-victim fetch budget.** Outbound homeserver fetches are token-bucketed
  per target `asker`/`owner` identity (`ASKER_FETCH_BURST = 4`, refill
  `ASKER_FETCH_RPS = 2/60s`), not per client IP — so one victim cannot be
  fanned out against no matter how many source IPs ask. Cache hits never
  consume the budget. Residual bound: **at most 4 fetches in a burst, then 2
  per 60s, per victim identity**.
- **Caching.** Positive delegation results: 15s (`DELEGATION_CACHE_MS`).
  Authoritative negatives (404 / unparsable doc): 60s
  (`DELEGATION_MISS_CACHE_MS`). Upstream blips: 30s
  (`DELEGATION_NEGATIVE_CACHE_MS` / `TENANT_NEGATIVE_CACHE_MS`). Enrollment
  results: 15s (`PUBCHI_TENANT_CACHE_MS`).
- **Memory caps.** Delegation cache: 1024 entries
  (`DELEGATION_CACHE_MAX_ENTRIES`); enrollment cache: 4096
  (`TENANT_CACHE_MAX_ENTRIES`); fetch-bucket key space: 10 000 keys. Expired
  entries are dropped on insert and the oldest entries are evicted beyond the
  cap, so attacker-chosen keys cannot pin memory.

### Revocation bound

Owner/bot/purpose/expiry are re-verified on every delegation cache hit, so the
only staleness is the cached document itself. After an owner revokes or
replaces a device delegation on their homeserver, the service honors the old
one for **at most 15s** (`DELEGATION_CACHE_MS`); the subsequent fetch observes
the revocation and the negative is cached for 60s. Delegation expiry itself is
enforced with the same 60s clock-skew allowance as the request path.

### Cutover switch

`PUBCHI_REQUIRE_DEVICE_SIGNER=1` rejects any request lacking a `signer`
(`UNAUTHORIZED`, 403). Default OFF (unset or any other value): legacy
root-signed requests stay accepted during the beta. This matches
`@pubky/pubchi-schemas` README exactly.

### Fail-closed library path

`verifyRequestObjectV1` (schemas package) has no delegation context and
rejects signer-bearing requests with `DELEGATION_INVALID`; only the
delegation-aware gateway path in this package authorizes device signers.
