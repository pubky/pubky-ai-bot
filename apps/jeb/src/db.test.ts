import { JEB_PUBKY } from "./weekly/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Store } from "./db.js";
import {
  claimPublish,
  failExhaustedPublishes,
  markPublishDeferred,
  reclaimUnstartedStalePublishes,
} from "./engine/publish/publish-store.js";

const url = process.env.DATABASE_URL ?? "postgres://127.0.0.1:5432/jeb_vitest";
let store: Store;

describe("idempotency state machine", () => {
  beforeAll(async () => {
    store = new Store(url);
    await store.migrate();
    await store.pool.query("DELETE FROM handled_mentions");
  });
  afterAll(async () => {
    await store.close();
  });

  it("insert-if-absent then published; second claim is exists", async () => {
    const key = "pubky://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/pub/pubky.app/posts/AAAAAAAAAAAAA";
    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    expect(await store.claim(key, "author", "bot")).toBe("exists");
    await store.mark(key, "published", { replyUri: "pubky://bot/post", rootUri: key });
    const row = await store.get(key);
    expect(row?.status).toBe("published");
    expect(row?.reply_uri).toBe("pubky://bot/post");
    expect(await store.publishedInThread("bot", key)).toBe(1);
    const skipKey = "pubky://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/pub/pubky.app/posts/SKIPREASON001";
    expect(await store.claim(skipKey, "author", "bot")).toBe("claimed");
    await store.mark(skipKey, "skipped", { skipReason: "user_turn_cap", rootUri: skipKey });
    expect((await store.get(skipKey))?.skip_reason).toBe("user_turn_cap");
  });

  it("scopes claims and recovery to the signer even on a shared queue", async () => {
    const client = await store.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM publish_requests");
      await client.query(`
        INSERT INTO publish_requests (mention_key, parent_uri, content, status, attempts, updated_at)
        VALUES ('pending', 'pending', 'reply', 'queued', 0, now()),
               ('stale', 'stale', 'reply', 'publishing', 1, now() - interval '1 hour'),
               ('exhausted', 'exhausted', 'reply', 'retry', 5, now())
      `);
      const other = "y".repeat(52);
      expect(await claimPublish(client, other, 5)).toBeNull();
      expect(await reclaimUnstartedStalePublishes(client, other)).toBe(0);
      expect(await failExhaustedPublishes(client, other, 5)).toBe(0);
      const rows = await client.query("SELECT status, attempts FROM publish_requests ORDER BY id");
      expect(rows.rows).toEqual([
        { status: "queued", attempts: 0 },
        { status: "publishing", attempts: 1 },
        { status: "retry", attempts: 5 },
      ]);
      expect((await claimPublish(client, JEB_PUBKY, 5))?.mention_key).toBe("pending");
      expect((await claimPublish(client, JEB_PUBKY, 5))?.mention_key).toBe("stale");
      expect(await failExhaustedPublishes(client, JEB_PUBKY, 5)).toBe(1);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("rotates due paused reservations behind an allowed reply even when their backoff has elapsed", async () => {
    const client = await store.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM publish_requests");
      // Transaction time is fixed. Zero backoff reproduces a worker whose
      // first deferred confirmation is already due again by the next tick.
      await client.query(`
        INSERT INTO publish_requests
          (mention_key, parent_uri, content, standalone, post_kind, write_target, next_attempt_at)
        SELECT 'paused-' || n, 'paused-' || n, 'reserved', TRUE, 'collection',
               jsonb_build_object('id', n), now() - interval '2 seconds'
        FROM generate_series(1, 18) AS n
      `);
      await client.query(`
        INSERT INTO publish_requests (mention_key, parent_uri, content, next_attempt_at)
        VALUES ('allowed', 'allowed', 'reply', now() - interval '1 second')
      `);
      const pause = { collections: true, allowConfirmWithTarget: true };
      const checked = new Set<number>();
      for (let i = 0; i < 18; i++) {
        const row = (await claimPublish(client, JEB_PUBKY, 5, 120_000, pause))!;
        expect(row.write_target).toBeTruthy();
        checked.add(row.id);
        await markPublishDeferred(client, row.id, row.attempts, "paused", row.claim_token, 0);
      }
      expect(checked.size).toBe(18);
      expect((await claimPublish(client, JEB_PUBKY, 5, 120_000, pause))?.mention_key).toBe("allowed");
      const next = await claimPublish(client, JEB_PUBKY, 5, 120_000, pause);
      expect(next?.attempts).toBe(1);
      expect(next?.write_target).toBeTruthy();
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("counts per-author last hour", async () => {
    const n = await store.publishedByAuthorLastHour("author");
    expect(n).toBeGreaterThanOrEqual(1);
  });
});

describe("replace_post_id round-trip", () => {
  let local: Store;
  const fixtureKey = "pubky://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/pub/pubky.app/posts/REPLACESTORE1";
  beforeAll(async () => {
    local = new Store(url);
    await local.migrate();
  });
  afterAll(async () => {
    // Clean up the fixture row so a shared test DB is not polluted (the
    // work-reaper suite lists stale `processing` mentions across tables).
    await local.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [fixtureKey]);
    await local.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [fixtureKey]);
    await local.close();
  });

  it("persists replace_post_id on insert and claim", async () => {
    const key = fixtureKey;
    await local.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await local.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    await local.pool.query(
      "UPDATE publish_requests SET status = 'failed' WHERE status IN ('queued', 'retry', 'publishing')",
    );
    expect(await local.claim(key, "author", "bot")).toBe("claimed");
    expect(
      await local.insertPublishRequest({
        mentionKey: key,
        parentUri: key,
        content: "new",
        evidenceId: null,
        replacePostId: "0035N9BXXT9VG",
      }),
    ).toBe(true);
    const row = await local.claimPublish(JEB_PUBKY, 5);
    expect(row?.mention_key).toBe(key);
    expect(row?.replace_post_id).toBe("0035N9BXXT9VG");
    await local.markPublishDone(row!.id, { attempt: row!.attempts });
    await local.supersedePublishForReplace(key);
    expect(
      await local.insertPublishRequest({
        mentionKey: key,
        parentUri: key,
        content: "newer",
        evidenceId: null,
        replacePostId: "0035N9BXXT9VG",
      }),
    ).toBe(true);
  });
});
