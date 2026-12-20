import { afterEach, describe, expect, it, vi } from "vitest";
import { configFromProcessEnv, parseRole, warnLowProductionLimits } from "./config.js";
import { publicBotPk } from "./homeserver.js";
import { secretFromEnv } from "./signing-key.js";
import { log } from "./log.js";

const saved = { ...process.env };

afterEach(() => {
  for (const k of [
    "DATABASE_URL",
    "JEB_DB_URL_REASON",
    "JEB_DB_URL_INGEST",
    "JEB_DB_URL_PUBLISH",
    "JEB_SCRUB_DISABLED_RULES",
    "JEB_BRAIN",
    "JEB_BRAIN_SUPPORTS_IMAGES",
    "JEB_BRAIN_EGRESS_DANGEROUS",
    "JEB_MODEL_BASE_URL",
    "JEB_MODEL",
    "JEB_MODEL_API_KEY",
    "JEB_MODEL_TEMPERATURE",
    "JEB_MODEL_FALLBACK",
    "JEB_MODEL_FALLBACK_AFTER_MS",
    "JEB_MODEL_MAX_OUTPUT_TOKENS",
    "JEB_NEXUS_URL",
    "JEB_IMAGE_ENABLED",
    "JEB_IMAGE_CDN_URL",
    "JEB_IMAGE_ALLOWED_HOSTS",
    "JEB_IMAGE_MAX_COUNT",
    "JEB_IMAGE_MAX_BYTES",
    "JEB_IMAGE_TOTAL_MAX_BYTES",
    "JEB_IMAGE_MAX_ESTIMATED_TOKENS",
    "JEB_IMAGE_TIMEOUT_MS",
  ])
    delete process.env[k];
  Object.assign(process.env, saved);
});

it.each([
  ["--role="],
  ["--role=ingest"],
  ["--role=ingest", "--role", "publish"],
  ["--role", "publish", "--role=ingest"],
])("rejects equals-form roles before selecting a signing role (%s)", (...args) => {
  expect(() => parseRole(["node", "main.js", ...args])).toThrow(/--role/);
});

function withDbEnv(extra: Record<string, string>): void {
  delete process.env.JEB_DB_URL_REASON;
  delete process.env.JEB_DB_URL_INGEST;
  delete process.env.JEB_DB_URL_PUBLISH;
  delete process.env.JEB_BRAIN;
  delete process.env.JEB_BRAIN_EGRESS_DANGEROUS;
  delete process.env.JEB_MODEL_BASE_URL;
  process.env.DATABASE_URL = "postgres://shared@127.0.0.1:5432/jeb";
  Object.assign(process.env, extra);
}

describe("model fallback config (JEB_MODEL_FALLBACK / JEB_MODEL_FALLBACK_AFTER_MS)", () => {
  it("is off by default with a 60 s first-response window", () => {
    withDbEnv({});
    const cfg = configFromProcessEnv({ requireSecret: false, role: "reason" });
    expect(cfg.modelFallback).toBeUndefined();
    expect(cfg.modelFallbackAfterMs).toBe(60_000);
  });

  it("reads both variables, trimming the model name", () => {
    withDbEnv({ JEB_MODEL_FALLBACK: " kimi-k3 ", JEB_MODEL_FALLBACK_AFTER_MS: "20000" });
    const cfg = configFromProcessEnv({ requireSecret: false, role: "reason" });
    expect(cfg.modelFallback).toBe("kimi-k3");
    expect(cfg.modelFallbackAfterMs).toBe(20_000);
  });
});

describe("per-role database URLs (JEB_DB_URL_REASON / JEB_DB_URL_INGEST)", () => {
  it.each(["reason", "scout-canary"] as const)("%s prefers JEB_DB_URL_REASON", (role) => {
    withDbEnv({ JEB_DB_URL_REASON: "postgres://jeb_reason@127.0.0.1:5432/jeb" });
    const cfg = configFromProcessEnv({ requireSecret: false, role });
    expect(cfg.databaseUrl).toBe("postgres://jeb_reason@127.0.0.1:5432/jeb");
  });

  it("reason role falls back to DATABASE_URL", () => {
    withDbEnv({});
    const cfg = configFromProcessEnv({ requireSecret: false, role: "reason" });
    expect(cfg.databaseUrl).toBe("postgres://shared@127.0.0.1:5432/jeb");
  });

  it("ingest role prefers JEB_DB_URL_INGEST", () => {
    withDbEnv({ JEB_DB_URL_INGEST: "postgres://jeb_ingest@127.0.0.1:5432/jeb" });
    const cfg = configFromProcessEnv({ requireSecret: false, role: "ingest" });
    expect(cfg.databaseUrl).toBe("postgres://jeb_ingest@127.0.0.1:5432/jeb");
  });

  it("ingest-knowledge uses the operator URL even with a restricted ingest override", () => {
    withDbEnv({ JEB_DB_URL_INGEST: "postgres://jeb_ingest@127.0.0.1:5432/jeb" });
    const cfg = configFromProcessEnv({ requireSecret: false, role: "ingest-knowledge" });
    expect(cfg.databaseUrl).toBe("postgres://shared@127.0.0.1:5432/jeb");
  });

  it("publish alone prefers its dedicated URL", () => {
    withDbEnv({ JEB_DB_URL_PUBLISH: " postgres://publish@localhost/jeb " });
    expect(configFromProcessEnv({ requireSecret: false, role: "publish" }).databaseUrl).toBe(
      "postgres://publish@localhost/jeb",
    );
    for (const role of ["ingest", "reason", "all"] as const) {
      expect(configFromProcessEnv({ requireSecret: false, role }).databaseUrl).toBe(
        "postgres://shared@127.0.0.1:5432/jeb",
      );
    }
  });

  it("publish role ignores ingest and reason URLs", () => {
    withDbEnv({
      JEB_DB_URL_REASON: "postgres://jeb_reason@127.0.0.1:5432/jeb",
      JEB_DB_URL_INGEST: "postgres://jeb_ingest@127.0.0.1:5432/jeb",
    });
    const cfg = configFromProcessEnv({ requireSecret: false, role: "publish" });
    expect(cfg.databaseUrl).toBe("postgres://shared@127.0.0.1:5432/jeb");
  });
});

describe("JEB_SCRUB_DISABLED_RULES (scrubber emergency valve)", () => {
  it("defaults to an empty set", () => {
    withDbEnv({});
    const cfg = configFromProcessEnv({ requireSecret: false, role: "reason" });
    expect(cfg.scrubDisabledRules.size).toBe(0);
  });
  it("parses a comma-separated list of rule ids", () => {
    withDbEnv({ JEB_SCRUB_DISABLED_RULES: "bip39, env_assignment" });
    const cfg = configFromProcessEnv({ requireSecret: false, role: "reason" });
    expect(cfg.scrubDisabledRules).toEqual(new Set(["bip39", "env_assignment"]));
  });
  it("warns on and filters out unrecognized rule ids", () => {
    withDbEnv({ JEB_SCRUB_DISABLED_RULES: "bip39, bip-39" });
    const spy = vi.spyOn(log, "warn");
    const cfg = configFromProcessEnv({ requireSecret: false, role: "reason" });
    expect(cfg.scrubDisabledRules).toEqual(new Set(["bip39"]));
    const hit = spy.mock.calls.find((c) => (c[0] as { var?: string }).var === "JEB_SCRUB_DISABLED_RULES");
    expect(hit).toBeDefined();
    expect((hit![0] as { unknown?: string[] }).unknown).toEqual(["bip-39"]);
    spy.mockRestore();
  });
  it("does not warn when every id is recognized", () => {
    withDbEnv({ JEB_SCRUB_DISABLED_RULES: "bip39" });
    const spy = vi.spyOn(log, "warn");
    configFromProcessEnv({ requireSecret: false, role: "reason" });
    expect(spy.mock.calls.some((c) => (c[0] as { var?: string }).var === "JEB_SCRUB_DISABLED_RULES")).toBe(false);
    spy.mockRestore();
  });
});

describe("startup safety for unusually low production limits", () => {
  afterEach(() => {
    delete process.env.JEB_DAILY_TOKEN_BUDGET;
    delete process.env.JEB_MAX_REPLIES_PER_THREAD;
    delete process.env.JEB_USER_DAILY_TOKEN_BUDGET;
    Object.assign(process.env, saved);
  });

  it("defaults global budget to 5e6, user budget to 600k, toolMaxSteps to 4", () => {
    withDbEnv({});
    delete process.env.JEB_DAILY_TOKEN_BUDGET;
    delete process.env.JEB_USER_DAILY_TOKEN_BUDGET;
    delete process.env.JEB_TOOL_MAX_STEPS;
    delete process.env.JEB_MAX_REPLIES_PER_THREAD;
    const cfg = configFromProcessEnv({ requireSecret: false, role: "reason" });
    expect(cfg.dailyTokenBudget).toBe(5_000_000);
    expect(cfg.userDailyTokenBudget).toBe(600_000);
    expect(cfg.modelPricePerMtokIn).toBe(0.6);
    expect(cfg.modelPricePerMtokOut).toBe(2.5);
    expect(cfg.toolMaxSteps).toBe(4);
    expect(cfg.maxRepliesPerThread).toBe(12);
  });

  it("warns when JEB_DAILY_TOKEN_BUDGET or JEB_MAX_REPLIES_PER_THREAD are unusually low", () => {
    const spy = vi.spyOn(log, "warn");
    warnLowProductionLimits({ dailyTokenBudget: 200_000, maxRepliesPerThread: 1 });
    const msgs = spy.mock.calls.map((c) => String(c[1]));
    expect(msgs.some((m) => m.includes("unusually low") && m.includes("5000000"))).toBe(true);
    expect(msgs.some((m) => m.includes("unusually low") && m.includes("12"))).toBe(true);
    const vars = spy.mock.calls.map((c) => (c[0] as { var?: string }).var);
    expect(vars).toContain("JEB_DAILY_TOKEN_BUDGET");
    expect(vars).toContain("JEB_MAX_REPLIES_PER_THREAD");
    spy.mockRestore();
  });

  it("does not warn at production defaults", () => {
    const spy = vi.spyOn(log, "warn");
    warnLowProductionLimits({ dailyTokenBudget: 5_000_000, maxRepliesPerThread: 12 });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("logs the warn from configFromProcessEnv when env is low", () => {
    withDbEnv({ JEB_DAILY_TOKEN_BUDGET: "999", JEB_MAX_REPLIES_PER_THREAD: "1" });
    const spy = vi.spyOn(log, "warn");
    configFromProcessEnv({ requireSecret: false, role: "reason" });
    expect(spy.mock.calls.some((c) => (c[0] as { var?: string }).var === "JEB_DAILY_TOKEN_BUDGET")).toBe(true);
    spy.mockRestore();
  });
});

describe("image understanding config", () => {
  it("defaults on with bounded downloads and derives the Pubky CDN from Nexus", () => {
    withDbEnv({ JEB_NEXUS_URL: "https://nexus.example" });
    const cfg = configFromProcessEnv({ requireSecret: false, role: "reason" });
    expect(cfg.imageEnabled).toBe(true);
    expect(cfg.imageMaxCount).toBe(4);
    expect(cfg.imageMaxBytes).toBe(5 * 1024 * 1024);
    expect(cfg.imageTotalMaxBytes).toBe(10 * 1024 * 1024);
    expect(cfg.imageMaxEstimatedTokens).toBe(64_000);
    expect(cfg.imageTimeoutMs).toBe(5_000);
    expect(cfg.imageCdnUrl).toBe("https://nexus.example/static");
    expect(cfg.imageAllowedHosts).toEqual(new Set(["nexus.example"]));
    expect(cfg.brainSupportsImages).toBeUndefined();
    expect(cfg.modelMaxOutputTokens).toBe(4_096);
  });

  it("supports an explicit CDN and additional exact hosts", () => {
    withDbEnv({
      JEB_IMAGE_ENABLED: "0",
      JEB_IMAGE_CDN_URL: "https://cdn.example/static/",
      JEB_IMAGE_ALLOWED_HOSTS: "images.example, OTHER.example",
    });
    const cfg = configFromProcessEnv({ requireSecret: false, role: "reason" });
    expect(cfg.imageEnabled).toBe(false);
    expect(cfg.imageCdnUrl).toBe("https://cdn.example/static");
    expect(cfg.imageAllowedHosts).toEqual(new Set(["cdn.example", "images.example", "other.example"]));
  });

  it.each([
    ["JEB_IMAGE_MAX_COUNT", "1.5"],
    ["JEB_IMAGE_MAX_COUNT", "11"],
    ["JEB_IMAGE_MAX_BYTES", "10485761"],
    ["JEB_IMAGE_MAX_BYTES", "1.5"],
    ["JEB_IMAGE_TOTAL_MAX_BYTES", "41943041"],
    ["JEB_IMAGE_MAX_ESTIMATED_TOKENS", "500001"],
    ["JEB_IMAGE_MAX_ESTIMATED_TOKENS", "1.5"],
    ["JEB_IMAGE_TIMEOUT_MS", "30001"],
    ["JEB_IMAGE_TIMEOUT_MS", "1.5"],
    ["JEB_MODEL_MAX_OUTPUT_TOKENS", "16385"],
    ["JEB_MODEL_MAX_OUTPUT_TOKENS", "1.5"],
  ])("rejects invalid bounded setting %s=%s", (name, value) => {
    withDbEnv({ [name]: value });
    expect(() => configFromProcessEnv({ requireSecret: false, role: "reason" })).toThrow(/invalid config/);
  });

  it("rejects aggregate bytes below per-image bytes", () => {
    withDbEnv({ JEB_IMAGE_MAX_BYTES: "1024", JEB_IMAGE_TOTAL_MAX_BYTES: "1023" });
    expect(() => configFromProcessEnv({ requireSecret: false, role: "reason" })).toThrow(/greater than or equal/);
  });

  it("accepts valid reduced integer limits", () => {
    withDbEnv({
      JEB_IMAGE_MAX_COUNT: "1",
      JEB_IMAGE_MAX_BYTES: "1024",
      JEB_IMAGE_TOTAL_MAX_BYTES: "2048",
      JEB_IMAGE_MAX_ESTIMATED_TOKENS: "4096",
      JEB_IMAGE_TIMEOUT_MS: "250",
    });
    const parsed = configFromProcessEnv({ requireSecret: false, role: "reason" });
    expect([
      parsed.imageMaxCount,
      parsed.imageMaxBytes,
      parsed.imageTotalMaxBytes,
      parsed.imageMaxEstimatedTokens,
      parsed.imageTimeoutMs,
    ]).toEqual([1, 1024, 2048, 4096, 250]);
  });
});

describe("JEB_BRAIN selection and egress", () => {
  it("defaults to moonshot with today's model env names", () => {
    withDbEnv({
      JEB_MODEL: "kimi-k3",
      JEB_MODEL_BASE_URL: "https://api.moonshot.ai/v1",
      JEB_MODEL_API_KEY: "sk-test",
    });
    const cfg = configFromProcessEnv({ requireSecret: false, role: "reason" });
    expect(cfg.brain).toBe("moonshot");
    expect(cfg.brainEgressDangerous).toBe(false);
    expect(cfg.model).toBe("kimi-k3");
    expect(cfg.modelBaseUrl).toBe("https://api.moonshot.ai/v1");
    expect(cfg.modelApiKey).toBe("sk-test");
  });

  it("selects openai-compatible and ollama", () => {
    withDbEnv({
      JEB_BRAIN: "openai-compatible",
      JEB_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
    });
    expect(configFromProcessEnv({ requireSecret: false, role: "reason" }).brain).toBe("openai-compatible");
    withDbEnv({ JEB_BRAIN: "ollama" });
    expect(configFromProcessEnv({ requireSecret: false, role: "reason" }).brain).toBe("ollama");
  });

  it("parses only explicit image-capability declarations", () => {
    withDbEnv({ JEB_BRAIN_SUPPORTS_IMAGES: "1" });
    expect(configFromProcessEnv({ requireSecret: false, role: "reason" }).brainSupportsImages).toBe(true);
    withDbEnv({ JEB_BRAIN_SUPPORTS_IMAGES: "0" });
    expect(configFromProcessEnv({ requireSecret: false, role: "reason" }).brainSupportsImages).toBe(false);
    withDbEnv({ JEB_BRAIN_SUPPORTS_IMAGES: "yes" });
    expect(() => configFromProcessEnv({ requireSecret: false, role: "reason" })).toThrow(/JEB_BRAIN_SUPPORTS_IMAGES/);
  });

  it("rejects an unknown JEB_BRAIN", () => {
    withDbEnv({ JEB_BRAIN: "anthropic" });
    expect(() => configFromProcessEnv({ requireSecret: false, role: "reason" })).toThrow(/invalid JEB_BRAIN/);
  });

  it("refuses a non-allowlisted Moonshot base URL at startup", () => {
    withDbEnv({
      JEB_BRAIN: "moonshot",
      JEB_MODEL_BASE_URL: "https://api.openai.com/v1",
    });
    expect(() => configFromProcessEnv({ requireSecret: false, role: "reason" })).toThrow(/brain egress refused/);
  });

  it("allows a non-allowlisted host when JEB_BRAIN_EGRESS_DANGEROUS=1", () => {
    withDbEnv({
      JEB_BRAIN: "moonshot",
      JEB_MODEL_BASE_URL: "https://api.openai.com/v1",
      JEB_BRAIN_EGRESS_DANGEROUS: "1",
    });
    const spy = vi.spyOn(log, "warn");
    const cfg = configFromProcessEnv({ requireSecret: false, role: "reason" });
    expect(cfg.brainEgressDangerous).toBe(true);
    expect(cfg.modelBaseUrl).toBe("https://api.openai.com/v1");
    expect(spy.mock.calls.some((c) => (c[0] as { event?: string }).event === "brain_egress_dangerous")).toBe(true);
    spy.mockRestore();
  });

  it("requires JEB_MODEL_BASE_URL for openai-compatible", () => {
    withDbEnv({ JEB_BRAIN: "openai-compatible" });
    expect(() => configFromProcessEnv({ requireSecret: false, role: "reason" })).toThrow(
      /JEB_MODEL_BASE_URL is required/,
    );
  });
});

describe("JEB_BOT_PK signing-key verification in configFromProcessEnv", () => {
  afterEach(() => {
    delete process.env.PUBKY_BOT_SECRET_KEY_HEX;
    delete process.env.JEB_BOT_PK;
    Object.assign(process.env, saved);
  });

  it("accepts matching JEB_BOT_PK and signing secret when requireSecret is true", () => {
    const secretHex = "33".repeat(32);
    const derived = publicBotPk(secretHex);
    withDbEnv({ PUBKY_BOT_SECRET_KEY_HEX: secretHex, JEB_BOT_PK: derived });
    const cfg = configFromProcessEnv({ requireSecret: true, role: "publish", secretKeyHex: secretFromEnv() });
    expect(cfg.botPk).toBe(derived);
  });

  it("rejects a malformed secret passed directly without including it in the error", () => {
    withDbEnv({});
    const secretKeyHex = "malformed-direct-signing-secret";
    const read = () => configFromProcessEnv({ requireSecret: true, role: "publish", secretKeyHex });
    expect(read).toThrow(/invalid config: secretKeyHex/);
    expect(read).not.toThrow(secretKeyHex);
  });

  it("fails fast when JEB_BOT_PK disagrees with derived signing key and never echoes the secret", () => {
    const secretHex = "33".repeat(32);
    const wrongPk = publicBotPk("44".repeat(32));
    withDbEnv({ PUBKY_BOT_SECRET_KEY_HEX: secretHex, JEB_BOT_PK: wrongPk });
    let errMsg = "";
    try {
      configFromProcessEnv({ requireSecret: true, role: "publish", secretKeyHex: secretFromEnv() });
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg).toMatch(/JEB_BOT_PK/);
    expect(errMsg).not.toContain(secretHex);
  });
});
