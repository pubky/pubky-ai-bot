import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { registerScrubEnvironment, scanForSecrets } from "./security/secret-scrub.js";
import { scoutSwitchBlocked } from "./scout/budget.js";

it("leaves runtime environment reads to applications", () => {
  const files = readdirSync(import.meta.dirname, { recursive: true }).filter(
    (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
  );
  expect(files.length).toBeGreaterThan(0);
  const readers = files.filter((name) =>
    /\bprocess\s*\.\s*env\b/.test(readFileSync(join(import.meta.dirname, name), "utf8")),
  );
  expect(readers).toEqual([]);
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
