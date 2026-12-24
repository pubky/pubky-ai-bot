import pg from "pg";
import { TOOL_RESULT_TOTAL_CAP } from "@pubky/bot-kit/security/tool-screen";
import { searchKnowledgeParameters } from "../tools.js";
import { embedderFromEnv, KnowledgeUnavailableError, type KnowledgeUnavailablePayload } from "./embed.js";
import { lastRetrievalBinder, persistKnowledgeEvidence } from "./evidence.js";
import { publicRetrievalPayload, retrieveKnowledge } from "./retrieve.js";
import { KnowledgeStore } from "./store.js";
import type { RetrievalResult } from "./types.js";
import type { z } from "zod";

export type SearchKnowledgeArgs = z.infer<typeof searchKnowledgeParameters>;
export type SearchKnowledgeResult = ReturnType<typeof publicRetrievalPayload> | KnowledgeUnavailablePayload;

/** Passages closest to the question that ranking left out, often another part of a listed document. */
const NEAREST_PASSAGES = 2;
/** Screening can lengthen the text a little before it applies its own cap. */
const MAX_RESULT_CHARS = TOOL_RESULT_TOTAL_CAP - 2_000;

/**
 * Drops the lowest ranked passages until the result fits. Screening would cut
 * from the end instead and lose the nearest passages first.
 */
function fitResult(result: RetrievalResult): RetrievalResult {
  const chunks = [...result.chunks];
  let truncated = result.truncated;
  while (JSON.stringify(publicRetrievalPayload({ chunks, truncated })).length > MAX_RESULT_CHARS) {
    const last = chunks.map((chunk) => !chunk.nearest).lastIndexOf(true);
    if (last < 1) break;
    chunks.splice(last, 1);
    truncated = true;
  }
  return { chunks, truncated };
}

/**
 * Executes the search_knowledge tool. Create one per answer: a later search
 * skips passages an earlier one returned, so asking again brings new text.
 * Pass the reasoner pool via `pool` so a fresh pg.Pool is not opened per call;
 * `databaseUrl` is the standalone fallback (eval scripts) and opens a per-call
 * pool that is closed after use.
 */
export function createSearchKnowledgeExecute(
  opts: {
    pool?: pg.Pool;
    databaseUrl?: string;
    mentionKey?: string;
    includePathPrefix?: string;
    excludePathPrefix?: string;
  },
  binder = lastRetrievalBinder(),
): {
  execute: (args: SearchKnowledgeArgs) => Promise<SearchKnowledgeResult>;
  binder: ReturnType<typeof lastRetrievalBinder>;
} {
  const shown = new Set<number>();
  const search = async (args: SearchKnowledgeArgs): Promise<SearchKnowledgeResult> => {
    if (!opts.pool && !opts.databaseUrl) throw new Error("DATABASE_URL required for search_knowledge");
    const ownPool = opts.pool ? null : new pg.Pool({ connectionString: opts.databaseUrl, max: 4 });
    const pool = opts.pool ?? ownPool!;
    try {
      const store = new KnowledgeStore(pool);
      const embedder = embedderFromEnv();
      const found = await retrieveKnowledge(store, embedder, args.query, {
        product: args.product,
        status: args.status,
        k: args.k,
        nearest: NEAREST_PASSAGES,
        excludeChunkIds: shown,
        includePathPrefix: opts.includePathPrefix,
        excludePathPrefix: opts.excludePathPrefix,
      });
      const result = fitResult(found);
      binder.set(result);
      if (opts.mentionKey) await persistKnowledgeEvidence(pool, opts.mentionKey, result);
      // Only now: a search that failed to save is retried and must find the same passages.
      for (const chunk of result.chunks) shown.add(chunk.id);
      return publicRetrievalPayload(result);
    } catch (e) {
      if (e instanceof KnowledgeUnavailableError) return e.toToolError();
      throw e;
    } finally {
      if (ownPool) await ownPool.end();
    }
  };
  // The model can ask for several searches in one step. Run them in turn, so
  // each one skips what the one before it returned.
  let previous: Promise<unknown> = Promise.resolve();
  const execute = (args: SearchKnowledgeArgs): Promise<SearchKnowledgeResult> => {
    const current = previous.then(() => search(args));
    previous = current.catch(() => undefined);
    return current;
  };
  return { execute, binder };
}
