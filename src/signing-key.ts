import { readFileSync, statSync } from "node:fs";
import { mnemonicToSeedSync, validateMnemonic } from "bip39";
import { registerFileSigningKey } from "./secret-scrub.js";

export function secretFromFile(path: string): string {
  const st = statSync(path);
  if ((st.mode & 0o177) !== 0) throw new Error("PUBKY_BOT_SECRET_KEY_FILE must be mode 0600");
  const hex = readFileSync(path, "utf8").trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("PUBKY_BOT_SECRET_KEY_FILE must contain 32-byte hex");
  return hex.toLowerCase();
}

export function secretFromEnv(): string {
  const hex = process.env.PUBKY_BOT_SECRET_KEY_HEX?.trim();
  if (hex) {
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("PUBKY_BOT_SECRET_KEY_HEX must be 32-byte hex");
    return hex.toLowerCase();
  }
  const file = process.env.PUBKY_BOT_SECRET_KEY_FILE?.trim();
  if (file) {
    const loaded = secretFromFile(file);
    registerFileSigningKey(loaded);
    return loaded;
  }
  const mnemonic = process.env.PUBKY_BOT_MNEMONIC?.trim();
  if (mnemonic) {
    if (!validateMnemonic(mnemonic)) throw new Error("PUBKY_BOT_MNEMONIC is not a valid BIP39 phrase");
    const seed = mnemonicToSeedSync(mnemonic);
    return Buffer.from(seed.subarray(0, 32)).toString("hex");
  }
  throw new Error("PUBKY_BOT_SECRET_KEY_HEX, PUBKY_BOT_SECRET_KEY_FILE, or PUBKY_BOT_MNEMONIC is required");
}
