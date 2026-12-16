import { afterEach, expect, it, vi } from "vitest";
import type { Config } from "./config.js";
import type { Transport } from "./homeserver.js";
import { JEB_PUBKY } from "./weekly/types.js";

// Stop before spawning real workers or calling process.exit.
vi.mock("./role-supervisor.js", () => ({
  superviseRoles: vi.fn(() => {
    throw new Error("reached supervisor");
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

it.each([
  ["0", "0", false],
  ["1", "0", false],
  ["0", "1", false],
  ["1", "1", true],
] as const)(
  "checks the migrated database before spawning workers (disabled=%s, global=%s)",
  async (disabled, global, rehearsal) => {
    vi.stubEnv("PUBKY_BOT_SECRET_KEY_HEX", "45".repeat(32));
    vi.stubEnv("JEB_BOT_PK", undefined);
    vi.stubEnv("JEB_DISABLED", disabled);
    vi.stubEnv("JEB_SWITCH_GLOBAL", global);
    vi.stubEnv("JEB_NEXUS_URL", "http://127.0.0.1:9999");
    const { Store } = await import("./db.js");
    const close = vi.spyOn(Store.prototype, "close");
    const { superviseRoles } = await import("./role-supervisor.js");
    vi.mocked(superviseRoles).mockClear();
    await expect(import("./main.js")).rejects.toThrow(rehearsal ? /reached supervisor/ : /different bot/);
    expect(superviseRoles).toHaveBeenCalledTimes(rehearsal ? 1 : 0);
    expect(close).toHaveBeenCalledTimes(1);
  },
);

it("rejects a mismatched standalone publisher before any transport call", async () => {
  const { runPublish } = await import("./publish.js");
  const { Store } = await import("./db.js");
  const close = vi.spyOn(Store.prototype, "close");
  const writerEpoch = vi.fn();
  const cfg = { databaseUrl: process.env.DATABASE_URL, appUrl: "https://pubky.app" } as Config;
  const transport = { botPk: "y".repeat(52), writerEpoch } as unknown as Transport;
  await expect(runPublish(cfg, { transport })).rejects.toThrow(/different bot/);
  expect(writerEpoch).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
});

it("refuses a missing identity even on a fully paused rehearsal", async () => {
  vi.stubEnv("JEB_DISABLED", "1");
  vi.stubEnv("JEB_SWITCH_GLOBAL", "1");
  const { Store } = await import("./db.js");
  const store = new Store(process.env.DATABASE_URL!);
  try {
    vi.spyOn(store.pool, "query").mockResolvedValueOnce({ rows: [] } as never);
    await expect(store.assertPublisherIdentity(JEB_PUBKY)).rejects.toThrow(/missing/);
  } finally {
    await store.close();
  }
});

it("requires the registered publisher even when migrations are skipped", async () => {
  const { Store } = await import("./db.js");
  const store = new Store(process.env.DATABASE_URL!);
  try {
    vi.stubEnv("JEB_SKIP_MIGRATIONS", "1");
    await store.migrate(JEB_PUBKY);
    await expect(store.assertPublisherIdentity(JEB_PUBKY)).resolves.toBeUndefined();
    await expect(store.assertPublisherIdentity("y".repeat(52))).rejects.toThrow(/different bot/);
  } finally {
    await store.close();
  }
});
