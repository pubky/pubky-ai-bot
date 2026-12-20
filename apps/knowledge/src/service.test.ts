import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposeLocalEmbeddings, warmLocalEmbeddings } from "@pubky/bot-kit/knowledge/embed";
import { knowledgeProbeOrigin } from "./address.js";
import { assertReadOnly } from "./read-only.js";
import { knowledgeConfigFromEnv, startKnowledge } from "./service.js";
import { KnowledgeStartupError } from "./startup-error.js";

vi.mock("./read-only.js", () => ({ assertReadOnly: vi.fn<typeof assertReadOnly>() }));
vi.mock("@pubky/bot-kit/knowledge/embed", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@pubky/bot-kit/knowledge/embed")>()),
  warmLocalEmbeddings: vi.fn<typeof warmLocalEmbeddings>(),
  disposeLocalEmbeddings: vi.fn<typeof disposeLocalEmbeddings>(),
}));

const TOKEN = "t".repeat(32);
const unrelatedCredentials = [
  "PUBKY_BOT_SECRET_KEY_HEX",
  "PUBKY_BOT_SECRET_KEY_FILE",
  "PUBKY_BOT_MNEMONIC",
  "JEB_SIGNUP_TOKEN",
  "JEB_GITHUB_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "ADMIN_TOKEN",
  "JEB_ADMIN_TOKEN",
  "JEB_NLQ_TOKEN",
  "JEB_MODEL_API_KEY",
  "PUBCHI_SELF_HOSTED_BRAIN_API_KEY",
  "JEB_BRAVE_API_KEY",
  "OPENAI_API_KEY",
  "MOONSHOT_API_KEY",
  "ANTHROPIC_API_KEY",
  "JEB_DATABASE_URL",
  "JEB_DB_URL_INGEST",
  "JEB_DB_URL_REASON",
  "JEB_DB_URL_PUBLISH",
  "PUBCHI_RUNTIME_DATABASE_URL",
  "PUBCHI_MIGRATOR_DATABASE_URL",
];

beforeEach(() => {
  vi.mocked(assertReadOnly).mockResolvedValue(undefined);
  for (const name of unrelatedCredentials) vi.stubEnv(name, undefined);
  vi.stubEnv("DATABASE_URL", "postgres://reader@localhost/corpus");
  vi.stubEnv("PUBCHI_KNOWLEDGE_TOKEN", TOKEN);
  vi.stubEnv("JEB_KNOWLEDGE_PRIVATE_HOST", "knowledge.internal");
  vi.stubEnv("JEB_KNOWLEDGE_PORT", undefined);
  vi.stubEnv("JEB_KNOWLEDGE_BIND", undefined);
  vi.stubEnv("JEB_EMBED_PROVIDER", undefined);
  vi.stubEnv("JEB_EMBED_MODEL", undefined);
  vi.stubEnv("JEB_EMBED_API_KEY", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("knowledge service configuration", () => {
  it("listens on loopback by default and accepts an explicit container binding", () => {
    expect(knowledgeConfigFromEnv()).toMatchObject({ bind: "127.0.0.1", port: 8091, local: true });
    vi.stubEnv("JEB_KNOWLEDGE_BIND", "0.0.0.0");
    vi.stubEnv("JEB_KNOWLEDGE_PORT", "9080");
    expect(knowledgeConfigFromEnv()).toMatchObject({ bind: "0.0.0.0", port: 9080 });
  });

  it.each([
    ["localhost", "localhost"],
    ["0.0.0.0", "127.0.0.1"],
    ["192.0.2.10", "192.0.2.10"],
    ["::", "[::1]"],
    ["::1", "[::1]"],
    ["2001:db8::7", "[2001:db8::7]"],
  ])("probes the listening interface for %s and normalizes the port", (bind, host) => {
    vi.stubEnv("JEB_KNOWLEDGE_BIND", " " + bind + " ");
    vi.stubEnv("JEB_KNOWLEDGE_PORT", " 9100 ");
    expect(knowledgeConfigFromEnv()).toMatchObject({ bind, port: 9100 });
    expect(knowledgeProbeOrigin()).toBe(`http://${host}:9100`);
    vi.stubEnv("JEB_KNOWLEDGE_PORT", " ");
    expect(knowledgeProbeOrigin()).toBe(`http://${host}:8091`);
  });

  it.each(unrelatedCredentials)("refuses %s before connecting or warming the model", (name) => {
    for (const value of ["", "sensitive-value"]) {
      vi.stubEnv(name, value);
      expect(knowledgeConfigFromEnv).toThrow(/key material|non-retrieval credentials/);
    }
    expect(assertReadOnly).not.toHaveBeenCalled();
    expect(warmLocalEmbeddings).not.toHaveBeenCalled();
  });

  it.each([
    ["DATABASE_URL", ""],
    ["DATABASE_URL", "https://example.test"],
    ["PUBCHI_KNOWLEDGE_TOKEN", " " + TOKEN.slice(1) + " "],
    ["JEB_KNOWLEDGE_PRIVATE_HOST", ""],
    ["JEB_KNOWLEDGE_BIND", "http://localhost:8091"],
    ["JEB_KNOWLEDGE_BIND", "fe80::1%eth0"],
    ["JEB_KNOWLEDGE_BIND", "remote.example"],
    ["JEB_KNOWLEDGE_PORT", "0"],
    ["JEB_KNOWLEDGE_PORT", "65536"],
    ["JEB_KNOWLEDGE_PORT", "1.5"],
    ["JEB_EMBED_PROVIDER", "unsupported"],
  ])("rejects invalid %s", (name, invalid) => {
    vi.stubEnv(name, invalid);
    expect(knowledgeConfigFromEnv).toThrow(name);
  });
});

describe("knowledge service lifecycle", () => {
  it("closes the pool without warming or listening if the database role is unsafe", async () => {
    vi.mocked(assertReadOnly).mockRejectedValueOnce(new KnowledgeStartupError("unsafe_database_role"));
    await expect(startKnowledge({ ...knowledgeConfigFromEnv(), port: 0 })).rejects.toMatchObject({
      reason: "unsafe_database_role",
    });
    expect(warmLocalEmbeddings).not.toHaveBeenCalled();
    expect(vi.mocked(assertReadOnly).mock.calls[0]?.[0].ended).toBe(true);
  });

  it("does not serve traffic if the local embedder cannot load", async () => {
    vi.mocked(warmLocalEmbeddings).mockRejectedValueOnce(new Error("missing embedding files"));
    await expect(startKnowledge({ ...knowledgeConfigFromEnv(), port: 0 })).rejects.toMatchObject({
      reason: "embedding_warmup",
    });
    expect(disposeLocalEmbeddings).toHaveBeenCalledTimes(1);
    expect(vi.mocked(assertReadOnly).mock.calls[0]?.[0].ended).toBe(true);
  });

  it("warms before listening and checks access on each readiness request, independent of Host", async () => {
    const service = await startKnowledge({ ...knowledgeConfigFromEnv(), port: 0 });
    const pool = vi.mocked(assertReadOnly).mock.calls[0]![0];
    try {
      expect(pool.options.max).toBe(4);
      expect(warmLocalEmbeddings).toHaveBeenCalledTimes(1);
      const address = service.server.address();
      if (!address || typeof address === "string") throw new Error("missing address");
      const url = "http://127.0.0.1:" + address.port;
      expect((await fetch(url + "/healthz")).status).toBe(200);
      expect(assertReadOnly).toHaveBeenCalledTimes(1);
      expect((await fetch(url + "/readyz")).status).toBe(200);
      vi.mocked(assertReadOnly).mockRejectedValueOnce(new Error("sensitive database failure"));
      const failed = await fetch(url + "/readyz");
      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({ error: "UPSTREAM_UNAVAILABLE" });
      expect(assertReadOnly).toHaveBeenCalledTimes(3);
      const retrieved = await fetch(url + "/internal/knowledge/retrieve", {
        method: "POST",
        headers: { authorization: "Bearer " + TOKEN },
        body: JSON.stringify({ query: "pubky" }),
      });
      expect(retrieved.status).toBe(401);
    } finally {
      await service.close();
    }
    expect(pool.ended).toBe(true);
    expect(service.server.listening).toBe(false);
    expect(disposeLocalEmbeddings).toHaveBeenCalledTimes(1);
  });

  it("requires remote embedding credentials and skips local warmup for a remote provider", async () => {
    vi.stubEnv("JEB_EMBED_PROVIDER", "openai-compatible");
    vi.stubEnv("JEB_EMBED_MODEL", "test-model");
    await expect(startKnowledge({ ...knowledgeConfigFromEnv(), port: 0 })).rejects.toThrow(/JEB_EMBED_API_KEY/);
    vi.stubEnv("JEB_EMBED_API_KEY", "test-embedding-key");
    const service = await startKnowledge({ ...knowledgeConfigFromEnv(), port: 0 });
    try {
      expect(service.server.listening).toBe(true);
      expect(warmLocalEmbeddings).not.toHaveBeenCalled();
    } finally {
      await service.close();
    }
    expect(disposeLocalEmbeddings).not.toHaveBeenCalled();
  });
});
