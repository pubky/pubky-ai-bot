import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Config } from "../config.js";
import { Store } from "../db.js";
import type { Nexus } from "../nexus.js";
import { createSingleFlightWeeklyTick, weeklyTick } from "./loop.js";
import { enqueueWeeklyArticle } from "./publish-article.js";
import { getWeeklyPost } from "./store.js";
import { runWeeklySeries, type WeeklyRunResult } from "./run.js";

vi.mock("./run.js", () => ({
  runWeeklySeries: vi.fn<typeof runWeeklySeries>(),
}));

const DB = process.env.DATABASE_URL ?? "postgres://127.0.0.1:5432/jeb_vitest";
const AUTHOR = "ffffffffffffffffffffffffffffffffffffffffffffffffffff";

function emptyResult(): WeeklyRunResult {
  return {
    markdown: "# ok",
    published: true,
    skipped: false,
    weekKey: "2026-W37",
    window: { sinceMs: 0, untilMs: 1 },
  };
}

describe("weeklyTick compose-failure latch", () => {
  let store: Store;
  beforeAll(async () => {
    store = new Store(DB);
    await store.migrate();
    await store.pool.query(`DELETE FROM weekly_posts WHERE week_key = '2026-W37'`);
  });
  afterAll(async () => {
    await store.pool.query(`DELETE FROM weekly_posts WHERE week_key = '2026-W37'`);
    await store.close();
  });

  it("retries once then latches skipped so a later tick does not refire", async () => {
    vi.mocked(runWeeklySeries).mockReset();
    vi.mocked(runWeeklySeries).mockRejectedValue(new Error("compose boom"));
    const cfg = {
      weeklyEnabled: true,
      weeklyTz: "Europe/London",
      weeklyTokenCap: 400_000,
      dailyTokenBudget: 1_000_000,
      botPk: AUTHOR,
      model: "test",
    } as Config;
    const nexus = { notifications: async () => [], post: async () => null } as unknown as Nexus;
    const now = new Date("2026-09-13T10:00:00+01:00");
    await weeklyTick({ cfg, store, nexus, now, lastTagCollectMs: now.getTime(), composeRetryMs: 5 });
    expect(runWeeklySeries).toHaveBeenCalledTimes(2);
    const row = await getWeeklyPost(store.pool, "feedback", "2026-W37");
    expect(row?.status).toBe("skipped");
    await weeklyTick({ cfg, store, nexus, now, lastTagCollectMs: now.getTime(), composeRetryMs: 5 });
    const again = await getWeeklyPost(store.pool, "feedback", "2026-W37");
    expect(again?.status).toBe("skipped");
  });

  it("does not latch when the first compose throw succeeds on retry", async () => {
    await store.pool.query(`DELETE FROM weekly_posts WHERE week_key = '2026-W37'`);
    vi.mocked(runWeeklySeries).mockReset();
    vi.mocked(runWeeklySeries).mockRejectedValueOnce(new Error("transient")).mockResolvedValueOnce(emptyResult());
    const cfg = {
      weeklyEnabled: true,
      weeklyTz: "Europe/London",
      weeklyTokenCap: 400_000,
      dailyTokenBudget: 1_000_000,
      botPk: AUTHOR,
      model: "test",
    } as Config;
    const nexus = { notifications: async () => [], post: async () => null } as unknown as Nexus;
    const now = new Date("2026-09-13T10:00:00+01:00");
    await weeklyTick({ cfg, store, nexus, now, lastTagCollectMs: now.getTime(), composeRetryMs: 5 });
    expect(runWeeklySeries).toHaveBeenCalledTimes(2);
    expect(await getWeeklyPost(store.pool, "feedback", "2026-W37")).toBeNull();
  });

  it("does not retry or queue a weekly article if maintenance began during composition", async () => {
    const cfg = { weeklyEnabled: true, weeklyTz: "Europe/London", botPk: AUTHOR } as Config;
    const now = new Date("2026-09-13T10:00:00+01:00");
    vi.mocked(runWeeklySeries)
      .mockReset()
      .mockImplementationOnce(async () => {
        await store.setSwitch("weekly_schedule", true);
        throw new Error("transient compose error");
      });
    await store.pool.query("DELETE FROM weekly_posts WHERE week_key = '2026-W37'");
    try {
      await weeklyTick({ cfg, store, nexus: {} as Nexus, now, lastTagCollectMs: now.getTime(), composeRetryMs: 0 });
      expect(runWeeklySeries).toHaveBeenCalledTimes(1);
      const queued = await enqueueWeeklyArticle(store, cfg, {
        series: "feedback",
        weekKey: "2026-W37",
        dryRun: false,
        article: { title: "Weekly report", body: "Composed before maintenance.", tags: [] },
      });
      expect(queued.inserted).toBe(false);
      expect(await getWeeklyPost(store.pool, "feedback", "2026-W37")).toBeNull();
    } finally {
      await store.setSwitch("weekly_schedule", false);
    }
  });

  it("stops new weekly scheduling when weekly_schedule switch is on while leaving weekly send switch off", async () => {
    await store.pool.query(`DELETE FROM weekly_posts WHERE week_key = '2026-W37'`);
    vi.mocked(runWeeklySeries).mockReset();
    await store.setSwitch("weekly_schedule", true);
    try {
      expect(await store.switchOn("weekly")).toBe(false);
      expect(await store.switchOn("weekly_schedule")).toBe(true);
      const cfg = {
        weeklyEnabled: true,
        weeklyTz: "Europe/London",
        weeklyTokenCap: 400_000,
        dailyTokenBudget: 1_000_000,
        botPk: AUTHOR,
        model: "test",
      } as Config;
      const nexus = { notifications: async () => [], post: async () => null } as unknown as Nexus;
      const now = new Date("2026-09-13T10:00:00+01:00");
      await weeklyTick({ cfg, store, nexus, now, lastTagCollectMs: now.getTime(), composeRetryMs: 5 });
      expect(runWeeklySeries).not.toHaveBeenCalled();
    } finally {
      await store.setSwitch("weekly_schedule", false);
    }
  });
});

describe("weekly tick single-flight", () => {
  it("skips overlap, preserves the running tick, and admits the next tick", async () => {
    let release!: () => void;
    const running = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = vi.fn<() => Promise<string>>(async () => {
      await running;
      return "done";
    });
    const skipped = vi.fn<() => void>();
    const tick = createSingleFlightWeeklyTick(run, skipped);

    const first = tick();
    await expect(tick()).resolves.toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
    expect(skipped).toHaveBeenCalledTimes(1);
    release();
    await expect(first).resolves.toBe("done");
    await expect(tick()).resolves.toBe("done");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("clears the guard after a thrown tick", async () => {
    const run = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("tick failed"))
      .mockResolvedValueOnce("recovered");
    const tick = createSingleFlightWeeklyTick(run);

    await expect(tick()).rejects.toThrow("tick failed");
    await expect(tick()).resolves.toBe("recovered");
    expect(run).toHaveBeenCalledTimes(2);
  });
});
