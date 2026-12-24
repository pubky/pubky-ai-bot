import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "../../..");
const credential = "fresh-process-credential-58213";

// The suite setup registers the worker's environment for every test file, which
// would hide an application that stopped registering its own. A child process
// starts from the built entry points with nothing registered.
function fresh(script: string, env: Record<string, string> = {}): string[] {
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", ADMIN_TOKEN: credential, ...env },
  });
  return out.trim().split("\n");
}

const report = `
  const report = () => {
    try {
      console.log(JSON.stringify(scanForSecrets(${JSON.stringify(credential)}).hits));
    } catch (error) {
      console.log(error.message);
    }
  };`;

describe("secret screening registration in a fresh process", () => {
  it("refuses to screen until an application registers its environment", () => {
    const lines = fresh(`
      import { scanForSecrets } from "@pubky/bot-kit/security/secret-scrub";
      ${report}
      report();`);
    expect(lines).toEqual(["Secret screening requires a configured environment"]);
  });

  it("is registered by loading Jeb's configuration module", () => {
    const lines = fresh(`
      import { scanForSecrets } from "@pubky/bot-kit/security/secret-scrub";
      ${report}
      report();
      await import("./apps/jeb/dist/config.js");
      report();`);
    expect(lines).toEqual([
      "Secret screening requires a configured environment",
      JSON.stringify([{ rule: "env_secret" }]),
    ]);
  });

  it("is registered by Pubchi startup before its configuration is checked", () => {
    const lines = fresh(
      `
      import { scanForSecrets } from "@pubky/bot-kit/security/secret-scrub";
      import { runPubchiProcess } from "./apps/pubchi/dist/process.js";
      ${report}
      report();
      await runPubchiProcess({ mode: "serve", cfg: {}, pool: {}, tables: {} }).catch((error) => console.log(error.message));
      report();`,
      { PUBCHI_KNOWLEDGE_ENABLED: "1" },
    );
    expect(lines).toEqual([
      "Secret screening requires a configured environment",
      "PUBCHI_KNOWLEDGE_URL and PUBCHI_KNOWLEDGE_TOKEN are required when knowledge is enabled",
      JSON.stringify([{ rule: "env_secret" }]),
    ]);
  });
});
