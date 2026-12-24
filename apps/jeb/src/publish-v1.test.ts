import { JEB_PUBKY } from "./weekly/types.js";
import { describe, expect, it, vi } from "vitest";
import { buildPost, buildUri, decodeContent, decodeObject, editPost, parseUri, planPublish } from "pubky-social-specs";
import { existingReply, type Transport } from "./homeserver.js";
import { buildV1NewPost, prepareWrite, writePrepared, type PostWrite } from "./engine/publish/post-write.js";
import type { WriterEpoch } from "./engine/publish/writer-epoch.js";

import { Store } from "./db.js";
import { claim as claimMention } from "./engine/queue/ingest-store.js";
import { enqueueCollectionUpsert, publishOne } from "./publish.js";
import type { Config } from "./config.js";

const owner = "8kkppkmiubfq4pxn6f73nqrhhhgkb5xyfprntc9si3np9ydbotto";
const author = "dzswkfy7ek3bqnoc89jxuqqfbzhjrj6mi8qthgbxxcqkdugm3rio";
const postId = buildPost(author, { content: "A parent" }).id;
const replacement = {
  kind: "mention",
  replacePostId: postId,
  persona: { id: "jeb", version: "1.0.0", hash: "0".repeat(64) },
};
const legacyParent = `pubky://${author}/pub/pubky.app/posts/${postId}`;
const socialParent = buildUri(author, "post", postId);

// Same two steps as publishOne, without the queue.
async function write(t: Transport, op: PostWrite) {
  return writePrepared(t, op, await prepareWrite(t, op, "v1"));
}

class Home implements Transport {
  botPk = owner;
  epoch: WriterEpoch = "v1";
  files = new Map<string, Record<string, unknown>>();
  writes: string[] = [];
  async writerEpoch() {
    return this.epoch;
  }
  async putBytes() {
    throw new Error("unexpected media write");
  }
  async deleteJson() {
    throw new Error("unexpected deletion");
  }
  async reauth() {}
  async putJson(path: string, json: Record<string, unknown>) {
    this.writes.push(path);
    this.files.set(path, json);
  }
  async getJson(path: string) {
    return this.files.get(path) ?? null;
  }
  async listPosts() {
    return [...this.files].map(([path, json]) => ({ parent: json.parent as string, uri: `pubky://${owner}${path}` }));
  }
  async listPostVersions(id: string, root: "public" | "private" = "public") {
    const prefix = root === "public" ? "/pub/" : "/priv/";
    return [...this.files.keys()]
      .filter((p) => p.startsWith(`${prefix}social/v1/posts/${id}/`))
      .sort()
      .reverse();
  }
  async postHead(id: string) {
    const path = [...this.files.keys()]
      .filter((p) => p.startsWith(`/pub/social/v1/posts/${id}/`))
      .sort()
      .at(-1);
    return path ? { path, json: this.files.get(path)! } : null;
  }
}
const decode = (path: string, json: unknown) =>
  decodeObject(`pubky://${owner}${path}`, new TextEncoder().encode(JSON.stringify(json)), "post");

describe("Social v1 post publishing", () => {
  it("pins the exact revision across a lost acknowledgement and a fresh process", async () => {
    const home = new Home();
    const op: PostWrite = { type: "reply", parent: legacyParent, content: "Hello" };
    const target = await prepareWrite(home, op, "v1");
    const put = home.putJson.bind(home);
    home.putJson = async (path, json) => {
      await put(path, json);
      throw new Error("lost response");
    };
    await expect(writePrepared(home, op, target)).rejects.toThrow("lost response");
    const recovered = await writePrepared(home, op, JSON.parse(JSON.stringify(target)));
    expect(home.writes).toEqual([`/pub/social/v1/posts/${target.id}/${target.editId}.json`]);
    expect(recovered.uri).toBe(buildUri(owner, "post", target.id));
    expect(decode(recovered.path, recovered.json).parent).toBe(legacyParent);
    await expect(writePrepared(home, { ...op, content: "Changed" }, target)).rejects.toThrow("approved content");
  });

  it("keeps a v0 writer and recognises its reply to a fresh v1 parent by either parent spelling", async () => {
    const home = new Home();
    home.epoch = "v0";
    const op: PostWrite = { type: "reply", parent: socialParent, content: "Reply" };
    const target = await prepareWrite(home, op, "v0");
    const post = await writePrepared(home, op, target);
    expect(post.path).toBe(`/pub/pubky.app/posts/${target.id}`);
    expect(post.json.parent).toBe(socialParent);
    await expect(existingReply(home, legacyParent, "v0")).resolves.toBe(post.uri);
    home.epoch = "v1";
    await expect(writePrepared(home, op, target)).rejects.toThrow("epoch changed");
    expect(home.writes).toHaveLength(1);
  });

  it("reclaims a crashed v1 database row and confirms its original PUT without a second write", async () => {
    const store = new Store(process.env.DATABASE_URL!);
    const home = new Home();
    const parent = buildUri(author, "post", buildPost(author, { content: "Crash recovery" }).id);
    const config = { disabledEnv: false } as Config;
    try {
      await store.migrate();
      await store.pool.query(
        "UPDATE publish_requests SET status = 'failed' WHERE status IN ('queued', 'retry', 'publishing')",
      );
      await store.claim(parent, author, owner, parent);
      // Simulate a database that has tracked this mention for its entire lifetime.
      await store.pool.query("UPDATE handled_mentions SET publisher_tracks_reply=true WHERE mention_key=$1", [parent]);
      await store.insertPublishRequest({
        mentionKey: parent,
        parentUri: parent,
        content: "Durable reply",
        evidenceId: null,
      });
      const history = vi.spyOn(home, "listPosts").mockRejectedValue(new Error("unrelated unreadable history"));
      const first = await store.claimPublish(JEB_PUBKY, 1);
      expect(first?.check_history).toBe(false);
      expect(first?.mention_key).toBe(parent);
      const put = home.putJson.bind(home);
      home.putJson = async (path, json) => {
        await put(path, json);
        throw new Error("worker disconnected after PUT");
      };
      await expect(publishOne(store, home, config, first!)).rejects.toThrow("disconnected");
      await store.pool.query("UPDATE publish_requests SET updated_at = now() - interval '5 minutes' WHERE id = $1", [
        first!.id,
      ]);
      await store.failExhaustedPublishes(JEB_PUBKY, 1);
      const reclaimed = await store.claimPublish(JEB_PUBKY, 1);
      expect(reclaimed?.reconcile_only).toBe(true);
      expect(reclaimed?.write_target).toMatchObject({ owner, epoch: "v1" });
      // The operator paused replies after the remote PUT but before the worker recovered.
      await store.pool.query(
        "INSERT INTO switches (name, on_flag) VALUES ('replies', true) ON CONFLICT (name) DO UPDATE SET on_flag=true",
      );
      await publishOne(store, home, config, reclaimed!);
      expect(history).not.toHaveBeenCalled();
      expect(home.writes).toHaveLength(1);
      expect((await store.get(parent))?.reply_uri).toBe(buildUri(owner, "post", reclaimed!.write_target!.id));
    } finally {
      await store.pool.query("DELETE FROM switches WHERE name='replies'");
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [parent]);
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [parent]);
      await store.close();
    }
  });

  it("skips the history scan on retries unless an older release claimed the request", async () => {
    const store = new Store(process.env.DATABASE_URL!);
    const home = new Home();
    const config = { disabledEnv: false } as Config;
    const parent = buildUri(author, "post", buildPost(author, { content: "Retry without a scan" }).id);
    const mixed = buildUri(author, "post", buildPost(author, { content: "Claimed by an older release" }).id);
    const queue = async (key: string, failFirstAttempt = false) => {
      await store.claim(key, author, owner, key);
      await store.pool.query("UPDATE handled_mentions SET publisher_tracks_reply=true WHERE mention_key=$1", [key]);
      await store.insertPublishRequest({
        mentionKey: key,
        parentUri: key,
        content: "Reply",
        evidenceId: null,
        failFirstAttempt,
      });
    };
    try {
      await store.migrate();
      await store.pool.query(
        "UPDATE publish_requests SET status = 'failed' WHERE status IN ('queued', 'retry', 'publishing')",
      );
      await queue(parent, true);
      const history = vi.spyOn(home, "listPosts");
      // A writer-epoch deferral returns its claim, so the next one still counts as the first.
      const deferred = (await store.claimPublish(JEB_PUBKY, 3))!;
      await store.deferForWriterEpoch("publish", deferred.id, deferred.attempts, 0);
      const first = (await store.claimPublish(JEB_PUBKY, 3))!;
      expect(first).toMatchObject({ id: deferred.id, attempts: 1, check_history: false });
      // The first attempt fails before it reserves a target, so nothing reached the homeserver.
      await expect(publishOne(store, home, config, first)).rejects.toThrow("fail_first_attempt");
      await store.markPublishRetry(first.id, "fail_first_attempt", first.attempts);
      await store.pool.query("UPDATE publish_requests SET next_attempt_at = now() WHERE id = $1", [first.id]);
      const retry = (await store.claimPublish(JEB_PUBKY, 3))!;
      expect(retry).toMatchObject({ id: first.id, attempts: 2, write_target: null, check_history: false });
      await publishOne(store, home, config, retry);
      expect(history).not.toHaveBeenCalled();
      expect(home.writes).toHaveLength(1);
      expect((await store.get(parent))?.status).toBe("published");

      // A release without reservations advances attempts alone and may have written already.
      await queue(mixed);
      await store.pool.query("UPDATE publish_requests SET status = 'retry', attempts = 1 WHERE mention_key = $1", [
        mixed,
      ]);
      const reclaimed = (await store.claimPublish(JEB_PUBKY, 3))!;
      expect(reclaimed).toMatchObject({ mention_key: mixed, attempts: 2, write_target: null, check_history: true });
      // Its reply is already on the homeserver, and only the scan can find it.
      const earlier: PostWrite = { type: "reply", parent: mixed, content: "Reply" };
      await writePrepared(home, earlier, await prepareWrite(home, earlier, "v1"));
      await publishOne(store, home, config, reclaimed);
      expect(history).toHaveBeenCalledTimes(1);
      expect(home.writes).toHaveLength(2);
      expect((await store.get(mixed))?.status).toBe("published");
    } finally {
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key = ANY($1)", [[parent, mixed]]);
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = ANY($1)", [[parent, mixed]]);
      await store.close();
    }
  });

  it("confirms an interrupted old-epoch write only when its migrated copy matches", async () => {
    const home = new Home();
    home.epoch = "v0";
    const op: PostWrite = { type: "reply", parent: legacyParent, content: "Before migration" };
    const target = await prepareWrite(home, op, "v0");
    await writePrepared(home, op, target);
    const post = { ...buildV1NewPost(owner, op).object, parent: socialParent };
    const copy = planPublish(owner, { id: target.id, editId: target.id, post }).put;
    home.files.set(copy.path, JSON.parse(new TextDecoder().decode(copy.body)));
    home.epoch = "v1";
    expect((await writePrepared(home, op, target)).uri).toBe(buildUri(owner, "post", target.id));
    expect(home.writes).toHaveLength(1);
  });

  it("resumes an unwritten v0 reservation only at its original id, after operator review", async () => {
    const home = new Home();
    home.epoch = "v0";
    const op: PostWrite = { type: "reply", parent: legacyParent, content: "Pending answer" };
    const target = await prepareWrite(home, op, "v0");
    home.epoch = "v1";
    await expect(writePrepared(home, op, target)).rejects.toThrow("reconcile");
    const reserve = vi.fn<(next: typeof target) => Promise<typeof target>>(async (next) => next);
    home.files.set(`/priv/social/v1/posts/${target.id}/${target.id}.json`, {});
    await expect(writePrepared(home, op, target, false, reserve)).rejects.toThrow("reconcile");
    expect(reserve).not.toHaveBeenCalled();
    home.files.clear();
    const beforePut = vi.fn<() => Promise<void>>(async () => {
      throw new Error("paused after moving the target");
    });
    await expect(writePrepared(home, op, target, false, reserve, undefined, beforePut)).rejects.toThrow(
      "paused after moving",
    );
    expect(beforePut).toHaveBeenCalledOnce();
    expect(home.writes).toEqual([]);
    const published = await writePrepared(home, op, target, false, reserve);
    expect(reserve.mock.calls[0]?.[0]).toMatchObject({ epoch: "v1", id: target.id, editId: target.id });
    expect(published.uri).toBe(buildUri(owner, "post", target.id));
    expect(home.writes).toHaveLength(1);
  });

  it("holds a corrupt migrated revision and leaves transient reads retryable", async () => {
    const home = new Home();
    home.epoch = "v0";
    const op: PostWrite = { type: "reply", parent: socialParent, content: "Old answer" };
    const target = await prepareWrite(home, op, "v0");
    home.epoch = "v1";
    const readRaw = vi.fn<NonNullable<Transport["getBytes"]>>(async () => new TextEncoder().encode("corrupt"));
    const raw = Object.assign(home, { getBytes: readRaw });
    await expect(writePrepared(raw, op, target)).rejects.toThrow("cannot decode migrated revision");
    readRaw.mockResolvedValueOnce(new TextEncoder().encode("{}"));
    await expect(writePrepared(raw, op, target)).rejects.toThrow("cannot decode migrated revision");
    readRaw.mockRejectedValueOnce(new Error("connection reset"));
    await expect(writePrepared(raw, op, target)).rejects.toThrow("connection reset");
    expect(home.writes).toHaveLength(0);
  });

  it("keeps collection updates from replacing active and held reservations", async () => {
    const store = new Store(process.env.DATABASE_URL!);
    const opts = {
      botPk: owner,
      title: "Hold fixture",
      description: "old",
      itemUris: [legacyParent],
      approvedBy: "test",
    };
    try {
      await store.migrate();
      const original = await enqueueCollectionUpsert(store, opts);
      const row = (await store.claimPublish(JEB_PUBKY, 5))!;
      expect(row.mention_key).toBe(original.mentionKey);
      const update = { ...opts, description: "updated" };
      await expect(enqueueCollectionUpsert(store, update)).rejects.toThrow("in flight");
      await store.holdPublish(row.id, row.attempts, "migration");
      await expect(enqueueCollectionUpsert(store, update)).rejects.toThrow("reconciliation");
      const held = await store.pool.query(
        "SELECT id, status, recovery_action FROM publish_requests WHERE mention_key=$1",
        [original.mentionKey],
      );
      expect(held.rows).toEqual([{ id: String(row.id), status: "held", recovery_action: "hold" }]);
    } finally {
      await store.pool.query("DELETE FROM publish_requests WHERE collection_id=$1", [opts.title]);
      await store.close();
    }
  });

  it("compares the v0 post across wire representations of empty optional fields", async () => {
    const home = new Home();
    home.epoch = "v0";
    const put = home.putJson.bind(home);
    home.putJson = (path, json) => put(path, JSON.parse(JSON.stringify({ ...json, embed: null })));
    const op: PostWrite = { type: "reply", parent: socialParent, content: "Legacy answer" };
    const target = await prepareWrite(home, op, "v0");
    const published = await writePrepared(home, op, target);
    await expect(writePrepared(home, op, target, true)).resolves.toMatchObject({ uri: published.uri });
    expect(home.writes).toHaveLength(1);
    home.files.get(published.path)!.content = "other content";
    await expect(writePrepared(home, op, target, true)).rejects.toThrow("without a matching stored post");
  });

  it("scans an old redelivery on a rebuilt database and trusts a post created after cutover", async () => {
    const store = new Store(process.env.DATABASE_URL!);
    await store.migrate();
    const client = await store.pool.connect();
    try {
      await client.query("BEGIN");
      for (const [start, expected] of [
        ["now()", false],
        ["now() - interval '3 hours'", true],
      ] as const) {
        await client.query(`UPDATE public.publisher_history_cutover SET started_at = ${start} WHERE singleton`);
        const uri = buildUri(author, "post", buildPost(author, { content: "Rebuild" }).id);
        await claimMention(client, uri, author, owner, uri);
        const { rows } = await client.query(
          "SELECT publisher_tracks_reply FROM handled_mentions WHERE mention_key=$1",
          [uri],
        );
        expect(rows[0].publisher_tracks_reply).toBe(expected);
        await client.query("DELETE FROM handled_mentions WHERE mention_key=$1", [uri]);
      }
    } finally {
      await client.query("ROLLBACK");
      client.release();
      await store.close();
    }
  });

  it("holds ambiguous writes through deadline processing and rejects a competing replacement", async () => {
    const store = new Store(process.env.DATABASE_URL!);
    const parent = buildUri(author, "post", buildPost(author, { content: "Ambiguous" }).id);
    try {
      await store.migrate();
      await store.reopenMentionForRequeue(parent, author, owner, parent);
      await store.insertPublishRequest({ mentionKey: parent, parentUri: parent, content: "Answer", evidenceId: null });
      const first = (await store.claimPublish(JEB_PUBKY, 1))!;
      expect(first.check_history).toBe(true);
      await expect(store.reopenMentionForReplace(parent, author, owner, parent, replacement)).rejects.toThrow(
        "in flight",
      );
      const heldBefore = await store.countHeldPublishes();
      await store.holdPublish(first.id, first.attempts, "legacy reply needs migration");
      expect(await store.countHeldPublishes()).toBe(heldBefore + 1);
      await store.failExhaustedPublishes(JEB_PUBKY, 1);
      expect(await store.claimPublish(JEB_PUBKY, 1)).toBeNull();
      expect(await store.hasActivePublish(parent)).toBe(true);
      expect((await store.listOverdueUnpublished(0)).some((row) => row.mention_key === parent)).toBe(false);
      expect(await store.listStaleProcessingMentions(0)).not.toContain(parent);
      expect(
        await store.insertPublishRequest({
          mentionKey: parent,
          parentUri: parent,
          content: "competing fallback",
          evidenceId: null,
        }),
      ).toBe(false);
      // Pre-v1 publishers know neither recovery_action nor the new status.
      const legacy = await store.pool.query(
        `SELECT id FROM publish_requests WHERE id = $1 AND status IN ('queued', 'retry', 'publishing')`,
        [first.id],
      );
      expect(legacy.rows).toHaveLength(0);
      await expect(store.reopenMentionForReplace(parent, author, owner, parent, replacement)).rejects.toThrow(
        "reconciliation",
      );
      await store.pool.query(
        "UPDATE publish_requests SET status='retry', recovery_action='resume', attempts=0, reserving_claims=0 WHERE id=$1 AND status='held'",
        [first.id],
      );
      await store.pool.query("UPDATE handled_mentions SET publisher_tracks_reply=true WHERE mention_key=$1", [parent]);
      expect(await store.countHeldPublishes()).toBe(heldBefore);
      const resumed = (await store.claimPublish(JEB_PUBKY, 1))!;
      expect(resumed.check_history).toBe(true);
      expect(resumed.resume_migration).toBe(true);
      const home = new Home();
      const target = await prepareWrite(home, { type: "reply", parent, content: "Answer" }, "v1");
      await store.reserveWriteTarget(resumed.id, resumed.attempts, target);
      await expect(
        store.reserveWriteTarget(resumed.id, resumed.attempts, target, { ...target, id: "wrong" }),
      ).rejects.toThrow("superseded");
      await store.markPublishDone(resumed.id, {
        attempt: resumed.attempts,
        replyUri: buildUri(owner, "post", target.id),
      });
      await store.reopenMentionForReplace(parent, author, owner, parent, replacement);
      await store.markPublishDone(first.id, { attempt: first.attempts, replyUri: "stale" });
      expect((await store.get(parent))?.status).toBe("processing");
    } finally {
      await store.pool.query("DELETE FROM work_queue WHERE mention_key=$1", [parent]);
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key=$1", [parent]);
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key=$1", [parent]);
      await store.close();
    }
  });

  it("allows one final read-only claim, then holds a crashed verifier without freeing the reservation", async () => {
    const store = new Store(process.env.DATABASE_URL!);
    const parent = buildUri(author, "post", buildPost(author, { content: "Lost verification" }).id);
    const expire = () =>
      store.pool.query("UPDATE publish_requests SET updated_at = now() - interval '5 minutes' WHERE mention_key = $1", [
        parent,
      ]);
    try {
      await store.claim(parent, author, owner, parent);
      await store.insertPublishRequest({ mentionKey: parent, parentUri: parent, content: "Reply", evidenceId: null });
      const first = (await store.claimPublish(JEB_PUBKY, 1))!;
      expect(first.mention_key).toBe(parent);
      const target = await prepareWrite(new Home(), { type: "reply", parent, content: "Reply" }, "v1");
      await store.reserveWriteTarget(first.id, first.attempts, target);
      await expire();
      await store.failExhaustedPublishes(JEB_PUBKY, 1);
      const last = (await store.claimPublish(JEB_PUBKY, 1))!;
      expect(last).toMatchObject({ id: first.id, attempts: 2, reconcile_only: true, write_target: target });
      await store.failExhaustedPublishes(JEB_PUBKY, 1);
      expect(await store.claimPublish(JEB_PUBKY, 1)).toBeNull();
      await expire();
      // Even if the sweeper hasn't run yet, a second verifier must not take the lease.
      expect(await store.claimPublish(JEB_PUBKY, 1)).toBeNull();
      await store.failExhaustedPublishes(JEB_PUBKY, 1);
      const row = await store.pool.query(
        "SELECT status, write_target, attempts, recovery_action FROM publish_requests WHERE id=$1",
        [first.id],
      );
      expect(row.rows[0]).toEqual({ status: "held", write_target: target, attempts: 2, recovery_action: "hold" });
      expect(await store.hasActivePublish(parent)).toBe(true);
      expect(await store.claimPublish(JEB_PUBKY, 1)).toBeNull();
    } finally {
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key=$1", [parent]);
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key=$1", [parent]);
      await store.close();
    }
  });

  it.each(["markPublishFailed", "markPublishFailedAuth"] as const)(
    "fences %s against stale attempts and completed holds",
    async (method) => {
      const store = new Store(process.env.DATABASE_URL!);
      const key = "fence-" + method;
      try {
        await store.insertPublishRequest({ mentionKey: key, parentUri: key, content: "Reply", evidenceId: null });
        const first = (await store.claimPublish(JEB_PUBKY, 5))!;
        expect(first.mention_key).toBe(key);
        await store.pool.query("UPDATE publish_requests SET updated_at = now() - interval '5 minutes' WHERE id=$1", [
          first.id,
        ]);
        const current = (await store.claimPublish(JEB_PUBKY, 5))!;
        expect(current.attempts).toBe(first.attempts + 1);
        const status = async () =>
          (await store.pool.query("SELECT status FROM publish_requests WHERE id=$1", [first.id])).rows[0].status;
        await store[method](first.id, "late", first.attempts);
        expect(await status()).toBe("publishing");
        await store.holdPublish(current.id, current.attempts, "verify");
        await store[method](current.id, "late", current.attempts);
        await store.markPublishDone(current.id, { attempt: current.attempts });
        expect(await status()).toBe("held");
      } finally {
        await store.pool.query("DELETE FROM publish_requests WHERE mention_key=$1", [key]);
        await store.close();
      }
    },
  );

  it("refuses to replace a mention that has no recorded bot identity", async () => {
    const store = new Store(process.env.DATABASE_URL!);
    const parent = buildUri(author, "post", buildPost(author, { content: "No identity" }).id);
    try {
      await store.migrate();
      await store.pool.query(
        "INSERT INTO handled_mentions (mention_key, status, author, bot_id) VALUES ($1, 'published', $2, NULL)",
        [parent, author],
      );
      await expect(store.reopenMentionForReplace(parent, author, owner, parent, replacement)).rejects.toThrow(
        "without a recorded Jeb identity",
      );
      await store.pool.query("UPDATE handled_mentions SET bot_id = $2 WHERE mention_key = $1", [parent, author]);
      await expect(store.reopenMentionForReplace(parent, author, owner, parent, replacement)).rejects.toThrow(
        "historical Jeb identity",
      );
      expect((await store.get(parent))?.status).toBe("published");
    } finally {
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key=$1", [parent]);
      await store.close();
    }
  });

  it("edits the latest collection revision, keeping its public id, slugged version, cover and item notes", async () => {
    const home = new Home();
    const original = buildPost(owner, {
      kind: "collection",
      name: "Weekly",
      slug: "weekly",
      cover_image: "https://example.com/cover",
      items: [{ uri: socialParent, note: "Saved" }],
    });
    home.files.set(original.path, JSON.parse(new TextDecoder().decode(original.body)));
    const collection = { title: "Weekly", description: "Updated", itemUris: [legacyParent, socialParent] };
    const op: PostWrite = { type: "collection", id: original.id, collection };
    const result = await write(home, op);
    expect(result.uri).toBe(buildUri(owner, "post", original.id));
    expect(result.path).not.toBe(original.path);
    const post = decode(result.path, result.json);
    expect(decodeContent(post)?.content).toMatchObject({
      cover_image: "https://example.com/cover",
      items: [{ uri: socialParent, note: "Saved" }],
    });
    await write(home, op);
    expect(home.writes).toHaveLength(1);

    const stale: PostWrite = {
      type: "collection",
      id: original.id,
      collection: { ...collection, description: "Pending" },
    };
    const target = await prepareWrite(home, stale, "v1");
    const newer = editPost(owner, `pubky://${owner}${result.path}`, post);
    home.files.set(newer.path, JSON.parse(new TextDecoder().decode(newer.body)));
    await expect(writePrepared(home, stale, target)).rejects.toThrow("head changed");
    expect(home.writes).toHaveLength(1);
  });

  it("keeps unknown JSON values lossless through an edit and checks the bytes accepted by the homeserver", async () => {
    const home = new Home();
    const existing = buildPost(owner, { content: "Before" });
    const payload = new TextDecoder().decode(existing.body).replace(/}$/, ',"future_counter":42.0}');
    const raw = new Map([[existing.path as string, new TextEncoder().encode(payload)]]);
    home.files.set(existing.path, JSON.parse(payload));
    const signed: Transport = {
      botPk: owner,
      getJson: home.getJson.bind(home),
      putJson: home.putJson.bind(home),
      getBytes: async (path) => {
        if (!raw.has(path)) throw Object.assign(new Error("object missing"), { status: 404 });
        return raw.get(path)!;
      },
      putBytes: async (path, body) => {
        raw.set(path, new Uint8Array(body));
        home.files.set(path, JSON.parse(new TextDecoder().decode(body)));
      },
      listPosts: home.listPosts.bind(home),
      listPostVersions: home.listPostVersions.bind(home),
      writerEpoch: home.writerEpoch.bind(home),
      reauth: home.reauth.bind(home),
      deleteJson: home.deleteJson.bind(home),
      postHead: async (id) => {
        const head = await home.postHead(id);
        return head && { ...head, body: raw.get(head.path)! };
      },
    };
    const edited = await write(signed, {
      type: "standalone",
      content: "After",
      kind: "short",
      id: existing.id,
      attachments: null,
      edit: true,
    });
    expect(new TextDecoder().decode(raw.get(edited.path))).toContain('"future_counter":42.0');
  });

  it("leaves a private draft with the reserved id private", async () => {
    const home = new Home();
    const draft = buildPost(owner, { content: "Private", root: "private" });
    home.files.set(draft.path, JSON.parse(new TextDecoder().decode(draft.body)));
    await expect(
      write(home, { type: "standalone", content: "Public", kind: "short", id: draft.id, attachments: null }),
    ).rejects.toThrow("private draft");
    expect(home.writes).toEqual([]);
  });

  it("publishes a reserved weekly id as an article with first-class attachments", async () => {
    const home = new Home();
    const id = buildPost(owner, { content: "reserved" }).id;
    const media = "https://example.com/image.png";
    const result = await write(home, {
      type: "standalone",
      content: JSON.stringify({ title: "Weekly", body: "The week" }),
      kind: "long",
      id,
      attachments: [media],
    });
    const post = decode(result.path, result.json);
    expect(parseUri(result.uri)).toMatchObject({ owner, id });
    expect(decodeContent(post)?.content).toMatchObject({ title: "Weekly", body: "The week" });
    expect(post.attachments).toMatchObject([{ uri: media }]);
    expect(home.writes).toEqual([`/pub/social/v1/posts/${id}/${id}.json`]);
  });
});
