import type { Embedder } from "./embed.js";
import { embeddingQuery } from "./query.js";
import { isHistoricalQuery, KnowledgeStore, type ExplainHit } from "./store.js";
import type { RetrievalResult } from "./types.js";

export async function retrieveKnowledge(
  store: KnowledgeStore,
  embedder: Embedder,
  query: string,
  filters?: {
    product?: string;
    status?: string;
    statuses?: readonly string[];
    audience?: string;
    confidentiality?: string;
    includePathPrefix?: string;
    excludePathPrefix?: string;
    k?: number;
    nearest?: number;
    excludeChunkIds?: ReadonlySet<number>;
    explain?: boolean;
  },
): Promise<RetrievalResult & { explain?: ExplainHit[] }> {
  const q = query.trim();
  if (!q) return { chunks: [], truncated: false };
  const [vec] = await embedder.embed([embeddingQuery(q, store.retrieval.queryExpansion)]);
  const k = filters?.k ?? 8;
  return store.hybridSearch({
    query: q,
    queryEmbedding: vec,
    product: filters?.product,
    status: filters?.status,
    statuses: filters?.statuses,
    audience: filters?.audience,
    confidentiality: filters?.confidentiality,
    includePathPrefix: filters?.includePathPrefix,
    excludePathPrefix: filters?.excludePathPrefix,
    historical: isHistoricalQuery(q, store.retrieval.historicalCues),
    k,
    perSourceCap: 2,
    nearest: filters?.nearest,
    excludeChunkIds: filters?.excludeChunkIds,
    explain: filters?.explain,
  });
}

export function publicRetrievalPayload(result: RetrievalResult): {
  chunks: Array<{
    content: string;
    source_url: string | null;
    product: string;
    component: string;
    status: string;
    version: string | null;
    score: number;
  }>;
  truncated: boolean;
} {
  return {
    chunks: result.chunks.map((c) => ({
      content: c.content,
      source_url: c.source_url,
      product: c.product,
      component: c.component,
      status: c.status,
      version: c.version,
      score: c.score,
    })),
    truncated: result.truncated,
  };
}
