import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { postIdFromUnixMs } from "@pubky/bot-kit/crockford";
import type { Config } from "../config.js";
import { Store } from "../db.js";
import type { Nexus } from "../nexus.js";
import * as classifier from "./classify.js";
import { classifyJebMentions } from "./classify-mentions.js";
import { classifyAndStore } from "./persist.js";
import { runUpdatesSeries } from "./run.js";
import { JEB_PUBKY } from "./types.js";
import { feedbackWindow } from "./week-key.js";

const author = "a5c5o4eocnk98c7u4fcayrduwgbu5kqy7qphcfs7trxqbcxcngko";
const time = Date.parse("2026-09-01T10:00:00Z");
const id = postIdFromUnixMs(time);
const uri = `pubky://${author}/pub/pubky.app/posts/${id}`;
const content = "Jeb replies are too slow";
const cfg = {
  botPk: JEB_PUBKY,
  appUrl: "https://pubky.app",
  weeklyTz: "Europe/London",
  weeklyTokenCap: 100,
  dailyTokenBudget: 1_000_000,
  cannedReply: "yes",
} as Config;
const nexus = {
  notifications: async () => [{ timestamp: time, body: { type: "mention", post_uri: uri, mentioned_by: author } }],
  searchPostsByTag: async () => [],
  post: async () => ({ details: { author, id, indexed_at: time, uri, kind: "short", content } }),
} as unknown as Nexus;

describe("weekly feedback across runs", () => {
  const db = new Store(process.env.DATABASE_URL!);
  beforeAll(async () => {
    await db.migrate();
  });
  afterAll(async () => {
    await db.close();
  });

  it("shares the current local week's cap across live and scheduled classification, then resets", async () => {
    const client = await db.pool.connect();
    const store = { pool: client, globalDailyTokens: async () => 0 } as unknown as Store;
    const classify = vi
      .spyOn(classifier, "classifyFeedbackPost")
      .mockResolvedValue({ classification: null, tokens: 0 });
    const check = async (now: Date) => {
      classify.mockClear();
      await classifyAndStore({ cfg, store, postUri: uri, authorPk: author, content, now });
      await classifyJebMentions({
        cfg,
        store,
        nexus,
        now,
        persist: false,
        ...feedbackWindow("2026-W36", cfg.weeklyTz),
      });
      return classify.mock.calls.length;
    };
    try {
      await client.query("BEGIN");
      // Sunday 23:59 London time. The next local week begins while it is still Sunday UTC.
      await client.query(
        `INSERT INTO token_usage (mention_key, public_key, phase, total_tokens, created_at)
         VALUES ($1, $2, 'feedback', 100, '2026-09-06T22:59:00Z')`,
        [`feedback:${uri}`, author],
      );
      expect(await check(new Date("2026-09-06T22:59:30Z"))).toBe(0);
      expect(await check(new Date("2026-09-06T23:00:00Z"))).toBe(2);
    } finally {
      classify.mockRestore();
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("keeps classified feedback out of Monday's Jeb section before and after the Sunday issue", async () => {
    const client = await db.pool.connect();
    const store = { pool: client, switchOn: async () => true, globalDailyTokens: async () => 0 } as unknown as Store;
    const render = () => runUpdatesSeries({ cfg, store, nexus, weekKey: "2026-W36", dryRun: true });
    try {
      await client.query("BEGIN");
      expect((await render()).markdown).toContain(`/post/${author}/${id}`);
      const stored = uri.replace("/pub/pubky.app/", "/pub/social/v1/");
      await client.query(
        `INSERT INTO feedback_items (post_uri, author_pk, kinds, quote, week_key, source, detected_at)
         VALUES ($1, $2, '{complaint}', $3, '2026-W36', 'classifier', $4)`,
        [stored, author, content, new Date(time)],
      );
      expect((await render()).skipped).toBe(true);
      await client.query("UPDATE feedback_items SET included_in_post_uri = $1 WHERE post_uri = $2", [
        `pubky://${JEB_PUBKY}/pub/pubky.app/posts/0035N8NR4ATE0`,
        stored,
      ]);
      expect((await render()).skipped).toBe(true);
      // The Sunday article also includes feedback collected by tag without any classifier kinds.
      await client.query("UPDATE feedback_items SET source = 'tag', kinds = '{}' WHERE post_uri = $1", [stored]);
      expect((await render()).skipped).toBe(true);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
