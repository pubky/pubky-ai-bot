import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runIngest, type IngestDeps, type IngestStore } from "./bot-kit/ingest.js";
import type { Transport } from "./bot-kit/publish/homeserver.js";
import { runPublish, type PublishHooks, type PublishStore } from "./bot-kit/publish/publisher.js";
import { createReadiness } from "./readiness.js";

afterEach(() => {
  vi.useRealTimers();
});

async function startLoop(role: "ingest" | "publish") {
  vi.useFakeTimers();
  const cfg = { botPk: "test", port: 8080, disabledEnv: false, databaseUrl: "", nexusUrl: "http://test.invalid" };
  let probe!: ReturnType<typeof createReadiness>;
  const listenHealth: IngestDeps["listenHealth"] = (_port, lastPoll, _host, extra) => {
    if (!extra) throw new Error("Missing role health details");
    probe = createReadiness(lastPoll, extra, false);
    return createServer();
  };
  const switches = new Set(["proactive"]);
  const hooks: Partial<PublishHooks> = { envSwitchOn: () => false };
  const poll = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const store: Partial<IngestStore & PublishStore> = {
    migrate: async () => {},
    close: async () => {},
    ping: async () => true,
    switchOn: async (name) => switches.has(name),
    getCursor: async () => ({ lastTs: 0, firstBootDone: true }),
    setCursor: async () => {},
    countHeldPublishes: async () => 0,
    failExhaustedPublishes: async () => 0,
    claimPublish: async () => {
      await poll();
      return null;
    },
  };
  const common = { listenHealth, closeServer: async () => {} };
  const stop =
    role === "ingest"
      ? await runIngest(
          { ...cfg, pollMs: 100, nexusTimeoutMs: 1000, maxAgeMinutes: 30, workStaleMs: 180_000 },
          {
            ...common,
            createStore: () => store as IngestStore,
            createNexus: () => ({
              notificationsStrict: async () => {
                await poll();
                return [];
              },
            }),
            assertNoKeyMaterial: () => {},
            incrementMentions: () => {},
            envSwitchOn: () => false,
          },
        )
      : await runPublish(
          { ...cfg, writerEpoch: "v0", maxPublishAttempts: 5, selfTags: false },
          {
            ...common,
            createStore: () => store as PublishStore,
            transport: { botPk: cfg.botPk } as Transport,
            hooks: hooks as PublishHooks,
            listenAdmin: () => {
              throw new Error("Unexpected admin listener");
            },
          },
        );
  await vi.advanceTimersByTimeAsync(0);
  const ready = async () => (await probe({ address: "127.0.0.1", family: "IPv4", port: cfg.port })).ok;
  async function stallNextPoll() {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    poll.mockClear().mockReturnValueOnce(blocked);
    await vi.advanceTimersToNextTimerAsync();
    expect(poll).toHaveBeenCalledOnce();
    return release;
  }
  return { ready, stop, switches, stallNextPoll };
}

describe.each(["ingest", "publish"] as const)("%s readiness", (role) => {
  it("requires a completed poll after a short pause", async () => {
    const { ready, stop, switches, stallNextPoll } = await startLoop(role);
    const pause = role === "ingest" ? "consumption" : "replies";
    expect(await ready()).toBe(true);
    switches.add(pause);
    await vi.advanceTimersToNextTimerAsync();
    expect(await ready()).toBe(false);
    switches.delete(pause);
    const release = await stallNextPoll();
    const duringPoll = await ready();
    release();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(duringPoll).toBe(false);
      expect(await ready()).toBe(true);
    } finally {
      await stop();
    }
  });

  it("stops reporting ready as soon as draining begins", async () => {
    const { ready, stop, stallNextPoll } = await startLoop(role);
    const release = await stallNextPoll();
    expect(await ready()).toBe(true);
    const drained = stop();
    try {
      expect(await ready()).toBe(false);
    } finally {
      release();
      await drained;
    }
  });
});
