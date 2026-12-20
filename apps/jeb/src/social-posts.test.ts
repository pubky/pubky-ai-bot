import { readFile } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Store } from "./db.js";
import { ingestOne } from "./ingest.js";
import { Nexus, walkAncestors } from "./nexus.js";
import { queueReapedTimeoutFallback, reapDeadlineFallbacks, reasonOne, type WorkItem } from "./reason.js";
import { applyWorkOutcome } from "./engine/queue/reason-loop.js";
import { InjectionDetector } from "./injection-detector.js";
import { parsePostUri, postIdentityKey, samePost, type PostView } from "./types.js";
import { gatherProjectCandidates } from "./weekly/gather.js";
import { renderFeedbackArticle } from "./weekly/feedback-article.js";
import { existingFeedbackUris, upsertFeedbackItem } from "./weekly/store.js";
import type { Config } from "./config.js";

// Real reader regression: this December 3 mention was delivered by the v0 Nexus API with a v1 URI.
const author = "a5c5o4eocnk98c7u4fcayrduwgbu5kqy7qphcfs7trxqbcxcngko";
const bot = "9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y";
const id = "00363DRJZP1EC";
const legacy = `pubky://${author}/pub/pubky.app/posts/${id}`;
const social = `pubky://${author}/pub/social/v1/posts/${id}`;
const indexedAt = 1796288786602;
const post: PostView = {
  details: { author, id, uri: social, content: `pubky${bot} Wdyt?`, indexed_at: indexedAt, kind: "short" },
};
const nexus = new Nexus("http://localhost", 1000);
afterEach(() => vi.unstubAllGlobals());

function serve(body: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(body)),
  );
}

describe("mixed-epoch public post references", () => {
  it("maps only recognized public objects to the historical database key", () => {
    expect(postIdentityKey(social)).toBe(legacy);
    expect(samePost(social, legacy)).toBe(true);
    for (const invalid of [
      social + "/00363DRJZP1ED.json",
      social + "/",
      social + "?x=1",
      " " + social,
      social.replace("/pub/", "/priv/"),
      social.replace(author, "1".repeat(52)),
    ]) {
      expect(() => parsePostUri(invalid)).toThrow("Not a canonical post URI");
    }
  });

  it("binds the returned object to the requested owner and ID and preserves its public URI", async () => {
    serve(post);
    expect((await nexus.post(legacy))?.details.uri).toBe(social);
    expect(await nexus.post(legacy.replace(id, "00363DRJZP1ED"))).toBeNull();
    serve({ details: { ...post.details, author: bot } });
    expect(await nexus.post(legacy)).toBeNull();
    serve([{ details: { ...post.details, id: "00363DRJZP1ED" } }]);
    expect(await nexus.streamPosts()).toEqual([]);
  });

  it("walks mixed-epoch ancestors and recognizes the same ancestor spelled twice", async () => {
    const parent = legacy.replace(author, bot);
    const parentView = {
      ...post,
      details: { ...post.details, uri: parent, author: bot },
      relationships: { replied: legacy },
    };
    serve(parentView);
    const result = await walkAncestors(nexus, { ...post, relationships: { replied: parent } });
    expect(result.chain.map((p) => p.details.uri)).toEqual([social, parent]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([404, 200, 503])("keeps the available chain when a grandparent is unavailable (%i)", async (status) => {
    const parent = legacy.replace(author, bot);
    const grandId = "003641VSSK0KG";
    const grand = social.replace(id, grandId);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            details: { ...post.details, uri: parent, author: bot },
            relationships: { replied: grand },
          }),
        )
        .mockResolvedValueOnce(
          Response.json(
            {
              details: { ...post.details, uri: grand, id: grandId, deleted: true },
            },
            { status },
          ),
        ),
    );
    const walked = await walkAncestors(nexus, { ...post, relationships: { replied: parent } });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(walked.chain.map((p) => p.details.uri)).toEqual([social, parent]);
    expect(walked.unresolvedParent).toBe(true);
  });

  it("omits deleted posts from both post reads and streams", async () => {
    const deleted = { details: { ...post.details, deleted: true } };
    for (const api of [nexus, new Nexus("http://localhost", 1000, "v1")]) {
      serve(deleted);
      expect(await api.post(social)).toBeNull();
      serve([deleted]);
      expect(await api.streamPosts()).toEqual([]);
      expect(await api.postReplies(author, id, 10)).toEqual([]);
    }
    serve({ posts: [post, deleted] });
    expect(await nexus.postReplies(author, id, 10)).toEqual({ posts: [post] });
  });

  it("merges weekly tag, author and mention discovery and links the observed source", async () => {
    const fake = new Nexus("http://localhost", 1000);
    vi.spyOn(fake, "searchPostsByTag").mockResolvedValue([{ post_key: `${author}:${id}`, score: 2 }]);
    vi.spyOn(fake, "streamPosts").mockResolvedValue([post]);
    vi.spyOn(fake, "notifications").mockResolvedValue([
      { timestamp: indexedAt, body: { type: "mention", mentioned_by: author, post_uri: social } },
    ]);
    vi.spyOn(fake, "post").mockImplementation(async (uri) => ({ details: { ...post.details, uri } }));
    const result = await gatherProjectCandidates({
      cfg: {} as Config,
      nexus: fake,
      projects: [{ id: "test", name: "Test", status: "active", tags: ["test"], pubky_ids: [author], aliases: [] }],
      botPk: bot,
      sinceMs: indexedAt - 1000,
      untilMs: indexedAt + 1000,
    });
    expect(result).toHaveLength(1);
    expect(result[0]?.uri).toBe(social);
    const article = renderFeedbackArticle({
      weekKey: "2026-W49",
      appUrl: "https://pubky.app",
      corrections: [],
      items: [
        {
          id: 1,
          post_uri: social,
          author_pk: author,
          kinds: ["advice"],
          quote: "Wdyt?",
          detected_at: new Date(indexedAt),
          week_key: "2026-W49",
          source: "classifier",
          included_in_post_uri: null,
        },
      ],
    });
    expect(article.body).toContain(`https://pubky.app/post/${author}/${id}`);
  });
});

describe("durable post identity", () => {
  const store = new Store(process.env.DATABASE_URL!);
  async function clearRegressionRows() {
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [legacy]);
    await store.pool.query("DELETE FROM work_queue WHERE mention_key = $1", [legacy]);
    await store.pool.query("DELETE FROM evidence WHERE mention_key = $1", [legacy]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [legacy]);
    await store.pool.query("DELETE FROM feedback_items WHERE post_key = $1", [legacy]);
  }

  beforeAll(async () => {
    await store.migrate();
    await clearRegressionRows();
  });
  afterAll(async () => {
    try {
      await clearRegressionRows();
    } finally {
      await store.close();
    }
  });

  describe("mention source availability", () => {
    afterEach(clearRegressionRows);
    const cfg = {
      blocklist: new Set<string>(),
      workMaxAttempts: 1,
      model: "canned",
      cannedReply: "Test response.",
      maxRepliesPerThread: 12,
      maxPerUserPerHour: 100,
      modelDelayMs: 0,
      dailyTokenBudget: 10_000_000,
      userDailyTokenBudget: 1_000_000,
    } as Config;
    const notification = (uri: string) => ({
      timestamp: indexedAt,
      body: { type: "mention", post_uri: uri, mentioned_by: author },
    });

    async function processSource(response: Response) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ name: "User", id: author, bio: "" })).mockResolvedValueOnce(response),
      );
      const {
        rows: [job],
      } = await store.pool.query<WorkItem>(
        `UPDATE work_queue SET status = 'claimed', claimed_at = now()
         WHERE mention_key = $1 AND status = 'queued' RETURNING *, $2::text AS source_uri`,
        [legacy, social],
      );
      expect(job).toBeDefined();
      const outcome = await reasonOne(cfg, store, nexus, new InjectionDetector(), bot, job);
      await applyWorkOutcome(store, job, outcome ?? { status: "complete" }, cfg.workMaxAttempts);
    }

    it.each([404, 200])("skips a deleted mention once across a restart and a v0 replay (%i)", async (status) => {
      await ingestOne(store, bot, notification(social));
      await processSource(Response.json({ details: { ...post.details, deleted: true } }, { status }));
      const restarted = new Store(process.env.DATABASE_URL!);
      try {
        await ingestOne(restarted, bot, notification(legacy));
        const row = await restarted.pool.query(
          "SELECT status, skip_reason FROM handled_mentions WHERE mention_key = $1",
          [legacy],
        );
        expect(row.rows).toEqual([{ status: "skipped", skip_reason: "post_deleted" }]);
        expect(
          (await restarted.pool.query("SELECT status FROM work_queue WHERE mention_key = $1", [legacy])).rows,
        ).toEqual([{ status: "done" }]);
        expect(
          (await restarted.pool.query("SELECT id FROM publish_requests WHERE mention_key = $1", [legacy])).rows,
        ).toEqual([]);
      } finally {
        await restarted.close();
      }
    });

    it("leaves an unread mention for the worker after a long pause, then answers once on recovery", async () => {
      await ingestOne(store, bot, notification(social));
      await store.pool.query("UPDATE work_queue SET created_at = now() - interval '1 day' WHERE mention_key = $1", [
        legacy,
      ]);
      await reapDeadlineFallbacks(store, 60_000, new Map());
      await processSource(Response.json({}, { status: 503 }));
      await reapDeadlineFallbacks(store, 60_000, new Map());
      await processSource(Response.json({ ...post, relationships: { mentioned: [bot] } }));
      await ingestOne(store, bot, notification(legacy));
      const pubs = await store.pool.query("SELECT parent_uri, content FROM publish_requests WHERE mention_key = $1", [
        legacy,
      ]);
      expect(pubs.rows).toEqual([{ parent_uri: social, content: cfg.cannedReply }]);
    });

    it("sends a recovered orphan through opt-out policy before any publish", async () => {
      await store.setUserOptOut(author, "no replies");
      try {
        expect(await store.claim(legacy, author, bot, social)).toBe("claimed");
        serve(post);
        expect(await queueReapedTimeoutFallback(store, legacy, nexus)).toBe(false);
        await processSource(Response.json(post));
        expect(await store.get(legacy)).toMatchObject({ status: "skipped", skip_reason: "optout" });
        expect(await store.hasActivePublish(legacy)).toBe(false);
      } finally {
        await store.setUserOptIn(author);
      }
    });

    it("keeps the watchdog out until conversation policy finishes", async () => {
      await ingestOne(store, bot, notification(social));
      await store.pool.query("UPDATE work_queue SET created_at = now() - interval '1 day' WHERE mention_key = $1", [
        legacy,
      ]);
      const duringPolicy = vi.spyOn(store, "publishedInThread").mockImplementationOnce(async () => {
        await reapDeadlineFallbacks(store, 60_000, new Map());
        return 0;
      });
      try {
        await processSource(
          Response.json({
            details: { ...post.details, content: "Reply to another user" },
            relationships: { replied: legacy.replace(id, "00363DRJZP1ED") },
          }),
        );
        expect(duringPolicy).toHaveBeenCalledOnce();
        expect(await store.get(legacy)).toMatchObject({ status: "skipped", skip_reason: "unaddressed" });
        expect(await store.hasActivePublish(legacy)).toBe(false);
      } finally {
        duringPolicy.mockRestore();
      }
    });

    it("leaves unverified exhausted work failed across sweeps", async () => {
      await ingestOne(store, bot, notification(social));
      await store.pool.query(
        `UPDATE work_queue SET status = 'claimed', attempts = 1,
        claimed_at = now() - interval '1 day' WHERE mention_key = $1`,
        [legacy],
      );
      const { exhaustedKeys } = await store.reapStaleWork(60_000, 1);
      expect(exhaustedKeys).toContain(legacy);
      serve(post);
      for (let i = 0; i < 2; i++) expect(await queueReapedTimeoutFallback(store, legacy, nexus)).toBe(false);
      expect((await store.get(legacy))?.status).toBe("failed");
      expect(await store.hasActiveWork(legacy, 60_000)).toBe(false);
      expect(await store.hasActivePublish(legacy)).toBe(false);
    });

    it.each([
      { mode: "replace", expected: true },
      { mode: "requeue", expected: "reopened" },
      { mode: "redelivery", expected: "claimed" },
    ])("requires fresh source verification after $mode", async ({ mode, expected }) => {
      await store.claim(legacy, author, bot, social);
      await store.mark(legacy, mode === "replace" ? "published" : "failed", { rootUri: legacy });
      let result;
      if (mode === "replace") {
        result = await store.reopenMentionForReplace(legacy, author, bot, social, {
          kind: "mention",
          replacePostId: "00363DRJZP1ED",
          persona: { id: "jeb", version: "1.0.0", hash: "0".repeat(64) },
        });
      } else {
        result =
          mode === "requeue"
            ? await store.reopenMentionForRequeue(legacy, author, bot, social)
            : await store.claim(legacy, author, bot, social);
        await store.enqueueWork(legacy, author, "mention", { mentionKey: legacy });
      }
      expect(result).toBe(expected);
      await store.pool.query("UPDATE work_queue SET created_at = now() - interval '1 day' WHERE mention_key = $1", [
        legacy,
      ]);
      await reapDeadlineFallbacks(store, 60_000, new Map());
      expect(await store.hasActivePublish(legacy)).toBe(false);
      await processSource(Response.json({}, { status: 404 }));
      expect(await store.get(legacy)).toMatchObject({ status: "skipped", skip_reason: "post_deleted" });
    });

    it("recovers a v1 mention after a crash before enqueue and ignores a replay under its old address", async () => {
      expect(await store.claim(legacy, author, bot, social)).toBe("claimed");
      serve(post);
      expect(await queueReapedTimeoutFallback(store, legacy, nexus)).toBe(false);
      await processSource(Response.json({ ...post, relationships: { mentioned: [bot] } }));
      expect(await store.botRepliedTo(social)).toBe(false);
      const rows = await store.pool.query(
        `UPDATE publish_requests SET status = 'publishing', attempts = attempts + 1
         WHERE mention_key = $1 AND status = 'queued' RETURNING id, attempts, parent_uri`,
        [legacy],
      );
      expect(rows.rows).toMatchObject([{ parent_uri: social }]);
      const [reply] = rows.rows;
      expect(
        await store.markPublishDone(reply.id, {
          attempt: reply.attempts,
          replyUri: `pubky://${bot}/pub/pubky.app/posts/00363DRJZP1ED`,
        }),
      ).toBe(true);
      expect(await store.botRepliedTo(social)).toBe(true);
      expect(await store.botRepliedTo(legacy)).toBe(true);
      await ingestOne(store, bot, {
        timestamp: indexedAt,
        body: { type: "mention", post_uri: legacy, mentioned_by: author },
      });
      expect((await store.pool.query("SELECT status FROM work_queue WHERE mention_key = $1", [legacy])).rows).toEqual([
        { status: "done" },
      ]);
    });

    it("does not queue a timeout for a deleted source after a crash before enqueue", async () => {
      expect(await store.claim(legacy, author, bot, social)).toBe("claimed");
      serve({});
      expect(await queueReapedTimeoutFallback(store, legacy, nexus)).toBe(false);
      expect((await store.get(legacy))?.status).toBe("processing");
      serve({ details: { ...post.details, deleted: true } });
      expect(await queueReapedTimeoutFallback(store, legacy, nexus)).toBe(false);
      expect(await store.get(legacy)).toMatchObject({ status: "skipped", skip_reason: "post_deleted" });
      expect((await store.pool.query("SELECT id FROM publish_requests WHERE mention_key = $1", [legacy])).rows).toEqual(
        [],
      );
    });

    it.each([
      ["malformed", 200, {}],
      [
        "wrong post marked deleted",
        200,
        { details: { ...post.details, author: bot, uri: social.replace(author, bot), deleted: true } },
      ],
      ["temporarily unavailable", 503, {}],
    ] as const)("retries a %s source without treating it as deleted", async (_, status, body) => {
      await ingestOne(store, bot, notification(social));
      await processSource(Response.json(body, { status }));
      expect((await store.get(legacy))?.status).toBe("processing");
      expect(
        (await store.pool.query("SELECT status, attempts FROM work_queue WHERE mention_key = $1", [legacy])).rows,
      ).toEqual([{ status: "queued", attempts: 1 }]);
      await processSource(Response.json(body, { status }));
      expect((await store.get(legacy))?.status).toBe("failed");
      expect((await store.pool.query("SELECT id FROM publish_requests WHERE mention_key = $1", [legacy])).rows).toEqual(
        [],
      );
    });
  });

  it("upgrades an imported weekly history containing both aliases without losing prior inclusions", async () => {
    const client = await store.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("CREATE TEMP TABLE handled_mentions (mention_key TEXT PRIMARY KEY) ON COMMIT DROP");
      await client.query(`CREATE TEMP TABLE feedback_items (id BIGSERIAL PRIMARY KEY, post_uri TEXT UNIQUE,
        author_pk TEXT, kinds TEXT[], quote TEXT, detected_at timestamptz, week_key TEXT, source TEXT,
        included_in_post_uri TEXT) ON COMMIT DROP`);
      await client.query(
        `INSERT INTO feedback_items (post_uri, author_pk, kinds, quote, detected_at, week_key, source, included_in_post_uri)
        VALUES ($1,$3,'{advice}','old',now() - interval '1 day','2026-W49','classifier','weekly-a'),
               ($2,$3,'{praise}','current',now(),'2026-W49','tag','weekly-b')`,
        [legacy, social, author],
      );
      const migration = await readFile(
        new URL("./infrastructure/database/migrations/117_jeb_post_identity.sql", import.meta.url),
        "utf8",
      );
      await client.query(migration);
      const merged = await client.query(
        "SELECT post_uri, post_key, kinds, source, included_in_post_uri, prior_sources FROM feedback_items",
      );
      expect(merged.rows).toHaveLength(1);
      expect(merged.rows[0]).toMatchObject({
        post_uri: social,
        post_key: legacy,
        kinds: ["advice", "praise"],
        source: "classifier",
        included_in_post_uri: "weekly-a",
        prior_sources: [{ included_in_post_uri: "weekly-a" }, { included_in_post_uri: "weekly-b" }],
      });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("merges concurrent weekly writers under one key without losing the migrated address", async () => {
    const row = { authorPk: author, quote: "Wdyt?", weekKey: "2026-W49", source: "classifier" as const };
    const outcome = await Promise.all([
      upsertFeedbackItem(store.pool, { ...row, postUri: social, kinds: ["advice"] }),
      upsertFeedbackItem(store.pool, { ...row, postUri: legacy, kinds: ["praise"] }),
    ]);
    expect(outcome.sort()).toEqual(["inserted", "merged"]);
    expect(await existingFeedbackUris(store.pool, [legacy, social])).toEqual(new Set([legacy, social]));
    const rows = await store.pool.query("SELECT post_uri, kinds FROM feedback_items WHERE post_key = $1", [legacy]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]?.post_uri).toBe(social);
    expect(rows.rows[0]?.kinds.sort()).toEqual(["advice", "praise"]);
  });
});
