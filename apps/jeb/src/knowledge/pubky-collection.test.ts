import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertPinnedHost, HTTP_COLLECTION_MAX_BYTES, loadCollectionDocuments } from "./pubky-collection.js";
import type { SourceEntry } from "./types.js";

const AUTHOR = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
const COLL = "0035HNW0W7COL";
const OK01 = "0035HNW0W7OK1";
const BIG1 = "0035HNW0W7BG1";
const BAD1 = "0035HNW0W7BD1";
const OK02 = "0035HNW0W7OK2";
const SKIP = "0035HNW0W7SKP";

function post(kind: string, id: string, content: unknown) {
  return JSON.stringify({
    details: {
      content: typeof content === "string" ? content : JSON.stringify(content),
      id,
      indexed_at: 1700000000000,
      author: AUTHOR,
      kind,
      uri: `pubky://${AUTHOR}/pub/pubky.app/posts/${id}`,
    },
  });
}

function entry(port: number, extra?: Partial<SourceEntry>): SourceEntry {
  return {
    id: "col-test",
    product: "pubky",
    component: "articles",
    kind: "pubky-collection",
    location: `pubky://${AUTHOR}/pub/pubky.app/posts/${COLL}`,
    nexus: `http://127.0.0.1:${port}`,
    include: [],
    exclude: [],
    status: "opinion",
    audience: "user",
    confidentiality: "public",
    owner: "test",
    ...extra,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Social v1 collection ingest", () => {
  const collectionId = "0035HNW0W7TTG";
  const articleId = "0036485SW9WGW";
  const otherId = "003642HQY6RE6";
  const legacy = (id: string) => `pubky://${AUTHOR}/pub/pubky.app/posts/${id}`;
  const social = (id: string) => `pubky://${AUTHOR}/pub/social/v1/posts/${id}`;

  function migratedPost(kind: string, id: string, content: unknown) {
    const view = JSON.parse(post(kind, id, content));
    view.details.uri = social(id);
    return view;
  }

  it("reads a migrated collection through its legacy manifest URI and cites each article once", async () => {
    vi.stubEnv("JEB_APP_URL", "https://pubky.app");
    const pages = new Map([
      [
        collectionId,
        migratedPost("collection", collectionId, {
          name: "Articles",
          description: null,
          items: [{ uri: social(articleId) }, { uri: legacy(articleId) }, { uri: legacy(otherId) }],
        }),
      ],
      [articleId, migratedPost("long", articleId, { title: "First", body: "Stored article.", cover_image: null })],
      [otherId, JSON.parse(post("long", otherId, "Legacy plain text."))],
    ]);
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        requests.push(url.pathname);
        const page = pages.get(url.pathname.split("/").at(-1)!);
        return page ? Response.json(page) : new Response(null, { status: 404 });
      }),
    );
    const docs = await loadCollectionDocuments(entry(1234, { location: legacy(collectionId) }));
    expect(docs.map((d) => [d.path, d.text, d.sourceUrl])).toEqual([
      [`${AUTHOR}/${articleId}`, "# First\n\nStored article.", `https://pubky.app/post/${AUTHOR}/${articleId}`],
      [`${AUTHOR}/${otherId}`, `# ${otherId}\n\nLegacy plain text.`, `https://pubky.app/post/${AUTHOR}/${otherId}`],
    ]);
    expect(requests).toHaveLength(3);
  });

  it("keeps environment settings when a caller passes undefined options", async () => {
    vi.stubEnv("JEB_APP_URL", "https://app.test");
    vi.stubEnv("JEB_COLLECTION_MAX_ITEMS", "1");
    vi.stubEnv("JEB_NEXUS_URL", "https://nexus.test");
    const pages = new Map([
      [collectionId, migratedPost("collection", collectionId, { items: [legacy(articleId), legacy(otherId)] })],
      [articleId, migratedPost("long", articleId, { title: "First", body: "Stored article." })],
      [otherId, migratedPost("long", otherId, { title: "Second", body: "Past the cap." })],
    ]);
    const hosts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        hosts.push(url.host);
        const page = pages.get(url.pathname.split("/").at(-1)!);
        return page ? Response.json(page) : new Response(null, { status: 404 });
      }),
    );
    const docs = await loadCollectionDocuments(entry(1234, { location: legacy(collectionId), nexus: undefined }), {
      maxItems: undefined,
      appUrl: undefined,
      nexusUrl: undefined,
    });
    expect(docs.map((d) => d.sourceUrl)).toEqual([`https://app.test/post/${AUTHOR}/${articleId}`]);
    expect(new Set(hosts)).toEqual(new Set(["nexus.test"]));
  });

  it("rejects a substituted collection and skips members whose response identifies another post", async () => {
    const collection = migratedPost("collection", collectionId, { items: [{ uri: social(articleId) }] });
    const mismatch = migratedPost("long", otherId, "unrelated");
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(collection))
      .mockResolvedValueOnce(Response.json(mismatch));
    vi.stubGlobal("fetch", fetcher);
    await expect(loadCollectionDocuments(entry(1234, { location: social(collectionId) }))).resolves.toEqual([]);
    const wrongAuthor = { ...collection, details: { ...collection.details, author: "a".repeat(52) } };
    fetcher.mockResolvedValueOnce(Response.json(wrongAuthor));
    await expect(loadCollectionDocuments(entry(1234, { location: legacy(collectionId) }))).rejects.toThrow(
      "Invalid Nexus post response",
    );
  });
});

describe("pubky-collection D1/D6", () => {
  it("pins against the configured nexus host, not a foreign URL host", () => {
    const configured = "nexus.pubky.app";
    expect(() => assertPinnedHost(new URL("https://evil.example/v0/post/a/b"), configured)).toThrow(/ssrf/);
    expect(() => assertPinnedHost(new URL("https://nexus.pubky.app/v0/post/a/b"), configured)).not.toThrow();
  });

  it("caps items and skips oversized or failed items instead of throwing", async () => {
    const files: Record<string, string> = {
      [`/v0/post/${AUTHOR}/${COLL}`]: post("collection", COLL, {
        items: [
          `pubky://${AUTHOR}/pub/pubky.app/posts/${OK01}`,
          `pubky://${AUTHOR}/pub/pubky.app/posts/${BIG1}`,
          `pubky://${AUTHOR}/pub/pubky.app/posts/${BAD1}`,
          `pubky://${AUTHOR}/pub/pubky.app/posts/${OK02}`,
          `pubky://${AUTHOR}/pub/pubky.app/posts/${SKIP}`,
        ],
      }),
      [`/v0/post/${AUTHOR}/${OK01}`]: post("long", OK01, { title: "One", body: "first item body" }),
      [`/v0/post/${AUTHOR}/${BIG1}`]: post("long", BIG1, {
        title: "Huge",
        body: "z".repeat(HTTP_COLLECTION_MAX_BYTES + 8),
      }),
      [`/v0/post/${AUTHOR}/${OK02}`]: post("long", OK02, { title: "Two", body: "second item body" }),
      [`/v0/post/${AUTHOR}/${SKIP}`]: post("long", SKIP, { title: "Three", body: "would be truncated" }),
    };
    const server = createServer((req, res) => {
      const body = files[req.url ?? ""];
      if (!body) {
        res.writeHead(500);
        res.end("fail");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as AddressInfo;
    try {
      const docs = await loadCollectionDocuments(entry(port), { maxItems: 4, concurrency: 2 });
      expect(docs.map((d) => d.path)).toEqual([`${AUTHOR}/${OK01}`, `${AUTHOR}/${OK02}`]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
