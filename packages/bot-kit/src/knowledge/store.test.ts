import { describe, expect, it } from "vitest";
import { KnowledgeStore } from "./store.js";

const corpus = [
  ["public-user-canonical", "canonical", "public"],
  ["public-developer-released", "released", "public"],
  ["public-developer-proposal", "proposal", "public"],
  ["internal-user-canonical", "canonical", "excluded"],
  ["public-user-opinion", "opinion", "public"],
] as const;

describe("knowledge visibility SQL gate", () => {
  it("returns only public canonical and released sources", async () => {
    const queries: Array<{ text: string; params: unknown[] }> = [];
    const pool = {
      query: async (text: string, params: unknown[] = []) => {
        queries.push({ text, params });
        const confidentialityFilter = params.find((value) => value === "public");
        const statusesFilter = params.find((value) => Array.isArray(value)) as string[] | undefined;
        const allowed = corpus.filter(
          ([, status, confidentiality]) =>
            confidentiality === confidentialityFilter && Boolean(statusesFilter?.includes(status)),
        );
        return {
          rows: allowed.map(([source_id, status, confidentiality], index) => ({
            id: String(index + 1),
            content: source_id,
            source_url: `https://example.com/${source_id}`,
            source_id,
            product: "pubky",
            component: "knowledge",
            status,
            confidentiality,
            version: "test",
            kind: "http",
            rank: "1",
            dist: "0",
            suspect: false,
          })),
        };
      },
    } as never;

    const result = await new KnowledgeStore(pool).hybridSearch({
      query: "pubky",
      queryEmbedding: [0],
      confidentiality: "public",
      statuses: ["canonical", "released"],
      historical: false,
      k: 6,
      perSourceCap: 2,
    });

    expect(result.chunks.map((chunk) => chunk.source_id)).toEqual([
      "public-user-canonical",
      "public-developer-released",
    ]);
    expect(queries).toHaveLength(2);
    for (const { text, params } of queries) {
      expect(text).toContain("s.confidentiality");
      expect(text).toContain("s.status = ANY");
      expect(params).toContain("public");
      expect(params).toContainEqual(["canonical", "released"]);
    }
  });

  it("binds the global persona-path exclusion in both retrieval channels", async () => {
    const queries: Array<{ text: string; params: unknown[] }> = [];
    const pool = {
      query: async (text: string, params: unknown[] = []) => {
        queries.push({ text, params });
        return { rows: [] };
      },
    } as never;
    const store = new KnowledgeStore(pool);
    await store.hybridSearch({
      query: "history",
      queryEmbedding: [0],
      excludePathPrefix: "personas/",
      historical: false,
      k: 5,
      perSourceCap: 2,
    });
    expect(queries).toHaveLength(2);
    for (const { text, params } of queries) {
      expect(text).toContain("d.path NOT LIKE");
      expect(params).toContain("personas/");
    }
  });

  it("binds one persona path inclusion in both retrieval channels", async () => {
    const queries: Array<{ text: string; params: unknown[] }> = [];
    const pool = {
      query: async (text: string, params: unknown[] = []) => {
        queries.push({ text, params });
        return { rows: [] };
      },
    } as never;
    await new KnowledgeStore(pool).hybridSearch({
      query: "history",
      queryEmbedding: [0],
      includePathPrefix: "personas/satoshi-nakamoto/",
      historical: false,
      k: 5,
      perSourceCap: 2,
    });
    expect(queries).toHaveLength(2);
    for (const { text, params } of queries) {
      expect(text).toContain("d.path LIKE");
      expect(params).toContain("personas/satoshi-nakamoto/");
    }
  });
});

describe("passages beyond the ranked documents", () => {
  const row = (id: number, doc: string, suspect = false) => ({
    id: String(id),
    content: `passage ${id}`,
    source_url: `https://example.com/${doc}`,
    source_id: doc,
    product: "pubky",
    component: "docs",
    status: "canonical",
    confidentiality: "public",
    version: "1",
    kind: "git",
    suspect,
  });
  // Lexical search prefers passage 1 of doc "a"; by embedding, 2 to 5 are closer.
  const lexical = [row(1, "a"), row(6, "b")];
  const vector = [row(2, "a"), row(3, "a", true), row(4, "a"), row(5, "c"), row(1, "a")];
  // The excluded ids are the last parameter of both queries.
  const pool = {
    query: async (text: string, params: unknown[]) => {
      const excluded = params.at(-1) as number[];
      const rows = text.includes("ts_rank_cd") ? lexical : vector;
      return { rows: rows.filter((r) => !excluded.includes(Number(r.id))) };
    },
  } as never;
  const search = async (extra: { nearest?: number; excludeChunkIds?: ReadonlySet<number>; k?: number }) => {
    const result = await new KnowledgeStore(pool).hybridSearch({
      query: "q",
      queryEmbedding: [0],
      historical: false,
      k: 2,
      perSourceCap: 2,
      ...extra,
    });
    return result.chunks.map((chunk) => chunk.id);
  };

  it("returns one passage per document unless the nearest ones are asked for", async () => {
    const ranked = await search({});
    expect(ranked).toEqual([1, 6]);
    expect(await search({ nearest: 2 })).toEqual([...ranked, 2, 4]);
  });

  it("adds nothing for a zero or negative count", async () => {
    expect(await search({ nearest: 0 })).toEqual([1, 6]);
    expect(await search({ nearest: -1 })).toEqual([1, 6]);
  });

  it("never adds a passage flagged as a suspected injection", async () => {
    expect(await search({ nearest: 10 })).toEqual([1, 6, 2, 4, 5]);
  });

  it("replaces passages the caller already has", async () => {
    expect(await search({ excludeChunkIds: new Set([1]), nearest: 1 })).toEqual([6, 2, 4]);
    expect(await search({ excludeChunkIds: new Set([1, 2, 3, 4, 5, 6]), nearest: 2 })).toEqual([]);
  });
});
