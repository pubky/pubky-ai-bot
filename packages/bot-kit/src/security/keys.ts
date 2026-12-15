import { readFileSync, statSync } from "node:fs";
import { mnemonicToSeedSync, validateMnemonic } from "bip39";
import { registerFileSigningKey } from "./secret-scrub.js";

export function secretFromFile(path: string): string {
  const st = statSync(path);
  if ((st.mode & 0o177) !== 0) throw new Error("PUBKY_BOT_SECRET_KEY_FILE must be mode 0600");
  const hex = readFileSync(path, "utf8").trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("PUBKY_BOT_SECRET_KEY_FILE must contain 32-byte hex");
  return hex.toLowerCase();
}

export function secretFromEnv(): string {
  const hex = process.env.PUBKY_BOT_SECRET_KEY_HEX?.trim();
  if (hex) {
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("PUBKY_BOT_SECRET_KEY_HEX must be 32-byte hex");
    return hex.toLowerCase();
  }
  const file = process.env.PUBKY_BOT_SECRET_KEY_FILE?.trim();
  if (file) {
    const loaded = secretFromFile(file);
    registerFileSigningKey(loaded);
    return loaded;
  }
  const mnemonic = process.env.PUBKY_BOT_MNEMONIC?.trim();
  if (mnemonic) {
    if (!validateMnemonic(mnemonic)) throw new Error("PUBKY_BOT_MNEMONIC is not a valid BIP39 phrase");
    const seed = mnemonicToSeedSync(mnemonic);
    return Buffer.from(seed.subarray(0, 32)).toString("hex");
  }
  throw new Error("PUBKY_BOT_SECRET_KEY_HEX, PUBKY_BOT_SECRET_KEY_FILE, or PUBKY_BOT_MNEMONIC is required");
}

export function assertNoKeyMaterial(): void {
  if (
    process.env.PUBKY_BOT_SECRET_KEY_HEX ||
    process.env.PUBKY_BOT_MNEMONIC ||
    process.env.PUBKY_BOT_SECRET_KEY_FILE
  ) {
    throw new Error("key material must not be present in this process");
  }
}

/**
 * Legacy denylist env scrubber. All child spawn paths (`--role all` and the
 * contract adapter) now use the stricter explicit allowlists below
 * (reasonChildEnv / ingestChildEnv); this remains exported for tests and
 * external callers.
 */
export function stripKeyMaterialEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const k of Object.keys(next)) {
    if (k.startsWith("PUBKY_BOT_")) delete next[k];
  }
  delete next.JEB_SIGNUP_TOKEN;
  delete next.ADMIN_TOKEN;
  return next;
}

/** System vars a child node process may rely on; never secret-bearing here. */
const SYSTEM_PASS = ["PATH", "HOME", "TZ", "LANG"] as const;

/**
 * Vars both ingest and reason children need. Deliberately excludes all
 * PUBKY_BOT_* key material, JEB_SIGNUP_TOKEN, ADMIN_TOKEN and JEB_ADMIN_PORT
 * (the publish process alone serves the admin listener), JEB_HOMESERVER
 * (only the publisher talks to the homeserver), and JEB_SELF_TAGS.
 */
export const SHARED_ALLOWLIST = [
  "DATABASE_URL",
  "JEB_BOT_PK",
  "JEB_SKIP_MIGRATIONS",
  "JEB_LOG_LEVEL",
  "JEB_BIND",
  "JEB_PORT",
  "JEB_HEALTH_PORT",
  "JEB_APP_URL",
  "JEB_PERSONA_REPOSITORY_ROOT",
  "JEB_PERSONA_MANIFEST_DIR",
  "JEB_ENABLED_PERSONAS",
  "JEB_DEFAULT_PERSONA",
  "JEB_NEXUS_URL",
  "JEB_WRITER_EPOCH",
  "JEB_NEXUS_TIMEOUT_MS",
  "JEB_BLOCKLIST",
  "JEB_KNOWN_BOTS",
  "JEB_DISABLED",
  "JEB_SWITCH_GLOBAL",
  "JEB_SWITCH_CONSUMPTION",
  "JEB_SWITCH_GENERATION",
  "JEB_SWITCH_REPLIES",
  "JEB_SWITCH_SCOUT",
  "JEB_SWITCH_WEB",
  "JEB_SWITCH_PROACTIVE",
  "JEB_SWITCH_WEEKLY",
  "JEB_CONTRACT_MODE",
  "JEB_CANNED_REPLY",
  "JEB_POLL_MS",
  "JEB_MAX_AGE_MINUTES",
  "JEB_MAX_REPLIES_PER_THREAD",
  "JEB_MAX_TURNS_PER_USER_PER_THREAD",
  "JEB_MAX_PER_USER_PER_HOUR",
  "JEB_DAILY_TOKEN_BUDGET",
  "JEB_WORK_MAX_ATTEMPTS",
  "JEB_WORK_STALE_MS",
] as const;

/**
 * Reason role: shared vars plus policy/limit budgets, model, embeddings,
 * Scout, web search, and the secret-scrubber emergency valve.
 * JEB_USER_DAILY_TOKEN_BUDGET / JEB_ANSWER_BUDGET_MS / JEB_REPLY_DEADLINE_MS
 * are read both by config.ts and by policy-summary.ts inside the reason
 * child; JEB_SCRUB_DISABLED_RULES is read by secret-scrub.ts when screening
 * tool results (the publisher also includes it on PUBLISH_ALLOWLIST).
 * JEB_NLQ_TOKEN is not listed: `--role nlq` runs in the main process and
 * reads process.env directly (src/main.ts); it is never a spawned child.
 * JEB_GITHUB_TOKEN is not on any child allowlist (reason, ingest, or publish):
 * only the standalone drafts CLI/job reads it. Dashboard regenerate rejects
 * and tells the operator to run `npm run drafts -- generate --format <format>`
 * because the publisher never calls generateFormat. GITHUB_TOKEN / GH_TOKEN
 * stay stripped so an operator personal token never reaches a child.
 */
export const REASON_ALLOWLIST = [
  ...SHARED_ALLOWLIST,
  "JEB_USER_DAILY_TOKEN_BUDGET",
  "JEB_ANSWER_BUDGET_MS",
  "JEB_REPLY_DEADLINE_MS",
  "JEB_SCRUB_DISABLED_RULES",
  "JEB_MODEL",
  "JEB_MODEL_BASE_URL",
  "JEB_MODEL_API_KEY",
  "JEB_MODEL_TIMEOUT_MS",
  "JEB_MODEL_TEMPERATURE",
  "JEB_MODEL_FALLBACK",
  "JEB_MODEL_FALLBACK_AFTER_MS",
  "JEB_BRAIN",
  "JEB_BRAIN_EGRESS_DANGEROUS",
  "JEB_MODEL_DELAY_MS",
  "JEB_MODEL_CACHE",
  "JEB_MODEL_LOCAL_ONLY",
  "JEB_EMBED_PROVIDER",
  "JEB_EMBED_DTYPE",
  "JEB_EMBED_MODEL",
  "JEB_EMBED_API_KEY",
  "JEB_EMBED_BASE_URL",
  "JEB_SCOUT_URL",
  "JEB_SCOUT_ENABLED",
  "JEB_SCOUT_TIMEOUT_MS",
  "JEB_SCOUT_BREAKER_FAILURES",
  "JEB_SCOUT_BREAKER_WINDOW_MS",
  "JEB_SCOUT_BREAKER_COOLDOWN_MS",
  "JEB_SCOUT_LIMIT_MAX",
  "JEB_SCOUT_RAW_ENABLED",
  "JEB_SCOUT_PER_MENTION_CAP",
  "JEB_SCOUT_DAILY_CEILING",
  "JEB_SCOUT_RAW_PER_USER_DAILY",
  "JEB_SCOUT_RAW_GLOBAL_DAILY",
  "JEB_SCOUT_PROFILE_PROP_MAX",
  "JEB_SCOUT_CLAIMANT_CAP",
  "JEB_SCOUT_CANARY_ENABLED",
  "JEB_SCOUT_CANARY_INTERVAL_MS",
  "JEB_SCOUT_CANARY_UNKNOWN_THRESHOLD",
  "JEB_SCOUT_MAX_QPS",
  "JEB_SCOUT_SCHEMA_REFRESH_MS",
  "JEB_NLQ_PORT",
  "JEB_NLQ_BIND",
  "JEB_NLQ_BIND_DANGEROUS",
  "JEB_NLQ_DAILY_QUERIES",
  "JEB_WEB_PROVIDER",
  "JEB_WEB_TIMEOUT_MS",
  "JEB_WEB_PER_MENTION_CAP",
  "JEB_WEB_DAILY_CEILING",
  "JEB_WEB_ALLOWED_AUTHORITIES",
  "JEB_WEB_PREFERRED_DOMAINS",
  "JEB_WEB_FETCH_MAX_CHARS",
  "JEB_WEB_PRICE_BASIC_USD",
  "JEB_WEB_PRICE_PRO_USD",
  "JEB_WEB_PRICE_FETCH_USD",
  "JEB_BRAVE_API_KEY",
  "JEB_BRAIN_SUPPORTS_IMAGES",
  "JEB_IMAGE_ENABLED",
  "JEB_IMAGE_MAX_COUNT",
  "JEB_IMAGE_MAX_BYTES",
  "JEB_IMAGE_TOTAL_MAX_BYTES",
  "JEB_IMAGE_MAX_ESTIMATED_TOKENS",
  "JEB_IMAGE_TIMEOUT_MS",
  "JEB_IMAGE_CDN_URL",
  "JEB_IMAGE_ALLOWED_HOSTS",
  "JEB_REASON_CONCURRENCY",
  "JEB_TOOL_MAX_STEPS",
  "JEB_MODEL_MAX_OUTPUT_TOKENS",
  "JEB_MODEL_PRICE_PER_MTOK_IN",
  "JEB_MODEL_PRICE_PER_MTOK_OUT",
  "JEB_WEEKLY_ENABLED",
  "JEB_WEEKLY_TZ",
  "JEB_WEEKLY_TOKEN_CAP",
  "JEB_SWITCH_WEEKLY_SCHEDULE",
] as const;

/** Ingest role: shared vars only (no model key, no admin token, no Scout/web). */
export const INGEST_ALLOWLIST = SHARED_ALLOWLIST;

/**
 * Publish role: shared vars plus signing key material, homeserver/publish queue
 * controls, loopback admin listener, collections/proactive approval cap, secret-
 * scrubber valve, and the private knowledge HTTP retrieval endpoint + embedder.
 * Strictly excludes JEB_GITHUB_TOKEN, GITHUB_TOKEN, GH_TOKEN, JEB_MODEL_API_KEY,
 * JEB_BRAVE_API_KEY, JEB_NLQ_TOKEN, per-role DB URLs, and unrelated parent env.
 */
export const PUBLISH_ALLOWLIST = [
  ...SHARED_ALLOWLIST,
  "NODE_ENV",
  "PUBKY_BOT_SECRET_KEY_HEX",
  "PUBKY_BOT_SECRET_KEY_FILE",
  "PUBKY_BOT_MNEMONIC",
  "JEB_HOMESERVER",
  "JEB_SIGNUP_TOKEN",
  "JEB_TESTNET",
  "JEB_SELF_TAGS",
  "JEB_MAX_PUBLISH_ATTEMPTS",
  "JEB_PUBLISH_STALE_MS",
  "JEB_ADMIN_PORT",
  "ADMIN_TOKEN",
  "JEB_SWITCH_COLLECTIONS",
  "JEB_COLLECTION_MAX_ITEMS",
  "JEB_PROACTIVE_MAX_PER_DAY",
  "JEB_SCRUB_DISABLED_RULES",
  "JEB_KNOWLEDGE_ENDPOINT_ENABLED",
  "JEB_KNOWLEDGE_BIND",
  "JEB_KNOWLEDGE_PORT",
  "JEB_KNOWLEDGE_PRIVATE_HOST",
  "PUBCHI_KNOWLEDGE_TOKEN",
  "JEB_MODEL_CACHE",
  "JEB_MODEL_LOCAL_ONLY",
  "JEB_EMBED_PROVIDER",
  "JEB_EMBED_DTYPE",
  "JEB_EMBED_MODEL",
  "JEB_EMBED_API_KEY",
  "JEB_EMBED_BASE_URL",
] as const;

/** Vars strictly forbidden in the publisher process environment. */
export const PUBLISHER_FORBIDDEN_ENV = ["JEB_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"] as const;

/** Refuse to boot `--role publish` when drafts-only or operator GitHub credentials are present. */
export function assertNoPublisherForbiddenEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of PUBLISHER_FORBIDDEN_ENV) {
    if (Object.prototype.hasOwnProperty.call(env, name) && env[name] !== undefined) {
      throw new Error(`${name} must not be present in the publish process; scope GitHub tokens to the drafts job only`);
    }
  }
}

function pickEnv(env: NodeJS.ProcessEnv, allowlist: readonly string[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const name of [...SYSTEM_PASS, ...allowlist]) {
    const v = env[name];
    if (v !== undefined) out[name] = v;
  }
  return out;
}

/**
 * Minimal environment for the reason child process: exactly the allowlisted
 * vars that are set, nothing else. No PUBKY_BOT_* key material, no
 * JEB_SIGNUP_TOKEN, no ADMIN_TOKEN / JEB_ADMIN_PORT. When the operator wires
 * per-role PG users, JEB_DB_URL_REASON replaces DATABASE_URL for this child.
 */
export function reasonChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = pickEnv(env, REASON_ALLOWLIST);
  const db = env.JEB_DB_URL_REASON?.trim();
  if (db) out.DATABASE_URL = db;
  return out;
}

/**
 * Minimal environment for the ingest child process: shared allowlist only.
 * No model key, no admin token, no key material, no signup token.
 * JEB_DB_URL_INGEST replaces DATABASE_URL when set (per-role PG users).
 */
export function ingestChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = pickEnv(env, INGEST_ALLOWLIST);
  const db = env.JEB_DB_URL_INGEST?.trim();
  if (db) out.DATABASE_URL = db;
  return out;
}

/**
 * Minimal environment for the publish child process: signing/publish/admin/
 * knowledge vars only. Strictly excludes JEB_GITHUB_TOKEN, GITHUB_TOKEN,
 * GH_TOKEN, answer-model API keys, Brave keys, and unrelated parent secrets.
 */
export function publishChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return pickEnv(env, PUBLISH_ALLOWLIST);
}
