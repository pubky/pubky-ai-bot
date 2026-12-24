import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseMigrator } from "../../apps/jeb/src/infrastructure/database/migrator.js";
import { chunkCode, chunkMarkdown, documentIndexHashInput } from "../../apps/jeb/src/knowledge/chunker.js";
import { assertDimension, localEmbedder, type Embedder } from "../../apps/jeb/src/knowledge/embed.js";
import { evaluateGate } from "../../apps/jeb/src/knowledge/gate.js";
import { crawlHttpSite } from "../../apps/jeb/src/knowledge/http-site.js";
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
import { INGEST_INCOMPLETE_EXIT_CODE, runKnowledgeIngest } from "../../apps/jeb/src/knowledge/run-ingest.js";
import { KnowledgeStore } from "../../apps/jeb/src/knowledge/store.js";
import { searchKnowledgeParameters } from "../../apps/jeb/src/tools.js";
import { selectedByGlobs } from "@pubky/bot-kit/knowledge/glob";
import { ingestSource as kitIngestSource, SourceUnavailableError } from "@pubky/bot-kit/knowledge/ingest";
import { log } from "@pubky/bot-kit/log";
import type { SourceEntry } from "../../apps/jeb/src/knowledge/types.js";
import { knowledgeTestDatabaseUrl } from "../helpers/suite-database.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "fixtures");
const url = knowledgeTestDatabaseUrl();
// Zero vectors avoid filling the cosine index with hundreds of identical test vectors.
const zeroEmbedder: Embedder = {
  modelId: "test",
  dim: 384,
  embed: async (texts) => texts.map(() => Array<number>(384).fill(0)),
};

/** Records every log call of the ingester until the test restores its mocks. */
function captureLogs() {
  const spies = (["debug", "info", "warn", "error"] as const).map((level) => vi.spyOn(log, level));
  return () =>
    inspect(
      spies.map((spy) => spy.mock.calls),
      { depth: 8 },
    );
}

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

  it("excludes outdated and fork-specific pages from the knowledge-base corpus and keeps sibling docs", () => {
    const text = fs.readFileSync(path.join(here, "../../sources.yaml"), "utf8");
    const kb = parseManifest(text).sources.find((s) => s.id === "pubky-knowledge-base");
    expect(kb).toBeDefined();
    const include = kb!.include;
    const exclude = kb!.exclude;
    expect(selectedByGlobs("Explore/Technologies/Paykit.md", include, exclude)).toBe(false);
    expect(selectedByGlobs("Explore/Technologies/PubkyNoise.md", include, exclude)).toBe(false);
    expect(selectedByGlobs("index.md", include, exclude)).toBe(true);
    expect(selectedByGlobs("Architecture.md", include, exclude)).toBe(true);
    expect(selectedByGlobs("Explore/PubkyCore/Homeserver.md", include, exclude)).toBe(false);
    expect(selectedByGlobs("Explore/PubkyCore/SecurityModel.md", include, exclude)).toBe(true);
    expect(selectedByGlobs("Explore/Technologies/Homegate.md", include, exclude)).toBe(true);
    expect(selectedByGlobs("personas/satoshi-nakamoto/whitepaper.md", include, exclude)).toBe(false);
  });

  it("keeps drawing files out of the Nexus docs", () => {
    const text = fs.readFileSync(path.join(here, "../../sources.yaml"), "utf8");
    const nexus = parseManifest(text).sources.find((s) => s.id === "pubky-nexus-docs")!;
    expect(selectedByGlobs("docs/files/pubky-nexus.tldr", nexus.include, nexus.exclude)).toBe(false);
    expect(selectedByGlobs("docs/guides/versioning.md", nexus.include, nexus.exclude)).toBe(true);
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

  it("keeps stored hashes valid for the local model and separates other models", () => {
    const legacy = "index-v2-title\na.md\nbody";
    expect(documentIndexHashInput("a.md", "body")).toBe(legacy);
    expect(documentIndexHashInput("a.md", "body", "Xenova/bge-small-en-v1.5")).toBe(legacy);
    expect(documentIndexHashInput("a.md", "body", "other-model")).not.toBe(legacy);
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
          await ingestSource(store, source, zeroEmbedder, { full: true, metrics: emptyMetrics() });
        }
        const before = await snapshot();
        expect(before).toHaveLength(existing ? 1 : 0);
        source.cite_base = "https://example.test/updated";
        const replacement = Array.from({ length: 101 }, (_, i) => `# Section ${i}\n`).join("");
        fs.writeFileSync(file, replacement);
        const broken = {
          ...zeroEmbedder,
          embed: async (texts: string[]) => {
            const vectors = await zeroEmbedder.embed(texts);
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
        await ingestSource(store, source, zeroEmbedder, { full: false, metrics: retry });
        expect(retry).toMatchObject({ documents: 1, chunks: 101, skippedUnchanged: 0 });
        const after = await snapshot();
        expect(after.map((row) => row.ordinal)).toEqual(Array.from({ length: 101 }, (_, i) => i));
        expect(after[0].content_hash).toBe(contentHash(documentIndexHashInput("article.md", replacement, "test")));
        expect(after[0].source_url).toBe("https://example.test/updated/article.md");

        fs.writeFileSync(file, "");
        await ingestSource(store, source, zeroEmbedder, { full: false, metrics: emptyMetrics() });
        expect(await snapshot()).toMatchObject([
          {
            id: after[0].id,
            content_hash: contentHash(documentIndexHashInput("article.md", "", "test")),
            chunk_id: null,
          },
        ]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        await store.deleteSource(source.id);
      }
    },
  );

  it("rejects extra embeddings before saving the document hash", async () => {
    const source = { ...fixtureSource("extra-embedding", "canonical", fixtures), include: ["sample.ts"] };
    const extra = {
      modelId: "test",
      dim: 384,
      embed: async (texts: string[]) => [...texts, "extra"].map(() => Array<number>(384).fill(0)),
    };
    try {
      await expect(ingestSource(store, source, extra, { full: false, metrics: emptyMetrics() })).rejects.toThrow(
        /embedding count mismatch/,
      );
      expect(await store.getDocumentHash(source.id, "sample.ts")).toBeNull();
    } finally {
      await store.deleteSource(source.id);
    }
  });

  it.each<[string, RegExp[], boolean]>([
    ["BEGIN", [/^BEGIN/], false],
    ["DELETE", [/^DELETE FROM knowledge_chunks/], false],
    ["COMMIT", [/^COMMIT/], false],
    ["DELETE and then ROLLBACK", [/^DELETE FROM knowledge_chunks/, /^ROLLBACK/], true],
  ])("keeps the committed document when %s fails, then retries", async (_name, failOn, discarded) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-txn-"));
    const file = path.join(dir, "article.md");
    const source = fixtureSource("txn-failure", "canonical", dir);
    const released: unknown[] = [];
    const statements: string[] = [];
    // Fail chosen statements on a real connection so the database decides what survives.
    const faulty = new KnowledgeStore({
      query: pool.query.bind(pool),
      connect: async () => {
        const client = await pool.connect();
        return {
          query: (text: string, values?: unknown[]) => {
            statements.push(text.trim().split(/\s+/)[0]);
            if (failOn.some((re) => re.test(text.trim()))) return Promise.reject(new Error(`injected ${text.trim()}`));
            return client.query(text, values);
          },
          release: (destroy?: boolean) => {
            released.push(destroy);
            client.release(destroy);
          },
        };
      },
    } as unknown as pg.Pool);
    const snapshot = async () =>
      (
        await pool.query(
          `SELECT d.content_hash, c.ordinal, c.content FROM knowledge_documents d
           LEFT JOIN knowledge_chunks c ON c.document_id = d.id WHERE d.source_id = $1 ORDER BY c.ordinal`,
          [source.id],
        )
      ).rows;
    try {
      fs.writeFileSync(file, "# Last good version\n");
      await ingestSource(store, source, zeroEmbedder, { full: true, metrics: emptyMetrics() });
      const before = await snapshot();
      expect(before).toHaveLength(1);

      fs.writeFileSync(file, "# Replacement\n\n## Second section\n");
      const failed = emptyMetrics();
      // The first injected error surfaces, not a later rollback error.
      await expect(ingestSource(faulty, source, zeroEmbedder, { full: false, metrics: failed })).rejects.toThrow(
        `injected ${failOn[0].source.slice(1)}`,
      );
      expect(statements.at(-1)).toBe("ROLLBACK");
      expect(released).toEqual([discarded]);
      expect(failed).toMatchObject({ documents: 0, chunks: 0 });
      expect(await snapshot()).toEqual(before);

      const retry = emptyMetrics();
      await ingestSource(store, source, zeroEmbedder, { full: false, metrics: retry });
      expect(retry).toMatchObject({ documents: 1, chunks: 2, skippedUnchanged: 0 });
      expect((await snapshot()).map((row) => row.ordinal)).toEqual([0, 1]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await store.deleteSource(source.id);
    }
  });

  it("reads an unchanged document's state in one query and writes nothing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-unchanged-"));
    fs.writeFileSync(path.join(dir, "a.md"), "# Title\n\nBody.\n");
    const source = fixtureSource("unchanged-queries", "canonical", dir);
    const statements: string[] = [];
    const counting = new KnowledgeStore({
      query: (text: string, values?: unknown[]) => {
        statements.push(text.replace(/\s+/g, " ").trim());
        return pool.query(text, values);
      },
      connect: () => pool.connect(),
    } as unknown as pg.Pool);
    try {
      await ingestSource(counting, source, zeroEmbedder, { full: false, metrics: emptyMetrics() });
      statements.length = 0;
      const metrics = emptyMetrics();
      await ingestSource(counting, source, zeroEmbedder, { full: false, metrics });
      expect(metrics).toMatchObject({ documents: 0, skippedUnchanged: 1 });
      const perDocument = statements.filter((sql) =>
        /knowledge_documents .*WHERE source_id = \$1 AND path = \$2/.test(sql),
      );
      expect(perDocument).toHaveLength(1);
      expect(perDocument[0]).toMatch(/^SELECT /);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await store.deleteSource(source.id);
    }
  });

  it("refreshes the citation of an unchanged document without embedding it again", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-cite-"));
    fs.writeFileSync(path.join(dir, "a.md"), "# Title\n\nBody.\n");
    const source = fixtureSource("cite-refresh", "canonical", dir);
    let embedded = 0;
    const stub = {
      modelId: "test",
      dim: 384,
      embed: async (texts: string[]) => {
        embedded += texts.length;
        return texts.map(() => Array<number>(384).fill(0));
      },
    };
    const row = async () =>
      (
        await pool.query(
          `SELECT d.source_url, d.ingested_at, array_agg(c.id ORDER BY c.id) AS chunks,
                  array_agg(DISTINCT c.metadata->>'source_url') AS cited FROM knowledge_documents d
           JOIN knowledge_chunks c ON c.document_id = d.id WHERE d.source_id = $1 GROUP BY d.id`,
          [source.id],
        )
      ).rows[0];
    try {
      await ingestSource(store, source, stub, { full: false, metrics: emptyMetrics() });
      const before = await row();
      expect(before.source_url).toBe("https://example.test/kb/a.md");

      source.cite_base = "https://example.test/moved";
      const metrics = emptyMetrics();
      await ingestSource(store, source, stub, { full: false, metrics });
      expect(metrics).toMatchObject({ documents: 0, skippedUnchanged: 1 });
      expect(embedded).toBe(before.chunks.length);
      // Nothing was embedded again, so the document does not count as newly ingested. The old address is gone.
      const moved = "https://example.test/moved/a.md";
      expect(await row()).toEqual({ ...before, source_url: moved, cited: [moved] });

      // Also when only the chunks still have an old one.
      await pool.query(
        `UPDATE knowledge_chunks SET metadata = jsonb_set(metadata, '{source_url}', '"https://example.test/a.md?t=FAKE51"')
         WHERE document_id IN (SELECT id FROM knowledge_documents WHERE source_id = $1)`,
        [source.id],
      );
      await ingestSource(store, source, stub, { full: false, metrics });
      expect((await row()).cited).toEqual([moved]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await store.deleteSource(source.id);
    }
  });

  it("embeds an unchanged document again when the embedding model changes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-model-"));
    fs.writeFileSync(path.join(dir, "a.md"), "# Title\n\nBody.\n");
    const source = fixtureSource("model-change", "canonical", dir);
    const model = (modelId: string) => ({
      modelId,
      dim: 384,
      embed: async (texts: string[]) => texts.map(() => Array<number>(384).fill(0)),
    });
    const run = async (modelId: string) => {
      const metrics = emptyMetrics();
      await ingestSource(store, source, model(modelId), { full: false, metrics });
      return metrics;
    };
    try {
      expect(await run("model-a")).toMatchObject({ documents: 1 });
      expect(await run("model-a")).toMatchObject({ documents: 0, skippedUnchanged: 1 });
      expect(await run("model-b")).toMatchObject({ documents: 1, skippedUnchanged: 0 });
      expect(await run("model-b")).toMatchObject({ documents: 0, skippedUnchanged: 1 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await store.deleteSource(source.id);
    }
  });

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

  it("a repeated search_knowledge call returns passages the answer has not seen", async () => {
    const { createSearchKnowledgeExecute } = await import("../../apps/jeb/src/knowledge/tool.js");
    const { execute, binder } = createSearchKnowledgeExecute({ pool });
    const ids = async () => {
      await execute({ query: "zxqwv credible exit anchor", k: 1 });
      return binder.take()!.chunks.map((chunk) => chunk.id);
    };
    const first = await ids();
    const second = await ids();
    expect(first.length).toBeGreaterThan(1);
    expect(second.length).toBeGreaterThan(0);
    expect(second.filter((id) => first.includes(id))).toEqual([]);
  }, 180_000);

  it("returns the same passages again when saving the evidence failed", async () => {
    const { createSearchKnowledgeExecute } = await import("../../apps/jeb/src/knowledge/tool.js");
    let failures = 1;
    const flaky = {
      query: (text: string, params?: unknown[]) =>
        /insert|update/i.test(text) && failures-- > 0
          ? Promise.reject(new Error("connection reset"))
          : pool.query(text, params),
    } as unknown as pg.Pool;
    const { execute, binder } = createSearchKnowledgeExecute({
      pool: flaky,
      mentionKey: "pubky://test/pub/pubky.app/posts/AAAAAAAAAAAAA",
    });
    const ids = () => binder.take()!.chunks.map((chunk) => chunk.id);
    const args = { query: "zxqwv credible exit anchor", k: 2 };
    await expect(execute(args)).rejects.toThrow("connection reset");
    const lost = ids();
    await execute(args);
    expect(ids()).toEqual(lost);
  }, 180_000);

  it("gives searches that run at the same time different passages", async () => {
    const { createSearchKnowledgeExecute } = await import("../../apps/jeb/src/knowledge/tool.js");
    const { execute } = createSearchKnowledgeExecute({ pool });
    const args = { query: "zxqwv credible exit anchor", k: 1 };
    const [a, b] = (await Promise.all([execute(args), execute(args)])) as Array<{ chunks: Array<{ content: string }> }>;
    const first = a.chunks.map((chunk) => chunk.content);
    expect(first.length).toBeGreaterThan(0);
    expect(b.chunks.length).toBeGreaterThan(0);
    expect(b.chunks.filter((chunk) => first.includes(chunk.content))).toEqual([]);
  }, 180_000);

  it("finds a passage behind more than 50 already returned ones", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-many-passages-"));
    for (let i = 0; i < 60; i++)
      fs.writeFileSync(path.join(dir, `n${i}.md`), `# Note ${i}\n\nwvqkz passage number ${i}.\n`);
    await ingestSource(store, fixtureSource("many-passages", "canonical", dir), embedder, {
      full: true,
      metrics: emptyMetrics(),
    });
    const all = await pool.query<{ id: string }>(
      `SELECT c.id FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id
       WHERE d.source_id = 'many-passages' ORDER BY c.id`,
    );
    const ids = all.rows.map((row) => Number(row.id));
    expect(ids.length).toBeGreaterThanOrEqual(60);
    const seen = new Set<number>();
    for (let round = 0; round < 8; round++) {
      const found = await retrieveKnowledge(store, embedder, "wvqkz passage number", {
        k: 20,
        nearest: 2,
        excludeChunkIds: seen,
      });
      for (const chunk of found.chunks) seen.add(chunk.id);
    }
    expect(ids.filter((id) => !seen.has(id))).toEqual([]);
    await pool.query("DELETE FROM knowledge_documents WHERE source_id = 'many-passages'");
    fs.rmSync(dir, { recursive: true });
  }, 180_000);

  it("keeps the nearest passages when the result is too long, and offers the dropped ones again", async () => {
    const { createSearchKnowledgeExecute } = await import("../../apps/jeb/src/knowledge/tool.js");
    const { screenToolResult } = await import("@pubky/bot-kit/security/tool-screen");
    const { InjectionDetector } = await import("@pubky/bot-kit/security/injection-detector");
    const passage = (id: number, doc: string) => ({
      id: String(id),
      content: `${id} ${"word ".repeat(500)}`,
      source_url: `https://example.com/${doc}`,
      source_id: doc,
      product: "pubky",
      component: "docs",
      status: "canonical",
      confidentiality: "public",
      version: "1",
      kind: "git",
      suspect: false,
    });
    const ranked = Array.from({ length: 10 }, (_, i) => passage(i + 1, `doc${i + 1}`));
    const nearest = [passage(101, "doc1"), passage(102, "doc2")];
    const long = {
      query: async (text: string, params: unknown[]) => {
        const excluded = params.at(-1) as number[];
        const rows = text.includes("ts_rank_cd") ? ranked : [...nearest, ...ranked];
        return { rows: rows.filter((row) => !excluded.includes(Number(row.id))) };
      },
    } as unknown as pg.Pool;
    const { execute, binder } = createSearchKnowledgeExecute({ pool: long });
    const run = async () => {
      const value = await execute({ query: "words", k: 10 });
      const screened = screenToolResult(new InjectionDetector(), value).value as { chunks: Array<{ content: string }> };
      const reached = screened.chunks.map((chunk) => Number(chunk.content.split(" ")[0]));
      expect(reached).toEqual(binder.take()!.chunks.map((chunk) => chunk.id));
      return reached;
    };
    const first = await run();
    expect(first.length).toBeLessThan(12);
    expect(first).toEqual(expect.arrayContaining([101, 102]));
    const second = await run();
    expect([...first, ...second].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 101, 102]);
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
  it.each([
    ["a host other than GitHub", "https://evil.example/repo"],
    ["a token", "https://FAKE51@github.com/owner/repo"],
  ])("rejects a location with %s without spawning a shell or quoting it", async (_name, location) => {
    await expect(
      cloneGitSource({
        id: "bad",
        product: "p",
        component: "c",
        kind: "git",
        location,
        include: ["README.md"],
        exclude: [],
        status: "canonical",
        audience: "developer",
        confidentiality: "public",
        owner: "t",
        ref: "main",
      }),
    ).rejects.toThrow(/^git source bad location must be https:\/\/github\.com\/owner\/repo$/);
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
      expect(second.unavailable).toBe(0);
      articleUnavailable = true;
      const partial = emptyMetrics();
      await ingestSource(store, src, embedder, { full: false, metrics: partial });
      expect(partial.skippedUnchanged).toBe(1);
      expect(partial.deleted).toBe(0);
      expect(partial.unavailable).toBe(1);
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

  type Reply = {
    status?: number;
    type?: string;
    body?: string;
    location?: string;
    etag?: string;
    hang?: boolean;
    reset?: boolean;
  };

  const html = (title: string, links: string[] = []) =>
    `<html><h1>${title}</h1><p>${title} body text for crawler tests.</p>${links.map((l) => `<a href="${l}">link</a>`).join("")}</html>`;

  // Routes stay mutable so one test can change what the site answers between runs.
  async function serveSite(routes: Record<string, Reply | string>) {
    const { createServer } = await import("node:http");
    const requests: string[] = [];
    const server = createServer((req, res) => {
      const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push(pathname);
      const route = routes[pathname];
      const reply = typeof route === "string" ? { body: route } : route;
      if (!reply) {
        res.writeHead(404).end();
        return;
      }
      if (reply.reset) {
        req.socket.destroy();
        return;
      }
      if (reply.hang) return;
      res.writeHead(reply.status ?? 200, {
        "content-type": reply.type ?? "text/html",
        ...(reply.location ? { location: reply.location } : {}),
        ...(reply.etag ? { etag: reply.etag } : {}),
      });
      res.end(reply.body ?? "");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as import("node:net").AddressInfo;
    return {
      origin: `http://127.0.0.1:${port}`,
      requests,
      close: () => {
        server.closeAllConnections();
        return new Promise<void>((r) => server.close(() => r()));
      },
    };
  }

  const siteSource = (id: string, origin: string): SourceEntry => ({
    id,
    product: "pubky",
    component: "website",
    kind: "http-site",
    location: `${origin}/`,
    include: [],
    exclude: [],
    status: "canonical",
    audience: "user",
    confidentiality: "public",
    owner: "test",
  });

  const indexedPaths = async (id: string) =>
    (
      await pool.query<{ path: string }>("SELECT path FROM knowledge_documents WHERE source_id = $1 ORDER BY path", [
        id,
      ])
    ).rows.map((r) => r.path);

  const crawlSite = async (src: SourceEntry) => {
    const metrics = emptyMetrics();
    await ingestSource(store, src, zeroEmbedder, { full: false, metrics });
    return metrics;
  };

  it.each<[string, string, Reply]>([
    ["a subpage answers 503", "/a", { status: 503 }],
    ["a subpage answers 429", "/a", { status: 429 }],
    ["a subpage answers 403", "/a", { status: 403 }],
    ["a subpage drops the connection", "/a", { reset: true }],
    ["a subpage redirects without a location", "/a", { status: 302 }],
    ["the start page answers 503", "/", { status: 503 }],
    ["the start page answers 404", "/", { status: 404 }],
    ["the start page drops the connection", "/", { reset: true }],
    ["the start page redirects to another host", "/", { status: 301, location: "http://other.invalid/" }],
    ["the start page is not HTML", "/", { type: "application/json", body: "{}" }],
    ["robots.txt answers 503", "/robots.txt", { status: 503 }],
    ["robots.txt drops the connection", "/robots.txt", { reset: true }],
  ])("keeps every indexed page when %s", async (_name, path, failure) => {
    const routes: Record<string, Reply | string> = {
      "/": html("Home", ["/a"]),
      "/a": html("Section", ["/a/b"]),
      "/a/b": html("Leaf"),
    };
    const site = await serveSite(routes);
    const src = siteSource("http-site-unavailable", site.origin);
    try {
      expect(await crawlSite(src)).toMatchObject({ documents: 3, deleted: 0, unavailable: 0 });
      routes[path] = failure;
      // The failed page also hides the pages that are linked only from it.
      const failed = await crawlSite(src);
      expect(failed.deleted).toBe(0);
      expect(failed.unavailable).toBeGreaterThanOrEqual(1);
      expect(await indexedPaths(src.id)).toEqual(["/", "/a", "/a/b"]);
    } finally {
      await site.close();
      await store.deleteSource(src.id);
    }
  });

  it.each<[string, Reply | undefined]>([
    ["answers 404", undefined],
    ["answers 410", { status: 410 }],
    ["redirects to another host", { status: 302, location: "http://other.invalid/moved" }],
    ["is no longer HTML", { type: "application/pdf", body: "%PDF" }],
    ["has no text", { body: "<html><script>render()</script></html>" }],
    ["exceeds the byte cap", { body: html("x".repeat(2 * 1024 * 1024)) }],
  ])("removes a page that %s after a complete crawl", async (_name, gone) => {
    const routes: Record<string, Reply | string | undefined> = {
      "/": html("Home", ["/a", "/b"]),
      "/a": html("Section"),
      "/b": html("Other"),
    };
    const site = await serveSite(routes as Record<string, Reply | string>);
    const src = siteSource("http-site-gone", site.origin);
    try {
      expect(await crawlSite(src)).toMatchObject({ documents: 3, deleted: 0 });
      routes["/a"] = gone;
      expect(await crawlSite(src)).toMatchObject({ deleted: 1, unavailable: 0, skippedUnchanged: 2 });
      expect(await indexedPaths(src.id)).toEqual(["/", "/b"]);
    } finally {
      await site.close();
      await store.deleteSource(src.id);
    }
  });

  it("removes a page that is no longer linked after a complete crawl", async () => {
    const routes: Record<string, Reply | string> = { "/": html("Home", ["/a"]), "/a": html("Section") };
    const site = await serveSite(routes);
    const src = siteSource("http-site-unlinked", site.origin);
    try {
      await crawlSite(src);
      routes["/"] = html("Home");
      expect(await crawlSite(src)).toMatchObject({ deleted: 1, unavailable: 0 });
      expect(await indexedPaths(src.id)).toEqual(["/"]);
    } finally {
      await site.close();
      await store.deleteSource(src.id);
    }
  });

  it("still removes a newly refused page while another page is unavailable", async () => {
    const routes: Record<string, Reply | string> = {
      "/": html("Home", ["/a", "/b"]),
      "/a": html("Section"),
      "/b": html("Other"),
    };
    const site = await serveSite(routes);
    const src = siteSource("http-site-refused", site.origin);
    try {
      await crawlSite(src);
      routes["/a"] = { status: 503 };
      routes["/b"] = html("Synonym 2026 Budget");
      const metrics = await crawlSite(src);
      expect(metrics).toMatchObject({ deleted: 1, unavailable: 1, refusedByRule: { "budget-marker": 1 } });
      expect(await indexedPaths(src.id)).toEqual(["/", "/a"]);
    } finally {
      await site.close();
      await store.deleteSource(src.id);
    }
  });

  it("removes an indexed page whose path is now refused, even when it could not be read", async () => {
    const routes: Record<string, Reply | string> = {
      "/": html("Home", ["/a"]),
      "/a": html("Section", ["/a/roadmap"]),
      "/a/roadmap": html("Leaf"),
    };
    const site = await serveSite(routes);
    const src = siteSource("http-site-path-gate", site.origin);
    try {
      await crawlSite(src);
      routes["/a"] = { status: 503 };
      // The refused page is reachable only through the page that failed.
      const metrics = emptyMetrics();
      await kitIngestSource(store, src, zeroEmbedder, {
        full: false,
        metrics,
        gate: (path) => (path.endsWith("/roadmap") ? { ok: false, rule: "filename-plan" } : { ok: true }),
      });
      expect(metrics).toMatchObject({ deleted: 1, unavailable: 1, refusedByRule: { "filename-plan": 1 } });
      expect(await indexedPaths(src.id)).toEqual(["/", "/a"]);
    } finally {
      await site.close();
      await store.deleteSource(src.id);
    }
  });

  it("keeps committed pages when a later page fails to embed, then retries the rest", async () => {
    const site = await serveSite({ "/": html("Home", ["/a"]), "/a": html("Section") });
    const src = siteSource("http-site-retry", site.origin);
    let calls = 0;
    const failsSecond = {
      ...zeroEmbedder,
      embed: async (texts: string[]) => {
        calls += 1;
        if (calls === 2) throw new Error("embedding provider down");
        return zeroEmbedder.embed(texts);
      },
    };
    try {
      const failed = emptyMetrics();
      await expect(ingestSource(store, src, failsSecond, { full: false, metrics: failed })).rejects.toThrow(
        "embedding provider down",
      );
      expect(failed).toMatchObject({ documents: 1, deleted: 0 });
      expect(await indexedPaths(src.id)).toEqual(["/"]);

      expect(await crawlSite(src)).toMatchObject({ documents: 1, skippedUnchanged: 1, deleted: 0 });
      expect(await indexedPaths(src.id)).toEqual(["/", "/a"]);
    } finally {
      await site.close();
      await store.deleteSource(src.id);
    }
  });

  it("refreshes the version of an unchanged page", async () => {
    const routes: Record<string, Reply | string> = { "/": { body: html("Home"), etag: '"v1"' } };
    const site = await serveSite(routes);
    const src = siteSource("http-site-version", site.origin);
    const version = async () =>
      (await pool.query("SELECT version FROM knowledge_documents WHERE source_id = $1", [src.id])).rows[0].version;
    try {
      await crawlSite(src);
      expect(await version()).toBe('"v1"');
      routes["/"] = { body: html("Home"), etag: '"v2"' };
      expect(await crawlSite(src)).toMatchObject({ documents: 0, skippedUnchanged: 1 });
      expect(await version()).toBe('"v2"');
      // An answer without a validator says nothing about the version, so the stored one stays.
      routes["/"] = { body: html("Home") };
      expect(await crawlSite(src)).toMatchObject({ documents: 0, skippedUnchanged: 1 });
      expect(await version()).toBe('"v2"');
    } finally {
      await site.close();
      await store.deleteSource(src.id);
    }
  });

  it("leaves an unchanged page without a validator untouched", async () => {
    const site = await serveSite({ "/": html("Home") });
    const src = siteSource("http-site-no-validator", site.origin);
    const row = async () =>
      (await pool.query("SELECT version, xmin::text AS xmin FROM knowledge_documents WHERE source_id = $1", [src.id]))
        .rows[0];
    try {
      await crawlSite(src);
      const before = await row();
      // New content is stamped with the time it was fetched.
      expect(Number.isNaN(Date.parse(before.version))).toBe(false);
      expect(await crawlSite(src)).toMatchObject({ documents: 0, skippedUnchanged: 1 });
      expect(await row()).toEqual(before);
    } finally {
      await site.close();
      await store.deleteSource(src.id);
    }
  });

  it("reports a timed out page as unavailable", async () => {
    const site = await serveSite({ "/": html("Home", ["/slow"]), "/slow": { hang: true } });
    try {
      const unavailable: string[] = [];
      const pages = await crawlHttpSite(siteSource("http-site-timeout", site.origin), {
        timeoutMs: 200,
        onUnavailable: (path) => unavailable.push(path),
      });
      expect(pages.map((p) => p.path)).toEqual(["/"]);
      expect(unavailable).toEqual(["/slow"]);
    } finally {
      await site.close();
    }
  });

  it("does not fetch linked assets, so a broken download cannot mark the crawl incomplete", async () => {
    const site = await serveSite({ "/": html("Home", ["/files/brand.ZIP", "/a"]), "/a": html("Section") });
    try {
      const unavailable: string[] = [];
      const pages = await crawlHttpSite(siteSource("http-site-assets", site.origin), {
        onUnavailable: (path) => unavailable.push(path),
      });
      expect(pages.map((p) => p.path)).toEqual(["/", "/a"]);
      expect(unavailable).toEqual([]);
      expect(site.requests).toEqual(["/robots.txt", "/", "/a"]);
    } finally {
      await site.close();
    }
  });

  it.each<[string, Reply | undefined, string[]]>([
    ["is missing", undefined, []],
    ["answers 403", { status: 403 }, []],
    ["answers 410", { status: 410 }, []],
    ["answers 429", { status: 429 }, []],
    ["exceeds its byte cap", { type: "text/plain", body: `# ${"x".repeat(600 * 1024)}\n` }, []],
    ["redirects without a location", { status: 302 }, []],
    ["redirects in a loop", { status: 302, location: "/robots.txt" }, []],
    ["answers 503", { status: 503 }, ["/robots.txt"]],
    ["drops the connection", { reset: true }, ["/robots.txt"]],
    ["times out", { hang: true }, ["/robots.txt"]],
  ])("crawls with allow-all only when robots.txt gives a final answer: it %s", async (_name, robots, expected) => {
    const routes: Record<string, Reply | string> = { "/": html("Home", ["/a"]), "/a": html("Section") };
    if (robots) routes["/robots.txt"] = robots;
    const site = await serveSite(routes);
    try {
      const unavailable: string[] = [];
      const pages = await crawlHttpSite(siteSource("http-site-robots-answer", site.origin), {
        timeoutMs: 200,
        onUnavailable: (p) => unavailable.push(p),
      });
      expect(unavailable).toEqual(expected);
      expect(pages.map((p) => p.path)).toEqual(expected.length ? [] : ["/", "/a"]);
    } finally {
      await site.close();
    }
  });

  it("applies the first 512 KiB of an oversized robots.txt", async () => {
    const rules = (padKiB: number) =>
      `User-agent: *\nDisallow: /a\nAllow: /${"x".repeat(padKiB * 1024)}\nDisallow: /b\n`;
    const routes: Record<string, Reply | string> = {
      "/robots.txt": { type: "text/plain", body: rules(300) },
      "/": html("Home", ["/a", "/b"]),
      "/a": html("Disallowed"),
      "/b": html("Allowed past the cap"),
    };
    const site = await serveSite(routes);
    try {
      const unavailable: string[] = [];
      const crawl = () =>
        crawlHttpSite(siteSource("http-site-robots-rules", site.origin), { onUnavailable: (p) => unavailable.push(p) });
      expect((await crawl()).map((p) => p.path)).toEqual(["/"]);
      routes["/robots.txt"] = { type: "text/plain", body: rules(600) };
      expect((await crawl()).map((p) => p.path)).toEqual(["/", "/b"]);
      expect(unavailable).toEqual([]);
    } finally {
      await site.close();
    }
  });

  it.each([
    ["an unrelated host", "http://169.254.169.254/robots.txt"],
    ["a URL with credentials", "http://u:secret@127.0.0.1/robots.txt"],
    ["an invalid location", "http://[invalid"],
  ])("does not follow a robots.txt redirect to %s and allows every path", async (_name, location) => {
    const site = await serveSite({
      "/robots.txt": { status: 301, location },
      "/": html("Home", ["/a"]),
      "/a": html("Section"),
    });
    try {
      const unavailable: string[] = [];
      const pages = await crawlHttpSite(siteSource("http-site-robots-elsewhere", site.origin), {
        timeoutMs: 500,
        onUnavailable: (p) => unavailable.push(p),
      });
      expect(pages.map((p) => p.path)).toEqual(["/", "/a"]);
      expect(unavailable).toEqual([]);
      expect(site.requests).toEqual(["/robots.txt", "/", "/a"]);
    } finally {
      await site.close();
    }
  });

  it("follows a same-host robots.txt redirect and treats a missing robots.txt as allow-all", async () => {
    const routes: Record<string, Reply | string> = {
      "/robots.txt": { status: 308, location: "/api/robots" },
      "/api/robots": { type: "text/plain", body: "User-agent: *\nDisallow: /secret\n" },
      "/": html("Home", ["/secret"]),
      "/secret": html("Secret"),
    };
    const site = await serveSite(routes);
    try {
      const unavailable: string[] = [];
      const crawl = () =>
        crawlHttpSite(siteSource("http-site-robots", site.origin), { onUnavailable: (p) => unavailable.push(p) });
      expect((await crawl()).map((p) => p.path)).toEqual(["/"]);
      delete routes["/robots.txt"];
      expect((await crawl()).map((p) => p.path)).toEqual(["/", "/secret"]);
      expect(unavailable).toEqual([]);
    } finally {
      await site.close();
    }
  });

  describe("robots.txt redirects off the site", () => {
    afterEach(() => vi.restoreAllMocks());

    /** Serves `/` and `/a` on `origin`, redirects its robots.txt to `location` and records every request. */
    async function crawlBehindRobotsRedirect(origin: string, location: string, robotsAt: Record<string, string> = {}) {
      const requested: string[] = [];
      const reply = (body: string, type: string) =>
        new Response(body, { status: 200, headers: { "content-type": type } });
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const href = String(input instanceof Request ? input.url : input);
        requested.push(href);
        if (href === new URL("/robots.txt", origin).href)
          return new Response(null, { status: 302, headers: { location } });
        if (robotsAt[href] !== undefined) return reply(robotsAt[href], "text/plain");
        if (href === new URL("/", origin).href) return reply(html("Home", ["/a"]), "text/html");
        if (href === new URL("/a", origin).href) return reply(html("Section"), "text/html");
        return new Response(null, { status: 404 });
      });
      const unavailable: string[] = [];
      const pages = await crawlHttpSite(siteSource("http-site-robots-offsite", origin), {
        onUnavailable: (p) => unavailable.push(p),
      });
      return { requested, unavailable, paths: pages.map((p) => p.path) };
    }

    it.each([
      ["https://pubky.app", "http://app:8091/internal/knowledge/retrieve"],
      ["https://pubky.app", "http://www.app:8080/healthz"],
      ["https://pubky.app", "http://pubky.app:6379/robots.txt"],
      ["https://pubky.app", "http://pubky.app/robots.txt"],
      ["https://pubky.org", "http://org:9000/admin"],
      ["https://synonym.to", "https://to/robots.txt"],
      ["https://docs.github.io", "https://github.io/robots.txt"],
      ["https://pubky.app", "https://docs.pubky.app/robots.txt"],
      // Without `www.` these are a single label and a public suffix, not the same site.
      ["https://www.app", "https://app/rules"],
      ["https://www.github.io", "https://github.io/robots.txt"],
    ])("does not follow the robots.txt of %s to %s and allows every path", async (origin, location) => {
      const { requested, unavailable, paths } = await crawlBehindRobotsRedirect(origin, location);
      expect(requested).not.toContain(new URL(location).href);
      expect(paths).toEqual(["/", "/a"]);
      expect(unavailable).toEqual([]);
    });

    it("follows a robots.txt redirect between the apex and www names", async () => {
      const robots = "https://www.pubky.app/robots.txt";
      const { requested, paths } = await crawlBehindRobotsRedirect("https://pubky.app", robots, {
        [robots]: "User-agent: *\nDisallow: /a\n",
      });
      expect(requested).toContain(robots);
      expect(paths).toEqual(["/"]);
    });
  });

  it("refuses a site location with credentials and skips links that carry them", async () => {
    await expect(
      crawlHttpSite(siteSource("http-site-credentials", "https://user:token@example.invalid/")),
    ).rejects.toThrow(/must be a plain address/);
    const routes: Record<string, string> = { "/next": html("Next") };
    const site = await serveSite(routes);
    routes["/"] = html("Start", [site.origin.replace("http://", "http://u:p@") + "/secret", "/next"]);
    try {
      const unavailable: string[] = [];
      const pages = await crawlHttpSite(siteSource("http-site-userinfo-link", site.origin), {
        onUnavailable: (p) => unavailable.push(p),
      });
      expect(pages.map((p) => p.path).sort()).toEqual(["/", "/next"]);
      expect(unavailable).toEqual([]);
    } finally {
      await site.close();
    }
  });
});

describe("addresses with more than a path", () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const store = new KnowledgeStore(pool);
  const site: SourceEntry = {
    id: "site-plain",
    product: "pubky",
    component: "website",
    kind: "http-site",
    location: "https://example.invalid/",
    include: [],
    exclude: [],
    status: "canonical",
    audience: "user",
    confidentiality: "public",
    owner: "test",
  };
  const requested: string[] = [];

  beforeAll(async () => {
    await new DatabaseMigrator(pool).runMigrations();
  }, 180_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await store.deleteSource(site.id);
  });

  afterAll(async () => {
    await pool.end();
  });

  /** Answers with the page of a path, a status or a redirect. Anything else is not found. */
  function serve(answers: Record<string, string | number | { to: string }>): void {
    requested.length = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const target = new URL(String(input instanceof Request ? input.url : input));
      requested.push(target.pathname + target.search);
      const answer = answers[target.pathname + target.search] ?? 404;
      if (typeof answer === "number") return new Response(null, { status: answer });
      if (typeof answer === "object") return new Response(null, { status: 302, headers: { location: answer.to } });
      return new Response(answer, { status: 200, headers: { "content-type": "text/html" } });
    });
  }
  const page = (text: string, ...hrefs: string[]) =>
    `<h1>${text}</h1><p>${text} text.</p>${hrefs.map((href) => `<a href="${href}">link</a>`).join("")}`;
  const ingest = async () => {
    const metrics = emptyMetrics();
    await ingestSource(store, site, zeroEmbedder, { full: false, metrics });
    return metrics;
  };
  const cited = async () =>
    (
      await pool.query<{ path: string; source_url: string; chunk_url: string }>(
        `SELECT DISTINCT d.path, d.source_url, c.metadata->>'source_url' AS chunk_url FROM knowledge_documents d
         JOIN knowledge_chunks c ON c.document_id = d.id WHERE d.source_id = $1 ORDER BY d.path`,
        [site.id],
      )
    ).rows;

  it("are not read, cited or logged, whatever the link hides", async () => {
    const logged = captureLogs();
    const hidden = [
      "/doc?access_token=FAKE51",
      "/doc?password[confirm]=FAKE51",
      "/doc?next=https://user:FAKE51@other.invalid/doc",
      "/doc;jsessionid=FAKE51",
      "/doc%253Bjsessionid%253DFAKE51",
      "/proxy/https://user:FAKE51%2Fx@other.invalid/guide",
      "https://user:FAKE51@example.invalid/doc",
      "/about?lang=de",
    ];
    const plain = ["/about#team", "/docs/C%23/intro", "/wiki/What_is_Pubky%3F"];
    for (const links of [[...hidden, ...plain], [...plain, ...hidden].toReversed()]) {
      serve({
        "/": page("Home", ...links),
        "/about": page("About"),
        "/docs/C%23/intro": page("C sharp"),
        "/wiki/What_is_Pubky%3F": page("Question"),
      });
      const unavailable: string[] = [];
      const pages = await crawlHttpSite(site, { onUnavailable: (path) => unavailable.push(path) });
      const read = ["/", "/about", "/docs/C%23/intro", "/wiki/What_is_Pubky%3F"];
      expect(pages.map(({ url }) => url).sort()).toEqual(read.map((path) => `https://example.invalid${path}`));
      expect([...requested].sort()).toEqual(["/", "/about", "/docs/C%23/intro", "/robots.txt", ...read.slice(3)]);
      expect(unavailable).toEqual([]);
    }
    expect(logged()).not.toContain("FAKE51");
    expect(logged()).toContain("skipped: 8");
  });

  it("are not followed by a redirect, which keeps the index", async () => {
    const logged = captureLogs();
    serve({ "/": page("Home", "/moved", "/anchor"), "/moved": page("Moved"), "/anchor": page("Anchor") });
    await ingest();
    serve({
      "/": page("Home", "/moved", "/anchor"),
      "/moved": { to: "/doc?access_token=FAKE51" },
      "/anchor": { to: "/guide#authorization" },
      "/guide": page("Guide"),
    });
    expect(await ingest()).toMatchObject({ deleted: 0, unavailable: 1 });
    expect((await cited()).map(({ path, source_url }) => [path, source_url])).toEqual([
      ["/", "https://example.invalid/"],
      ["/anchor", "https://example.invalid/guide"],
      ["/moved", "https://example.invalid/moved"],
    ]);
    expect(logged()).not.toContain("FAKE51");
  });

  it("are cleaned when an earlier version stored them, also while the site is down", async () => {
    const paths = ["/", "/doc", "/old", "/wiki/What_is_Pubky%3F"];
    const up = { "/": page("Home", ...paths), "/doc": page("Doc"), "/old": page("Old"), [paths[3]!]: page("Question") };
    serve(up);
    await ingest();
    await pool.query(
      `UPDATE knowledge_documents SET source_url = 'https://example.invalid/doc?token=FAKE51' WHERE source_id = $1 AND path = '/doc'`,
      [site.id],
    );
    await pool.query(
      `UPDATE knowledge_documents SET path = '/old;jsessionid=FAKE51' WHERE source_id = $1 AND path = '/old'`,
      [site.id],
    );
    await pool.query(
      `UPDATE knowledge_chunks SET metadata = jsonb_set(metadata, '{source_url}', '"https://example.invalid/x?token=FAKE51"')
       WHERE document_id IN (SELECT id FROM knowledge_documents WHERE source_id = $1)`,
      [site.id],
    );
    serve({ "/": 503 });
    expect(await ingest()).toMatchObject({ deleted: 1, unavailable: 1 });
    const kept = ["/", "/doc", "/wiki/What_is_Pubky%3F"].map((path) => {
      const address = `https://example.invalid${path}`;
      return { path, source_url: address, chunk_url: address };
    });
    expect(await cited()).toEqual(kept);
    const found = await retrieveKnowledge(store, zeroEmbedder, "doc text", { k: 8 });
    expect(JSON.stringify(found)).toContain("https://example.invalid/doc");
    expect(JSON.stringify(found)).not.toContain("FAKE51");
    // The question mark belongs to the title, so the page and its citation stay the same after the outage.
    serve(up);
    expect(await ingest()).toMatchObject({ deleted: 0, unavailable: 0 });
    expect((await cited()).filter(({ path }) => path !== "/old")).toEqual(kept);
  });
});

describe("sources that resolve to nothing", () => {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const store = new KnowledgeStore(pool);

  beforeAll(async () => {
    await new DatabaseMigrator(pool).runMigrations();
  }, 180_000);

  afterAll(async () => {
    await pool.end();
  });

  it("keeps the index of a local source whose globs match no file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-empty-"));
    fs.writeFileSync(path.join(dir, "a.md"), "# Title\n\nBody.\n");
    const source: SourceEntry = {
      id: "empty-listing",
      product: "pubky",
      component: "test",
      kind: "local",
      location: dir,
      include: ["*.md"],
      exclude: [],
      status: "canonical",
      audience: "developer",
      confidentiality: "public",
      owner: "test",
    };
    try {
      await ingestSource(store, source, zeroEmbedder, { full: false, metrics: emptyMetrics() });
      const metrics = emptyMetrics();
      await ingestSource(store, { ...source, include: ["docs/**"] }, zeroEmbedder, { full: false, metrics });
      expect(metrics).toMatchObject({ deleted: 0, unavailable: 1 });
      expect(await store.getDocumentHash(source.id, "a.md")).toBeTruthy();

      // A file that is gone from a listing that still has files is a real removal.
      fs.writeFileSync(path.join(dir, "b.md"), "# Other\n\nBody.\n");
      fs.rmSync(path.join(dir, "a.md"));
      const removed = emptyMetrics();
      await ingestSource(store, source, zeroEmbedder, { full: false, metrics: removed });
      expect(removed).toMatchObject({ documents: 1, deleted: 1, unavailable: 0 });
      expect(await store.getDocumentHash(source.id, "a.md")).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await store.deleteSource(source.id);
    }
  });

  it("removes an indexed file whose path is now refused, even when the listing matches nothing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-empty-gate-"));
    fs.mkdirSync(path.join(dir, "annual-reports"));
    fs.writeFileSync(path.join(dir, "guide.md"), "# Guide\n\nBody.\n");
    fs.writeFileSync(path.join(dir, "annual-reports", "summary.md"), "# Summary\n\nBody.\n");
    const source: SourceEntry = {
      id: "empty-listing-gate",
      product: "pubky",
      component: "test",
      kind: "local",
      location: dir,
      include: ["**/*.md"],
      exclude: [],
      status: "canonical",
      audience: "developer",
      confidentiality: "public",
      owner: "test",
    };
    const allowAll = () => ({ ok: true });
    try {
      // Index both files before the rule applies, then apply it while the listing is empty.
      await kitIngestSource(store, source, zeroEmbedder, { full: false, metrics: emptyMetrics(), gate: allowAll });
      const metrics = emptyMetrics();
      await ingestSource(store, { ...source, include: ["missing/**"] }, zeroEmbedder, { full: false, metrics });
      expect(metrics).toMatchObject({ deleted: 1, unavailable: 1, refusedByRule: { "annual-reports": 1 } });
      expect(await store.getDocumentHash(source.id, "guide.md")).toBeTruthy();
      expect(await store.getDocumentHash(source.id, path.join("annual-reports", "summary.md"))).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await store.deleteSource(source.id);
    }
  });
});

describe("a listing with an unreadable directory", () => {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const store = new KnowledgeStore(pool);

  beforeAll(async () => {
    await new DatabaseMigrator(pool).runMigrations();
  }, 180_000);

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    await pool.end();
  });

  it("keeps what was indexed below it, except for paths that are now refused", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-partial-"));
    const write = (rel: string) => {
      fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), `# ${rel}\n\nBody.\n`);
    };
    const nested = path.join("sub", "nested.md");
    const refused = path.join("sub", "annual-reports", "summary.md");
    const sibling = path.join("subway", "removed.md");
    for (const rel of ["top.md", nested, refused, sibling]) write(rel);
    const source: SourceEntry = {
      id: "partial-listing",
      product: "pubky",
      component: "test",
      kind: "local",
      location: dir,
      include: ["**/*.md"],
      exclude: [],
      status: "canonical",
      audience: "developer",
      confidentiality: "public",
      owner: "test",
    };
    try {
      const allowAll = () => ({ ok: true });
      await kitIngestSource(store, source, zeroEmbedder, { full: false, metrics: emptyMetrics(), gate: allowAll });
      expect((await store.listDocumentPaths(source.id)).sort()).toEqual([nested, refused, sibling, "top.md"].sort());

      // A mock, because chmod does not stop a test that runs as root.
      const readdir = fs.promises.readdir.bind(fs.promises) as (...args: unknown[]) => Promise<never>;
      vi.spyOn(fs.promises, "readdir").mockImplementation(async (target, ...rest: unknown[]) => {
        if (target === path.join(dir, "sub")) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        return readdir(target, ...rest);
      });
      fs.rmSync(path.join(dir, sibling));
      const metrics = emptyMetrics();
      await ingestSource(store, source, zeroEmbedder, { full: false, metrics });
      expect((await store.listDocumentPaths(source.id)).sort()).toEqual([nested, "top.md"].sort());
      expect(metrics).toMatchObject({
        deleted: 2,
        unavailable: 1,
        skippedUnchanged: 1,
        refusedByRule: { "annual-reports": 1 },
      });

      // Nothing below it is selected any more, so there is nothing to keep and nothing is missing.
      for (const globs of [{ exclude: ["sub/**"] }, { include: ["top.md", "docs/**/*.md"] }]) {
        await store.replaceDocument(
          { sourceId: source.id, path: nested, sourceUrl: null, version: null, contentHash: "x" },
          [],
        );
        const narrowed = emptyMetrics();
        await ingestSource(store, { ...source, ...globs }, zeroEmbedder, { full: false, metrics: narrowed });
        expect(await store.listDocumentPaths(source.id)).toEqual(["top.md"]);
        expect(narrowed).toMatchObject({ deleted: 1, unavailable: 0 });
      }

      // Once the directory can be read again, a file that is gone from it is removed.
      await store.replaceDocument(
        { sourceId: source.id, path: nested, sourceUrl: null, version: null, contentHash: "x" },
        [],
      );
      vi.restoreAllMocks();
      fs.rmSync(path.join(dir, "sub"), { recursive: true });
      const recovered = emptyMetrics();
      await ingestSource(store, source, zeroEmbedder, { full: false, metrics: recovered });
      expect(await store.listDocumentPaths(source.id)).toEqual(["top.md"]);
      expect(recovered).toMatchObject({ deleted: 1, unavailable: 0 });
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
      await store.deleteSource(source.id);
    }
  });

  it("counts an unreadable root once and keeps the whole index", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-unreadable-"));
    fs.writeFileSync(path.join(dir, "a.md"), "# Title\n\nBody.\n");
    const source: SourceEntry = {
      id: "unreadable-root",
      product: "pubky",
      component: "test",
      kind: "local",
      location: dir,
      include: ["*.md"],
      exclude: [],
      status: "canonical",
      audience: "developer",
      confidentiality: "public",
      owner: "test",
    };
    try {
      await ingestSource(store, source, zeroEmbedder, { full: false, metrics: emptyMetrics() });
      vi.spyOn(fs.promises, "readdir").mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
      const metrics = emptyMetrics();
      await ingestSource(store, source, zeroEmbedder, { full: false, metrics });
      expect(metrics).toMatchObject({ deleted: 0, unavailable: 1 });
      expect(await store.listDocumentPaths(source.id)).toEqual(["a.md"]);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
      await store.deleteSource(source.id);
    }
  });
});

describe("http sources that cannot be read", () => {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const store = new KnowledgeStore(pool);

  beforeAll(async () => {
    await new DatabaseMigrator(pool).runMigrations();
  }, 180_000);

  afterAll(async () => {
    await pool.end();
  });

  type Answer = { status?: number; location?: string; etag?: string; reset?: boolean; hang?: boolean };

  // Each path answers with a markdown body unless its entry says otherwise.
  async function serveFiles(answers: Record<string, Answer | undefined>) {
    const { createServer } = await import("node:http");
    const server = createServer((req, res) => {
      const answer = answers[req.url ?? ""] ?? {};
      if (answer.reset) {
        req.socket.destroy();
        return;
      }
      if (answer.hang) return;
      res.writeHead(answer.status ?? 200, {
        "content-type": "text/markdown",
        ...(answer.location ? { location: answer.location } : {}),
        ...(answer.etag ? { etag: answer.etag } : {}),
      });
      res.end(`# ${req.url}\n\nBody.\n`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as import("node:net").AddressInfo;
    return {
      url: (file: string) => `http://127.0.0.1:${port}${file}`,
      close: () => {
        server.closeAllConnections();
        return new Promise<void>((r) => server.close(() => r()));
      },
    };
  }

  const httpSource = (id: string, location: string): SourceEntry => ({
    id,
    product: "pubky",
    component: "test",
    kind: "http",
    location,
    include: [],
    exclude: [],
    status: "canonical",
    audience: "developer",
    confidentiality: "public",
    owner: "test",
  });

  const stored = async (id: string) =>
    (await pool.query("SELECT path, version FROM knowledge_documents WHERE source_id = $1", [id])).rows;

  it.each<[string, Answer]>([
    ["answers 503", { status: 503 }],
    ["answers 429", { status: 429 }],
    ["answers 408", { status: 408 }],
    ["drops the connection", { reset: true }],
  ])("keeps the indexed copy and reports it unavailable when the source %s", async (_name, failure) => {
    const answers: Record<string, Answer | undefined> = {};
    const site = await serveFiles(answers);
    const src = httpSource("http-transient", site.url("/README.md"));
    try {
      await ingestSource(store, src, zeroEmbedder, { full: false, metrics: emptyMetrics() });
      const before = await stored(src.id);
      expect(before).toHaveLength(1);
      answers["/README.md"] = failure;
      const metrics = emptyMetrics();
      await ingestSource(store, src, zeroEmbedder, { full: false, metrics });
      expect(metrics).toMatchObject({ unavailable: 1, deleted: 0, documents: 0 });
      expect(await stored(src.id)).toEqual(before);
    } finally {
      await site.close();
      await store.deleteSource(src.id);
    }
  });

  it.each<[string, Answer, RegExp]>([
    ["answers 404", { status: 404 }, /http 404/],
    ["redirects", { status: 302, location: "/moved.md" }, /redirect refused/],
  ])("still fails the run when the source %s", async (_name, failure, error) => {
    const answers: Record<string, Answer | undefined> = {};
    const site = await serveFiles(answers);
    const src = httpSource("http-final", site.url("/README.md"));
    try {
      await ingestSource(store, src, zeroEmbedder, { full: false, metrics: emptyMetrics() });
      answers["/README.md"] = failure;
      await expect(ingestSource(store, src, zeroEmbedder, { full: false, metrics: emptyMetrics() })).rejects.toThrow(
        error,
      );
      expect(await stored(src.id)).toHaveLength(1);
    } finally {
      await site.close();
      await store.deleteSource(src.id);
    }
  });

  it("treats a timed out read as unavailable", async () => {
    const site = await serveFiles({ "/slow.md": { hang: true } });
    try {
      const slow = site.url("/slow.md");
      await expect(readSourceFile(httpSource("http-slow", slow), slow, { timeoutMs: 60 })).rejects.toBeInstanceOf(
        SourceUnavailableError,
      );
    } finally {
      await site.close();
    }
  });

  it("refuses a location with credentials before it is stored or read", async () => {
    const src = httpSource("http-credentials", "https://user:token@example.invalid/README.md");
    const error = await ingestSource(store, src, zeroEmbedder, { full: false, metrics: emptyMetrics() }).catch(
      (e: unknown) => e,
    );
    expect(String(error)).toMatch(/must be a plain address/);
    expect(String(error)).not.toContain("token");
    const rows = await pool.query("SELECT location FROM knowledge_sources WHERE id = $1", [src.id]);
    expect(rows.rows).toEqual([]);
    expect(() =>
      parseManifest(
        `sources:\n  - id: a\n    product: p\n    component: c\n    kind: http-site\n    location: https://user:token@example.invalid/\n    status: canonical\n    audience: user\n    confidentiality: public\n    owner: o\n`,
      ),
    ).toThrow(/^sources\[0\]\.location must be a plain address/);
  });

  it.each(["location", "cite_base", "nexus"])("does not print a password that a typo hides in %s", async (field) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-typo-"));
    const manifestPath = path.join(dir, "sources.yaml");
    const fields = { location: "https://example.invalid/doc", [field]: "https:/user:FAKE51@example.invalid/doc" };
    const lines = Object.entries(fields).map(([key, value]) => `    ${key}: ${value}\n`);
    fs.writeFileSync(
      manifestPath,
      `sources:\n  - id: a\n    product: p\n    component: c\n    kind: http\n${lines.join("")}    status: canonical\n    audience: user\n    confidentiality: public\n    owner: o\n`,
    );
    const logged = captureLogs();
    try {
      // The command prints this result as it is.
      const result = await runKnowledgeIngest({ databaseUrl: url, full: false, manifestPath });
      expect(result).toMatchObject({ ok: false });
      expect(JSON.stringify(result)).toContain(`${field} must be a plain address`);
      expect(JSON.stringify(result) + logged()).not.toContain("FAKE51");
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["https://u:FAKE51: x@h/", "@FAKE51", "*FAKE51", '"FAKE51'])(
    "does not quote a manifest that is not valid YAML: %s",
    (location) => {
      const parse = () => parseManifest(`sources:\n  - id: a\n    location: ${location}\n`);
      expect(parse).toThrow(/^manifest is not valid YAML( at line \d+, column \d+)?$/);
    },
  );

  it("does not let the YAML parser print the line of an unknown tag", () => {
    // The value itself is refused. The parser would warn about the tag first, with the whole line.
    const warned = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const printed = [vi.spyOn(console, "warn"), vi.spyOn(process.stderr, "write")];
    try {
      const location = "!env https://u:FAKE51@example.invalid:bad/doc";
      expect(() =>
        parseManifest(
          `sources:\n  - id: a\n    product: p\n    component: c\n    kind: http\n    location: ${location}\n    status: canonical\n    audience: user\n    confidentiality: public\n    owner: o\n`,
        ),
      ).toThrow(/^sources\[0\]\.location must be a valid http or https URL$/);
      expect(warned).not.toHaveBeenCalled();
      expect(inspect(printed.map((spy) => spy.mock.calls))).not.toContain("FAKE51");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([
    ["http", "access_token=FAKE51"],
    ["http-site", "access_token=FAKE51"],
    ["http", "password=?FAKE51"],
    ["http-site", "password=;FAKE51"],
    ["http", "next=https://user:FAKE51@other.invalid"],
    ["http-site", "password[confirm]=FAKE51"],
    // A URL drops these before anything can look at them, but the address is stored as it is written.
    ["http", "/../a;jsessionid=FAKE51/../doc"],
    ["http-site", "/../a%253Bjsessionid%253DFAKE51/%2e%2e/doc"],
    ["http", "/../proxy/https://user:FAKE51%2Fx@other.invalid/guide"],
  ] as const)("refuses a parameter in a %s location: %s", async (kind, query) => {
    const location = `https://example.invalid/doc${query.startsWith("/") ? query : `?${query}`}`;
    const src: SourceEntry = { ...httpSource("http-param", location), kind };
    const logged = captureLogs();
    // Neither a failed read nor a citation can quote it, because nothing is read.
    const fetched = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("down", { status: 503 }));
    try {
      const refused = /location must be a plain address/;
      await expect(ingestSource(store, src, zeroEmbedder, { full: false, metrics: emptyMetrics() })).rejects.toThrow(
        refused,
      );
      await expect(kind === "http" ? readSourceFile(src, location) : crawlHttpSite(src)).rejects.toThrow(refused);
      expect(() =>
        parseManifest(
          `sources:\n  - id: a\n    product: p\n    component: c\n    kind: ${kind}\n    location: ${location}\n    status: canonical\n    audience: user\n    confidentiality: public\n    owner: o\n`,
        ),
      ).toThrow(refused);
      expect(fetched).not.toHaveBeenCalled();
      expect((await pool.query("SELECT 1 FROM knowledge_sources WHERE id = $1", [src.id])).rows).toEqual([]);
      expect(logged()).not.toContain("FAKE51");
    } finally {
      vi.restoreAllMocks();
      await store.deleteSource(src.id);
    }
  });

  it.each([
    ["cite_base", "https://FAKE51@github.com/owner/repo/blob/main"],
    // One slash is missing, so the password is not recognized as one.
    ["cite_base", "https:/user:FAKE51@example.invalid/doc"],
    ["nexus", "https:/user:FAKE51@example.invalid/doc"],
    ["cite_base", "https://example.invalid/a;jsessionid=FAKE51/../doc"],
    ["cite_base", "docs/a%253Bjsessionid%253DFAKE51/%2e%2e/doc"],
    ["nexus", "https://nexus.example.invalid/?api_key=FAKE51"],
    ["nexus", "https://nexus.example.invalid/a;jsessionid=FAKE51/.."],
  ] as const)("refuses credentials in %s, which would reach every citation or request", async (field, value) => {
    const src: SourceEntry = {
      ...httpSource("http-cite", "https://example.invalid/doc"),
      kind: "local",
      [field]: value,
    };
    const error = await ingestSource(store, src, zeroEmbedder, { full: false, metrics: emptyMetrics() }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      message: expect.stringMatching(new RegExp(`^knowledge source http-cite ${field} must be a plain address`)),
    });
    expect(() =>
      parseManifest(
        `sources:\n  - id: a\n    product: p\n    component: c\n    kind: local\n    location: docs\n    ${field}: ${value}\n    status: canonical\n    audience: user\n    confidentiality: public\n    owner: o\n`,
      ),
    ).toThrow(new RegExp(`^sources\\[0\\]\\.${field} must be a plain address`));
    expect(String(error)).not.toContain("FAKE51");
  });

  it.each([
    [
      "a disabled http source whose location leaked a token",
      { location: "https://a.invalid/x?access_token=FAKE51", enabled: false },
    ],
    [
      "a disabled http source with a malformed location",
      { location: "https://u:FAKE51@a.invalid:bad/x", enabled: false },
    ],
    ["a disabled site whose location was blanked out", { kind: "http-site", location: "REDACTED", enabled: false }],
    [
      "an excluded site with a malformed location",
      { kind: "http-site", location: "https://u:FAKE51@a b/", confidentiality: "excluded" },
    ],
    ["a disabled source with a token in cite_base", { cite_base: "https://FAKE51@github.com/o/r", enabled: false }],
    [
      "an excluded source with a token in nexus",
      { nexus: "https://a.invalid/?api_key=FAKE51", confidentiality: "excluded" },
    ],
  ] as const)("still revokes %s", async (_name, change) => {
    const id = "revoked-leak";
    const src: SourceEntry = { ...httpSource(id, "https://a.invalid/x"), ...change };
    await store.upsertSource({ ...src, location: "https://a.invalid/x" }, "test", 384);
    await store.replaceDocument({ sourceId: id, path: "/a", sourceUrl: null, version: null, contentHash: "x" }, []);
    const logged = captureLogs();
    try {
      const fields = Object.entries(src).map(([key, value]) => `    ${key}: ${JSON.stringify(value)}`);
      const [parsed] = parseManifest(`sources:\n  - ${fields.join("\n").trimStart()}\n`).sources;
      const metrics = emptyMetrics();
      await ingestSource(store, parsed!, zeroEmbedder, { full: false, metrics });
      expect(metrics.deleted).toBe(1);
      expect(await store.listDocumentPaths(id)).toEqual([]);
      const refusals = await pool.query("SELECT path FROM knowledge_refusals WHERE source_id = $1", [id]);
      expect(inspect(refusals.rows) + logged()).not.toContain("FAKE51");
    } finally {
      vi.restoreAllMocks();
      await pool.query("DELETE FROM knowledge_refusals WHERE source_id = $1", [id]);
      await store.deleteSource(id);
    }
  });

  it("accepts a cite_base that is a path", () => {
    const yaml = `sources:\n  - id: a\n    product: p\n    component: c\n    kind: local\n    location: docs\n    cite_base: /articles/pubky\n    status: canonical\n    audience: user\n    confidentiality: public\n    owner: o\n`;
    expect(parseManifest(yaml).sources[0]?.cite_base).toBe("/articles/pubky");
  });

  it("revokes an excluded source without recording or logging its location", async () => {
    const id = "excluded-token";
    const location = "https://FAKE51@github.com/owner/repo";
    const src: SourceEntry = { ...httpSource(id, location), kind: "git", confidentiality: "excluded" };
    await store.upsertSource({ ...src, location: "https://github.com/owner/repo" }, "test", 384);
    await store.replaceDocument({ sourceId: id, path: "a.md", sourceUrl: null, version: null, contentHash: "x" }, []);
    const logged = captureLogs();
    try {
      const metrics = emptyMetrics();
      await ingestSource(store, src, zeroEmbedder, { full: false, metrics });
      expect(metrics).toMatchObject({ deleted: 1, refused: 1 });
      expect(await store.listDocumentPaths(id)).toEqual([]);
      const refusals = await pool.query("SELECT path, rule FROM knowledge_refusals WHERE source_id = $1", [id]);
      expect(refusals.rows).toEqual([{ path: id, rule: "confidentiality-excluded" }]);

      // The same URL pasted under the wrong kind only names the source.
      const wrongKind: SourceEntry = { ...src, kind: "local", confidentiality: "public" };
      await ingestSource(store, wrongKind, zeroEmbedder, { full: false, metrics });
      expect(metrics.skippedMissingLocal).toBe(1);
      expect(logged()).toContain(id);
      expect(logged()).not.toContain("FAKE51");
    } finally {
      vi.restoreAllMocks();
      await pool.query("DELETE FROM knowledge_refusals WHERE source_id = $1", [id]);
      await store.deleteSource(id);
    }
  });

  it.each(["http", "http-site"] as const)("never stores or logs a malformed %s location", async (kind) => {
    // Node cannot parse the port, so the user name and password are only visible in the raw text.
    const location = "https://u:FAKE51@example.invalid:bad/doc";
    const src: SourceEntry = { ...httpSource("http-malformed", location), kind };
    const logged = captureLogs();
    try {
      const attempts = [
        () => ingestSource(store, src, zeroEmbedder, { full: false, metrics: emptyMetrics() }),
        () => (kind === "http" ? readSourceFile(src, location) : crawlHttpSite(src)),
        async () =>
          parseManifest(
            `sources:\n  - id: a\n    product: p\n    component: c\n    kind: ${kind}\n    location: ${location}\n    status: canonical\n    audience: user\n    confidentiality: public\n    owner: o\n`,
          ),
      ];
      for (const attempt of attempts) {
        const error = await attempt().then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(error).toMatchObject({ message: expect.stringMatching(/location must be a valid http or https URL$/) });
        // Node's own URL error keeps the whole input in a property.
        expect(inspect(error, { depth: 5, showHidden: true })).not.toContain("FAKE51");
      }
      const rows = await pool.query("SELECT location FROM knowledge_sources WHERE id = $1", [src.id]);
      expect(rows.rows).toEqual([]);
      expect(logged()).not.toContain("FAKE51");
    } finally {
      vi.restoreAllMocks();
      await store.deleteSource(src.id);
    }
  });

  it.each([
    "not a url",
    "file:///etc/hostname",
    "https://user:token@example.invalid/README.md",
    "https:/user:token@example.invalid/README.md",
  ])("fails the run for a location that is not a plain http URL: %s", async (location) => {
    const error = await readSourceFile(httpSource("http-bad-location", location), location).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SourceUnavailableError);
    expect(String(error)).not.toContain("token");
  });

  it("keeps the stored version of an unchanged file served without a validator", async () => {
    const answers: Record<string, Answer | undefined> = { "/README.md": { etag: '"v1"' } };
    const site = await serveFiles(answers);
    const src = httpSource("http-version", site.url("/README.md"));
    try {
      await ingestSource(store, src, zeroEmbedder, { full: false, metrics: emptyMetrics() });
      answers["/README.md"] = undefined;
      const metrics = emptyMetrics();
      await ingestSource(store, src, zeroEmbedder, { full: false, metrics });
      expect(metrics).toMatchObject({ documents: 0, skippedUnchanged: 1 });
      expect(await stored(src.id)).toEqual([{ path: src.location, version: '"v1"' }]);
    } finally {
      await site.close();
      await store.deleteSource(src.id);
    }
  });

  it("ingests the later sources of a run and exits with status 2", async () => {
    const answers: Record<string, Answer | undefined> = { "/down.md": { status: 503 } };
    const site = await serveFiles(answers);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-http-run-"));
    const manifestPath = path.join(dir, "sources.yaml");
    const entry = (id: string, file: string) =>
      `  - id: ${id}\n    product: pubky\n    component: test\n    kind: http\n    location: ${site.url(file)}\n    include: []\n    exclude: []\n    status: canonical\n    audience: developer\n    confidentiality: public\n    owner: test\n`;
    fs.writeFileSync(manifestPath, `sources:\n${entry("http-run-down", "/down.md")}${entry("http-run-up", "/up.md")}`);
    try {
      const result = await runKnowledgeIngest({ databaseUrl: url, full: false, manifestPath });
      expect(result).toMatchObject({
        ok: true,
        exitCode: INGEST_INCOMPLETE_EXIT_CODE,
        report: { ingest: { unavailable: 1 } },
      });
      expect(await stored("http-run-up")).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await site.close();
      await store.deleteSource("http-run-down");
      await store.deleteSource("http-run-up");
    }
  });
});

describe("ingest run report", () => {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const store = new KnowledgeStore(pool);

  afterAll(async () => {
    await pool.end();
  });

  it("counts removed sources, reports unreadable sources in the exit status and refuses an empty manifest", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-run-"));
    const docs = path.join(dir, "docs");
    fs.mkdirSync(docs);
    fs.writeFileSync(path.join(docs, "a.md"), "# Title\n\nBody.\n");
    const manifestPath = path.join(dir, "sources.yaml");
    const writeManifest = (include: string) =>
      fs.writeFileSync(
        manifestPath,
        `sources:\n  - id: run-report\n    product: pubky\n    component: test\n    kind: local\n    location: ${docs}\n    include: ["${include}"]\n    exclude: []\n    status: canonical\n    audience: developer\n    confidentiality: public\n    owner: test\n`,
      );
    const run = (full: boolean) => runKnowledgeIngest({ databaseUrl: url, full, manifestPath });
    try {
      writeManifest("*.md");
      // Clear what earlier tests left behind, then add one source that the manifest does not list.
      await run(true);
      const stale: SourceEntry = {
        id: "run-stale",
        product: "pubky",
        component: "test",
        kind: "local",
        location: docs,
        include: ["*.md"],
        exclude: [],
        status: "canonical",
        audience: "developer",
        confidentiality: "public",
        owner: "test",
      };
      await ingestSource(store, stale, zeroEmbedder, { full: true, metrics: emptyMetrics() });

      const complete = await run(true);
      expect(complete).toMatchObject({ ok: true, exitCode: 0, report: { ingest: { deleted: 1, unavailable: 0 } } });
      expect(await store.getDocumentHash(stale.id, "a.md")).toBeNull();

      writeManifest("missing/**");
      const incomplete = await run(false);
      expect(incomplete).toMatchObject({
        ok: true,
        exitCode: INGEST_INCOMPLETE_EXIT_CODE,
        report: { ingest: { deleted: 0, unavailable: 1 }, db: { documents: 1 } },
      });

      // The include pattern and the directory differ once lowercased (final sigma), but they match.
      const oslo = path.join(docs, "ΟΣΛΟ");
      fs.mkdirSync(oslo);
      fs.writeFileSync(path.join(oslo, "nested.md"), "# Nested\n\nBody.\n");
      writeManifest('a.md", "ΟΣ*/*.md');
      expect(await run(false)).toMatchObject({ ok: true, exitCode: 0, report: { db: { documents: 2 } } });
      const readdir = fs.promises.readdir.bind(fs.promises) as (...args: unknown[]) => Promise<never>;
      vi.spyOn(fs.promises, "readdir").mockImplementation(async (target, ...rest: unknown[]) => {
        if (target === oslo) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        return readdir(target, ...rest);
      });
      expect(await run(false)).toMatchObject({
        ok: true,
        exitCode: INGEST_INCOMPLETE_EXIT_CODE,
        report: { ingest: { deleted: 0, unavailable: 1 }, db: { documents: 2 } },
      });
      vi.restoreAllMocks();

      fs.writeFileSync(manifestPath, "sources: []\n");
      expect(await run(true)).toMatchObject({ ok: false, error: expect.stringMatching(/lists no sources/) });
      expect(await store.getDocumentHash("run-report", "a.md")).toBeTruthy();
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
      await store.deleteSource("run-report");
    }
  }, 180_000);
});
