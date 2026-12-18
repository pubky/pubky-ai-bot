// Keyless processes use these guards. Keep signing-key loading in Jeb.
export function assertNoKeyMaterial(): void {
  if (
    process.env.PUBKY_BOT_SECRET_KEY_HEX !== undefined ||
    process.env.PUBKY_BOT_MNEMONIC !== undefined ||
    process.env.PUBKY_BOT_SECRET_KEY_FILE !== undefined
  ) {
    throw new Error("key material must not be present in this process");
  }
}
