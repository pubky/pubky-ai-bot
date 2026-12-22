# Pubky apps and services status (as of 22 December 2026)

## Pubky App (pubky.app)

[pubky/pubky-app](https://github.com/pubky/pubky-app) is the social app at [pubky.app](https://pubky.app) and the reference app for the protocol. Latest release [v1.15.1](https://github.com/pubky/pubky-app/releases/tag/v1.15.1), 1 Dec 2026. It uses `@synonymdev/pubky` 0.18.0, `pubky-social-specs` 1.0.0-rc.2 and `@synonymdev/locks-sdk` 0.1.0 ([package.json](https://github.com/pubky/pubky-app/blob/v1.15.1/package.json)).

- Posts, articles, replies, tags on posts and profiles, follows, custom feeds ("perspectives"), bookmarks and collections. Data lives on each user's homeserver; Nexus indexes it for feeds and search.
- Sign-in with Pubky Ring, Bitkit or Pubky Passport's Continue with Google. New accounts are created the same way, except that Bitkit sign-up is not offered on iOS ([source](https://github.com/pubky/pubky-app/blob/v1.15.1/src/components/molecules/Install/Install.tsx)). v1.15.0 removed key creation inside the pubky.app page.
- [v1.15.0](https://github.com/pubky/pubky-app/releases/tag/v1.15.0) (1 Dec 2026) moved the app to the social v1 data format. Accounts with data in the old format have to sign in again and are migrated once at sign-in before they can use the app ([README](https://github.com/pubky/pubky-app/blob/v1.15.1/README.md#data-model)). Bookmarks are now private files on the user's homeserver ([ADR 0028](https://github.com/pubky/pubky-app/blob/v1.15.1/docs/adr/0028-private-locally-owned-bookmarks.md)).
- [v1.14.0](https://github.com/pubky/pubky-app/releases/tag/v1.14.0) (11 Nov 2026) added light mode for signed-in users and a Locks content filter for feeds.
- Locks paid posts and articles and a Shop section that embeds Pubky Market have been in the app since [v1.12.0](https://github.com/pubky/pubky-app/releases/tag/v1.12.0) (22 Oct 2026). The [Terms of Service](https://pubky.app/terms-of-use) make commerce features (buying, selling, paid unlocks) unavailable in the European Union, the United Kingdom and the United States.

## Native mobile app

[pubky/pubky-native](https://github.com/pubky/pubky-native) is the public repository of the native Pubky App (also called Pubky Social) for iPhone, with an Android app in early development. All its releases are prereleases.

- iOS: the latest published release is [0.1.6](https://github.com/pubky/pubky-native/releases/tag/0.1.6), 4 Dec 2026, marked "Internal TestFlight only". That build cannot write the social v1 format, so it signs out accounts that have already moved to it. Newer source [tags](https://github.com/pubky/pubky-native/tags), 0.1.7 (8 Dec 2026) and 0.1.8 (9 Dec 2026), describe social v1 writing and in-app migration in their [README](https://github.com/pubky/pubky-native/blob/0.1.8/README.md), but neither has a published release.
- Android: the [Android README](https://github.com/pubky/pubky-native/blob/main/android/README.md) describes an app shell with a sample feed in debug builds. No Android build has been released.
- The repository gives no public release date for either platform, and no App Store or Google Play listing for the app.

## Pubky Ring

[pubky/pubky-ring](https://github.com/pubky/pubky-ring) is the mobile key manager. It holds identity keys, lets users approve or revoke app access, and manages sessions without accounts or passwords. Latest release [v2.1](https://github.com/pubky/pubky-ring/releases/tag/v2.1), 25 Nov 2026: a redesigned approval flow, optional device authentication, homeserver management and selective approval of encryption access. Installs for iOS and Android: [pubkyring.app](https://pubkyring.app/).

## Pubky Passport

[pubky/pubky-passport](https://github.com/pubky/pubky-passport) is a browser signer at [passport.pubky.app](https://passport.pubky.app). Continue with Google creates a Pubky key in the browser, registers it with a homeserver and backs it up, encrypted, to the user's Google Drive. Neither Google nor the Passport server sees the secret key.

Restoring the backup takes both the encrypted file from the Google account and a wrapping key from Passport's server, so Passport alone cannot unlock it. Google is still trusted, as with email: it could sign in as the user and obtain both parts ([README](https://github.com/pubky/pubky-passport#why-each-side-holds-only-one-part)).

Latest release [v1.3.2](https://github.com/pubky/pubky-passport/releases/tag/v1.3.2), 1 Dec 2026. [v1.3.0](https://github.com/pubky/pubky-passport/releases/tag/v1.3.0) added a list of authorized apps that can be revoked, and Continue with Apple, which is off unless the operator enables it. On 22 December 2026 pubky.app's public configuration has the Apple option off. [v1.3.1](https://github.com/pubky/pubky-passport/releases/tag/v1.3.1) added importing an existing pubky from a recovery file or phrase.

## Homegate

[pubky/homegate](https://github.com/pubky/homegate) gates homeserver sign-ups for pubky.app. Its verification routes are optional per deployment: SMS, Lightning payment, IP, Google ID token and Apple ID token checks. Latest release [v0.3.1](https://github.com/pubky/homegate/releases/tag/v0.3.1), 26 Nov 2026. [v0.3.0](https://github.com/pubky/homegate/releases/tag/v0.3.0) (12 Nov 2026) was the first GitHub release and added the Google and Apple checks.

## Pubky Nexus and Nexus Scout

- [Pubky Nexus](https://github.com/pubky/pubky-nexus) indexes public social records from homeservers and serves feeds, search, tags and web-of-trust views to Pubky App. `/v1` is the current API. `/v0` is deprecated and frozen (fixes only), and its removal will be announced in the [README](https://github.com/pubky/pubky-nexus#-accessing-the-api) at least one release ahead. The public instance at nexus.pubky.app serves both and reports version 0.4.1 at [/v1/info](https://nexus.pubky.app/v1/info); the last tagged GitHub release is v0.3.1 (20 Feb 2025). Docs: [Swagger UI](https://nexus.pubky.app/swagger-ui/).
- [Nexus Scout](https://github.com/pubky/nexus-scout) at [nexus-scout.pubky.app](https://nexus-scout.pubky.app) lets AI agents run read-only Cypher queries over the social graph, without an account. It reads a periodically refreshed replica, so results can lag the Nexus API.

## Social data specs

[pubky/pubky-social-specs](https://github.com/pubky/pubky-social-specs) (formerly pubky-app-specs) defines profiles, posts, tags, follows, mutes, bookmarks, feeds and files. The stable release is `pubky-social-specs` [1.0.0](https://github.com/pubky/pubky-social-specs/releases/tag/v1.0.0) (7 Dec 2026) on crates.io and npm, with the `pubky-social-migrator` npm package for moving old data.

- Version 1.x stores public records under `/pub/social/v1/` and private ones (bookmarks, mutes, saved feeds) under `/priv/social/v1/`. It replaces the 0.x layout under `/pub/pubky.app/`, whose last release is `pubky-app-specs` 0.8.1 (24 Sep 2026).
- Pubky App v1.15.1 already uses the 1.x format, through the prerelease 1.0.0-rc.2. Its [dev branch](https://github.com/pubky/pubky-app/blob/dev/package.json) uses 1.0.0, which is not in an app release yet.
- `/priv/` storage is access-controlled, not encrypted: the homeserver operator can read it unless the app encrypts the data ([private storage](https://github.com/pubky/pubky-knowledge-base-v2/blob/main/src/content/docs/private-storage.md)).

## Sources

- [Pubky App releases](https://github.com/pubky/pubky-app/releases), [pubky-native releases](https://github.com/pubky/pubky-native/releases)
- [Pubky Ring releases](https://github.com/pubky/pubky-ring/releases), [Pubky Passport releases](https://github.com/pubky/pubky-passport/releases), [Homegate releases](https://github.com/pubky/homegate/releases)
- [Pubky knowledge base](https://pubky.org) ([source](https://github.com/pubky/pubky-knowledge-base-v2))
