import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("checks only the branch's files when the target branch has advanced", () => {
  const cwd = mkdtempSync(join(tmpdir(), "bot-quality-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  const commit = (subject: string) =>
    git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-m", subject);
  try {
    git("init", "-q", "-b", "base");
    writeFileSync(join(cwd, "legacy.ts"), "export const legacy = 0;\n");
    git("add", "legacy.ts");
    commit("common");
    git("branch", "feature");
    writeFileSync(join(cwd, "legacy.ts"), "export const legacy = 1;\n");
    git("add", "legacy.ts");
    commit("upstream only");
    git("switch", "-q", "feature");
    writeFileSync(join(cwd, "branch.js"), "export const branch = 1;\n");
    git("add", "branch.js");
    commit("branch code");

    const output = execFileSync(process.execPath, [resolve("scripts/quality.mjs"), "quality:changed", "base"], {
      cwd,
      encoding: "utf8",
    });
    expect(output).toContain("Checking 1 changed");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
