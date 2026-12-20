import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { matchingSource, stubSearch } from "../../../tests/helpers/knowledge-search.js";
import type { Config } from "./config.js";
import { Store } from "./db.js";
import { FALLBACK_KIND } from "./fallback.js";
import { InjectionDetector } from "./injection-detector.js";
import type { SearchKnowledgeResult } from "./knowledge/tool.js";
import { Nexus } from "./nexus.js";
import {
  queueReapedTimeoutFallback,
  reasonOne,
  reapDeadlineFallbacks,
  replacePostIdFromWorkPayload,
} from "./reason.js";
import * as tags from "./tags-propose.js";
import { completionJson, startFakeOpenAI } from "../../../tests/fake-openai.js";
import type { PostView } from "./types.js";

const USER = "1111111111111111111111111111111111111111111111111111";
const BOT = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const DB = process.env.DATABASE_URL ?? "postgres://127.0.0.1:5432/jeb_vitest";

const post = (author: string, id: string) => `pubky://${author}/pub/pubky.app/posts/${id}`;

function listen(handler: (url: URL, res: import("node:http").ServerResponse) => void): Promise<{
  server: Server;
  url: string;
}> {
  const server = createServer((req, res) => {
    handler(new URL(req.url ?? "/", "http://127.0.0.1"), res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((r) => server.close(() => r()));
}

function view(author: string, id: string, content: string): PostView {
  const uri = post(author, id);
  return {
    details: { content, id, indexed_at: 1, author, kind: "short", uri },
    relationships: { replied: null, mentioned: [BOT] },
  };
}

function modelCfg(over: Partial<Config> = {}): Config {
  return {
    cannedReply: undefined,
    blocklist: new Set<string>(),
    knownBots: new Set<string>(),
    maxRepliesPerThread: 12,
    maxTurnsPerUserPerThread: 6,
    maxPerUserPerHour: 100,
    dailyTokenBudget: 2_000_000,
    userDailyTokenBudget: 2_000_000,
    modelMaxOutputTokens: 4_096,
    modelDelayMs: 0,
    model: "gpt-4o-mini",
    modelTimeoutMs: 2_000,
    answerBudgetMs: 8_000,
    replyDeadlineMs: 240_000,
    toolMaxSteps: 4,
    scoutUrl: "https://nexus-scout.pubky.app",
    scoutTimeoutMs: 2_000,
    scoutLimitMax: 50,
    scoutEnabled: false,
    scoutClaimantCap: 12,
    webProvider: "off",
    ...over,
  } as Config;
}

async function freshJob(
  store: Store,
  mentionUri: string,
  author: string,
  payload: Record<string, unknown> = { mentionKey: mentionUri },
) {
  await store.pool.query("DELETE FROM work_queue WHERE mention_key = $1", [mentionUri]);
  await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [mentionUri]);
  await store.pool.query("DELETE FROM evidence WHERE mention_key = $1", [mentionUri]);
  await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [mentionUri]);
  expect(await store.claim(mentionUri, author, BOT)).toBe("claimed");
  await store.enqueueWork(mentionUri, author, "mention", payload);
  const queued = await store.pool.query<{ id: string; mention_key: string; author: string }>(
    "SELECT id, mention_key, author FROM work_queue WHERE mention_key = $1",
    [mentionUri],
  );
  return {
    id: Number(queued.rows[0].id),
    mention_key: queued.rows[0].mention_key,
    author: queued.rows[0].author,
  };
}

describe("guaranteed fallback reply", () => {
  let store: Store;
  afterEach(async () => {
    vi.restoreAllMocks();
    await store?.close();
  });

  it("model 500 after retry publishes exactly one fallback reply", async () => {
    const id = "FALLBACK50001";
    const uri = post(USER, id);
    const leaf = view(USER, id, `based on my social graph, who should I follow pubky${BOT}`);
    const fake = await startFakeOpenAI({ handler: () => ({ status: 500, json: {} }) });
    const { server, url } = await listen((u, res) => {
      if (u.pathname.endsWith("/details")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: "Uma", id: USER, bio: "human" }));
        return;
      }
      if (u.pathname.includes(leaf.details.id)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(leaf));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    store = new Store(DB);
    await store.migrate();
    try {
      const job = await freshJob(store, uri, USER);
      await reasonOne(
        modelCfg({ modelApiKey: "sk-test", modelBaseUrl: fake.url }),
        store,
        new Nexus(url, 2000),
        new InjectionDetector(),
        BOT,
        job,
      );
      const pubs = await store.pool.query<{ content: string; n: number }>(
        `SELECT content, COUNT(*) OVER ()::int AS n FROM publish_requests WHERE mention_key = $1 AND status IN ('queued', 'retry', 'publishing', 'published')`,
        [uri],
      );
      expect(pubs.rows).toHaveLength(1);
      expect(pubs.rows[0]?.n).toBe(1);
      expect(pubs.rows[0]?.content).toMatch(/couldn't finish|didn't complete|follow graph|narrower/i);
      expect((await store.get(uri))?.fallback_reason).toBe("model_error");
      expect((await store.get(uri))?.status).toBe("processing");
      const ev = await store.pool.query<{ kind: string | null; fallback_reason: string | null }>(
        "SELECT kind, fallback_reason FROM evidence WHERE mention_key = $1 ORDER BY id DESC LIMIT 1",
        [uri],
      );
      expect(ev.rows[0]?.kind).toBe(FALLBACK_KIND);
      expect(ev.rows[0]?.fallback_reason).toBe("model_error");
    } finally {
      await closeServer(server);
      await new Promise<void>((r) => fake.server.close(() => r()));
    }
  });

  async function runModelReply(id: string, status: number, extra: Partial<Config>, searchResult = matchingSource()) {
    stubSearch(searchResult);
    const uri = post(USER, id);
    const leaf = view(USER, id, `what is pubky ${BOT}`);
    const fake = await startFakeOpenAI({
      handler: () => ({
        status,
        json:
          status === 200
            ? completionJson("A grounded answer.")
            : {
                error: {
                  message: status === 401 ? "bad key" : "overloaded",
                  type: status === 401 ? "invalid_authentication_error" : "engine_overloaded_error",
                },
              },
      }),
    });
    const { server, url } = await listen((u, res) => {
      if (u.pathname.endsWith("/details")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: "Uma", id: USER, bio: "human" }));
        return;
      }
      if (u.pathname.includes(leaf.details.id)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(leaf));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    store = new Store(DB);
    await store.migrate();
    try {
      const job = await freshJob(store, uri, USER);
      await reasonOne(
        modelCfg({ modelApiKey: "sk-test", modelBaseUrl: fake.url, ...extra }),
        store,
        new Nexus(url, 2000),
        new InjectionDetector(),
        BOT,
        job,
      );
      const pubs = await store.pool.query<{
        content: string;
        categories: string[];
        model: string | null;
        tokens: number | null;
        phase_ms: unknown;
        voice_violations: unknown[];
        tool_trace: unknown[];
        quota_notice: string | null;
      }>(
        `SELECT p.content, p.categories, e.model, e.tokens, e.phase_ms, e.voice_violations, e.tool_trace, e.quota_notice
           FROM publish_requests p JOIN evidence e ON e.id = p.evidence_id
          WHERE p.mention_key = $1 AND p.status IN ('queued', 'retry', 'publishing', 'published')`,
        [uri],
      );
      // The weekly feedback classifier calls the model (without tools) before the answer does.
      return {
        models: fake.bodies.filter((b) => Boolean(b.tools)).map((b) => b.model),
        pubs: pubs.rows.length,
        reply: pubs.rows[0],
        reason: (await store.get(uri))?.fallback_reason,
      };
    } finally {
      await closeServer(server);
      await new Promise<void>((r) => fake.server.close(() => r()));
    }
  }

  it.each([
    ["knowledge_unavailable", { error: "knowledge unavailable", reason: "private error" }, "couldn't check my sources"],
    ["knowledge_empty", { chunks: [], truncated: false }, "couldn't find a matching source"],
  ] satisfies Array<[string, SearchKnowledgeResult, string]>)(
    "queues one fixed reply without proposing or applying tags on %s",
    async (failure, search, message) => {
      // Vitest skips modelProposeTags, so observe both tag boundaries directly.
      const propose = vi.spyOn(tags, "composeReplyTags").mockResolvedValue(["recovery"]);
      const enqueue = vi.spyOn(tags, "enqueueAnsweredArtifactTags").mockResolvedValue(undefined);
      const out = await runModelReply(
        "FALLBACKKNOW1",
        429,
        { modelFallback: "kimi-k3", maxTurnsPerUserPerThread: 1 },
        search,
      );
      expect(out.models).toEqual([]);
      expect(propose).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(out.pubs).toBe(1);
      expect(out.reply?.content).toContain(message);
      expect(out.reply?.content).toContain("last reply to you in this thread");
      expect(out.reply?.content).not.toContain("private error");
      expect(out.reply).toMatchObject({
        categories: [],
        model: null,
        tokens: 0,
        phase_ms: { model: 0 },
        voice_violations: [],
        quota_notice: "user_turn_cap",
      });
      expect(out.reply?.tool_trace).toContainEqual({ knowledge: failure });
      expect(out.reason).toBeNull();
    },
  );

  it("keeps model attribution and both tagging paths for a grounded answer", async () => {
    const propose = vi.spyOn(tags, "composeReplyTags").mockResolvedValue(["recovery"]);
    const enqueue = vi.spyOn(tags, "enqueueAnsweredArtifactTags").mockResolvedValue(undefined);
    const out = await runModelReply("FALLBACKKNOW2", 200, {});
    expect(out.models).toEqual(["gpt-4o-mini"]);
    expect(out.reply).toMatchObject({ content: "A grounded answer.", model: "gpt-4o-mini", categories: ["recovery"] });
    expect(out.reply?.voice_violations).toContainEqual(expect.objectContaining({ rule: "length_target" }));
    expect(propose).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        targetUri: post(USER, "FALLBACKKNOW2"),
        labels: ["recovery"],
      }),
    );
  });

  it("primary and fallback both 429: one primary+fallback pair, then exactly one canned reply", async () => {
    const out = await runModelReply("FALLBACK42901", 429, { model: "kimi-k3.1-pro", modelFallback: "kimi-k3" });
    expect(out.models).toEqual(["kimi-k3.1-pro", "kimi-k3"]);
    expect(out.pubs).toBe(1);
    expect(out.reason).toBe("model_error");
  });

  it("401 with a fallback configured: one request, no fallback, no whole-answer retry", async () => {
    const out = await runModelReply("FALLBACK40101", 401, { model: "kimi-k3.1-pro", modelFallback: "kimi-k3" });
    expect(out.models).toEqual(["kimi-k3.1-pro"]);
    expect(out.pubs).toBe(1);
  });

  it("without a fallback the existing whole-answer retry is unchanged", async () => {
    const out = await runModelReply("FALLBACK42902", 429, { model: "kimi-k3.1-pro" });
    expect(out.models).toEqual(["kimi-k3.1-pro", "kimi-k3.1-pro"]);
    expect(out.pubs).toBe(1);
  });

  it("deadline watchdog inserts one timeout fallback and cancels a hanging model", async () => {
    const id = "FALLBACKHANG1";
    const uri = post(USER, id);
    const leaf = view(USER, id, `who should I follow pubky${BOT}`);
    const fake = await startFakeOpenAI({ handler: () => ({ hang: true }) });
    const { server, url } = await listen((u, res) => {
      if (u.pathname.endsWith("/details")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: "Uma", id: USER, bio: "human" }));
        return;
      }
      if (u.pathname.includes(leaf.details.id)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(leaf));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    store = new Store(DB);
    await store.migrate();
    const aborts = new Map<string, AbortController>();
    try {
      const replacementPostId = "0035N9BXXT9VH";
      const job = await freshJob(store, uri, USER, {
        mentionKey: uri,
        replace_post_id: replacementPostId,
      });
      const running = reasonOne(
        modelCfg({ modelApiKey: "sk-test", modelBaseUrl: fake.url, modelTimeoutMs: 30_000, answerBudgetMs: 60_000 }),
        store,
        new Nexus(url, 2000),
        new InjectionDetector(),
        BOT,
        job,
        undefined,
        aborts,
      );
      const started = Date.now();
      while (!aborts.has(uri) && Date.now() - started < 4_000) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(aborts.has(uri)).toBe(true);
      await store.pool.query(`UPDATE handled_mentions SET created_at = now() WHERE mention_key <> $1`, [uri]);
      await store.pool.query(`UPDATE work_queue SET created_at = now() WHERE mention_key <> $1`, [uri]);
      await store.pool.query(
        `UPDATE handled_mentions SET created_at = now() - interval '10 minutes' WHERE mention_key = $1`,
        [uri],
      );
      await store.pool.query(
        `UPDATE work_queue SET created_at = now() - interval '10 minutes' WHERE mention_key = $1`,
        [uri],
      );
      const n = await reapDeadlineFallbacks(store, 1_000, aborts);
      expect(n).toBe(1);
      await running;
      const pubs = await store.pool.query<{ content: string; n: number; replace_post_id: string | null }>(
        `SELECT content, replace_post_id, COUNT(*) OVER ()::int AS n
         FROM publish_requests
         WHERE mention_key = $1 AND status IN ('queued', 'retry', 'publishing', 'published')`,
        [uri],
      );
      expect(pubs.rows).toHaveLength(1);
      expect(pubs.rows[0]?.n).toBe(1);
      expect(pubs.rows[0]?.content).toMatch(/time|narrower/i);
      expect(pubs.rows[0]?.replace_post_id).toBe(replacementPostId);
      expect((await store.get(uri))?.fallback_reason).toBe("timeout");
      const ev = await store.pool.query<{ kind: string | null }>(
        "SELECT kind FROM evidence WHERE mention_key = $1 ORDER BY id DESC LIMIT 1",
        [uri],
      );
      expect(ev.rows[0]?.kind).toBe(FALLBACK_KIND);
    } finally {
      await closeServer(server);
      await new Promise<void>((r) => fake.server.close(() => r()));
    }
  });

  it("stale-work fallback preserves the newest replacement target", async () => {
    const uri = post(USER, "FALLBACKREAP1");
    const replacementPostId = "0035N9BXXT9VH";
    store = new Store(DB);
    await store.migrate();
    const job = await freshJob(store, uri, USER, {
      mentionKey: uri,
      replace_post_id: replacementPostId,
    });
    await store.mark(uri, "processing", { rootUri: uri });
    await store.finishWork(job.id, "failed");

    const reader = { post: async () => view(USER, "FALLBACKREAP1", "question") };
    expect(await queueReapedTimeoutFallback(store, uri, reader)).toBe(true);
    const publish = await store.pool.query<{ replace_post_id: string | null }>(
      `SELECT replace_post_id
       FROM publish_requests
       WHERE mention_key = $1
       ORDER BY id DESC
       LIMIT 1`,
      [uri],
    );
    expect(publish.rows[0]?.replace_post_id).toBe(replacementPostId);
  });
});

describe("replacePostIdFromWorkPayload", () => {
  it("reads a 13-character id and ignores answering fields", () => {
    expect(replacePostIdFromWorkPayload({ mentionKey: "x", replace_post_id: "0035n9bxxt9vg" })).toBe("0035N9BXXT9VG");
    expect(replacePostIdFromWorkPayload({ mentionKey: "x" })).toBeNull();
    expect(replacePostIdFromWorkPayload(null)).toBeNull();
  });
});
