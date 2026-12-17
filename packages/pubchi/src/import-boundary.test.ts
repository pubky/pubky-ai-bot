import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { parseSync, Visitor } from "oxc-parser";
import { describe, expect, it } from "vitest";

const packagesRoot = resolve(process.cwd(), "packages");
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

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) return sourceFiles(entryPath);
      if (!/\.(?:c|m)?(?:j|t)sx?$/.test(entry.name) || /\.(?:test|spec)\.[^.]+$/.test(entry.name)) return [];
      return [entryPath];
    }),
  );
  return files.flat();
}

const appSource = resolve(process.cwd(), "src");
const kitSource = join(packagesRoot, "bot-kit", "src") + sep;

function violatesPackageBoundary(file: string, spec: string): boolean {
  if (spec.startsWith("@pubky/")) return true;
  if (!spec.startsWith(".")) return false;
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
    expect(violatesPackageBoundary(file, "@pubky/pubchi")).toBe(true);
    expect(violatesPackageBoundary(file, "../pubchi/process.js")).toBe(true);
    expect(violatesPackageBoundary(file, "../../pubchi/src/process.js")).toBe(true);
    expect(violatesPackageBoundary(file, "../../../src/signing-key.js")).toBe(true);
    expect(violatesPackageBoundary(file, "./helpers.js")).toBe(false);
    expect(violatesPackageBoundary(nested, "../../../../src-other/foo.js")).toBe(false);
    expect(violatesPackageBoundary(nested, "../../bot-kit/brain/index.js")).toBe(false);
  });

  it("keeps package source independent from the app root and package aliases", async () => {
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
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), spec);
  const candidates = [base, `${base}.ts`, base.replace(/\.js$/, ".ts"), join(base, "index.ts")];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // try next
    }
  }
  return null;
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
    const reached = [...walk(entries)].map((file) => file.replace(/\\/g, "/"));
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
