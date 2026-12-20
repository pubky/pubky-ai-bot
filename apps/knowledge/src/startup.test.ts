import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

const secret = "k42-fixture-marker-not-for-output-7bF";
// Exercise the built entry point, including its actual logger and exit code.
// Only the database query is stubbed. No database or model is needed.
const probe = `
  import { once } from "node:events";
  import { createServer } from "node:net";
  import pg from "pg";
  pg.Pool.prototype.query = async function () {
    if (process.env.PROBE_DB === "error") throw new Error(process.env.DATABASE_URL);
    return { rows: [{ safe: process.env.PROBE_DB === "safe" }] };
  };
  if (process.env.PROBE_BUSY_PORT) {
    const busy = createServer().listen(0, "127.0.0.1");
    await once(busy, "listening");
    process.env.JEB_KNOWLEDGE_PORT = String(busy.address().port);
    busy.unref();
  }
  await import(process.argv[1]);
`;

it.each([
  ["forbidden_credentials", { JEB_DATABASE_URL: "" }],
  ["forbidden_credentials", { PUBKY_BOT_SECRET_KEY_HEX: secret }],
  ["invalid_database_url", { DATABASE_URL: secret }],
  ["invalid_bind", { JEB_KNOWLEDGE_BIND: secret }],
  ["invalid_port", { JEB_KNOWLEDGE_PORT: secret }],
  ["invalid_token", { PUBCHI_KNOWLEDGE_TOKEN: secret.slice(0, 8) }],
  ["invalid_private_host", { JEB_KNOWLEDGE_PRIVATE_HOST: "https://" + secret }],
  ["embedding_config", { JEB_EMBED_PROVIDER: "openai-compatible" }],
  ["database_check", { PROBE_DB: "error" }],
  ["unsafe_database_role", { PROBE_DB: "unsafe" }],
  ["embedding_warmup", { PROBE_DB: "safe" }],
  [
    "listener",
    {
      PROBE_DB: "safe",
      PROBE_BUSY_PORT: "1",
      JEB_EMBED_PROVIDER: "openai-compatible",
      JEB_EMBED_MODEL: "test-model",
      JEB_EMBED_API_KEY: secret,
    },
  ],
] as const)("reports %s without exposing credentials or exception details", (reason, overrides) => {
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", probe, new URL("../dist/main.js", import.meta.url).href],
    {
      env: {
        DATABASE_URL: `postgres://reader:${secret}@localhost/corpus`,
        JEB_KNOWLEDGE_PRIVATE_HOST: "knowledge.internal",
        PUBCHI_KNOWLEDGE_TOKEN: secret,
        JEB_MODEL_LOCAL_ONLY: "1",
        JEB_MODEL_CACHE: "/" + secret,
        ...overrides,
      },
      encoding: "utf8",
      timeout: 5000,
    },
  );
  expect(result.status).toBe(1);
  expect(result.stdout + result.stderr).not.toContain(secret.slice(0, 8));
  expect(result.stdout + result.stderr).not.toContain("postgres://");
  expect(result.stdout + result.stderr).not.toContain("EADDRINUSE");
  expect(result.stdout).toContain(`"reason":"${reason}"`);
});
