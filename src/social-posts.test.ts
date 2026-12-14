import { readFile } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Store } from "./db.js";
import { ingestOne } from "./ingest.js";
import { Nexus, walkAncestors } from "./nexus.js";
import { queueReapedTimeoutFallback } from "./reason.js";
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
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(body)));
}

describe("mixed-epoch public post references", () => {
  it("maps only recognized public objects to the historical database key", () => {
    expect(postIdentityKey(social)).toBe(legacy);
    expect(samePost(social, legacy)).toBe(true);
    for (const invalid of [social + "/00363DRJZP1ED.json", social + "/", social + "?x=1",
      " " + social, social.replace("/pub/", "/priv/"), social.replace(author, "1".repeat(52))]) {
      expect(() => parsePostUri(invalid)).toThrow();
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
    const parentView = { ...post, details: { ...post.details, uri: parent, author: bot }, relationships: { replied: legacy } };
    serve(parentView);
    const result = await walkAncestors(nexus, { ...post, relationships: { replied: parent } });
    expect(result.chain.map((p) => p.details.uri)).toEqual([social, parent]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("merges weekly tag, author and mention discovery and links the observed source", async () => {
    const fake = new Nexus("http://localhost", 1000);
    vi.spyOn(fake, "searchPostsByTag").mockResolvedValue([{ post_key: `${author}:${id}`, score: 2 }]);
    vi.spyOn(fake, "streamPosts").mockResolvedValue([post]);
    vi.spyOn(fake, "notifications").mockResolvedValue([{ timestamp: indexedAt, body: { type: "mention", mentioned_by: author, post_uri: social } }]);
    vi.spyOn(fake, "post").mockImplementation(async (uri) => ({ details: { ...post.details, uri } }));
    const result = await gatherProjectCandidates({
      cfg: {} as Config, nexus: fake, projects: [{ id: "test", name: "Test", status: "active", tags: ["test"], pubky_ids: [author], aliases: [] }],
      botPk: bot, sinceMs: indexedAt - 1000, untilMs: indexedAt + 1000,
    });
    expect(result).toHaveLength(1);
    expect(result[0]?.uri).toBe(social);
    const article = renderFeedbackArticle({ weekKey: "2026-W49", appUrl: "https://pubky.app", corrections: [],
      items: [{ id: 1, post_uri: social, author_pk: author, kinds: ["advice"], quote: "Wdyt?", detected_at: new Date(indexedAt),
        week_key: "2026-W49", source: "classifier", included_in_post_uri: null }] });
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
    try { await clearRegressionRows(); }
    finally { await store.close(); }
  });

  it("recovers a v1 mention after a crash before enqueue and ignores a replay under its old address", async () => {
    expect(await store.claim(legacy, author, bot, social)).toBe("claimed");
    expect(await queueReapedTimeoutFallback(store, legacy)).toBe(true);
    const rows = await store.pool.query("SELECT parent_uri FROM publish_requests WHERE mention_key = $1", [legacy]);
    expect(rows.rows).toEqual([{ parent_uri: social }]);
    await store.mark(legacy, "published", { replyUri: `pubky://${bot}/pub/pubky.app/posts/00363DRJZP1ED` });
    expect(await store.botRepliedTo(social)).toBe(true);
    await ingestOne(store, bot, { timestamp: indexedAt, body: { type: "mention", post_uri: legacy, mentioned_by: author } });
    expect((await store.pool.query("SELECT id FROM work_queue WHERE mention_key = $1", [legacy])).rows).toEqual([]);
  });

  it("upgrades an imported weekly history containing both aliases without losing prior inclusions", async () => {
    const client = await store.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("CREATE TEMP TABLE handled_mentions (mention_key TEXT PRIMARY KEY) ON COMMIT DROP");
      await client.query(`CREATE TEMP TABLE feedback_items (id BIGSERIAL PRIMARY KEY, post_uri TEXT UNIQUE,
        author_pk TEXT, kinds TEXT[], quote TEXT, detected_at timestamptz, week_key TEXT, source TEXT,
        included_in_post_uri TEXT) ON COMMIT DROP`);
      await client.query(`INSERT INTO feedback_items (post_uri, author_pk, kinds, quote, detected_at, week_key, source, included_in_post_uri)
        VALUES ($1,$3,'{advice}','old',now() - interval '1 day','2026-W49','classifier','weekly-a'),
               ($2,$3,'{praise}','current',now(),'2026-W49','tag','weekly-b')`, [legacy, social, author]);
      const migration = await readFile(new URL("./infrastructure/database/migrations/117_jeb_post_identity.sql", import.meta.url), "utf8");
      await client.query(migration);
      const merged = await client.query("SELECT post_uri, post_key, kinds, source, included_in_post_uri, prior_sources FROM feedback_items");
      expect(merged.rows).toHaveLength(1);
      expect(merged.rows[0]).toMatchObject({ post_uri: social, post_key: legacy, kinds: ["advice", "praise"],
        source: "classifier", included_in_post_uri: "weekly-a",
        prior_sources: [{ included_in_post_uri: "weekly-a" }, { included_in_post_uri: "weekly-b" }] });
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
