import { readFile, readdir } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve, sep, win32 } from "node:path";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { importSpecs } from "../../../tests/helpers/import-specs.js";

const { name: rootPackage, workspaces } = JSON.parse(readFileSync("package.json", "utf8")) as {
  name: string;
  workspaces: string[];
};
const sourceRoots = [".", ...workspaces].map((dir) => resolve(dir, "src"));
const packagesRoot = resolve("packages");
const appsRoot = resolve("apps");
const schemasPackage = "@pubky/pubchi-schemas";
const schemasSource = join(packagesRoot, "pubchi-schemas", "src");
const schemasEntry = join(schemasSource, "index.ts");
const rootSource = resolve("src");
const pubchiSource = join(appsRoot, "pubchi", "src");
const jebSource = join(appsRoot, "jeb", "src");
const contractAdapter = join(jebSource, "contract-adapter.ts");
const cliEntries = ["@pubky/pubchi/runtime", "@pubky/pubchi/migrate", "@pubky/jeb/runtime"];
const kitPackage = "@pubky/bot-kit";
const kitSource = join(packagesRoot, "bot-kit", "src");
const kitManifest = JSON.parse(readFileSync(join(packagesRoot, "bot-kit", "package.json"), "utf8")) as {
  exports: Record<string, { import: string; types: string }>;
};

// Walk the source behind each explicit runtime export, even before a workspace build.
const kitEntries = new Map<string, string>();
for (const [key, target] of Object.entries(kitManifest.exports)) {
  const spec = kitPackage + key.slice(1);
  const source = target.import.replace(/^\.\/dist\//, "").replace(/\.js$/, ".ts");
  kitEntries.set(spec, join(kitSource, source));
}

const generatedDirs = new Set(["node_modules", "dist", "dist-contract", "coverage", ".cache", ".prove-emit"]);
const testFile = /\.(?:test|spec)\.[^.]+$/;
const sharedTestFiles = new Set([
  resolve("tests/fake-openai.ts"),
  resolve("tests/helpers/fresh-database.ts"),
  resolve("tests/helpers/import-specs.ts"),
  resolve("tests/helpers/probe-persona.ts"),
  resolve("tests/helpers/suite-database.ts"),
]);
const jebTestFiles = new Set([resolve("tests/helpers/knowledge-search.ts"), resolve("tests/helpers/render-post.ts")]);

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) return generatedDirs.has(entry.name) ? [] : sourceFiles(entryPath);
      if (!/\.(?:c|m)?(?:j|t)sx?$/.test(entry.name)) return [];
      if (/\.d\.[cm]?ts$/.test(entry.name)) return [];
      return [entryPath];
    }),
  );
  return files.flat();
}

function sourceTarget(base: string): string | undefined {
  const candidates = [base.replace(/\.js$/, ".ts"), base, `${base}.ts`, join(base, "index.ts")];
  for (const candidate of candidates) {
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return realpathSync(candidate);
  }
  return undefined;
}

function isAbsoluteOrUrl(spec: string): boolean {
  // win32 also recognizes POSIX absolute paths. Node accepts mixed-case URL schemes.
  return win32.isAbsolute(spec) || (URL.canParse(spec) && !isBuiltin(spec));
}

function violatesPackageBoundary(file: string, spec: string): boolean {
  const pubchi = file.startsWith(pubchiSource + sep);
  const app = file.startsWith(rootSource + sep) || file.startsWith(appsRoot + sep);
  const test = testFile.test(file);
  // The root CLI tests exercise the same public entry points as main.ts.
  if (test && file.startsWith(rootSource + sep) && cliEntries.includes(spec)) return false;
  // The contract harness spawns Jeb through the workspace's public runtime.
  if (file === contractAdapter && spec === "@pubky/jeb/runtime") return false;
  if (cliEntries.includes(spec)) return file !== join(rootSource, "main.ts");
  if ([rootPackage, "jeb"].includes(spec.split("/")[0])) return true;
  if (spec === schemasPackage) return !pubchi;
  if (test && kitEntries.has(spec)) return !app && !file.startsWith(kitSource + sep);
  // The root barrel would pull local knowledge and embedding code into Pubchi.
  if (kitEntries.has(spec)) return pubchi ? spec === kitPackage : !app;
  if (spec.startsWith("@pubky/") || isAbsoluteOrUrl(spec)) return true;
  if (!spec.startsWith(".")) return false;
  if (spec.split(/[/\\]/).some((part) => ["bot-kit", "pubchi-schemas", "pubchi"].includes(part))) return true;

  // A relative import must stay in its own source tree, including through symlinks.
  const ownSource = sourceRoots.find((root) => file.startsWith(root + sep));
  if (!ownSource) return true;
  const target = resolve(dirname(file), spec);
  const realTarget = sourceTarget(target) ?? target;
  if (test) {
    if (sharedTestFiles.has(realTarget)) return false;
    if (ownSource === jebSource && jebTestFiles.has(realTarget)) return false;
    // Only Jeb and the root CLI have tests for the repository's operator scripts.
    if (ownSource === rootSource || ownSource === jebSource) {
      if (realTarget.startsWith(resolve("scripts") + sep)) return false;
    }
  }
  const withinSource = (path: string) => path === ownSource || path.startsWith(ownSource + sep);
  return !withinSource(target) || !withinSource(realTarget);
}

describe("package import boundaries", () => {
  it("allows shared test helpers but keeps cross-app tests in tests/integration", () => {
    const test = join(pubchiSource, "infrastructure/database/pubchi-migrator.test.ts");
    expect(violatesPackageBoundary(test, "../../../../../tests/helpers/suite-database.js")).toBe(false);
    expect(violatesPackageBoundary(test, "../../../../../tests/helpers/fresh-database.ts")).toBe(false);
    expect(violatesPackageBoundary(test, "../../../../jeb/src/infrastructure/database/migrator.js")).toBe(true);
    expect(violatesPackageBoundary(test, "@pubky/jeb/runtime")).toBe(true);
    expect(violatesPackageBoundary(test, "../../../../../tests/integration/migration-manifests.test.js")).toBe(true);
    expect(
      violatesPackageBoundary(test.replace(".test.ts", ".ts"), "../../../../../tests/helpers/suite-database.js"),
    ).toBe(true);
  });

  it("allows the helpers for Jeb only in its tests", () => {
    const helper = "../../../tests/helpers/knowledge-search.ts";
    expect(violatesPackageBoundary(join(jebSource, "search.test.ts"), helper)).toBe(false);
    expect(violatesPackageBoundary(join(jebSource, "search.ts"), helper)).toBe(true);
    expect(violatesPackageBoundary(join(pubchiSource, "search.test.ts"), helper)).toBe(true);
    expect(violatesPackageBoundary(join(kitSource, "search.test.ts"), helper)).toBe(true);
  });

  it("rejects paths back into app source at any package depth", () => {
    const file = join(packagesRoot, "bot-kit", "src", "feature.ts");
    const nested = join(pubchiSource, "tools", "search.ts");
    expect(violatesPackageBoundary(file, "../../jeb/src/db.js")).toBe(true);
    expect(violatesPackageBoundary(nested, "../../../../src/./publish.js")).toBe(true);
    expect(violatesPackageBoundary(nested, "../../../../src")).toBe(true);
    expect(violatesPackageBoundary(file, "../../src/publish.js")).toBe(true);
    expect(violatesPackageBoundary(nested, "../../jeb/src/db.js")).toBe(true);
    expect(violatesPackageBoundary(file, "../db.js")).toBe(true);
    expect(violatesPackageBoundary(nested, "../../publish.js")).toBe(true);
    expect(violatesPackageBoundary(nested, "../../engine/ingest.js")).toBe(true);
    expect(violatesPackageBoundary(file, "../engine/publish/publisher.js")).toBe(true);
    expect(violatesPackageBoundary(file, "@pubky/pubchi")).toBe(true);
    expect(violatesPackageBoundary(file, "../pubchi/process.js")).toBe(true);
    expect(violatesPackageBoundary(file, "../../pubchi/src/process.js")).toBe(true);
    expect(violatesPackageBoundary(file, "../../jeb/src/signing-key.js")).toBe(true);
    expect(violatesPackageBoundary(file, "./helpers.js")).toBe(false);
    expect(violatesPackageBoundary(nested, "../src-other/foo.js")).toBe(false);
    expect(violatesPackageBoundary(nested, "../../bot-kit/brain/index.js")).toBe(true);
    expect(violatesPackageBoundary(file, "../../../apps/pubchi/src/process.js")).toBe(true);
    expect(violatesPackageBoundary(file, "@pubky/pubchi/runtime")).toBe(true);
    expect(violatesPackageBoundary(nested, "@pubky/jeb")).toBe(true);
    expect(violatesPackageBoundary(nested, "jeb")).toBe(true);
    expect(violatesPackageBoundary(nested, rootPackage)).toBe(true);
  });

  it("allows the local source root but rejects escape paths and absolute imports", () => {
    const kitEntry = join(kitSource, "index.ts");
    expect(violatesPackageBoundary(kitEntry, ".")).toBe(false);
    expect(violatesPackageBoundary(join(kitSource, "brain", "index.ts"), "..")).toBe(false);
    for (const file of [kitEntry, schemasEntry, join(pubchiSource, "process.ts"), join(rootSource, "main.ts")]) {
      for (const spec of ["../../../scripts/post.ts", "/tmp/loader.js", "file:///tmp/loader.js"]) {
        expect(violatesPackageBoundary(file, spec), spec).toBe(true);
      }
    }
  });

  it("limits workspace runtime imports to the root CLI and Jeb contract adapter", () => {
    const cli = join(rootSource, "main.ts");
    const imports = importSpecs(cli, readFileSync(cli, "utf8"));
    for (const entry of cliEntries) {
      expect(imports).toContain(entry);
      expect(violatesPackageBoundary(cli, entry)).toBe(false);
      expect(violatesPackageBoundary(contractAdapter, entry)).toBe(entry !== "@pubky/jeb/runtime");
      expect(violatesPackageBoundary(join(appsRoot, "jeb", "src", "other.ts"), entry)).toBe(true);
      expect(violatesPackageBoundary(join(kitSource, "index.ts"), entry)).toBe(true);
      expect(violatesPackageBoundary(join(rootSource, "other.ts"), entry)).toBe(true);
      expect(violatesPackageBoundary(join(pubchiSource, "process.ts"), entry)).toBe(true);
    }
    for (const spec of [
      "@pubky/jeb/src/jeb-main.js",
      "@pubky/pubchi",
      "@pubky/pubchi/src/process.js",
      "@pubky/pubchi/dist/pubchi-main.js",
      "./pubchi/process.js",
      "../apps/pubchi/src/process.js",
      "../apps/pubchi/dist/pubchi-main.js",
    ]) {
      expect(violatesPackageBoundary(cli, spec), spec).toBe(true);
    }
  });

  it("keeps public Bot Kit exports explicit and mapped to matching build outputs", () => {
    for (const [key, target] of Object.entries(kitManifest.exports)) {
      expect(key).toMatch(/^\.(?:\/[a-z0-9-]+)*$/);
      expect(target.import).toMatch(/^\.\/dist(?:\/[a-z0-9-]+)+\.js$/);
      expect(target.types).toBe(target.import.replace(/\.js$/, ".d.ts"));
      const source = realpathSync(kitEntries.get(kitPackage + key.slice(1))!);
      expect(source.startsWith(kitSource + sep), source).toBe(true);
    }
  });

  it("allows only public Bot Kit entries from the app and Pubchi", () => {
    for (const file of [join(rootSource, "main.ts"), join(pubchiSource, "process.ts")]) {
      for (const spec of ["@pubky/bot-kit/brain", "@pubky/bot-kit/log"]) {
        expect(violatesPackageBoundary(file, spec), spec).toBe(false);
      }
      for (const spec of [
        "@pubky/bot-kit/src/log.js",
        "@pubky/bot-kit/dist/log.js",
        "@pubky/bot-kit/nonexistent",
        "./bot-kit/log.js",
        "../bot-kit/log.js",
        "../packages/bot-kit/src/log.js",
        "../../bot-kit/src/log.js",
        "../../bot-kit/dist/log.js",
      ]) {
        expect(violatesPackageBoundary(file, spec), spec).toBe(true);
      }
    }
    expect(violatesPackageBoundary(join(rootSource, "main.ts"), kitPackage)).toBe(false);
    expect(violatesPackageBoundary(join(pubchiSource, "process.ts"), kitPackage)).toBe(true);
    expect(violatesPackageBoundary(schemasEntry, kitPackage)).toBe(true);
    expect(violatesPackageBoundary(schemasEntry, "@pubky/bot-kit/log")).toBe(true);
  });

  it("allows only Pubchi to import the exact schema workspace entry", () => {
    const file = join(pubchiSource, "process.ts");
    expect(violatesPackageBoundary(file, "@pubky/pubchi-schemas")).toBe(false);
    for (const spec of [
      "@pubky/pubchi-schemas/request",
      "@pubky/pubchi-schemas-extra",
      "../pubchi-schemas/index.js",
      "../../pubchi-schemas/src/request.js",
      "../../pubchi-schemas/dist/index.js",
    ]) {
      expect(violatesPackageBoundary(file, spec), spec).toBe(true);
    }
    expect(violatesPackageBoundary(join(packagesRoot, "bot-kit", "src", "index.ts"), schemasPackage)).toBe(true);
  });

  it("keeps schema source independent of Jeb and Bot Kit", () => {
    expect(violatesPackageBoundary(schemasEntry, "./request.js")).toBe(false);
    expect(violatesPackageBoundary(schemasEntry, "../../jeb/src/db.js")).toBe(true);
    expect(violatesPackageBoundary(schemasEntry, "../../bot-kit/src/publish/publisher.js")).toBe(true);
    expect(violatesPackageBoundary(schemasEntry, "../../bot-kit/src/security/keys.js")).toBe(true);
  });

  it("checks package imports in both production and test sources", async () => {
    const violations: string[] = [];
    expect(sourceRoots).toContain(pubchiSource);
    for (const root of sourceRoots) {
      for (const file of await sourceFiles(root)) {
        for (const spec of importSpecs(file, await readFile(file, "utf8"))) {
          if (violatesPackageBoundary(file, spec)) violations.push(`${relative(process.cwd(), file)} imports ${spec}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});

const FORBIDDEN_PATH = /\/src\/engine\/|\/bot-kit\/(?:src\/)?publish\/|\/bot-kit\/(?:src\/)?tags\/|homeserver(?!-read)/;

// Label validation only. Neither file takes a transport or writes a tag.
const ALLOWED_TAG_FILES = /\/bot-kit\/(?:src\/)?tags\/(?:policy|denylist)\.ts$/;

function resolveImport(spec: string, fromFile: string): string | null {
  if (spec === schemasPackage) return schemasEntry;
  const kitEntry = kitEntries.get(spec);
  if (kitEntry) return realpathSync(kitEntry);
  if (spec.startsWith("@pubky/")) throw new Error(`Unknown workspace import ${spec} from ${fromFile}`);
  if (isAbsoluteOrUrl(spec)) throw new Error(`Cannot resolve ${spec} from ${fromFile}`);
  if (!spec.startsWith(".")) return null;
  const target = sourceTarget(resolve(dirname(fromFile), spec));
  if (!target) throw new Error(`Cannot resolve ${spec} from ${fromFile}`);
  return target;
}

function walk(roots: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length) {
    const file = stack.pop();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    const src = readFileSync(file, "utf8");
    for (const spec of importSpecs(file, src)) {
      const next = resolveImport(spec, file);
      if (next) stack.push(next);
    }
  }
  return seen;
}

describe("import boundary: no publisher, no homeserver write, no PUT", () => {
  it("follows static imports, re-exports and TypeScript references", () => {
    const source = `
      import { x } from "./a.js";
      import "./b.js";
      export * from "./c.js";
      export { y } from /* comment */ "./d.js";
      import type { Z } from "./e.js";
      type T = import("./f.js").T;
    `;
    expect(importSpecs("example.ts", source)).toEqual(["./a.js", "./b.js", "./c.js", "./d.js", "./e.js", "./f.js"]);
  });

  it("follows literal dynamic imports, including escapes and static templates", () => {
    const source = 'const m = import(/* comment */ "./a.js"); await import(`./b.js`); import("\\x2e/c.js");';
    expect(importSpecs("example.ts", source)).toEqual(["./a.js", "./b.js", "./c.js"]);
  });

  it("ignores import-like text in comments and strings", () => {
    const source = `
      // import "./a.js";
      /* export * from "@pubky/bot-kit"; */
      const sample = 'import("../../src/publish.js")';
      export { sample };
    `;
    expect(importSpecs("example.ts", source)).toEqual([]);
  });

  it("follows direct requires and worker dependencies resolved with createRequire", () => {
    const source = 'const load = createRequire(import.meta.url); load.resolve("sharp"); require("@org/lib/part");';
    expect(importSpecs("worker.ts", source)).toEqual(["sharp", "@org/lib/part"]);
    expect(() => importSpecs("worker.ts", "require(name)")).toThrow("Cannot follow computed import");
  });

  it("follows aliases, chained require factories and import.meta.resolve", () => {
    const source = `
      import { createRequire as makeLoader } from "node:module";
      const load = require;
      const loadLocal = module.createRequire(import.meta.url);
      load("a");
      loadLocal.resolve("b");
      createRequire(import.meta.url)("c");
      module.createRequire(import.meta.url).resolve("d");
      makeLoader(import.meta.url)("e");
      import.meta.resolve("f");
      path.resolve("ignored");
    `;
    expect(importSpecs("worker.ts", source)).toEqual(["node:module", "a", "b", "c", "d", "e", "f"]);
    expect(() => importSpecs("worker.ts", "import.meta.resolve(name)")).toThrow("Cannot follow computed import");
    expect(() => importSpecs("worker.ts", "const load = require; load(name)")).toThrow("Cannot follow computed import");
  });

  it("fails closed on syntax errors and computed imports", () => {
    expect(() => importSpecs("broken.ts", "import {")).toThrow("Cannot parse broken.ts");
    expect(() => importSpecs("computed.ts", "import(name)")).toThrow("Cannot follow computed import in computed.ts");
  });

  it("rejects non-builtin URLs and Windows absolute imports in both checks on every platform", () => {
    for (const spec of [
      "FiLE:///tmp/module.js",
      "DATA:text/javascript,export%20default%201",
      "https://example.test/remote.js",
      "custom+scheme:module",
      "node:unknown",
      "C:/tmp/module.js",
      String.raw`C:\tmp\module.js`,
      String.raw`\\server\share\module.js`,
    ]) {
      expect(violatesPackageBoundary(schemasEntry, spec), spec).toBe(true);
      expect(() => resolveImport(spec, schemasEntry)).toThrow(`Cannot resolve ${spec}`);
    }
    expect(violatesPackageBoundary(schemasEntry, "node:path")).toBe(false);
    expect(resolveImport("node:path", schemasEntry)).toBeNull();
  });

  it("fails closed on unresolved, absolute and file URL imports", () => {
    for (const spec of [
      "./missing-schema.js",
      "./request.js?query",
      "./request.js#hash",
      "/tmp/x.js",
      "file:///tmp/x.js",
    ]) {
      expect(() => resolveImport(spec, schemasEntry)).toThrow(`Cannot resolve ${spec}`);
    }
  });

  it("follows the public Bot Kit entries and fails on unknown exports", () => {
    const from = join(pubchiSource, "process.ts");
    expect(resolveImport(kitPackage, from)).toBe(join(kitSource, "index.ts"));
    expect(resolveImport("@pubky/bot-kit/brain", from)).toBe(join(kitSource, "brain", "index.ts"));
    expect(resolveImport("@pubky/bot-kit/log", from)).toBe(join(kitSource, "log.ts"));
    expect(() => resolveImport("@pubky/bot-kit/src/log.js", from)).toThrow("Unknown workspace import");
  });

  it("rejects Jeb engine imports from Pubchi regardless of the Jeb source location", () => {
    const from = join(pubchiSource, "process.ts");
    for (const module of [
      "publish/publisher",
      "publish/homeserver",
      "tags/apply",
      "queue/reason-loop",
      "security/keys",
    ]) {
      for (const root of ["../../../src", "../../jeb/src"]) {
        const spec = `${root}/engine/${module}.js`;
        expect(violatesPackageBoundary(from, spec), spec).toBe(true);
        expect(FORBIDDEN_PATH.test(spec), spec).toBe(true);
        expect(ALLOWED_TAG_FILES.test(spec), spec).toBe(false);
      }
    }
  });

  it("keeps Jeb’s engine out of the shared Bot Kit entry point", () => {
    const graph = walk([join(kitSource, "index.ts")]);
    expect(graph.has(join(kitSource, "security", "keyless.ts"))).toBe(true);
    expect([...graph].filter((file) => !file.startsWith(kitSource + sep))).toEqual([]);
  });

  it.each(["pubchi-main", "pubchi-migrate"])("keeps the %s entry point independent of Jeb", (entry) => {
    const graph = walk([join(pubchiSource, entry + ".ts")]);
    const runtime = entry === "pubchi-main";
    const migrationFiles = new Set([
      join(pubchiSource, "pubchi-migrate.ts"),
      join(pubchiSource, "pubchi-cli.ts"),
      join(pubchiSource, "pubchi-database.ts"),
      join(pubchiSource, "infrastructure/database/pubchi-migrator.ts"),
      join(kitSource, "log.ts"),
    ]);
    const unexpected = [...graph].filter((file) => {
      if (!runtime) return !migrationFiles.has(file);
      if (file === join(pubchiSource, "pubchi-migrate.ts")) return true;
      if (file.startsWith(schemasSource + sep) || file.startsWith(pubchiSource + sep)) return false;
      if (!file.startsWith(kitSource + sep)) return true;
      const kitPath = relative(kitSource, file).split(sep).join("/");
      return (
        /^(?:index\.ts|security\/keys\.ts|answer\/|queue\/ingest-store\.ts)/.test(kitPath) ||
        (FORBIDDEN_PATH.test("/bot-kit/" + kitPath) && !ALLOWED_TAG_FILES.test("/bot-kit/" + kitPath))
      );
    });
    expect(unexpected).toEqual([]);
    expect(graph.has(join(pubchiSource, "process.ts"))).toBe(runtime);
    expect(graph.has(join(pubchiSource, "infrastructure/database/pubchi-migrator.ts"))).toBe(true);
  });

  it("keeps publishing, tag writes and session homeservers out of all Pubchi entry points", () => {
    const entries = ["pubchi-main.ts", "pubchi-migrate.ts", "process.ts", "http.ts"].map((name) => {
      const full = join(pubchiSource, name);
      expect(existsSync(full), full).toBe(true);
      return full;
    });
    const graph = walk(entries);
    expect(graph).not.toContain(join(kitSource, "index.ts"));
    expect(graph).not.toContain(join(kitSource, "knowledge", "embed.ts"));
    expect(graph).toContain(schemasEntry);
    expect(graph).toContain(join(schemasSource, "request.ts"));
    const reached = [...graph].map((file) => file.replace(/\\/g, "/"));
    expect(reached.length).toBeGreaterThan(10);
    // Fails closed if the walk stops following Pubchi into Bot Kit.
    expect(reached.filter((file) => file.includes("/bot-kit/")).length).toBeGreaterThan(10);
    const hits = reached.filter((file) => FORBIDDEN_PATH.test(file) && !ALLOWED_TAG_FILES.test(file));
    expect(hits).toEqual([]);
    for (const file of reached) {
      if (file.endsWith(".test.ts") || file.endsWith("test-helpers.ts")) continue;
      const src = readFileSync(file, "utf8");
      expect(src, file).not.toMatch(/\b(SessionTransport|openTransport|signinOrSignup)\b/);
      expect(src, file).not.toMatch(/method\s*:\s*["']PUT["']|\.putJson\(|\.putBytes\(/);
    }
  });
});
