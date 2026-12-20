import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bot-build-"));
  mkdirSync(join(root, "scripts"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("reads the pinned Node version with FROM options and CRLF, rejecting noncanonical versions", () => {
  const script = join(root, "scripts/node-version.sh");
  copyFileSync("scripts/node-version.sh", script);
  writeFileSync(join(root, ".nvmrc"), " 26 \r\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({ engines: { node: "^26.15.1" } }));
  const read = (version: string) => {
    writeFileSync(
      join(root, "Dockerfile"),
      `FROM --platform=linux/amd64 node:${version}-bookworm-slim@sha256:${"0".repeat(64)}\r\n`,
    );
    return execFileSync("bash", [script], { encoding: "utf8", stdio: "pipe" }).trim();
  };
  expect(() => read("26.15.0")).toThrow(/engines.node/);
  expect(() => read("26.14.9")).toThrow(/engines.node/);
  expect(read("26.16.0")).toBe("26.16.0");
  expect(read("26.15.1")).toBe("26.15.1");
  expect(() => execFileSync("bash", [script, "--image", "extra"], { stdio: "pipe" })).toThrow(/Usage/);
  expect(execFileSync("bash", [script, "--image"], { encoding: "utf8" }).trim()).toBe(
    `node:26.15.1-bookworm-slim@sha256:${"0".repeat(64)}`,
  );
  for (const version of ["026.0.0", "26.01.1", "26.0.00", "27.0.0"])
    expect(() => read(version)).toThrow(/Expected a pinned Node|does not match the major/);
});

it("clears old JS, SQL and build info only for the requested Pubchi output", () => {
  const script = join(root, "scripts/clean-build.mjs");
  copyFileSync("scripts/clean-build.mjs", script);
  const run = (target: string) => execFileSync(process.execPath, [script, target], { stdio: "pipe" });
  const dir = join(root, "apps/pubchi");
  for (const out of ["dist", "dist-migrate"]) {
    mkdirSync(join(dir, out, "migrations"), { recursive: true });
    writeFileSync(join(dir, out, "removed.js"), "");
    writeFileSync(join(dir, out, "migrations", "removed.sql"), "");
  }
  writeFileSync(join(dir, "tsconfig.migrate.tsbuildinfo"), "");
  expect(() => run("../apps")).toThrow(/Expected a known build target/);
  run("pubchi-migrate");
  expect(existsSync(join(dir, "dist-migrate"))).toBe(false);
  expect(existsSync(join(dir, "tsconfig.migrate.tsbuildinfo"))).toBe(false);
  expect(existsSync(join(dir, "dist/removed.js"))).toBe(true);
  run("workspaces");
  expect(existsSync(join(dir, "dist"))).toBe(false);
});
