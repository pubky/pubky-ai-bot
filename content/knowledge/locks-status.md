# Pubky Locks status (as of 22 December 2026)

Pubky Locks lets creators charge for access to content stored on their own homeserver. A public content lock states the price and which resources it guards. A Lock Server checks whether a viewer met the lock's terms and then serves the guarded content.

## Releases

- [pubky/locks](https://github.com/pubky/locks/releases) v0.1.0, 17 Oct 2026, is the latest stable release.
- v0.1.1-rc6, 26 Nov 2026, is the newest prerelease ([release](https://github.com/pubky/locks/releases/tag/v0.1.1-rc6)). GitHub marks v0.1.1-rc2 (5 Nov 2026) as "Latest", but it is also a release candidate.
- The v0.1.1 release candidates add locks based on the social graph instead of payment ([rc2](https://github.com/pubky/locks/releases/tag/v0.1.1-rc2)), and combined graph and payment conditions and USDT support in version 2 content locks ([rc5](https://github.com/pubky/locks/releases/tag/v0.1.1-rc5)). None of this is in a stable release yet.
- Browser SDK: npm [`@synonymdev/locks-sdk`](https://www.npmjs.com/package/@synonymdev/locks-sdk) 0.1.0 is the stable version; 0.1.1-rc6 is published under the `rc` tag. The repository also has a native Rust SDK, the Lock Server and local browser demos.
- The [README](https://github.com/pubky/locks) calls Locks pre-production. It warns that interfaces and persistence formats may change without migration support, and not to protect valuable private content or real funds with it without an independent security and operational review.

## How a paid unlock works

1. The creator authorizes a Lock Server. The content and its files stay on the creator's homeserver; a public content lock records the price.
2. A public teaser points viewers to the lock.
3. The viewer pays from a Paykit wallet such as Bitkit. Paykit coordinates the payment request and Paykit Server reports whether it was paid.
4. The Lock Server checks the payment against the lock's terms and records an entitlement on the creator's homeserver.
5. The viewer gets a short-lived access credential and reads the content through the Lock Server.

The Lock Server acts with the creator's authority and can read the content it serves, so choosing a Lock Server means trusting its operator with that content.

## In Pubky App

Pubky App has had Locks for paid posts and articles since v1.12.0 (22 Oct 2026). Creators set prices in BTC or USD, viewers pay from Bitkit, and a private copy of unlocked content is saved on the viewer's own homeserver ([Locks guide](https://github.com/pubky/pubky-app/blob/v1.15.1/docs/locks.md)). Later releases added editing a lock's title and price ([v1.13.0](https://github.com/pubky/pubky-app/releases/tag/v1.13.0)) and a Locks filter in the feed ([v1.14.0](https://github.com/pubky/pubky-app/releases/tag/v1.14.0)). The current version, v1.15.1 (1 Dec 2026), uses `@synonymdev/locks-sdk` 0.1.0 ([package.json](https://github.com/pubky/pubky-app/blob/v1.15.1/package.json)).

Paid unlocks are commerce features and are not available in the European Union, the United Kingdom or the United States under the published [Terms](https://github.com/pubky/pubky-app/blob/v1.15.1/src/components/organisms/TermsOfService/TermsOfService.tsx).

## Sources

- [Locks on pubky.org](https://github.com/pubky/pubky-knowledge-base-v2/blob/main/src/content/docs/pubky-locks.md)
- [Locks README](https://github.com/pubky/locks), [SDK guide](https://github.com/pubky/locks/blob/master/docs/SDK.md)
- [Pubky App releases](https://github.com/pubky/pubky-app/releases)
