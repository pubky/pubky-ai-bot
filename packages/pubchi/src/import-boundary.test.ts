import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";

const packagesRoot = resolve(process.cwd(), "packages");
// Pubchi reaches Bot Kit as `../bot-kit`, which exists only in the `src/` symlink layout. The walk
// stays on those paths: a real path under `packages/pubchi/src` has no `../bot-kit` beside it.
const layoutRoot = resolve(process.cwd(), "src", "pubchi");
const importFromAppRoot = /(?:from\s+|import\s*(?:\(\s*)?)["'](?:\.\.\/\.\.\/src\/|@pubky\/)/;

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(entryPath);
    if (!/\.(?:c|m)?(?:j|t)sx?$/.test(entry.name) || /\.(?:test|spec)\.[^.]+$/.test(entry.name)) return [];
    return [entryPath];
  }));
  return files.flat();
}

describe("package import boundaries", () => {
  it("keeps package source independent from the app root and package aliases", async () => {
    const violations: string[] = [];
    for (const file of await sourceFiles(packagesRoot)) {
      const source = await readFile(file, "utf8");
      if (importFromAppRoot.test(source)) violations.push(relative(packagesRoot, file));
    }

    expect(violations).toEqual([]);
  });
});

const FORBIDDEN_PATH =
  /\/bot-kit\/(?:src\/)?publish\/|\/bot-kit\/(?:src\/)?tags\/|homeserver(?!-read)/;

// Label validation only. Neither file takes a transport or writes a tag.
const ALLOWED_TAG_FILES = /\/bot-kit\/(?:src\/)?tags\/(?:policy|denylist)\.ts$/;

const IMPORT_SPEC = /(?:from\s+|import\s+)["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;

function importSpecs(src: string): string[] {
  return [...src.matchAll(IMPORT_SPEC)].map((m) => m[1] ?? m[2] ?? "").filter(Boolean);
}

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
    for (const spec of importSpecs(src)) {
      const next = resolveImport(spec, file);
      if (next) stack.push(next);
    }
  }
  return seen;
}

describe("import boundary: no publisher, no homeserver write, no PUT", () => {
  it("walk matches static and dynamic import specifiers", () => {
    expect(importSpecs(`import { x } from "./a.js";`)).toEqual(["./a.js"]);
    expect(importSpecs(`import "./b.js";`)).toEqual(["./b.js"]);
    expect(importSpecs(`const m = import("./c.js");`)).toEqual(["./c.js"]);
    expect(importSpecs(`await import('./d.js');`)).toEqual(["./d.js"]);
  });

  it("resolves a Bot Kit import from a Pubchi file to a path the forbidden pattern matches", () => {
    const from = join(layoutRoot, "process.ts");
    for (const spec of ["../bot-kit/publish/publisher.js", "../bot-kit/publish/homeserver.js", "../bot-kit/tags/apply.js"]) {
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
