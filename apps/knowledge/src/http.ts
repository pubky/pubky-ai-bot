import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type pg from "pg";
import { z } from "zod";
import { InjectionDetector } from "@pubky/bot-kit/security/injection-detector";
import { log } from "@pubky/bot-kit/log";
import { embedderFromEnv } from "./embedding.js";
import type { Embedder } from "@pubky/bot-kit/knowledge/embed";
import { PUBKY_RETRIEVAL_CONFIG } from "@pubky/bot-kit/knowledge/pubky-retrieval";
import { retrieveKnowledge } from "@pubky/bot-kit/knowledge/retrieve";
import { KnowledgeStore } from "@pubky/bot-kit/knowledge/store";
import type { RetrievalResult } from "@pubky/bot-kit/knowledge/types";
import { assertReadOnly } from "./read-only.js";
import { KnowledgeStartupError } from "./startup-error.js";

export const KNOWLEDGE_PATH = "/internal/knowledge/retrieve";
export const KNOWLEDGE_DEADLINE_MS = 2_500;
export const KNOWLEDGE_MAX_CHARS = 6_000;

const requestSchema = z
  .object({
    query: z.string().trim().min(1).max(300),
    k: z.number().int().min(1).max(6).optional(),
  })
  .strict();

export const PUBLIC_STATUSES = ["canonical", "released"] as const;
const PUBLIC_STATUS_SET = new Set<string>(PUBLIC_STATUSES);

// Wire compatibility: "public" describes the confidentiality corpus, not s.audience.
export const remoteKnowledgePayloadSchema = z
  .object({
    audience: z.literal("public"),
    chunks: z
      .array(
        z
          .object({
            title: z.string().min(1),
            url: z
              .string()
              .refine((value) => URL.canParse(value))
              .refine((value) => value.startsWith("https://")),
            source_id: z.string().min(1),
            corpus_version: z.string().min(1),
            snippet: z.string().min(1).max(240),
          })
          .strict(),
      )
      .max(6),
    truncated: z.boolean(),
  })
  .strict();

export type RemoteKnowledgePayload = z.infer<typeof remoteKnowledgePayloadSchema>;

export type KnowledgeRetrievalOptions = {
  pool: pg.Pool;
  token: string;
  privateHost: string;
  bind?: string;
  port?: number;
  retrieve?: (query: string, k: number) => Promise<RetrievalResult>;
  embedder?: Embedder;
  now?: () => number;
};

type Bucket = { tokens: number; at: number };
const MAX_CALLERS = 1_024;
const BURST = 10;
const REFILL_MS = 100;

function takeToken(buckets: Map<string, Bucket>, caller: string, now: number): boolean {
  // Entries are ordered by last access. A fully refilled bucket is safe to forget.
  for (const [key, bucket] of buckets) {
    if (now - bucket.at < BURST * REFILL_MS) break;
    buckets.delete(key);
  }
  const bucket = buckets.get(caller);
  if (!bucket && buckets.size >= MAX_CALLERS) return false;
  const tokens = bucket ? Math.min(BURST, bucket.tokens + Math.max(0, now - bucket.at) / REFILL_MS) : BURST;
  buckets.delete(caller);
  buckets.set(caller, { at: now, tokens: tokens >= 1 ? tokens - 1 : tokens });
  return tokens >= 1;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function tokenMatches(got: string | undefined, expected: string): boolean {
  if (!got) return false;
  const actual = Buffer.from(got);
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

function privateHostMatches(req: IncomingMessage, expected: string): boolean {
  const host = /^([^:]+)(?::\d+)?$/.exec(req.headers.host ?? "")?.[1];
  return host?.toLowerCase() === expected.toLowerCase();
}

function readBody(req: IncomingMessage, maxBytes = 8_192): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function titleFor(chunk: RetrievalResult["chunks"][number]): string {
  if (chunk.source_url) {
    const path = new URL(chunk.source_url).pathname.split("/").filter(Boolean);
    const leaf = path
      .at(-1)
      ?.replace(/\.[a-z0-9]+$/i, "")
      .replace(/[-_]+/g, " ")
      .trim();
    if (leaf) return leaf;
  }
  return chunk.product || chunk.component || chunk.source_id;
}

function snippetFor(content: string): string {
  const detector = new InjectionDetector();
  return Array.from(detector.detect(content, undefined, { sanitize: true }).sanitized)
    .slice(0, 240)
    .join("")
    .trim();
}

function isPublicChunk(chunk: RetrievalResult["chunks"][number]): boolean {
  return (
    PUBLIC_STATUS_SET.has(chunk.status) &&
    chunk.confidentiality === "public" &&
    !!chunk.source_url?.startsWith("https://")
  );
}

export function publicKnowledgePayloadDetails(result: RetrievalResult): {
  payload: RemoteKnowledgePayload;
  droppedByVisibility: number;
} {
  const visible = result.chunks.filter(isPublicChunk);
  const droppedByVisibility = result.chunks.length - visible.length;
  const seen = new Set<string>();
  const chunks: RemoteKnowledgePayload["chunks"] = [];
  let chars = 0;
  for (const chunk of visible) {
    if (seen.has(chunk.source_id)) continue;
    const snippet = snippetFor(chunk.content);
    if (!snippet || chars + Array.from(snippet).length > KNOWLEDGE_MAX_CHARS) continue;
    seen.add(chunk.source_id);
    chars += Array.from(snippet).length;
    chunks.push({
      title: titleFor(chunk),
      url: chunk.source_url!,
      source_id: chunk.source_id,
      corpus_version: chunk.version ?? "unknown",
      snippet,
    });
    if (chunks.length === 6) break;
  }
  return {
    payload: { audience: "public", chunks, truncated: result.truncated || chunks.length < result.chunks.length },
    droppedByVisibility,
  };
}

export function publicKnowledgePayload(result: RetrievalResult): RemoteKnowledgePayload {
  return publicKnowledgePayloadDetails(result).payload;
}
export function assertKnowledgeEndpointConfig(token: string | undefined, privateHost: string | undefined): void {
  if (!token || Buffer.byteLength(token, "utf8") < 32) {
    throw new KnowledgeStartupError("invalid_token");
  }
  if (!privateHost || !/^[a-z0-9][a-z0-9._-]*$/i.test(privateHost)) {
    throw new KnowledgeStartupError("invalid_private_host");
  }
}

export function createKnowledgeHandler(
  opts: KnowledgeRetrievalOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const now = opts.now ?? Date.now;
  const buckets = new Map<string, Bucket>();
  // Share only outstanding probes. A completed result could mask a grant or revoke.
  let readiness: Promise<void> | undefined;
  const store = new KnowledgeStore(opts.pool, PUBKY_RETRIEVAL_CONFIG);
  const retrieve =
    opts.retrieve ??
    (async (query: string, k: number) =>
      retrieveKnowledge(store, opts.embedder ?? embedderFromEnv(process.env), query, {
        confidentiality: "public",
        statuses: PUBLIC_STATUSES,
        k,
      }));

  return async (req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (req.method === "GET" && (path === "/healthz" || path === "/readyz")) {
      if (path === "/readyz") {
        readiness ??= assertReadOnly(opts.pool).finally(() => {
          readiness = undefined;
        });
        await readiness;
      }
      writeJson(res, 200, { ok: true });
      return;
    }
    if (req.method !== "POST" || path !== KNOWLEDGE_PATH) {
      writeJson(res, 404, { error: "UPSTREAM_UNAVAILABLE" });
      return;
    }
    if (!privateHostMatches(req, opts.privateHost)) {
      writeJson(res, 401, { error: "UNAUTHORIZED" });
      return;
    }
    const auth = req.headers.authorization;
    if (!auth || !/^Bearer\s+/i.test(auth) || !tokenMatches(auth.replace(/^Bearer\s+/i, ""), opts.token)) {
      writeJson(res, 401, { error: "UNAUTHORIZED" });
      return;
    }
    const caller = req.socket.remoteAddress ?? "unknown";
    if (!takeToken(buckets, caller, now())) {
      writeJson(res, 429, { error: "RATE_LIMITED" });
      return;
    }

    let input: unknown;
    try {
      input = JSON.parse(await readBody(req));
    } catch {
      writeJson(res, 400, { error: "SCHEMA_INVALID" });
      return;
    }
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) {
      writeJson(res, 400, { error: "SCHEMA_INVALID" });
      return;
    }
    const query = new InjectionDetector().detect(parsed.data.query, undefined, { sanitize: true }).sanitized;
    if (!query) {
      writeJson(res, 400, { error: "SCHEMA_INVALID" });
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        retrieve(query, parsed.data.k ?? 6),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("deadline")), KNOWLEDGE_DEADLINE_MS);
        }),
      ]);
      const { payload, droppedByVisibility } = publicKnowledgePayloadDetails(result);
      log.info(
        {
          event: "knowledge_retrieval",
          query_hash: createHash("sha256").update(query).digest("hex"),
          k: parsed.data.k ?? 6,
          returned: payload.chunks.length,
          dropped_by_visibility: droppedByVisibility,
        },
        "knowledge retrieval",
      );
      writeJson(res, 200, payload);
    } catch {
      writeJson(res, 503, { error: "UPSTREAM_UNAVAILABLE" });
    } finally {
      clearTimeout(timer);
    }
  };
}

export function listenKnowledge(opts: KnowledgeRetrievalOptions): Server {
  assertKnowledgeEndpointConfig(opts.token, opts.privateHost);
  const handle = createKnowledgeHandler(opts);
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else writeJson(res, 503, { error: "UPSTREAM_UNAVAILABLE" });
    });
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.maxConnections = 128;
  server.listen(opts.port ?? 8091, opts.bind ?? "127.0.0.1");
  return server;
}
