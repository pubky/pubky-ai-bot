import pg from "pg";
import {
  LOCAL_EMBED_DIM,
  type RetrievalResult,
  type SourceEntry,
  type SourceKind,
  type SourceStatus,
} from "./types.js";
import { toSqlVector } from "./embed.js";
import { EMPTY_QUERY_EXPANSION, GENERIC_HISTORICAL_CUE, extraTsquery, type QueryExpansionConfig } from "./query.js";

/** Retrieval score multiplier applied to chunks flagged suspect_injection at ingest (F-03). */
export const SUSPECT_SCORE_FACTOR = 0.25;

export interface PathBoostRule {
  url: RegExp;
  queryAll: RegExp[];
  factor: number;
}

export interface RetrievalConfig {
  queryExpansion: QueryExpansionConfig;
  historicalCues: RegExp;
  pathBoosts: PathBoostRule[];
  rrfK?: number;
  lexicalWeight?: number;
  vectorWeight?: number;
  statusWeightCurrent?: Record<SourceStatus, number>;
  statusWeightHistorical?: Record<SourceStatus, number>;
  kindWeight?: Partial<Record<SourceKind, number>>;
}

export const DEFAULT_STATUS_WEIGHT_CURRENT: Record<SourceStatus, number> = {
  canonical: 1.28,
  released: 1.1,
  proposal: 1.08,
  opinion: 0.45,
  deprecated: 0.38,
  historical: 0.32,
};

export const DEFAULT_STATUS_WEIGHT_HISTORICAL: Record<SourceStatus, number> = {
  historical: 1.35,
  deprecated: 1.15,
  canonical: 0.62,
  released: 0.62,
  proposal: 0.5,
  opinion: 0.5,
};

export const DEFAULT_KIND_WEIGHT: Record<SourceKind, number> = {
  git: 1.22,
  http: 1.18,
  "http-site": 0.52,
  "pubky-collection": 0.5,
  local: 1.22,
};

export const EMPTY_RETRIEVAL_CONFIG: RetrievalConfig = {
  queryExpansion: EMPTY_QUERY_EXPANSION,
  historicalCues: GENERIC_HISTORICAL_CUE,
  pathBoosts: [],
};

interface DocumentChunk {
  content: string;
  ordinal: number;
  hash: string;
  embedding: number[];
  metadata: unknown;
}

export class KnowledgeStore {
  readonly retrieval: RetrievalConfig;

  constructor(
    readonly pool: pg.Pool,
    retrieval: RetrievalConfig = EMPTY_RETRIEVAL_CONFIG,
  ) {
    this.retrieval = retrieval;
  }

  async upsertSource(entry: SourceEntry, modelId: string, dim: number): Promise<void> {
    const existing = await this.pool.query<{ embedding_dim: number | null }>(
      "SELECT embedding_dim FROM knowledge_sources WHERE id = $1",
      [entry.id],
    );
    const prev = existing.rows[0]?.embedding_dim ?? null;
    if (prev !== null && prev !== dim) {
      throw new Error(`dimension mismatch: source ${entry.id} is ${prev}-d, refusing ${dim}-d`);
    }
    await this.pool.query(
      `INSERT INTO knowledge_sources (
         id, product, component, kind, location, status, audience, confidentiality, owner,
         embedding_model, embedding_dim, last_ingested_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now())
       ON CONFLICT (id) DO UPDATE SET
         product = EXCLUDED.product,
         component = EXCLUDED.component,
         kind = EXCLUDED.kind,
         location = EXCLUDED.location,
         status = EXCLUDED.status,
         audience = EXCLUDED.audience,
         confidentiality = EXCLUDED.confidentiality,
         owner = EXCLUDED.owner,
         embedding_model = EXCLUDED.embedding_model,
         embedding_dim = EXCLUDED.embedding_dim,
         last_ingested_at = now()`,
      [
        entry.id,
        entry.product,
        entry.component,
        entry.kind,
        entry.location,
        entry.status,
        entry.audience,
        entry.confidentiality,
        entry.owner,
        modelId,
        dim,
      ],
    );
  }

  async listDocumentsIngestedSince(
    since: Date,
    limit = 40,
  ): Promise<
    Array<{
      source_id: string;
      path: string;
      source_url: string | null;
      version: string | null;
      content_hash: string;
      ingested_at: Date;
      product: string;
      status: string;
    }>
  > {
    const r = await this.pool.query<{
      source_id: string;
      path: string;
      source_url: string | null;
      version: string | null;
      content_hash: string;
      ingested_at: Date;
      product: string;
      status: string;
    }>(
      `SELECT d.source_id, d.path, d.source_url, d.version, d.content_hash, d.ingested_at,
              s.product, s.status
       FROM knowledge_documents d
       JOIN knowledge_sources s ON s.id = d.source_id
       WHERE d.ingested_at >= $1
       ORDER BY d.ingested_at DESC
       LIMIT $2`,
      [since, limit],
    );
    return r.rows;
  }

  async getDocumentHash(sourceId: string, path: string): Promise<string | null> {
    const r = await this.pool.query<{ content_hash: string }>(
      "SELECT content_hash FROM knowledge_documents WHERE source_id = $1 AND path = $2",
      [sourceId, path],
    );
    return r.rows[0]?.content_hash ?? null;
  }

  /** The stored hash, citation and version, so ingest can skip an unchanged document in one query. */
  async getDocumentState(
    sourceId: string,
    path: string,
  ): Promise<{ contentHash: string; sourceUrl: string | null; version: string | null } | null> {
    const r = await this.pool.query<{ content_hash: string; source_url: string | null; version: string | null }>(
      "SELECT content_hash, source_url, version FROM knowledge_documents WHERE source_id = $1 AND path = $2",
      [sourceId, path],
    );
    const row = r.rows[0];
    return row ? { contentHash: row.content_hash, sourceUrl: row.source_url, version: row.version } : null;
  }

  /**
   * Citation and version can change while path and text stay the same. Nothing
   * was embedded again, so `ingested_at` and the chunks stay as they are.
   */
  async refreshDocument(row: {
    sourceId: string;
    path: string;
    sourceUrl: string | null;
    version: string | null;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE knowledge_documents SET source_url = $3, version = $4
       WHERE source_id = $1 AND path = $2
         AND (source_url, version) IS DISTINCT FROM ($3::text, $4::text)`,
      [row.sourceId, row.path, row.sourceUrl, row.version],
    );
  }

  /** Copies the address of each document to its chunks. An older one in their metadata can carry a token. */
  async refreshChunkAddresses(sourceId: string): Promise<void> {
    await this.pool.query(
      `UPDATE knowledge_chunks c
       SET metadata = jsonb_set(c.metadata, '{source_url}', COALESCE(to_jsonb(d.source_url), 'null'))
       FROM knowledge_documents d
       WHERE d.source_id = $1 AND c.document_id = d.id AND c.metadata->>'source_url' IS DISTINCT FROM d.source_url`,
      [sourceId],
    );
  }

  /** A matching hash lets incremental ingest skip the document, so commit it with every chunk. */
  async replaceDocument(
    row: {
      sourceId: string;
      path: string;
      sourceUrl: string | null;
      version: string | null;
      contentHash: string;
    },
    chunks: readonly DocumentChunk[],
  ): Promise<void> {
    for (const c of chunks) {
      if (c.embedding.length !== LOCAL_EMBED_DIM) {
        throw new Error(`dimension mismatch: chunk embedding ${c.embedding.length}`);
      }
    }
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN");
      const result = await client.query<{ id: string }>(
        `INSERT INTO knowledge_documents (source_id, path, source_url, version, content_hash, ingested_at)
         VALUES ($1,$2,$3,$4,$5, now())
         ON CONFLICT (source_id, path) DO UPDATE SET
           source_url = EXCLUDED.source_url,
           version = EXCLUDED.version,
           content_hash = EXCLUDED.content_hash,
           ingested_at = now()
         RETURNING id`,
        [row.sourceId, row.path, row.sourceUrl, row.version, row.contentHash],
      );
      const documentId = result.rows[0].id;
      await client.query("DELETE FROM knowledge_chunks WHERE document_id = $1", [documentId]);
      await this.insertChunks(client, documentId, chunks);
      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  private async insertChunks(
    client: pg.PoolClient,
    documentId: string,
    chunks: readonly DocumentChunk[],
  ): Promise<void> {
    const BATCH_SIZE = 100;
    for (let offset = 0; offset < chunks.length; offset += BATCH_SIZE) {
      const batch = chunks.slice(offset, offset + BATCH_SIZE);
      await client.query(
        `INSERT INTO knowledge_chunks (document_id, ordinal, content, embedding, metadata, content_hash)
         SELECT $1, u.ordinal, u.content, u.embedding::vector, u.metadata::jsonb, u.content_hash
         FROM unnest($2::int[], $3::text[], $4::text[], $5::text[], $6::text[])
           AS u(ordinal, content, embedding, metadata, content_hash)`,
        [
          documentId,
          batch.map((c) => c.ordinal),
          batch.map((c) => c.content.replaceAll("\0", "")),
          batch.map((c) => toSqlVector(c.embedding)),
          batch.map((c) => JSON.stringify(c.metadata)),
          batch.map((c) => c.hash),
        ],
      );
    }
  }

  /** Cascades to documents and chunks. Count documents in the same statement snapshot. */
  async deleteSource(sourceId: string): Promise<number> {
    const result = await this.pool.query<{ deleted: number }>(
      `WITH removed AS (DELETE FROM knowledge_sources WHERE id = $1 RETURNING id)
       SELECT COUNT(*)::int AS deleted FROM knowledge_documents WHERE source_id IN (SELECT id FROM removed)`,
      [sourceId],
    );
    return result.rows[0].deleted;
  }

  async deleteMissingDocuments(sourceId: string, keepPaths: string[]): Promise<number> {
    const r = await this.pool.query(
      `DELETE FROM knowledge_documents
       WHERE source_id = $1 AND NOT (path = ANY($2::text[]))`,
      [sourceId, keepPaths],
    );
    return r.rowCount ?? 0;
  }

  async listDocumentPaths(sourceId: string): Promise<string[]> {
    const r = await this.pool.query<{ path: string }>("SELECT path FROM knowledge_documents WHERE source_id = $1", [
      sourceId,
    ]);
    return r.rows.map((row) => row.path);
  }

  async deleteDocuments(sourceId: string, paths: string[]): Promise<number> {
    const r = await this.pool.query("DELETE FROM knowledge_documents WHERE source_id = $1 AND path = ANY($2::text[])", [
      sourceId,
      paths,
    ]);
    return r.rowCount ?? 0;
  }

  async recordRefusal(sourceId: string | null, path: string, rule: string): Promise<void> {
    await this.pool.query("INSERT INTO knowledge_refusals (source_id, path, rule) VALUES ($1,$2,$3)", [
      sourceId,
      path,
      rule,
    ]);
  }

  async recordAnswerEvidence(
    mentionKey: string,
    rows: Array<{ chunkId: number; score: number; sourceUrl: string | null; product: string; status: string }>,
  ): Promise<void> {
    await this.pool.query("DELETE FROM knowledge_answer_evidence WHERE mention_key = $1", [mentionKey]);
    for (const row of rows) {
      await this.pool.query(
        `INSERT INTO knowledge_answer_evidence (mention_key, chunk_id, score, source_url, product, status)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [mentionKey, row.chunkId, row.score, row.sourceUrl, row.product, row.status],
      );
    }
  }

  async hybridSearch(opts: {
    query: string;
    queryEmbedding: number[];
    product?: string;
    status?: string;
    statuses?: readonly string[];
    audience?: string;
    confidentiality?: string;
    includePathPrefix?: string;
    excludePathPrefix?: string;
    historical: boolean;
    k: number;
    perSourceCap: number;
    /**
     * Adds up to this many passages after the ranked ones: the closest by
     * embedding that ranking left out, often another part of a listed document.
     */
    nearest?: number;
    /** Passages the caller already has. The next best ones take their place. */
    excludeChunkIds?: ReadonlySet<number>;
    explain?: boolean;
  }): Promise<RetrievalResult & { explain?: ExplainHit[] }> {
    const extra = extraTsquery(opts.query, this.retrieval.queryExpansion);
    type HitRow = {
      id: string;
      content: string;
      source_url: string | null;
      product: string;
      component: string;
      status: string;
      confidentiality: "public" | "excluded";
      version: string | null;
      source_id: string;
      kind: string;
      rank?: string;
      dist?: string;
      suspect: boolean;
    };
    // Excluded in SQL, so passages already seen do not use up the 50 candidates.
    const excluded = [...(opts.excludeChunkIds ?? [])];
    const [lexical, vector] = await Promise.all([
      this.pool.query<HitRow>(
        `SELECT c.id, c.content, d.source_url, s.product, s.component, s.status, s.confidentiality, d.version, s.id AS source_id, s.kind,
                ts_rank_cd(c.tsv, CASE WHEN $5 = '' THEN websearch_to_tsquery('english', $1)
                  ELSE websearch_to_tsquery('english', $1) || to_tsquery('english', $5) END)::text AS rank,
                COALESCE((c.metadata->>'suspect_injection')::boolean, FALSE) AS suspect
         FROM knowledge_chunks c
         JOIN knowledge_documents d ON d.id = c.document_id
         JOIN knowledge_sources s ON s.id = d.source_id
         WHERE c.tsv @@ (CASE WHEN $5 = '' THEN websearch_to_tsquery('english', $1)
                  ELSE websearch_to_tsquery('english', $1) || to_tsquery('english', $5) END)
           AND ($2::text IS NULL OR s.product = $2)
           AND ($3::text IS NULL OR s.status = $3)
           AND ($4::text IS NULL OR s.audience = $4)
           AND ($6::text IS NULL OR s.confidentiality = $6)
           AND (COALESCE(array_length($7::text[], 1), 0) = 0 OR s.status = ANY($7::text[]))
           AND ($8::text IS NULL OR d.path NOT LIKE $8 || '%')
           AND ($9::text IS NULL OR d.path LIKE $9 || '%')
           AND c.id <> ALL($10::bigint[])
         ORDER BY ts_rank_cd(c.tsv, CASE WHEN $5 = '' THEN websearch_to_tsquery('english', $1)
                  ELSE websearch_to_tsquery('english', $1) || to_tsquery('english', $5) END) DESC
         LIMIT 50`,
        [
          opts.query,
          opts.product ?? null,
          opts.status ?? null,
          opts.audience ?? null,
          extra,
          opts.confidentiality ?? null,
          opts.statuses ?? [],
          opts.excludePathPrefix ?? null,
          opts.includePathPrefix ?? null,
          excluded,
        ],
      ),
      this.pool.query<HitRow>(
        `SELECT c.id, c.content, d.source_url, s.product, s.component, s.status, s.confidentiality, d.version, s.id AS source_id, s.kind,
                (c.embedding <=> $1::vector)::text AS dist,
                COALESCE((c.metadata->>'suspect_injection')::boolean, FALSE) AS suspect
         FROM knowledge_chunks c
         JOIN knowledge_documents d ON d.id = c.document_id
         JOIN knowledge_sources s ON s.id = d.source_id
         WHERE c.embedding IS NOT NULL
           AND ($2::text IS NULL OR s.product = $2)
           AND ($3::text IS NULL OR s.status = $3)
           AND ($4::text IS NULL OR s.audience = $4)
           AND ($5::text IS NULL OR s.confidentiality = $5)
           AND (COALESCE(array_length($6::text[], 1), 0) = 0 OR s.status = ANY($6::text[]))
           AND ($7::text IS NULL OR d.path NOT LIKE $7 || '%')
           AND ($8::text IS NULL OR d.path LIKE $8 || '%')
           AND c.id <> ALL($9::bigint[])
         ORDER BY c.embedding <=> $1::vector
         LIMIT 50`,
        [
          toSqlVector(opts.queryEmbedding),
          opts.product ?? null,
          opts.status ?? null,
          opts.audience ?? null,
          opts.confidentiality ?? null,
          opts.statuses ?? [],
          opts.excludePathPrefix ?? null,
          opts.includePathPrefix ?? null,
          excluded,
        ],
      ),
    ]);

    const rrfK = this.retrieval.rrfK ?? 40;
    const lexicalWeight = this.retrieval.lexicalWeight ?? 1.2;
    const vectorWeight = this.retrieval.vectorWeight ?? 1.0;
    const scores = new Map<number, RankedChunk>();
    const lexicalRank = new Map<number, number>();
    const vectorRank = new Map<number, number>();
    const add = (row: HitRow, rank: number, channel: "lexical" | "vector") => {
      const id = Number(row.id);
      if (channel === "lexical") lexicalRank.set(id, rank);
      else vectorRank.set(id, rank);
      const prev = scores.get(id);
      const channelW = channel === "lexical" ? lexicalWeight : vectorWeight;
      const addend = (channelW / (rrfK + rank)) * (row.suspect ? SUSPECT_SCORE_FACTOR : 1);
      if (prev) {
        prev.rrf += addend;
      } else {
        scores.set(id, {
          id,
          content: row.content,
          source_url: row.source_url,
          product: row.product,
          component: row.component,
          status: row.status as SourceStatus,
          confidentiality: row.confidentiality,
          version: row.version,
          source_id: row.source_id,
          kind: row.kind as SourceKind,
          suspect: row.suspect,
          rrf: addend,
        });
      }
    };
    lexical.rows.forEach((row, i) => add(row, i + 1, "lexical"));
    vector.rows.forEach((row, i) => add(row, i + 1, "vector"));

    const weighted = [...scores.values()].map((row) => {
      const sw = statusWeight(row.status, opts.historical, this.retrieval);
      const kw = kindWeight(row.kind, this.retrieval);
      const pw = queryPathBoost(opts.query, row.source_url, this.retrieval.pathBoosts);
      return {
        ...row,
        score: row.rrf * sw * kw * pw,
        statusWeight: sw,
        kindWeight: kw,
      };
    });
    weighted.sort((a, b) => b.score - a.score);

    const capped: typeof weighted = [];
    const perDoc = new Map<string, number>();
    let siteCount = 0;
    let collectionCount = 0;
    for (const row of weighted) {
      const docKey = row.source_url ?? `${row.source_id}:${row.id}`;
      if ((perDoc.get(docKey) ?? 0) >= 1) continue;
      if (row.kind === "http-site" && siteCount >= opts.perSourceCap) continue;
      if (row.kind === "pubky-collection" && collectionCount >= 1) continue;
      perDoc.set(docKey, 1);
      if (row.kind === "http-site") siteCount += 1;
      if (row.kind === "pubky-collection") collectionCount += 1;
      capped.push(row);
    }
    const truncated = capped.length > opts.k;
    const top: Array<(typeof weighted)[number] & { nearest?: true }> = capped.slice(0, opts.k);
    if (opts.nearest && opts.nearest > 0) {
      const listed = new Set(top.map((row) => row.id));
      const byId = new Map(weighted.map((row) => [row.id, row]));
      const extra = vector.rows
        .map((row) => byId.get(Number(row.id))!)
        .filter((row) => !row.suspect && !listed.has(row.id))
        .slice(0, opts.nearest)
        .map((row) => ({ ...row, nearest: true as const }));
      top.push(...extra);
    }
    const result: RetrievalResult & { explain?: ExplainHit[] } = {
      chunks: top.map((c) => ({
        id: c.id,
        content: c.content,
        source_url: c.source_url,
        source_id: c.source_id,
        product: c.product,
        component: c.component,
        status: c.status,
        confidentiality: c.confidentiality,
        version: c.version,
        score: c.score,
        ...(c.nearest ? { nearest: c.nearest } : {}),
      })),
      truncated,
    };
    if (opts.explain) {
      const explainRows = capped.length ? capped : weighted;
      result.explain = explainRows.slice(0, 30).map((c, i) => ({
        rank: i + 1,
        id: c.id,
        source_url: c.source_url,
        source_id: c.source_id,
        kind: c.kind,
        status: c.status,
        lexicalRank: lexicalRank.get(c.id) ?? null,
        vectorRank: vectorRank.get(c.id) ?? null,
        rrf: c.rrf,
        statusWeight: c.statusWeight,
        kindWeight: c.kindWeight,
        score: c.score,
      }));
    }
    return result;
  }
}

interface RankedChunk {
  id: number;
  content: string;
  source_url: string | null;
  product: string;
  component: string;
  status: SourceStatus;
  confidentiality: "public" | "excluded";
  version: string | null;
  source_id: string;
  kind: SourceKind;
  suspect: boolean;
  rrf: number;
}

export interface ExplainHit {
  rank: number;
  id: number;
  source_url: string | null;
  source_id: string;
  kind: string;
  status: string;
  lexicalRank: number | null;
  vectorRank: number | null;
  rrf: number;
  statusWeight: number;
  kindWeight: number;
  score: number;
}

function statusWeight(status: SourceStatus, historical: boolean, cfg: RetrievalConfig): number {
  const current = cfg.statusWeightCurrent ?? DEFAULT_STATUS_WEIGHT_CURRENT;
  const hist = cfg.statusWeightHistorical ?? DEFAULT_STATUS_WEIGHT_HISTORICAL;
  return historical ? hist[status] : current[status];
}

/** Canonical git/HTTP docs outrank site crawls and opinion collections (same status). */
function kindWeight(kind: SourceKind, cfg: RetrievalConfig): number {
  const table = cfg.kindWeight ?? DEFAULT_KIND_WEIGHT;
  return table[kind] ?? 1;
}

function queryPathBoost(query: string, sourceUrl: string | null, rules: PathBoostRule[]): number {
  if (!sourceUrl) return 1;
  const q = query.toLowerCase();
  const leaf = decodeURIComponent(sourceUrl.split("?")[0]?.split("/").pop() ?? "").replace(/\.[a-z0-9]+$/, "");
  const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const qn = compact(q);
  const ln = compact(leaf);
  const GENERIC_LEAVES = new Set(["readme", "index", "license", "changelog"]);
  let b = 1;
  if (GENERIC_LEAVES.has(ln)) {
    const segs = sourceUrl
      .toLowerCase()
      .split("/")
      .filter((p) => p && p !== leaf.toLowerCase());
    if (segs.some((p) => p.length >= 4 && qn.includes(compact(p)))) b *= 1.75;
  } else if (ln.length >= 3 && qn.includes(ln)) b *= 1.9;
  else if (ln.length >= 8) {
    const pieces = leaf
      .split(/[-_.]+|(?=[A-Z][a-z])/)
      .map((p) => p.toLowerCase())
      .filter((p) => p.length >= 4);
    if (pieces.filter((p) => q.includes(p)).length >= 2) b *= 1.45;
  }
  for (const rule of rules) {
    if (rule.url.test(sourceUrl) && rule.queryAll.every((re) => re.test(q))) b *= rule.factor;
  }
  return b;
}

export function isHistoricalQuery(query: string, cues: RegExp = GENERIC_HISTORICAL_CUE): boolean {
  return cues.test(query);
}
