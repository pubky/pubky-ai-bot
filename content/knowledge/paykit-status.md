# Paykit status (as of 22 December 2026)

Paykit lets a wallet or app find where a Pubky identity can be paid and exchange payment details privately. It is a discovery and coordination layer: it never moves funds or holds spending keys. The wallet chooses the payment method and executes the payment.

There are two protocol versions. Bitkit 3.2.1, Locks and Paykit Server use v0.1. v0.2 is in development and available only as prereleases. v0.1 and v0.2 apps cannot pay each other, and v0.1 state does not carry over to v0.2 ([README](https://github.com/pubky/paykit-rs)).

## Releases

- v0.1.0, 16 Oct 2026, is the latest stable release ([release](https://github.com/pubky/paykit-rs/releases/tag/v0.1.0)): `paykit-lib` and `paykit-sdk` on crates.io, a Swift package, and the Kotlin package `com.synonym:paykit-android` on GitHub Packages. Its release notes say: "Paykit is experimental and not for production use." Bitkit nevertheless ships Paykit for contact payments.
- v0.1.1 has no stable release. The newest release candidate is v0.1.1-rc10, 17 Dec 2026, which fixes a startup failure on 32-bit ARM Android devices ([release](https://github.com/pubky/paykit-rs/releases/tag/v0.1.1-rc10)). Release candidates are not on crates.io. GitHub marks v0.1.1-rc6 as "Latest", but it is also a release candidate.
- v0.2.0-rc3, 22 Dec 2026, is a prerelease "for integration work" and "not the launch build" ([release](https://github.com/pubky/paykit-rs/releases/tag/v0.2.0-rc3)). The README calls the v0.2 design "a review candidate, not yet frozen". v0.2 needs a [Pubky Dispatch](https://github.com/pubky/pubky-dispatch) service, whose own README says it is in development and not yet safe for real keys or funds.
- The `paykit` crate on crates.io is an unrelated project. The Pubky crates are [`paykit-lib`](https://crates.io/crates/paykit-lib) and [`paykit-sdk`](https://crates.io/crates/paykit-sdk).
- Landing page: [paykit.to](https://paykit.to).

## What v0.1 can do

- **Public payment lists.** A payee registers each Paykit app in `/pub/paykit/v0/app-registry.json` on their homeserver and publishes payment endpoints under `/pub/paykit/v0/apps/{app_id}/endpoints/{identifier}`. Anyone with the payee's public key can read them.
- **Private payment lists.** Two identities open an Encrypted Link (built on [Pubky Noise](https://github.com/pubky/pubky-noise)) and the payee shares receiving details only with that counterparty.
- **Payment requests.** One-time or recurring requests, with responses and payment proofs.
- **Allowances.** Scoped consent for a wallet to pay qualifying requests from one sender automatically, within limits such as caps or expiry. An allowance is not a balance and gives the requester no custody.
- **Encrypted receipts.** The payee stores an encrypted receipt and shares access with the payer.
- Payment method identifiers are open-ended (for example on-chain Bitcoin, Lightning or other rails); support depends on the wallets on both sides ([identifier spec](https://github.com/pubky/paykit-rs/blob/v0.1.0/specs/payment-endpoint-identifier.md)).

Requirements: homeserver 0.16.2 or newer. Shared-state recovery needs GCS storage on every serving homeserver instance ([v0.1.0 README](https://github.com/pubky/paykit-rs/blob/v0.1.0/README.md#homeserver-requirements)).

## Where it is used

- **Bitkit** (iOS and Android, since 3.0): Paykit contacts, sending and requesting payments, and recurring subscriptions. Bitkit 3.1.0 added Allowances. Since 3.2.0, contact payments are always on while the user has a Pubky profile ([iOS 3.2.0 notes](https://github.com/synonymdev/bitkit-ios/releases/tag/v3.2.0-rc4)). Bitkit 3.2.1 ships v0.1.1-rc10 on [Android](https://github.com/synonymdev/bitkit-android/blob/v3.2.1/gradle/libs.versions.toml) and v0.1.1-rc9 on [iOS](https://github.com/synonymdev/bitkit-ios/blob/v3.2.1/Bitkit.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved).
- **Pubky Locks** paid unlocks: the viewer's Paykit wallet pays and Paykit Server confirms the payment.
- **Pubky Market** takes Bitcoin payments through Locks and Paykit. Its README says production runs a fork of Paykit Server ([README](https://github.com/pubky/pubky-marketplace)). The marketplace service's public [/health](https://marketplace-service.pubky.app/health) endpoint reports USDT payments (USDT0 on Arbitrum One, paid from Bitkit) as available, checked 22 Dec 2026. The shop's own USDT setting is off by default in the code ([USDT docs](https://github.com/pubky/pubky-marketplace/blob/master/docs/ecommerce/usdt-payments.md)) and on in the live shop's [public page configuration](https://pubky.app/shop-embed/marketplace).

## Paykit Server

[pubky/paykit-server](https://github.com/pubky/paykit-server) is a PostgreSQL-backed, receiver-side service for Locks invoices. It watches invoice-specific Bitcoin addresses and can verify direct USDT0 payments on Arbitrum One. Locks makes the access decision; the server never spends funds.

The latest stable release is v0.1.0 (17 Oct 2026). v0.1.1-rc4 (18 Nov 2026) is a prerelease that adds Allowance intake and USDT support in the v2 invoice API ([release](https://github.com/pubky/paykit-server/releases/tag/v0.1.1-rc4)). The README still describes the repository as pre-production, with no persisted-data compatibility or production deployment support yet.

## Sources

- [paykit-rs README](https://github.com/pubky/paykit-rs) and [changelog](https://github.com/pubky/paykit-rs/blob/master/CHANGELOG.md) (v0.2)
- [paykit-rs v0.1.0 README](https://github.com/pubky/paykit-rs/blob/v0.1.0/README.md) and [THESAURUS.md](https://github.com/pubky/paykit-rs/blob/v0.1.0/THESAURUS.md) (v0.1)
- [Paykit on pubky.org](https://github.com/pubky/pubky-knowledge-base-v2/blob/main/src/content/docs/paykit.md)
