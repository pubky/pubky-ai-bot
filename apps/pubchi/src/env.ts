import { isIP } from "node:net";
import { createHash } from "node:crypto";
import { PHASE0_BUDGETS } from "@pubky/pubchi-schemas";
import { log } from "@pubky/bot-kit/log";

export function envSwitchOn(name: "scout" | "feed" | "global"): boolean {
  return (
    process.env.JEB_DISABLED === "1" ||
    process.env.JEB_SWITCH_GLOBAL === "1" ||
    process.env[`JEB_SWITCH_${name.toUpperCase()}`] === "1"
  );
}

const LOOPBACK_IPS = new Set(["127.0.0.1", "::1"]);

export const PUBCHI_DEFAULT_PORT = 3015;
export const PUBCHI_REQUEST_TIMEOUT_MS = 30_000;
export const PUBCHI_HEADERS_TIMEOUT_MS = 10_000;
export const PUBCHI_MAX_CONNECTIONS = 128;
export const PUBCHI_BODY_MAX_BYTES = 65_536;
export const PUBCHI_TENANT_CACHE_MS = 15_000;

export function pubchiPlannerEnabled(raw = process.env.PUBCHI_PLANNER_ENABLED): boolean {
  return raw === "1";
}

export function pubchiComposedCypherEnabled(raw = process.env.PUBCHI_COMPOSED_CYPHER_ENABLED): boolean {
  return raw === "1";
}

export function pubchiWebEnabled(raw = process.env.PUBCHI_WEB_ENABLED): boolean {
  return raw === "1";
}

/**
 * Emit `basis: "web"` only when this is `"1"`. Default off: App `013b7f3`
 * `PubchiAnswerV1Schema` is `.strict()` with enum `graph|knowledge|model|mixed`
 * (no `web`) and `/v1/query` carries no App version/capability hint, so a
 * provenance field is also forbidden. Flip after the App deploys `web`.
 * Mixed is already App-safe and must not collapse to `knowledge` (that fails
 * when `scope.graph.kind` is not `none`).
 */
export function pubchiBasisV2Enabled(raw = process.env.PUBCHI_BASIS_V2): boolean {
  return raw === "1";
}

export function appCompatibleBasis<T extends string>(native: T, enabled = pubchiBasisV2Enabled()): T | "knowledge" {
  return native === "web" && !enabled ? "knowledge" : native;
}

export function pubchiKnowledgeEnabled(raw = process.env.PUBCHI_KNOWLEDGE_ENABLED): boolean {
  return raw === "1";
}

export function parsePubchiKnowledgePerOwnerDay(raw = process.env.PUBCHI_KNOWLEDGE_PER_OWNER_DAY): number {
  return positiveInt("PUBCHI_KNOWLEDGE_PER_OWNER_DAY", raw, 20);
}

export function parsePubchiWebPerOwnerDay(raw = process.env.PUBCHI_WEB_PER_OWNER_DAY): number {
  return positiveInt("PUBCHI_WEB_PER_OWNER_DAY", raw, 5);
}

export function parsePubchiWebGlobalDay(raw = process.env.PUBCHI_WEB_GLOBAL_DAY): number {
  return positiveInt("PUBCHI_WEB_GLOBAL_DAY", raw, 500);
}

function parseCohortPercent(name: string, raw: string | undefined, fallback: number): number {
  const value = raw === undefined || raw.trim() === "" ? fallback : Number(raw.trim());
  if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error(`invalid ${name}`);
  return value;
}

export function parsePubchiPlannerCohortPercent(raw = process.env.PUBCHI_PLANNER_COHORT_PERCENT): number {
  return parseCohortPercent("PUBCHI_PLANNER_COHORT_PERCENT", raw, pubchiPlannerEnabled() ? 100 : 0);
}

export function parsePubchiComposedCypherCohortPercent(
  raw = process.env.PUBCHI_COMPOSED_CYPHER_COHORT_PERCENT,
): number {
  return parseCohortPercent("PUBCHI_COMPOSED_CYPHER_COHORT_PERCENT", raw, 0);
}

export function pubchiCohortSalt(raw = process.env.PUBCHI_COHORT_SALT): string {
  const salt = raw?.trim() ?? "";
  const plannerPercent = parsePubchiPlannerCohortPercent();
  const composerPercent = parsePubchiComposedCypherCohortPercent();
  if (!salt && [plannerPercent, composerPercent].some((percent) => percent > 0 && percent < 100)) {
    throw new Error("PUBCHI_COHORT_SALT is required for a partial cohort");
  }
  return salt;
}

export function pubchiOwnerInCohort(owner: string, percent: number, salt = pubchiCohortSalt()): boolean {
  if (percent <= 0) return false;
  if (percent >= 100) return true;
  const digest = createHash("sha256").update(`${owner}${salt}`).digest();
  return digest.readUInt32BE(0) % 100 < percent;
}

export function pubchiPlannerCohort(owner: string): boolean {
  return pubchiOwnerInCohort(owner, parsePubchiPlannerCohortPercent());
}

export function pubchiComposerCohort(owner: string): boolean {
  return pubchiOwnerInCohort(owner, parsePubchiComposedCypherCohortPercent());
}

export function assertPubchiRolloutConfig(): void {
  pubchiCohortSalt();
}

export function assertPubchiExternalConfig(opts: {
  knowledgeEnabled: boolean;
  knowledgeUrl?: string;
  knowledgeToken?: string;
  webEnabled: boolean;
  webProvider?: string;
  braveApiKey?: string;
  modelApiKey?: string;
}): void {
  if (opts.knowledgeEnabled && (!opts.knowledgeUrl?.trim() || !opts.knowledgeToken?.trim())) {
    throw new Error("PUBCHI_KNOWLEDGE_URL and PUBCHI_KNOWLEDGE_TOKEN are required when knowledge is enabled");
  }
  if (!opts.webEnabled) return;
  if (opts.webProvider !== "brave" && opts.webProvider !== "kimi") {
    throw new Error("PUBCHI_WEB_PROVIDER must be kimi or brave when web is enabled");
  }
  if (opts.webProvider === "brave" && !opts.braveApiKey?.trim()) {
    throw new Error("JEB_BRAVE_API_KEY is required when Pubchi web provider is brave");
  }
  if (opts.webProvider === "kimi" && !opts.modelApiKey?.trim()) {
    throw new Error("model API key is required when Pubchi web provider is kimi");
  }
}

export function pubchiFeedProposalV2Enabled(raw = process.env.PUBCHI_FEED_PROPOSAL_V2): boolean {
  return raw === "1";
}

export function normalizePubchiOrigin(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("Pubchi audience origin must be an origin");
  }
  const loopback = parsed.hostname === "localhost" || LOOPBACK_IPS.has(parsed.hostname);
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && loopback && process.env.PUBCHI_ALLOW_LOOPBACK_AUDIENCE === "1")
  ) {
    throw new Error("Pubchi audience origin must use HTTPS");
  }
  if (
    parsed.username ||
    parsed.password ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("Pubchi audience origin must be an origin");
  }
  parsed.protocol = parsed.protocol.toLowerCase();
  parsed.hostname = parsed.hostname.toLowerCase();
  if (
    (parsed.protocol === "https:" && parsed.port === "443") ||
    (parsed.protocol === "http:" && parsed.port === "80")
  ) {
    parsed.port = "";
  }
  return parsed.origin;
}

export function parsePubchiAudienceOrigins(raw = process.env.PUBCHI_AUDIENCE_ORIGINS): string[] {
  if (!raw || !raw.trim()) throw new Error("PUBCHI_AUDIENCE_ORIGINS is required");
  const origins = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .map(normalizePubchiOrigin);
  if (origins.length === 0) throw new Error("PUBCHI_AUDIENCE_ORIGINS is required");
  return [...new Set(origins)];
}

export function assertPubchiAudienceOrigins(raw = process.env.PUBCHI_AUDIENCE_ORIGINS): string[] {
  return parsePubchiAudienceOrigins(raw);
}

export function parsePubchiV1Sunset(raw = process.env.PUBCHI_V1_SUNSET): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const value = Date.parse(raw.trim());
  if (!Number.isFinite(value) || !/(?:[zZ]|[+-]\d\d:\d\d)$/.test(raw.trim()))
    throw new Error("invalid PUBCHI_V1_SUNSET");
  return Math.floor(value / 1000);
}

export function parsePubchiDelegationCapAt(raw = process.env.PUBCHI_DELEGATION_CAP_AT): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const value = Date.parse(raw.trim());
  if (!Number.isFinite(value) || !/(?:[zZ]|[+-]\d\d:\d\d)$/.test(raw.trim()))
    throw new Error("invalid PUBCHI_DELEGATION_CAP_AT");
  return Math.floor(value / 1000);
}

export function parsePubchiPort(raw?: string): number {
  const inherited = raw === undefined || raw.trim() === "" ? process.env.PORT : raw;
  const s = inherited === undefined || inherited.trim() === "" ? String(PUBCHI_DEFAULT_PORT) : inherited.trim();
  if (!/^\d+$/.test(s)) throw new Error("invalid PUBCHI_PORT");
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("invalid PUBCHI_PORT");
  return n;
}

export function pubchiBind(bind?: string): string {
  const raw = bind?.trim();
  if (!raw) return "127.0.0.1";
  if (!isIP(raw)) throw new Error("invalid PUBCHI_BIND");
  return raw;
}

export function isLoopbackBind(bind: string): boolean {
  return LOOPBACK_IPS.has(bind);
}

export function assertPubchiBindAllowed(bind: string): void {
  if (isLoopbackBind(bind)) return;
  if (process.env.PUBCHI_BIND_DANGEROUS === "1") {
    log.warn(
      { event: "pubchi_bind_dangerous", bind },
      "Pubchi listening on non-loopback bind; PUBCHI_BIND_DANGEROUS=1 is set",
    );
    return;
  }
  throw new Error("PUBCHI_BIND is not loopback; set PUBCHI_BIND_DANGEROUS=1 to allow");
}

export function pubchiHttpBase(bind: string, port?: number): string {
  const host = bind.includes(":") ? `[${bind}]` : bind;
  return port === undefined ? `http://${host}` : `http://${host}:${port}`;
}

function positiveInt(name: string, raw: string | undefined, fallback: number): number {
  const s = raw === undefined || raw.trim() === "" ? String(fallback) : raw.trim();
  if (!/^\d+$/.test(s)) throw new Error(`invalid ${name}`);
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1) throw new Error(`invalid ${name}`);
  return n;
}

export function parseDailyTokenCeiling(raw?: string): number {
  return positiveInt("PUBCHI_DAILY_TOKEN_CEILING", raw, PHASE0_BUDGETS.per_owner_utc_day_tokens);
}

export function parsePerRequestTokenCap(raw?: string): number {
  const fallback = PHASE0_BUDGETS.per_request_input_tokens + PHASE0_BUDGETS.per_request_output_tokens;
  return positiveInt("PUBCHI_PER_REQUEST_TOKEN_CAP", raw, fallback);
}

export function parseBodyMaxBytes(raw?: string): number {
  return positiveInt("PUBCHI_BODY_MAX_BYTES", raw, PUBCHI_BODY_MAX_BYTES);
}

export function parseRequestTimeoutMs(raw?: string): number {
  return positiveInt("PUBCHI_REQUEST_TIMEOUT_MS", raw, PUBCHI_REQUEST_TIMEOUT_MS);
}

export function parseBucketRatePerSec(raw?: string): number {
  const s = raw === undefined || raw.trim() === "" ? "2" : raw.trim();
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) throw new Error("invalid PUBCHI_BUCKET_RATE_PER_SEC");
  return n;
}

export function parseBucketBurst(raw?: string): number {
  return positiveInt("PUBCHI_BUCKET_BURST", raw, 10);
}

/** Per-owner budget/NLQ/Scout key. `bot` is ignored — Phase 0 enrollment is self-asserted. */
export const PUBCHI_OWNER_PREFIX = "pubchi:";
export const ownerBudgetKey = (owner: string) => `${PUBCHI_OWNER_PREFIX}${owner}`;

export const C5_SCOUT_BUDGET = {
  ownerKey: (owner: string) => `${ownerBudgetKey(owner)}:c5`,
  ownerDailyCap: 20,
  tool: "pubchi_c5",
};
export const COMPOSED_QUERY_BUDGET = { ownerKey: ownerBudgetKey, ownerDailyCap: 60, globalDailyCap: 2_000 };

export function scoutMentionKey(_bot: string, owner: string): string {
  return ownerBudgetKey(owner);
}

export function parsePreauthRps(raw?: string): number {
  const s = raw === undefined || raw.trim() === "" ? "20" : raw.trim();
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) throw new Error("invalid PUBCHI_PREAUTH_RPS");
  return n;
}

export function parsePreauthBurst(raw?: string): number {
  return positiveInt("PUBCHI_PREAUTH_BURST", raw, 40);
}

export function parsePreauthIpRps(raw?: string): number {
  const s = raw === undefined || raw.trim() === "" ? "5" : raw.trim();
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) throw new Error("invalid PUBCHI_PREAUTH_IP_RPS");
  return n;
}

export function parsePreauthIpBurst(raw?: string): number {
  return positiveInt("PUBCHI_PREAUTH_IP_BURST", raw, 10);
}

export function parseTrustProxy(raw?: string): boolean {
  const s = raw === undefined ? (process.env.PUBCHI_TRUST_PROXY ?? "") : raw;
  return s.trim() === "1";
}

/**
 * Device-delegation cutover switch. Default OFF: legacy root-signed requests
 * (no `signer`) stay accepted during the beta. When "1", any request lacking
 * a `signer` is rejected with UNAUTHORIZED.
 */
export function parseRequireDeviceSigner(raw?: string): boolean {
  const s = raw === undefined ? (process.env.PUBCHI_REQUIRE_DEVICE_SIGNER ?? "") : raw;
  return s.trim() === "1";
}

/** First X-Forwarded-For hop only when the operator set PUBCHI_TRUST_PROXY=1. */
export function clientAddress(opts: {
  remoteAddress?: string;
  forwardedFor?: string | string[] | undefined;
  trustProxy: boolean;
}): string {
  if (opts.trustProxy && opts.forwardedFor) {
    const raw = Array.isArray(opts.forwardedFor) ? opts.forwardedFor[0] : opts.forwardedFor;
    const first = raw.split(",")[0]?.trim();
    if (first) return first;
  }
  return opts.remoteAddress ?? "unknown";
}

/**
 * Exact Origin allowlist for browser callers. Empty / unset → no CORS headers
 * (today's server-to-server behaviour). Never `"*"`. Values are comma-separated
 * exact origins, e.g. `http://localhost:3001`.
 */
export function parseAllowedOrigins(raw?: string): string[] {
  const s = raw === undefined ? (process.env.PUBCHI_ALLOWED_ORIGINS ?? "") : raw;
  if (!s.trim()) return [];
  return [
    ...new Set(
      s
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean),
    ),
  ];
}

export function assertExactAllowedOrigins(raw: string | undefined): string[] {
  const origins = parseAllowedOrigins(raw);
  for (const origin of origins) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error("PUBCHI_ALLOWED_ORIGINS must contain exact origins");
    }
    if (
      !/^https?:$/.test(parsed.protocol) ||
      parsed.origin !== origin ||
      (parsed.pathname !== "/" && parsed.pathname !== "")
    ) {
      throw new Error("PUBCHI_ALLOWED_ORIGINS must contain exact origins");
    }
  }
  return origins;
}

export function corsAllowHeaders(): string {
  return "content-type, accept";
}

/** Headers to send when `origin` is on the allowlist. Null = send none. */
export function corsHeadersForOrigin(origin: string | undefined, allowed: string[]): Record<string, string> | null {
  if (!origin || allowed.length === 0) return null;
  if (!allowed.includes(origin)) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin",
  };
}
