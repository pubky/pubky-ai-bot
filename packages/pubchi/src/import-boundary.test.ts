import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { importSpecs } from "../../tests/helpers/import-specs.js";

const packagesRoot = resolve(process.cwd(), "packages");
const schemasPackage = "@pubky/pubchi-schemas";
const schemasSource = join(packagesRoot, "pubchi-schemas", "src");
const schemasEntry = join(schemasSource, "index.ts");
// Pubchi reaches Bot Kit as `../bot-kit`, which exists only in the `src/` symlink layout. The walk
// stays on those paths: a real path under `packages/pubchi/src` has no `../bot-kit` beside it.
const layoutRoot = resolve(process.cwd(), "src", "pubchi");

const generatedDirs = new Set(["node_modules", "dist", "dist-contract", "coverage", ".cache", ".prove-emit"]);

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) return generatedDirs.has(entry.name) ? [] : sourceFiles(entryPath);
      if (!/\.(?:c|m)?(?:j|t)sx?$/.test(entry.name)) return [];
      if (/\.(?:test|spec)\.[^.]+$|\.d\.[cm]?ts$/.test(entry.name)) return [];
      return [entryPath];
    }),
  );
  return files.flat();
}

const appSource = resolve(process.cwd(), "src");
const kitSource = join(packagesRoot, "bot-kit", "src") + sep;

function violatesPackageBoundary(file: string, spec: string): boolean {
  if (spec === schemasPackage) return !file.startsWith(join(packagesRoot, "pubchi", "src") + sep);
  if (spec.startsWith("@pubky/")) return true;
  if (!spec.startsWith(".")) return false;

  // Schemas are self-contained. Consumers must use the public entry in both
  // the physical packages/ layout and the legacy src/ symlink layout.
  if (file.startsWith(schemasSource + sep)) return !resolve(dirname(file), spec).startsWith(schemasSource + sep);
  if (spec.split(/[/\\]/).includes("pubchi-schemas")) return true;
  const target = resolve(dirname(file), spec);
  if (target === appSource || target.startsWith(appSource + sep)) return true;

  // Bot Kit cannot reach back into an application through either the physical
  // packages/ tree or a sibling link under src/.
  if (file.startsWith(kitSource)) return !target.startsWith(kitSource);

  // Pubchi still imports Bot Kit through the src/<package> symlink layout.
  const [pkg, folder, ...rest] = relative(packagesRoot, file).split(sep);
  if (folder !== "src") return false;
  const logicalFile = join(appSource, pkg, ...rest);
  const logicalTarget = resolve(dirname(logicalFile), spec);
  const [first] = relative(appSource, logicalTarget).split(sep);
  return first !== ".." && first !== pkg && !existsSync(join(packagesRoot, first, "src"));
}

describe("package import boundaries", () => {
  it("rejects paths back into app source at any package depth", () => {
    const file = join(packagesRoot, "bot-kit", "src", "feature.ts");
    const nested = join(packagesRoot, "pubchi", "src", "tools", "search.ts");
    expect(violatesPackageBoundary(file, "../../../src/db.js")).toBe(true);
    expect(violatesPackageBoundary(nested, "../../../../src/./publish.js")).toBe(true);
    expect(violatesPackageBoundary(nested, "../../../../src")).toBe(true);
    expect(violatesPackageBoundary(file, "../../src/publish.js")).toBe(true);
    expect(violatesPackageBoundary(nested, "../../../src/db.js")).toBe(true);
    expect(violatesPackageBoundary(file, "../db.js")).toBe(true);
    expect(violatesPackageBoundary(nested, "../../publish.js")).toBe(true);
    expect(violatesPackageBoundary(nested, "../../engine/ingest.js")).toBe(true);
    expect(violatesPackageBoundary(file, "../engine/publish/publisher.js")).toBe(true);
    expect(violatesPackageBoundary(file, "@pubky/pubchi")).toBe(true);
    expect(violatesPackageBoundary(file, "../pubchi/process.js")).toBe(true);
    expect(violatesPackageBoundary(file, "../../pubchi/src/process.js")).toBe(true);
    expect(violatesPackageBoundary(file, "../../../src/signing-key.js")).toBe(true);
    expect(violatesPackageBoundary(file, "./helpers.js")).toBe(false);
    expect(violatesPackageBoundary(nested, "../../../../src-other/foo.js")).toBe(false);
    expect(violatesPackageBoundary(nested, "../../bot-kit/brain/index.js")).toBe(false);
  });

  it("allows only Pubchi to import the exact schema workspace entry", () => {
    const file = join(packagesRoot, "pubchi", "src", "process.ts");
    expect(violatesPackageBoundary(file, "@pubky/pubchi-schemas")).toBe(false);
    for (const spec of [
      "@pubky/pubchi-schemas/request",
      "@pubky/pubchi-schemas-extra",
      "@pubky/bot-kit",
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
    expect(violatesPackageBoundary(schemasEntry, "../../../src/db.js")).toBe(true);
    expect(violatesPackageBoundary(schemasEntry, "../../bot-kit/src/publish/publisher.js")).toBe(true);
    expect(violatesPackageBoundary(schemasEntry, "../../bot-kit/src/security/keys.js")).toBe(true);
  });

  it("keeps package source independent from the app root and unapproved package imports", async () => {
    const violations: string[] = [];
    for (const file of await sourceFiles(packagesRoot)) {
      const imports = importSpecs(file, await readFile(file, "utf8"));
      if (imports.some((spec) => violatesPackageBoundary(file, spec))) {
        violations.push(relative(packagesRoot, file));
      }
    }

    expect(violations).toEqual([]);
  });
});

const FORBIDDEN_PATH = /\/src\/engine\/|\/bot-kit\/(?:src\/)?publish\/|\/bot-kit\/(?:src\/)?tags\/|homeserver(?!-read)/;

// Label validation only. Neither file takes a transport or writes a tag.
const ALLOWED_TAG_FILES = /\/bot-kit\/(?:src\/)?tags\/(?:policy|denylist)\.ts$/;

function resolveImport(spec: string, fromFile: string): string | null {
  // Walk source even when the installed workspace exports compiled JavaScript.
  if (spec === schemasPackage) return schemasEntry;
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), spec);
  const candidates = [base.replace(/\.js$/, ".ts"), base, `${base}.ts`, join(base, "index.ts")];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // try next
    }
  }
  throw new Error(`Cannot resolve ${spec} from ${fromFile}`);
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

  it("fails closed on syntax errors and computed imports", () => {
    expect(() => importSpecs("broken.ts", "import {")).toThrow("Cannot parse broken.ts");
    expect(() => importSpecs("computed.ts", "import(name)")).toThrow("Cannot follow computed import in computed.ts");
  });

  it("fails if a relative import in the schema workspace cannot be followed", () => {
    expect(() => resolveImport("./missing-schema.js", schemasEntry)).toThrow("Cannot resolve ./missing-schema.js");
  });

  it("rejects Jeb engine imports from the Pubchi symlink layout", () => {
    const from = join(layoutRoot, "process.ts");
    for (const spec of [
      "../engine/publish/publisher.js",
      "../engine/publish/homeserver.js",
      "../engine/tags/apply.js",
      "../engine/queue/reason-loop.js",
      "../engine/security/keys.js",
    ]) {
      const resolved = resolveImport(spec, from);
      expect(resolved, spec).not.toBeNull();
      const file = (resolved ?? "").replace(/\\/g, "/");
      expect(FORBIDDEN_PATH.test(file), file).toBe(true);
      expect(ALLOWED_TAG_FILES.test(file), file).toBe(false);
    }
  });

  it("keeps Jeb’s engine out of the shared Bot Kit entry point", () => {
    const root = join(appSource, "bot-kit");
    const graph = walk([join(root, "index.ts")]);
    expect(graph.has(join(root, "security", "keyless.ts"))).toBe(true);
    expect([...graph].filter((file) => !file.startsWith(root + sep))).toEqual([]);
  });

  it.each(["pubchi-main", "pubchi-migrate"])("keeps the %s entry point independent of Jeb", (entry) => {
    const graph = walk([join(appSource, entry + ".ts")]);
    const runtime = entry === "pubchi-main";
    const shared = new Set([
      entry + ".ts",
      "pubchi-cli.ts",
      "pubchi-database.ts",
      "infrastructure/database/pubchi-migrator.ts",
      "log.ts",
      "bot-kit/log.ts",
    ]);
    if (runtime) {
      shared.add("pubchi-config.ts");
      shared.add("pubchi-production.ts");
    }
    const unexpected = [...graph].filter((file) => {
      const path = relative(appSource, file).split(sep).join("/");
      if (shared.has(path)) return false;
      if (!runtime) return true;
      if (file.startsWith(schemasSource + sep) || path.startsWith("pubchi/")) return false;
      if (!path.startsWith("bot-kit/")) return true;
      return (
        /^(?:bot-kit\/(?:security\/keys\.ts|answer\/|queue\/ingest-store\.ts))/.test(path) ||
        (FORBIDDEN_PATH.test("/" + path) && !ALLOWED_TAG_FILES.test("/" + path))
      );
    });
    expect(unexpected).toEqual([]);
    expect(graph.has(join(layoutRoot, "process.ts"))).toBe(runtime);
    expect(graph.has(join(appSource, "infrastructure/database/pubchi-migrator.ts"))).toBe(true);
  });

  it("transitive graph from process/http/index reaches no publish, tags, or session homeserver", () => {
    const entries = ["process.ts", "http.ts", "index.ts"].map((name) => {
      const full = join(layoutRoot, name);
      expect(existsSync(full), full).toBe(true);
      return full;
    });
    const graph = walk(entries);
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
