# `@pubky/pubchi-schemas`

Versioned Zod contracts for Pubchi requests, public state, answers and feed proposals.

## Local development

This private Node.js workspace shares the repository lockfile. Run commands from
the repository root. After `npm ci`, use `npm run build:schemas` to emit ESM
and TypeScript declarations under `packages/pubchi-schemas/dist`. The backend
imports `@pubky/pubchi-schemas` through its single public entry point.
Keep test vectors and fixtures out of the runtime package.

With the [disposable test databases](../../docs/test-database.md) configured, run
`npx vitest run packages/pubchi-schemas/src apps/pubchi/src/pubchi-request-v2.test.ts`
to check both the source and the compiled package against the signing vectors.
The [Docker smoke test](../../tests/docker/pubchi-app-smoke.sh) uses the App's
own signer. The App still maintains a separate browser implementation.

## Versioning

Signed requests and feed proposals each support V1 and V2. Select their versions independently. Answers, query results, delegations and public state remain V1.

| Object | Parser |
| --- | --- |
| Signed request | `parseRequestObjectV1` or `parseRequestObjectV2` |
| Feed proposal | `parseFeedProposal` dispatches by version |
| Answer or query result | `parsePubchiAnswerV1` or `parseQueryResultV1` |

[`parseBySchema`](src/parse.ts) handles only V1 requests and feed proposals. Strict schemas reject unknown fields (`UNKNOWN_FIELD`), so coordinate schema additions with clients. The ask body accepts extra fields, but its optional conversation and target have strict shapes. Bot, config and feed definition documents allow extensions and undergo public-state screening and a 64 KiB size check.

## Path constants

Exported from [`PATHS` and helpers](src/paths.ts). Relative paths are under owner U.

| Object | Path / URI |
| --- | --- |
| Manifest | `/pub/app.pubchi/v1/manifest.json` |
| Canonical bot | `/pub/app.pubchi/v1/bot.json` (`botUri`) |
| Config | `/pub/app.pubchi/v1/config.json` |
| Interests | `/pub/app.pubchi/v1/interests.json` |
| Formats | `/pub/app.pubchi/v1/formats.json` |
| Feed definition | `/pub/app.pubchi/v1/feeds/<feed-id>.json` |
| Follower snapshot | `/pub/app.pubchi/v1/follower-snapshots/<unix-seconds>.json` |
| What I missed cursor | `/pub/app.pubchi/v1/cursors/what-i-missed.json` |
| Request binding | `/pub/app.pubchi/v1/requests/<request-id>.json` |
| Suggestion | `/pub/app.pubchi/v1/suggestions/<suggestion-id>.json` |
| Run receipt | `/pub/app.pubchi/v1/runs/<run-id>.json` |
| **U → B binding** | `pubky://U/pub/app.pubchi/v1/bots/B.json` (`ownerBindingUri`) |
| **U device delegation** | `pubky://U/pub/app.pubchi/v1/devices/D.json` (`delegationUri`) |
| **B → U side** | `pubky://B/pub/social/v1/profile.json` with `automation.operator = U` (`botProfileUri`) |

Manifest entries must be allowlisted. Paths with `..`, `%`, `?`, `//`, `\\`, or a `pubky://` prefix are `PATH_FORBIDDEN`.

## Schemas

### `TenantV1` (`pubchi-tenant`)

The service resolves this pair from the owner's public enrollment.

- `bot` / `owner` — z32 pubkys
- `key_generation` — positive integer when available from `bot.json`
- `tier` — `read-only`, `assisted` or `autonomous`. The gateway caps the effective tier at `assisted`.
- `brain` — hosted Moonshot with a null endpoint or self-hosted OpenAI-compatible / Ollama with an HTTP(S) endpoint. The gateway serves self-hosted endpoints only on loopback.
- `budgets` — fixed [`TIER_BUDGETS[tier]`](src/tenant.ts). `PHASE0_BUDGETS` is the read-only set.
- `created_at` / `updated_at` / `version: 1`

### Signed requests

Both versions sign the canonical JSON of the unsigned object with Ed25519 using `signer ?? asker`. The common fields are `asker`, optional `signer`, `bot`, `purpose`, `body_sha256` (hash of the canonical JSON body), `issued_at`, `expires_at`, `nonce` (32 bytes in lowercase hex) and `signature`. The lifetime must be positive and at most 600 seconds. Both versions tolerate `issued_at` up to 60 seconds in the future.

**`RequestObjectV2`** uses `schema: "pubchi-request-object-v2"` and `version: 2`. It adds the API origin `audience`, positive integer `key_generation` and optional signed `context`. The served purposes are `ask`, `who-tagged-me` and `build-feed`. V2 rejects `now > expires_at` without an expiry grace period.

`verifySignedRequestObjectV2` checks the signature, timestamps and body hash. The [gateway](../../apps/pubchi/src/http.ts) passes `consumeNonce: false`, checks audience, purpose, enrollment, available key generation and any device delegation, then consumes the nonce. `PUBCHI_REQUIRE_DEVICE_SIGNER=1` requires a signer for either version.

**`RequestObjectV1`** uses `schema: "pubchi-request-object"` and `version: 1`. At or after `PUBCHI_V1_SUNSET` the gateway rejects V1 with `VERSION_UNSUPPORTED`. The HTTP paths stay under `/v1/`.

`verifyRequestObjectV1` is the **root-only** verifier: it fails closed with `DELEGATION_INVALID` when a `signer` is present, because it has no delegation context and would otherwise silently skip the device policy. Signer-bearing requests must go through the delegation-aware gateway path (enrollment + `DeviceDelegationV1`).

`verifyRequestObjectV1` checks, each with its own code:

| Check | Code |
| --- | --- |
| Schema | `SCHEMA_INVALID` / `UNKNOWN_FIELD` / … |
| Signature by `asker` | `SIGNATURE_INVALID` |
| `issued_at` more than 60s in the future | `CLOCK_SKEW` |
| `now > expires_at + 60s` | `REQUEST_EXPIRED` |
| TTL or `expires_at <= issued_at` | `REQUEST_MALFORMED` |
| Canonical body hash | `BODY_HASH_MISMATCH` |
| `asker !== tenant.owner` | `ASKER_MISMATCH` |
| `bot !== tenant.bot` | `BOT_MISMATCH` |
| `signer` present (fail closed; use the delegation-aware path) | `DELEGATION_INVALID` |
| `NonceStore.consume` replay | `NONCE_REPLAY` |

Signing uses Node `crypto` Ed25519. Verification decodes Pubky identifiers with `@synonymdev/pubky` `PublicKey`. The package exports `MemoryNonceStore` and the `NonceStore` interface.

The graph object at `/pub/app.pubchi/v1/requests/<id>.json` is `RequestBindingV1` (`pubchi-request`): hash, capability, expiry — no body, nonce, or session material.

### `DeviceDelegationV1` (`pubchi-device-delegation`)

Public object at `pubky://U/pub/app.pubchi/v1/devices/<D>.json` (`delegationUri`). It binds one device key D to one bot B. Its `purposes` must be a non-empty, duplicate-free subset of the three served purposes. The schema allows up to 30 days. The gateway limits delegations created at or after `PUBCHI_DELEGATION_CAP_AT` to seven days for either request version.

**Authorization is the object's location, not an owner signature.** Only a session with write capability on U's `/pub/app.pubchi/v1/` path can publish or delete that file. Possession of the file on U's homeserver is the authorization. The Pubchi process never holds a session; it only `GET`s the public URI.

**D signs the delegation.** The signed bytes are UTF-8 `canonicalJson({ schema, version, owner, signer, bot, purposes, created_at, expires_at })`. After verifying the signed request and route, the gateway can fetch this object in parallel with enrollment. `verifyDeviceDelegationV1` checks the owner against the URI owner, signer, bot, purpose, timestamps and D's signature. Delegation failures do not consume the request nonce.

Delegations expire when `now > expires_at + 60s`. A `created_at` more than 60 seconds in the future is rejected (`DELEGATION_INVALID`).

The homeserver operator can forge this delegation because it already has the existing U→B enrollment trust; this contract does not create a new server trust domain. The keyless Pubchi process remains keyless.

### `FeedProposalV1` (`pubchi-feed-proposal`)

The service validates the proposed settings with `pubky-social-specs` `validateFeed`. The proposal uses `short` and `long` for the Social v1 stored kinds `note` and `article`. The two-hop bitcoin vector uses `reach: "wot"`.

Additional V1 checks include

- `sort` / `content` / `reach` equal to `likes` → `FEED_UNSUPPORTED_LIKES`
- `reach: "followers"` → `FEED_UNSUPPORTED_REACH` (specs accepts it; the App mapper does not)

### `FeedProposalV2` (`pubchi-feed-proposal`)

V2 adds `mode`, `target_feed_id` and `mapping` to a proposal with a `FeedDraftV2` in `feed`. The draft requires a name and icon. Each of `tags` and `domain_tags` accepts up to five strings of at most 20 characters. A proposal with `reach: "followers"` or `content: "unknown"` cannot claim an `exact` mapping. See [feed selection and mapping](../../docs/pubchi-phase0-service.md#feedproposalv2-catalog-and-mapping).

### `QueryResultV1` (`pubchi-query-result`)

Evidence envelope for “who tagged me?”, scoped to owner `U`:

- `items[]` with `label`, public Social v1 `source_uri`, public Social v1 `subject_uri` under `U`, `claimant_count`
- `tool_trace_summary` (`tools`, `call_count`, `truncated`) — not raw tool payloads
- `scope_owner` must equal `owner`

Private data, session, key material, and raw provider prompt fields are rejected.

### C5 tag-suggestion answer contract

An ask target identifies a public Social v1 profile or a versionless post. The snapshot hashes the target kind, URI and owner plus the profile name and nullable bio or the stored post content and kind. Public evidence can also identify a specific post version. Feeds, bookmarks, and mutes are excluded from Social evidence.

`scope.filters` accepts up to ten strings of at most 160 characters each.

### C6 draft-post answer contract

Frozen v2 purpose `ask`. `section` is `"draft_post"` together with a strict `draft_post` object (`content`, `kind`, `rationale`, `evidence`, optional `tags`/`parent_uri`). Caps: short content 2000 code points, long 49878, rationale 120, tags 0–5 C5 labels. Unknown keys including `attachments` are `UNKNOWN_FIELD`. C5 and C6 are mutually exclusive. The service emits the answer only; receipts and publish stay in the App.

### Common envelope + Manifest

`CommonEnvelopeV1`: `schema`, `version`, `bot`, `owner`, `updated_at`.

`ManifestV1`: envelope plus `objects[]` of `{ path, schema, version, bytes, sha256 }`.

`OwnerBindingV1` is the U → B reciprocal object (`status`: `active` | `revoked`).

## Who consumes what

The App sends the signed request and body. The service resolves the tenant from public enrollment and authorizes the request. The App validates the result and handles any owner-approved writes.

| HTTP path | Purpose | Successful result |
| --- | --- | --- |
| `/v1/query` | `who-tagged-me` | `QueryResultV1` |
| `/v1/query` | `ask` | `PubchiAnswerV1` or a feed proposal |
| `/v1/feed` | `build-feed` | `FeedProposalV1` or `FeedProposalV2` |

## Out of scope (service-level Phase 0 proof gate 7)

These are not schema/verifier concerns and have no fixtures here:

- Scout outage
- Prompt injection

## Error codes

See [schema and verifier codes](src/codes.ts) and [gateway codes and HTTP statuses](../../apps/pubchi/src/codes.ts).

## Fixtures

`fixtures/valid/*.json` must parse (and verify when a sidecar `.meta.json` sets `verify: true`).

`fixtures/invalid/*.json` must fail with the `ERROR_CODE` in the filename (`kind__CODE__slug.json`). Verifier-only cases carry a `.meta.json`.

Regenerate: `npx tsx packages/pubchi-schemas/scripts/generate-fixtures.ts`.

## Gate proof

Negative evidence: the first hex digit of `signature` on `fixtures/valid/request-object__who-tagged-me.json` was flipped `9` → `8`. The fixture walk failed. The byte was restored. The walk passed.

### Corrupted (expect fail)

```
 ❯ packages/pubchi-schemas/src/fixtures.test.ts (31 tests | 1 failed) 59ms
   × fixture walk > parses valid/request-object__who-tagged-me.json 7ms
     → expected 'SIGNATURE_INVALID' to be 'ok' // Object.is equality

AssertionError: expected 'SIGNATURE_INVALID' to be 'ok' // Object.is equality
Expected: "ok"
Received: "SIGNATURE_INVALID"

 Test Files  1 failed (1)
      Tests  1 failed | 30 passed (31)
   Duration  573ms
```

### Restored (expect pass)

```
 ✓ packages/pubchi-schemas/src/fixtures.test.ts (31 tests) 26ms

 Test Files  1 passed (1)
      Tests  31 passed (31)
   Duration  358ms
```
