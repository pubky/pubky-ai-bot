import { z } from "zod";
import { fetchJson } from "../http.js";
import { parsePostView } from "../nexus/nexus.js";
import { log } from "../log.js";
import { parsePostUri, samePost } from "../types.js";
import type { SourceEntry } from "./types.js";

export const HTTP_COLLECTION_TIMEOUT_MS = 30_000;
export const HTTP_COLLECTION_MAX_BYTES = 2 * 1024 * 1024;
export const COLLECTION_CONCURRENCY = 3;
export const COLLECTION_SOURCE_DEADLINE_MS = 5 * 60_000;
export const COLLECTION_MAX_ITEMS_DEFAULT = 200;

const collectionContentSchema = z.object({
  name: z.string().optional(),
  description: z.string().nullish(),
  items: z.union([
    z.array(z.string()),
    z.array(z.object({ uri: z.string() })).transform((items) => items.map((item) => item.uri)),
  ]),
});

const longBodySchema = z.object({
  title: z.string(),
  body: z.string(),
});

export interface CollectionItemDoc {
  path: string;
  title: string;
  text: string;
  sourceUrl: string;
  author: string;
  version: string;
}

export function collectionMaxItems(value?: string): number {
  const raw = value?.trim();
  if (!raw) return COLLECTION_MAX_ITEMS_DEFAULT;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return COLLECTION_MAX_ITEMS_DEFAULT;
  return Math.floor(n);
}

export function defaultNexusUrl(entry: SourceEntry, nexusUrl?: string): string {
  const raw = entry.nexus?.trim() || nexusUrl?.trim() || "https://nexus.pubky.app";
  return new URL(raw).origin;
}

export function appCiteUrl(author: string, postId: string, appUrl?: string): string {
  const base = (appUrl?.trim() || "https://pubky.app").replace(/\/$/, "");
  return `${base}/post/${author}/${postId}`;
}

/** Pin the request URL against the configured Nexus host, not a host derived from `url`. */
export function assertPinnedHost(url: URL, configuredHost: string): void {
  if (url.host !== configuredHost) throw new Error("ssrf: host not allowed");
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("ssrf: bad protocol");
}

class CollectionReadUnavailable extends Error {}

async function fetchPostView(nexusOrigin: string, uri: string, timeoutMs: number) {
  const { author, postId } = parsePostUri(uri);
  const configuredHost = new URL(nexusOrigin).host;
  const url = new URL(`/v0/post/${author}/${postId}`, nexusOrigin);
  assertPinnedHost(url, configuredHost);
  const { status, body } = await fetchJson(url, timeoutMs).catch((error: unknown) => {
    if (error instanceof TypeError || (error instanceof Error && error.name === "AbortError")) {
      throw new CollectionReadUnavailable("Nexus connection unavailable", { cause: error });
    }
    throw error;
  });
  if (status >= 500 || status === 408 || status === 429)
    throw new CollectionReadUnavailable(`nexus post HTTP ${status}`);
  if (status !== 200) throw new Error(`nexus post HTTP ${status} ${uri}`);
  const view = parsePostView(body);
  if (!view || !samePost(view.details.uri, uri)) throw new Error(`Invalid Nexus post response for ${uri}`);
  return view;
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R | undefined>,
): Promise<Array<R | undefined>> {
  const out: Array<R | undefined> = Array.from({ length: items.length });
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function loadCollectionDocuments(
  entry: SourceEntry,
  opts?: {
    nexusUrl?: string;
    appUrl?: string;
    timeoutMs?: number;
    maxItems?: number;
    deadlineMs?: number;
    concurrency?: number;
    onUnavailable?: (path: string) => void;
  },
): Promise<CollectionItemDoc[]> {
  const timeoutMs = opts?.timeoutMs ?? HTTP_COLLECTION_TIMEOUT_MS;
  const maxItems = opts?.maxItems ?? collectionMaxItems();
  const deadline = Date.now() + (opts?.deadlineMs ?? COLLECTION_SOURCE_DEADLINE_MS);
  const concurrency = opts?.concurrency ?? COLLECTION_CONCURRENCY;
  const nexus = defaultNexusUrl(entry, opts?.nexusUrl);
  const collection = await fetchPostView(nexus, entry.location, timeoutMs);
  if (collection.details.kind !== "collection") {
    throw new Error(`expected collection kind, got ${collection.details.kind}`);
  }
  let items: string[] = [];
  try {
    const parsed = collectionContentSchema.parse(JSON.parse(collection.details.content) as unknown);
    items = parsed.items;
  } catch {
    throw new Error("collection content must contain post URI strings or items with a uri field");
  }
  if (items.length > maxItems) {
    log.warn({ source: entry.id, total: items.length, cap: maxItems }, "collection item list truncated");
    items = items.slice(0, maxItems);
  }
  const seen = new Set<string>();
  const slots = await mapLimit(items, concurrency, async (itemUri) => {
    let parsedUri;
    try {
      parsedUri = parsePostUri(itemUri);
    } catch {
      log.warn({ source: entry.id, uri: itemUri, reason: "invalid URI" }, "skipping collection item");
      return undefined;
    }
    const { author, postId } = parsedUri;
    const path = `${author}/${postId}`;
    if (seen.has(path)) return undefined;
    seen.add(path);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      opts?.onUnavailable?.(path);
      log.warn({ source: entry.id, uri: itemUri }, "skipping collection item: source deadline");
      return undefined;
    }
    let view;
    try {
      view = await fetchPostView(nexus, itemUri, Math.min(timeoutMs, remaining));
    } catch (e) {
      // A later ingest retries the same Nexus endpoint, regardless of which alias the collection uses.
      if (e instanceof CollectionReadUnavailable) opts?.onUnavailable?.(path);
      const reason = e instanceof Error ? e.message : String(e);
      log.warn({ source: entry.id, uri: itemUri, reason }, "skipping collection item");
      return undefined;
    }
    if (view.details.kind !== "long" && view.details.kind !== "article") {
      log.warn(
        { source: entry.id, uri: itemUri, kind: view.details.kind, reason: "not long" },
        "skipping collection item",
      );
      return undefined;
    }
    let title = view.details.id;
    let body = view.details.content;
    try {
      const parsed = longBodySchema.parse(JSON.parse(view.details.content) as unknown);
      title = parsed.title;
      body = parsed.body;
    } catch {
      if (view.details.kind === "article") {
        log.warn({ source: entry.id, uri: itemUri }, "skipping article without a title and body");
        return undefined;
      }
      // Legacy long posts can store plain text.
    }
    const bytes = Buffer.byteLength(body, "utf8");
    if (bytes > HTTP_COLLECTION_MAX_BYTES) {
      log.warn(
        { source: entry.id, uri: itemUri, bytes, cap: HTTP_COLLECTION_MAX_BYTES, reason: "over size cap" },
        "skipping collection item",
      );
      return undefined;
    }
    return {
      path,
      title,
      text: `# ${title}\n\n${body}`,
      sourceUrl: appCiteUrl(author, postId, opts?.appUrl),
      author,
      version: String(view.details.indexed_at),
    } satisfies CollectionItemDoc;
  });
  return slots.filter((d): d is CollectionItemDoc => d !== undefined);
}
