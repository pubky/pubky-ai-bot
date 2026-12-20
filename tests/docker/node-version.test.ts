import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("accepts a Docker-only Node update and rejects partial updates and a new major", () => {
  const cwd = mkdtempSync(join(tmpdir(), "bot-node-"));
  const helper = "scripts/node-version.sh";
  const validator = "tests/docker/assert-pubchi-dockerfiles.mjs";
  const dockerfiles = ["Dockerfile", "Dockerfile.knowledge", "Dockerfile.pubchi", "Dockerfile.pubchi-migrate"];
  try {
    mkdirSync(join(cwd, "scripts"));
    mkdirSync(join(cwd, "tests/docker"), { recursive: true });
    for (const file of [helper, validator, ".nvmrc", "package.json"]) copyFileSync(file, join(cwd, file));
    const { workspaces } = JSON.parse(readFileSync("package.json", "utf8")) as { workspaces: string[] };
    for (const dir of workspaces) {
      mkdirSync(join(cwd, dir), { recursive: true });
      copyFileSync(join(dir, "package.json"), join(cwd, dir, "package.json"));
    }

    const current = execFileSync("bash", [helper], { encoding: "utf8" }).trim();
    const [major, minor, patch] = current.split(".").map(Number);
    const update = (version: string) => {
      const base = `node:${version}-bookworm-slim@sha256:${"a".repeat(64)}`;
      for (const file of dockerfiles) {
        const text = readFileSync(file, "utf8");
        writeFileSync(join(cwd, file), text.replaceAll(/node:[\d.]+-bookworm-slim@sha256:[a-f0-9]{64}/g, base));
      }
    };

    // Digest refresh, patch and minor releases must need only Dockerfile edits.
    for (const version of [current, `${major}.${minor}.${patch + 1}`, `${major}.${minor + 1}.0`]) {
      update(version);
      expect(execFileSync("bash", [helper], { cwd, encoding: "utf8" }).trim()).toBe(version);
      execFileSync(process.execPath, [validator], { cwd });
    }

    for (const file of dockerfiles.slice(1)) {
      update(`${major}.${minor + 1}.0`);
      copyFileSync(file, join(cwd, file));
      const mixed = spawnSync(process.execPath, [validator], { cwd, encoding: "utf8" });
      expect(mixed.status).not.toBe(0);
      expect(mixed.stderr).toContain(`${file}: FROM must match pinned base digest`);
    }

    update(`${major + 1}.0.0`);
    expect(spawnSync("bash", [helper], { cwd }).status).toBe(1);
    expect(spawnSync(process.execPath, [validator], { cwd }).status).toBe(1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
