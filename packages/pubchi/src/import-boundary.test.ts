import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { parseSync, Visitor } from "oxc-parser";
import { describe, expect, it } from "vitest";

const packagesRoot = resolve(process.cwd(), "packages");
const schemasPackage = "@pubky/pubchi-schemas";
const schemasSource = join(packagesRoot, "pubchi-schemas", "src");
const schemasEntry = join(schemasSource, "index.ts");
// Pubchi reaches Bot Kit as `../bot-kit`, which exists only in the `src/` symlink layout. The walk
// stays on those paths: a real path under `packages/pubchi/src` has no `../bot-kit` beside it.
const layoutRoot = resolve(process.cwd(), "src", "pubchi");

// Include type-only references and re-exports. The visitor also decodes escaped
// specifiers without treating import-like text in comments and strings as code.
function importSpecs(file: string, source: string): string[] {
  const parsed = parseSync(file, source);
  if (parsed.errors.length) throw new Error(`Cannot parse ${file}: ${parsed.errors[0].message}`);

  const specs: string[] = [];
  new Visitor({
    ImportDeclaration: (node) => specs.push(node.source.value),
    ExportAllDeclaration: (node) => specs.push(node.source.value),
    ExportNamedDeclaration(node) {
      if (node.source) specs.push(node.source.value);
    },
    TSImportType: (node) => specs.push(node.source.value),
    TSExternalModuleReference: (node) => specs.push(node.expression.value),
    ImportExpression({ source, start }) {
      if (source.type === "Literal" && typeof source.value === "string") {
        specs.push(source.value);
      } else if (source.type === "TemplateLiteral" && source.expressions.length === 0) {
        specs.push(source.quasis[0].value.cooked ?? source.quasis[0].value.raw);
      } else {
        throw new Error(`Cannot follow computed import in ${file} at offset ${start}`);
      }
    },
  }).visit(parsed.program);
  return specs;
}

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

function violatesPackageBoundary(file: string, spec: string): boolean {
  if (spec === schemasPackage) return !file.startsWith(join(packagesRoot, "pubchi", "src") + sep);
  if (spec.startsWith("@pubky/")) return true;
  if (!spec.startsWith(".")) return false;

  // Schemas are self-contained. Consumers must use the public entry in both
  // the physical packages/ layout and the legacy src/ symlink layout.
  if (file.startsWith(schemasSource + sep)) return !resolve(dirname(file), spec).startsWith(schemasSource + sep);
  if (spec.split(/[/\\]/).includes("pubchi-schemas")) return true;
  return spec.startsWith("../../src/");
}

describe("package import boundaries", () => {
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

const FORBIDDEN_PATH = /\/bot-kit\/(?:src\/)?publish\/|\/bot-kit\/(?:src\/)?tags\/|homeserver(?!-read)/;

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

  it("fails closed on syntax errors and computed imports", () => {
    expect(() => importSpecs("broken.ts", "import {")).toThrow("Cannot parse broken.ts");
    expect(() => importSpecs("computed.ts", "import(name)")).toThrow("Cannot follow computed import in computed.ts");
  });

  it("fails if a relative import in the schema workspace cannot be followed", () => {
    expect(() => resolveImport("./missing-schema.js", schemasEntry)).toThrow("Cannot resolve ./missing-schema.js");
  });

  it("resolves a Bot Kit import from a Pubchi file to a path the forbidden pattern matches", () => {
    const from = join(layoutRoot, "process.ts");
    for (const spec of [
      "../bot-kit/publish/publisher.js",
      "../bot-kit/publish/homeserver.js",
      "../bot-kit/tags/apply.js",
    ]) {
      const resolved = resolveImport(spec, from);
      expect(resolved, spec).not.toBeNull();
      const file = (resolved ?? "").replace(/\\/g, "/");
      expect(FORBIDDEN_PATH.test(file), file).toBe(true);
      expect(ALLOWED_TAG_FILES.test(file), file).toBe(false);
    }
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
