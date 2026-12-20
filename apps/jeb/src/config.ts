import { scoutBreakerLimits } from "@pubky/bot-kit/scout/circuit";
import { z } from "zod";
import { assertBrainEgressAllowed, MOONSHOT_BASE_URL, OLLAMA_BASE_URL } from "@pubky/bot-kit/brain";
import { writerConfigFromEnv } from "./writer-config.js";
import { assertSigningKeyMatchesBotPk } from "./homeserver.js";
import { log } from "./log.js";
import { SECRET_SCRUB_RULES } from "./secret-scrub.js";

const schema = z
  .object({
    nexusUrl: z.url(),
    writerEpoch: z.enum(["v0", "v1"]),
    homeserverPk: z.string(),
    signupToken: z.string().optional(),
    secretKeyHex: z.string().regex(/^[0-9a-f]{64}$/),
    databaseUrl: z.string().min(1),
    cannedReply: z.string().optional(),
    modelDelayMs: z.number().nonnegative(),
    maxRepliesPerThread: z.number().int().positive(),
    maxTurnsPerUserPerThread: z.number().int().positive(),
    maxPerUserPerHour: z.number().int().positive(),
    maxAgeMinutes: z.number().nonnegative(),
    pollMs: z.number().positive(),
    model: z.string().min(1),
    modelBaseUrl: z.url().optional(),
    modelApiKey: z.string().optional(),
    modelTimeoutMs: z.number().positive(),
    modelFallback: z.string().min(1).optional(),
    modelFallbackAfterMs: z.number().positive().optional(),
    modelMaxOutputTokens: z.number().int().positive().max(16_384),
    answerBudgetMs: z.number().positive(),
    replyDeadlineMs: z.number().positive(),
    modelTemperature: z.number().min(0).max(2).optional(),
    brain: z.enum(["moonshot", "openai-compatible", "ollama"]),
    brainSupportsImages: z.boolean().optional(),
    brainEgressDangerous: z.boolean(),
    dailyTokenBudget: z.number().int().positive(),
    userDailyTokenBudget: z.number().int().positive(),
    blocklist: z.set(z.string()),
    knownBots: z.set(z.string()),
    disabledEnv: z.boolean(),
    port: z.number().int().positive().optional(),
    adminPort: z.number().int().positive().optional(),
    adminToken: z.string().optional(),
    testnet: z.boolean(),
    maxPublishAttempts: z.number().int().positive(),
    publishStaleMs: z.number().int().positive(),
    workMaxAttempts: z.number().int().positive(),
    workStaleMs: z.number().int().positive(),
    toolMaxSteps: z.number().int().positive(),
    role: z.enum([
      "all",
      "ingest",
      "reason",
      "publish",
      "ingest-knowledge",
      "requeue",
      "optouts",
      "drafts",
      "tags",
      "collections",
      "scout-canary",
      "nlq",
      "weekly",
      "projects",
      "pubchi",
      "pubchi-migrate",
      "jeb-migrate",
    ]),
    botPk: z.string().optional(),
    bind: z.string().min(1),
    reasonConcurrency: z.number().int().positive(),
    nexusTimeoutMs: z.number().positive(),
    scoutUrl: z.url(),
    scoutEnabled: z.boolean(),
    scoutBreaker: z.object({ failures: z.number(), windowMs: z.number(), cooldownMs: z.number() }).optional(),
    skipSchemaRefresh: z.boolean().optional(),
    scoutTimeoutMs: z.number().positive(),
    scoutLimitMax: z.number().int().positive().max(100),
    scoutRawEnabled: z.boolean(),
    scoutPerMentionCap: z.number().int().positive(),
    scoutDailyCeiling: z.number().int().positive(),
    scoutRawPerUserDaily: z.number().int().positive(),
    scoutRawGlobalDaily: z.number().int().positive(),
    scoutProfilePropMax: z.number().int().positive(),
    scoutClaimantCap: z.number().int().positive(),
    scoutCanaryEnabled: z.boolean(),
    scoutCanaryIntervalMs: z.number().positive(),
    scoutCanaryUnknownThreshold: z.number().int().positive(),
    scoutMaxQps: z.number().positive(),
    scoutSchemaRefreshMs: z.number().positive(),
    appUrl: z.url(),
    webProvider: z.enum(["kimi", "brave", "off"]),
    braveApiKey: z.string().optional(),
    webTimeoutMs: z.number().positive(),
    webPerMentionCap: z.number().int().positive(),
    webDailyCeiling: z.number().int().positive(),
    webAllowedAuthorities: z.set(z.enum(["S", "A", "B", "C"])).min(1),
    webPreferredDomains: z.array(z.string().min(1)).max(64),
    webFetchMaxChars: z.number().int().positive(),
    webPriceBasicUsd: z.number().nonnegative(),
    webPriceProUsd: z.number().nonnegative(),
    webPriceFetchUsd: z.number().nonnegative(),
    imageEnabled: z.boolean(),
    imageMaxCount: z.number().int().positive().max(10),
    imageMaxBytes: z
      .number()
      .int()
      .positive()
      .max(10 * 1024 * 1024),
    imageTotalMaxBytes: z
      .number()
      .int()
      .positive()
      .max(40 * 1024 * 1024),
    imageMaxEstimatedTokens: z.number().int().positive().max(500_000),
    imageTimeoutMs: z.number().int().positive().max(30_000),
    imageCdnUrl: z.url(),
    imageAllowedHosts: z.set(z.string().min(1)),
    selfTags: z.boolean(),
    scrubDisabledRules: z.set(z.string()),
    /** USD list price per 1M input tokens (Kimi K3 family default). */
    modelPricePerMtokIn: z.number().nonnegative(),
    /** USD list price per 1M output tokens (Kimi K3 family default). */
    modelPricePerMtokOut: z.number().nonnegative(),
    weeklyEnabled: z.boolean(),
    weeklyTz: z.string().min(1),
    weeklyTokenCap: z.number().int().positive(),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.imageTotalMaxBytes < cfg.imageMaxBytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["imageTotalMaxBytes"],
        message: "must be greater than or equal to imageMaxBytes",
      });
    }
  });

export const DEFAULT_POLL_MS = 3_000;
/** Code defaults shared with `docs/limits.md`, cost-bounds, and policy summary. */
export const DEFAULT_DAILY_TOKEN_BUDGET = 5_000_000;
export const DEFAULT_USER_DAILY_TOKEN_BUDGET = 600_000;
/** Moonshot Kimi K3 list price (USD / 1M input tokens). Same family as documented Kimi K2 list. */
export const DEFAULT_MODEL_PRICE_PER_MTOK_IN = 0.6;
/** Moonshot Kimi K3 list price (USD / 1M output tokens). */
export const DEFAULT_MODEL_PRICE_PER_MTOK_OUT = 2.5;
export const DEFAULT_WEB_PREFERRED_DOMAINS = [
  "forum.moonshot.ai",
  "platform.kimi.ai",
  "moonshot.ai",
  "kimi.ai",
  "kimi.com",
  "pubky.org",
  "pubky.app",
  "synonym.to",
] as const;

export type Config = z.infer<typeof schema>;

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`invalid ${name}`);
  return n;
}

function optNum(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`invalid ${name}`);
  return n;
}

function optUrl(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v || undefined;
}

function optBool(name: string): boolean | undefined {
  const value = process.env[name]?.trim();
  if (!value) return undefined;
  if (value === "1") return true;
  if (value === "0") return false;
  throw new Error(`invalid ${name}`);
}

function parseWebPreferredDomains(raw: string | undefined): string[] {
  const values = (raw ?? DEFAULT_WEB_PREFERRED_DOMAINS.join(","))
    .split(",")
    .map((value) =>
      value
        .trim()
        .toLowerCase()
        .replace(/^\.+|\.+$/g, ""),
    )
    .filter(Boolean);
  const validLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (
    values.length > 64 ||
    values.some(
      (domain) =>
        domain.length > 253 || !domain.includes(".") || domain.split(".").some((label) => !validLabel.test(label)),
    )
  ) {
    throw new Error("invalid JEB_WEB_PREFERRED_DOMAINS");
  }
  return [...new Set(values)];
}

function parseWeeklyTz(raw: string | undefined): string {
  const tz = raw?.trim() || "Europe/London";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
  } catch {
    throw new Error("invalid JEB_WEEKLY_TZ");
  }
  return tz;
}

export function parseRole(argv = process.argv): Config["role"] {
  if (argv.some((arg) => arg.startsWith("--role="))) throw new Error("Use --role followed by a separate value");
  const i = argv.indexOf("--role");
  if (i >= 0 && i !== argv.lastIndexOf("--role")) throw new Error("Repeated --role");
  if (i >= 0 && (!argv[i + 1] || argv[i + 1].startsWith("-"))) throw new Error("Missing --role value");
  if (argv.includes("--recover-legacy-post-ids")) return "weekly";
  if (i >= 0) {
    const r = argv[i + 1];
    if (
      r === "all" ||
      r === "ingest" ||
      r === "reason" ||
      r === "publish" ||
      r === "ingest-knowledge" ||
      r === "requeue" ||
      r === "optouts" ||
      r === "drafts" ||
      r === "tags" ||
      r === "collections" ||
      r === "scout-canary" ||
      r === "nlq" ||
      r === "weekly" ||
      r === "projects" ||
      r === "pubchi" ||
      r === "jeb-migrate" ||
      r === "pubchi-migrate"
    ) {
      return r;
    }
    throw new Error(`unknown --role ${r}`);
  }
  return "all";
}

function parseSafe(raw: unknown): Config {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const bits = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
  throw new Error(`invalid config: ${bits.join("; ")}`);
}

export function resolvedBrainBaseUrl(cfg: Pick<Config, "brain" | "modelBaseUrl">): string {
  if (cfg.modelBaseUrl) return cfg.modelBaseUrl;
  if (cfg.brain === "ollama") return OLLAMA_BASE_URL;
  if (cfg.brain === "moonshot") return MOONSHOT_BASE_URL;
  throw new Error("JEB_MODEL_BASE_URL is required for openai-compatible brain");
}

/** Fail closed at process start: only Moonshot or loopback may receive thread text. */
export function assertConfigBrainEgress(cfg: Pick<Config, "brain" | "modelBaseUrl" | "brainEgressDangerous">): void {
  assertBrainEgressAllowed(resolvedBrainBaseUrl(cfg), { dangerous: cfg.brainEgressDangerous });
}

export function warnLowProductionLimits(cfg: Pick<Config, "dailyTokenBudget" | "maxRepliesPerThread">): void {
  if (cfg.dailyTokenBudget < 1_000_000) {
    log.warn(
      { event: "config_warn", var: "JEB_DAILY_TOKEN_BUDGET", value: cfg.dailyTokenBudget },
      "unusually low; production defaults are 5000000",
    );
  }
  if (cfg.maxRepliesPerThread < 4) {
    log.warn(
      { event: "config_warn", var: "JEB_MAX_REPLIES_PER_THREAD", value: cfg.maxRepliesPerThread },
      "unusually low; production defaults are 12",
    );
  }
}

type ConfigOptions = { role?: Config["role"] } & (
  | { requireSecret: false }
  | { requireSecret: true; secretKeyHex: string }
);

export function configFromProcessEnv(opts: ConfigOptions): Config {
  const secretKeyHex = opts.requireSecret ? opts.secretKeyHex : "00".repeat(32);
  const portRaw = process.env.JEB_PORT ?? process.env.JEB_HEALTH_PORT;
  const adminPortRaw = process.env.JEB_ADMIN_PORT;
  const canned = process.env.JEB_CANNED_REPLY;
  const role = opts.role ?? parseRole();
  const { writerEpoch, nexusUrl } = writerConfigFromEnv();
  const imageCdnUrl = process.env.JEB_IMAGE_CDN_URL?.trim().replace(/\/$/, "") || `${new URL(nexusUrl).origin}/static`;
  const imageAllowedHosts = new Set(
    [
      new URL(imageCdnUrl).hostname.toLowerCase(),
      ...(process.env.JEB_IMAGE_ALLOWED_HOSTS ?? "").split(",").map((s) => s.trim().toLowerCase()),
    ].filter(Boolean),
  );
  // Standalone workers follow the supervisor's overrides. Corpus imports
  // use the operator DATABASE_URL because the ingest worker only queues mentions.
  const roleDbUrl =
    role === "reason" || role === "scout-canary" || role === "nlq" || role === "weekly" || role === "projects"
      ? process.env.JEB_DB_URL_REASON
      : role === "ingest"
        ? process.env.JEB_DB_URL_INGEST
        : role === "publish"
          ? process.env.JEB_DB_URL_PUBLISH
          : undefined;
  const cfg = parseSafe({
    writerEpoch,
    nexusUrl,
    homeserverPk: process.env.JEB_HOMESERVER?.trim() || "",
    signupToken: process.env.JEB_SIGNUP_TOKEN?.trim() || undefined,
    secretKeyHex,
    databaseUrl: roleDbUrl?.trim() || process.env.DATABASE_URL?.trim(),
    cannedReply: canned !== undefined && canned !== "" ? canned : undefined,
    modelDelayMs: num("JEB_MODEL_DELAY_MS", 0),
    maxRepliesPerThread: num("JEB_MAX_REPLIES_PER_THREAD", 12),
    maxTurnsPerUserPerThread: num("JEB_MAX_TURNS_PER_USER_PER_THREAD", 6),
    maxPerUserPerHour: num("JEB_MAX_PER_USER_PER_HOUR", 5),
    maxAgeMinutes: num("JEB_MAX_AGE_MINUTES", 30),
    pollMs: num("JEB_POLL_MS", DEFAULT_POLL_MS),
    model: process.env.JEB_MODEL?.trim() || "kimi-k3.1-pro",
    modelBaseUrl: optUrl("JEB_MODEL_BASE_URL"),
    modelApiKey: process.env.JEB_MODEL_API_KEY || undefined,
    modelTimeoutMs: num("JEB_MODEL_TIMEOUT_MS", 30_000),
    modelFallback: process.env.JEB_MODEL_FALLBACK?.trim() || undefined,
    modelFallbackAfterMs: num("JEB_MODEL_FALLBACK_AFTER_MS", 60_000),
    modelMaxOutputTokens: num("JEB_MODEL_MAX_OUTPUT_TOKENS", 4_096),
    answerBudgetMs: num("JEB_ANSWER_BUDGET_MS", 180_000),
    replyDeadlineMs: num("JEB_REPLY_DEADLINE_MS", 240_000),
    modelTemperature: optNum("JEB_MODEL_TEMPERATURE"),
    brain: ((): "moonshot" | "openai-compatible" | "ollama" => {
      const raw = (process.env.JEB_BRAIN ?? "moonshot").trim().toLowerCase();
      if (raw === "moonshot" || raw === "openai-compatible" || raw === "ollama") return raw;
      throw new Error("invalid JEB_BRAIN");
    })(),
    brainSupportsImages: optBool("JEB_BRAIN_SUPPORTS_IMAGES"),
    brainEgressDangerous: process.env.JEB_BRAIN_EGRESS_DANGEROUS === "1",
    dailyTokenBudget: num("JEB_DAILY_TOKEN_BUDGET", DEFAULT_DAILY_TOKEN_BUDGET),
    userDailyTokenBudget: num("JEB_USER_DAILY_TOKEN_BUDGET", DEFAULT_USER_DAILY_TOKEN_BUDGET),
    modelPricePerMtokIn: num("JEB_MODEL_PRICE_PER_MTOK_IN", DEFAULT_MODEL_PRICE_PER_MTOK_IN),
    modelPricePerMtokOut: num("JEB_MODEL_PRICE_PER_MTOK_OUT", DEFAULT_MODEL_PRICE_PER_MTOK_OUT),
    blocklist: new Set(
      (process.env.JEB_BLOCKLIST ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
    knownBots: new Set(
      (process.env.JEB_KNOWN_BOTS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
    disabledEnv: process.env.JEB_DISABLED === "1",
    port: portRaw ? Number(portRaw) : undefined,
    adminPort: adminPortRaw ? Number(adminPortRaw) : undefined,
    adminToken: process.env.ADMIN_TOKEN?.trim() || undefined,
    testnet: process.env.JEB_TESTNET === "1",
    maxPublishAttempts: num("JEB_MAX_PUBLISH_ATTEMPTS", 5),
    publishStaleMs: num("JEB_PUBLISH_STALE_MS", 120_000),
    workMaxAttempts: num("JEB_WORK_MAX_ATTEMPTS", 3),
    // Must exceed the overall answer budget and the reply deadline, otherwise a
    // legitimately in-flight claim is reaped underneath the reason worker.
    workStaleMs: num("JEB_WORK_STALE_MS", 270_000),
    toolMaxSteps: num("JEB_TOOL_MAX_STEPS", 4),
    role,
    botPk: process.env.JEB_BOT_PK?.trim() || undefined,
    bind: process.env.JEB_BIND?.trim() || "127.0.0.1",
    reasonConcurrency: num("JEB_REASON_CONCURRENCY", 2),
    nexusTimeoutMs: num("JEB_NEXUS_TIMEOUT_MS", 10_000),
    scoutUrl: process.env.JEB_SCOUT_URL?.trim() || "https://nexus-scout.pubky.app",
    scoutEnabled: process.env.JEB_SCOUT_ENABLED !== "0",
    scoutBreaker: scoutBreakerLimits(
      process.env.JEB_SCOUT_BREAKER_FAILURES,
      process.env.JEB_SCOUT_BREAKER_WINDOW_MS,
      process.env.JEB_SCOUT_BREAKER_COOLDOWN_MS,
    ),
    skipSchemaRefresh: process.env.JEB_CONTRACT_MODE === "1",
    scoutTimeoutMs: num("JEB_SCOUT_TIMEOUT_MS", 12_000),
    scoutLimitMax: Math.min(100, num("JEB_SCOUT_LIMIT_MAX", 50)),
    scoutRawEnabled: process.env.JEB_SCOUT_RAW_ENABLED === "1",
    scoutPerMentionCap: num("JEB_SCOUT_PER_MENTION_CAP", 12),
    scoutDailyCeiling: num("JEB_SCOUT_DAILY_CEILING", 400),
    scoutRawPerUserDaily: num("JEB_SCOUT_RAW_PER_USER_DAILY", 8),
    scoutRawGlobalDaily: num("JEB_SCOUT_RAW_GLOBAL_DAILY", 40),
    scoutProfilePropMax: num("JEB_SCOUT_PROFILE_PROP_MAX", 3),
    scoutClaimantCap: num("JEB_SCOUT_CLAIMANT_CAP", 12),
    scoutCanaryEnabled: process.env.JEB_SCOUT_CANARY_ENABLED !== "false",
    scoutCanaryIntervalMs: num("JEB_SCOUT_CANARY_INTERVAL_MS", 3_600_000),
    scoutCanaryUnknownThreshold: num("JEB_SCOUT_CANARY_UNKNOWN_THRESHOLD", 3),
    scoutMaxQps: num("JEB_SCOUT_MAX_QPS", 2),
    scoutSchemaRefreshMs: num("JEB_SCOUT_SCHEMA_REFRESH_MS", 21_600_000),
    appUrl: process.env.JEB_APP_URL?.trim().replace(/\/$/, "") || "https://pubky.app",
    webProvider: ((): "kimi" | "brave" | "off" => {
      const raw = (process.env.JEB_WEB_PROVIDER ?? "kimi").trim().toLowerCase();
      if (raw === "kimi" || raw === "brave" || raw === "off") return raw;
      if (raw === "moonshot") return "kimi";
      throw new Error("invalid JEB_WEB_PROVIDER");
    })(),
    braveApiKey: process.env.JEB_BRAVE_API_KEY?.trim() || undefined,
    webTimeoutMs: num("JEB_WEB_TIMEOUT_MS", 30_000),
    webPerMentionCap: num("JEB_WEB_PER_MENTION_CAP", 2),
    webDailyCeiling: num("JEB_WEB_DAILY_CEILING", 200),
    webAllowedAuthorities: new Set(
      (process.env.JEB_WEB_ALLOWED_AUTHORITIES ?? "S,A,B")
        .split(",")
        .map((value) => value.trim().toUpperCase())
        .filter(Boolean),
    ),
    webPreferredDomains: parseWebPreferredDomains(process.env.JEB_WEB_PREFERRED_DOMAINS),
    webFetchMaxChars: num("JEB_WEB_FETCH_MAX_CHARS", 12_000),
    webPriceBasicUsd: num("JEB_WEB_PRICE_BASIC_USD", 0.002),
    webPriceProUsd: num("JEB_WEB_PRICE_PRO_USD", 0.003),
    webPriceFetchUsd: num("JEB_WEB_PRICE_FETCH_USD", 0.002),
    imageEnabled: process.env.JEB_IMAGE_ENABLED !== "0",
    imageMaxCount: num("JEB_IMAGE_MAX_COUNT", 4),
    imageMaxBytes: num("JEB_IMAGE_MAX_BYTES", 5 * 1024 * 1024),
    imageTotalMaxBytes: num("JEB_IMAGE_TOTAL_MAX_BYTES", 10 * 1024 * 1024),
    imageMaxEstimatedTokens: num("JEB_IMAGE_MAX_ESTIMATED_TOKENS", 64_000),
    imageTimeoutMs: num("JEB_IMAGE_TIMEOUT_MS", 5_000),
    imageCdnUrl,
    imageAllowedHosts,
    selfTags: process.env.JEB_SELF_TAGS !== "0",
    // Operator emergency valve: comma list of secret-scrubber rule ids to
    // skip (e.g. "bip39") so a future false positive can be switched off
    // without a rollback. Logged as a warn at startup (src/main.ts).
    // Unrecognized ids (operator typos) are warned about and dropped — a
    // typo must never look like it disabled something.
    weeklyEnabled: process.env.JEB_WEEKLY_ENABLED !== "0",
    weeklyTz: parseWeeklyTz(process.env.JEB_WEEKLY_TZ),
    weeklyTokenCap: num("JEB_WEEKLY_TOKEN_CAP", 400_000),
    scrubDisabledRules: (() => {
      const known = new Set<string>(SECRET_SCRUB_RULES);
      const out = new Set<string>();
      const unknown: string[] = [];
      for (const part of (process.env.JEB_SCRUB_DISABLED_RULES ?? "").split(",")) {
        const r = part.trim();
        if (!r) continue;
        if (known.has(r)) out.add(r);
        else unknown.push(r);
      }
      if (unknown.length > 0) {
        log.warn(
          { event: "config_warn", var: "JEB_SCRUB_DISABLED_RULES", unknown },
          "unrecognized secret-scrubber rule ids in JEB_SCRUB_DISABLED_RULES ignored",
        );
      }
      return out;
    })(),
  });
  if (opts.requireSecret) {
    assertSigningKeyMatchesBotPk(cfg.secretKeyHex, cfg.botPk);
  }
  warnLowProductionLimits(cfg);
  assertConfigBrainEgress(cfg);
  return cfg;
}
