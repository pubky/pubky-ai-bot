import { JEB_PUBKY } from "./weekly/types.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildUri, decodeContent, decodeObject } from "pubky-social-specs";
import { Store } from "./db.js";
import * as weeklyStore from "./weekly/store.js";
import { type Config } from "./config.js";
import { type Transport } from "./homeserver.js";
import { collectionItemLimit, collectionMentionKey } from "./post.js";
import { createRunPublishHooks, enqueueCollectionUpsert, enqueueStandalonePost, publishOne } from "./publish.js";
import {
  appendUriToCollection,
  rebuildCollection,
  recordPublishedStandalone,
  retryPendingCollections,
  seedCollectionRules,
} from "./collections-maintain.js";
import { postIdFromUnixMs } from "@pubky/bot-kit/crockford";

const owner = "8kkppkmiubfq4pxn6f73nqrhhhgkb5xyfprntc9si3np9ydbotto";

const blog = "Jeb's Blog";
const weekly = "Pubky Weekly";
const keys = ["jeb-blog", "pubky-weekly"];
const cfg = { disabledEnv: false } as Config;
const legacyUri = (id: string) => `pubky://${owner}/pub/pubky.app/posts/${id}`;

function home(epoch: "v0" | "v1") {
  const files = new Map<string, unknown>();
  const transport: Transport = {
    botPk: owner,
    writerEpoch: async () => epoch,
    getJson: async (path) => files.get(path) ?? null,
    putJson: async (path, json) => {
      files.set(path, json);
    },
    listPosts: async () => [],
    listPostVersions: async () => [],
    postHead: async () => null,
    putBytes: async () => {
      throw new Error("unexpected media upload");
    },
    deleteJson: async () => {
      throw new Error("unexpected deletion");
    },
    reauth: async () => {},
  };
  return { files, transport };
}

describe("collection maintenance after a standalone publication", () => {
  let store: Store;
  const hooks = createRunPublishHooks(() => store);

  beforeAll(async () => {
    store = new Store(process.env.DATABASE_URL!);
    await store.migrate();
    await seedCollectionRules(store);
    await clearCollections();
    await store.pool.query(
      "UPDATE publish_requests SET status = 'failed' WHERE status IN ('queued','retry','publishing')",
    );
  });
  afterAll(async () => {
    await store.close();
  });

  async function clearCollections() {
    await store.pool.query("DELETE FROM published WHERE content = 'Weekly collection test'");
    await store.pool.query(
      "DELETE FROM publish_requests WHERE collection_id = ANY($1) OR content = 'Weekly collection test'",
      [[blog, weekly]],
    );
    await store.pool.query("DELETE FROM weekly_posts WHERE series = 'updates' AND week_key = '2099-W44'");
    await store.pool.query("DELETE FROM collection_items WHERE collection_key = ANY($1)", [keys]);
    await store.pool.query("UPDATE collection_rules SET pending_items = '{}' WHERE collection_key = ANY($1)", [keys]);
  }
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await clearCollections();
  });

  async function publishWeekly(epoch: "v0" | "v1") {
    const { files, transport } = home(epoch);
    const queued = await enqueueStandalonePost(store, {
      botPk: owner,
      kind: "long",
      content: "Weekly collection test",
      categories: ["pubky-weekly"],
      approvedBy: "weekly",
    });
    await store.pool.query(
      "INSERT INTO weekly_posts (series, week_key, status, mention_key) VALUES ('updates', '2099-W44', 'queued', $1)",
      [queued.mentionKey],
    );
    const row = (await store.claimPublish(JEB_PUBKY, 5))!;
    expect(row.mention_key).toBe(queued.mentionKey);
    await publishOne(store, transport, cfg, row, hooks);
    const uri = epoch === "v1" ? buildUri(owner, "post", queued.postId) : legacyUri(queued.postId);
    const result = await store.pool.query("SELECT status, post_uri FROM weekly_posts WHERE mention_key = $1", [
      queued.mentionKey,
    ]);
    expect(result.rows).toEqual([{ status: "published", post_uri: uri }]);
    return { files, transport, uri };
  }

  async function activeItems(title: string) {
    const { rows } = await store.pool.query(
      "SELECT content FROM publish_requests WHERE mention_key = $1 AND status NOT IN ('failed','superseded')",
      [collectionMentionKey(title)],
    );
    expect(rows).toHaveLength(1);
    return JSON.parse(rows[0].content).items;
  }

  it("keeps the v1 weekly URI through the production hook, queue and published collection", async () => {
    const { files, transport, uri } = await publishWeekly("v1");
    for (const title of [blog, weekly]) expect(await activeItems(title)).toEqual([uri]);
    const row = (await store.claimPublish(JEB_PUBKY, 5))!;
    await publishOne(store, transport, cfg, row, hooks);
    const [path, json] = [...files].at(-1)!;
    const post = decodeObject(`pubky://${owner}${path}`, new TextEncoder().encode(JSON.stringify(json)), "post");
    expect(decodeContent(post)?.content).toMatchObject({ items: [{ uri }] });
  });

  it("leaves a v1 weekly recoverable if its article cannot be recorded", async () => {
    vi.spyOn(store, "upsertPublished").mockRejectedValueOnce(new Error("article storage unavailable"));
    await expect(publishWeekly("v1")).rejects.toThrow("article storage unavailable");
    const result = await store.pool.query(
      `SELECT p.status, w.status AS weekly, p.write_target IS NOT NULL AS reserved
         FROM weekly_posts w JOIN publish_requests p USING (mention_key)
         WHERE w.series = 'updates' AND w.week_key = '2099-W44'`,
    );
    expect(result.rows).toEqual([{ status: "publishing", weekly: "queued", reserved: true }]);
    expect(await store.latestCollectionRequest("jeb-blog")).toBeNull();
  });

  it.each(["markWeeklyPublished", "markWeeklyRecoveryPublished"] as const)(
    "records unrelated articles and pending additions independently of %s",
    async (operation) => {
      vi.stubEnv("JEB_SWITCH_COLLECTIONS", "1");
      const failed = vi.spyOn(weeklyStore, operation).mockRejectedValueOnce(new Error("weekly storage unavailable"));
      const queued = await enqueueStandalonePost(store, {
        botPk: owner,
        kind: "long",
        content: "Weekly collection test",
        approvedBy: "operator",
      });
      const row = (await store.claimPublish(JEB_PUBKY, 5))!;
      expect(row.mention_key).toBe(queued.mentionKey);
      await publishOne(store, home("v1").transport, cfg, row, hooks);
      const uri = buildUri(owner, "post", queued.postId);
      expect(failed).not.toHaveBeenCalled();
      expect(await store.listPublished()).toContainEqual(expect.objectContaining({ uri }));
      expect(await store.pendingCollectionKeys()).toEqual(["jeb-blog"]);
      vi.stubEnv("JEB_SWITCH_COLLECTIONS", "0");
      expect(await retryPendingCollections(store)).toEqual(["jeb-blog"]);
      expect(await activeItems(blog)).toEqual([uri]);
    },
  );

  it("finishes weekly and the other collection while the first collection is busy", async () => {
    await enqueueCollectionUpsert(store, { title: blog, description: "", itemUris: [], approvedBy: "jeb" });
    const busy = (await store.claimPublish(JEB_PUBKY, 5))!;
    expect(busy.collection_id).toBe(blog);
    const { uri } = await publishWeekly("v0");
    expect(await store.listCollectionItemUris("jeb-blog")).toEqual([]);
    expect(await activeItems(blog)).toEqual([]);
    expect(await store.listCollectionItemUris("pubky-weekly")).toEqual([uri]);
    expect(await activeItems(weekly)).toEqual([uri]);

    await store.holdPublish(busy.id, busy.attempts, "operator review");
    await store.close();
    store = new Store(process.env.DATABASE_URL!);
    expect(await retryPendingCollections(store)).toEqual([]);
    expect(await store.pendingCollectionKeys()).toEqual(["jeb-blog"]);
    expect(await store.latestCollectionRequest("jeb-blog")).toMatchObject({ status: "held" });
    // The operator verified the old envelope. Concurrent retry loops must enqueue only one edit.
    await store.pool.query("UPDATE publish_requests SET status = 'published' WHERE id = $1", [busy.id]);
    const changed = await Promise.all([retryPendingCollections(store), retryPendingCollections(store)]);
    expect(changed.flat()).toEqual(["jeb-blog"]);
    expect(await store.pendingCollectionKeys()).toEqual([]);
    expect(await store.latestCollectionRequest("jeb-blog")).toMatchObject({
      status: "queued",
      replace_post_id: busy.replace_post_id,
    });
    expect(await store.listCollectionItemUris("jeb-blog")).toEqual([uri]);
    expect(await activeItems(blog)).toEqual([uri]);
  });

  it("preserves additions across a switch pause and rolls back when membership fails after enqueue", async () => {
    vi.stubEnv("JEB_SWITCH_COLLECTIONS", "1");
    const { uri } = await publishWeekly("v1");
    expect(await retryPendingCollections(store)).toEqual([]);
    expect(await store.pendingCollectionKeys()).toEqual(keys);
    vi.stubEnv("JEB_SWITCH_COLLECTIONS", "0");
    vi.spyOn(store, "replaceCollectionItems").mockRejectedValueOnce(new Error("storage unavailable"));
    expect(await retryPendingCollections(store)).toEqual(["pubky-weekly"]);
    expect(await store.latestCollectionRequest("jeb-blog")).toBeNull();
    expect(await store.pendingCollectionKeys()).toEqual(["jeb-blog"]);
    expect(await retryPendingCollections(store)).toEqual(["jeb-blog"]);
    expect(await activeItems(blog)).toEqual([uri]);
    expect(await activeItems(weekly)).toEqual([uri]);
  });

  it("keeps both formats in the queue and rejects malformed revision URIs", async () => {
    const itemUris = [legacyUri("0035N8NR4ATE0"), buildUri(owner, "post", "0035N8NR4ATEG")];
    const opts = { title: blog, description: "", itemUris, approvedBy: "jeb" };
    await enqueueCollectionUpsert(store, opts);
    await expect(
      enqueueCollectionUpsert(store, { ...opts, itemUris: [itemUris[1] + "/0035N8NR4ATEG.json"] }),
    ).rejects.toThrow(/canonical post URI/);
    expect(await activeItems(blog)).toEqual(itemUris);
  });

  it("keeps one public v1 member after migrating, reappending and rebuilding", async () => {
    const postId = "0035N8NR4ATE0";
    const legacy = legacyUri(postId);
    const social = buildUri(owner, "post", postId);
    for (const uri of [legacy, social]) {
      await recordPublishedStandalone(store, {
        uri,
        postId,
        kind: "long",
        content: "Weekly collection test",
        selfTags: [],
        publishRequestId: 1,
      });
      expect(await appendUriToCollection(store, "jeb-blog", uri)).toBe(true);
    }
    const linked = await store.pool.query(
      "SELECT uri, publish_request_id::int AS request FROM published WHERE uri = ANY($1) ORDER BY uri",
      [[legacy, social]],
    );
    expect(linked.rows).toEqual([
      { uri: legacy, request: null },
      { uri: social, request: 1 },
    ]);
    expect(await appendUriToCollection(store, "jeb-blog", legacy)).toBe(false);
    expect(await store.listCollectionItemUris("jeb-blog")).toEqual([social]);
    expect(await activeItems(blog)).toEqual([social]);
    const rebuilt = await rebuildCollection(store, "jeb-blog");
    expect(rebuilt.items).toEqual([social]);
    expect(await activeItems(blog)).toEqual(rebuilt.items);
  });

  it("drains all outstanding items when another standalone finishes before recovery", async () => {
    const ids = ["0035N8NR4ATE0", "0035N8NR4ATEG", "0035N8NR4ATF0"];
    await Promise.all(
      ids.map((postId, index) =>
        recordPublishedStandalone(store, {
          uri: legacyUri(postId),
          postId,
          kind: "long",
          content: "Weekly collection test",
          selfTags: [],
          publishRequestId: index + 1,
        }),
      ),
    );
    const { uri } = await publishWeekly("v1");
    const items = await store.listCollectionItemUris("jeb-blog");
    expect(items).toHaveLength(ids.length + 1);
    expect(items).toEqual(expect.arrayContaining(ids.map(legacyUri)));
    expect(items.at(-1)).toBe(uri);
    expect(await activeItems(blog)).toEqual(items);
    expect(await retryPendingCollections(store)).toEqual([]);
  });

  it("retains the newest members when a pause exceeds the collection limit", async () => {
    const ids = Array.from({ length: collectionItemLimit() + 1 }, (_, i) => postIdFromUnixMs(Date.UTC(2025, 0, 1) + i));
    await store.pool.query("UPDATE collection_rules SET pending_items = $1 WHERE collection_key = 'jeb-blog'", [
      ids.slice(0, -1).map(legacyUri),
    ]);
    const postId = ids.at(-1)!;
    await recordPublishedStandalone(store, {
      uri: legacyUri(postId),
      postId,
      kind: "long",
      content: "Weekly collection test",
      selfTags: [],
      publishRequestId: 1,
    });
    const pending = await store.pool.query(
      "SELECT pending_items FROM collection_rules WHERE collection_key = 'jeb-blog'",
    );
    expect(pending.rows[0].pending_items).toEqual(ids.slice(1).map(legacyUri));
    expect(await retryPendingCollections(store)).toEqual(["jeb-blog"]);
    expect(await activeItems(blog)).toEqual(ids.slice(1).map(legacyUri));
  });

  it("rolls back both membership and supersession when an insert returns false", async () => {
    await enqueueCollectionUpsert(store, { title: blog, description: "", itemUris: [], approvedBy: "jeb" });
    const original = store.withCollectionUpdate.bind(store);
    vi.spyOn(store, "withCollectionUpdate").mockImplementation((key, run) =>
      original(key, (queue, client) => run({ ...queue, insertPublishRequest: async () => false }, client)),
    );
    await expect(appendUriToCollection(store, "jeb-blog", legacyUri("0035N8NR4ATE0"))).rejects.toThrow(/not inserted/);
    expect(await store.listCollectionItemUris("jeb-blog")).toEqual([]);
    expect(await activeItems(blog)).toEqual([]);
  });

  it("does not commit a rebuilt membership while its queue is reserved", async () => {
    const prior = legacyUri("0035N8NR4ATE0");
    await appendUriToCollection(store, "jeb-blog", prior);
    const busy = (await store.claimPublish(JEB_PUBKY, 5))!;
    await store.pool.query("UPDATE publish_requests SET status = 'retry', write_target = '{}' WHERE id = $1", [
      busy.id,
    ]);
    await expect(rebuildCollection(store, "jeb-blog")).rejects.toThrow(/reconciliation/);
    expect(await store.listCollectionItemUris("jeb-blog")).toEqual([prior]);
    expect(await activeItems(blog)).toEqual([prior]);
  });

  it("serializes concurrent appends before reading membership", async () => {
    const uris = ["0035N8NR4ATE0", "0035N8NR4ATEG", "0035N8NR4ATF0", "0035N8NR4ATFG"].map(legacyUri);
    await Promise.all(uris.map((uri) => appendUriToCollection(store, "jeb-blog", uri)));
    const items = await store.listCollectionItemUris("jeb-blog");
    expect(items).toEqual(expect.arrayContaining(uris));
    expect(await activeItems(blog)).toEqual(items);
  });
});
