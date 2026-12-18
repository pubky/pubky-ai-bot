import { describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRunPublishHooks } from "./publish.js";
import { loadPersonaRegistry } from "./personas/registry.js";
import { createRuntimePersona } from "./personas/runtime.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("publish hooks", () => {
  it("production hooks reject missing or drifted publish snapshots", () => {
    const snapshot = loadPersonaRegistry({
      repositoryRoot: root,
      manifestDir: path.join(root, "personas"),
      enabledPersonaIds: ["jeb"],
    }).get("jeb");
    const persona = createRuntimePersona(snapshot, { appUrl: "https://pubky.app" });
    const validate = createRunPublishHooks(() => null, persona).validatePersonaSnapshot!;
    expect(validate(null)).toBe(false);
    expect(validate({ id: "jeb", version: "1.2.0", hash: "0".repeat(64) })).toBe(false);
    expect(validate({ id: "jeb", version: "1.2.0", hash: snapshot.snapshotHash })).toBe(true);
  });
});
