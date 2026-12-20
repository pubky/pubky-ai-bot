import { describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { createRemoteKnowledgeClient } from "@pubky/bot-kit/knowledge/remote-client";
import { KnowledgeStore } from "@pubky/bot-kit/knowledge/store";
import type { Embedder } from "@pubky/bot-kit/knowledge/embed";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  assertKnowledgeEndpointConfig,
  createKnowledgeHandler,
  listenKnowledge,
  publicKnowledgePayload,
  publicKnowledgePayloadDetails,
  type KnowledgeRetrievalOptions,
} from "./http.js";

const TOKEN = "r".repeat(32);
const chunk = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  content: "Public Pubky documentation.",
  source_url: "https://pubky.org/docs/intro.md",
  source_id: "docs-intro",
  product: "pubky",
  component: "docs",
  status: "canonical" as const,
  confidentiality: "public" as const,
  version: "2026-09",
  score: 1,
  ...overrides,
});

async function listen(retrieve: KnowledgeRetrievalOptions["retrieve"], now?: () => number) {
  const server = listenKnowledge({
    pool: {} as never,
    token: TOKEN,
    privateHost: "127.0.0.1",
    bind: "127.0.0.1",
    port: 0,
    retrieve,
    now,
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("not listening");
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${url}/internal/knowledge/retrieve`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("internal knowledge retrieval", () => {
  it("requires an explicit bare private host and at least 32 token bytes", () => {
    for (const token of [undefined, "", "a".repeat(31)]) {
      expect(() => assertKnowledgeEndpointConfig(token, "knowledge.internal")).toThrow(/PUBCHI_KNOWLEDGE_TOKEN/);
    }
    for (const host of [undefined, "", " ", "https://jeb.internal", "jeb.internal:8091", "jeb.internal/a"]) {
      expect(() => assertKnowledgeEndpointConfig(TOKEN, host)).toThrow(/JEB_KNOWLEDGE_PRIVATE_HOST/);
    }
    expect(() => assertKnowledgeEndpointConfig(TOKEN, "jeb.internal")).not.toThrow();
  });

  it("shares only concurrent readiness checks and retries immediately after a failure", async () => {
    const query = vi
      .fn<() => Promise<{ rows: { safe: boolean }[] }>>()
      .mockResolvedValueOnce({ rows: [{ safe: false }] })
      .mockResolvedValue({ rows: [{ safe: true }] });
    const handle = createKnowledgeHandler({ pool: { query } as never, token: TOKEN, privateHost: "knowledge" });
    const probe = () =>
      handle(
        { method: "GET", url: "/readyz" } as IncomingMessage,
        { writeHead() {}, end() {} } as unknown as ServerResponse,
      );
    const results = await Promise.allSettled([probe(), probe(), probe()]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(query).toHaveBeenCalledTimes(1);
    await Promise.all([probe(), probe()]);
    expect(query).toHaveBeenCalledTimes(2);
    await probe();
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("bounds callers without evicting active limits and releases idle buckets", async () => {
    let now = 0;
    const handle = createKnowledgeHandler({
      pool: {} as never,
      token: TOKEN,
      privateHost: "jeb.internal",
      now: () => now,
    });
    const check = async (remoteAddress: string) => {
      // Invalid JSON reaches the limiter but never calls retrieval.
      const req = Object.assign(Readable.from([]), {
        method: "POST",
        url: "/internal/knowledge/retrieve",
        headers: { host: "jeb.internal", authorization: `Bearer ${TOKEN}` },
        socket: { remoteAddress },
      });
      let status = 0;
      const res = {
        writeHead(code: number) {
          status = code;
        },
        end() {},
      };
      await handle(req as unknown as IncomingMessage, res as ServerResponse);
      return status;
    };
    for (let i = 0; i < 10; i++) expect(await check("active")).toBe(400);
    for (let i = 1; i < 1024; i++) expect(await check(String(i))).toBe(400);
    expect(await check("new")).toBe(429);
    expect(await check("active")).toBe(429);
    now = 1_000;
    expect(await check("new")).toBe(400);
  });

  it("requires the private host and constant-time bearer token", async () => {
    const { server, url } = await listen(async () => ({ chunks: [chunk()], truncated: false }));
    expect((await post(url, { query: "pubky" }, { authorization: "" })).status).toBe(401);
    expect((await post(url, { query: "pubky" }, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post(url, { query: "pubky" })).status).toBe(200);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("serves the existing client with Pubky query expansion and public, released sources only", async () => {
    const embed = vi.fn<Embedder["embed"]>().mockResolvedValue([[1]]);
    const search = vi.spyOn(KnowledgeStore.prototype, "hybridSearch").mockResolvedValue({
      chunks: [
        chunk({ status: "released" }),
        chunk({ source_id: "excluded", confidentiality: "excluded", content: "internal" }),
        chunk({ source_id: "proposal", status: "proposal" }),
      ],
      truncated: false,
    });
    const server = listenKnowledge({
      pool: {} as never,
      token: TOKEN,
      privateHost: "127.0.0.1",
      port: 0,
      embedder: { modelId: "fixture", dim: 1, embed },
    });
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("not listening");
      const client = createRemoteKnowledgeClient({ baseUrl: "http://127.0.0.1:" + address.port, token: TOKEN });
      const payload = await client.search("pkdns", 3);
      expect(embed).toHaveBeenCalledWith(["pkdns pkdns pkarr"]);
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({
          query: "pkdns",
          k: 3,
          statuses: ["canonical", "released"],
          confidentiality: "public",
        }),
      );
      expect(payload).toEqual({
        audience: "public",
        chunks: [
          {
            title: "intro",
            url: "https://pubky.org/docs/intro.md",
            source_id: "docs-intro",
            corpus_version: "2026-09",
            snippet: "Public Pubky documentation.",
          },
        ],
        truncated: true,
      });
    } finally {
      search.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("rate-limits a caller at ten requests per second", async () => {
    const { server, url } = await listen(
      async () => ({ chunks: [chunk()], truncated: false }),
      () => 1_000,
    );
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await post(url, { query: "pubky" })).status);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it("rejects extra request fields and clamps k", async () => {
    const retrieve = vi.fn<NonNullable<KnowledgeRetrievalOptions["retrieve"]>>(async () => ({
      chunks: [chunk()],
      truncated: false,
    }));
    const { server, url } = await listen(retrieve);
    expect((await post(url, { query: "pubky", extra: true })).status).toBe(400);
    expect((await post(url, { query: "pubky", k: 7 })).status).toBe(400);
    expect((await post(url, { query: "pubky", k: 6 })).status).toBe(200);
    expect(retrieve).toHaveBeenCalledWith("pubky", 6);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("counts visibility drops from the same filter used for the response", () => {
    const details = publicKnowledgePayloadDetails({
      chunks: [
        chunk(),
        chunk({ source_id: "private", confidentiality: "private" }),
        chunk({ source_id: "draft", status: "draft" }),
        chunk({ source_id: "http", source_url: "http://pubky.org/docs/http.md" }),
      ],
      truncated: false,
    });
    expect(details.payload.chunks.map((item) => item.source_id)).toEqual(["docs-intro"]);
    expect(details.droppedByVisibility).toBe(3);
  });

  it("enforces public sources, HTTPS, one source, and the byte cap", () => {
    const payload = publicKnowledgePayload({
      chunks: [
        chunk({ source_id: "private", status: "opinion" }),
        chunk({ source_id: "http", source_url: "http://pubky.org/docs/http.md" }),
        chunk({ source_id: "docs-intro", content: "a".repeat(250) }),
        chunk({ source_id: "second", source_url: "https://pubky.org/docs/second.md" }),
      ],
      truncated: false,
    });
    expect(payload.audience).toBe("public");
    expect(payload.chunks.map((item) => item.source_id)).toEqual(["docs-intro", "second"]);
    expect(payload.chunks.every((item) => item.snippet.length <= 240)).toBe(true);
  });

  it("returns upstream unavailable on the server deadline", async () => {
    const { server, url } = await listen(() => new Promise(() => undefined));
    const response = await post(url, { query: "pubky" });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "UPSTREAM_UNAVAILABLE" });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }, 4_000);
});
