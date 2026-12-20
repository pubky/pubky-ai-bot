import { afterEach, expect, it, vi } from "vitest";
import { log } from "@pubky/bot-kit/log";
import { pubchiConfigFromEnv } from "./pubchi-config.js";

const env = {
  DATABASE_URL: "postgres://pubchi@db/pubchi",
  JEB_NEXUS_URL: "https://nexus.example",
  JEB_SCOUT_URL: "https://scout.example",
  JEB_BRAIN: "moonshot",
  JEB_MODEL_API_KEY: "test-key",
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("keeps Pubchi defaults independent of Jeb signing, writer and worker configuration", () => {
  vi.stubEnv("PORT", "9999");
  const cfg = pubchiConfigFromEnv({
    ...env,
    JEB_PORT: "invalid",
    JEB_WRITER_EPOCH: "invalid",
    JEB_POLL_MS: "invalid",
    JEB_WEEKLY_TZ: "invalid",
  });
  expect(cfg).toStrictEqual({
    databaseUrl: env.DATABASE_URL,
    nexusUrl: env.JEB_NEXUS_URL,
    scoutUrl: env.JEB_SCOUT_URL,
    pubchiPort: 3015,
    pubchiBind: "127.0.0.1",
    scoutEnabled: true,
    scoutBreaker: { failures: 5, windowMs: 60_000, cooldownMs: 60_000 },
    skipSchemaRefresh: false,
    scoutTimeoutMs: 12_000,
    scoutLimitMax: 50,
    scoutRawEnabled: false,
    scoutPerMentionCap: 12,
    scoutDailyCeiling: 400,
    scoutRawPerUserDaily: 8,
    scoutRawGlobalDaily: 40,
    scoutProfilePropMax: 3,
    scoutClaimantCap: 12,
    scoutMaxQps: 2,
    scoutSchemaRefreshMs: 21_600_000,
    brain: "moonshot",
    model: "kimi-k3.1-pro",
    modelApiKey: env.JEB_MODEL_API_KEY,
    modelBaseUrl: undefined,
    modelTemperature: undefined,
    brainEgressDangerous: false,
    webProvider: "kimi",
    braveApiKey: undefined,
    testnet: false,
  });
});

it("honors the deployment port, model, Scout limits and existing aliases", () => {
  const cfg = pubchiConfigFromEnv({
    ...env,
    PUBCHI_PORT: " ",
    PORT: "5010",
    PUBCHI_BIND: "::1",
    JEB_BRAIN: "ollama",
    JEB_MODEL_API_KEY: undefined,
    JEB_MODEL_TEMPERATURE: "0",
    JEB_SCOUT_RAW_ENABLED: "1",
    JEB_SCOUT_LIMIT_MAX: "125",
    JEB_SCOUT_MAX_QPS: "0.5",
    JEB_SCOUT_BREAKER_FAILURES: "2",
    JEB_SCOUT_BREAKER_WINDOW_MS: "5000",
    JEB_CONTRACT_MODE: "1",
    JEB_WEB_PROVIDER: "moonshot",
    JEB_TESTNET: "1",
  });
  expect(cfg).toMatchObject({
    pubchiPort: 5010,
    pubchiBind: "::1",
    brain: "ollama",
    modelTemperature: 0,
    scoutRawEnabled: true,
    scoutLimitMax: 100,
    scoutMaxQps: 0.5,
    scoutBreaker: { failures: 2, windowMs: 5_000, cooldownMs: 60_000 },
    skipSchemaRefresh: true,
    webProvider: "kimi",
    testnet: true,
  });
  expect(pubchiConfigFromEnv({ ...env, PUBCHI_PORT: "3016", PORT: "5010" }).pubchiPort).toBe(3016);
});

it.each([
  ["JEB_MODEL_TEMPERATURE", "2.1"],
  ["JEB_SCOUT_DAILY_CEILING", "3.5"],
  ["JEB_SCOUT_MAX_QPS", "0"],
  ["JEB_SCOUT_LIMIT_MAX", "Infinity"],
  ["JEB_WEB_PROVIDER", "unsupported"],
  ["JEB_MODEL_API_KEY", " "],
  ["JEB_BRAIN", "unsupported"],
  ["PUBCHI_PORT", "65536"],
  ["PUBKY_BOT_SECRET_KEY_HEX", ""],
  ["JEB_DB_URL_REASON", "postgres://user:private@db/jeb"],
])("rejects invalid or forbidden %s", (name, value) => {
  expect(() => pubchiConfigFromEnv({ ...env, [name]: value })).toThrow(name);
});

it("cannot inherit an origin from the ambient environment when checking an explicit configuration", () => {
  vi.stubEnv("PUBCHI_ALLOWED_ORIGINS", "https://app.example");
  expect(() => pubchiConfigFromEnv({ ...env, PUBCHI_BIND: "0.0.0.0", PUBCHI_BIND_DANGEROUS: "1" })).toThrow(
    "PUBCHI_ALLOWED_ORIGINS",
  );
});

it("retains model egress enforcement before startup and omits credentials from errors", () => {
  const overrides = { ...env, JEB_BRAIN: "openai-compatible" };
  expect(() => pubchiConfigFromEnv(overrides)).toThrow("JEB_MODEL_BASE_URL");
  const external = { ...overrides, JEB_MODEL_BASE_URL: "https://user:private@model.example/v1?token=private" };
  expect(() => pubchiConfigFromEnv(external)).toThrow("brain egress refused");
  expect(() => pubchiConfigFromEnv(external)).not.toThrow("private");
  expect(pubchiConfigFromEnv({ ...external, JEB_BRAIN_EGRESS_DANGEROUS: "1" }).brainEgressDangerous).toBe(true);
});

it("reports disabled scrub rules without echoing unrecognized values", () => {
  const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
  pubchiConfigFromEnv({ ...env, JEB_SCRUB_DISABLED_RULES: "bip39,private" });
  expect(warn).toHaveBeenCalledWith({ event: "security_event", rules: ["bip39"] }, expect.any(String));
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
});
