import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import yaml from "yaml";
import * as keyPolicy from "@pubky/bot-kit/security/keyless";
import * as workerPolicy from "./engine/security/keys.js";
import {
  assertNoPublisherForbiddenEnv,
  INGEST_ALLOWLIST,
  ingestChildEnv,
  PUBLISH_ALLOWLIST,
  publishChildEnv,
  REASON_ALLOWLIST,
  reasonChildEnv,
  stripKeyMaterialEnv,
} from "./keys.js";

it("keeps Jeb signing-key loaders out of the shared process guards", () => {
  expect(keyPolicy.assertNoKeyMaterial).toBeTypeOf("function");
  expect(workerPolicy.assertNoKeyMaterial).toBe(keyPolicy.assertNoKeyMaterial);
  for (const policy of [keyPolicy, workerPolicy]) {
    expect(policy).not.toHaveProperty("secretFromEnv");
    expect(policy).not.toHaveProperty("secretFromFile");
  }
});

const fullEnv: NodeJS.ProcessEnv = {
  PATH: "/usr/bin",
  HOME: "/home/op",
  NODE_OPTIONS: "--max-old-space-size=512",
  DATABASE_URL: "postgres://localhost/db",
  JEB_BOT_PK: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  JEB_NEXUS_URL: "https://nexus.staging.pubky.app",
  JEB_LOG_LEVEL: "debug",
  JEB_MODEL: "kimi-k3",
  JEB_MODEL_API_KEY: "sk-test-model-key",
  JEB_MODEL_BASE_URL: "https://api.moonshot.ai/v1",
  JEB_MODEL_CACHE: "/cache/jeb-models",
  JEB_EMBED_PROVIDER: "local",
  JEB_SCOUT_URL: "https://nexus-scout.pubky.app",
  JEB_SCOUT_DAILY_CEILING: "400",
  JEB_WEB_PROVIDER: "brave",
  JEB_WEB_DAILY_CEILING: "200",
  JEB_BRAVE_API_KEY: "brave-test-key",
  JEB_SWITCH_WEB: "1",
  JEB_CONTRACT_MODE: "1",
  PUBKY_BOT_SECRET_KEY_HEX: "ab".repeat(32),
  PUBKY_BOT_MNEMONIC: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
  PUBKY_BOT_SECRET_KEY_FILE: "/run/secrets/bot.hex",
  JEB_SIGNUP_TOKEN: "signup-token-value",
  JEB_HOMESERVER: "homeserverpk",
  JEB_SELF_TAGS: "0",
  ADMIN_TOKEN: "admin-token-value",
  JEB_ADMIN_PORT: "9901",
  AWS_SECRET_ACCESS_KEY: "aws-secret",
  GITHUB_TOKEN: "ghp_unrelated",
  GH_TOKEN: "gho_unrelated",
  JEB_GITHUB_TOKEN: "jeb-gh-readonly-token",
};

const FORBIDDEN = [
  "PUBKY_BOT_SECRET_KEY_HEX",
  "PUBKY_BOT_MNEMONIC",
  "PUBKY_BOT_SECRET_KEY_FILE",
  "JEB_SIGNUP_TOKEN",
  "JEB_HOMESERVER",
  "JEB_SELF_TAGS",
  "ADMIN_TOKEN",
  "JEB_ADMIN_PORT",
  "AWS_SECRET_ACCESS_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
];

describe("reasonChildEnv", () => {
  it("passes the Scout breaker settings only to reason", () => {
    const breaker = {
      JEB_SCOUT_BREAKER_FAILURES: "7",
      JEB_SCOUT_BREAKER_WINDOW_MS: "30000",
      JEB_SCOUT_BREAKER_COOLDOWN_MS: "10000",
    };
    expect(reasonChildEnv(breaker)).toMatchObject(breaker);
    for (const name of Object.keys(breaker)) {
      expect(ingestChildEnv(breaker)[name]).toBeUndefined();
      expect(publishChildEnv(breaker)[name]).toBeUndefined();
    }
  });

  it("passes only allowlisted vars that are set", () => {
    const out = reasonChildEnv(fullEnv);
    expect(out.DATABASE_URL).toBe("postgres://localhost/db");
    expect(out.JEB_NEXUS_URL).toBe("https://nexus.staging.pubky.app");
    expect(out.JEB_MODEL_API_KEY).toBe("sk-test-model-key");
    expect(out.JEB_MODEL_CACHE).toBe("/cache/jeb-models");
    expect(out.JEB_SCOUT_DAILY_CEILING).toBe("400");
    expect(out.JEB_WEB_DAILY_CEILING).toBe("200");
    expect(out.JEB_BRAVE_API_KEY).toBe("brave-test-key");
    expect(out.JEB_GITHUB_TOKEN).toBeUndefined();
    expect(out.JEB_LOG_LEVEL).toBe("debug");
    expect(out.PATH).toBe("/usr/bin");
    expect(out.HOME).toBe("/home/op");
    expect(out.NODE_OPTIONS).toBeUndefined();
  });

  it("contains no key material, signup token, or admin token/port", () => {
    const out = reasonChildEnv(fullEnv);
    for (const name of FORBIDDEN) expect(out[name]).toBeUndefined();
    for (const name of Object.keys(out)) expect(name.startsWith("PUBKY_BOT_")).toBe(false);
  });

  it("omits allowlisted vars that are unset", () => {
    const out = reasonChildEnv({ DATABASE_URL: "postgres://localhost/db" });
    expect(out.DATABASE_URL).toBe("postgres://localhost/db");
    expect(out.JEB_MODEL_API_KEY).toBeUndefined();
    expect(out.PATH).toBeUndefined();
  });
});

describe("ingestChildEnv", () => {
  it("passes shared vars but no model, scout, or web keys", () => {
    const out = ingestChildEnv(fullEnv);
    expect(out.DATABASE_URL).toBe("postgres://localhost/db");
    expect(out.JEB_NEXUS_URL).toBe("https://nexus.staging.pubky.app");
    expect(out.JEB_LOG_LEVEL).toBe("debug");
    expect(out.JEB_MODEL_API_KEY).toBeUndefined();
    expect(out.JEB_MODEL).toBeUndefined();
    expect(out.JEB_BRAVE_API_KEY).toBeUndefined();
    expect(out.JEB_EMBED_PROVIDER).toBeUndefined();
    expect(out.JEB_SCOUT_URL).toBeUndefined();
    expect(out.JEB_WEB_PROVIDER).toBeUndefined();
    expect(out.JEB_GITHUB_TOKEN).toBeUndefined();
    expect(out.NODE_OPTIONS).toBeUndefined();
  });

  it("contains no key material, signup token, or admin token/port", () => {
    const out = ingestChildEnv(fullEnv);
    for (const name of FORBIDDEN) expect(out[name]).toBeUndefined();
    for (const name of Object.keys(out)) expect(name.startsWith("PUBKY_BOT_")).toBe(false);
  });
});

describe("stripKeyMaterialEnv", () => {
  it("also removes ADMIN_TOKEN", () => {
    const out = stripKeyMaterialEnv(fullEnv);
    expect(out.PUBKY_BOT_SECRET_KEY_HEX).toBeUndefined();
    expect(out.JEB_SIGNUP_TOKEN).toBeUndefined();
    expect(out.ADMIN_TOKEN).toBeUndefined();
    expect(out.JEB_MODEL_API_KEY).toBe("sk-test-model-key");
  });
});

describe("per-role database URLs in child env", () => {
  it("reasonChildEnv prefers JEB_DB_URL_REASON over DATABASE_URL", () => {
    const out = reasonChildEnv({
      ...fullEnv,
      JEB_DB_URL_REASON: "postgres://jeb_reason@127.0.0.1:5432/jeb",
    });
    expect(out.DATABASE_URL).toBe("postgres://jeb_reason@127.0.0.1:5432/jeb");
    expect(out.JEB_DB_URL_REASON).toBeUndefined();
  });

  it("ingestChildEnv prefers JEB_DB_URL_INGEST over DATABASE_URL", () => {
    const out = ingestChildEnv({
      ...fullEnv,
      JEB_DB_URL_INGEST: "postgres://jeb_ingest@127.0.0.1:5432/jeb",
    });
    expect(out.DATABASE_URL).toBe("postgres://jeb_ingest@127.0.0.1:5432/jeb");
    expect(out.JEB_DB_URL_INGEST).toBeUndefined();
  });

  it("passes only the intended connection to each supervised worker", () => {
    const env = {
      ...fullEnv,
      JEB_DB_URL_INGEST: "postgres://ingest@db/jeb",
      JEB_DB_URL_REASON: "postgres://reason@db/jeb",
      JEB_DB_URL_PUBLISH: "postgres://publish@db/jeb",
    };
    for (const [role, child] of Object.entries({
      ingest: ingestChildEnv(env),
      reason: reasonChildEnv(env),
      publish: publishChildEnv(env),
    })) {
      expect(child.DATABASE_URL).toBe(`postgres://${role}@db/jeb`);
      expect(Object.values(child).filter((value) => value?.startsWith("postgres://"))).toEqual([child.DATABASE_URL]);
    }
    expect(publishChildEnv({ ...fullEnv, JEB_DB_URL_PUBLISH: " " }).DATABASE_URL).toBe(fullEnv.DATABASE_URL);
  });

  it("falls back to DATABASE_URL when the per-role var is unset", () => {
    expect(reasonChildEnv(fullEnv).DATABASE_URL).toBe("postgres://localhost/db");
    expect(ingestChildEnv(fullEnv).DATABASE_URL).toBe("postgres://localhost/db");
  });

  it("reasonChildEnv does not leak JEB_DB_URL_INGEST and vice versa", () => {
    const both = {
      ...fullEnv,
      JEB_DB_URL_REASON: "postgres://jeb_reason@127.0.0.1:5432/jeb",
      JEB_DB_URL_INGEST: "postgres://jeb_ingest@127.0.0.1:5432/jeb",
    };
    expect(reasonChildEnv(both).JEB_DB_URL_INGEST).toBeUndefined();
    expect(ingestChildEnv(both).JEB_DB_URL_REASON).toBeUndefined();
  });
});

/**
 * Drift guard: every JEB_* var referenced in src/config.ts must be either
 * allowlisted for a child role or explicitly excluded here. Adding a config
 * var without updating src/keys.ts fails this test.
 *
 * Exclusion classes:
 * - Secret-class, publish/parent only: JEB_SIGNUP_TOKEN.
 * - Publish role only (publisher keeps the full parent env): JEB_HOMESERVER,
 *   JEB_SELF_TAGS, JEB_ADMIN_PORT, JEB_TESTNET, JEB_MAX_PUBLISH_ATTEMPTS,
 *   JEB_PUBLISH_STALE_MS.
 * - Parent-side credential-bearing inputs: JEB_DB_URL_REASON /
 *   JEB_DB_URL_INGEST / JEB_DB_URL_PUBLISH replace DATABASE_URL in the child env and are never
 *   forwarded verbatim.
 */
const CONFIG_ENV_EXCLUSIONS: readonly string[] = [
  "JEB_SIGNUP_TOKEN",
  "JEB_HOMESERVER",
  "JEB_SELF_TAGS",
  "JEB_ADMIN_PORT",
  "JEB_TESTNET",
  "JEB_MAX_PUBLISH_ATTEMPTS",
  "JEB_PUBLISH_STALE_MS",
  "JEB_DB_URL_REASON",
  "JEB_DB_URL_PUBLISH",
  "JEB_DB_URL_INGEST",
];

/** Secret-class names the ingest role must never receive. */
const INGEST_FORBIDDEN = [
  "JEB_SIGNUP_TOKEN",
  "ADMIN_TOKEN",
  "JEB_MODEL_API_KEY",
  "JEB_EMBED_API_KEY",
  "JEB_BRAVE_API_KEY",
  "JEB_GITHUB_TOKEN",
];

function configEnvRefs(): string[] {
  const src = readFileSync(new URL("./config.ts", import.meta.url), "utf8");
  return [...new Set(src.match(/\bJEB_[A-Z0-9_]+\b/g) ?? [])].sort();
}

function composeServices() {
  const stack = yaml.parse(readFileSync(new URL("../../../docker-compose.yml", import.meta.url), "utf8"));
  expect(stack.include).toEqual(["compose.jeb.yml", "compose.pubchi.yml"]);
  const services: Record<
    string,
    {
      environment: Record<string, string>;
      profiles?: string[];
      command?: string[];
      depends_on?: Record<string, unknown>;
      ports?: string[];
    }
  > = {};
  for (const file of stack.include) {
    const part = yaml.parse(readFileSync(new URL("../../../" + file, import.meta.url), "utf8"));
    Object.assign(services, part.services);
  }
  return services;
}

describe("allowlist coverage drift guard", () => {
  it("covers every JEB_* var referenced in src/config.ts or documents its exclusion", () => {
    const covered = new Set([...REASON_ALLOWLIST, ...INGEST_ALLOWLIST, ...CONFIG_ENV_EXCLUSIONS]);
    const refs = configEnvRefs();
    expect(refs.length).toBeGreaterThan(0);
    const missing = refs.filter((name) => !covered.has(name));
    expect(missing).toEqual([]);
  });

  it("keeps excluded vars out of both child allowlists", () => {
    for (const name of CONFIG_ENV_EXCLUSIONS) {
      expect(REASON_ALLOWLIST).not.toContain(name);
      expect(INGEST_ALLOWLIST).not.toContain(name);
    }
  });

  it("never gives the ingest role key material, signup token, admin token, or model API keys", () => {
    for (const name of INGEST_FORBIDDEN) expect(INGEST_ALLOWLIST).not.toContain(name);
    for (const name of INGEST_ALLOWLIST) expect(name.startsWith("PUBKY_BOT_")).toBe(false);
    for (const name of REASON_ALLOWLIST) expect(name.startsWith("PUBKY_BOT_")).toBe(false);
  });

  it("keeps JEB_GITHUB_TOKEN off reason, ingest, and publish; only the drafts CLI consumes it", () => {
    expect(REASON_ALLOWLIST).not.toContain("JEB_GITHUB_TOKEN");
    expect(INGEST_ALLOWLIST).not.toContain("JEB_GITHUB_TOKEN");
    expect(PUBLISH_ALLOWLIST).not.toContain("JEB_GITHUB_TOKEN");
    expect(REASON_ALLOWLIST).not.toContain("GITHUB_TOKEN");
    expect(REASON_ALLOWLIST).not.toContain("GH_TOKEN");
    expect(PUBLISH_ALLOWLIST).not.toContain("GITHUB_TOKEN");
    expect(PUBLISH_ALLOWLIST).not.toContain("GH_TOKEN");
    expect(PUBLISH_ALLOWLIST).not.toContain("JEB_MODEL_API_KEY");
    expect(PUBLISH_ALLOWLIST).not.toContain("JEB_BRAVE_API_KEY");

    const reason = reasonChildEnv(fullEnv);
    expect(reason.JEB_GITHUB_TOKEN).toBeUndefined();
    expect(reason.GITHUB_TOKEN).toBeUndefined();
    expect(reason.GH_TOKEN).toBeUndefined();
    expect(ingestChildEnv(fullEnv).JEB_GITHUB_TOKEN).toBeUndefined();

    const publish = publishChildEnv({
      ...fullEnv,
      JEB_KNOWLEDGE_ENDPOINT_ENABLED: "1",
      JEB_EMBED_API_KEY: "private",
      JEB_KNOWLEDGE_PRIVATE_HOST: "jeb.internal",
      PUBCHI_KNOWLEDGE_TOKEN: "k".repeat(32),
      JEB_PROACTIVE_MAX_PER_DAY: "2",
    });
    expect(publish.PUBKY_BOT_SECRET_KEY_HEX).toBe(fullEnv.PUBKY_BOT_SECRET_KEY_HEX);
    expect(publish.ADMIN_TOKEN).toBe(fullEnv.ADMIN_TOKEN);
    expect(publish.JEB_ADMIN_PORT).toBe(fullEnv.JEB_ADMIN_PORT);
    expect(publish.JEB_KNOWLEDGE_ENDPOINT_ENABLED).toBeUndefined();
    expect(publish.JEB_KNOWLEDGE_PRIVATE_HOST).toBeUndefined();
    expect(publish.PUBCHI_KNOWLEDGE_TOKEN).toBeUndefined();
    expect(publish.JEB_EMBED_API_KEY).toBeUndefined();
    expect(publish.JEB_PROACTIVE_MAX_PER_DAY).toBe("2");
    expect(publish.JEB_GITHUB_TOKEN).toBeUndefined();
    expect(publish.GITHUB_TOKEN).toBeUndefined();
    expect(publish.GH_TOKEN).toBeUndefined();
    expect(publish.JEB_MODEL_API_KEY).toBeUndefined();
    expect(publish.JEB_BRAVE_API_KEY).toBeUndefined();
    expect(publish.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(publish.NODE_OPTIONS).toBeUndefined();

    expect(() => assertNoPublisherForbiddenEnv({ JEB_GITHUB_TOKEN: "test-github-token-forbidden" })).toThrow(
      /JEB_GITHUB_TOKEN/,
    );
    expect(() => assertNoPublisherForbiddenEnv({ JEB_GITHUB_TOKEN: "" })).toThrow(/JEB_GITHUB_TOKEN/);
    expect(() => assertNoPublisherForbiddenEnv({ GITHUB_TOKEN: "test-gh-token" })).toThrow(/GITHUB_TOKEN/);
    expect(() => assertNoPublisherForbiddenEnv({ GITHUB_TOKEN: "" })).toThrow(/GITHUB_TOKEN/);
    expect(() => assertNoPublisherForbiddenEnv({ GH_TOKEN: "test-gh-token" })).toThrow(/GH_TOKEN/);
    expect(() => assertNoPublisherForbiddenEnv({ GH_TOKEN: "" })).toThrow(/GH_TOKEN/);
    expect(() => assertNoPublisherForbiddenEnv({})).not.toThrow();

    const main = readFileSync(new URL("./jeb-main.ts", import.meta.url), "utf8");
    expect(main).toMatch(/spawnRole\("publish",\s*publishChildEnv\(process\.env\)\)/);
    expect(main).not.toMatch(/spawnRole\("publish",\s*\{\s*\.\.\.process\.env\s*\}\)/);
  });

  it("runs a keyless Compose migration job before workers check the ledger", () => {
    const services = composeServices();
    const job = services["jeb-migrate"];
    expect(job.command).toEqual(["--role", "jeb-migrate"]);
    expect(Object.keys(job.environment).sort()).toEqual(["DATABASE_URL", "JEB_BOT_PK"]);
    for (const role of ["ingest", "reason", "publish"]) {
      const service = services[role];
      expect(service.depends_on?.["jeb-migrate"]).toEqual({ condition: "service_completed_successfully" });
      expect(service.environment.DATABASE_URL).toContain(`JEB_DB_URL_${role.toUpperCase()}`);
      expect(service.environment.JEB_SKIP_MIGRATIONS).toBe("1");
    }
  });

  it("isolates the optional Knowledge reader and its credentials from Jeb in Compose", () => {
    const services = composeServices();
    for (const role of ["ingest", "reason", "publish"]) {
      expect(services[role].environment).not.toHaveProperty("PUBCHI_KNOWLEDGE_TOKEN");
      expect(services[role].environment).not.toHaveProperty("JEB_KNOWLEDGE_ENDPOINT_ENABLED");
    }
    const reader = services.knowledge;
    expect(reader.profiles).toContain("knowledge");
    expect(reader.ports).toBeUndefined();
    expect(reader.environment.DATABASE_URL).toBe("${KNOWLEDGE_DATABASE_URL:-}");
    expect(reader.environment.PUBCHI_KNOWLEDGE_TOKEN).toBe(services.pubchi.environment.PUBCHI_KNOWLEDGE_TOKEN);
    expect(services.pubchi.environment.PUBCHI_KNOWLEDGE_URL).toBe("http://knowledge:8091/internal/knowledge/retrieve");
    for (const name of [...FORBIDDEN, "JEB_MODEL_API_KEY"]) expect(reader.environment).not.toHaveProperty(name);
  });

  it("keeps signing material and the database owner out of the Pubchi runtime", () => {
    const services = composeServices();
    for (const role of ["pubchi-postgres", "pubchi-migrate", "pubchi-grants", "pubchi"]) {
      for (const name of [...FORBIDDEN, "JEB_BOT_PK"]) expect(services[role].environment).not.toHaveProperty(name);
    }
    const runtime = services.pubchi;
    expect(runtime.depends_on?.["pubchi-grants"]).toEqual({ condition: "service_completed_successfully" });
    expect(services["pubchi-grants"].depends_on?.["pubchi-migrate"]).toEqual({
      condition: "service_completed_successfully",
    });
    expect(runtime.environment.DATABASE_URL).toContain("postgres://pubchi_runtime:${PUBCHI_RUNTIME_PASSWORD:?");
    expect(JSON.stringify(runtime.environment)).not.toMatch(/pubchi_migrator|PUBCHI_POSTGRES_PASSWORD/);
  });

  it("keeps JEB_GITHUB_TOKEN out of docker-compose publisher/runtime services and Jeb prod/staging templates", () => {
    for (const [svc, service] of Object.entries(composeServices())) {
      const keys = Object.keys(service.environment);
      expect(keys, `docker-compose service ${svc}`).not.toContain("JEB_GITHUB_TOKEN");
      expect(keys, `docker-compose service ${svc}`).not.toContain("GITHUB_TOKEN");
      expect(keys, `docker-compose service ${svc}`).not.toContain("GH_TOKEN");
    }
    for (const rel of [
      "../../../.env.example",
      "../../../ops/env/jeb.prod.env.example",
      "../../../ops/env/jeb.staging.env.example",
      "../../../ops/env/pubchi.prod.env.example",
      "../../../ops/env/pubchi.staging.env.example",
      "../../../ops/env/pubchi-migrate.env.example",
      "../../../ops/env/knowledge.env.example",
    ]) {
      const text = readFileSync(new URL(rel, import.meta.url), "utf8");
      const parsed: NodeJS.ProcessEnv = {};
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq > 0) parsed[line.slice(0, eq).trim()] = line.slice(eq + 1);
      }
      expect(parsed.JEB_GITHUB_TOKEN, rel).toBeUndefined();
      expect(parsed.GITHUB_TOKEN, rel).toBeUndefined();
      expect(parsed.GH_TOKEN, rel).toBeUndefined();
      expect(() => assertNoPublisherForbiddenEnv(parsed), rel).not.toThrow();
    }
  });

  it("keeps JEB_NLQ_TOKEN out of the reason child; nlq role is in-process", () => {
    expect(REASON_ALLOWLIST).not.toContain("JEB_NLQ_TOKEN");
    const out = reasonChildEnv({ ...fullEnv, JEB_NLQ_TOKEN: "nlq-shared-secret" });
    expect(out.JEB_NLQ_TOKEN).toBeUndefined();
    const main = readFileSync(new URL("./jeb-main.ts", import.meta.url), "utf8");
    expect(main).toMatch(/if \(role === "nlq"\)/);
    expect(main).not.toMatch(/spawnRole\("nlq"/);
  });

  it("passes reason-only limit and scrub-valve vars to the reason child but not ingest", () => {
    const env: NodeJS.ProcessEnv = {
      ...fullEnv,
      JEB_USER_DAILY_TOKEN_BUDGET: "600000",
      JEB_ANSWER_BUDGET_MS: "180000",
      JEB_REPLY_DEADLINE_MS: "240000",
      JEB_SCRUB_DISABLED_RULES: "bip39",
    };
    const reason = reasonChildEnv(env);
    expect(reason.JEB_USER_DAILY_TOKEN_BUDGET).toBe("600000");
    expect(reason.JEB_ANSWER_BUDGET_MS).toBe("180000");
    expect(reason.JEB_REPLY_DEADLINE_MS).toBe("240000");
    expect(reason.JEB_SCRUB_DISABLED_RULES).toBe("bip39");
    const ingest = ingestChildEnv(env);
    expect(ingest.JEB_USER_DAILY_TOKEN_BUDGET).toBeUndefined();
    expect(ingest.JEB_ANSWER_BUDGET_MS).toBeUndefined();
    expect(ingest.JEB_REPLY_DEADLINE_MS).toBeUndefined();
    expect(ingest.JEB_SCRUB_DISABLED_RULES).toBeUndefined();
  });
});
