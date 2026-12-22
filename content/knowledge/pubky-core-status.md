# Pubky Core status (as of 22 December 2026)

Pubky Core is the protocol layer: identity keys, PKARR discovery on the Mainline DHT, homeservers that store user data, and the SDKs apps use to talk to them.

## Homeserver and SDK

[pubky/pubky-homeserver](https://github.com/pubky/pubky-homeserver) (formerly pubky-core) contains the homeserver, the SDK, shared types and a local testnet. Latest release [v0.20.0](https://github.com/pubky/pubky-homeserver/releases/tag/v0.20.0), 9 Dec 2026. The SDK is published as the Rust crate `pubky` 0.20.0 and the npm package `@synonymdev/pubky` 0.20.0.

What the homeserver does today:

- Public-key sign-up, sign-in and third-party app authorization (grants), with optional signup tokens.
- File storage over HTTP `PUT`, `GET`, `DELETE` and listing. Files under `/pub/` are readable by anyone and written with a session.
- Private storage under `/priv/`: reads and writes both need the owner's session with a matching capability. It is access-controlled, not encrypted, so a homeserver administrator can read it unless the app encrypts the data ([private storage guide](https://github.com/pubky/pubky-homeserver/blob/v0.20.0/docs/PRIVATE_STORAGE.md)).
- Static websites served from a user's public storage ([guide](https://github.com/pubky/pubky-homeserver/blob/v0.20.0/docs/WEBSITES.md)).
- Publishes its PKARR record so clients can find which homeserver holds a user's data.
- Event streams that indexers such as Nexus follow, plus admin and metrics endpoints for operators.

Recent additions from the release notes:

- v0.20.0 (9 Dec 2026, breaking): the SDK no longer has cookie sign-up and sign-in. Apps use grant authentication.
- [v0.19.0](https://github.com/pubky/pubky-homeserver/releases/tag/v0.19.0) (4 Dec 2026, breaking): parent and child grants, so one approval in Ring can cover several apps from the same parent app. This works only on homeservers that list `grant-delegation` at `/info` ([guide](https://github.com/pubky/pubky-homeserver/blob/v0.20.0/docs/delegated-grants.md)). The release also limits concurrent uploads per user and removes the 100 MiB upload cap.
- [v0.18.0](https://github.com/pubky/pubky-homeserver/releases/tag/v0.18.0) (9 Nov 2026, breaking): storage paths are percent-encoded once, old timestamp event cursors are rejected, and `GET /account` is new. The notes say cookie authentication, deprecated since v0.10.0, gets only limited security maintenance and will be removed in August 2027.
- v0.16.0 to v0.17.1 (12 to 26 Oct 2026): scoped encryption keys in grants, selective approval of requested capabilities, static website serving and admin `GET /users` routes.

Related bindings: `@synonymdev/react-native-pubky` [0.16.0](https://github.com/pubky/react-native-pubky/releases/tag/v0.16.0) (11 Dec 2026) for React Native, which also removes cookie authentication, and [pubky-core-ffi](https://github.com/pubky/pubky-core-ffi) for native iOS and Android (no versioned release).

## Discovery and transport

- **PKARR** v9.0.0 (9 Nov 2026): signed DNS records for Ed25519 keys on the Mainline DHT, with HTTP relays. Packages: crate `pkarr` 9.0.0, `pkarr-relay` 3.0.0, npm `@synonymdev/pkarr` 9.0.0 ([releases](https://github.com/pubky/pkarr/releases)).
- **Mainline** v8.0.1 (30 Sep 2026): Rust client and node for the BitTorrent Mainline DHT ([repo](https://github.com/pubky/mainline)).
- **HTTP Relay** v0.8.1 (12 Nov 2026): store-and-forward relay with explicit acknowledgment, used by Pubky apps for sign-in hand-offs ([releases](https://github.com/pubky/http-relay/releases)).
- **Pubky Noise** v0.1.0 (16 Oct 2026): encrypted peer-to-peer messages between two identities through their homeservers (Noise NN and XX patterns), with session backup and restore. Paykit uses it for private payment exchange ([repo](https://github.com/pubky/pubky-noise)).
- **pkdns** v0.7.1 (21 Jul 2025): DNS server that resolves PKARR domains. Its README says it is for development and experimentation, not production ([repo](https://github.com/pubky/pkdns)).

## Operator and developer tools

- [Pubky Backup](https://github.com/pubky/pubky-backup) v0.7.0 (24 Nov 2026): desktop app that keeps a local copy of a user's published data ([releases](https://github.com/pubky/pubky-backup/releases)).
- [Pubky Umbrel app store](https://github.com/pubky/umbrel-app-store): community Umbrel store that hosts the homeserver as a beta app. It packages homeserver 0.16.1, older than the latest release ([manifest](https://github.com/pubky/umbrel-app-store/blob/master/pubky-homeserver/umbrel-app.yml)).
- [Homeserver Dashboard](https://github.com/pubky/homeserver-dashboard) v0.1.34 (30 Nov 2026): web admin UI for operators (users, invites, files, logs). It can run next to a homeserver without Docker or Umbrel ([release](https://github.com/pubky/homeserver-dashboard/releases/tag/v0.1.34)).
- [Pubky Docker](https://github.com/pubky/pubky-docker): one-command local stack for development only.
- [Pubky App Templates](https://github.com/pubky/pubky-app-templates) and the [Ring Simulator](https://simulator.pubkyring.app/) for building and testing apps locally.
- [Pubky agent skills](https://github.com/pubky/agent-skills): skills for AI coding tools that cover the SDKs, data specs, auth flow and infrastructure.
- [Pubky TLS Proxy](https://github.com/pubky/pubky-tls-proxy) v0.5.0 (1 Oct 2026): reverse proxy that adds raw-public-key TLS (RFC 7250) in front of existing HTTP services.
- Experimental: [Pubky Chromium](https://github.com/pubky/pubky-chromium), browser builds with PKDNS DNS-over-HTTPS and raw-public-key TLS. Its README says it is not ready for production use or everyday browsing. The Windows build is unsigned; the macOS build is Developer ID-signed and notarized.

## Sources

- [pubky-homeserver releases](https://github.com/pubky/pubky-homeserver/releases)
- [Pubky knowledge base](https://pubky.org) ([source](https://github.com/pubky/pubky-knowledge-base-v2))
