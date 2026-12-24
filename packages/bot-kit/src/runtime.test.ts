import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { registerScrubEnvironment, scanForSecrets } from "./security/secret-scrub.js";
import { scoutSwitchBlocked } from "./scout/budget.js";

// Direct, optional-chained, bracket and globalThis reads of the process environment, plus a named
// `env` import from `process`. Aliases, destructuring and default or namespace imports are not caught.
const ENVIRONMENT_READS = [
  /\bprocess\s*(?:\?\s*\.|\.)\s*env\b/,
  /\bprocess\s*(?:\?\s*\.)?\s*\[\s*["'`]env["'`]\s*\]/,
  /\bglobalThis\s*(?:\?\s*\.|\.)\s*process\b/,
  /\bglobalThis\s*(?:\?\s*\.)?\s*\[\s*["'`]process["'`]\s*\]/,
  /\bimport\s*\{[^}]*\benv\b[^}]*\}\s*from\s*["'](?:node:)?process["']/,
];
const readsEnvironment = (source: string) => ENVIRONMENT_READS.some((pattern) => pattern.test(source));

it("leaves runtime environment reads to applications", () => {
  const files = readdirSync(import.meta.dirname, { recursive: true }).filter(
    (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
  );
  expect(files.length).toBeGreaterThan(0);
  const readers = files.filter((name) => readsEnvironment(readFileSync(join(import.meta.dirname, name), "utf8")));
  expect(readers).toEqual([]);
});

it.each([
  "const url = process.env.DATABASE_URL;",
  "const url = process . env.DATABASE_URL;",
  "const url = process?.env.DATABASE_URL;",
  'const url = process["env"].DATABASE_URL;',
  "const url = process['env'].DATABASE_URL;",
  'const url = process?.["env"].DATABASE_URL;',
  "const url = globalThis.process.env.DATABASE_URL;",
  "const runtime = globalThis?.process;",
  'const runtime = globalThis["process"];',
  'import { env } from "node:process";',
  'import { argv, env as values } from "process";',
])("recognizes the environment read in %s", (source) => {
  expect(readsEnvironment(source)).toBe(true);
});

it.each([
  "const pid = process.pid;",
  "process.on('SIGTERM', stop);",
  "const environment = options.env;",
  'import { argv } from "node:process";',
  'import { env } from "./runtime.js";',
  "const subprocess = { env: {} };",
])("accepts %s", (source) => {
  expect(readsEnvironment(source)).toBe(false);
});

it("requires an explicit secret source and follows the application's live values", () => {
  const token = "test-credential-93853";
  expect(() => scanForSecrets(token)).toThrow("Secret screening requires a configured environment");
  const env: NodeJS.ProcessEnv = {};
  registerScrubEnvironment(env);
  expect(scanForSecrets(token).clean).toBe(true);
  env.ADMIN_TOKEN = token;
  expect(scanForSecrets(token).hits).toContainEqual({ rule: "env_secret" });
});

it("consults the caller's switch on every admission before querying storage", async () => {
  let disabled = false;
  let reads = 0;
  const check = () =>
    scoutSwitchBlocked(
      async () => {
        reads++;
        return false;
      },
      () => disabled,
    );
  expect(await check()).toBe(false);
  disabled = true;
  expect(await check()).toBe(true);
  expect(reads).toBe(1);
});
