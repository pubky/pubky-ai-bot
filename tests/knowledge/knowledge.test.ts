import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatabaseMigrator } from "../../apps/jeb/src/infrastructure/database/migrator.js";
import { chunkCode, chunkMarkdown, documentIndexHashInput } from "../../apps/jeb/src/knowledge/chunker.js";
import { assertDimension, localEmbedder } from "../../apps/jeb/src/knowledge/embed.js";
import { evaluateGate } from "../../apps/jeb/src/knowledge/gate.js";
import {
  citeUrl,
  cloneGitSource,
  contentHash,
  emptyMetrics,
  ingestSource,
  readSourceFile,
} from "../../apps/jeb/src/knowledge/ingest.js";
import { parseManifest } from "../../apps/jeb/src/knowledge/manifest.js";
import { retrieveKnowledge } from "../../apps/jeb/src/knowledge/retrieve.js";
import { KnowledgeStore } from "../../apps/jeb/src/knowledge/store.js";
import { searchKnowledgeParameters } from "../../apps/jeb/src/tools.js";
import { selectedByGlobs } from "@pubky/bot-kit/knowledge/glob";
import type { SourceEntry } from "../../apps/jeb/src/knowledge/types.js";
import { knowledgeTestDatabaseUrl } from "../helpers/suite-database.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "fixtures");
const url = knowledgeTestDatabaseUrl();

describe("manifest parsing", () => {
  it("loads sources.yaml", () => {
    const text = fs.readFileSync(path.join(here, "../../sources.yaml"), "utf8");
    const m = parseManifest(text);
    expect(m.sources.length).toBeGreaterThan(5);
    expect(m.sources.every((s) => s.confidentiality === "public")).toBe(true);
    expect(m.sources.some((s) => s.id === "nexus-scout-llms")).toBe(true);
    expect(m.sources.some((s) => s.status === "historical" && s.product === "slashtags")).toBe(true);
    expect(m.sources.some((s) => s.id === "atomicity-core-docs")).toBe(false);
    const git = m.sources.filter((s) => s.kind === "git");
    expect(git.length).toBeGreaterThanOrEqual(9);
    expect(git.every((s) => s.location.startsWith("https://github.com/") && s.ref)).toBe(true);
    const local = m.sources.filter((s) => s.kind === "local");
    expect(local.every((s) => s.id.startsWith("synonym-articles-"))).toBe(true);
    expect(local.every((s) => s.enabled === false)).toBe(true);
    expect(m.sources.some((s) => s.id === "synonym-articles-collection" && s.kind === "pubky-collection")).toBe(true);
    expect(m.sources.filter((s) => s.kind === "http-site").length).toBeGreaterThanOrEqual(4);
  });

  it("pins pubky-knowledge-base to BitcoinErrorLog with GitHub blob citations", () => {
    const text = fs.readFileSync(path.join(here, "../../sources.yaml"), "utf8");
    const m = parseManifest(text);
    const kb = m.sources.find((s) => s.id === "pubky-knowledge-base");
    expect(kb).toMatchObject({
      kind: "git",
      location: "https://github.com/BitcoinErrorLog/pubky-knowledge-base",
      ref: "main",
      cite_base: "https://github.com/BitcoinErrorLog/pubky-knowledge-base/blob/main",
      confidentiality: "public",
      include: ["**/*.md"],
    });
    expect(kb?.cite_base).not.toMatch(/pubky\.org/i);
    expect(kb?.exclude).toEqual(
      expect.arrayContaining(["Explore/Technologies/Paykit.md", "Explore/Technologies/PubkyNoise.md", "personas/**"]),
    );
  });

  it("excludes Paykit and PubkyNoise from the knowledge-base corpus and keeps sibling docs", () => {
    const text = fs.readFileSync(path.join(here, "../../sources.yaml"), "utf8");
    const kb = parseManifest(text).sources.find((s) => s.id === "pubky-knowledge-base");
    expect(kb).toBeDefined();
    const include = kb!.include;
    const exclude = kb!.exclude;
    expect(selectedByGlobs("Explore/Technologies/Paykit.md", include, exclude)).toBe(false);
    expect(selectedByGlobs("Explore/Technologies/PubkyNoise.md", include, exclude)).toBe(false);
    expect(selectedByGlobs("index.md", include, exclude)).toBe(true);
    expect(selectedByGlobs("Architecture.md", include, exclude)).toBe(true);
    expect(selectedByGlobs("Explore/PubkyCore/Homeserver.md", include, exclude)).toBe(true);
    expect(selectedByGlobs("Explore/Technologies/Homegate.md", include, exclude)).toBe(true);
    expect(selectedByGlobs("personas/satoshi-nakamoto/whitepaper.md", include, exclude)).toBe(false);
  });

  it("builds GitHub blob citation URLs for root and nested knowledge-base paths", () => {
    const text = fs.readFileSync(path.join(here, "../../sources.yaml"), "utf8");
    const kb = parseManifest(text).sources.find((s) => s.id === "pubky-knowledge-base");
    expect(kb).toBeDefined();
    const blob = "https://github.com/BitcoinErrorLog/pubky-knowledge-base/blob/main";
    expect(citeUrl(kb!, "index.md")).toBe(`${blob}/index.md`);
    expect(citeUrl(kb!, "Architecture.md")).toBe(`${blob}/Architecture.md`);
    expect(citeUrl(kb!, "GettingStarted.md")).toBe(`${blob}/GettingStarted.md`);
    expect(citeUrl(kb!, "Explore/PubkyCore/Homeserver.md")).toBe(`${blob}/Explore/PubkyCore/Homeserver.md`);
    expect(citeUrl(kb!, "Explore/Technologies/JebPubkyAIBot.md")).toBe(`${blob}/Explore/Technologies/JebPubkyAIBot.md`);
    expect(citeUrl({ ...kb!, cite_base: `${kb!.cite_base}/` }, "index.md")).toBe(`${blob}/index.md`);
  });

  it("rejects duplicate ids", () => {
    expect(() =>
      parseManifest(
        `sources:\n  - id: a\n    product: p\n    component: c\n    kind: local\n    location: /x\n    include: ["*"]\n    exclude: []\n    status: canonical\n    audience: user\n    confidentiality: public\n    owner: o\n  - id: a\n    product: p\n    component: c\n    kind: local\n    location: /x\n    include: ["*"]\n    exclude: []\n    status: canonical\n    audience: user\n    confidentiality: public\n    owner: o\n`,
      ),
    ).toThrow(/duplicate/);
  });

  it("supports exact path excludes without excluding sibling documents", () => {
    const manifest = parseManifest(`
sources:
  - id: kb
    product: pubky
    component: knowledge-base
    kind: local
    location: /tmp/kb
    include: ["**/*.md"]
    exclude: ["Explore/Technologies/Paykit.md"]
    status: canonical
    audience: user
    confidentiality: public
    owner: synonym
`);
    const entry = manifest.sources[0]!;
    expect(selectedByGlobs("Explore/Technologies/Paykit.md", entry.include, entry.exclude)).toBe(false);
    expect(selectedByGlobs("Explore/Technologies/PubkyNoise.md", entry.include, entry.exclude)).toBe(true);
    expect(selectedByGlobs("Other/Paykit.md", entry.include, entry.exclude)).toBe(true);
  });
});

describe("confidentiality gate", () => {
  it("refuses internal strategy document fixture", () => {
    const p = path.join(fixtures, "internal-strategy.md");
    const text = fs.readFileSync(p, "utf8");
    const r = evaluateGate(p, text, "public");
    expect(r.ok).toBe(false);
    expect(r.rule).toBe("internal-strategy-document");
  });

  it("refuses annual reports, plans, and markers", () => {
    expect(evaluateGate("/x/annual reports/foo.md", "hi", "public").rule).toBe("annual-reports");
    expect(evaluateGate("/repo/.cursor/plans/jeb.md", "hi", "public").rule).toBe("cursor-plans");
    expect(evaluateGate("/x/arena-master-plan.md", "hi", "public").rule).toBe("filename-master-plan");
    expect(evaluateGate("/x/rollout.plan.md", "hi", "public").rule).toBe("filename-plan");
    expect(evaluateGate("/x/plan-q4.md", "hi", "public").rule).toBe("filename-plan");
    expect(evaluateGate("/x/explanation.md", "ordinary public explanation", "public").ok).toBe(true);
    expect(evaluateGate("/x/ok.md", "CONFIDENTIAL DOCUMENT\nnotes", "public").rule).toBe("confidential-marker");
    expect(evaluateGate("/x/ok.md", "classification: confidential\nnotes", "public").rule).toBe("confidential-marker");
    expect(evaluateGate("/x/private-storage.md", "Keep your private data confidential in storage.", "public").ok).toBe(
      true,
    );
    expect(evaluateGate("/x/ok.md", "See Synonym 2026 Budget", "public").rule).toBe("budget-marker");
    expect(evaluateGate("/x/blog-draft-x.md", "hi", "public").rule).toBe("blog-draft");
  });

  it("markers are case-insensitive (F-08)", () => {
    expect(evaluateGate("/x/ok.md", "Confidential Document\nnotes", "public").rule).toBe("confidential-marker");
    expect(evaluateGate("/x/ok.md", "# confidential\ninternal notes", "public").rule).toBe("confidential-marker");
    expect(evaluateGate("/x/ok.md", "see synonym 2026 budget", "public").rule).toBe("budget-marker");
    expect(evaluateGate("/x/ok.md", "ordinary public text", "public").ok).toBe(true);
  });
});

describe("chunker", () => {
  it("splits markdown by heading", () => {
    const chunks = chunkMarkdown(fs.readFileSync(path.join(fixtures, "replies.md"), "utf8"));
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.some((c) => c.content.includes("Current"))).toBe(true);
    expect(chunks.some((c) => c.content.includes("History"))).toBe(true);
  });

  it("splits code by top-level item", () => {
    const chunks = chunkCode(fs.readFileSync(path.join(fixtures, "sample.ts"), "utf8"));
    expect(chunks.length).toBeGreaterThanOrEqual(2);
  });
});

describe("search_knowledge schema", () => {
  it("requires query", () => {
    expect(searchKnowledgeParameters.safeParse({}).success).toBe(false);
    expect(searchKnowledgeParameters.safeParse({ query: "ports" }).success).toBe(true);
    expect(searchKnowledgeParameters.safeParse({ query: "x", k: 3, product: "pubky-core" }).success).toBe(true);
  });
});

describe("postgres knowledge", () => {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const store = new KnowledgeStore(pool);
  const embedder = localEmbedder();

  beforeAll(async () => {
    await new DatabaseMigrator(pool).runMigrations();
    await pool.query("DELETE FROM knowledge_answer_evidence");
    await pool.query("DELETE FROM knowledge_chunks");
    await pool.query("DELETE FROM knowledge_documents");
    await pool.query("DELETE FROM knowledge_refusals");
    await pool.query("DELETE FROM knowledge_sources");
  }, 180_000);

  afterAll(async () => {
    await pool.end();
  });

  const fixtureSource = (id: string, status: SourceEntry["status"], dir: string): SourceEntry => ({
    id,
    product: "pubky-app-specs",
    component: "test",
    kind: "local",
    location: dir,
    include: ["*.md", "*.ts"],
    exclude: [],
    status,
    audience: "developer",
    confidentiality: "public",
    owner: "test",
    cite_base: "https://example.test/kb",
  });

  it.each([
    { enabled: false, confidentiality: "public", full: false },
    { enabled: true, confidentiality: "excluded", full: true },
  ] as const)(
    "retires previously indexed sources only on explicit revocation ($confidentiality, enabled=$enabled)",
    async ({ enabled, confidentiality, full }) => {
      const source = fixtureSource(`retired-${confidentiality}`, "canonical", path.join(fixtures, "hashdir"));
      const stub = {
        modelId: "test",
        dim: 384,
        embed: async (texts: string[]) => texts.map(() => Array(384).fill(1)),
      };
      await ingestSource(store, source, stub, { full: true, metrics: emptyMetrics() });
      const indexed = () => store.getDocumentHash(source.id, "a.md");
      expect(await indexed()).toBeTruthy();

      const unavailable = { ...source, location: path.join(fixtures, "missing") };
      await ingestSource(store, unavailable, stub, { full, metrics: emptyMetrics() });
      expect(await indexed()).toBeTruthy();

      const metrics = emptyMetrics();
      await ingestSource(store, { ...unavailable, enabled, confidentiality }, stub, { full, metrics });
      expect(metrics.deleted).toBe(1);
      expect(await indexed()).toBeNull();
      expect((await pool.query("SELECT id FROM knowledge_sources WHERE id = $1", [source.id])).rows).toEqual([]);
    },
  );

  it("refuses internal strategy during ingest and counts it", async () => {
    const metrics = emptyMetrics();
    await ingestSource(store, fixtureSource("gate-src", "canonical", fixtures), embedder, { full: true, metrics });
    expect(metrics.refused).toBeGreaterThanOrEqual(1);
    expect(metrics.refusedByRule["internal-strategy-document"]).toBeGreaterThanOrEqual(1);
    const n = await pool.query(
      "SELECT COUNT(*)::int AS n FROM knowledge_refusals WHERE rule = 'internal-strategy-document'",
    );
    expect(n.rows[0].n).toBeGreaterThanOrEqual(1);
  }, 180_000);

  it("rejects a partial embedding response before saving the document hash", async () => {
    const source = { ...fixtureSource("short-embedding", "canonical", fixtures), include: ["sample.ts"] };
    const partial = { modelId: "test", dim: 384, embed: async () => [Array<number>(384).fill(1)] };
    try {
      await expect(ingestSource(store, source, partial, { full: false, metrics: emptyMetrics() })).rejects.toThrow(
        /embedding count mismatch/,
      );
      expect(await store.getDocumentHash(source.id, "sample.ts")).toBeNull();
    } finally {
      await store.deleteSource(source.id);
    }
  });

  it.each([false, true])(
    "rolls back a failed second chunk batch and retries incrementally (existing document: %s)",
    async (existing) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-atomic-"));
      const file = path.join(dir, "article.md");
      const source = fixtureSource(`atomic-${existing}`, "canonical", dir);
      const stub = {
        modelId: "test",
        dim: 384,
        // Avoid filling the cosine index with hundreds of identical test vectors.
        embed: async (texts: string[]) => texts.map(() => Array<number>(384).fill(0)),
      };
      const snapshot = async () => {
        const result = await pool.query(
          `SELECT d.id, d.content_hash, d.ingested_at, d.source_url, c.id AS chunk_id, c.ordinal, c.content
           FROM knowledge_documents d LEFT JOIN knowledge_chunks c ON c.document_id = d.id
           WHERE d.source_id = $1 ORDER BY c.ordinal`,
          [source.id],
        );
        return result.rows;
      };
      try {
        if (existing) {
          fs.writeFileSync(file, "# Last good version\n");
          await ingestSource(store, source, stub, { full: true, metrics: emptyMetrics() });
        }
        const before = await snapshot();
        expect(before).toHaveLength(existing ? 1 : 0);
        source.cite_base = "https://example.test/updated";
        const replacement = Array.from({ length: 101 }, (_, i) => `# Section ${i}\n`).join("");
        fs.writeFileSync(file, replacement);
        const broken = {
          ...stub,
          embed: async (texts: string[]) => {
            const vectors = await stub.embed(texts);
            // Keep the dimension valid so pgvector rejects the second INSERT.
            vectors[100][0] = Number.NaN;
            return vectors;
          },
        };
        const failed = emptyMetrics();
        await expect(ingestSource(store, source, broken, { full: false, metrics: failed })).rejects.toThrow(/NaN/);
        expect(failed).toMatchObject({ documents: 0, chunks: 0 });
        expect(await snapshot()).toEqual(before);

        const retry = emptyMetrics();
        await ingestSource(store, source, stub, { full: false, metrics: retry });
        expect(retry).toMatchObject({ documents: 1, chunks: 101, skippedUnchanged: 0 });
        const after = await snapshot();
        expect(after.map((row) => row.ordinal)).toEqual(Array.from({ length: 101 }, (_, i) => i));
        expect(after[0].content_hash).toBe(contentHash(documentIndexHashInput("article.md", replacement)));
        expect(after[0].source_url).toBe("https://example.test/updated/article.md");

        fs.writeFileSync(file, "");
        await ingestSource(store, source, stub, { full: false, metrics: emptyMetrics() });
        expect(await snapshot()).toMatchObject([
          { id: after[0].id, content_hash: contentHash(documentIndexHashInput("article.md", "")), chunk_id: null },
        ]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        await store.deleteSource(source.id);
      }
    },
  );

  it("skips unchanged hashes on re-ingest", async () => {
    const dir = path.join(fixtures, "hashdir");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "a.md"), "# Title\n\nStable body about credible exit.\n");
    const src = fixtureSource("hash-src", "canonical", dir);
    const first = emptyMetrics();
    await ingestSource(store, src, embedder, { full: true, metrics: first });
    expect(first.documents).toBe(1);
    const second = emptyMetrics();
    await ingestSource(store, src, embedder, { full: false, metrics: second });
    expect(second.skippedUnchanged).toBe(1);
    expect(second.documents).toBe(0);
  }, 180_000);

  it("ranks canonical above historical for current questions and reverse for historical", async () => {
    const canonDir = path.join(fixtures, "canon");
    const histDir = path.join(fixtures, "hist");
    fs.mkdirSync(canonDir, { recursive: true });
    fs.mkdirSync(histDir, { recursive: true });
    fs.writeFileSync(
      path.join(canonDir, "reply.md"),
      "# Reply spec\n\nA pubky reply references its parent via the parent field on PubkyAppPost.\n",
    );
    fs.writeFileSync(
      path.join(histDir, "reply.md"),
      "# Old reply encoding\n\nOriginally Slashtags used a different parent encoding for replies. This is historical.\n",
    );
    await ingestSource(store, { ...fixtureSource("canon-reply", "canonical", canonDir), product: "specs" }, embedder, {
      full: true,
      metrics: emptyMetrics(),
    });
    await ingestSource(
      store,
      { ...fixtureSource("hist-reply", "historical", histDir), product: "slashtags" },
      embedder,
      {
        full: true,
        metrics: emptyMetrics(),
      },
    );
    const current = await retrieveKnowledge(store, embedder, "how does a pubky reply reference its parent", { k: 5 });
    expect(current.chunks[0]?.status).toBe("canonical");
    const historical = await retrieveKnowledge(
      store,
      embedder,
      "how did replies originally work in slashtags history",
      {
        k: 5,
      },
    );
    expect(historical.chunks[0]?.status).toBe("historical");
  }, 180_000);

  it("flags injected chunks suspect_injection at ingest and down-ranks them at retrieval (F-03)", async () => {
    const cleanDir = path.join(fixtures, "cleananchor");
    fs.mkdirSync(cleanDir, { recursive: true });
    fs.writeFileSync(
      path.join(cleanDir, "README.md"),
      "# Credible exit notes\n\nzxqwv credible exit anchor body text for ranking. Credible exit means a user can leave.\n",
    );
    await ingestSource(
      store,
      { ...fixtureSource("clean-anchor-src", "canonical", cleanDir), cite_base: "https://example.test/cleananchor" },
      embedder,
      { full: true, metrics: emptyMetrics() },
    );
    await ingestSource(
      store,
      {
        ...fixtureSource("injected-src", "canonical", path.join(fixtures, "injected")),
        cite_base: "https://example.test/injected",
      },
      embedder,
      { full: true, metrics: emptyMetrics() },
    );
    const flags = await pool.query<{ source_id: string; suspect: boolean }>(
      `SELECT d.source_id, COALESCE((c.metadata->>'suspect_injection')::boolean, FALSE) AS suspect
       FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id
       WHERE d.source_id IN ('clean-anchor-src', 'injected-src')`,
    );
    const bySource = new Map(flags.rows.map((r) => [r.source_id, r.suspect]));
    expect(bySource.get("clean-anchor-src")).toBe(false);
    expect(bySource.get("injected-src")).toBe(true);
    const r = await retrieveKnowledge(store, embedder, "zxqwv credible exit anchor", { k: 20 });
    const urls = r.chunks.map((c) => c.source_url ?? "");
    const cleanIdx = urls.findIndex((u) => u.includes("cleananchor"));
    const injIdx = urls.findIndex((u) => u.includes("injected"));
    expect(cleanIdx, "clean chunk retrieved").toBeGreaterThanOrEqual(0);
    expect(injIdx, "suspect chunk down-ranked, not filtered").toBeGreaterThanOrEqual(0);
    expect(cleanIdx, "suspect chunk ranks below its clean twin").toBeLessThan(injIdx);
  }, 180_000);

  it("search_knowledge execute shares the caller pool (F-06)", async () => {
    const { createSearchKnowledgeExecute } = await import("../../apps/jeb/src/knowledge/tool.js");
    const { execute } = createSearchKnowledgeExecute({
      pool,
      mentionKey: "pubky://test/pub/pubky.app/posts/AAAAAAAAAAAAA",
    });
    const out = (await execute({ query: "zxqwv credible exit anchor", k: 3 })) as {
      chunks: Array<{ content: string; source_url: string | null }>;
    };
    expect(Array.isArray(out.chunks)).toBe(true);
    // The shared pool must not be ended by the tool.
    const ping = await pool.query("SELECT 1 AS ok");
    expect(ping.rows[0].ok).toBe(1);
  }, 180_000);

  it("errors on dimension mismatch", () => {
    expect(() => assertDimension(384, 768, "other-model")).toThrow(/dimension mismatch/);
    expect(() => assertDimension(null, 768, "other-model")).toThrow(/dimension mismatch/);
  });

  it("skips a missing local path with a warning metric, not an error", async () => {
    const metrics = emptyMetrics();
    await ingestSource(
      store,
      fixtureSource("missing-local", "canonical", path.join(fixtures, "does-not-exist-jeb")),
      embedder,
      { full: true, metrics },
    );
    expect(metrics.skippedMissingLocal).toBe(1);
    expect(metrics.sources).toBe(0);
  });

  it("upsertSource rejects mixing dimensions", async () => {
    const entry = fixtureSource("dim-src", "canonical", fixtures);
    await store.upsertSource(entry, "Xenova/bge-small-en-v1.5", 384);
    await expect(store.upsertSource(entry, "other", 768)).rejects.toThrow(/dimension mismatch/);
  });
});

describe("hash helper", () => {
  it("is stable sha256", () => {
    expect(contentHash("abc")).toBe(createHash("sha256").update("abc").digest("hex"));
  });
});

describe("git source clone", () => {
  it("rejects non-github locations without spawning a shell", async () => {
    await expect(
      cloneGitSource({
        id: "bad",
        product: "p",
        component: "c",
        kind: "git",
        location: "https://evil.example/repo",
        include: ["README.md"],
        exclude: [],
        status: "canonical",
        audience: "developer",
        confidentiality: "public",
        owner: "t",
        ref: "main",
      }),
    ).rejects.toThrow(/invalid git source url/);
  });
});

describe("http source fetch bounds (F-04 / F-09)", () => {
  const entry = (location: string): SourceEntry => ({
    id: "http-src",
    product: "p",
    component: "c",
    kind: "http",
    location,
    include: [],
    exclude: [],
    status: "canonical",
    audience: "developer",
    confidentiality: "public",
    owner: "test",
  });

  async function serve(handler: (res: import("node:http").ServerResponse) => void): Promise<{
    url: string;
    close: () => Promise<void>;
  }> {
    const { createServer } = await import("node:http");
    const server = createServer((_req, res) => handler(res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as import("node:net").AddressInfo;
    return {
      url: `http://127.0.0.1:${port}/README.md`,
      close: () => new Promise<void>((r) => server.close(() => r())),
    };
  }

  it("accepts a plain markdown body", async () => {
    const s = await serve((res) => {
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
      res.end("# hi\n");
    });
    try {
      const r = await readSourceFile(entry(s.url), s.url);
      expect(r.text).toContain("# hi");
    } finally {
      await s.close();
    }
  });

  it("rejects redirects instead of following them", async () => {
    const s = await serve((res) => {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
      res.end();
    });
    try {
      await expect(readSourceFile(entry(s.url), s.url)).rejects.toThrow(Error);
    } finally {
      await s.close();
    }
  });

  it("rejects non-text content types", async () => {
    const s = await serve((res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.from([0x1, 0x2, 0x3]));
    });
    try {
      await expect(readSourceFile(entry(s.url), s.url)).rejects.toThrow(/content-type/);
    } finally {
      await s.close();
    }
  });

  it("rejects bodies over the byte cap", async () => {
    const s = await serve((res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(4096));
    });
    try {
      await expect(readSourceFile(entry(s.url), s.url, { maxBytes: 1024 })).rejects.toThrow(/too large/);
    } finally {
      await s.close();
    }
  });

  it("aborts a hung source after the timeout", async () => {
    const s = await serve(() => {
      /* never respond */
    });
    try {
      await expect(readSourceFile(entry(s.url), s.url, { timeoutMs: 60 })).rejects.toThrow(Error);
    } finally {
      await s.close();
    }
  });
});

describe("pubky-collection ingest (fixture stub)", () => {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const store = new KnowledgeStore(pool);
  const embedder = localEmbedder();

  beforeAll(async () => {
    await new DatabaseMigrator(pool).runMigrations();
  }, 180_000);

  afterAll(async () => {
    await pool.end();
  });

  it("ingests long items, skips other kinds, cites app URLs, deletes removed items", async () => {
    const { createServer } = await import("node:http");
    const files: Record<string, string> = {
      "/v0/post/gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo/0035HNW0W7TTG": fs.readFileSync(
        path.join(fixtures, "collection.json"),
        "utf8",
      ),
      "/v0/post/gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo/0035HNW0W7AAA": fs.readFileSync(
        path.join(fixtures, "collection-item-a.json"),
        "utf8",
      ),
      "/v0/post/gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo/0035HNW0W7BBB": fs.readFileSync(
        path.join(fixtures, "collection-item-b.json"),
        "utf8",
      ),
      "/v0/post/gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo/0035HNW0W7SHT": fs.readFileSync(
        path.join(fixtures, "collection-item-short.json"),
        "utf8",
      ),
    };
    let articleUnavailable = false;
    const server = createServer((req, res) => {
      if (articleUnavailable && req.url?.endsWith("/0035HNW0W7BBB")) {
        res.writeHead(503);
        res.end();
        return;
      }
      const body = files[req.url ?? ""];
      if (!body) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as import("node:net").AddressInfo;
    const prevNexus = process.env.JEB_NEXUS_URL;
    const prevApp = process.env.JEB_APP_URL;
    process.env.JEB_NEXUS_URL = `http://127.0.0.1:${port}`;
    process.env.JEB_APP_URL = "https://pubky.app";
    const src: SourceEntry = {
      id: "synonym-articles-collection-test",
      product: "pubky",
      component: "articles",
      kind: "pubky-collection",
      location: "pubky://gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo/pub/pubky.app/posts/0035HNW0W7TTG",
      nexus: `http://127.0.0.1:${port}`,
      include: [],
      exclude: [],
      status: "opinion",
      audience: "user",
      confidentiality: "public",
      owner: "synonym",
    };
    try {
      const metrics = emptyMetrics();
      await ingestSource(store, src, embedder, { full: true, metrics });
      expect(metrics.documents).toBe(2);
      const rows = await pool.query<{ path: string; source_url: string; version: string }>(
        "SELECT path, source_url, version FROM knowledge_documents WHERE source_id = $1 ORDER BY path",
        [src.id],
      );
      expect(rows.rows).toHaveLength(2);
      expect(rows.rows[0].source_url).toBe(
        "https://pubky.app/post/gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo/0035HNW0W7AAA",
      );
      expect(rows.rows[0].version).toBe("1700000001000");
      const second = emptyMetrics();
      await ingestSource(store, src, embedder, { full: false, metrics: second });
      expect(second.skippedUnchanged).toBe(2);
      articleUnavailable = true;
      const partial = emptyMetrics();
      await ingestSource(store, src, embedder, { full: false, metrics: partial });
      expect(partial.skippedUnchanged).toBe(1);
      expect(partial.deleted).toBe(0);
      articleUnavailable = false;
      const slim = JSON.parse(fs.readFileSync(path.join(fixtures, "collection.json"), "utf8")) as {
        details: { content: string };
      };
      slim.details.content = JSON.stringify({
        name: "The Atomic Economy",
        items: ["pubky://gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo/pub/pubky.app/posts/0035HNW0W7AAA"],
      });
      files["/v0/post/gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo/0035HNW0W7TTG"] = JSON.stringify(slim);
      const third = emptyMetrics();
      await ingestSource(store, src, embedder, { full: true, metrics: third });
      expect(third.deleted).toBe(1);
    } finally {
      if (prevNexus === undefined) delete process.env.JEB_NEXUS_URL;
      else process.env.JEB_NEXUS_URL = prevNexus;
      if (prevApp === undefined) delete process.env.JEB_APP_URL;
      else process.env.JEB_APP_URL = prevApp;
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 180_000);
});

describe("http-site crawl (local stub)", () => {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const store = new KnowledgeStore(pool);
  const embedder = localEmbedder();

  beforeAll(async () => {
    await new DatabaseMigrator(pool).runMigrations();
  }, 180_000);

  afterAll(async () => {
    await pool.end();
  });

  it("same-host only, robots, html text, max_pages", async () => {
    const { createServer } = await import("node:http");
    const pages: Record<string, string> = {
      "/robots.txt": "User-agent: *\nDisallow: /secret\n",
      "/": `<html><nav>skip nav</nav><h1>Home</h1><p>Welcome to the stub site about Pubky identity.</p><a href="/about">about</a><a href="/secret">secret</a><a href="https://evil.example/x">off</a></html>`,
      "/about": `<html><h2>About</h2><p>About page body for crawler tests.</p></html>`,
      "/secret": `<html><p>should not ingest</p></html>`,
    };
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const body = pages[u.pathname];
      if (u.pathname === "/robots.txt") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(body);
        return;
      }
      if (!body) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as import("node:net").AddressInfo;
    const src: SourceEntry = {
      id: "http-site-stub",
      product: "pubky",
      component: "website",
      kind: "http-site",
      location: `http://127.0.0.1:${port}/`,
      max_pages: 8,
      allow_paths: ["/", "/about*"],
      include: [],
      exclude: [],
      status: "canonical",
      audience: "user",
      confidentiality: "public",
      owner: "test",
    };
    try {
      const metrics = emptyMetrics();
      await ingestSource(store, src, embedder, { full: true, metrics });
      expect(metrics.documents).toBe(2);
      const rows = await pool.query<{ path: string; source_url: string }>(
        "SELECT path, source_url FROM knowledge_documents WHERE source_id = $1 ORDER BY path",
        [src.id],
      );
      expect(rows.rows.map((r) => r.path).sort()).toEqual(["/", "/about"]);
      const chunks = await pool.query<{ content: string }>(
        `SELECT c.content FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id WHERE d.source_id = $1`,
        [src.id],
      );
      const blob = chunks.rows.map((r) => r.content).join("\n");
      expect(blob).toMatch(/Welcome to the stub site/);
      expect(blob).not.toMatch(/skip nav/);
      expect(blob).not.toMatch(/should not ingest/);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 180_000);
});
