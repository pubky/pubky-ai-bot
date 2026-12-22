# Pubky Market status (as of 22 December 2026)

Pubky Market adds shops and product listings to Pubky. Sellers publish a catalog under their Pubky identity and buyers pay sellers directly. It runs inside Pubky App at [pubky.app/shop](https://pubky.app/shop); shop.pubky.app redirects to the embedded Market at pubky.app/shop-embed/marketplace.

## What it can do today

- **Shops and listings** stored as public records on the seller's homeserver: physical and digital goods, variants, shipping options, fixed prices, auctions and drops (timed, limited releases).
- **Checkout and orders** coordinated by a transaction service that reserves stock, accepts offers, closes auctions and advances orders. A cached listing or a homeserver write alone cannot prove a reservation or payment.
- **Payments go to the seller.** The Market does not hold funds or refund from a platform balance. Bitcoin payments use [Pubky Locks](https://github.com/pubky/locks) and [Paykit](https://github.com/pubky/paykit-rs) with a Paykit wallet such as Bitkit. The web client's [README](https://github.com/pubky/pubky-marketplace#readme) also documents seller-direct PayPal and says card payments are paused. Which methods a buyer sees depends on the seller's setup and on region.
- **USDT payments** are available in production, checked 22 Dec 2026. A buyer pays in USDT0 on Arbitrum One from Bitkit, through the same Paykit checkout option as Bitcoin, to a seller who turned on "Accept USDT" and connected Bitkit (Pubky Ring alone cannot share a USDT address). It is non-custodial: the payment goes to the seller's own address and Paykit Server only verifies it. Listings stay priced in their own currency (USD, EUR, CHF, GBP, JPY, CAD, AUD or BTC); USDT is a payment method, not a price currency, and the rate is fixed when the payment request is prepared. A USDT refund is an ordinary USDT send from the seller's Bitkit to an Arbitrum One address the buyer confirms on the order page. Two settings control it: the marketplace service's public [/health](https://marketplace-service.pubky.app/health) reports USDT payments as available, and the shop's own USDT setting, which is off by default in the code, is on in the live shop's [public page configuration](https://pubky.app/shop-embed/marketplace). Details: [USDT payments](https://github.com/pubky/pubky-marketplace/blob/master/docs/ecommerce/usdt-payments.md).
- **Digital delivery** of files, links or text after the payment is confirmed, with purchased content handled through Locks.
- **Reviews and receipts.** Reviews can carry a signed purchase attestation, and buyers get signed order receipts on their own homeserver, so the history survives without the operator.
- **Buyer and seller messages**, end-to-end encrypted and stored on the sender's homeserver.
- **Seller automation API** for inventory sync, order export, an event feed, webhooks and shipping updates ([API reference](https://github.com/pubky/pubky-marketplace-service/blob/main/docs/api.md)), with a TypeScript client and seller CLI published on npm as `@bitcoinerrorlog/pubky-shop` ([source](https://github.com/pubky/pubky-shop-sdk)).

Buying and selling are commerce features and are not available in the European Union, the United Kingdom or the United States under the published [Pubky Terms of Service](https://pubky.app/terms-of-use).

## Components

| Repository | Role | Version |
| --- | --- | --- |
| [pubky/pubky-market-specs](https://github.com/pubky/pubky-market-specs) | Data formats for shops, listings, drops, reviews, review responses, collections, shipping profiles, the private watchlist, order receipts and attestations; Rust crate and wasm npm package | [v0.3.0](https://github.com/pubky/pubky-market-specs/releases/tag/v0.3.0), 17 Dec 2026 (pin the git tag; not on crates.io or npm) |
| [pubky/pubky-marketplace](https://github.com/pubky/pubky-marketplace) | Market web client, built on Pubky App | latest GitHub release shop-v0.6.53, 13 Oct 2026; the live Shop runs a newer commit from 27 Nov 2026 ([build](https://pubky.app/shop-embed/api/build)) |
| [pubky/pubky-marketplace-service](https://github.com/pubky/pubky-marketplace-service) | Rust transaction service for inventory, checkout, orders and payments | no versioned release |
| [pubky/marketplace-nexus](https://github.com/pubky/marketplace-nexus) | Marketplace indexer: upstream Pubky Nexus plus listing, shop, drop and review indexing | no versioned release |

Recent data format releases:

- v0.3.0 (17 Dec 2026): shipping rates that become free above an order threshold, listing collections, shop announcements, a maximum quantity per order and stock display settings ([README](https://github.com/pubky/pubky-market-specs#rust)).
- [v0.2.0](https://github.com/pubky/pubky-market-specs/releases/tag/v0.2.0) (6 Nov 2026): shipping profiles and shipping prices by zone.

These releases define formats. They do not by themselves mean the live Shop offers each feature.

The shared Pubky Nexus at nexus.pubky.app does not index Market records; the dedicated marketplace Nexus does. Market records use the paths `/pub/pubky.app/marketplace/v1/...` for public records and `/priv/pubky.app/marketplace/...` for private ones ([SPEC.md](https://github.com/pubky/pubky-market-specs/blob/main/SPEC.md)). Private storage is access-controlled, not encrypted by the homeserver. The spec also defines an encrypted form for private records under `/priv/pubky.app/marketplace/v2/`; the live Shop's configuration has it off as of 22 December 2026.

## Sources

- [Pubky Market on pubky.org](https://github.com/pubky/pubky-knowledge-base-v2/blob/main/src/content/docs/pubky-market.md)
- [pubky-market-specs README](https://github.com/pubky/pubky-market-specs)
- [pubky-marketplace README](https://github.com/pubky/pubky-marketplace)
- [Pubky App v1.12.0 release](https://github.com/pubky/pubky-app/releases/tag/v1.12.0) (Shop navigation and embed)
