// Run on stdin from the Jeb image, on the disposable testnet only. Registers a throwaway
// account with the testnet homeserver and prints its secret key for jeb-boot-smoke.sh.
import { randomBytes } from "node:crypto";
import { Keypair, Pubky, PublicKey } from "@synonymdev/pubky";

const secret = randomBytes(32);
const signer = Pubky.testnet().signer(Keypair.fromSecret(secret));
await signer.signup(PublicKey.from("8pinxxgqs41n4aididenw5apqp1urfmzdztr8jt4abrkdn435ewo"));
console.log(secret.toString("hex"));
