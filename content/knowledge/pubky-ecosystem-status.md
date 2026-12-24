# Pubky ecosystem status (as of 22 December 2026)

This page lists what is released or running in public today across Pubky and the Synonym stack, with the latest public version and date of each part. Versions come from GitHub releases, crates.io and npm on 22 December 2026. Newer releases may exist; check the linked release pages before quoting a version as current.

## Launched and in public use

| Component | What it does | Latest public version | Source |
| --- | --- | --- | --- |
| Pubky App | Social app at pubky.app: posts, tags, follows, feeds, collections, paid posts (Locks), Shop section | v1.15.1, 1 Dec 2026 | [releases](https://github.com/pubky/pubky-app/releases) |
| Pubky Homeserver | Per-user storage server with public-key sign-up, sign-in and app grants | v0.20.0, 9 Dec 2026 | [releases](https://github.com/pubky/pubky-homeserver/releases) |
| Pubky SDK | Rust crate `pubky`, npm `@synonymdev/pubky` | 0.20.0, 9 Dec 2026 | [crate](https://crates.io/crates/pubky), [npm](https://www.npmjs.com/package/@synonymdev/pubky) |
| PKARR | Signed DNS records for public keys on the Mainline DHT, plus relays | v9.0.0, 9 Nov 2026 | [releases](https://github.com/pubky/pkarr/releases) |
| Mainline | Rust BitTorrent Mainline DHT client and node | v8.0.1, 30 Sep 2026 | [releases](https://github.com/pubky/mainline/releases) |
| HTTP Relay | Store-and-forward message relay that Pubky sign-in links use to hand off grants | v0.8.1, 12 Nov 2026 | [releases](https://github.com/pubky/http-relay/releases) |
| Pubky Noise | Encrypted peer-to-peer messages between homeservers (Noise NN/XX) | v0.1.0, 16 Oct 2026 | [releases](https://github.com/pubky/pubky-noise/releases) |
| Pubky Ring | Mobile key manager that approves app access | v2.1, 25 Nov 2026 | [releases](https://github.com/pubky/pubky-ring/releases) |
| Pubky Passport | Browser signer with Continue with Google, at passport.pubky.app | v1.3.2, 1 Dec 2026 | [releases](https://github.com/pubky/pubky-passport/releases) |
| Homegate | Optional sign-up verification for a homeserver | v0.3.1, 26 Nov 2026 | [releases](https://github.com/pubky/homegate/releases) |
| Pubky Nexus | Indexer and API behind feeds, search and tags (nexus.pubky.app); `/v1` is current, `/v0` is deprecated | live instance reports 0.4.1; last GitHub release v0.3.1, 20 Feb 2025 | [repo](https://github.com/pubky/pubky-nexus), [info](https://nexus.pubky.app/v1/info) |
| Nexus Scout | Read-only Cypher gateway for AI agents (nexus-scout.pubky.app) | no versioned release | [repo](https://github.com/pubky/nexus-scout) |
| Social data specs | Data formats for profiles, posts, tags, follows (crate and npm `pubky-social-specs`) | 1.0.0, 7 Dec 2026 | [releases](https://github.com/pubky/pubky-social-specs/releases) |
| Paykit | Payment discovery and private payment exchange over Pubky (`paykit-lib`, `paykit-sdk`, Swift and Kotlin bindings) | v0.1.0, 16 Oct 2026; prereleases v0.1.1-rc10 (17 Dec) and v0.2.0-rc3 (22 Dec) | [releases](https://github.com/pubky/paykit-rs/releases) |
| Paykit Server | Receiver-side service that verifies payments for Locks invoices | v0.1.0, 17 Oct 2026 | [releases](https://github.com/pubky/paykit-server/releases) |
| Pubky Locks | Paid access to content on the creator's homeserver | v0.1.0, 17 Oct 2026; npm `@synonymdev/locks-sdk` 0.1.0 | [releases](https://github.com/pubky/locks/releases) |
| Pubky Market | Peer-to-peer shops and listings, at pubky.app/shop | data formats: `pubky-market-specs` v0.3.0, 17 Dec 2026 | [specs](https://github.com/pubky/pubky-market-specs/releases), [web client](https://github.com/pubky/pubky-marketplace) |
| Bitkit | Self-custodial Bitcoin, Lightning and USDT wallet with Pubky profiles and Paykit | v3.2.1 (iOS and Android), 21 Dec 2026 | [Android](https://github.com/synonymdev/bitkit-android/releases), [iOS](https://github.com/synonymdev/bitkit-ios/releases) |
| bitkit-core | Shared Rust core for the Bitkit apps | v0.7.0, 6 Oct 2026; release candidate v0.8.0-rc26 (18 Dec) | [releases](https://github.com/synonymdev/bitkit-core/releases) |

Maturity labels from the projects themselves: the Paykit v0.1.0 release notes say Paykit is experimental and not for production use, and the Locks and Paykit Server READMEs describe those repositories as pre-production. All three are still used in the live apps (Bitkit 3.2.1 and Pubky App v1.15.1), so describe them as released and in use, with that caveat.

## How the parts fit

- A Pubky identity is an Ed25519 key. PKARR publishes a signed record for that key on the Mainline DHT that says which homeserver holds the user's data.
- The homeserver stores the user's files. Apps write with a session granted by the user (through Pubky Ring, Pubky Passport or Bitkit). Anyone can read files under `/pub/`. Files under `/priv/` need the owner's session; they are access-controlled, not encrypted.
- Pubky App writes social records in the social specs format. Nexus watches homeserver event feeds and indexes those records so the app can show feeds, search and tags.
- Paykit lets a wallet find where a Pubky identity can be paid and exchange private payment requests, receipts and subscriptions over Pubky Noise. Bitkit ships it.
- Locks charges for access to content: a creator publishes a content lock, the viewer pays from a Paykit wallet such as Bitkit, Paykit Server reports the payment, and the Lock Server grants access.
- Pubky Market stores shops, listings and reviews on sellers' homeservers, indexes them with a dedicated marketplace Nexus, and coordinates checkout and orders in a transaction service. Buyers pay sellers directly in Bitcoin or, from Bitkit, in USDT (USDT0 on Arbitrum One); the Market does not hold funds.

## Regional availability of commerce

The published Pubky Terms of Service say that buying, selling and paid unlocks of digital content are not available in the European Union, the United Kingdom or the United States. The rest of the platform stays available there. Source: the [Terms of Service](https://pubky.app/terms-of-use), first published in Pubky App v1.12.0.

## Public but not launched as a product

- The native mobile Pubky App (also called Pubky Social): the published iOS builds in [pubky-native](https://github.com/pubky/pubky-native/releases) are prereleases marked for internal TestFlight only, and no Android build has been released. No public release date.
- Paykit v0.2 is available only as prereleases. Apps on v0.1, which Bitkit and Locks use, cannot pay apps on v0.2.
- Locks v0.1.1-rc6 (26 Nov 2026) and Paykit Server v0.1.1-rc4 (18 Nov 2026) are prereleases.
- pkdns (v0.7.1, 21 Jul 2025) resolves PKARR domains; its README says it is for development and experimentation, not production.
- Pubky Chromium ships experimental browser builds with PKDNS DNS-over-HTTPS and raw-public-key TLS (the Windows build is unsigned; the macOS build is Developer ID-signed and notarized). Pubky TLS Proxy (v0.5.0, 1 Oct 2026) adds raw-public-key TLS in front of existing web servers.
- Pubky Docker, the Ring Simulator (simulator.pubkyring.app) and Pubky App Templates are developer tools for local testing, not production hosting.
- The Pubky Umbrel app store hosts the homeserver as a beta community app; Homeserver Dashboard is an admin UI for operators.
- `pubky/pubky-chat` is a specification for encrypted chat kinds; it has no release.
- The Atomicity repository is a research proposal for peer-to-peer credit, not a product.

## Where to check for newer information

- Releases: each repository's GitHub releases page, crates.io and npm.
- Documentation: the Pubky knowledge base at [pubky.org](https://pubky.org) (source: [pubky-knowledge-base-v2](https://github.com/pubky/pubky-knowledge-base-v2)).
- Planned work: public issues and pull requests in each repository. See the roadmap-questions page.
