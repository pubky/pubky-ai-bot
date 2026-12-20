// Keyless processes use these guards. Keep signing-key loading in Jeb.
export function assertNoKeyMaterial(env: NodeJS.ProcessEnv): void {
  if (
    env.PUBKY_BOT_SECRET_KEY_HEX !== undefined ||
    env.PUBKY_BOT_MNEMONIC !== undefined ||
    env.PUBKY_BOT_SECRET_KEY_FILE !== undefined
  ) {
    throw new Error("key material must not be present in this process");
  }
}
