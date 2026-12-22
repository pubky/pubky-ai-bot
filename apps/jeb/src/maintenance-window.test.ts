import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Store } from "./db.js";
import type { Config } from "./config.js";
import { listenHealth, closeServer } from "./health.js";
import { runIngest as engineRunIngest, type IngestConfig, type IngestDeps } from "./engine/ingest.js";
import { postIdFromUnixMs } from "@pubky/bot-kit/crockford";
import {
  advanceCursorForMaintenanceWindow,
  isInMaintenanceWindow,
  isPreMaintenanceNotification,
  JEB_MAINTENANCE_SWITCH_LOCK,
  notificationEffectiveTimestampMs,
  pauseIntakeForDrain,
  snapshotSwitchesForMaintenance,
  verifyPreMaintenanceAccounted,
  type NotificationPageClient,
  type Queryable,
} from "./engine/maintenance.js";
import { Nexus } from "@pubky/bot-kit/nexus/nexus";
import { postIdentityKey, type Notification } from "@pubky/bot-kit/types";
import type { Transport } from "./engine/publish/homeserver.js";
import {
  getCursor as getCursorSql,
  insertMaintenanceWindow,
  listMaintenanceWindows as listMaintenanceWindowsSql,
  setCursor as setCursorSql,
} from "./engine/queue/ingest-store.js";
import { switchOn as switchOnSql } from "@pubky/bot-kit/queue/switch-store";
import { enqueueStandalonePost, runPublish } from "./publish.js";
import { classifyMaintenanceCliError } from "../../../scripts/ops/maintenance-window.js";

const DB = process.env.DATABASE_URL!;
const TEST_BOT = "9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y";
const AUTHOR = "a5c5o4eocnk98c7u4fcayrduwgbu5kqy7qphcfs7trxqbcxcngko";
const NEXUS_URL = "http://maintenance-window-test.invalid";

function makeMention(
  createdAtMs: number,
  notificationTsMs: number,
  opts: { v1?: boolean } = {},
): { uri: string; identityKey: string; notification: Notification } {
  const postId = postIdFromUnixMs(createdAtMs);
  const uri = opts.v1
    ? `pubky://${AUTHOR}/pub/social/v1/posts/${postId}`
    : `pubky://${AUTHOR}/pub/pubky.app/posts/${postId}`;
  return {
    uri,
    identityKey: postIdentityKey(uri),
    notification: {
      timestamp: notificationTsMs,
      body: {
        type: "mention",
        post_uri: uri,
        mentioned_by: AUTHOR,
      },
    },
  };
}

async function seedSavedPause(store: Store, startMs: number): Promise<void> {
  await store.pool.query(
    `INSERT INTO public.maintenance_switch_snapshot (id, captured_at, kill_switch_disabled, switch_flags)
     VALUES (1, to_timestamp($1 / 1000.0), FALSE, '{}'::jsonb)
     ON CONFLICT (id) DO UPDATE
       SET captured_at = EXCLUDED.captured_at,
           kill_switch_disabled = EXCLUDED.kill_switch_disabled,
           switch_flags = EXCLUDED.switch_flags`,
    [startMs],
  );
  await store.pool.query(
    `INSERT INTO public.switches (name, on_flag, updated_at)
     VALUES ('global', TRUE, now())
     ON CONFLICT (name) DO UPDATE SET on_flag = TRUE, updated_at = now()`,
  );
  await store.pool.query("UPDATE public.kill_switch SET disabled = TRUE WHERE id = 1");
}

function readOpsSql(name: string): string {
  return readFileSync(new URL(`../../../ops/sql/${name}`, import.meta.url), "utf8");
}

async function execSqlFile(store: Store, name: string): Promise<void> {
  const sql = readOpsSql(name);
  const client = await store.pool.connect();
  try {
    await client.query(sql);
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

async function clearActiveQueues(store: Store): Promise<void> {
  await store.pool.query("UPDATE public.work_queue SET status = 'done' WHERE status IN ('queued', 'claimed')");
  await store.pool.query(
    "UPDATE public.publish_requests SET status = 'failed' WHERE status IN ('queued', 'retry', 'publishing', 'held')",
  );
  await store.pool.query(
    "UPDATE public.artifact_tags SET status = 'failed' WHERE status IN ('queued', 'retry', 'publishing', 'revoking')",
  );
  await store.pool.query(
    "UPDATE public.collection_rules SET pending_items = '{}'::text[] WHERE cardinality(pending_items) > 0",
  );
}

describe("Stage C1/C4 SQL switch preservation and queue-drain guards", () => {
  let store: Store;

  const resetSwitchTables = async () => {
    await store.pool.query("DELETE FROM public.cursor_state WHERE bot_id = $1 AND nexus_url = $2", [
      TEST_BOT,
      NEXUS_URL,
    ]);
    await store.pool.query("DELETE FROM public.maintenance_switch_snapshot");
    await store.pool.query("DELETE FROM public.switches");
    await store.pool.query("UPDATE public.kill_switch SET disabled = FALSE WHERE id = 1");
    await store.pool.query("DELETE FROM public.work_queue WHERE mention_key LIKE $1 OR mention_key LIKE $2", [
      `pubky://${AUTHOR}/%`,
      `${AUTHOR}:%`,
    ]);
    await store.pool.query(
      "DELETE FROM public.publish_requests WHERE mention_key LIKE $1 OR mention_key LIKE $2 OR mention_key LIKE 'weekly:%'",
      [`pubky://${AUTHOR}/%`, `${AUTHOR}:%`],
    );
    await store.pool.query("DELETE FROM public.handled_mentions WHERE mention_key LIKE $1 OR mention_key LIKE $2", [
      `pubky://${AUTHOR}/%`,
      `${AUTHOR}:%`,
    ]);
    await store.pool.query("DELETE FROM public.collection_rules WHERE collection_key LIKE 'maint-test-%'");
    await clearActiveQueues(store);
  };

  beforeAll(async () => {
    store = new Store(DB);
    await store.migrate();
    await resetSwitchTables();
  });

  afterEach(resetSwitchTables);

  afterAll(async () => {
    await store.close();
  });

  it("preserves exact pre-maintenance switches and kill_switch across snapshot, global pause, re-run, and restore", async () => {
    // Baseline: proactive=TRUE, collections=TRUE, replies=FALSE, scout absent, kill_switch=FALSE.
    await store.pool.query(
      `INSERT INTO public.switches (name, on_flag) VALUES
         ('proactive', TRUE),
         ('collections', TRUE),
         ('replies', FALSE)`,
    );
    await store.pool.query("UPDATE public.kill_switch SET disabled = FALSE WHERE id = 1");

    // Step C1a/b: snapshot + stop intake and new weekly scheduling only (weekly send/generation/replies/global/kill_switch untouched).
    await execSqlFile(store, "maintenance-pause-drain.sql");
    expect(await store.switchOn("consumption")).toBe(true);
    expect(await store.switchOn("weekly_schedule")).toBe(true);
    expect(await store.switchOn("weekly")).toBe(false);
    expect(await store.switchOn("generation")).toBe(false);
    expect(await store.switchOn("replies")).toBe(false);
    expect(await store.killSwitchOn()).toBe(false);

    // Step C1d: assert global pause once queues are empty.
    await execSqlFile(store, "maintenance-global-pause.sql");
    expect(await store.switchOn("global")).toBe(true);
    expect(await store.switchOn("weekly_schedule")).toBe(true);
    expect(await store.switchOn("weekly")).toBe(true);
    expect(await store.switchOn("replies")).toBe(true);
    expect(await store.killSwitchOn()).toBe(true);

    // Re-running maintenance-pause-drain.sql while already paused must NOT clobber the baseline snapshot.
    await execSqlFile(store, "maintenance-pause-drain.sql");

    // Step C4: restore exact pre-maintenance flags.
    await execSqlFile(store, "maintenance-restore-switches.sql");

    const rows = await store.pool.query<{ name: string; on_flag: boolean }>(
      "SELECT name, on_flag FROM public.switches ORDER BY name",
    );
    expect(rows.rows).toEqual([
      { name: "collections", on_flag: true },
      { name: "proactive", on_flag: true },
      { name: "replies", on_flag: false },
    ]);
    expect(await store.killSwitchOn()).toBe(false);
    const snap = await store.pool.query("SELECT 1 FROM public.maintenance_switch_snapshot");
    expect(snap.rowCount).toBe(0);
  });

  it("lets an already-queued weekly post drain under maintenance-pause-drain.sql before global pause", async () => {
    const queued = await enqueueStandalonePost(store, {
      content: "Weekly summary queued right before cutover drain.",
      kind: "short",
      approvedBy: "weekly",
    });
    await store.pool.query(
      `INSERT INTO public.weekly_posts (series, week_key, status, mention_key)
       VALUES ('feedback', '2026-W50', 'queued', $1)
       ON CONFLICT (series, week_key) DO UPDATE SET status = 'queued', mention_key = EXCLUDED.mention_key`,
      [queued.mentionKey],
    );

    await execSqlFile(store, "maintenance-pause-drain.sql");
    expect(await store.switchOn("weekly_schedule")).toBe(true);
    expect(await store.switchOn("weekly")).toBe(false);

    const putPaths: string[] = [];
    const files = new Map<string, unknown>();
    const fakeTransport: Transport = {
      botPk: TEST_BOT,
      reauth: async () => undefined,
      putBytes: async () => undefined,
      putJson: async (path, json) => {
        files.set(path, json);
        putPaths.push(path);
      },
      getJson: async (path) => files.get(path) ?? null,
      listPosts: async () => [],
      deleteJson: async () => undefined,
    };
    const stop = await runPublish(
      {
        disabledEnv: false,
        maxPublishAttempts: 5,
        publishStaleMs: 120_000,
        selfTags: false,
        databaseUrl: DB,
        nexusUrl: NEXUS_URL,
        writerEpoch: "v0" as const,
        secretKeyHex: "00".repeat(32),
        appUrl: "https://pubky.app",
      } as Config,
      { transport: fakeTransport },
    );
    try {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const cur = await store.pool.query<{ status: string }>(
          "SELECT status FROM public.publish_requests WHERE mention_key = $1",
          [queued.mentionKey],
        );
        const remaining = await store.pool.query<{ n: number }>(
          "SELECT COUNT(*)::int AS n FROM public.publish_requests WHERE status IN ('queued', 'retry', 'publishing', 'held')",
        );
        if (cur.rows[0]?.status === "published" && Number(remaining.rows[0]?.n ?? 0) === 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const final = await store.pool.query<{ status: string; last_error: string | null }>(
        "SELECT status, last_error FROM public.publish_requests WHERE mention_key = $1",
        [queued.mentionKey],
      );
      expect(final.rows[0]?.status, `last_error=${final.rows[0]?.last_error}`).toBe("published");
      expect(putPaths.length).toBeGreaterThanOrEqual(1);
    } finally {
      await stop();
      await store.pool.query("DELETE FROM public.weekly_posts WHERE series = 'feedback' AND week_key = '2026-W50'");
      await store.pool.query("DELETE FROM public.publish_requests WHERE mention_key = $1", [queued.mentionKey]);
    }

    // Once drained, maintenance-global-pause.sql must succeed cleanly.
    await execSqlFile(store, "maintenance-global-pause.sql");
    expect(await store.killSwitchOn()).toBe(true);
    await execSqlFile(store, "maintenance-restore-switches.sql");
    expect(await store.switchOn("weekly_schedule")).toBe(false);
  });

  it("restores pre-existing kill_switch=TRUE accurately", async () => {
    await store.pool.query("UPDATE public.kill_switch SET disabled = TRUE WHERE id = 1");
    await execSqlFile(store, "maintenance-pause-drain.sql");
    await execSqlFile(store, "maintenance-global-pause.sql");
    await execSqlFile(store, "maintenance-restore-switches.sql");
    expect(await store.killSwitchOn()).toBe(true);
  });

  it("global-pause SQL fails closed on missing snapshot, active publish_requests, held publishes, and pending collection updates", async () => {
    // Missing snapshot -> fails closed.
    await expect(execSqlFile(store, "maintenance-global-pause.sql")).rejects.toThrow(
      /maintenance_switch_snapshot row missing/,
    );

    // Snapshot present, active publish_requests row -> fails closed.
    await execSqlFile(store, "maintenance-pause-drain.sql");
    const uri = makeMention(Date.UTC(2026, 11, 10, 12, 0, 0), Date.UTC(2026, 11, 10, 12, 0, 1)).uri;
    expect(await store.claim(uri, AUTHOR, TEST_BOT)).toBe("claimed");
    await store.insertPublishRequest({ mentionKey: uri, parentUri: uri, content: "in flight", evidenceId: null });
    await expect(execSqlFile(store, "maintenance-global-pause.sql")).rejects.toThrow(/queues are not drained/);
    expect(await store.killSwitchOn()).toBe(false);

    // Held publish_requests row (#53 writer-epoch hold) -> fails closed.
    await store.pool.query("UPDATE public.publish_requests SET status = 'held' WHERE mention_key = $1", [uri]);
    await expect(execSqlFile(store, "maintenance-global-pause.sql")).rejects.toThrow(/held=1/);
    await store.pool.query("UPDATE public.publish_requests SET status = 'failed' WHERE mention_key = $1", [uri]);

    // Pending collection_rules items (#53) -> fails closed.
    await store.pool.query(
      `INSERT INTO public.collection_rules (collection_key, title, description, pending_items)
       VALUES ('maint-test-1', 'Test Collection', 'Maintenance guard test', ARRAY['pubky://x/pub/social/v1/posts/ABC'])`,
    );
    await expect(execSqlFile(store, "maintenance-global-pause.sql")).rejects.toThrow(/pending_collections=1/);
    await store.pool.query("DELETE FROM public.collection_rules WHERE collection_key = 'maint-test-1'");

    // Once all queues/holds/pending collections are clear, global pause succeeds.
    await execSqlFile(store, "maintenance-global-pause.sql");
    expect(await store.killSwitchOn()).toBe(true);
  });

  it("re-running snapshot-and-drain keeps original captured_at windowStartMs so between-attempt mentions classify as duringMaintenance", async () => {
    const client = await store.pool.connect();
    let firstWindowStartMs: number;
    let secondWindowStartMs: number;
    try {
      await client.query("BEGIN");
      const first = await snapshotSwitchesForMaintenance(client as unknown as Queryable);
      await pauseIntakeForDrain(client as unknown as Queryable);
      await client.query("COMMIT");
      firstWindowStartMs = first.windowStartMs;

      await new Promise((r) => setTimeout(r, 30));

      await client.query("BEGIN");
      const second = await snapshotSwitchesForMaintenance(client as unknown as Queryable);
      await pauseIntakeForDrain(client as unknown as Queryable);
      await client.query("COMMIT");
      secondWindowStartMs = second.windowStartMs;
    } finally {
      client.release();
    }

    expect(secondWindowStartMs).toBe(firstWindowStartMs);
    const betweenAttemptMention = makeMention(firstWindowStartMs + 10, firstWindowStartMs + 15);
    await execSqlFile(store, "maintenance-global-pause.sql");

    await store.setCursor(TEST_BOT, NEXUS_URL, firstWindowStartMs - 1_000, true);
    const v = await verifyPreMaintenanceAccounted({
      db: store.pool as unknown as Queryable,
      nexus: { notificationsStrict: async () => [betweenAttemptMention.notification] },
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowEndMs: firstWindowStartMs + 60_000,
      nowMs: firstWindowStartMs + 65_000,
    });
    expect(v.ok).toBe(true);
    expect(v.windowStartMs).toBe(firstWindowStartMs);
    expect(v.preMaintenanceCount).toBe(0);
    expect(v.duringMaintenanceCount).toBe(1);
  });

  it("restore-switches SQL fails closed when snapshot row is missing", async () => {
    await store.pool.query("INSERT INTO public.switches (name, on_flag) VALUES ('proactive', TRUE)");
    await expect(execSqlFile(store, "maintenance-restore-switches.sql")).rejects.toThrow(
      /maintenance_switch_snapshot row missing/,
    );
    const row = await store.pool.query<{ on_flag: boolean }>(
      "SELECT on_flag FROM public.switches WHERE name = 'proactive'",
    );
    expect(row.rows[0]?.on_flag).toBe(true);
  });

  it("serializes concurrent restore and global-pause across two Postgres clients via advisory lock", async () => {
    await store.pool.query("INSERT INTO public.switches (name, on_flag) VALUES ('proactive', TRUE)");
    await execSqlFile(store, "maintenance-pause-drain.sql");
    await execSqlFile(store, "maintenance-global-pause.sql");

    // Client A acquires the advisory lock and begins restoring switches (deleting the snapshot).
    const clientA = await store.pool.connect();
    let globalPausePromise: Promise<void> | null = null;
    try {
      await clientA.query("BEGIN");
      await clientA.query("SELECT pg_advisory_xact_lock($1)", [JEB_MAINTENANCE_SWITCH_LOCK]);
      await clientA.query("DELETE FROM public.switches WHERE name <> 'proactive'");
      await clientA.query("UPDATE public.kill_switch SET disabled = FALSE WHERE id = 1");
      await clientA.query("DELETE FROM public.maintenance_switch_snapshot WHERE id = 1");

      // Client B attempts global-pause concurrently: must block until Client A commits,
      // then fail closed on the missing snapshot instead of leaving all switches ON without a snapshot.
      let bSettled = false;
      globalPausePromise = execSqlFile(store, "maintenance-global-pause.sql").finally(() => {
        bSettled = true;
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(bSettled, "global-pause must block while restore holds advisory lock").toBe(false);

      await clientA.query("COMMIT");
      await expect(globalPausePromise).rejects.toThrow(/maintenance_switch_snapshot row missing/);
    } catch (e) {
      await clientA.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      clientA.release();
      if (globalPausePromise) await globalPausePromise.catch(() => undefined);
    }

    // Final state must reflect Client A's exact restore, never Client B's global pause.
    const rows = await store.pool.query<{ name: string; on_flag: boolean }>(
      "SELECT name, on_flag FROM public.switches ORDER BY name",
    );
    expect(rows.rows).toEqual([{ name: "proactive", on_flag: true }]);
    expect(await store.killSwitchOn()).toBe(false);
  });
});

describe("maintenance window mention skipping: before, during, after, and delayed Nexus indexing", () => {
  let store: Store;
  const W_START = Date.UTC(2026, 11, 10, 18, 0, 0); // 18:00:00Z
  const W_END = Date.UTC(2026, 11, 10, 18, 10, 0); // 18:10:00Z

  const cleanup = async () => {
    await store.pool.query("DELETE FROM public.maintenance_switch_snapshot");
    await store.pool.query("DELETE FROM public.maintenance_windows WHERE bot_id = $1", [TEST_BOT]);
    await store.pool.query("DELETE FROM public.cursor_state WHERE bot_id = $1", [TEST_BOT]);
    await store.pool.query("DELETE FROM public.work_queue WHERE mention_key LIKE $1 OR mention_key LIKE $2", [
      `pubky://${AUTHOR}/%`,
      `${AUTHOR}:%`,
    ]);
    await store.pool.query("DELETE FROM public.publish_requests WHERE mention_key LIKE $1 OR mention_key LIKE $2", [
      `pubky://${AUTHOR}/%`,
      `${AUTHOR}:%`,
    ]);
    await store.pool.query("DELETE FROM public.handled_mentions WHERE mention_key LIKE $1 OR mention_key LIKE $2", [
      `pubky://${AUTHOR}/%`,
      `${AUTHOR}:%`,
    ]);
    await store.pool.query("DELETE FROM public.collection_rules WHERE collection_key LIKE 'maint-test-%'");
    await store.pool.query("DELETE FROM public.switches");
    await store.pool.query("UPDATE public.kill_switch SET disabled = FALSE WHERE id = 1");
    await clearActiveQueues(store);
  };

  beforeAll(async () => {
    store = new Store(DB);
    await store.migrate();
    await cleanup();
  });

  afterEach(cleanup);

  afterAll(async () => {
    await store.close();
  });

  function withTx<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return (async () => {
      const client = await store.pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn(client as unknown as Queryable);
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    })();
  }

  it("decodes Crockford post timestamps so late-indexed mentions preserve authoring time", () => {
    const preLate = makeMention(W_START - 2_000, W_START + 5_000);
    const duringLate = makeMention(W_START + 60_000, W_END + 45_000);
    const afterNormal = makeMention(W_END + 5_000, W_END + 6_000);
    const windows = [{ startedAtMs: W_START, endedAtMs: W_END }];

    expect(notificationEffectiveTimestampMs(preLate.notification, W_END + 120_000)).toBe(W_START - 2_000);
    expect(isPreMaintenanceNotification(preLate.notification, W_START, W_END + 120_000)).toBe(true);
    expect(isInMaintenanceWindow(preLate.notification, windows, W_END + 120_000)).toBe(false);

    expect(notificationEffectiveTimestampMs(duringLate.notification, W_END + 120_000)).toBe(W_START + 60_000);
    expect(isInMaintenanceWindow(duringLate.notification, windows, W_END + 120_000)).toBe(true);

    expect(isInMaintenanceWindow(afterNormal.notification, windows, W_END + 120_000)).toBe(false);
  });

  it("requires an initialized cursor for the exact saved-pause bot and Nexus URL before fetching", async () => {
    await seedSavedPause(store, W_START);
    await store.setCursor(TEST_BOT, NEXUS_URL, W_START - 1_000, true);
    const otherUrl = NEXUS_URL + "/";
    const opts = {
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus: {
        notificationsStrict: async () => {
          throw new Error("unexpected Nexus request");
        },
      },
      botPk: TEST_BOT,
      nexusUrl: otherUrl,
      windowEndMs: W_END,
      nowMs: W_END + 1_000,
    };
    for (const pair of [
      { botPk: TEST_BOT, nexusUrl: otherUrl },
      { botPk: AUTHOR, nexusUrl: NEXUS_URL },
    ]) {
      const result = await advanceCursorForMaintenanceWindow({ ...opts, ...pair });
      expect(result.advanced).toBe(false);
      expect(result.verification.reason).toContain("no initialized cursor");
      expect(await store.listMaintenanceWindows(pair.botPk, pair.nexusUrl)).toEqual([]);
      const rows = await store.pool.query("SELECT 1 FROM public.cursor_state WHERE bot_id = $1 AND nexus_url = $2", [
        pair.botPk,
        pair.nexusUrl,
      ]);
      expect(rows.rowCount).toBe(0);
    }
    await store.setCursor(TEST_BOT, otherUrl, 0, false);
    const uninitialized = await advanceCursorForMaintenanceWindow(opts);
    expect(uninitialized.advanced).toBe(false);
    expect(uninitialized.verification.reason).toContain("no initialized cursor");
    const pending = await store.pool.query(
      "SELECT first_boot_done FROM public.cursor_state WHERE bot_id = $1 AND nexus_url = $2",
      [TEST_BOT, otherUrl],
    );
    expect(pending.rows).toEqual([{ first_boot_done: false }]);
    expect(await store.listMaintenanceWindows(TEST_BOT, otherUrl)).toEqual([]);
    expect((await store.getCursor(TEST_BOT, NEXUS_URL)).lastTs).toBe(W_START - 1_000);
  });

  it.each(["deleted", "advanced"])("rejects a cursor %s during Nexus verification", async (change) => {
    await seedSavedPause(store, W_START);
    await store.setCursor(TEST_BOT, NEXUS_URL, W_START - 1_000, true);
    const result = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus: {
        notificationsStrict: async () => {
          if (change === "deleted") {
            await store.pool.query("DELETE FROM public.cursor_state WHERE bot_id = $1", [TEST_BOT]);
          } else {
            await store.setCursor(TEST_BOT, NEXUS_URL, W_START, true);
          }
          return [];
        },
      },
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowEndMs: W_END,
      nowMs: W_END + 1_000,
    });
    expect(result.advanced).toBe(false);
    expect(result.verification.reason).toContain("cursor changed or vanished");
    expect(await store.listMaintenanceWindows(TEST_BOT, NEXUS_URL)).toEqual([]);
    const rows = await store.pool.query("SELECT last_ts FROM public.cursor_state WHERE bot_id = $1", [TEST_BOT]);
    expect(rows.rows.map((row) => Number(row.last_ts))).toEqual(change === "deleted" ? [] : [W_START]);
  });

  it("refuses to advance cursor when any pre-maintenance notification is unaccounted or still processing", async () => {
    await seedSavedPause(store, W_START);
    await store.setCursor(TEST_BOT, NEXUS_URL, W_START - 30_000, true);
    const accounted = makeMention(W_START - 20_000, W_START - 19_000);
    const unaccounted = makeMention(W_START - 2_000, W_START - 1_000);
    const preLateIndexed = makeMention(W_START - 1_500, W_START + 4_000);
    const during = makeMention(W_START + 30_000, W_START + 31_000);

    expect(await store.claim(accounted.identityKey, AUTHOR, TEST_BOT, accounted.uri)).toBe("claimed");
    await store.mark(accounted.identityKey, "published", {
      replyUri: `pubky://${TEST_BOT}/pub/pubky.app/posts/REPLY00000001`,
    });

    const nexus: NotificationPageClient = {
      notificationsStrict: async () => [
        during.notification,
        preLateIndexed.notification,
        unaccounted.notification,
        accounted.notification,
      ],
    };

    const blocked = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowStartMs: W_START,
      windowEndMs: W_END,
      nowMs: W_END + 60_000,
    });
    expect(blocked.advanced).toBe(false);
    expect(blocked.verification.ok).toBe(false);
    expect(blocked.verification.unaccounted.map((u) => u.mentionKey).sort()).toEqual(
      [unaccounted.identityKey, preLateIndexed.identityKey].sort(),
    );
    // Cursor and maintenance_windows MUST remain untouched.
    expect((await store.getCursor(TEST_BOT, NEXUS_URL)).lastTs).toBe(W_START - 30_000);
    expect(await store.listMaintenanceWindows(TEST_BOT, NEXUS_URL)).toEqual([]);

    // Claiming without finishing (still processing) must STILL fail closed.
    expect(await store.claim(unaccounted.identityKey, AUTHOR, TEST_BOT, unaccounted.uri)).toBe("claimed");
    expect(await store.claim(preLateIndexed.identityKey, AUTHOR, TEST_BOT, preLateIndexed.uri)).toBe("claimed");
    const stillProcessing = await verifyPreMaintenanceAccounted({
      db: store.pool as unknown as Queryable,
      nexus,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowStartMs: W_START,
      windowEndMs: W_END,
      nowMs: W_END + 60_000,
    });
    expect(stillProcessing.ok).toBe(false);
    expect(stillProcessing.unaccounted).toHaveLength(2);

    // Once all pre-maintenance mentions reach terminal status (published/skipped), cursor advances cleanly.
    await store.mark(unaccounted.identityKey, "published", {
      replyUri: `pubky://${TEST_BOT}/pub/pubky.app/posts/REPLY00000002`,
    });
    await store.mark(preLateIndexed.identityKey, "skipped", { skipReason: "policy_test" });

    const advanced = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowStartMs: W_START,
      windowEndMs: W_END,
      nowMs: W_END + 60_000,
    });
    expect(advanced.advanced).toBe(true);
    expect(advanced.cursor).toEqual({ lastTs: W_END, firstBootDone: true });
    expect(await store.listMaintenanceWindows(TEST_BOT, NEXUS_URL)).toEqual([
      { startedAtMs: W_START, endedAtMs: W_END },
    ]);
  });

  it("rejects missing snapshot, mismatched windowStartMs, Unix seconds, inactive global pause, and plain non-transactional Pool", async () => {
    const emptyNexus: NotificationPageClient = { notificationsStrict: async () => [] };

    // 1. Missing snapshot -> rejects.
    await expect(
      advanceCursorForMaintenanceWindow({
        db: store.pool as unknown as Queryable,
        withTransaction: withTx,
        nexus: emptyNexus,
        botPk: TEST_BOT,
        nexusUrl: NEXUS_URL,
        windowStartMs: W_START,
        windowEndMs: W_END,
        nowMs: W_END + 1_000,
      }),
    ).rejects.toThrow(/maintenance_switch_snapshot missing/);

    // 2. Saved snapshot present, mismatched windowStartMs -> rejects.
    await seedSavedPause(store, W_START);
    await expect(
      advanceCursorForMaintenanceWindow({
        db: store.pool as unknown as Queryable,
        withTransaction: withTx,
        nexus: emptyNexus,
        botPk: TEST_BOT,
        nexusUrl: NEXUS_URL,
        windowStartMs: W_START + 5_000,
        windowEndMs: W_END,
        nowMs: W_END + 1_000,
      }),
    ).rejects.toThrow(/does not match saved maintenance_switch_snapshot/);

    // 3. Unix seconds instead of milliseconds -> rejects.
    await expect(
      advanceCursorForMaintenanceWindow({
        db: store.pool as unknown as Queryable,
        withTransaction: withTx,
        nexus: emptyNexus,
        botPk: TEST_BOT,
        nexusUrl: NEXUS_URL,
        windowStartMs: Math.floor(W_START / 1000),
        windowEndMs: Math.floor(W_END / 1000),
        requireSavedPause: false,
        nowMs: W_END + 1_000,
      }),
    ).rejects.toThrow(/Unix milliseconds required/);

    // 4. Global pause inactive -> returns advanced=false with zero DB writes.
    await store.setCursor(TEST_BOT, NEXUS_URL, W_START - 60_000, true);
    await store.pool.query("UPDATE public.kill_switch SET disabled = FALSE WHERE id = 1");
    const notPaused = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus: emptyNexus,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowEndMs: W_END,
      nowMs: W_END + 1_000,
    });
    expect(notPaused.advanced).toBe(false);
    expect(notPaused.verification.reason).toContain("global pause is not active");

    // 5. Plain non-transactional Pool passed into withTransaction -> rejected by PostgreSQL SAVEPOINT (25P01).
    await store.pool.query("UPDATE public.kill_switch SET disabled = TRUE WHERE id = 1");
    await expect(
      advanceCursorForMaintenanceWindow({
        db: store.pool as unknown as Queryable,
        withTransaction: (fn) => fn(store.pool as unknown as Queryable),
        nexus: emptyNexus,
        botPk: TEST_BOT,
        nexusUrl: NEXUS_URL,
        windowEndMs: W_END,
        nowMs: W_END + 1_000,
      }),
    ).rejects.toThrow(/SAVEPOINT can only be used in transaction blocks/i);
    expect(await store.listMaintenanceWindows(TEST_BOT, NEXUS_URL)).toEqual([]);
  });

  it("rejects malformed mention/reply or missing body.type with zero DB mutations, ignores unrelated types, and handles Social v1 postIdentityKey", async () => {
    await seedSavedPause(store, W_START);
    await store.setCursor(TEST_BOT, NEXUS_URL, W_START - 60_000, true);

    // Malformed mention (missing mentioned_by), malformed reply (invalid parent), and missing body.type must block.
    const malformedFeed: Notification[] = [
      {
        timestamp: W_START - 5_000,
        body: {
          type: "mention",
          post_uri: `pubky://${AUTHOR}/pub/social/v1/posts/${postIdFromUnixMs(W_START - 5_000)}`,
        },
      },
      {
        timestamp: W_START - 4_000,
        body: {
          type: "reply",
          reply_uri: `pubky://${AUTHOR}/pub/social/v1/posts/${postIdFromUnixMs(W_START - 4_000)}`,
          replied_by: AUTHOR,
          parent_post_uri: "not-a-uri",
        },
      },
      {
        timestamp: W_START - 3_000,
        body: { post_uri: `pubky://${AUTHOR}/pub/social/v1/posts/${postIdFromUnixMs(W_START - 3_000)}` },
      },
    ];
    const blockedMalformed = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus: { notificationsStrict: async () => malformedFeed },
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowEndMs: W_END,
      nowMs: W_END + 1_000,
    });
    expect(blockedMalformed.advanced).toBe(false);
    expect(blockedMalformed.verification.malformed).toHaveLength(3);
    expect((await store.getCursor(TEST_BOT, NEXUS_URL)).lastTs).toBe(W_START - 60_000);
    expect(await store.listMaintenanceWindows(TEST_BOT, NEXUS_URL)).toEqual([]);

    // Valid Social v1 mention + unrelated notification types (follow, tag_post, repost, bookmark).
    const v1Pre = makeMention(W_START - 10_000, W_START - 9_000, { v1: true });
    expect(await store.claim(v1Pre.identityKey, AUTHOR, TEST_BOT, v1Pre.uri)).toBe("claimed");
    await store.mark(v1Pre.identityKey, "published", {
      replyUri: `pubky://${TEST_BOT}/pub/social/v1/posts/REPLYV1000001`,
    });
    const handledV1 = await store.get(v1Pre.identityKey);
    expect(handledV1?.source_uri).toBe(v1Pre.uri);

    const mixedFeed: Notification[] = [
      v1Pre.notification,
      v1Pre.notification, // duplicate v1 event must dedupe by postIdentityKey
      { timestamp: W_START - 8_000, body: { type: "follow", followed_by: AUTHOR } },
      { timestamp: W_START - 7_000, body: { type: "tag_post", tagged_by: AUTHOR, post_uri: v1Pre.uri } },
      { timestamp: W_START - 6_000, body: { type: "repost", reposted_by: AUTHOR, post_uri: v1Pre.uri } },
      { timestamp: W_START - 5_000, body: { type: "bookmark", bookmarked_by: AUTHOR, post_uri: v1Pre.uri } },
    ];
    const okMixed = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus: { notificationsStrict: async () => mixedFeed },
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowEndMs: W_END,
      nowMs: W_END + 1_000,
    });
    expect(okMixed.advanced).toBe(true);
    expect(okMixed.verification.malformed).toEqual([]);
    expect(okMixed.verification.preMaintenanceCount).toBe(1);
    expect(okMixed.cursor.lastTs).toBe(W_END);
  });

  it("handles rollback across prior maintenance windows: skips Window 1 mentions while still blocking missed between-window mentions", async () => {
    const W1_START = W_START;
    const W1_END = W_END;
    const W2_START = W_END + 600_000; // 10 minutes after cutover
    const W2_END = W2_START + 300_000;

    // Window 1 already recorded in maintenance_windows; cursor stayed before W1_START on legacy rollback DB.
    await insertMaintenanceWindow(store.pool as unknown as Queryable, TEST_BOT, NEXUS_URL, W1_START, W1_END);
    await store.setCursor(TEST_BOT, NEXUS_URL, W1_START - 30_000, true);
    await seedSavedPause(store, W2_START);

    const inWindow1 = makeMention(W1_START + 60_000, W1_START + 61_000, { v1: true });
    const betweenWindows = makeMention(W1_END + 120_000, W1_END + 121_000, { v1: true });
    const inWindow2 = makeMention(W2_START + 30_000, W2_START + 31_000, { v1: true });

    const nexus: NotificationPageClient = {
      notificationsStrict: async () => [inWindow2.notification, betweenWindows.notification, inWindow1.notification],
    };

    // Missed mention between Window 1 and Window 2 MUST still block Window 2 advancement.
    const blocked = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowEndMs: W2_END,
      nowMs: W2_END + 5_000,
    });
    expect(blocked.advanced).toBe(false);
    expect(blocked.verification.unaccounted.map((u) => u.mentionKey)).toEqual([betweenWindows.identityKey]);
    expect(await store.get(inWindow1.identityKey)).toBeNull();

    // Once the between-window mention is accounted for, Window 2 advances and atomically records Window 1's skip.
    expect(await store.claim(betweenWindows.identityKey, AUTHOR, TEST_BOT, betweenWindows.uri)).toBe("claimed");
    await store.mark(betweenWindows.identityKey, "published", {
      replyUri: `pubky://${TEST_BOT}/pub/social/v1/posts/BETWEEN00001`,
    });

    const advanced = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowEndMs: W2_END,
      nowMs: W2_END + 5_000,
    });
    expect(advanced.advanced).toBe(true);
    expect(advanced.verification.priorWindowSkips).toHaveLength(1);
    const w1Row = await store.get(inWindow1.identityKey);
    expect(w1Row?.status).toBe("skipped");
    expect(w1Row?.skip_reason).toBe("maintenance_window");
    expect(w1Row?.source_uri).toBe(inWindow1.uri);
  });

  it("replays a clock-skewed mention at the clamped cursor behind multiple pages of newer notifications", async () => {
    await seedSavedPause(store, W_START);
    await store.setCursor(TEST_BOT, NEXUS_URL, W_START - 60_000, true);

    const duringSkewRange = makeMention(W_START + 60_000, W_END - 1_500);
    const postSkewed = makeMention(W_END + 1_000, W_END - 2_000);
    const feed: Notification[] = [duringSkewRange.notification, postSkewed.notification];

    const adv = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus: { notificationsStrict: async () => feed },
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowEndMs: W_END,
      nowMs: W_END + 10_000,
    });
    expect(adv.advanced).toBe(true);
    expect(adv.verification.clockSkewClamped).toBe(true);
    expect(adv.verification.nextCursorTs).toBe(W_END - 2_000);
    expect(adv.cursor.lastTs).toBe(W_END - 2_000);

    // More than two pages arrive between verification and resume. Equal
    // timestamps straddle both page boundaries, including another mention.
    const newest = makeMention(W_END + 4_000, W_END + 5_000, { v1: true });
    const tied = makeMention(W_END + 2_000, W_END + 3_000, { v1: true });
    const burst = Array.from({ length: 205 }, (_, i): Notification => ({
      timestamp: tied.notification.timestamp,
      body: { type: "follow", followed_by: String(i) },
    }));
    feed.unshift(newest.notification, ...burst, tied.notification);
    await store.pool.query("DELETE FROM public.switches");
    await store.pool.query("UPDATE public.kill_switch SET disabled = FALSE WHERE id = 1");
    let polls = 0;
    const loopStore = new Store(DB);
    const stop = await engineRunIngest(
      {
        botPk: TEST_BOT,
        databaseUrl: DB,
        nexusUrl: NEXUS_URL,
        nexusTimeoutMs: 1_000,
        disabledEnv: false,
        maxAgeMinutes: 0,
        workStaleMs: 180_000,
        pollMs: 10,
      },
      {
        createStore: () => loopStore,
        createNexus: () => ({
          notificationsStrict: async (_botPk, end, limit = 20, { start = Infinity, skip = 0 } = {}) => {
            polls += 1;
            return feed.filter((n) => n.timestamp >= (end ?? 0) && n.timestamp <= start).slice(skip, skip + limit);
          },
        }),
        listenHealth: () => {
          throw new Error("no health server");
        },
        closeServer: async () => undefined,
        envSwitchOn: () => false,
        assertNoKeyMaterial: () => undefined,
        incrementMentions: () => undefined,
      },
    );
    try {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if ((await store.getCursor(TEST_BOT, NEXUS_URL)).lastTs === newest.notification.timestamp) break;
        await new Promise((r) => setTimeout(r, 10));
      }
    } finally {
      await stop();
    }

    expect(polls).toBeGreaterThan(1);
    expect((await store.getCursor(TEST_BOT, NEXUS_URL)).lastTs).toBe(newest.notification.timestamp);
    const work = await store.pool.query<{ mention_key: string }>(
      "SELECT mention_key FROM public.work_queue WHERE mention_key = ANY($1) AND status = 'queued'",
      [[newest.identityKey, tied.identityKey, postSkewed.identityKey, duringSkewRange.identityKey]],
    );
    expect(work.rows.map((row) => row.mention_key).sort()).toEqual(
      [newest.identityKey, tied.identityKey, postSkewed.identityKey].sort(),
    );
    expect((await store.get(postSkewed.identityKey))?.status).toBe("processing");
    const duringRow = await store.get(duringSkewRange.identityKey);
    expect(duringRow?.status).toBe("skipped");
    expect(duringRow?.skip_reason).toBe("maintenance_window");
  });

  it("fails closed if Nexus notification pagination truncates", async () => {
    await seedSavedPause(store, W_START);
    await store.setCursor(TEST_BOT, NEXUS_URL, W_START - 60_000, true);
    const page1 = [
      makeMention(W_START + 10_000, W_START + 10_001).notification,
      makeMention(W_START + 20_000, W_START + 20_001).notification,
    ];
    const page2 = [
      makeMention(W_START + 30_000, W_START + 30_001).notification,
      makeMention(W_START + 40_000, W_START + 40_001).notification,
    ];
    const nexus: NotificationPageClient = {
      notificationsStrict: async (_botPk, _end, _limit, opts) => (opts?.skip ? page2 : page1),
    };
    const res = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowStartMs: W_START,
      windowEndMs: W_END,
      pageSize: 2,
      maxPages: 2,
      nowMs: W_END + 60_000,
    });
    expect(res.advanced).toBe(false);
    expect(res.verification.truncated).toBe(true);
    expect((await store.getCursor(TEST_BOT, NEXUS_URL)).lastTs).toBe(W_START - 60_000);
  });

  it("end-to-end before / during / after maintenance window with delayed Nexus indexing and Social v1 source_uri preservation", async () => {
    const beforeMention = makeMention(W_START - 5_000, W_START - 4_000, { v1: true });
    const duringNormal = makeMention(W_START + 60_000, W_START + 61_000, { v1: true });
    const duringLateIndexed = makeMention(W_START + 120_000, W_END + 30_000, { v1: true });
    const afterMention = makeMention(W_END + 10_000, W_END + 11_000, { v1: true });
    const preExtremelyLate = makeMention(W_START - 3_000, W_END + 40_000, { v1: true });

    // Feed simulates Nexus over time (returning items with timestamp >= end).
    let liveFeed: Notification[] = [beforeMention.notification];
    let pollCount = 0;

    const startIngestLoop = async () => {
      const loopStore = new Store(DB);
      const cfg: IngestConfig = {
        botPk: TEST_BOT,
        databaseUrl: DB,
        nexusUrl: NEXUS_URL,
        nexusTimeoutMs: 1_000,
        disabledEnv: false,
        maxAgeMinutes: 0,
        workStaleMs: 180_000,
        pollMs: 10,
      };
      const deps: IngestDeps = {
        createStore: () => loopStore,
        createNexus: () => ({
          notificationsStrict: async (_botPk, end) => {
            pollCount += 1;
            return liveFeed.filter((n) => (end === null ? true : n.timestamp >= end));
          },
        }),
        listenHealth: () => {
          throw new Error("no health server in test");
        },
        closeServer: async () => undefined,
        envSwitchOn: () => false,
        assertNoKeyMaterial: () => undefined,
        incrementMentions: () => undefined,
      };
      return engineRunIngest(cfg, deps);
    };

    const waitUntil = async (fn: () => Promise<boolean>, label: string) => {
      const deadline = Date.now() + 5_000;
      while (!(await fn())) {
        if (Date.now() > deadline) throw new Error(`timeout waiting for: ${label}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    // Phase 1 (BEFORE maintenance): ingest polls and enqueues `beforeMention`.
    await store.setCursor(TEST_BOT, NEXUS_URL, W_START - 60_000, true);
    let stop = await startIngestLoop();
    try {
      // The claim commits before the work row, so wait for the row that is updated below.
      await waitUntil(
        async () =>
          (
            await store.pool.query("SELECT 1 FROM public.work_queue WHERE mention_key = $1", [
              beforeMention.identityKey,
            ])
          ).rowCount === 1,
        "beforeMention queued",
      );
      // Pause intake and drain beforeMention to published.
      await store.setSwitch("consumption", true);
      await store.pool.query("UPDATE public.work_queue SET status = 'done' WHERE mention_key = $1", [
        beforeMention.identityKey,
      ]);
      await store.mark(beforeMention.identityKey, "published", {
        replyUri: `pubky://${TEST_BOT}/pub/social/v1/posts/REPLYBEFORE01`,
      });
    } finally {
      await stop();
    }

    // Phase 2 (DURING maintenance): duringNormal arrives on Nexus while globally paused.
    await seedSavedPause(store, W_START);
    liveFeed = [duringNormal.notification, beforeMention.notification];
    const nexusClient: NotificationPageClient = {
      notificationsStrict: async (_botPk, end) => liveFeed.filter((n) => (end === null ? true : n.timestamp >= end)),
    };
    const adv = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus: nexusClient,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowStartMs: W_START,
      windowEndMs: W_END,
      nowMs: W_END + 120_000,
    });
    expect(adv.advanced).toBe(true);
    expect(adv.cursor.lastTs).toBe(W_END);

    // Phase 3 (AFTER maintenance): unpause ingest; Nexus now delivers:
    // - duringLateIndexed (authored during maintenance, indexed AFTER resume!)
    // - afterMention (authored & indexed after resume)
    // - preExtremelyLate (authored before maintenance, indexed AFTER resume)
    await store.pool.query("DELETE FROM public.switches");
    await store.pool.query("UPDATE public.kill_switch SET disabled = FALSE WHERE id = 1");
    liveFeed = [
      preExtremelyLate.notification,
      duringLateIndexed.notification,
      afterMention.notification,
      duringNormal.notification,
      beforeMention.notification,
    ];
    const pollsBeforeResume = pollCount;
    stop = await startIngestLoop();
    try {
      await waitUntil(
        async () =>
          pollCount > pollsBeforeResume &&
          (await store.getCursor(TEST_BOT, NEXUS_URL)).lastTs >= preExtremelyLate.notification.timestamp,
        "post-resume poll processed and cursor advanced",
      );
    } finally {
      await stop();
    }

    // Verify exact dispositions across all 5 mentions:
    expect((await store.get(beforeMention.identityKey))?.status).toBe("published");
    expect(await store.get(duringNormal.identityKey)).toBeNull();
    const lateRow = await store.get(duringLateIndexed.identityKey);
    expect(lateRow?.status).toBe("skipped");
    expect(lateRow?.skip_reason).toBe("maintenance_window");
    expect(lateRow?.source_uri).toBe(duringLateIndexed.uri);
    const lateWork = await store.pool.query("SELECT 1 FROM public.work_queue WHERE mention_key = $1", [
      duringLateIndexed.identityKey,
    ]);
    expect(lateWork.rowCount).toBe(0);
    expect((await store.get(afterMention.identityKey))?.status).toBe("processing");
    expect((await store.get(afterMention.identityKey))?.source_uri).toBe(afterMention.uri);
    const afterWork = await store.pool.query("SELECT status FROM public.work_queue WHERE mention_key = $1", [
      afterMention.identityKey,
    ]);
    expect(afterWork.rows).toEqual([{ status: "queued" }]);
    expect((await store.get(preExtremelyLate.identityKey))?.status).toBe("processing");
    const preLateWork = await store.pool.query("SELECT status FROM public.work_queue WHERE mention_key = $1", [
      preExtremelyLate.identityKey,
    ]);
    expect(preLateWork.rows).toEqual([{ status: "queued" }]);
  });

  it("real HTTP Nexus strict fetch rejects non-array and malformed entries with zero DB mutations", async () => {
    await seedSavedPause(store, W_START);
    let payload: unknown = {};
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as AddressInfo;
    const realNexusUrl = `http://127.0.0.1:${port}`;
    const realNexus = new Nexus(realNexusUrl, 2_000);
    try {
      await store.setCursor(TEST_BOT, realNexusUrl, W_START - 60_000, true);
      await expect(
        advanceCursorForMaintenanceWindow({
          db: store.pool as unknown as Queryable,
          withTransaction: withTx,
          nexus: realNexus,
          botPk: TEST_BOT,
          nexusUrl: realNexusUrl,
          windowStartMs: W_START,
          windowEndMs: W_END,
          nowMs: W_END + 10_000,
        }),
      ).rejects.toThrow(/notifications_invalid_response_not_array/);

      payload = [
        makeMention(W_START + 10_000, W_START + 11_000).notification,
        { timestamp: "not-a-number", body: null },
      ];
      await expect(
        advanceCursorForMaintenanceWindow({
          db: store.pool as unknown as Queryable,
          withTransaction: withTx,
          nexus: realNexus,
          botPk: TEST_BOT,
          nexusUrl: realNexusUrl,
          windowStartMs: W_START,
          windowEndMs: W_END,
          nowMs: W_END + 10_000,
        }),
      ).rejects.toThrow(/notifications_invalid_entry/);

      expect(await store.getCursor(TEST_BOT, realNexusUrl)).toEqual({ lastTs: W_START - 60_000, firstBootDone: true });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await store.pool.query("DELETE FROM public.cursor_state WHERE bot_id = $1 AND nexus_url = $2", [
        TEST_BOT,
        realNexusUrl,
      ]);
    }
  });

  it("blocks cursor advance on active artifact_tags, held publishes, pending collections, and far-future windowEndMs", async () => {
    await seedSavedPause(store, W_START);
    await store.setCursor(TEST_BOT, NEXUS_URL, W_START - 60_000, true);
    const uri = makeMention(W_START - 10_000, W_START - 9_000).uri;
    const emptyNexus: NotificationPageClient = { notificationsStrict: async () => [] };

    await expect(
      advanceCursorForMaintenanceWindow({
        db: store.pool as unknown as Queryable,
        withTransaction: withTx,
        nexus: emptyNexus,
        botPk: TEST_BOT,
        nexusUrl: NEXUS_URL,
        windowStartMs: W_START,
        windowEndMs: W_END + 300_000,
        nowMs: W_END,
      }),
    ).rejects.toThrow(/exceeds reference clock/);

    await store.insertArtifactTag({ postUri: uri, label: "release-notes", approvedBy: "op" });
    try {
      const resTag = await advanceCursorForMaintenanceWindow({
        db: store.pool as unknown as Queryable,
        withTransaction: withTx,
        nexus: emptyNexus,
        botPk: TEST_BOT,
        nexusUrl: NEXUS_URL,
        windowStartMs: W_START,
        windowEndMs: W_END,
        nowMs: W_END + 1_000,
      });
      expect(resTag.advanced).toBe(false);
      expect(resTag.verification.reason).toContain("artifact_tags=1");
    } finally {
      await store.pool.query("DELETE FROM public.artifact_tags WHERE post_uri = $1", [uri]);
    }

    expect(await store.claim(postIdentityKey(uri), AUTHOR, TEST_BOT, uri)).toBe("claimed");
    await store.insertPublishRequest({
      mentionKey: postIdentityKey(uri),
      parentUri: uri,
      content: "held",
      evidenceId: null,
    });
    await store.pool.query("UPDATE public.publish_requests SET status = 'held' WHERE mention_key = $1", [
      postIdentityKey(uri),
    ]);
    const resHeld = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus: emptyNexus,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowStartMs: W_START,
      windowEndMs: W_END,
      nowMs: W_END + 1_000,
    });
    expect(resHeld.advanced).toBe(false);
    expect(resHeld.verification.reason).toContain("held=1");
    await store.pool.query("UPDATE public.publish_requests SET status = 'failed' WHERE mention_key = $1", [
      postIdentityKey(uri),
    ]);

    await store.pool.query(
      `INSERT INTO public.collection_rules (collection_key, title, description, pending_items)
       VALUES ('maint-test-adv', 'Pending Coll', 'Maintenance advance guard test', ARRAY['pubky://x/pub/social/v1/posts/DEF'])`,
    );
    const resColl = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus: emptyNexus,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowStartMs: W_START,
      windowEndMs: W_END,
      nowMs: W_END + 1_000,
    });
    expect(resColl.advanced).toBe(false);
    expect(resColl.verification.reason).toContain("pending_collections=1");
    expect(await store.getCursor(TEST_BOT, NEXUS_URL)).toEqual({ lastTs: W_START - 60_000, firstBootDone: true });
  });

  it("least-privilege ingest role reads maintenance_windows via PUBLIC grant and fails poll freshness if SELECT is revoked", async () => {
    const role = `jeb_ingest_minpriv_${Date.now()}`;
    const adminClient = await store.pool.connect();
    let healthPort = 0;

    // Pick a free ephemeral port for /healthz.
    const probeServer = createServer();
    await new Promise<void>((r) => probeServer.listen(0, "127.0.0.1", () => r()));
    healthPort = (probeServer.address() as AddressInfo).port;
    await new Promise<void>((r) => probeServer.close(() => r()));

    const runWithRole = async (expectFresh: boolean): Promise<Record<string, unknown>> => {
      const roleClient = await store.pool.connect();
      await roleClient.query(`SET ROLE ${role}`);
      const roleDb: Queryable = {
        query: (sql, params) => roleClient.query(sql, params),
      };
      const ingestStore: ReturnType<IngestDeps["createStore"]> = {
        migrate: async () => undefined,
        close: async () => {
          await roleClient.query("RESET ROLE").catch(() => undefined);
          roleClient.release();
        },
        ping: async () => {
          await roleDb.query("SELECT 1");
          return true;
        },
        switchOn: (name) => switchOnSql(roleDb, name),
        getCursor: (botId, nexusUrl) => getCursorSql(roleDb, botId, nexusUrl),
        setCursor: (botId, nexusUrl, lastTs, firstBootDone) =>
          setCursorSql(roleDb, botId, nexusUrl, lastTs, firstBootDone),
        listMaintenanceWindows: (botId, nexusUrl) => listMaintenanceWindowsSql(roleDb, botId, nexusUrl),
        claim: async () => "claimed",
        recordMaintenanceSkip: async () => true,
        enqueueWork: async () => true,
        requeueStaleWork: async () => 0,
        hasPublishRequest: async () => false,
      };
      const stop = await engineRunIngest(
        {
          botPk: TEST_BOT,
          databaseUrl: DB,
          nexusUrl: NEXUS_URL,
          nexusTimeoutMs: 1_000,
          port: healthPort,
          bind: "127.0.0.1",
          disabledEnv: false,
          maxAgeMinutes: 0,
          workStaleMs: 180_000,
          pollMs: 25,
        },
        {
          createStore: () => ingestStore,
          createNexus: () => ({ notificationsStrict: async () => [] }),
          listenHealth: listenHealth.bind(null, "ingest"),
          closeServer,
          envSwitchOn: () => false,
          assertNoKeyMaterial: () => undefined,
          incrementMentions: () => undefined,
        },
      );
      try {
        const deadline = Date.now() + (expectFresh ? 3_000 : 200);
        let body: Record<string, unknown> = {};
        while (Date.now() < deadline) {
          const res = await fetch(`http://127.0.0.1:${healthPort}/healthz`);
          body = (await res.json()) as Record<string, unknown>;
          if (expectFresh && typeof body.lastPollAgeMs === "number") return body;
          await new Promise((r) => setTimeout(r, 25));
        }
        return body;
      } finally {
        await stop();
      }
    };

    try {
      await adminClient.query(`CREATE ROLE ${role} NOLOGIN`);
      await adminClient.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await adminClient.query(
        `GRANT SELECT, INSERT, UPDATE ON public.cursor_state, public.handled_mentions, public.work_queue TO ${role}`,
      );
      await adminClient.query(
        `GRANT SELECT ON public.switches, public.kill_switch, public.publish_requests TO ${role}`,
      );
      // Intentionally NO explicit GRANT on public.maintenance_windows: must work via migration 123's GRANT SELECT TO PUBLIC.
      const healthy = await runWithRole(true);
      expect(healthy.ok).toBe(true);
      expect(healthy.role).toBe("ingest");
      expect(typeof healthy.lastPollAgeMs).toBe("number");

      // When SELECT on maintenance_windows is revoked from PUBLIC, poll freshness MUST fail (lastPollAgeMs === null).
      await adminClient.query("REVOKE SELECT ON public.maintenance_windows FROM PUBLIC");
      const unhealthy = await runWithRole(false);
      expect(unhealthy.role).toBe("ingest");
      expect(unhealthy.lastPollAgeMs).toBeNull();
    } finally {
      await adminClient.query("GRANT SELECT ON public.maintenance_windows TO PUBLIC").catch(() => undefined);
      await adminClient.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`).catch(() => undefined);
      await adminClient.query(`REVOKE USAGE ON SCHEMA public FROM ${role}`).catch(() => undefined);
      await adminClient.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
      adminClient.release();
    }
  });

  it("classifyMaintenanceCliError maps raw driver errors to safe categories without leaking hosts or roles", () => {
    const authErr = Object.assign(new Error('password authentication failed for user "secret_role"'), {
      code: "28P01",
    });
    const connErr = Object.assign(new Error("getaddrinfo ENOTFOUND private-db.internal.example"), {
      code: "ENOTFOUND",
    });
    expect(classifyMaintenanceCliError(authErr)).toBe("db_auth_failed");
    expect(classifyMaintenanceCliError(connErr)).toBe("upstream_or_db_connection_failed");
    expect(classifyMaintenanceCliError(authErr)).not.toContain("secret_role");
    expect(classifyMaintenanceCliError(connErr)).not.toContain("private-db.internal.example");
  });
});
