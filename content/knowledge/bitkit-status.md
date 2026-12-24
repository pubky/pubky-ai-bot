# Bitkit status (as of 22 December 2026)

Bitkit is Synonym's self-custodial Bitcoin, Lightning and USDT wallet, built as native iOS and Android apps that share a Rust core. Website: [bitkit.to](https://bitkit.to).

## Releases

- [bitkit-ios](https://github.com/synonymdev/bitkit-ios/releases) and [bitkit-android](https://github.com/synonymdev/bitkit-android/releases): v3.2.1, published 21 Dec 2026, is the latest on both platforms. Before it came v3.2.0 (8 Dec, published on the tag `v3.2.0-rc4`), v3.1.1 (12 Nov), v3.1.0 (9 Nov), and v3.0.0 and v3.0.1 (both 21 Oct).
- [bitkit-core](https://github.com/synonymdev/bitkit-core/releases), the shared Rust core: the last version without a prerelease suffix is v0.7.0 (6 Oct 2026). v0.8.0-rc26 (18 Dec 2026) is a release candidate, although GitHub marks it "Latest". Bitkit 3.2.1 ships v0.8.0-rc20.

## Spending balance and Lightning

- Since 3.2.0 the Spending balance runs on Spark, so users send and receive Lightning payments without opening a channel. Transfers from Savings fund the Spark balance ([3.2.0 notes](https://github.com/synonymdev/bitkit-android/releases/tag/v3.2.0-rc4)).
- Users hold their own Spark keys but rely on Spark operators to process payments, which adds trust assumptions that on-chain Savings do not have ([bitkit.to](https://bitkit.to)).
- An emergency exit (called a force transfer in the app) moves the Spark balance to Savings on-chain without the operators. It costs on-chain fees and can take up to about 4 weeks ([exit docs](https://github.com/synonymdev/bitkit-android/blob/v3.2.1/docs/spark-exit.md)).
- Blocktank no longer sells Lightning channels ([3.1.0 notes](https://github.com/synonymdev/bitkit-android/releases/tag/v3.1.0)). Bitkit 3.2.1 also stopped checking Blocktank for channel orders; past orders still show in connection details ([3.2.1 notes](https://github.com/synonymdev/bitkit-android/releases/tag/v3.2.1)).
- LDK, the Lightning node library, is still in Bitkit 3.2.1. It runs channels a wallet already has and channels opened through Manual Setup. A new wallet's Spending balance is Spark only ([Spark docs](https://github.com/synonymdev/bitkit-android/blob/v3.2.1/docs/spark.md)).

## Pubky and Paykit

- Create or import a Pubky profile, or reuse a pubky kept in Pubky Ring. Since 3.1.1 Bitkit uses the pubky.app profile, so edits in either app show in both ([3.1.1 notes](https://github.com/synonymdev/bitkit-android/releases/tag/v3.1.1)).
- Approve Pubky sign-in requests from web apps, such as signing in to pubky.app or connecting a Lock Server.
- Add Paykit contacts, send and request payments, and set up recurring subscriptions. Since 3.2.0, contact payments are always on while the user has a Pubky profile, and the payment toggles are gone from Settings. Private and public payment details are shared without any setup ([iOS 3.2.0 notes](https://github.com/synonymdev/bitkit-ios/releases/tag/v3.2.0-rc4)).
- Allowances, added in 3.1.0, set a per-payment and a monthly limit for a contact. Requests within the limits are paid automatically ([3.1.0 notes](https://github.com/synonymdev/bitkit-android/releases/tag/v3.1.0)).
- Since 3.2.0, Bitkit sends the payer a receipt when a payment request is paid.

## Other features

- USDT (USDT0 on Arbitrum One) is opt-in: send and receive with fees paid in USDT, contact payments and requests, and cross-network deposits. Since 3.2.1, USDT addresses can also be paid from the Spending balance.
- Hardware wallets: Trezor, and Blockstream Jade and Jade Plus (Bluetooth on iOS; USB and Bluetooth on Android). Since 3.2.1 a Jade can also be paired and used by QR code.
- Nearby payments over NFC and Bluetooth, added in 3.2.0.
- Wallet recovery from Standard and Compact SeedQR codes.
- Since 3.2.1, backups of one wallet used on two phones keep payment notes, tags and transfers from both.

## Related public repositories

- [synonymdev/ldk-node](https://github.com/synonymdev/ldk-node): Synonym's fork of LDK Node. Bitkit 3.2.1 uses release candidate v0.7.0-rc.94 (9 Dec 2026).
- [synonymdev/bitkit](https://github.com/synonymdev/bitkit): architecture index for the Bitkit repositories.
- [synonymdev/bitkit-docker](https://github.com/synonymdev/bitkit-docker): local regtest Bitcoin and Lightning environment for development.

## Sources

- [Bitkit iOS 3.2.1](https://github.com/synonymdev/bitkit-ios/releases/tag/v3.2.1) and [Bitkit Android 3.2.1](https://github.com/synonymdev/bitkit-android/releases/tag/v3.2.1) releases
- [Bitkit Android 3.2.1 dependency versions](https://github.com/synonymdev/bitkit-android/blob/v3.2.1/gradle/libs.versions.toml)
- [Bitkit iOS 3.0.0](https://github.com/synonymdev/bitkit-ios/releases/tag/v3.0.0) and [Bitkit Android 3.0.0](https://github.com/synonymdev/bitkit-android/releases/tag/v3.0.0) releases
- [bitkit-core Blocktank module](https://github.com/synonymdev/bitkit-core/blob/master/src/modules/blocktank/README.md)
