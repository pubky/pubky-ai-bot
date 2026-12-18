/**
 * Signed acceptance asks against a Pubchi origin (staging or production).
 *
 * Usage:
 *   npm run build:workspaces
 *   PROBE_API=https://pubchi.example \
 *   PROBE_IDENTITY_FILE=/path/to/identity.txt \
 *   PROBE_C5_URI=pubky://<pk>/pub/social/v1/posts/<id> \
 *   PROBE_IMAGE_ONLY_URI=pubky://<pk>/pub/social/v1/posts/<id> \
 *   PROBE_OUT=./probe.json \
 *   npx tsx scripts/ops/pubchi-probe.ts
 *
 * The identity file is a Pubky Ring export of a test owner: a line
 * `Pubky: <z32>` and a line `Recovery phrase: <12 words>`. The owner must
 * already have a `bot.json` published on its homeserver (written when Pubchi
 * is enabled for that account); the bot pubky and `key_generation` are read
 * from there. Alternatively set PROBE_OWNER_MNEMONIC_FILE to a file holding
 * only the mnemonic phrase.
 *
 * Default PROBE_CASES covers the full acceptance set:
 *   normal-ask,c5-tags,c6-draft,web,rank-users,image-only-thread
 *
 * Cases requiring PROBE_C5_URI or PROBE_IMAGE_ONLY_URI fail as incomplete when
 * those env vars are unset, unless PROBE_ALLOW_SKIP=1 is set explicitly or the
 * case is omitted from PROBE_CASES.
 *
 * Output is a JSON report; no key material is written.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, Pubky } from "@synonymdev/pubky";
import * as bip39 from "bip39";
import { bodySha256, botUri, isPubchiPostUri, signRequestObjectV2 } from "@pubky/pubchi-schemas";

export const DEFAULT_PROBE_CASES = [
  "normal-ask",
  "c5-tags",
  "c6-draft",
  "web",
  "rank-users",
  "image-only-thread",
] as const;

export const C6_DRAFT_DEADLINE_MS = 30_000;
export const PROBE_FETCH_TIMEOUT_MS = 45_000;

export type RoutingSnapshot = {
  primary: string;
  fallback: string | null;
  fallbackCount: number;
  lastAnsweredRole: string | null;
  lastAnsweredModel: string | null;
  answeredByModel: Record<string, number>;
  totalAnswered: number;
};

export type RoutingCheck = {
  fallbackDelta: number;
  lastAnsweredRole: string | null;
  primaryDelta?: number;
  totalAnsweredDelta?: number;
  primaryModel?: string | null;
  lastAnsweredModel?: string | null;
};

export type RoutingStatus = "verified" | "fallback_used" | "inconclusive";

export type ProbeCaseResult = {
  id: string;
  status: number | null;
  pass: boolean;
  inconclusive?: boolean;
  routing_status?: RoutingStatus;
  skipped?: string;
  failure_reason?: string;
  latency_ms: number | null;
  run_id: string | null;
  error_code: string | null;
  section: string | null;
  draft_kind: string | null;
  draft_chars: number | null;
  fallback_delta?: number | null;
  primary_delta?: number | null;
  total_answered_delta?: number | null;
  evidence_count: number | null;
  citations_count: number | null;
  sources_count: number | null;
  basis: unknown;
  tag_count: number | null;
  top_keys: string[];
};

export function extractErrorCode(payload: Record<string, unknown>): string | null {
  if (typeof payload.error === "string" && payload.error.trim().length > 0) {
    return payload.error.trim();
  }
  if (payload.error && typeof payload.error === "object") {
    const code = (payload.error as Record<string, unknown>).code;
    if (typeof code === "string" && code.trim().length > 0) return code.trim();
  }
  if (typeof payload.code === "string" && payload.code.trim().length > 0) {
    return payload.code.trim();
  }
  return null;
}

export function resolveKeyGeneration(botDoc: Record<string, unknown> | null | undefined): number {
  const raw = botDoc?.key_generation;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) {
    return raw;
  }
  return 1;
}

export function buildRoutingCheck(
  before: RoutingSnapshot | null,
  after: RoutingSnapshot | null,
): RoutingCheck | undefined {
  if (!before || !after) return undefined;
  const primaryBefore = before.answeredByModel[after.primary] ?? 0;
  const primaryAfter = after.answeredByModel[after.primary] ?? 0;
  return {
    fallbackDelta: after.fallbackCount - before.fallbackCount,
    primaryDelta: primaryAfter - primaryBefore,
    totalAnsweredDelta: after.totalAnswered - before.totalAnswered,
    lastAnsweredRole: after.lastAnsweredRole,
    lastAnsweredModel: after.lastAnsweredModel,
    primaryModel: after.primary,
  };
}

export function evaluateProbeCase(
  id: string,
  status: number,
  latencyMs: number,
  payload: Record<string, unknown>,
  routingCheck?: RoutingCheck,
): ProbeCaseResult {
  const draft =
    payload.draft_post && typeof payload.draft_post === "object"
      ? (payload.draft_post as Record<string, unknown>)
      : null;
  const tagSuggestions = Array.isArray(payload.tag_suggestions) ? payload.tag_suggestions : null;
  const citations = Array.isArray(payload.citations) ? payload.citations : null;
  const evidence = Array.isArray(payload.evidence) ? payload.evidence : null;
  const sources = Array.isArray(payload.sources) ? payload.sources : null;
  const summary = typeof payload.summary === "string" ? payload.summary.trim() : "";
  const section = typeof payload.section === "string" ? payload.section : null;
  const draftKind = typeof draft?.kind === "string" ? draft.kind : null;
  const draftChars = typeof draft?.content === "string" ? Array.from(draft.content).length : null;
  const errorCode = extractErrorCode(payload);

  const hasCitationKind = (kind: "knowledge" | "web"): boolean =>
    Boolean(citations?.some((c) => c && typeof c === "object" && (c as Record<string, unknown>).kind === kind));

  let failureReason: string | undefined;
  let inconclusive = false;
  let routingStatus: RoutingStatus | undefined;

  if (status !== 200) {
    failureReason = `HTTP ${status}${errorCode ? ` (${errorCode})` : ""}`;
  } else if (summary.length === 0) {
    failureReason = "empty summary on HTTP 200";
  } else {
    switch (id) {
      case "normal-ask":
        if (!citations || citations.length === 0 || !hasCitationKind("knowledge")) {
          failureReason = "expected >=1 knowledge citation";
        }
        break;
      case "c5-tags":
        if (section !== "tag_suggestions" || !tagSuggestions || tagSuggestions.length === 0) {
          failureReason = "expected section=tag_suggestions with non-empty tag_suggestions array";
        }
        break;
      case "c6-draft":
        if (latencyMs >= C6_DRAFT_DEADLINE_MS) {
          failureReason = `c6-draft latency ${latencyMs}ms exceeded ${C6_DRAFT_DEADLINE_MS}ms`;
        } else if (
          section !== "draft_post" ||
          (draftKind !== "short" && draftKind !== "long") ||
          !draftChars ||
          draftChars <= 0
        ) {
          failureReason = "expected section=draft_post with draft_post.kind (short|long) and non-empty content";
        } else if (!routingCheck) {
          inconclusive = true;
          routingStatus = "inconclusive";
          failureReason =
            "inconclusive: missing c6-draft routing evidence (before/after /healthz model_routing unavailable)";
        } else if (
          routingCheck.fallbackDelta < 0 ||
          (routingCheck.primaryDelta !== undefined && routingCheck.primaryDelta < 0) ||
          (routingCheck.totalAnsweredDelta !== undefined && routingCheck.totalAnsweredDelta < 0)
        ) {
          inconclusive = true;
          routingStatus = "inconclusive";
          failureReason = `inconclusive: c6-draft routing counters regressed across /healthz samples (fallbackDelta=${routingCheck.fallbackDelta}, primaryDelta=${routingCheck.primaryDelta ?? "null"}, totalAnsweredDelta=${routingCheck.totalAnsweredDelta ?? "null"})`;
        } else if (
          (routingCheck.totalAnsweredDelta !== undefined && routingCheck.totalAnsweredDelta > 1) ||
          ((routingCheck.primaryDelta ?? 0) > 0 &&
            (routingCheck.fallbackDelta > 0 || routingCheck.lastAnsweredRole === "fallback"))
        ) {
          // Mixed primary + fallback traffic or concurrent requests cannot uniquely attribute this draft.
          inconclusive = true;
          routingStatus = "inconclusive";
          failureReason = `inconclusive: concurrent or mixed routing traffic cannot attribute c6-draft (primaryDelta=${routingCheck.primaryDelta ?? "null"}, fallbackDelta=${routingCheck.fallbackDelta}, totalAnsweredDelta=${routingCheck.totalAnsweredDelta ?? "null"}, lastAnsweredRole=${routingCheck.lastAnsweredRole ?? "null"})`;
        } else if (routingCheck.fallbackDelta > 0 || routingCheck.lastAnsweredRole === "fallback") {
          routingStatus = "fallback_used";
          failureReason = `c6-draft must use primaryOnly without fallback (fallbackDelta=${routingCheck.fallbackDelta}, lastAnsweredRole=${routingCheck.lastAnsweredRole ?? "null"})`;
        } else if (
          routingCheck.lastAnsweredRole !== "primary" ||
          routingCheck.primaryDelta !== 1 ||
          routingCheck.totalAnsweredDelta !== 1 ||
          (routingCheck.primaryModel &&
            routingCheck.lastAnsweredModel &&
            routingCheck.lastAnsweredModel !== routingCheck.primaryModel)
        ) {
          inconclusive = true;
          routingStatus = "inconclusive";
          failureReason = `inconclusive: process-wide /healthz counters cannot uniquely attribute c6-draft to primaryOnly (primaryDelta=${routingCheck.primaryDelta ?? "null"}, totalAnsweredDelta=${routingCheck.totalAnsweredDelta ?? "null"}, lastAnsweredRole=${routingCheck.lastAnsweredRole ?? "null"})`;
        } else {
          routingStatus = "verified";
        }
        break;
      case "web":
        if (payload.basis !== "web" && !hasCitationKind("web")) {
          failureReason = "expected basis=web or >=1 web citation";
        }
        break;
      case "rank-users":
      case "rank-followed":
        if ((!evidence || evidence.length === 0) && (!sources || sources.length === 0)) {
          failureReason = "expected non-empty evidence or sources for graph ranking";
        }
        break;
      case "image-only":
      case "image-only-thread":
        // Non-empty summary on HTTP 200 is already enforced above.
        break;
      default:
        break;
    }
  }

  return {
    id,
    status,
    pass: failureReason === undefined,
    ...(inconclusive ? { inconclusive: true } : {}),
    ...(routingStatus ? { routing_status: routingStatus } : {}),
    ...(failureReason ? { failure_reason: failureReason } : {}),
    latency_ms: latencyMs,
    run_id: typeof payload.run_id === "string" ? payload.run_id : null,
    error_code: errorCode,
    section,
    draft_kind: draftKind,
    draft_chars: draftChars,
    ...(routingCheck
      ? {
          fallback_delta: routingCheck.fallbackDelta,
          ...(routingCheck.primaryDelta !== undefined ? { primary_delta: routingCheck.primaryDelta } : {}),
          ...(routingCheck.totalAnsweredDelta !== undefined
            ? { total_answered_delta: routingCheck.totalAnsweredDelta }
            : {}),
        }
      : {}),
    evidence_count: evidence ? evidence.length : null,
    citations_count: citations ? citations.length : null,
    sources_count: sources ? sources.length : null,
    basis: payload.basis ?? null,
    tag_count: tagSuggestions ? tagSuggestions.length : null,
    top_keys: Object.keys(payload),
  };
}

type CaseSpec = { body: Record<string, unknown>; requires?: string };

function buildCases(c5Uri: string, imageOnlyUri: string): Record<string, CaseSpec> {
  return {
    "normal-ask": { body: { question: "In one sentence, what is Pubky?" } },
    "c6-draft": { body: { question: "draft a post about Pubky web search" } },
    "c5-tags": {
      body: { question: "suggest tags for this post", target: { kind: "post", uri: c5Uri } },
      requires: "PROBE_C5_URI",
    },
    "rank-users": { body: { question: "Who are the most active people I follow?" } },
    "rank-followed": { body: { question: "Who is most followed?" } },
    web: { body: { question: "What is the latest news about Bitcoin ETFs?" } },
    "image-only": {
      body: { question: `Summarize this post ${imageOnlyUri}` },
      requires: "PROBE_IMAGE_ONLY_URI",
    },
    "image-only-thread": {
      body: { question: `Summarize this thread ${imageOnlyUri}` },
      requires: "PROBE_IMAGE_ONLY_URI",
    },
  };
}

export function selectProbeCases(ids: readonly string[], env: NodeJS.ProcessEnv) {
  const cases = buildCases(env.PROBE_C5_URI ?? "", env.PROBE_IMAGE_ONLY_URI ?? "");
  return ids.map((id) => {
    if (!Object.hasOwn(cases, id)) throw new Error(`unknown case ${id}`);
    const spec = cases[id];
    const uri = spec.requires && env[spec.requires];
    // Missing inputs are reported per case, subject to PROBE_ALLOW_SKIP.
    if (uri && !isPubchiPostUri(uri)) {
      throw new Error(`${spec.requires} must be a Social v1 post URI (pubky://<pk>/pub/social/v1/posts/<id>)`);
    }
    return { id, spec };
  });
}

function loadOwnerSeed(identityFile: string, mnemonicFile: string): { seed: Uint8Array; declaredPubky: string | null } {
  let phrase = "";
  let declared: string | null = null;
  if (mnemonicFile) {
    phrase = readFileSync(mnemonicFile, "utf8").trim();
  } else if (identityFile) {
    const text = readFileSync(identityFile, "utf8");
    declared = text.match(/Pubky:\s*([a-z0-9]{52})/i)?.[1] ?? null;
    const line = text.split(/\r?\n/).find((l) => /^Recovery phrase:/i.test(l));
    phrase = line?.replace(/^Recovery phrase:\s*/i, "").trim() ?? "";
  } else {
    throw new Error("PROBE_IDENTITY_FILE or PROBE_OWNER_MNEMONIC_FILE is required");
  }
  const words = phrase.split(/\s+/).filter(Boolean);
  if (words.length !== 12 && words.length !== 24) throw new Error(`recovery phrase has ${words.length} words`);
  const mnemonic = words.join(" ");
  if (!bip39.validateMnemonic(mnemonic)) throw new Error("recovery phrase is not a valid BIP39 mnemonic");
  return { seed: new Uint8Array(bip39.mnemonicToSeedSync(mnemonic).subarray(0, 32)), declaredPubky: declared };
}

export async function fetchHealthRouting(api: string): Promise<RoutingSnapshot | null> {
  try {
    const res = await fetch(`${api}/healthz`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    const mr =
      body.model_routing && typeof body.model_routing === "object"
        ? (body.model_routing as Record<string, unknown>)
        : null;
    if (
      !mr ||
      typeof mr.primary !== "string" ||
      mr.primary.length === 0 ||
      typeof mr.fallbackCount !== "number" ||
      !Number.isInteger(mr.fallbackCount) ||
      mr.fallbackCount < 0 ||
      !mr.answeredByModel ||
      typeof mr.answeredByModel !== "object" ||
      Array.isArray(mr.answeredByModel)
    ) {
      return null;
    }
    const answeredByModel: Record<string, number> = {};
    let totalAnswered = 0;
    for (const [k, v] of Object.entries(mr.answeredByModel as Record<string, unknown>)) {
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0) return null;
      answeredByModel[k] = v;
      totalAnswered += v;
    }
    return {
      primary: mr.primary,
      fallback: typeof mr.fallback === "string" && mr.fallback.length > 0 ? mr.fallback : null,
      fallbackCount: mr.fallbackCount,
      lastAnsweredRole: typeof mr.lastAnsweredRole === "string" ? mr.lastAnsweredRole : null,
      lastAnsweredModel: typeof mr.lastAnsweredModel === "string" ? mr.lastAnsweredModel : null,
      answeredByModel,
      totalAnswered,
    };
  } catch {
    return null;
  }
}

async function ask(
  api: string,
  owner: string,
  bot: string,
  keyGeneration: number,
  ownerSeed: Uint8Array,
  body: Record<string, unknown>,
) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const request = signRequestObjectV2(
    {
      schema: "pubchi-request-object-v2",
      version: 2,
      audience: api,
      asker: owner,
      bot,
      key_generation: keyGeneration,
      purpose: "ask",
      body_sha256: bodySha256(body),
      issued_at: issuedAt,
      expires_at: issuedAt + 600,
      nonce: randomBytes(32).toString("hex"),
    },
    ownerSeed,
  );
  const started = performance.now();
  const response = await fetch(`${api}/v1/query`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ request, body }),
    signal: AbortSignal.timeout(PROBE_FETCH_TIMEOUT_MS),
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, payload, latency_ms: Math.round(performance.now() - started) };
}

/** A single origin is both signed and printed. Reject userinfo before loading the owner. */
export function probeApiOrigin(raw: string): string {
  const value = raw.trim();
  const url = URL.parse(value);
  if (!url || !/^https:\/\/[^/\\?#\s@]+\/?$/i.test(value) || url.username || url.password) {
    throw new Error("PROBE_API must be an HTTPS origin without credentials");
  }
  return url.origin;
}

async function main(): Promise<void> {
  const api = probeApiOrigin(process.env.PROBE_API ?? "");
  const outPath = process.env.PROBE_OUT ?? "";
  const cases = (process.env.PROBE_CASES ?? DEFAULT_PROBE_CASES.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const identityFile = process.env.PROBE_IDENTITY_FILE ?? "";
  const mnemonicFile = process.env.PROBE_OWNER_MNEMONIC_FILE ?? "";
  const allowSkip = process.env.PROBE_ALLOW_SKIP === "1";

  if (cases.length === 0) throw new Error("PROBE_CASES is empty");

  const selectedCases = selectProbeCases(cases, process.env);
  const { seed, declaredPubky } = loadOwnerSeed(identityFile, mnemonicFile);
  const owner = Keypair.fromSecret(seed).publicKey.z32();
  if (declaredPubky && declaredPubky !== owner) {
    throw new Error("derived owner pubky does not match the identity file");
  }
  const botDoc = (await new Pubky().publicStorage.getJson(botUri(owner) as never)) as Record<string, unknown> | null;
  const bot = typeof botDoc?.bot === "string" ? botDoc.bot : "";
  if (!/^[a-z0-9]{52}$/.test(bot)) throw new Error("owner has no published bot.json with a bot pubky");
  const keyGeneration = resolveKeyGeneration(botDoc);

  const results: ProbeCaseResult[] = [];
  for (const { id, spec } of selectedCases) {
    if (spec.requires && !process.env[spec.requires]) {
      results.push({
        id,
        status: null,
        pass: allowSkip,
        skipped: `${spec.requires} unset`,
        ...(allowSkip
          ? {}
          : { failure_reason: `${spec.requires} unset (set PROBE_ALLOW_SKIP=1 to allow skipped cases)` }),
        latency_ms: null,
        run_id: null,
        error_code: null,
        section: null,
        draft_kind: null,
        draft_chars: null,
        evidence_count: null,
        citations_count: null,
        sources_count: null,
        basis: null,
        tag_count: null,
        top_keys: [],
      });
      continue;
    }
    const beforeRouting = id === "c6-draft" ? await fetchHealthRouting(api) : null;
    const res = await ask(api, owner, bot, keyGeneration, seed, spec.body);
    const afterRouting = id === "c6-draft" ? await fetchHealthRouting(api) : null;
    const routingCheck = id === "c6-draft" ? buildRoutingCheck(beforeRouting, afterRouting) : undefined;
    results.push(evaluateProbeCase(id, res.status, res.latency_ms, res.payload, routingCheck));
  }

  const report = {
    generated_at: new Date().toISOString(),
    api,
    owner,
    bot,
    key_generation: keyGeneration,
    pass: results.every((r) => r.pass),
    inconclusive: results.some((r) => r.inconclusive === true),
    asks: results,
  };
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (outPath) writeFileSync(outPath, text);
  process.stdout.write(text);
  if (!report.pass) process.exit(2);
}

const isDirectRun = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
