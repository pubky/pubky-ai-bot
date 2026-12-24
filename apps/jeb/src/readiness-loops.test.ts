import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runIngest, type IngestDeps, type IngestStore } from "./engine/ingest.js";
import { SessionTransport, type Transport } from "./engine/publish/homeserver.js";
import { prepareWrite } from "./engine/publish/post-write.js";
import {
  runPublish,
  PUBLISH_CONFIRM_BACKOFF_MS,
  PUBLISH_IDLE_MAX_MS,
  PUBLISH_TICK_MS,
  TICK_FAILURE_LOG_MS,
  type PublishHooks,
  type PublishStore,
  type PublishClaimRow,
  WRITER_EPOCH_PROBE_MS,
} from "./engine/publish/publisher.js";
import { putArtifactTag, putReplyTags } from "./reply-tags.js";
import { createReadiness } from "./readiness.js";
import * as health from "./health.js";
import * as reasonLoop from "./engine/queue/reason-loop.js";
import { runReason } from "./reason.js";
import { Store } from "./db.js";
import { log } from "./log.js";
import type { Config } from "./config.js";
import type { HandledMentionRow } from "./engine/ingest.js";
import * as reservations from "./visual-token-reservation.js";

const bot = "a".repeat(52);
const parent = `pubky://${"b".repeat(52)}/pub/pubky.app/posts/0000000000012`;
const reply = `pubky://${bot}/pub/pubky.app/posts/0000000000013`;
const address = { address: "127.0.0.1", family: "IPv4", port: 8080 };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function startLoop(role: "ingest" | "publish") {
  vi.useFakeTimers();
  const cfg = { botPk: bot, port: 8080, disabledEnv: false, databaseUrl: "", nexusUrl: "http://test.invalid" };
  let probe!: ReturnType<typeof createReadiness>;
  const listenHealth: IngestDeps["listenHealth"] = (_port, lastPoll, _host, extra) => {
    if (!extra) throw new Error("Missing role health details");
    probe = createReadiness(lastPoll, extra, false, role);
    return createServer();
  };
  const switches = new Set(["proactive"]);
  const reauth = vi.fn<Transport["reauth"]>().mockResolvedValue(undefined);
  const transport: Partial<Transport> = { botPk: bot, reauth };
  const hooks: Partial<PublishHooks> = {
    envSwitchOn: () => false,
    tagVocabulary: [],
    tagMaxAttempts: 3,
    isArtifactTagLabel: () => true,
    incrementAuthFailed: vi.fn<PublishHooks["incrementAuthFailed"]>(),
    scanOutboundText: () => ({ clean: true, hits: [] }),
  };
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
    failExhaustedArtifactTags: async () => 0,
    claimPendingTags: vi.fn<PublishStore["claimPendingTags"]>().mockResolvedValue(null),
    claimPendingArtifactTag: vi.fn<PublishStore["claimPendingArtifactTag"]>().mockResolvedValue(null),
    markTagRetry: vi.fn<PublishStore["markTagRetry"]>().mockResolvedValue(undefined),
    markArtifactTagRetry: vi.fn<PublishStore["markArtifactTagRetry"]>().mockResolvedValue(undefined),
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
          { ...cfg, writerEpoch: "v0", maxPublishAttempts: 5, selfTags: true },
          {
            ...common,
            createStore: () => store as PublishStore,
            transport: transport as Transport,
            hooks: hooks as PublishHooks,
            listenAdmin: () => {
              throw new Error("Unexpected admin listener");
            },
          },
        );
  await vi.advanceTimersByTimeAsync(0);
  const ready = async () => (await probe(address)).ok;
  async function stallNextPoll() {
    const blocked = deferred<void>();
    poll.mockClear().mockReturnValueOnce(blocked.promise);
    await vi.advanceTimersToNextTimerAsync();
    expect(poll).toHaveBeenCalledOnce();
    return blocked.resolve;
  }
  return { ready, stop, switches, stallNextPoll, probe, store, transport, hooks, reauth };
}

describe.each(["ingest", "publish"] as const)("%s readiness", (role) => {
  it("observes a pause that arrives during a database probe", async () => {
    const { store, probe, stop, switches } = await startLoop(role);
    const gate = deferred<void>();
    if (role === "ingest")
      store.ping = async () => {
        await gate.promise;
        return true;
      };
    else
      store.countHeldPublishes = async () => {
        await gate.promise;
        return 0;
      };
    try {
      const checking = probe(address);
      await vi.advanceTimersByTimeAsync(0);
      switches.add(role === "ingest" ? "consumption" : "replies");
      await vi.advanceTimersToNextTimerAsync();
      gate.resolve();
      expect(await checking).toEqual({ ok: false, roles: { [role]: "paused" } });
    } finally {
      gate.resolve();
      await stop();
    }
  });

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

it.each(["starting", "stale"])("keeps reason unready on a %s poll paused during a database probe", async (initial) => {
  vi.useFakeTimers();
  vi.stubEnv("JEB_CONTRACT_MODE", "1");
  vi.stubEnv("JEB_EMBED_PROVIDER", "openai-compatible");
  const ping = deferred<boolean>();
  vi.spyOn(Store.prototype, "migrate").mockResolvedValue();
  vi.spyOn(reservations, "cleanStaleVisualReservations").mockResolvedValue(0);
  vi.spyOn(Store.prototype, "ping").mockReturnValue(ping.promise);
  const runLoop = vi.spyOn(reasonLoop, "runReasonLoop").mockResolvedValue(async () => {});
  const healthSpy = vi.spyOn(health, "listenHealth").mockReturnValue(createServer());
  const stop = await runReason({
    botPk: bot,
    port: 8080,
    databaseUrl: process.env.DATABASE_URL,
    appUrl: "https://pubky.app",
    nexusUrl: "https://nexus.test.invalid",
    scoutUrl: "https://scout.test.invalid",
    answerBudgetMs: 10_000,
    replyDeadlineMs: 10_000,
  } as Config);
  try {
    const tick = runLoop.mock.calls[0]![0].onTickSuccess!;
    const [, , lastPoll, , details] = healthSpy.mock.calls[0]!;
    const check = createReadiness(lastPoll, details!, false, "reason");
    if (initial === "stale") {
      tick(false);
      await vi.advanceTimersByTimeAsync(30_001);
    }
    const pending = check(address);
    await vi.advanceTimersByTimeAsync(0);
    tick(true);
    ping.resolve(true);
    expect(await pending).toEqual({ ok: false, roles: { reason: "paused" } });
    expect(lastPoll()).toBeNull();
    tick(false);
    expect((await check(address)).ok).toBe(true);
  } finally {
    await stop();
  }
});

it.each(["reply", "artifact"])(
  "marks failed auth on %s tag PUT and renews before claiming more work",
  async (scope) => {
    const { hooks, reauth, store, stop, probe, switches } = await startLoop("publish");
    switches.delete("proactive");
    const authLog = vi.spyOn(log, "error");
    const artifact = {
      id: 2,
      post_uri: parent,
      label: "news",
      approved_by: "operator",
      attempts: 1,
      claim_token: 9,
      created_at: new Date(),
    };
    if (scope === "reply") {
      vi.mocked(store.claimPendingTags!).mockResolvedValueOnce({
        id: 1,
        mention_key: parent,
        reply_uri: reply,
        categories: ["news"],
        attempts: 1,
      });
      hooks.putReplyTags = vi.fn<PublishHooks["putReplyTags"]>().mockRejectedValue({ data: { statusCode: 401 } });
    } else {
      vi.mocked(store.claimPendingArtifactTag!).mockResolvedValueOnce(artifact);
      store.withArtifactTag = async (_uri, _label, fn) =>
        fn({
          ...artifact,
          source_uris: [],
          tag_uri: null,
          status: "publishing",
          switchOn: async () => false,
          personaSwitchOn: async () => false,
          beginRevocation: async () => {},
          finishRevocation: async () => {},
          markPublished: async () => 1,
        });
      hooks.putArtifactTag = vi.fn<PublishHooks["putArtifactTag"]>().mockRejectedValue({ status: 403 });
    }
    try {
      await vi.advanceTimersToNextTimerAsync();
      expect(scope === "reply" ? store.markTagRetry : store.markArtifactTagRetry).toHaveBeenCalledOnce();
      expect(await probe(address)).toEqual({ ok: false, roles: { publish: "publisher_auth" } });
      expect(hooks.incrementAuthFailed).toHaveBeenCalledOnce();
      expect(authLog).toHaveBeenCalledWith({ scope, attempt: 1, retry: false }, "publisher tag authentication failed");
      expect(store.claimPendingArtifactTag).toHaveBeenCalledTimes(scope === "reply" ? 0 : 1);
      await vi.advanceTimersByTimeAsync(WRITER_EPOCH_PROBE_MS - 1);
      expect(reauth).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(reauth).toHaveBeenCalledOnce();
      expect((await probe(address)).ok).toBe(true);
    } finally {
      await stop();
    }
  },
);

it.each([false, true])(
  "defers a failed locked artifact switch check without spending an attempt (renewed %s)",
  async (renewed) => {
    const { store, hooks, transport, reauth, stop, switches } = await startLoop("publish");
    switches.delete("proactive");
    const artifact = {
      id: 2,
      post_uri: parent,
      label: "news",
      approved_by: "operator",
      attempts: 3,
      claim_token: 9,
      created_at: new Date(),
    };
    const defer = vi.fn<PublishStore["markArtifactTagDeferUnanswered"]>().mockResolvedValue(1);
    store.markArtifactTagDeferUnanswered = defer;
    vi.mocked(store.claimPendingArtifactTag!).mockResolvedValueOnce(artifact);
    let fail = false;
    const done = vi.fn<() => Promise<number>>(async () => 1);
    store.withArtifactTag = async (_uri, _label, fn) =>
      fn({
        ...artifact,
        source_uris: [],
        tag_uri: null,
        status: "publishing",
        switchOn: async () => {
          if (fail) throw new Error("private switch details");
          return false;
        },
        personaSwitchOn: async () => false,
        beginRevocation: async () => {},
        finishRevocation: async () => {},
        markPublished: done,
      });
    hooks.putArtifactTag = putArtifactTag;
    const put = vi.fn<Transport["putJson"]>().mockResolvedValue(undefined);
    if (renewed) put.mockRejectedValueOnce({ status: 401 });
    transport.putJson = put;
    transport.writerEpoch = async () => {
      fail = !renewed || reauth.mock.calls.length > 0;
      return "v0";
    };
    try {
      await vi.advanceTimersToNextTimerAsync();
      expect(defer).toHaveBeenCalledWith(
        artifact.id,
        expect.stringContaining("tag pause check failed"),
        artifact.attempts,
        artifact.claim_token,
      );
      expect(put).toHaveBeenCalledTimes(renewed ? 1 : 0);
      expect(reauth).toHaveBeenCalledTimes(renewed ? 1 : 0);
      expect(store.markArtifactTagRetry).not.toHaveBeenCalled();
      expect(done).not.toHaveBeenCalled();
    } finally {
      await stop();
    }
  },
);

it.each(["failed renewal", "pause during renewal"])("stops the last tag attempt on %s", async (outcome) => {
  const { store, hooks, reauth, stop, switches } = await startLoop("publish");
  switches.delete("proactive");
  vi.mocked(store.claimPendingTags!).mockResolvedValueOnce({
    id: 1,
    mention_key: parent,
    reply_uri: reply,
    categories: ["news"],
    attempts: hooks.tagMaxAttempts!,
  });
  hooks.putReplyTags = vi.fn<PublishHooks["putReplyTags"]>().mockRejectedValue({ status: 401 });
  reauth.mockImplementationOnce(async () => {
    if (outcome === "failed renewal") throw new Error("sign-in rejected");
    switches.add("replies");
  });
  try {
    await vi.advanceTimersToNextTimerAsync();
    expect(reauth).toHaveBeenCalledOnce();
    expect(hooks.putReplyTags).toHaveBeenCalledOnce();
    expect(store.markTagRetry).toHaveBeenCalledTimes(outcome === "failed renewal" ? 1 : 0);
    expect(store.claimPendingArtifactTag).not.toHaveBeenCalled();
  } finally {
    await stop();
  }
});

it.each([
  { attempt: 1, afterRenewal: false },
  { attempt: 3, afterRenewal: false },
  { attempt: 3, afterRenewal: true },
])(
  "defers reply tags when the pause check fails (attempt $attempt, renewed $afterRenewal)",
  async ({ attempt, afterRenewal }) => {
    const { store, hooks, transport, reauth, stop, switches } = await startLoop("publish");
    switches.delete("proactive");
    const warning = vi.spyOn(log, "warn");
    const row = { id: 1, mention_key: parent, reply_uri: reply, categories: ["news"], attempts: attempt };
    const claim = vi.mocked(store.claimPendingTags!).mockClear().mockResolvedValueOnce(row).mockResolvedValueOnce(row);
    store.markTagsDone = vi.fn<PublishStore["markTagsDone"]>();
    hooks.putReplyTags = putReplyTags;
    const put = vi.fn<Transport["putJson"]>().mockResolvedValue(undefined);
    transport.putJson = put;
    // Fail only the late gate, after the epoch probe or after a real rejected PUT and renewal.
    const failNextCheck = () => {
      store.globalSwitchOn = vi
        .fn<NonNullable<PublishStore["globalSwitchOn"]>>()
        .mockRejectedValueOnce(new Error("private switch details"))
        .mockResolvedValue(false);
    };
    if (afterRenewal) {
      put.mockRejectedValueOnce({ status: 403 });
      reauth.mockImplementationOnce(async () => failNextCheck());
    } else {
      transport.writerEpoch = vi
        .fn<NonNullable<Transport["writerEpoch"]>>()
        .mockImplementationOnce(async () => {
          failNextCheck();
          return "v0";
        })
        .mockResolvedValue("v0");
    }
    try {
      await vi.advanceTimersToNextTimerAsync();
      expect(put).toHaveBeenCalledTimes(afterRenewal ? 1 : 0);
      expect(reauth).toHaveBeenCalledTimes(afterRenewal ? 1 : 0);
      expect(store.markTagRetry).not.toHaveBeenCalled();
      expect(store.markTagsDone).not.toHaveBeenCalled();
      expect(store.claimPendingArtifactTag).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledWith({ scope: "reply", attempt }, "deferring tag write after failed pause check");
      await vi.advanceTimersByTimeAsync(PUBLISH_TICK_MS);
      expect(claim).toHaveBeenCalledOnce();
      await vi.advanceTimersToNextTimerAsync();
      expect(put).toHaveBeenCalledTimes(afterRenewal ? 2 : 1);
      expect(store.markTagsDone).toHaveBeenCalledOnce();
      expect(store.markTagRetry).not.toHaveBeenCalled();
    } finally {
      await stop();
    }
  },
);

it.each(["epoch probe", "first label"])("stops renewed reply tags if a pause arrives during the %s", async (during) => {
  const { store, hooks, transport, reauth, stop, switches } = await startLoop("publish");
  switches.delete("proactive");
  vi.mocked(store.claimPendingTags!).mockResolvedValueOnce({
    id: 1,
    mention_key: parent,
    reply_uri: reply,
    categories: ["news", "answer"],
    attempts: hooks.tagMaxAttempts!,
  });
  store.markTagsDone = vi.fn<PublishStore["markTagsDone"]>();
  hooks.putReplyTags = putReplyTags;
  transport.writerEpoch = async () => {
    if (reauth.mock.calls.length && during === "epoch probe") switches.add("replies");
    return "v0";
  };
  transport.putJson = vi
    .fn<Transport["putJson"]>()
    .mockRejectedValueOnce({ status: 403 })
    .mockImplementation(async () => {
      switches.add("replies");
    });
  try {
    await vi.advanceTimersToNextTimerAsync();
    expect(reauth).toHaveBeenCalledOnce();
    expect(transport.putJson).toHaveBeenCalledTimes(during === "epoch probe" ? 1 : 2);
    expect(store.markTagsDone).not.toHaveBeenCalled();
    expect(store.markTagRetry).not.toHaveBeenCalled();
    expect(store.claimPendingArtifactTag).not.toHaveBeenCalled();
  } finally {
    await stop();
  }
});

it("logs a failing tick once, without the driver message, and logs its recovery", async () => {
  const { store, stop, switches } = await startLoop("publish");
  const error = vi.spyOn(log, "error");
  const info = vi.spyOn(log, "info");
  let down = true;
  store.switchOn = async (name) => {
    if (down) throw Object.assign(new Error("connect ECONNREFUSED db.private.invalid:5432"), { code: "ECONNREFUSED" });
    return switches.has(name);
  };
  try {
    for (let tick = 0; tick < 5; tick++) await vi.advanceTimersToNextTimerAsync();
    expect(error).toHaveBeenCalledExactlyOnceWith(
      { error: "Error", code: "ECONNREFUSED", failed_ticks: 1 },
      "publisher tick failed",
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(error).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenLastCalledWith(
      expect.objectContaining({ error: "Error", code: "ECONNREFUSED" }),
      "publisher tick failed",
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain("db.private.invalid");
    expect(info).not.toHaveBeenCalledWith(expect.anything(), "publisher tick recovered");
    down = false;
    await vi.advanceTimersToNextTimerAsync();
    expect(info).toHaveBeenCalledWith({ failed_ticks: expect.any(Number) }, "publisher tick recovered");
    // A flapping database cannot write one line per tick.
    info.mockClear();
    for (let tick = 0; tick < 6; tick++) {
      down = !down;
      await vi.advanceTimersToNextTimerAsync();
    }
    expect(error).toHaveBeenCalledTimes(2);
    expect(info).not.toHaveBeenCalledWith(expect.anything(), "publisher tick recovered");
    // A success clears the failures it followed, even when none of them was logged.
    await vi.advanceTimersByTimeAsync(TICK_FAILURE_LOG_MS);
    down = true;
    await vi.advanceTimersToNextTimerAsync();
    expect(error).toHaveBeenCalledTimes(3);
    expect(error).toHaveBeenLastCalledWith(
      { error: "Error", code: "ECONNREFUSED", failed_ticks: 1 },
      "publisher tick failed",
    );
  } finally {
    await stop();
  }
});

it("does not log recovery for a tick that ends paused by the writer epoch", async () => {
  const { store, transport, stop } = await startLoop("publish");
  const info = vi.spyOn(log, "info");
  const warn = vi.spyOn(log, "warn");
  const error = vi.spyOn(log, "error");
  let dbDown = true;
  let epochDown = true;
  store.switchOn = async () => {
    if (dbDown) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    return false;
  };
  const epoch = vi.fn<NonNullable<Transport["writerEpoch"]>>(async () => {
    if (epochDown) throw new Error("homeserver unreachable");
    return "v0";
  });
  transport.writerEpoch = epoch;
  try {
    // The probe is due only after the interval the startup tick set.
    await vi.advanceTimersByTimeAsync(WRITER_EPOCH_PROBE_MS);
    expect(error).toHaveBeenCalledWith(
      { error: "Error", code: "ECONNREFUSED", failed_ticks: 1 },
      "publisher tick failed",
    );
    // The database is back, but the tick stops at the unavailable writer epoch.
    dbDown = false;
    await vi.advanceTimersToNextTimerAsync();
    expect(epoch).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.anything(), "writer epoch unavailable; pausing publish and tag queues");
    expect(info).not.toHaveBeenCalledWith(expect.anything(), "publisher tick recovered");
    epochDown = false;
    await vi.advanceTimersToNextTimerAsync();
    expect(info).toHaveBeenCalledWith("writer epoch confirmed; resuming publish and tag queues");
    expect(info).toHaveBeenCalledWith({ failed_ticks: expect.any(Number) }, "publisher tick recovered");
  } finally {
    await stop();
  }
});

it("keeps ticking when the pause read fails while handling an unavailable writer epoch", async () => {
  const { store, transport, reauth, stop } = await startLoop("publish");
  const error = vi.spyOn(log, "error");
  let down = false;
  store.globalSwitchOn = async () => {
    if (down) throw new Error("private switch details");
    return false;
  };
  const expired = vi.fn<NonNullable<Transport["writerEpoch"]>>(async () => {
    down = true;
    throw Object.assign(new Error("session expired"), { status: 401 });
  });
  transport.writerEpoch = expired;
  const claim = vi.fn<PublishStore["claimPublish"]>().mockResolvedValue(null);
  try {
    await vi.advanceTimersByTimeAsync(WRITER_EPOCH_PROBE_MS + PUBLISH_IDLE_MAX_MS);
    expect(expired).toHaveBeenCalledOnce();
    expect(reauth).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith({ error: "Error", code: undefined, failed_ticks: 1 }, "publisher tick failed");
    down = false;
    transport.writerEpoch = async () => "v0";
    store.claimPublish = claim;
    await vi.advanceTimersByTimeAsync(WRITER_EPOCH_PROBE_MS);
    expect(claim).toHaveBeenCalled();
  } finally {
    await stop();
  }
});

it("logs a claim release that could not be written and keeps ticking", async () => {
  const { store, transport, stop, switches, ready } = await startLoop("publish");
  const warning = vi.spyOn(log, "warn");
  const error = vi.spyOn(log, "error");
  // Fail the switch read at the gate after the target is reserved, and the deferral write after it.
  let down = false;
  store.switchOn = async (name) => {
    if (down) throw new Error("private switch details");
    return switches.has(name);
  };
  store.get = async () => ({ status: "processing" }) as HandledMentionRow;
  store.reserveWriteTarget = async (_id, _attempt, target) => {
    down = true;
    return target;
  };
  transport.getJson = async () => null;
  const put = vi.fn<Transport["putJson"]>();
  transport.putJson = put;
  const claim = vi
    .fn<PublishStore["claimPublish"]>()
    .mockResolvedValueOnce({
      id: 1,
      mention_key: parent,
      parent_uri: parent,
      content: "reply",
      attempts: 1,
      claim_token: 7,
      check_history: false,
    } as PublishClaimRow)
    .mockResolvedValue(null);
  store.claimPublish = claim;
  const defer = vi.fn<PublishStore["markPublishDeferred"]>(async () => {
    down = false;
    throw new Error("private write details");
  });
  store.markPublishDeferred = defer;
  store.markPublishRetry = vi.fn<PublishStore["markPublishRetry"]>();
  store.markPublishFailed = vi.fn<PublishStore["markPublishFailed"]>();
  store.markPublishDone = vi.fn<PublishStore["markPublishDone"]>();
  try {
    await vi.advanceTimersToNextTimerAsync();
    expect(put).not.toHaveBeenCalled();
    expect(defer).toHaveBeenCalledExactlyOnceWith(1, 1, "Error: publish pause check failed", 7, undefined);
    expect(warning).toHaveBeenCalledWith({ attempt: 1 }, "deferring publish after failed pause check");
    expect(warning).toHaveBeenCalledWith(
      { queue: "publish", id: 1 },
      "claim release not written; stale recovery will reclaim the row",
    );
    expect(JSON.stringify(warning.mock.calls)).not.toContain("private");
    // The tick finished normally and the next ones claim again. The row is left to stale recovery.
    expect(error).not.toHaveBeenCalledWith(expect.anything(), "publisher tick failed");
    expect(await ready()).toBe(true);
    await vi.advanceTimersToNextTimerAsync();
    await vi.advanceTimersToNextTimerAsync();
    expect(claim.mock.calls.length).toBeGreaterThan(1);
    expect(defer).toHaveBeenCalledOnce();
    expect(store.markPublishRetry).not.toHaveBeenCalled();
    expect(store.markPublishFailed).not.toHaveBeenCalled();
    expect(store.markPublishDone).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  } finally {
    await stop();
  }
});

it("checks a paused reservation less often than it retries a paused request", async () => {
  const { store, transport, stop, switches } = await startLoop("publish");
  transport.getJson = async () => null;
  const put = vi.fn<Transport["putJson"]>();
  transport.putJson = put;
  const target = await prepareWrite(transport as Transport, { type: "reply", parent, content: "reply" }, "v0");
  switches.add("replies");
  store.get = async () => ({ status: "processing" }) as HandledMentionRow;
  const row = { id: 1, mention_key: parent, parent_uri: parent, content: "reply", attempts: 1, claim_token: 7 };
  store.claimPublish = vi
    .fn<PublishStore["claimPublish"]>()
    .mockResolvedValueOnce({ ...row, write_target: target } as PublishClaimRow)
    // A pause that lands after the claim. Nothing was reserved, so there is nothing to read.
    .mockImplementationOnce(async () => {
      switches.add("replies");
      return { ...row, id: 2 } as PublishClaimRow;
    })
    .mockResolvedValue(null);
  const defer = vi.fn<PublishStore["markPublishDeferred"]>().mockResolvedValue(1);
  store.markPublishDeferred = defer;
  try {
    await vi.advanceTimersToNextTimerAsync();
    expect(defer).toHaveBeenLastCalledWith(1, 1, "Error: replies switch on", 7, PUBLISH_CONFIRM_BACKOFF_MS);
    switches.delete("replies");
    await vi.advanceTimersToNextTimerAsync();
    expect(defer).toHaveBeenLastCalledWith(2, 1, "Error: replies switch on", 7, undefined);
    expect(put).not.toHaveBeenCalled();
  } finally {
    await stop();
  }
});

it("does not start a first-attempt artifact tag write once shutdown begins during the epoch probe", async () => {
  const { store, hooks, transport, stop, switches } = await startLoop("publish");
  switches.delete("proactive");
  const artifact = {
    id: 2,
    post_uri: parent,
    label: "news",
    approved_by: "operator",
    attempts: 1,
    claim_token: 9,
    created_at: new Date(),
  };
  const defer = vi.fn<PublishStore["markArtifactTagDeferUnanswered"]>().mockResolvedValue(1);
  store.markArtifactTagDeferUnanswered = defer;
  vi.mocked(store.claimPendingArtifactTag!).mockResolvedValueOnce(artifact);
  const done = vi.fn<() => Promise<number>>(async () => 1);
  store.withArtifactTag = async (_uri, _label, fn) =>
    fn({
      ...artifact,
      source_uris: [],
      tag_uri: null,
      status: "publishing",
      switchOn: async () => false,
      personaSwitchOn: async () => false,
      beginRevocation: async () => {},
      finishRevocation: async () => {},
      markPublished: done,
    });
  hooks.putArtifactTag = putArtifactTag;
  const put = vi.fn<Transport["putJson"]>().mockResolvedValue(undefined);
  transport.putJson = put;
  let stopped: Promise<void> | undefined;
  transport.writerEpoch = async () => {
    stopped ??= stop();
    return "v0";
  };
  try {
    await vi.advanceTimersToNextTimerAsync();
    expect(put).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    expect(defer).toHaveBeenCalledWith(
      artifact.id,
      expect.stringContaining("tag publication paused"),
      artifact.attempts,
      artifact.claim_token,
    );
    expect(store.markArtifactTagRetry).not.toHaveBeenCalled();
  } finally {
    await (stopped ?? stop());
  }
});

it.each(["history", "write verification"])("tracks progress during %s and detects a stalled read", async (step) => {
  const { store, transport, stop, ready } = await startLoop("publish");
  const read = deferred<void>();
  const slowOperation = () => new Promise<void>((resolve) => setTimeout(resolve, 20_000));
  const waitForRead = vi.fn<() => Promise<void>>(() => read.promise);
  if (step === "history") {
    const getJson = vi
      .fn<Transport["getJson"]>()
      .mockImplementationOnce(async () => {
        await slowOperation();
        return {};
      })
      .mockImplementationOnce(async () => {
        await waitForRead();
        return { parent };
      });
    type SessionArgs = ConstructorParameters<typeof SessionTransport>;
    const home = new SessionTransport(
      bot,
      {} as SessionArgs[1],
      { publicStorage: { list: async () => [reply.slice(0, -1) + "4", reply], getJson } } as unknown as SessionArgs[2],
      {} as SessionArgs[3],
      { writerEpoch: "v0", nexusUrl: "https://nexus.test.invalid" },
    );
    transport.listPosts = home.listPosts.bind(home);
  } else {
    let written: unknown;
    transport.getJson = async () => {
      if (!written) return null;
      await waitForRead();
      return written;
    };
    transport.putJson = async (_path, body) => {
      await slowOperation();
      written = body;
    };
    store.reserveWriteTarget = async (_id, _attempt, target) => target;
  }
  store.claimPublish = vi
    .fn<PublishStore["claimPublish"]>()
    .mockResolvedValueOnce({
      id: 1,
      mention_key: parent,
      parent_uri: parent,
      content: "reply",
      attempts: 1,
      check_history: step === "history",
    } as PublishClaimRow)
    .mockResolvedValue(null);
  store.get = async () => ({ status: "processing" }) as HandledMentionRow;
  store.markPublishDone = vi.fn<PublishStore["markPublishDone"]>().mockResolvedValue(false);
  try {
    await vi.advanceTimersByTimeAsync(40_000);
    expect(waitForRead).toHaveBeenCalledOnce();
    expect(await ready()).toBe(true);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(await ready()).toBe(false);
    read.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.markPublishDone).toHaveBeenCalledOnce();
    expect(await ready()).toBe(true);
  } finally {
    read.resolve();
    await stop();
  }
});
