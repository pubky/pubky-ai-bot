import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { postIdFromUnixMs } from "@pubky/bot-kit/crockford";
import { runIngest, type CursorState, type IngestStore } from "./engine/ingest.js";
import { log } from "@pubky/bot-kit/log";
import type { NotificationPageClient } from "./engine/maintenance.js";
import type { Notification } from "@pubky/bot-kit/types";

const author = "a5c5o4eocnk98c7u4fcayrduwgbu5kqy7qphcfs7trxqbcxcngko";
const bot = "8".repeat(52);
const nexusUrl = "http://ingest-test.invalid";

function mention(timestamp: number): Notification {
  return {
    timestamp,
    body: {
      type: "mention",
      mentioned_by: author,
      post_uri: `pubky://${author}/pub/social/v1/posts/${postIdFromUnixMs(timestamp)}`,
    },
  };
}

async function poll(
  notificationsStrict: NotificationPageClient["notificationsStrict"],
  cursor: CursorState,
  elapsedMs = 0,
  switchOn: IngestStore["switchOn"] = async () => false,
  get: IngestStore["get"] = async () => null,
) {
  vi.useFakeTimers();
  const setCursor = vi.fn<IngestStore["setCursor"]>(async (_bot, _url, lastTs, firstBootDone) => {
    cursor = { lastTs, firstBootDone };
  });
  const enqueueWork = vi.fn<IngestStore["enqueueWork"]>().mockResolvedValue(true);
  const store: IngestStore = {
    migrate: async () => undefined,
    close: async () => undefined,
    ping: async () => true,
    switchOn,
    getCursor: async () => cursor,
    setCursor,
    get,
    claim: async () => "claimed",
    hasActiveWork: async () => false,
    hasActivePublish: async () => false,
    enqueueWork,
  };
  let lastPoll: () => number | null = () => null;
  const stop = await runIngest(
    {
      botPk: bot,
      databaseUrl: "",
      nexusUrl,
      nexusTimeoutMs: 1_000,
      port: 1,
      disabledEnv: false,
      maxAgeMinutes: 30,
      workStaleMs: 180_000,
      pollMs: 10_000,
    },
    {
      createStore: () => store,
      createNexus: () => ({ notificationsStrict }),
      listenHealth: (_port, getLastPoll) => {
        lastPoll = getLastPoll;
        return createServer();
      },
      closeServer: async () => undefined,
      envSwitchOn: () => false,
      assertNoKeyMaterial: () => undefined,
      incrementMentions: () => undefined,
    },
  );
  try {
    await vi.advanceTimersByTimeAsync(elapsedMs);
    return { setCursor, enqueueWork, lastPoll: lastPoll() };
  } finally {
    await stop();
  }
}

describe("ingest notification pagination", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    "notifications_invalid_entry_at_1",
    "notifications_page_boundary_changed",
    "notifications_invalid_range",
    "notifications_page_overflow",
  ])("keeps the saved cursor and health stale on %s", async (failure) => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const newest = Date.now();
    let calls = 0;
    const result = await poll(
      async (_bot, _end, limit = 20, { start = newest } = {}) => {
        calls++;
        if (calls > 1) {
          if (failure === "notifications_invalid_entry_at_1") throw new Error(failure);
          if (failure === "notifications_page_boundary_changed") start--;
          if (failure === "notifications_invalid_range") return [mention(start), mention(start + 1)];
          if (failure === "notifications_page_overflow") limit++;
        }
        return Array.from({ length: limit }, (_, i) => mention(start - i));
      },
      { lastTs: newest - 60_000, firstBootDone: true },
      100,
    );
    expect(calls).toBe(2);
    expect(warn).toHaveBeenCalledWith({ event: "ingest_poll_failed", reason: failure }, expect.any(String));
    expect(result.setCursor).not.toHaveBeenCalled();
    expect(result.enqueueWork).not.toHaveBeenCalled();
    expect(result.lastPoll).toBeNull();
  });

  it("keeps raw fetch errors out of ingest warnings", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    await poll(
      async () => {
        throw new Error("notifications_invalid_entry_at_1: private response body");
      },
      { lastTs: 0, firstBootDone: true },
    );
    expect(warn).toHaveBeenCalledWith({ event: "ingest_poll_failed", reason: "unknown" }, expect.any(String));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private response body");
  });

  it("does not refresh health or immediately repoll if paused while processing a page", async () => {
    let paused = false;
    const gate = vi.fn<IngestStore["switchOn"]>(async () => paused);
    const result = await poll(
      async () => {
        paused = true;
        return [mention(Date.now())];
      },
      { lastTs: 0, firstBootDone: true },
      100,
      gate,
    );
    expect(result.lastPoll).toBeNull();
    expect(result.enqueueWork).not.toHaveBeenCalled();
    expect(gate).toHaveBeenCalledTimes(2);
  });

  it("does not keep health fresh by replaying the same 20 pages before a persistent failure", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const newest = Date.now();
    const result = await poll(
      async (_bot, _end, limit = 20, { start = newest } = {}) => {
        if (start === newest - 1_980) throw new Error("notifications_invalid_entry_at_1");
        return Array.from({ length: limit }, (_, i) => ({
          timestamp: start - i,
          body: { type: "follow", followed_by: author },
        }));
      },
      { lastTs: newest - 5_000, firstBootDone: true },
      31_000,
    );
    expect(warn).toHaveBeenCalledTimes(4);
    expect(result.setCursor).not.toHaveBeenCalled();
    expect(result.lastPoll).toBe(Date.now() - 31_000);
  });

  it("recognizes the overlapping notification even if Nexus reorders JSON fields", async () => {
    const newest = Date.now();
    const result = await poll(
      async (_bot, _end, limit = 20, { start } = {}) => {
        if (start === undefined) {
          return Array.from({ length: limit }, (_, i) => ({
            timestamp: newest - i,
            body: { type: "follow", followed_by: author },
          }));
        }
        return [{ timestamp: start, body: { followed_by: author, type: "follow" } }, mention(start - 1)];
      },
      { lastTs: newest - 1_000, firstBootDone: true },
    );
    expect(result.setCursor).toHaveBeenCalledWith(bot, nexusUrl, newest, true);
    expect(result.enqueueWork).toHaveBeenCalledTimes(1);
  });

  it.each([1, 201, 2_001])("advances only after reading a large backlog with %i events at the cursor", async (ties) => {
    const newest = Date.now();
    const oldest = newest - (2_001 - ties);
    const feed = Array.from({ length: 2_001 }, (_, i): Notification => {
      const timestamp = Math.max(oldest, newest - i);
      if (i === 0 || i === 2_000) return { ...mention(newest - i), timestamp };
      return { timestamp, body: { type: "follow", followed_by: String(i) } };
    });
    const read = async (_bot: string, end: number | null, limit = 20, { start = Infinity, skip = 0 } = {}) =>
      feed.filter((n) => n.timestamp >= (end ?? 0) && n.timestamp <= start).slice(skip, skip + limit);
    const partial = await poll(read, { lastTs: oldest, firstBootDone: true });
    expect(partial.setCursor).not.toHaveBeenCalled();
    expect(partial.lastPoll).toBe(Date.now());
    const result = await poll(
      read,
      { lastTs: oldest, firstBootDone: true },
      100, // Continue the backlog before the normal 10-second poll interval.
    );
    expect(result.setCursor).toHaveBeenCalledTimes(1);
    expect(result.setCursor).toHaveBeenLastCalledWith(bot, nexusUrl, newest, true);
    expect(result.enqueueWork).toHaveBeenCalledTimes(2);
  });

  it("does not enqueue the newest stale mention on the next inclusive poll", async () => {
    const stale = mention(Date.now() - 3_600_000);
    const result = await poll(
      async (_bot, end) => (stale.timestamp >= (end ?? 0) ? [stale] : []),
      { lastTs: 0, firstBootDone: false },
      10_000,
    );
    expect(result.setCursor).toHaveBeenCalledTimes(2);
    expect(result.enqueueWork).not.toHaveBeenCalled();
  });

  it("admits unseen peers at the cursor and retries a failed mention only on a newer delivery", async () => {
    const ts = Date.now();
    const exhausted = mention(ts);
    const peer = { ...mention(ts - 1), timestamp: ts };
    const seen = (key: string) => key.endsWith(postIdFromUnixMs(ts));
    const failed = {
      status: "failed" as const,
      reply_uri: null,
      root_uri: null,
      updated_at: new Date(),
      author,
      skip_reason: null,
      fallback_reason: null,
      notice_suppressed: false,
      quota_notice: null,
    };
    let polls = 0;
    const result = await poll(
      async () => (++polls === 1 ? [exhausted, peer] : [{ ...exhausted, timestamp: ts + 1 }]),
      { lastTs: ts, firstBootDone: true },
      10_000,
      undefined,
      async (key) => (seen(key) ? failed : null),
    );
    expect(result.enqueueWork.mock.calls.map(([key]) => seen(key))).toEqual([false, true]);
  });

  it("stops at the first-boot cutoff even when stale history fills the page", async () => {
    const newest = Date.now();
    let calls = 0;
    const result = await poll(
      async (_bot, _end, limit = 20) => {
        calls++;
        return [mention(newest), ...Array.from({ length: limit - 1 }, (_, i) => mention(newest - 3_600_000 - i))];
      },
      { lastTs: 0, firstBootDone: false },
    );
    expect(calls).toBe(1);
    expect(result.enqueueWork).toHaveBeenCalledTimes(1);
    expect(result.setCursor).toHaveBeenCalledWith(bot, nexusUrl, newest, true);
    expect(result.lastPoll).not.toBeNull();
  });
});
