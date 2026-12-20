import { assertNoKeyMaterial as assertKeyless } from "./engine/security/keys.js";
export function assertNoKeyMaterial(): void {
  assertKeyless(process.env);
}

export * from "./engine/security/keys.js";
