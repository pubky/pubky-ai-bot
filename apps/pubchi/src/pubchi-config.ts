import { scoutBreakerLimits } from "@pubky/bot-kit/scout/circuit";
import { assertBrainEgressAllowed, MOONSHOT_BASE_URL, OLLAMA_BASE_URL } from "@pubky/bot-kit/brain/egress";
import { log } from "@pubky/bot-kit/log";
import { SECRET_SCRUB_RULES } from "@pubky/bot-kit/security/secret-scrub";
import { PUBCHI_DEFAULT_PORT, parsePubchiPort, pubchiBind } from "./env.js";
import type { PubchiProcessConfig } from "./process.js";
import { PUBCHI_RUNTIME_ROLE } from "./pubchi-database.js";
import { assertPubchiProductionConfig } from "./pubchi-production.js";

function warnDisabledScrubRules(raw: string | undefined): void {
  if (!raw) return;
  const requested = new Set(
    raw
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean),
  );
  const rules = SECRET_SCRUB_RULES.filter((rule) => requested.has(rule));
  if (requested.size > rules.length) {
    log.warn(
      { event: "config_warn", var: "JEB_SCRUB_DISABLED_RULES" },
      "unrecognized secret-scrubber rule ids ignored",
    );
  }
  if (rules.length) {
    log.warn({ event: "security_event", rules }, "secret-scrubber rules disabled via JEB_SCRUB_DISABLED_RULES");
  }
}

// Keep deployed JEB_* names for shared services. Pubchi has no writer, bot identity or local publishing queue.
export function pubchiConfigFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const endpoints = {
    databaseUrl: env.DATABASE_URL?.trim() ?? "",
    nexusUrl: env.JEB_NEXUS_URL?.trim() ?? "",
    scoutUrl: env.JEB_SCOUT_URL?.trim() ?? "",
  };
  assertPubchiProductionConfig({ ...endpoints, role: PUBCHI_RUNTIME_ROLE }, env);

  const brain = env.JEB_BRAIN?.trim().toLowerCase();
  if (brain !== "moonshot" && brain !== "openai-compatible" && brain !== "ollama") throw new Error("invalid JEB_BRAIN");
  const modelBaseUrl = env.JEB_MODEL_BASE_URL?.trim() || undefined;
  if (brain === "openai-compatible" && !modelBaseUrl)
    throw new Error("JEB_MODEL_BASE_URL is required for openai-compatible brain");
  const brainEgressDangerous = env.JEB_BRAIN_EGRESS_DANGEROUS === "1";
  assertBrainEgressAllowed(modelBaseUrl ?? (brain === "ollama" ? OLLAMA_BASE_URL : MOONSHOT_BASE_URL), {
    dangerous: brainEgressDangerous,
  });
  const modelTemperature = env.JEB_MODEL_TEMPERATURE ? Number(env.JEB_MODEL_TEMPERATURE) : undefined;
  if (
    modelTemperature !== undefined &&
    (!Number.isFinite(modelTemperature) || modelTemperature < 0 || modelTemperature > 2)
  ) {
    throw new Error("invalid JEB_MODEL_TEMPERATURE");
  }

  const provider = (env.JEB_WEB_PROVIDER ?? "kimi").trim().toLowerCase();
  const webProvider = provider === "moonshot" ? "kimi" : provider;
  if (webProvider !== "kimi" && webProvider !== "brave" && webProvider !== "off")
    throw new Error("invalid JEB_WEB_PROVIDER");

  function positive(name: string, fallback: number): number {
    const value = env[name] ? Number(env[name]) : fallback;
    if (!Number.isFinite(value) || value <= 0) throw new Error(`invalid ${name}`);
    return value;
  }
  function count(name: string, fallback: number, max = Infinity): number {
    const value = Math.min(max, positive(name, fallback));
    if (!Number.isSafeInteger(value)) throw new Error(`invalid ${name}`);
    return value;
  }

  warnDisabledScrubRules(env.JEB_SCRUB_DISABLED_RULES);
  return {
    ...endpoints,
    pubchiPort: parsePubchiPort(env.PUBCHI_PORT?.trim() || env.PORT?.trim() || String(PUBCHI_DEFAULT_PORT)),
    pubchiBind: pubchiBind(env.PUBCHI_BIND),
    scoutEnabled: env.JEB_SCOUT_ENABLED !== "0",
    scoutBreaker: scoutBreakerLimits(
      env.JEB_SCOUT_BREAKER_FAILURES,
      env.JEB_SCOUT_BREAKER_WINDOW_MS,
      env.JEB_SCOUT_BREAKER_COOLDOWN_MS,
    ),
    skipSchemaRefresh: env.JEB_CONTRACT_MODE === "1",
    scoutTimeoutMs: positive("JEB_SCOUT_TIMEOUT_MS", 12_000),
    scoutLimitMax: count("JEB_SCOUT_LIMIT_MAX", 50, 100),
    scoutRawEnabled: env.JEB_SCOUT_RAW_ENABLED === "1",
    scoutPerMentionCap: count("JEB_SCOUT_PER_MENTION_CAP", 12),
    scoutDailyCeiling: count("JEB_SCOUT_DAILY_CEILING", 400),
    scoutRawPerUserDaily: count("JEB_SCOUT_RAW_PER_USER_DAILY", 8),
    scoutRawGlobalDaily: count("JEB_SCOUT_RAW_GLOBAL_DAILY", 40),
    scoutProfilePropMax: count("JEB_SCOUT_PROFILE_PROP_MAX", 3),
    scoutClaimantCap: count("JEB_SCOUT_CLAIMANT_CAP", 12),
    scoutMaxQps: positive("JEB_SCOUT_MAX_QPS", 2),
    scoutSchemaRefreshMs: positive("JEB_SCOUT_SCHEMA_REFRESH_MS", 21_600_000),
    brain,
    model: env.JEB_MODEL?.trim() || "kimi-k3.1-pro",
    modelApiKey: env.JEB_MODEL_API_KEY || undefined,
    modelBaseUrl,
    modelTemperature,
    brainEgressDangerous,
    webProvider,
    braveApiKey: env.JEB_BRAVE_API_KEY?.trim() || undefined,
    testnet: env.JEB_TESTNET === "1",
  } satisfies PubchiProcessConfig;
}
