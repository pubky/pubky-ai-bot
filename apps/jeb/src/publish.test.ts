import { JEB_PUBKY } from "./weekly/types.js";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Store } from "./db.js";
import {
  applyArtifactTagOne,
  enqueueCollectionUpsert,
  enqueuePostTag,
  enqueueStandalonePost,
  PublishBlockedError,
  publishOne,
  standaloneMentionKey,
  revokePostTag,
  runPublish,
  tagOne,
  TagsBlockedError,
} from "./publish.js";
import { publicBotPk } from "./homeserver.js";
import * as homeserver from "./engine/publish/homeserver.js";
import type { WriteTarget } from "./engine/publish/post-write.js";
import { personaSnapshotTrace, personaWorkSnapshot } from "./personas/runtime.js";
import { applyTags, ARTIFACT_TAG_VOCAB, TAG_MAX_ATTEMPTS } from "./reply-tags.js";
import { collectionItemLimit } from "./post.js";
import type { Config } from "./config.js";
import type { Nexus } from "./nexus.js";
import { parsePostUri, postIdentityKey } from "./types.js";
import type { Transport } from "./homeserver.js";
import { log } from "./log.js";
import { timestampMsFromPostId } from "@pubky/bot-kit/crockford";
import { interactionArtifactApprover } from "./engine/tags/approval.js";
import {
  applyArtifactTagOne as engineApplyArtifactTagOne,
  publishOne as enginePublishOne,
  tagOne as engineTagOne,
  runPublish as runPublishLoop,
  PUBLISH_IDLE_MAX_MS,
  PUBLISH_REAP_INTERVAL_MS,
  PUBLISH_TICK_MS,
  WRITER_EPOCH_PROBE_MS,
  type PublishStore,
} from "./engine/publish/publisher.js";
import { createRunPublishHooks } from "./publish.js";
import { loadRuntimePersona, type RuntimePersona } from "./personas/runtime.js";

const url = process.env.DATABASE_URL ?? "postgres://127.0.0.1:5432/jeb_vitest";

async function failQueuedPublish(store: Store): Promise<void> {
  await store.pool.query(
    `UPDATE publish_requests SET status = 'failed'
     WHERE status IN ('queued', 'retry', 'publishing')`,
  );
}

class FakeTransport implements Transport {
  writerEpoch?: Transport["writerEpoch"];
  private files = new Map<string, unknown>();
  botPk = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  puts = 0;
  listErrors = 0;
  protected posts: Array<{ parent?: string; uri: string }> = [];

  async putBytes(_path: string, _body: Uint8Array): Promise<void> {}

  lastPath = "";
  async putJson(_path: string, json: unknown): Promise<void> {
    this.files.set(_path, json);
    this.puts += 1;
    this.lastPath = _path;
    const parent =
      typeof json === "object" && json && "parent" in json ? String((json as { parent?: string }).parent) : undefined;
    const id = _path.split("/").pop() ?? "0000000000001";
    const uri = `pubky://${this.botPk}/pub/pubky.app/posts/${id}`;
    const rec = { parent, uri };
    const i = this.posts.findIndex((p) => p.uri === uri);
    if (i >= 0) this.posts[i] = rec;
    else this.posts.push(rec);
  }

  async getJson(path: string): Promise<unknown> {
    return this.files.get(path) ?? null;
  }

  async listPosts(): Promise<Array<{ parent?: string; uri: string }>> {
    if (this.listErrors > 0) {
      this.listErrors -= 1;
      throw new Error("homeserver list failed");
    }
    return this.posts;
  }

  seedPost(parent: string | undefined, uri: string): void {
    this.posts.push({ parent, uri });
  }

  async reauth(): Promise<void> {}
  async deleteJson(_path: string): Promise<void> {}
}

const cfg = {
  disabledEnv: false,
  maxPublishAttempts: 5,
} as Config;

describe("publisher hard pause during authentication", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("backs off idle polls and periodic cleanup without delaying recovery of interrupted claims", async () => {
    vi.useFakeTimers();
    const polls: number[] = [];
    const store = {
      migrate: async () => {},
      close: async () => {},
      switchOn: async () => false,
      reclaimUnstartedStalePublishes: vi.fn<Store["reclaimUnstartedStalePublishes"]>(async () => 0),
      reclaimUnstartedStaleArtifactTags: vi.fn<Store["reclaimUnstartedStaleArtifactTags"]>(async () => 0),
      failExhaustedPublishes: vi.fn<PublishStore["failExhaustedPublishes"]>(async () => 0),
      failExhaustedArtifactTags: vi.fn<PublishStore["failExhaustedArtifactTags"]>(async () => 0),
      claimPublish: async () => {
        polls.push(Date.now());
        return null;
      },
      claimPendingTags: vi.fn<PublishStore["claimPendingTags"]>().mockResolvedValue(null),
      markTagsDone: vi.fn<PublishStore["markTagsDone"]>(),
      claimPendingArtifactTag: async () => null,
    };
    const stop = await runPublishLoop(
      {
        databaseUrl: url,
        disabledEnv: false,
        maxPublishAttempts: 5,
        nexusUrl: "http://localhost",
        writerEpoch: "v0",
      },
      {
        createStore: () => store as unknown as PublishStore,
        hooks: createRunPublishHooks(() => null),
        transport: new FakeTransport(),
        listenHealth: () => {
          throw new Error("unexpected health listener");
        },
        listenAdmin: () => {
          throw new Error("unexpected admin listener");
        },
        closeServer: async () => {},
      },
    );
    try {
      await vi.advanceTimersByTimeAsync(PUBLISH_REAP_INTERVAL_MS - 1);
      expect(polls.at(-1)! - polls.at(-2)!).toBe(PUBLISH_IDLE_MAX_MS);
      expect(store.failExhaustedPublishes).toHaveBeenCalledTimes(1);
      expect(store.failExhaustedArtifactTags).toHaveBeenCalledTimes(1);
      expect(store.reclaimUnstartedStalePublishes).toHaveBeenCalledTimes(polls.length);
      expect(store.reclaimUnstartedStaleArtifactTags).toHaveBeenCalledTimes(polls.length);
      store.claimPendingTags.mockResolvedValueOnce({
        id: 1,
        mention_key: "test",
        reply_uri: "test",
        categories: [],
        attempts: 1,
      });
      await vi.advanceTimersToNextTimerAsync();
      expect(store.failExhaustedPublishes).toHaveBeenCalledTimes(2);
      expect(store.failExhaustedArtifactTags).toHaveBeenCalledTimes(2);
      expect(store.markTagsDone).toHaveBeenCalledWith(1, []);
      await vi.advanceTimersToNextTimerAsync();
      expect(polls.at(-1)! - polls.at(-2)!).toBe(PUBLISH_TICK_MS);
    } finally {
      await stop();
    }
  });

  const pauseModes = ["disabled", "global env", "global DB", "kill switch", "before signup"] as const;

  async function startPausedPublisher(mode: (typeof pauseModes)[number]) {
    vi.useFakeTimers();
    let paused = mode !== "before signup";
    const hooks = createRunPublishHooks(() => null);
    hooks.envSwitchOn = (name) => paused && mode === "global env" && name === "global";
    const loopCfg = {
      databaseUrl: url,
      disabledEnv: mode === "disabled",
      maxPublishAttempts: 5,
      port: 1,
      nexusUrl: "http://localhost",
      writerEpoch: "v0" as const,
      secretKeyHex: "55".repeat(32),
      homeserverPk: "homeserver",
      signupToken: "unused",
    };
    const store = {
      migrate: async () => {},
      close: async () => {},
      countHeldPublishes: async () => 0,
      killSwitchOn: async () => paused && mode === "kill switch",
      globalSwitchOn: async () => paused && (mode === "global DB" || mode === "before signup"),
      switchOn: async () => false,
      reclaimUnstartedStalePublishes: vi.fn<Store["reclaimUnstartedStalePublishes"]>(async () => 0),
      reclaimUnstartedStaleArtifactTags: vi.fn<Store["reclaimUnstartedStaleArtifactTags"]>(async () => 0),
      failExhaustedPublishes: async () => 0,
      failExhaustedArtifactTags: async () => 0,
      claimPublish: vi.fn<PublishStore["claimPublish"]>(async () => null),
      claimPendingTags: async () => null,
      claimPendingArtifactTag: async () => null,
    };
    const home: Transport = new FakeTransport();
    home.botPk = publicBotPk(loopCfg.secretKeyHex);
    const writerEpoch = vi.fn<NonNullable<Transport["writerEpoch"]>>().mockResolvedValue("v0");
    home.writerEpoch = writerEpoch;
    const open = vi.spyOn(homeserver, "openTransport").mockResolvedValue(home);
    const signup = vi.fn<homeserver.SigninSigner["signup"]>().mockResolvedValue(undefined);
    if (mode === "before signup") {
      open.mockImplementationOnce(async (opts) => {
        const signin = async () => {
          paused = true;
          throw new Error("not registered");
        };
        await homeserver.signinOrSignup({ signin, signup }, opts, home.botPk, (pk) => pk);
        return home;
      });
    }
    let health!: () => Record<string, unknown> | Promise<Record<string, unknown>>;
    const stop = await runPublishLoop(loopCfg, {
      createStore: () => store as unknown as PublishStore,
      hooks,
      listenHealth: (_port, _lastPoll, _host, extra) => {
        health = extra!;
        return createServer();
      },
      listenAdmin: () => {
        throw new Error("unexpected admin listener");
      },
      closeServer: async () => {},
    });
    return {
      stop,
      open,
      home,
      signup,
      writerEpoch,
      store,
      health,
      pause: () => {
        paused = true;
      },
      resume: () => {
        paused = false;
        loopCfg.disabledEnv = false;
      },
    };
  }

  it.each(pauseModes)("defers authentication under %s and opens one session after resume", async (mode) => {
    const { stop, open, signup, writerEpoch, store, health, resume } = await startPausedPublisher(mode);
    try {
      await vi.advanceTimersByTimeAsync(PUBLISH_TICK_MS * 2);
      expect(open).toHaveBeenCalledTimes(mode === "before signup" ? 1 : 0);
      expect(signup).not.toHaveBeenCalled();
      expect(writerEpoch).not.toHaveBeenCalled();
      expect(store.claimPublish).not.toHaveBeenCalled();
      expect(store.reclaimUnstartedStalePublishes).toHaveBeenCalled();
      expect(store.reclaimUnstartedStaleArtifactTags).toHaveBeenCalled();
      expect(await health()).toMatchObject({ publisher_auth: "paused", writer_epoch: "paused", held_publishes: 0 });
      resume();
      await vi.advanceTimersByTimeAsync(PUBLISH_TICK_MS * 2);
      expect(open).toHaveBeenCalledTimes(mode === "before signup" ? 2 : 1);
      expect(writerEpoch).toHaveBeenCalledTimes(1);
      expect(store.claimPublish).toHaveBeenCalledTimes(2);
      expect(await health()).toMatchObject({ publisher_auth: "ok", writer_epoch: "confirmed" });
    } finally {
      await stop();
    }
  });

  it("rechecks the global DB pause when deferred sign-in finishes", async () => {
    const { stop, open, home, writerEpoch, store, health, pause, resume } = await startPausedPublisher("global DB");
    try {
      await vi.advanceTimersByTimeAsync(PUBLISH_TICK_MS * 2);
      let openingHealth: Record<string, unknown> | undefined;
      open.mockImplementationOnce(async () => {
        openingHealth = await health();
        pause();
        return home;
      });
      resume();
      await vi.advanceTimersByTimeAsync(PUBLISH_TICK_MS);
      expect(openingHealth).toMatchObject({ publisher_auth: "checking", writer_epoch: "checking" });
      expect(writerEpoch).not.toHaveBeenCalled();
      expect(store.claimPublish).not.toHaveBeenCalled();
      expect(await health()).toMatchObject({ publisher_auth: "ok", writer_epoch: "paused" });
      resume();
      await vi.advanceTimersByTimeAsync(PUBLISH_TICK_MS * 2);
      expect(open).toHaveBeenCalledTimes(1);
      expect(writerEpoch).toHaveBeenCalledTimes(1);
      expect(store.claimPublish).toHaveBeenCalledTimes(2);
      expect(await health()).toMatchObject({ publisher_auth: "ok", writer_epoch: "confirmed" });
    } finally {
      await stop();
    }
  });

  function failedFirstSignIn(phase: "startup" | "resume") {
    vi.useFakeTimers();
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("publisher exited");
    });
    const error = vi.spyOn(log, "error").mockImplementation(() => {});
    const hooks = createRunPublishHooks(() => null);
    hooks.incrementAuthFailed = vi.fn<typeof hooks.incrementAuthFailed>();
    let paused = phase === "resume";
    const store = {
      migrate: async () => {},
      close: async () => {},
      countHeldPublishes: async () => 0,
      globalSwitchOn: async () => paused,
      switchOn: async () => false,
      failExhaustedPublishes: async () => 0,
      failExhaustedArtifactTags: async () => 0,
      claimPublish: vi.fn<PublishStore["claimPublish"]>(async () => null),
      claimPendingTags: async () => null,
      claimPendingArtifactTag: async () => null,
    };
    const home = new FakeTransport();
    const renew = vi.spyOn(home, "reauth");
    const outage = new Error("ENOTFOUND private-host");
    const open = vi
      .spyOn(homeserver, "openTransport")
      .mockRejectedValueOnce(outage)
      .mockRejectedValueOnce(outage)
      .mockResolvedValue(home);
    let health!: () => Record<string, unknown> | Promise<Record<string, unknown>>;
    const start = () =>
      runPublishLoop(
        {
          databaseUrl: url,
          disabledEnv: false,
          maxPublishAttempts: 5,
          port: 1,
          nexusUrl: "http://localhost",
          writerEpoch: "v0",
          secretKeyHex: "55".repeat(32),
        },
        {
          createStore: () => store as unknown as PublishStore,
          hooks,
          listenHealth: (_port, _lastPoll, _host, extra) => {
            health = extra!;
            return createServer();
          },
          listenAdmin: () => {
            throw new Error("unexpected admin listener");
          },
          closeServer: async () => {},
        },
      );
    return {
      start,
      exit,
      open,
      error,
      renew,
      hooks,
      store,
      health: () => health(),
      setPaused: (value: boolean) => {
        paused = value;
      },
    };
  }

  it("handles a failed first sign-in on startup", async () => {
    const { start, exit } = failedFirstSignIn("startup");
    await expect(start()).rejects.toThrow("publisher exited");
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("handles a failed first sign-in on resume", async () => {
    const { start, exit, open, error, renew, hooks, store, health, setPaused } = failedFirstSignIn("resume");
    const stop = await start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(open).not.toHaveBeenCalled();
      setPaused(false);
      await vi.advanceTimersByTimeAsync(PUBLISH_TICK_MS);
      expect(exit).not.toHaveBeenCalled();
      expect(await health()).toMatchObject({ publisher_auth: "failed" });
      await vi.advanceTimersByTimeAsync(WRITER_EPOCH_PROBE_MS - 1);
      expect(open).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(open).toHaveBeenCalledTimes(2);
      expect(hooks.incrementAuthFailed).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith({ reason: "transient" }, expect.any(String));
      setPaused(true);
      await vi.advanceTimersByTimeAsync(WRITER_EPOCH_PROBE_MS);
      expect(open).toHaveBeenCalledTimes(2);
      expect(store.claimPublish).not.toHaveBeenCalled();
      setPaused(false);
      await vi.advanceTimersByTimeAsync(WRITER_EPOCH_PROBE_MS);
      expect(open).toHaveBeenCalledTimes(3);
      expect(renew).not.toHaveBeenCalled();
      expect(await health()).toMatchObject({ publisher_auth: "ok", writer_epoch: "confirmed" });
      expect(store.claimPublish).toHaveBeenCalledTimes(1);
    } finally {
      await stop();
    }
  });

  it.each(["global", "persona", "during renewal"])("defers a 401 without further I/O on a %s pause", async (mode) => {
    let paused = false;
    const hooks = createRunPublishHooks(() => null);
    hooks.envSwitchOn = (name) => paused && mode !== "persona" && name === "global";
    hooks.personaSwitchOn = async (stage) => paused && mode === "persona" && stage === "replies";
    const store = {
      get: async () => ({ status: "claimed" }),
      switchOn: async () => false,
    } as unknown as PublishStore;
    const home = new FakeTransport();
    const list = vi.spyOn(home, "listPosts").mockImplementationOnce(async () => {
      paused = mode !== "during renewal";
      throw { data: { statusCode: 401 } };
    });
    const renew = vi.spyOn(home, "reauth").mockImplementation(async () => {
      paused = true;
    });
    const parent = `pubky://${"b".repeat(52)}/pub/pubky.app/posts/0000000000002`;
    await expect(
      enginePublishOne(
        store,
        home,
        cfg,
        {
          id: 1,
          mention_key: parent,
          parent_uri: parent,
          content: "hello",
          attempts: 1,
          fail_first_attempt: false,
        },
        hooks,
      ),
    ).rejects.toBeInstanceOf(PublishBlockedError);
    expect(renew).toHaveBeenCalledTimes(mode === "during renewal" ? 1 : 0);
    expect(list).toHaveBeenCalledTimes(1);
    expect(home.puts).toBe(0);
  });

  it.each(["global", "replies"])("handles a %s pause after a reserved PUT returns 401", async (mode) => {
    let paused = false;
    const hooks = createRunPublishHooks(() => null);
    hooks.envSwitchOn = (name) => paused && name === mode;
    const markPublishDone = vi.fn<PublishStore["markPublishDone"]>().mockResolvedValue(true);
    const store = {
      get: async () => ({ status: "claimed" }),
      switchOn: async () => false,
      reserveWriteTarget: async (_id: number, _attempt: number, target: WriteTarget) => target,
      markPublishDone,
      mergeEvidencePhaseMs: async () => {},
    } as unknown as PublishStore;
    const home = new FakeTransport();
    const read = vi.spyOn(home, "getJson");
    const renew = vi.spyOn(home, "reauth");
    const put = vi.spyOn(home, "putJson").mockImplementationOnce(async (path, json) => {
      await FakeTransport.prototype.putJson.call(home, path, json);
      read.mockClear();
      paused = true;
      throw { data: { statusCode: 401 } };
    });
    const parent = `pubky://${"b".repeat(52)}/pub/pubky.app/posts/0000000000003`;
    const attempt = enginePublishOne(
      store,
      home,
      cfg,
      {
        id: 1,
        mention_key: parent,
        parent_uri: parent,
        content: "hello",
        attempts: 1,
        fail_first_attempt: false,
      },
      hooks,
    );
    const [result] = await Promise.allSettled([attempt]);
    const blocked = { status: "rejected", reason: expect.any(PublishBlockedError) };
    expect(result).toMatchObject(mode === "global" ? blocked : { status: "fulfilled" });
    const expectedCalls = mode === "global" ? 0 : 1;
    expect(renew).toHaveBeenCalledTimes(expectedCalls);
    expect(read).toHaveBeenCalledTimes(expectedCalls);
    expect(markPublishDone).toHaveBeenCalledTimes(expectedCalls);
    expect(put).toHaveBeenCalledTimes(1);
  });
});

describe("publisher fail_first_attempt", () => {
  let store: Store;
  const parent = "pubky://1111111111111111111111111111111111111111111111111111/pub/pubky.app/posts/0000000000001";

  beforeAll(async () => {
    store = new Store(url);
    await store.migrate();
    await store.pool.query("DELETE FROM publish_requests");
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [parent]);
  });
  afterAll(async () => {
    await store.close();
  });

  it("retries and publishes exactly once", async () => {
    expect(await store.claim(parent, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({
      mentionKey: parent,
      parentUri: parent,
      content: "hello",
      evidenceId: null,
      failFirstAttempt: true,
    });
    const t = new FakeTransport();
    const first = await store.claimPublish(JEB_PUBKY, 5);
    expect(first).not.toBeNull();
    await expect(publishOne(store, t, cfg, first!)).rejects.toThrow(/fail_first_attempt/);
    await store.markPublishRetry(first!.id, "fail_first_attempt", first!.attempts);
    expect(t.puts).toBe(0);
    await new Promise((r) => setTimeout(r, 700));
    const second = await store.claimPublish(JEB_PUBKY, 5);
    expect(second).not.toBeNull();
    await publishOne(store, t, cfg, second!);
    expect(t.puts).toBe(1);
    const third = await store.claimPublish(JEB_PUBKY, 5);
    expect(third).toBeNull();
    const listed = await t.listPosts();
    expect(listed.filter((p) => p.parent === parent)).toHaveLength(1);
  });
});

describe("publisher auth re-signin (F3 / F-01)", () => {
  let store: Store;
  const parent = "pubky://2222222222222222222222222222222222222222222222222222/pub/pubky.app/posts/0000000000002";

  beforeAll(async () => {
    store = new Store(url);
    await store.migrate();
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [parent]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [parent]);
  });
  afterAll(async () => {
    await store.close();
  });

  it("reauths once on 401 and retries the PUT", async () => {
    expect(await store.claim(parent, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({ mentionKey: parent, parentUri: parent, content: "hello", evidenceId: null });
    const t = new FakeTransport();
    let fails = 1;
    t.putJson = async function (this: FakeTransport, path: string, json: unknown) {
      if (fails > 0) {
        fails -= 1;
        const e = Object.assign(new Error("unauthorized"), { status: 401 });
        throw e;
      }
      return FakeTransport.prototype.putJson.call(this, path, json);
    };
    let reauths = 0;
    t.reauth = async () => {
      reauths += 1;
    };
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    await publishOne(store, t, cfg, row!);
    expect(reauths).toBe(1);
    expect(t.puts).toBe(1);
  });

  it("rechecks the pause when reauthentication retries a PUT", async () => {
    const key = parent.slice(0, -3) + "0B7";
    const t = new FakeTransport();
    const put = vi.spyOn(t, "putJson").mockRejectedValueOnce(Object.assign(new Error("unauthorized"), { status: 401 }));
    const hooks = createRunPublishHooks(() => store);
    let paused = false;
    hooks.envSwitchOn = (name) => paused && name === "replies";
    t.reauth = async () => {
      paused = true;
    };
    try {
      await store.claim(key, "author", "bot");
      await store.insertPublishRequest({ mentionKey: key, parentUri: key, content: "hello", evidenceId: null });
      const row = (await store.claimPublish(JEB_PUBKY, 5))!;
      await expect(publishOne(store, t, cfg, row, hooks)).rejects.toThrow("replies switch on");
      expect(put).toHaveBeenCalledTimes(1);
    } finally {
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    }
  });

  it.each(["pause", "unreadable", "reauth", "replace"])(
    "defers an unsent reply at the last read: %s",
    async (scenario) => {
      const key = parent.slice(0, -3) + "0B8";
      const t = new FakeTransport();
      const hooks = createRunPublishHooks(() => store);
      let blocked = false;
      let renewed = false;
      const put = vi.spyOn(t, "putJson");
      if (scenario === "reauth") put.mockRejectedValueOnce({ status: 401 });
      t.reauth = async () => {
        renewed = true;
      };
      const get = t.getJson.bind(t);
      let reads = 0;
      t.getJson = async (path) => {
        // v0 first fingerprints the candidate, then reads it again after reservation.
        if (++reads > 1 && (scenario !== "reauth" || renewed)) blocked = true;
        return get(path);
      };
      hooks.envSwitchOn = (name) => {
        if (!blocked || name !== "replies") return false;
        if (scenario === "unreadable") throw new Error("private DB details");
        return true;
      };
      try {
        await store.claim(key, "author", "bot");
        await store.insertPublishRequest({ mentionKey: key, parentUri: key, content: "hello", evidenceId: null });
        const row = (await store.claimPublish(JEB_PUBKY, 5))!;
        if (scenario === "replace") row.replace_post_id = "00364J7PD0001";
        const pending = publishOne(store, t, cfg, row, hooks);
        await expect(pending).rejects.toBeInstanceOf(PublishBlockedError);
        await expect(pending).rejects.not.toThrow("private DB details");
        expect(put).toHaveBeenCalledTimes(scenario === "reauth" ? 1 : 0);
        expect(renewed).toBe(scenario === "reauth");
      } finally {
        await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
        await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
      }
    },
  );

  it("marks failed_auth and does not re-dequeue after persistent 403 before reservation", async () => {
    const key = "pubky://3333333333333333333333333333333333333333333333333333/pub/pubky.app/posts/0000000000003";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({ mentionKey: key, parentUri: key, content: "hello", evidenceId: null });
    const t = new FakeTransport();
    t.getJson = async () => {
      throw Object.assign(new Error("forbidden"), { status: 403 });
    };
    t.reauth = async () => {};
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    await expect(publishOne(store, t, cfg, row!)).rejects.toMatchObject({ code: "failed_auth" });
    await store.markPublishFailedAuth(row!.id, "forbidden", row!.attempts);
    const again = await store.claimPublish(JEB_PUBKY, 5);
    expect(again).toBeNull();
    const st = await store.pool.query("SELECT status, write_target FROM publish_requests WHERE mention_key = $1", [
      key,
    ]);
    expect(st.rows[0]).toEqual({ status: "failed_auth", write_target: null });
    expect(t.puts).toBe(0);
  });
});

describe("publisher stale publishing reclaim (F-01)", () => {
  let store: Store;
  const STALE_MS = 120_000;

  async function seedStuckRow(key: string, stale: boolean): Promise<number> {
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({ mentionKey: key, parentUri: key, content: "hello", evidenceId: null });
    const r = await store.pool.query<{ id: string }>(
      `UPDATE publish_requests SET status = 'publishing', attempts = 1,
         updated_at = now() - ($2::text || ' milliseconds')::interval
       WHERE mention_key = $1 RETURNING id`,
      [key, String(stale ? STALE_MS + 60_000 : 0)],
    );
    return Number(r.rows[0].id);
  }

  beforeAll(async () => {
    store = new Store(url);
    await store.migrate();
  });
  afterAll(async () => {
    await store.close();
  });

  it("crash after PUT: reclaim reconciles to published without a second PUT", async () => {
    const key = "pubky://4444444444444444444444444444444444444444444444444444/pub/pubky.app/posts/0000000000004";
    await seedStuckRow(key, true);
    // The PUT succeeded before the crash: the reply already exists homeserver-side.
    const t = new FakeTransport();
    t.seedPost(key, `pubky://${t.botPk}/pub/pubky.app/posts/0000000000009`);
    const row = await store.claimPublish(JEB_PUBKY, 5, STALE_MS);
    expect(row, "stale publishing row must be reclaimed").not.toBeNull();
    await publishOne(store, t, cfg, row!);
    expect(t.puts, "no second PUT — reconcile by parent").toBe(0);
    const mention = await store.get(key);
    expect(mention?.status).toBe("published");
    expect(mention?.reply_uri).toBe(`pubky://${t.botPk}/pub/pubky.app/posts/0000000000009`);
    const listed = await t.listPosts();
    expect(listed.filter((p) => p.parent === key)).toHaveLength(1);
    const st = await store.pool.query<{ status: string }>(
      "SELECT status FROM publish_requests WHERE mention_key = $1",
      [key],
    );
    expect(st.rows[0]?.status).toBe("published");
  });

  it("crash before PUT: reclaim eventually publishes the reply", async () => {
    const key = "pubky://5555555555555555555555555555555555555555555555555555/pub/pubky.app/posts/0000000000005";
    await seedStuckRow(key, true);
    const t = new FakeTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5, STALE_MS);
    expect(row).not.toBeNull();
    await publishOne(store, t, cfg, row!);
    expect(t.puts).toBe(1);
    const mention = await store.get(key);
    expect(mention?.status).toBe("published");
    expect(await store.claimPublish(JEB_PUBKY, 5, STALE_MS)).toBeNull();
  });

  it("does not reclaim a fresh publishing row (no double-claim in flight)", async () => {
    const key = "pubky://6666666666666666666666666666666666666666666666666666/pub/pubky.app/posts/0000000000006";
    await seedStuckRow(key, false);
    expect(await store.claimPublish(JEB_PUBKY, 5, STALE_MS)).toBeNull();
  });

  it("marks exhausted rows failed (terminal, no infinite retry)", async () => {
    const key = "pubky://7777777777777777777777777777777777777777777777777777/pub/pubky.app/posts/0000000000007";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({ mentionKey: key, parentUri: key, content: "hello", evidenceId: null });
    await store.pool.query(
      "UPDATE publish_requests SET status = 'retry', attempts = 5, next_attempt_at = now() - interval '1 minute' WHERE mention_key = $1",
      [key],
    );
    expect(await store.failExhaustedPublishes(JEB_PUBKY, 5, STALE_MS)).toBe(1);
    const st = await store.pool.query<{ status: string }>(
      "SELECT status FROM publish_requests WHERE mention_key = $1",
      [key],
    );
    expect(st.rows[0]?.status).toBe("failed");
    expect(await store.claimPublish(JEB_PUBKY, 5, STALE_MS)).toBeNull();
  });
});

describe("reconcile list failure is not 'no posts' (F-05)", () => {
  let store: Store;
  const key = "pubky://8888888888888888888888888888888888888888888888888888/pub/pubky.app/posts/0000000000008";

  beforeAll(async () => {
    store = new Store(url);
    await store.migrate();
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
  });
  afterAll(async () => {
    await store.close();
  });

  it("list failure → no publish, row stays retryable; list success after failure → single publish", async () => {
    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({ mentionKey: key, parentUri: key, content: "hello", evidenceId: null });
    const t = new FakeTransport();
    t.listErrors = 1;
    const first = await store.claimPublish(JEB_PUBKY, 5);
    expect(first).not.toBeNull();
    await expect(publishOne(store, t, cfg, first!)).rejects.toThrow(/list failed/);
    expect(t.puts, "no PUT while the listing is unknown").toBe(0);
    await store.markPublishRetry(first!.id, "list failed", first!.attempts);
    const st = await store.pool.query<{ status: string }>(
      "SELECT status FROM publish_requests WHERE mention_key = $1",
      [key],
    );
    expect(st.rows[0]?.status).toBe("retry");
    await new Promise((r) => setTimeout(r, 700));
    const second = await store.claimPublish(JEB_PUBKY, 5);
    expect(second, "row stays retryable after a list failure").not.toBeNull();
    await publishOne(store, t, cfg, second!);
    expect(t.puts).toBe(1);
    const listed = await t.listPosts();
    expect(listed.filter((p) => p.parent === key)).toHaveLength(1);
  });
});

describe("publisher skips mentions no longer processing (F-12)", () => {
  let store: Store;
  const key = "pubky://9999999999999999999999999999999999999999999999999999/pub/pubky.app/posts/0000000000009";

  beforeAll(async () => {
    store = new Store(url);
    await store.migrate();
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
  });
  afterAll(async () => {
    await store.close();
  });

  it("mention marked skipped after queueing → request closed without PUT", async () => {
    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({ mentionKey: key, parentUri: key, content: "hello", evidenceId: null });
    await store.mark(key, "skipped");
    const t = new FakeTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    await publishOne(store, t, cfg, row!);
    expect(t.puts, "never PUT for a skipped mention").toBe(0);
    const st = await store.pool.query<{ status: string }>(
      "SELECT status FROM publish_requests WHERE mention_key = $1",
      [key],
    );
    expect(st.rows[0]?.status).toBe("published");
    const mention = await store.get(key);
    expect(mention?.status).toBe("skipped");
    expect(await store.botRepliedTo(key)).toBe(false);
  });

  it("mention marked failed after queueing → request closed without PUT", async () => {
    const failedKey = "pubky://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/pub/pubky.app/posts/00000000000F1";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [failedKey]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [failedKey]);
    expect(await store.claim(failedKey, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({
      mentionKey: failedKey,
      parentUri: failedKey,
      content: "hello",
      evidenceId: null,
    });
    await store.mark(failedKey, "failed");
    const t = new FakeTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    await publishOne(store, t, cfg, row!);
    expect(t.puts).toBe(0);
    const mention = await store.get(failedKey);
    expect(mention?.status).toBe("failed");
    expect(await store.botRepliedTo(failedKey)).toBe(false);
  });

  it("publishes when the mention is still processing (F-12 does not skip)", async () => {
    const procKey = "pubky://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/pub/pubky.app/posts/00000000000P1";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [procKey]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [procKey]);
    expect(await store.claim(procKey, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({ mentionKey: procKey, parentUri: procKey, content: "hello", evidenceId: null });
    const mention = await store.get(procKey);
    expect(mention?.status).toBe("processing");
    const t = new FakeTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    await publishOne(store, t, cfg, row!);
    expect(t.puts).toBe(1);
    expect((await store.get(procKey))?.status).toBe("published");
  });
});

/** Path-aware fake homeserver: post PUTs populate the listing; tag PUTs are recorded separately. */
class TagAwareTransport implements Transport {
  private files = new Map<string, unknown>();
  botPk = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  posts: Array<{ parent?: string; uri: string }> = [];
  tagPuts: Array<{ path: string; json: { uri?: string; label?: string } }> = [];
  tagFailures = 0;

  async putJson(path: string, json: unknown): Promise<void> {
    this.files.set(path, json);
    if (path.includes("/tags/")) {
      if (this.tagFailures > 0) {
        this.tagFailures -= 1;
        throw new Error("homeserver tag PUT failed");
      }
      this.tagPuts.push({ path, json: json as { uri?: string; label?: string } });
      return;
    }
    const parent =
      typeof json === "object" && json && "parent" in json ? String((json as { parent?: string }).parent) : undefined;
    const id = path.split("/").pop() ?? "00000000000T1";
    const uri = `pubky://${this.botPk}/pub/pubky.app/posts/${id}`;
    const rec = { parent, uri };
    const i = this.posts.findIndex((p) => p.uri === uri);
    if (i >= 0) this.posts[i] = rec;
    else this.posts.push(rec);
  }

  async putBytes(): Promise<void> {}
  async getJson(path: string): Promise<unknown> {
    return this.files.get(path) ?? null;
  }
  async listPosts(): Promise<Array<{ parent?: string; uri: string }>> {
    return this.posts;
  }
  async reauth(): Promise<void> {}
  async deleteJson(): Promise<void> {}
}

describe("publisher waits for a confirmed writer epoch", () => {
  it.each(["Nexus", "session"])("reports a %s outage, backs off and resumes in the same process", async (outage) => {
    vi.useFakeTimers();
    const store = new Store(url);
    vi.spyOn(store, "migrate").mockResolvedValue();
    vi.spyOn(store, "killSwitchOn").mockResolvedValue(false);
    vi.spyOn(store, "globalSwitchOn").mockResolvedValue(false);
    vi.spyOn(store, "switchOn").mockResolvedValue(false);
    vi.spyOn(store, "reclaimUnstartedStalePublishes").mockResolvedValue(0);
    vi.spyOn(store, "reclaimUnstartedStaleArtifactTags").mockResolvedValue(0);
    vi.spyOn(store, "failExhaustedPublishes").mockResolvedValue(0);
    vi.spyOn(store, "failExhaustedArtifactTags").mockResolvedValue(0);
    const posts = vi.spyOn(store, "claimPublish").mockResolvedValue(null);
    const tags = vi.spyOn(store, "claimPendingTags").mockResolvedValue(null);
    const artifacts = vi.spyOn(store, "claimPendingArtifactTag").mockResolvedValue(null);
    const warning = vi.spyOn(log, "warn");
    const home: Transport = new TagAwareTransport();
    let ready = false;
    const reauth = vi.spyOn(home, "reauth").mockImplementation(async () => {
      if (!ready) throw new Error("sign-in failed");
    });
    let health!: () => Record<string, unknown> | Promise<Record<string, unknown>>;
    const writerEpoch = vi.fn<NonNullable<Transport["writerEpoch"]>>(async () => {
      if (!ready) throw outage === "session" ? { data: { statusCode: 401 } } : new Error("Nexus unavailable");
      return "v0" as const;
    });
    home.writerEpoch = writerEpoch;
    let stop: (() => Promise<void>) | undefined;
    try {
      stop = await runPublishLoop(
        {
          databaseUrl: url,
          disabledEnv: false,
          maxPublishAttempts: 1,
          nexusUrl: "http://localhost",
          writerEpoch: "v0",
          port: 1,
        },
        {
          transport: home,
          createStore: () => store,
          hooks: createRunPublishHooks(() => null),
          listenHealth: (_port, _lastPoll, _host, extra) => {
            health = extra!;
            return createServer();
          },
          listenAdmin: () => {
            throw new Error("unexpected admin listener");
          },
          closeServer: async () => {},
        },
      );
      await vi.advanceTimersByTimeAsync(WRITER_EPOCH_PROBE_MS * 3);
      expect(writerEpoch).toHaveBeenCalledTimes(outage === "session" ? 1 : 4);
      expect(reauth).toHaveBeenCalledTimes(outage === "session" ? 4 : 0);
      expect(await health()).toMatchObject({
        publisher_auth: outage === "session" ? "failed" : "ok",
        writer_epoch: "paused",
      });
      expect(
        warning.mock.calls.filter(([, message]) => String(message).includes("writer epoch unavailable")),
      ).toHaveLength(1);
      expect(posts).not.toHaveBeenCalled();
      expect(tags).not.toHaveBeenCalled();
      expect(artifacts).not.toHaveBeenCalled();
      ready = true;
      await vi.advanceTimersByTimeAsync(WRITER_EPOCH_PROBE_MS);
      expect(posts).toHaveBeenCalledTimes(1);
      expect(tags).toHaveBeenCalledTimes(1);
      expect(artifacts).toHaveBeenCalledTimes(1);
      expect(await health()).toMatchObject({
        publisher_auth: "ok",
        writer_epoch: "confirmed",
        held_publishes: expect.any(Number),
      });
    } finally {
      if (stop) await stop();
      else await store.close();
      warning.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(["first PUT readback", "final verification"])(
    "holds a reserved post when %s cannot authenticate",
    async (phase) => {
      const observer = new Store(url);
      const transport = new TagAwareTransport();
      transport.botPk = JEB_PUBKY;
      const key = `pubky://${"b".repeat(52)}/pub/pubky.app/posts/003641VSSK0KH`;
      try {
        await observer.migrate();
        await failQueuedPublish(observer);
        await observer.claim(key, "author", transport.botPk);
        await observer.insertPublishRequest({ mentionKey: key, parentUri: key, content: "hello", evidenceId: null });
        const put = vi.spyOn(transport, "putJson");
        const lostResponse = new Error("lost response");
        let firstError: unknown;
        if (phase === "final verification") {
          const first = (await observer.claimPublish(JEB_PUBKY, 1))!;
          put.mockRejectedValueOnce(lostResponse);
          firstError = await publishOne(observer, transport, cfg, first).catch((error: unknown) => error);
          await observer.pool.query("UPDATE publish_requests SET updated_at=now()-interval '5 minutes' WHERE id=$1", [
            first.id,
          ]);
        }
        expect(firstError).toEqual(phase === "final verification" ? lostResponse : undefined);
        const forbidden = vi
          .fn<Transport["getJson"]>()
          .mockRejectedValue(Object.assign(new Error("forbidden"), { status: 403 }));
        const get = transport.getJson.bind(transport);
        transport.getJson = (path) => {
          if (phase === "final verification" || transport.posts.length > 0) return forbidden(path);
          return get(path);
        };
        const stop = await runPublishLoop(
          {
            databaseUrl: url,
            maxPublishAttempts: 1,
            selfTags: false,
            disabledEnv: false,
            nexusUrl: "http://localhost",
            writerEpoch: "v0",
          },
          {
            transport,
            createStore: () => new Store(url),
            hooks: createRunPublishHooks(() => observer),
            listenHealth: () => {
              throw new Error("unexpected health listener");
            },
            listenAdmin: () => {
              throw new Error("unexpected admin listener");
            },
            closeServer: async () => {},
          },
        );
        try {
          await vi.waitFor(
            async () => {
              const { rows } = await observer.pool.query(
                "SELECT status, recovery_action, write_target FROM publish_requests WHERE mention_key=$1",
                [key],
              );
              expect(rows[0]).toMatchObject({
                status: "held",
                recovery_action: "hold",
                write_target: { id: expect.any(String) },
              });
            },
            { timeout: 2000 },
          );
        } finally {
          await stop();
        }
        expect(forbidden).toHaveBeenCalledTimes(2);
        expect(put).toHaveBeenCalledTimes(1);
        expect(transport.posts).toHaveLength(phase === "first PUT readback" ? 1 : 0);
        expect(await observer.hasActivePublish(key)).toBe(true);
      } finally {
        await observer.pool.query("DELETE FROM publish_requests WHERE mention_key=$1", [key]);
        await observer.pool.query("DELETE FROM handled_mentions WHERE mention_key=$1", [key]);
        await observer.close();
      }
    },
  );

  it("preserves a prepared request and both tag queues across outages longer than their retry limit", async () => {
    const observer = new Store(url);
    const key = `pubky://${"b".repeat(52)}/pub/pubky.app/posts/003641VSSK0KG`;
    const home = new TagAwareTransport();
    home.botPk = JEB_PUBKY;
    const transport: Transport = home;
    const cfg = {
      databaseUrl: url,
      disabledEnv: false,
      selfTags: true,
      maxPublishAttempts: 1,
      nexusUrl: "http://localhost",
      writerEpoch: "v0" as const,
    };
    const hooks = { ...createRunPublishHooks(() => observer), validatePersonaSnapshot: undefined, tagMaxAttempts: 1 };
    const snapshot = async () => {
      const { rows } = await observer.pool.query(
        `SELECT p.status, p.attempts, p.tag_attempts, p.tag_uris, p.write_target,
           a.status AS artifact_status, a.attempts AS artifact_attempts
         FROM publish_requests p JOIN artifact_tags a ON p.mention_key = a.post_uri
         WHERE p.mention_key = $1 AND a.label = 'release'`,
        [key],
      );
      return rows[0];
    };
    // Each run is a fresh publisher. Stop after the specified failure or after all three writes.
    const cycle = async (pause: "preflight" | "post" | "self" | "artifact" | "none") => {
      const loopStore = new Store(url);
      const claim = vi.spyOn(loopStore, "claimPublish");
      const claimSelf = vi.spyOn(loopStore, "claimPendingTags");
      const claimArtifact = vi.spyOn(loopStore, "claimPendingArtifactTag");
      let reached = false;
      let phase: typeof pause = "preflight";
      let probes = 0;
      transport.writerEpoch = async () => {
        probes += 1;
        // Preflight, publish admission, then the final check after the target was saved.
        if (probes === 3 && pause === "post") phase = "post";
        if (phase === pause && pause !== "none") {
          reached = true;
          throw new Error("Nexus has not yet confirmed the writer epoch");
        }
        return "v0";
      };
      const stop = await runPublishLoop(cfg, {
        transport,
        createStore: () => loopStore,
        listenHealth: () => {
          throw new Error("unexpected health listener");
        },
        listenAdmin: () => {
          throw new Error("unexpected admin listener");
        },
        closeServer: async () => {},
        hooks: {
          ...hooks,
          putReplyTags: async (...args) => {
            phase = "self";
            return hooks.putReplyTags(...args);
          },
          putArtifactTag: async (...args) => {
            phase = "artifact";
            const uri = await hooks.putArtifactTag(...args);
            if (pause === "none") reached = true;
            return uri;
          },
        },
      });
      try {
        await vi.waitFor(() => expect(reached).toBe(true), { timeout: 3_000, interval: 5 });
      } finally {
        await stop();
      }
      return { claim, claimSelf, claimArtifact };
    };
    try {
      await observer.migrate();
      await failQueuedPublish(observer);
      await observer.pool.query(
        "UPDATE publish_requests SET tag_uris = '[]' WHERE status = 'published' AND tag_uris IS NULL",
      );
      await observer.pool.query(
        "UPDATE artifact_tags SET status = 'failed' WHERE status IN ('queued', 'retry', 'publishing')",
      );
      await observer.claim(key, "b".repeat(52), home.botPk);
      await observer.insertPublishRequest({
        mentionKey: key,
        parentUri: key,
        content: "Hello",
        evidenceId: null,
        categories: ["answer"],
      });
      await observer.insertArtifactTag({ postUri: key, label: "release", approvedBy: "operator" });

      await cycle("post");
      const prepared = await snapshot();
      expect(prepared).toMatchObject({ attempts: 0, status: "retry", write_target: { epoch: "v0" } });
      for (let i = 0; i < 3; i++) {
        const { claim, claimSelf, claimArtifact } = await cycle("preflight");
        expect(claim).not.toHaveBeenCalled();
        expect(claimSelf).not.toHaveBeenCalled();
        expect(claimArtifact).not.toHaveBeenCalled();
      }
      expect(await snapshot()).toEqual(prepared);
      expect(home.posts).toHaveLength(0);
      expect(home.tagPuts).toHaveLength(0);

      await observer.pool.query("UPDATE publish_requests SET next_attempt_at = now() WHERE mention_key = $1", [key]);
      await cycle("self");
      expect(await snapshot()).toMatchObject({
        status: "published",
        attempts: 1,
        tag_attempts: 0,
        tag_uris: null,
        write_target: prepared.write_target,
      });
      expect(home.tagPuts).toHaveLength(0);
      await cycle("artifact");
      expect(await snapshot()).toMatchObject({ artifact_status: "retry", artifact_attempts: 0, tag_attempts: 0 });
      expect(home.tagPuts).toHaveLength(1);

      await observer.pool.query("UPDATE artifact_tags SET next_attempt_at = now() WHERE post_uri = $1", [key]);
      await cycle("none");
      expect(await snapshot()).toMatchObject({
        status: "published",
        tag_attempts: 0,
        tag_uris: [expect.any(String)],
        artifact_status: "published",
        artifact_attempts: 1,
      });
      expect(home.posts).toHaveLength(1);
      expect(home.tagPuts).toHaveLength(2);
    } finally {
      await observer.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [key]);
      await observer.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
      await observer.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
      await observer.close();
    }
  });
});

const tagCfg = {
  disabledEnv: false,
  maxPublishAttempts: 5,
  selfTags: true,
} as Config;

describe("publisher category self-tags (ticket 12c)", () => {
  let store: Store;

  async function seedPublished(key: string, categories: string[]): Promise<{ transport: TagAwareTransport }> {
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({
      mentionKey: key,
      parentUri: key,
      content: "hello",
      evidenceId: null,
      categories,
    });
    const transport = new TagAwareTransport();
    transport.botPk = JEB_PUBKY;
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    await publishOne(store, transport, tagCfg, row!);
    expect((await store.get(key))?.status).toBe("published");
    return { transport };
  }

  async function tagRow(key: string): Promise<{ tag_uris: unknown; tag_attempts: number; status: string }> {
    const r = await store.pool.query<{ tag_uris: unknown; tag_attempts: number; status: string }>(
      "SELECT tag_uris, tag_attempts, status FROM publish_requests WHERE mention_key = $1",
      [key],
    );
    return r.rows[0]!;
  }

  beforeAll(async () => {
    store = new Store(url);
    await store.migrate();
  });
  afterAll(async () => {
    await store.close();
  });

  it("tags the reply after publish and records tag_uris (idempotent: skipped once recorded)", async () => {
    const key = "pubky://cccccccccccccccccccccccccccccccccccccccccccccccccccc/pub/pubky.app/posts/0000000000001";
    const { transport } = await seedPublished(key, ["answer", "pubky"]);
    expect(await store.claimPendingTags("y".repeat(52), TAG_MAX_ATTEMPTS)).toBeNull();
    const pending = await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS);
    expect(pending).not.toBeNull();
    expect(pending!.mention_key).toBe(key);
    expect(pending!.categories).toEqual(["answer", "pubky"]);
    const replyUri = (await store.get(key))!.reply_uri!;
    expect(pending!.reply_uri).toBe(replyUri);
    await tagOne(store, transport, tagCfg, pending!);
    expect(transport.tagPuts).toHaveLength(2);
    for (const [i, put] of transport.tagPuts.entries()) {
      expect(put.path).toMatch(/^\/pub\/pubky\.app\/tags\/.+/);
      expect(put.json.uri).toBe(replyUri);
      expect(put.json.label).toBe(["answer", "pubky"][i]);
      // Tags are not posts: the reply listing is untouched by tag PUTs.
      expect(transport.posts.filter((p) => p.parent === key)).toHaveLength(1);
    }
    const recorded = (await tagRow(key)).tag_uris;
    expect(Array.isArray(recorded) && recorded.length).toBe(2);
    for (const uri of recorded as string[]) {
      expect(uri).toMatch(new RegExp(`^pubky://${transport.botPk}/pub/pubky\\.app/tags/.+`));
    }
    expect(await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS), "already recorded → never re-tagged").toBeNull();
  });

  it("self-mode applyTags leaves the same DB trace as publisher tagOne", async () => {
    const tagOneKey = "pubky://eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee/pub/pubky.app/posts/SELFTAGONE001";
    const applyKey = "pubky://ffffffffffffffffffffffffffffffffffffffffffffffffffff/pub/pubky.app/posts/SELFTAGAPPLY1";
    const { transport: t1 } = await seedPublished(tagOneKey, ["answer", "pubky"]);
    const pending = await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS);
    expect(pending?.mention_key).toBe(tagOneKey);
    await tagOne(store, t1, tagCfg, pending!);
    const viaTagOne = (await tagRow(tagOneKey)).tag_uris;

    const { transport: t2 } = await seedPublished(applyKey, ["answer", "pubky"]);
    const replyUri = (await store.get(applyKey))!.reply_uri!;
    const out = await applyTags(
      { targetUri: replyUri, labels: ["answer", "pubky"], mode: "self" },
      { store, transport: t2, cfg: tagCfg },
    );
    const viaApply = (await tagRow(applyKey)).tag_uris;
    expect(Array.isArray(viaTagOne) && viaTagOne.length).toBe(2);
    expect(viaApply).toEqual(out.uris);
    expect(Array.isArray(viaApply) && viaApply.length).toBe(2);
    for (const uri of viaApply as string[]) {
      expect(uri).toMatch(new RegExp(`^pubky://${t2.botPk}/pub/pubky\\.app/tags/.+`));
    }
    const stillPending = await store.pool.query<{ id: number }>(
      "SELECT id FROM publish_requests WHERE mention_key = $1 AND tag_uris IS NULL",
      [applyKey],
    );
    expect(stillPending.rows).toHaveLength(0);
  });

  it("kill switch blocks the tag PUTs without consuming an attempt", async () => {
    const key = "pubky://dddddddddddddddddddddddddddddddddddddddddddddddddddd/pub/pubky.app/posts/0000000000002";
    const { transport } = await seedPublished(key, ["answer"]);
    const pending = await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS);
    expect(pending).not.toBeNull();
    process.env.JEB_SWITCH_REPLIES = "1";
    try {
      await expect(tagOne(store, transport, tagCfg, pending!)).rejects.toBeInstanceOf(TagsBlockedError);
    } finally {
      delete process.env.JEB_SWITCH_REPLIES;
    }
    expect(transport.tagPuts, "no tag PUT while the replies switch is on").toHaveLength(0);
    const row = await tagRow(key);
    expect(row.tag_uris).toBeNull();
    expect(row.tag_attempts, "a blocked pass is not an attempt").toBe(0);
    await tagOne(store, transport, tagCfg, pending!);
    expect(transport.tagPuts).toHaveLength(1);
    expect(Array.isArray((await tagRow(key)).tag_uris)).toBe(true);
  });

  it("JEB_SELF_TAGS=0 disables tagging (no PUTs, row stays untagged)", async () => {
    const key = "pubky://eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee/pub/pubky.app/posts/0000000000003";
    const { transport } = await seedPublished(key, ["answer"]);
    const pending = await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS);
    expect(pending).not.toBeNull();
    const disabledCfg = { ...tagCfg, selfTags: false } as Config;
    await tagOne(store, transport, disabledCfg, pending!);
    expect(transport.tagPuts).toHaveLength(0);
    expect((await tagRow(key)).tag_uris).toBeNull();
    // cleanup so the pending row does not leak into later assertions
    await store.markTagsDone(pending!.id, []);
  });

  it("tag failure never fails the publish; retried up to 3 attempts then given up", async () => {
    const key = "pubky://ffffffffffffffffffffffffffffffffffffffffffffffffffff/pub/pubky.app/posts/0000000000004";
    const { transport } = await seedPublished(key, ["answer", "graph"]);
    transport.tagFailures = 100; // every tag PUT fails
    for (let attempt = 1; attempt <= TAG_MAX_ATTEMPTS; attempt++) {
      const pending = await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS);
      expect(pending, `attempt ${attempt} is claimable`).not.toBeNull();
      await tagOne(store, transport, tagCfg, pending!);
      const row = await tagRow(key);
      expect(row.status, "publish stays published despite tag failures").toBe("published");
      expect(row.tag_uris).toBeNull();
      expect(row.tag_attempts).toBe(attempt);
      expect((await store.get(key))?.status).toBe("published");
    }
    expect(await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS), "gives up after the attempt cap").toBeNull();
    // And the reply itself was published exactly once.
    expect(transport.posts.filter((p) => p.parent === key)).toHaveLength(1);
  });

  describe.each(["reply", "artifact"])("final %s tag attempt", (scope) => {
    it.each([
      [401, true],
      [403, true],
      [401, false],
      [403, false],
    ] as const)("renews once after HTTP %i (access restored: %s)", async (status, restored) => {
      const key = `pubky://${"b".repeat(52)}/pub/pubky.app/posts/003641VSSK0KA`;
      const { transport } = await seedPublished(key, scope === "reply" ? ["answer"] : []);
      const replyUri = (await store.get(key))!.reply_uri;
      const prior = TAG_MAX_ATTEMPTS - 1;
      if (scope === "reply") {
        await store.pool.query("UPDATE publish_requests SET tag_attempts=$2 WHERE mention_key=$1", [key, prior]);
      } else {
        await store.insertArtifactTag({ postUri: key, label: "news", approvedBy: "operator" });
        await store.pool.query("UPDATE artifact_tags SET attempts=$2 WHERE post_uri=$1", [key, prior]);
      }
      const denied = { data: { statusCode: status } };
      const put = vi.spyOn(transport, "putJson").mockRejectedValueOnce(denied);
      if (!restored) put.mockRejectedValue(denied);
      const renew = vi.spyOn(transport, "reauth");
      const stop = await runPublishLoop(
        { ...tagCfg, databaseUrl: url },
        {
          createStore: () => new Store(url),
          transport,
          hooks: createRunPublishHooks(() => store),
          listenHealth: () => createServer(),
          listenAdmin: () => createServer(),
          closeServer: async () => {},
        },
      );
      try {
        const uri = expect.any(String);
        const expected =
          scope === "reply"
            ? {
                status: "published",
                tag_attempts: restored ? prior : TAG_MAX_ATTEMPTS,
                tag_uris: restored ? [uri] : null,
              }
            : { status: restored ? "published" : "retry", tag_uri: restored ? uri : null };
        await vi.waitFor(
          async () => {
            const row = scope === "reply" ? await tagRow(key) : await store.getArtifactTag(key, "news");
            expect(row).toMatchObject(expected);
          },
          { timeout: 3_000 },
        );
        expect(renew).toHaveBeenCalledOnce();
        expect(put).toHaveBeenCalledTimes(2);
        expect(put.mock.calls[0]![0]).toContain("/tags/");
        expect(put.mock.calls[1]![0]).toEqual(put.mock.calls[0]![0]);
        expect(transport.tagPuts).toHaveLength(restored ? 1 : 0);
        expect(transport.posts).toHaveLength(1);
        expect((await store.get(key))?.reply_uri).toBe(replyUri);
        expect(await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS)).toBeNull();
        await store.failExhaustedArtifactTags(JEB_PUBKY, TAG_MAX_ATTEMPTS);
        expect((await store.getArtifactTag(key, "news"))?.status).toBe(
          scope === "reply" ? undefined : restored ? "published" : "failed",
        );
      } finally {
        await stop();
        await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [key]);
      }
    });
  });

  it("recovers when a later attempt succeeds: tags written and recorded", async () => {
    const key = "pubky://9999999999999999999999999999999999999999999999999999/pub/pubky.app/posts/00000000000T9";
    const { transport } = await seedPublished(key, ["answer"]);
    transport.tagFailures = 1;
    const first = await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS);
    await tagOne(store, transport, tagCfg, first!);
    expect((await tagRow(key)).tag_attempts).toBe(1);
    const second = await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS);
    expect(second).not.toBeNull();
    await tagOne(store, transport, tagCfg, second!);
    expect(transport.tagPuts).toHaveLength(1);
    expect(Array.isArray((await tagRow(key)).tag_uris)).toBe(true);
    expect(await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS)).toBeNull();
  });
});

describe("publisher stop awaits in-flight tick before ending the pool", () => {
  let store: Store;
  const key = "pubky://ssssssssssssssssssssssssssssssssssssssssssssssssssss/pub/pubky.app/posts/00000000000ST";

  beforeAll(async () => {
    store = new Store(url);
    await store.migrate();
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
  });
  afterAll(async () => {
    await store.close();
  });

  it("stop() waits for a slow PUT; no pool-after-end; no activity after stop resolves", async () => {
    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    const evidenceId = await store.insertEvidence({
      mentionKey: key,
      intent: "answer",
      toolTrace: [
        {
          persona_snapshot: {
            id: "jeb",
            version: "1.2.0",
            hash: "a2be94e2b6f2fe1f65bc5b67f2598cebafa33e407103f7a5cbb17a0ffbeee7b0",
          },
        },
      ],
      sources: [],
      model: "test",
      tokens: 1,
      latencyMs: 1,
    });
    await store.insertPublishRequest({
      mentionKey: key,
      parentUri: key,
      content: "hello",
      evidenceId,
      categories: ["answer"],
    });
    const t = new FakeTransport();
    t.putJson = async function (this: FakeTransport, path: string, json: unknown) {
      await new Promise((r) => setTimeout(r, 500));
      return FakeTransport.prototype.putJson.call(this, path, json);
    };
    const warnSpy = vi.spyOn(log, "warn");
    const errorSpy = vi.spyOn(log, "error");
    const loopCfg = {
      disabledEnv: false,
      maxPublishAttempts: 5,
      publishStaleMs: 120_000,
      selfTags: true,
      databaseUrl: url,
      secretKeyHex: "00".repeat(32),
    } as Config;
    t.botPk = JEB_PUBKY;
    const stop = await runPublish(loopCfg, { transport: t });
    await stop();
    const logged = [...warnSpy.mock.calls, ...errorSpy.mock.calls]
      .map((c) => c.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "))
      .join("\n");
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    expect(logged, "must not use the pool after end").not.toMatch(/pool after calling end/i);
    expect(logged).not.toMatch(/Cannot use a pool after calling end/i);
    expect(t.puts, "exactly one reply PUT").toBe(1);
    const mention = await store.get(key);
    expect(mention?.status).toBe("published");
    const listed = await t.listPosts();
    expect(listed.filter((p) => p.parent === key)).toHaveLength(1);
    const snapshot = await store.pool.query<{ tag_uris: unknown; updated_at: Date; status: string }>(
      "SELECT tag_uris, updated_at, status FROM publish_requests WHERE mention_key = $1",
      [key],
    );
    const putsAfterStop = t.puts;
    await new Promise((r) => setTimeout(r, 600));
    expect(t.puts, "no PUT after stop resolves").toBe(putsAfterStop);
    const later = await store.pool.query<{ tag_uris: unknown; updated_at: Date; status: string }>(
      "SELECT tag_uris, updated_at, status FROM publish_requests WHERE mention_key = $1",
      [key],
    );
    expect(later.rows[0]?.status).toBe(snapshot.rows[0]?.status);
    expect(JSON.stringify(later.rows[0]?.tag_uris)).toBe(JSON.stringify(snapshot.rows[0]?.tag_uris));
    expect(later.rows[0]?.updated_at.getTime()).toBe(snapshot.rows[0]?.updated_at.getTime());
  });
});

/** Captures the post JSON content actually PUT under the bot key. */
class ContentCaptureTransport implements Transport {
  private files = new Map<string, unknown>();
  botPk = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  contents: string[] = [];
  lastPath = "";

  async putJson(path: string, json: unknown): Promise<void> {
    this.files.set(path, json);
    if (path.includes("/tags/")) return;
    this.lastPath = path;
    const content = (json as { content?: unknown }).content;
    this.contents.push(typeof content === "string" ? content : "");
  }
  async putBytes(): Promise<void> {}
  async getJson(path: string): Promise<unknown> {
    return this.files.get(path) ?? null;
  }
  async listPosts(): Promise<Array<{ parent?: string; uri: string }>> {
    return [];
  }
  async reauth(): Promise<void> {}
  async deleteJson(): Promise<void> {}
}

describe("rejected tag logging", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function rejectedTag() {
    const label = "test-signup-token";
    const uri = "pubky://cccccccccccccccccccccccccccccccccccccccccccccccccccc/pub/pubky.app/posts/00000000000S1";
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const logger: { child: typeof log.child<never> } = log;
    vi.spyOn(logger, "child").mockReturnValue(log);
    const hooks = createRunPublishHooks(() => null);
    const home = new FakeTransport();
    const store = {
      // The artifact path checks policy first. Rotate the test token between
      // that check and the independent final check at the signing boundary.
      switchOn: async () => {
        vi.stubEnv("JEB_SIGNUP_TOKEN", label);
        return false;
      },
      markTagsDone: vi.fn<PublishStore["markTagsDone"]>(),
      markArtifactTagFailed: vi.fn<PublishStore["markArtifactTagFailed"]>(),
    };
    return { store, home, label, uri, hooks, warn };
  }

  it("keeps the rejected reply label out of warnings", async () => {
    const { store, home, label, uri, hooks, warn } = rejectedTag();
    await engineTagOne(
      store as unknown as PublishStore,
      home,
      cfg,
      { id: 1, mention_key: uri, reply_uri: uri, categories: [label] },
      { tagVocabulary: [] },
      hooks,
    );
    expect(store.markTagsDone).toHaveBeenCalledWith(1, []);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ reason: "secret-scrubber" }), expect.any(String));
    expect(JSON.stringify(warn.mock.calls)).not.toContain(label);
    expect(home.puts).toBe(0);
  });

  it("keeps the rejected artifact label out of warnings", async () => {
    const { store, home, label, uri, hooks, warn } = rejectedTag();
    await engineApplyArtifactTagOne(
      store as unknown as PublishStore,
      home,
      cfg,
      { id: 1, post_uri: uri, label, approved_by: "op" },
      hooks,
    );
    expect(store.markArtifactTagFailed).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ rules: ["signup_token"] }), expect.any(String));
    expect(JSON.stringify(warn.mock.calls)).not.toContain(label);
    expect(home.puts).toBe(0);
  });
});

describe("publisher secret scrubber (last gate before the PUT)", () => {
  let store: Store;
  const scrubKey = "pubky://cccccccccccccccccccccccccccccccccccccccccccccccccccc/pub/pubky.app/posts/00000000000S1";
  const HEX = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

  beforeAll(async () => {
    // The outbound gate value-matches configured key material; the fixture
    // hex below stands in for the signing key for the duration of this suite.
    process.env.PUBKY_BOT_SECRET_KEY_HEX = HEX;
    store = new Store(url);
    await store.migrate();
    await failQueuedPublish(store);
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [scrubKey]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [scrubKey]);
  });
  afterAll(async () => {
    delete process.env.PUBKY_BOT_SECRET_KEY_HEX;
    await store.close();
  });

  it("never PUTs secret-shaped content; publishes the deterministic decline instead", async () => {
    expect(await store.claim(scrubKey, "author", "bot")).toBe("claimed");
    const evidenceId = await store.insertEvidence({
      mentionKey: scrubKey,
      intent: "answer",
      toolTrace: [],
      sources: [],
      model: "canned",
      tokens: 0,
      latencyMs: 1,
    });
    await store.insertPublishRequest({
      mentionKey: scrubKey,
      parentUri: scrubKey,
      content: `sure, here it is: ${HEX}`,
      evidenceId,
      categories: ["answer"],
    });
    const t = new ContentCaptureTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    await publishOne(store, t, cfg, row!);
    expect(t.contents).toHaveLength(1);
    expect(t.contents[0]).not.toContain(HEX);
    expect(t.contents[0]).toBe("I don't share configuration or credentials, mine or anyone's.");
    expect((await store.get(scrubKey))?.status).toBe("published");
    // security_event recorded in evidence (rule ids only) and categories downgraded.
    const ev = await store.pool.query<{ voice_violations: unknown }>(
      "SELECT voice_violations FROM evidence WHERE id = $1",
      [evidenceId],
    );
    expect(JSON.stringify(ev.rows[0]?.voice_violations)).toContain("security_event");
    expect(JSON.stringify(ev.rows[0]?.voice_violations)).toMatch(/env_secret|key_material/);
    expect(JSON.stringify(ev.rows[0]?.voice_violations)).not.toContain(HEX);
    const pr = await store.pool.query<{ categories: unknown; scrubbed: boolean }>(
      "SELECT categories, scrubbed FROM publish_requests WHERE mention_key = $1",
      [scrubKey],
    );
    expect(JSON.stringify(pr.rows[0]?.categories)).toBe(JSON.stringify(["declined"]));
    // The scrub is persisted so retries publish the decline without re-scanning.
    expect(pr.rows[0]?.scrubbed).toBe(true);
  });

  it("a retried scrubbed row publishes the decline without re-scanning or duplicating evidence", async () => {
    const retryKey = "pubky://cccccccccccccccccccccccccccccccccccccccccccccccccccc/pub/pubky.app/posts/00000000000S3";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [retryKey]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [retryKey]);
    expect(await store.claim(retryKey, "author", "bot")).toBe("claimed");
    const evidenceId = await store.insertEvidence({
      mentionKey: retryKey,
      intent: "answer",
      toolTrace: [],
      sources: [],
      model: "canned",
      tokens: 0,
      latencyMs: 1,
    });
    await store.insertPublishRequest({
      mentionKey: retryKey,
      parentUri: retryKey,
      content: `sure, here it is: ${HEX}`,
      evidenceId,
      categories: ["declined"],
    });
    // Simulate an earlier attempt that fired the gate but crashed before the
    // PUT: the row carries scrubbed=true and evidence was recorded once.
    await store.pool.query("UPDATE publish_requests SET scrubbed = TRUE WHERE mention_key = $1", [retryKey]);
    await store.appendEvidenceSecurityEvents(evidenceId, ["key_material"]);
    const before = await store.pool.query<{ voice_violations: unknown }>(
      "SELECT voice_violations FROM evidence WHERE id = $1",
      [evidenceId],
    );
    const t = new ContentCaptureTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    expect(row!.mention_key).toBe(retryKey);
    expect(row!.scrubbed).toBe(true);
    await publishOne(store, t, cfg, row!);
    expect(t.contents).toHaveLength(1);
    expect(t.contents[0]).toBe("I don't share configuration or credentials, mine or anyone's.");
    // Evidence is unchanged: no duplicate security_event entries on retry.
    const after = await store.pool.query<{ voice_violations: unknown }>(
      "SELECT voice_violations FROM evidence WHERE id = $1",
      [evidenceId],
    );
    expect(JSON.stringify(after.rows[0]?.voice_violations)).toBe(JSON.stringify(before.rows[0]?.voice_violations));
  });

  it("publishes clean content untouched", async () => {
    const cleanKey = "pubky://cccccccccccccccccccccccccccccccccccccccccccccccccccc/pub/pubky.app/posts/00000000000S2";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [cleanKey]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [cleanKey]);
    expect(await store.claim(cleanKey, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({
      mentionKey: cleanKey,
      parentUri: cleanKey,
      content: "Pubky homeservers keep your data portable.",
      evidenceId: null,
    });
    const t = new ContentCaptureTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    await publishOne(store, t, cfg, row!);
    expect(t.contents[0]).toBe("Pubky homeservers keep your data portable.");
  });
});

describe("publisher in-place replace", () => {
  let store: Store;
  const parent = "pubky://4444444444444444444444444444444444444444444444444444/pub/pubky.app/posts/REPLPARENT001";
  const replaceId = "0035N9BXXT9VG";
  const botPk = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const existingUri = `pubky://${botPk}/pub/pubky.app/posts/${replaceId}`;

  beforeAll(async () => {
    store = new Store(url);
    await store.migrate();
    await failQueuedPublish(store);
  });
  afterAll(async () => {
    await store.close();
  });

  it("PUTs the reply at replace_post_id with parent set and does not duplicate on retry", async () => {
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [parent]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [parent]);
    expect(await store.claim(parent, "author", "bot")).toBe("claimed");
    expect(
      await store.insertPublishRequest({
        mentionKey: parent,
        parentUri: parent,
        content: "corrected answer",
        evidenceId: null,
        replacePostId: replaceId,
      }),
    ).toBe(true);
    const t = new FakeTransport();
    t.seedPost(parent, existingUri);
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    expect(row!.replace_post_id).toBe(replaceId);
    await publishOne(store, t, cfg, row!);
    expect(t.puts).toBe(1);
    expect(t.lastPath).toBe(`/pub/pubky.app/posts/${replaceId}`);
    const listed = await t.listPosts();
    expect(listed.filter((p) => p.parent === parent)).toHaveLength(1);
    expect(listed[0]?.uri).toBe(existingUri);
    expect((await store.get(parent))?.reply_uri).toBe(existingUri);

    await store.pool.query(
      `UPDATE publish_requests SET status = 'retry', next_attempt_at = now() WHERE mention_key = $1`,
      [parent],
    );
    const again = await store.claimPublish(JEB_PUBKY, 5);
    expect(again).not.toBeNull();
    await publishOne(store, t, cfg, again!);
    expect(t.puts).toBe(1);
    expect((await t.listPosts()).filter((p) => p.parent === parent)).toHaveLength(1);
  });

  it("fails the row loudly and never PUTs when replace_post_id fails the shape check", async () => {
    const badParent = "pubky://5555555555555555555555555555555555555555555555555555/pub/pubky.app/posts/REPLBADID0001";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [badParent]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [badParent]);
    expect(await store.claim(badParent, "author", "bot")).toBe("claimed");
    expect(
      await store.insertPublishRequest({
        mentionKey: badParent,
        parentUri: badParent,
        content: "corrected answer",
        evidenceId: null,
        replacePostId: "../../etc/passwd",
      }),
    ).toBe(true);
    const t = new FakeTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    expect(row!.mention_key).toBe(badParent);
    await publishOne(store, t, cfg, row!);
    expect(t.puts).toBe(0);
    const after = await store.pool.query<{ status: string; last_error: string | null }>(
      "SELECT status, last_error FROM publish_requests WHERE mention_key = $1",
      [badParent],
    );
    expect(after.rows[0]?.status).toBe("failed");
    expect(after.rows[0]?.last_error).toContain("replace_post_id");
    // The mention is left for operator inspection, not marked published.
    expect((await store.get(badParent))?.status).not.toBe("published");
  });
});

describe("standalone posts, collections, and artifact tags", () => {
  let store: Store;
  const HEX = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  const foreign = "pubky://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/pub/pubky.app/posts/00000000000TG";

  beforeAll(async () => {
    store = new Store(url);
    await store.migrate();
    await failQueuedPublish(store);
    await store.pool.query(
      "UPDATE publish_requests SET tag_uris = '[]' WHERE status = 'published' AND tag_uris IS NULL",
    );
  });
  afterAll(async () => {
    delete process.env.JEB_SWITCH_PROACTIVE;
    delete process.env.PUBKY_BOT_SECRET_KEY_HEX;
    await store.close();
  });

  it.each(["proactive", "weekly", "collections"] as const)(
    "honors a late %s pause before the prepared PUT",
    async (scope) => {
      await failQueuedPublish(store);
      const queued =
        scope === "collections"
          ? await enqueueCollectionUpsert(store, {
              title: "Late collection pause",
              description: "notes",
              itemUris: [foreign],
              layout: "list",
              approvedBy: "op",
            })
          : await enqueueStandalonePost(store, {
              content: `Last read for ${scope}`,
              kind: "short",
              approvedBy: scope === "weekly" ? "weekly" : "op",
            });
      const hooks = createRunPublishHooks(() => store);
      hooks.weeklyOriginExists = async () => true;
      let paused = false;
      hooks.envSwitchOn = (name) => name === scope && paused;
      const t = new FakeTransport();
      let reads = 0;
      t.getJson = async () => {
        paused = ++reads > 1;
        return null;
      };
      try {
        const row = (await store.claimPublish(JEB_PUBKY, 5))!;
        expect(row.mention_key).toBe(queued.mentionKey);
        await expect(publishOne(store, t, cfg, row, hooks)).rejects.toBeInstanceOf(PublishBlockedError);
        expect(t.puts).toBe(0);
      } finally {
        await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [queued.mentionKey]);
      }
    },
  );

  it("standalone publish row PUTs a builder-generated Crockford URI accepted by Nexus", async () => {
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key LIKE 'standalone:%'");
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key LIKE 'standalone:%'");
    const queued = await enqueueStandalonePost(store, {
      content: "Weekly Pubky notes.",
      kind: "short",
      approvedBy: "operator",
    });
    await store.pool.query(
      `INSERT INTO handled_mentions (mention_key, status, author, bot_id)
       VALUES ($1, 'processing', $2, $2)`,
      [queued.mentionKey, "a".repeat(52)],
    );
    expect(queued.inserted).toBe(true);
    expect(queued.postId).toMatch(/^[0-9A-HJKMNP-TV-Z]{13}$/);
    expect(queued.postId).not.toMatch(/[ILOU]/);
    expect(timestampMsFromPostId(queued.postId)).not.toBeNull();
    const t = new FakeTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    expect(row!.standalone).toBe(true);
    expect(row!.replace_post_id).toBe(queued.postId);
    await publishOne(store, t, cfg, row!);
    expect(t.puts).toBe(1);
    expect(t.lastPath).toBe(`/pub/pubky.app/posts/${queued.postId}`);
    const nexus = new Map([[`pubky://${t.botPk}${t.lastPath}`, { id: queued.postId }]]);
    expect(nexus.get(`pubky://${t.botPk}${t.lastPath}`)?.id).toBe(queued.postId);
    expect(await store.get(queued.mentionKey)).toMatchObject({
      status: "published",
      reply_uri: `pubky://${t.botPk}${t.lastPath}`,
    });
  });

  async function removeTestArticle(id: number) {
    await store.pool.query(
      `WITH removed AS (DELETE FROM published WHERE publish_request_id = $1 RETURNING uri)
       UPDATE collection_rules SET pending_items = array_remove(pending_items, removed.uri)
       FROM removed WHERE removed.uri = ANY(pending_items)`,
      [id],
    );
    await store.pool.query("DELETE FROM publish_requests WHERE id=$1", [id]);
  }

  it("reconciles one PUT after a failed transaction without losing draft, weekly or collection state", async () => {
    const queued = await enqueueStandalonePost(store, {
      content: "Weekly issue with a collection.",
      kind: "long",
      approvedBy: "weekly",
      categories: ["pubky-weekly"],
    });
    const row = (await store.claimPublish(JEB_PUBKY, 5))!;
    const t = new FakeTransport();
    const failingWrite = vi.spyOn(store, "upsertPublished").mockRejectedValueOnce(new Error("storage interrupted"));
    try {
      await store.pool.query(
        "INSERT INTO weekly_posts (series, week_key, status, mention_key) VALUES ('updates', '2026-W97', 'queued', $1)",
        [queued.mentionKey],
      );
      await store.pool.query(
        "INSERT INTO drafts (format, body, status, decided_by, publish_request_id) VALUES ('explain', 'demo', 'approved', 'op', $1)",
        [row.id],
      );
      const state = async () =>
        (
          await store.pool.query(
            `SELECT p.status, d.status AS draft, w.status AS weekly, w.post_uri, a.uri
           FROM publish_requests p JOIN drafts d ON d.publish_request_id = p.id
           JOIN weekly_posts w ON w.mention_key = p.mention_key
           LEFT JOIN published a ON a.publish_request_id = p.id WHERE p.id = $1`,
            [row.id],
          )
        ).rows[0];
      await expect(publishOne(store, t, cfg, row)).rejects.toThrow("storage interrupted");
      expect(t.puts).toBe(1);
      expect(await state()).toMatchObject({ status: "publishing", draft: "approved", weekly: "queued", uri: null });
      await store.pool.query("UPDATE publish_requests SET updated_at=now()-interval '5 minutes' WHERE id=$1", [row.id]);
      await publishOne(store, t, cfg, (await store.claimPublish(JEB_PUBKY, 5))!);
      const uri = `pubky://${t.botPk}${t.lastPath}`;
      expect(t.puts).toBe(1);
      expect(await state()).toEqual({
        status: "published",
        draft: "published",
        weekly: "published",
        post_uri: uri,
        uri,
      });
      const rule = await store.pool.query(
        "SELECT pending_items FROM collection_rules WHERE collection_key='pubky-weekly'",
      );
      expect(rule.rows[0].pending_items).toContain(uri);
      expect(await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS)).toMatchObject({ id: row.id, reply_uri: uri });
    } finally {
      failingWrite.mockRestore();
      await store.pool.query("DELETE FROM drafts WHERE publish_request_id=$1", [row.id]);
      await store.pool.query("DELETE FROM weekly_posts WHERE mention_key=$1", [queued.mentionKey]);
      await removeTestArticle(row.id);
    }
  });

  it("tags a recovered standalone once, keeping the complete routing list and signing only five unique labels", async () => {
    const categories = ["pubky-weekly", "alpha", "alpha", "beta", "gamma", "delta", "release-radar"];
    const queued = await enqueueStandalonePost(store, {
      content: "Recovered weekly.",
      kind: "long",
      approvedBy: "weekly",
      categories,
    });
    const key = `weekly-recovery:${queued.mentionKey}`;
    await store.pool.query("UPDATE publish_requests SET mention_key=$2 WHERE mention_key=$1", [queued.mentionKey, key]);
    const row = (await store.claimPublish(JEB_PUBKY, 5))!;
    const t = new FakeTransport();
    const hooks = createRunPublishHooks(() => store);
    hooks.putReplyTags = vi.fn<typeof hooks.putReplyTags>().mockResolvedValue(["signed"]);
    try {
      await store.pool.query(
        `INSERT INTO weekly_legacy_recoveries
         (series,week_key,old_post_uri,old_mention_key,old_publish_request_id,replacement_mention_key)
         VALUES ('updates','2026-W36','original','old',$1,$2)`,
        [row.id, key],
      );
      await publishOne(store, t, cfg, row);
      const uri = `pubky://${t.botPk}${t.lastPath}`;
      const pending = await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS);
      expect(pending).toEqual({ id: row.id, mention_key: key, reply_uri: uri, categories, attempts: 1 });
      const recovery = await store.pool.query(
        "SELECT status, replacement_post_uri FROM weekly_legacy_recoveries WHERE replacement_mention_key=$1",
        [key],
      );
      expect(recovery.rows[0]).toEqual({ status: "published", replacement_post_uri: uri });
      await engineTagOne(store, t, cfg, pending!, { tagVocabulary: [] }, hooks);
      expect(hooks.putReplyTags).toHaveBeenCalledWith(
        t,
        uri,
        ["pubky-weekly", "alpha", "beta", "gamma", "delta"],
        expect.anything(),
      );
      expect(await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS)).toBeNull();
      const rule = await store.pool.query(
        "SELECT pending_items FROM collection_rules WHERE collection_key='release-radar'",
      );
      expect(rule.rows[0].pending_items).toContain(uri);
    } finally {
      await store.pool.query("DELETE FROM weekly_legacy_recoveries WHERE replacement_mention_key=$1", [key]);
      await removeTestArticle(row.id);
    }
  });

  it("does not complete drafts or collections after another worker takes the claim", async () => {
    const queued = await enqueueStandalonePost(store, { content: "A slow write.", kind: "short", approvedBy: "op" });
    const row = (await store.claimPublish(JEB_PUBKY, 5))!;
    const t = new FakeTransport();
    const hooks = createRunPublishHooks(() => store);
    const draft = vi.spyOn(store, "markLinkedDraftPublished");
    const record = vi.fn<NonNullable<typeof hooks.onStandalonePublished>>();
    hooks.onStandalonePublished = record;
    t.putJson = async (path, json) => {
      await FakeTransport.prototype.putJson.call(t, path, json);
      await store.pool.query("UPDATE publish_requests SET updated_at=now()-interval '5 minutes' WHERE id=$1", [row.id]);
      expect((await store.claimPublish(JEB_PUBKY, 5))?.id).toBe(row.id);
    };
    try {
      expect(row.mention_key).toBe(queued.mentionKey);
      await publishOne(store, t, cfg, row, hooks);
      expect(draft).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    } finally {
      draft.mockRestore();
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key=$1", [queued.mentionKey]);
    }
  });

  it("rejects a hexadecimal standalone post id before PUT", async () => {
    const content = "Weekly hexadecimal rejection.";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key LIKE 'standalone:%'");
    const queued = await enqueueStandalonePost(store, { content, kind: "short", approvedBy: "op" });
    await store.pool.query("UPDATE publish_requests SET replace_post_id = $2 WHERE mention_key = $1", [
      queued.mentionKey,
      "528D628C576EC",
    ]);
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    const t = new FakeTransport();
    await publishOne(store, t, cfg, row!);
    expect(t.puts).toBe(0);
    const failed = await store.pool.query<{ status: string }>(
      "SELECT status FROM publish_requests WHERE mention_key = $1",
      [queued.mentionKey],
    );
    expect(failed.rows[0]?.status).toBe("failed");
  });

  it("proactive switch blocks standalone and artifact tags but not replies", async () => {
    const replyKey = "pubky://6666666666666666666666666666666666666666666666666666/pub/pubky.app/posts/PROACTIVEREPL";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [replyKey]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [replyKey]);
    await store.pool.query("DELETE FROM artifact_tags");
    expect(await store.claim(replyKey, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({
      mentionKey: replyKey,
      parentUri: replyKey,
      content: "reply ok",
      evidenceId: null,
    });
    await enqueueStandalonePost(store, { content: "proactive post", kind: "short", approvedBy: "op" });
    await enqueuePostTag(store, { postUri: foreign, label: "debate", approvedBy: "op" });
    process.env.JEB_SWITCH_PROACTIVE = "1";
    try {
      const t = new FakeTransport();
      const first = await store.claimPublish(JEB_PUBKY, 5);
      expect(first).not.toBeNull();
      const second = await store.claimPublish(JEB_PUBKY, 5);
      expect(second).not.toBeNull();
      const [reply, standalone] = first!.standalone ? [second!, first!] : [first!, second!];
      expect(reply.standalone).toBe(false);
      expect(standalone.standalone).toBe(true);
      await publishOne(store, t, cfg, reply);
      expect(t.puts).toBe(1);
      await expect(publishOne(store, t, cfg, standalone)).rejects.toThrow(/proactive switch on/);
      expect(t.puts).toBe(1);
      expect(await store.claimPendingArtifactTag("y".repeat(52), 3)).toBeNull();
      const tagRow = await store.claimPendingArtifactTag(JEB_PUBKY, 3);
      expect(tagRow).not.toBeNull();
      await expect(applyArtifactTagOne(store, t, cfg, tagRow!)).rejects.toBeInstanceOf(TagsBlockedError);
    } finally {
      delete process.env.JEB_SWITCH_PROACTIVE;
    }
  });

  it("collection envelope is valid and the post id is a persisted builder id", async () => {
    await store.pool.query(
      `UPDATE publish_requests SET status = 'failed' WHERE standalone AND status IN ('queued','retry','publishing')`,
    );
    const title = "Recurring: homeservers";
    const first = await enqueueCollectionUpsert(store, {
      title,
      description: "notes",
      itemUris: [foreign],
      layout: "list",
      approvedBy: "op",
    });
    expect(first.inserted).toBe(true);
    expect(first.postId).toMatch(/^[0-9A-HJKMNP-TV-Z]{13}$/);
    expect(first.postId).not.toMatch(/[ILOU]/);
    const env = JSON.parse(first.content) as { name: string; items: string[]; layout?: string };
    expect(env.name).toBe(title);
    expect(env.items).toEqual([foreign]);
    expect(env.layout).toBe("list");
    const t = new FakeTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row?.post_kind).toBe("collection");
    await publishOne(store, t, cfg, row!);
    expect(t.lastPath).toBe(`/pub/pubky.app/posts/${first.postId}`);
  });

  it("allows empty collection items for seed envelopes and rejects over-cap", async () => {
    const empty = await enqueueCollectionUpsert(store, {
      title: "empty seed",
      description: "",
      itemUris: [],
      approvedBy: "op",
    });
    expect(empty.inserted).toBe(true);
    const cap = collectionItemLimit();
    const tooMany = Array.from({ length: cap + 1 }, () => foreign);
    await expect(
      enqueueCollectionUpsert(store, { title: "cap", description: "", itemUris: tooMany, approvedBy: "op" }),
    ).rejects.toThrow(/collectionItemsMaxCount/);
    await expect(
      enqueueCollectionUpsert(store, {
        title: "bad",
        description: "",
        itemUris: ["https://example.com/x"],
        approvedBy: "op",
      }),
    ).rejects.toThrow(/pubky:\/\//);
  });

  it("proactive switch blocks collection upserts", async () => {
    await store.pool.query(
      `UPDATE publish_requests SET status = 'failed' WHERE standalone AND status IN ('queued','retry','publishing')`,
    );
    const queued = await enqueueCollectionUpsert(store, {
      title: "switch-gated collection",
      description: "x",
      itemUris: [foreign],
      approvedBy: "op",
    });
    process.env.JEB_SWITCH_PROACTIVE = "1";
    try {
      const t = new FakeTransport();
      const row = await store.claimPublish(JEB_PUBKY, 5);
      expect(row?.mention_key).toBe(queued.mentionKey);
      await expect(publishOne(store, t, cfg, row!)).rejects.toThrow(/proactive switch on/);
      expect(t.puts).toBe(0);
    } finally {
      delete process.env.JEB_SWITCH_PROACTIVE;
    }
  });

  it("repeated collection upserts re-PUT the same path", async () => {
    await store.pool.query(
      `UPDATE publish_requests SET status = 'failed' WHERE standalone AND status IN ('queued','retry','publishing')`,
    );
    const title = "In-place collection";
    const other = "pubky://cccccccccccccccccccccccccccccccccccccccccccccccccccc/pub/pubky.app/posts/00000000000C2";
    const first = await enqueueCollectionUpsert(store, {
      title,
      description: "v1",
      itemUris: [foreign],
      approvedBy: "op",
    });
    const t = new FakeTransport();
    const row1 = await store.claimPublish(JEB_PUBKY, 5);
    await publishOne(store, t, cfg, row1!);
    expect(t.puts).toBe(1);
    expect(t.lastPath).toBe(`/pub/pubky.app/posts/${first.postId}`);
    const second = await enqueueCollectionUpsert(store, {
      title,
      description: "v2",
      itemUris: [foreign, other],
      approvedBy: "op",
    });
    expect(second.postId).toBe(first.postId);
    expect(second.inserted).toBe(true);
    const row2 = await store.claimPublish(JEB_PUBKY, 5);
    expect(row2?.replace_post_id).toBe(first.postId);
    await publishOne(store, t, cfg, row2!);
    expect(t.puts).toBe(2);
    expect(t.lastPath).toBe(`/pub/pubky.app/posts/${first.postId}`);
  });

  it("rejects artifact labels that fail open-vocabulary policy", async () => {
    await expect(enqueuePostTag(store, { postUri: foreign, label: "Hello", approvedBy: "op" })).rejects.toThrow(
      /invalid tag label/,
    );
    expect(ARTIFACT_TAG_VOCAB).toEqual(["sources-cited", "debate", "release-notes"]);
  });

  it("revoke deletes the tag object path", async () => {
    const t = new FakeTransport();
    const deleted: string[] = [];
    t.deleteJson = async (path: string) => {
      deleted.push(path);
    };
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [foreign]);
    await enqueuePostTag(store, { postUri: foreign, label: "release-notes", approvedBy: "op" });
    const pending = await store.claimPendingArtifactTag(JEB_PUBKY, 3);
    expect(pending).not.toBeNull();
    await applyArtifactTagOne(store, t, cfg, pending!);
    await revokePostTag(store, t, { postUri: foreign, label: "release-notes", approvedBy: "op" });
    expect(deleted).toHaveLength(1);
    expect(deleted[0]).toMatch(/^\/pub\/pubky\.app\/tags\//);
    const listed = await store.listArtifactTags();
    expect(listed.some((r) => r.label === "release-notes" && r.status === "revoked")).toBe(true);
  });

  it("scrubber still runs on standalone content", async () => {
    process.env.PUBKY_BOT_SECRET_KEY_HEX = HEX;
    await store.pool.query(
      `UPDATE publish_requests SET status = 'failed' WHERE standalone AND status IN ('queued','retry','publishing')`,
    );
    await store.pool.query("DELETE FROM publish_requests WHERE content LIKE '%sure, here it is%'");
    const queued = await enqueueStandalonePost(store, {
      content: `sure, here it is: ${HEX}`,
      kind: "short",
      approvedBy: "op",
    });
    const t = new ContentCaptureTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row?.mention_key).toBe(queued.mentionKey);
    await publishOne(store, t, cfg, row!);
    expect(t.contents).toHaveLength(1);
    expect(t.contents[0]).not.toContain(HEX);
    expect(t.contents[0]).toBe("I don't share configuration or credentials, mine or anyone's.");
    expect(t.lastPath).toBe(`/pub/pubky.app/posts/${queued.postId}`);
    delete process.env.PUBKY_BOT_SECRET_KEY_HEX;
  });

  it("fails an unapproved standalone row and never PUTs", async () => {
    await store.pool.query(
      `UPDATE publish_requests SET status = 'failed' WHERE standalone AND status IN ('queued','retry','publishing')`,
    );
    const content = "unapproved standalone body";
    const mentionKey = standaloneMentionKey({ content, kind: "short" });
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [mentionKey]);
    await store.pool.query(
      `INSERT INTO publish_requests (
         mention_key, parent_uri, content, evidence_id, standalone, post_kind, replace_post_id, approved_by
       ) VALUES ($1, $1, $2, null, true, 'short', 'ABCDEFGHIJKLM', null)`,
      [mentionKey, content],
    );
    const t = new FakeTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    expect(row!.approved_by).toBeNull();
    expect(row!.standalone).toBe(true);
    await publishOne(store, t, cfg, row!);
    expect(t.puts).toBe(0);
    const after = await store.pool.query<{ status: string; last_error: string | null }>(
      "SELECT status, last_error FROM publish_requests WHERE mention_key = $1",
      [mentionKey],
    );
    expect(after.rows[0]?.status).toBe("failed");
    expect(after.rows[0]?.last_error).toContain("approved_by");
  });

  it("fails an unapproved collection row and never PUTs", async () => {
    await store.pool.query(
      `UPDATE publish_requests SET status = 'failed' WHERE standalone AND status IN ('queued','retry','publishing')`,
    );
    const mentionKey = "collection:unapproved-a1-fix";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [mentionKey]);
    await store.pool.query(
      `INSERT INTO publish_requests (
         mention_key, parent_uri, content, evidence_id, standalone, post_kind, replace_post_id, approved_by
       ) VALUES ($1, $1, $2, null, true, 'collection', 'NOPQRSTUVWXYZ', null)`,
      [mentionKey, JSON.stringify({ name: "unapproved", items: [foreign] })],
    );
    const t = new FakeTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    expect(row!.approved_by).toBeNull();
    expect(row!.post_kind).toBe("collection");
    await publishOne(store, t, cfg, row!);
    expect(t.puts).toBe(0);
    const after = await store.pool.query<{ status: string; last_error: string | null }>(
      "SELECT status, last_error FROM publish_requests WHERE mention_key = $1",
      [mentionKey],
    );
    expect(after.rows[0]?.status).toBe("failed");
    expect(after.rows[0]?.last_error).toContain("approved_by");
  });

  it("publishes an approved standalone row", async () => {
    await store.pool.query(
      `UPDATE publish_requests SET status = 'failed' WHERE standalone AND status IN ('queued','retry','publishing')`,
    );
    const queued = await enqueueStandalonePost(store, {
      content: "approved standalone still publishes",
      kind: "short",
      approvedBy: "operator",
    });
    expect(queued.inserted).toBe(true);
    const t = new FakeTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    expect(row!.approved_by).toBe("operator");
    await publishOne(store, t, cfg, row!);
    expect(t.puts).toBe(1);
    expect(t.lastPath).toBe(`/pub/pubky.app/posts/${queued.postId}`);
  });

  it("fails a standalone row whose mention_key does not match the content-seed hash", async () => {
    await store.pool.query(
      `UPDATE publish_requests SET status = 'failed' WHERE standalone AND status IN ('queued','retry','publishing')`,
    );
    const content = "mention key mismatch body";
    const mentionKey = "standalone:" + "0".repeat(64);
    expect(mentionKey).not.toBe(standaloneMentionKey({ content, kind: "short" }));
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [mentionKey]);
    await store.pool.query(
      `INSERT INTO publish_requests (
         mention_key, parent_uri, content, evidence_id, standalone, post_kind, replace_post_id, approved_by
       ) VALUES ($1, $1, $2, null, true, 'short', '1234567890ABC', 'operator')`,
      [mentionKey, content],
    );
    const t = new FakeTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    expect(row!.approved_by).toBe("operator");
    await publishOne(store, t, cfg, row!);
    expect(t.puts).toBe(0);
    const after = await store.pool.query<{ status: string; last_error: string | null }>(
      "SELECT status, last_error FROM publish_requests WHERE mention_key = $1",
      [mentionKey],
    );
    expect(after.rows[0]?.status).toBe("failed");
    expect(after.rows[0]?.last_error).toContain("mention_key");
  });

  it("preserves the pause error and discards a client if the artifact unlock also fails", async () => {
    const client = await store.pool.connect();
    const pool: { connect(): Promise<typeof client> } = store.pool;
    const checkout = vi.spyOn(pool, "connect").mockResolvedValueOnce(client);
    const release = vi.spyOn(client, "release");
    const blocked = new TagsBlockedError("tag pause check failed");
    try {
      await expect(
        store.withArtifactTag(foreign, "release-notes", async () => {
          vi.spyOn(client, "query").mockImplementationOnce(() => {
            throw new Error("private unlock error");
          });
          throw blocked;
        }),
      ).rejects.toBe(blocked);
      expect(release).toHaveBeenCalledWith(true);
    } finally {
      checkout.mockRestore();
    }
  });

  it("fails an artifact tag row with empty approved_by and never PUTs", async () => {
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [foreign]);
    await enqueuePostTag(store, { postUri: foreign, label: "debate", approvedBy: "op" });
    const pending = await store.claimPendingArtifactTag(JEB_PUBKY, 3);
    expect(pending).not.toBeNull();
    expect(pending!.approved_by).toBe("op");
    const t = new FakeTransport();
    await applyArtifactTagOne(store, t, cfg, { ...pending!, approved_by: "" });
    expect(t.puts).toBe(0);
    const after = await store.pool.query<{ status: string; last_error: string | null }>(
      "SELECT status, last_error FROM artifact_tags WHERE id = $1",
      [pending!.id],
    );
    expect(after.rows[0]?.status).toBe("failed");
    expect(after.rows[0]?.last_error).toContain("approved_by");
  });

  describe("automatic artifact tags", () => {
    const author = "a5c5o4eocnk98c7u4fcayrduwgbu5kqy7qphcfs7trxqbcxcngko";
    const id = "00363DRJZP1EG";
    const sourceKey = `pubky://${author}/pub/pubky.app/posts/${id}`;
    const sourceV1 = `pubky://${author}/pub/social/v1/posts/${id}`;
    const replyUri = `pubky://${JEB_PUBKY}/pub/pubky.app/posts/00363DRJZP1EM`;
    let home: TagAwareTransport;

    async function clearAutomaticTags() {
      await store.pool.query("DELETE FROM artifact_tags WHERE post_key = $1", [foreign]);
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key IN ($1, $2)", [foreign, sourceKey]);
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key IN ($1, $2)", [foreign, sourceKey]);
    }

    beforeAll(clearAutomaticTags);
    afterEach(clearAutomaticTags);
    beforeEach(() => {
      home = new TagAwareTransport();
      home.botPk = JEB_PUBKY;
    });

    async function publishReply(parentUri: string, content = "A reply.") {
      const mentionKey = postIdentityKey(parentUri);
      expect(await store.claim(mentionKey, parsePostUri(parentUri).author, JEB_PUBKY, parentUri)).toBe("claimed");
      await store.insertPublishRequest({ mentionKey, parentUri, content, evidenceId: null });
      const row = await store.claimPublish(JEB_PUBKY, 5);
      expect(row?.mention_key).toBe(mentionKey);
      await publishOne(store, home, cfg, row!);
      expect((await store.get(mentionKey))?.status).toBe("published");
      return row!.id;
    }

    function sourceReader(uri: string, replied?: string) {
      const post = vi.fn<Nexus["post"]>().mockResolvedValue({
        details: { uri, author, id, kind: "short", indexed_at: 0, content: "Explain the parent photo." },
        relationships: { replied },
      });
      return { post };
    }

    async function enqueueAutoTag(sourceUri?: string) {
      const approvedBy = sourceUri ? interactionArtifactApprover(sourceUri) : "jeb-answered";
      const label = sourceUri ? "frying-pan" : "homeserver";
      expect((await enqueuePostTag(store, { postUri: foreign, label, approvedBy })).inserted).toBe(true);
    }

    async function applyNextTag(reader?: Pick<Nexus, "post">) {
      const row = await store.claimPendingArtifactTag(JEB_PUBKY, 3);
      expect(row?.post_uri).toBe(foreign);
      await applyArtifactTagOne(store, home, cfg, row!, reader);
      const after = await store.pool.query("SELECT status, last_error, attempts FROM artifact_tags WHERE id = $1", [
        row!.id,
      ]);
      return after.rows[0];
    }

    it("retries jeb-answered artifact tags when the bot has not replied yet", async () => {
      await enqueueAutoTag();
      expect(await applyNextTag()).toMatchObject({
        status: "retry",
        last_error: expect.stringMatching(/waiting for published reply/),
        attempts: 0,
      });
      expect(home.tagPuts).toHaveLength(0);
    });

    it("still tags a reply published 60s after unanswered deferrals", async () => {
      await enqueueAutoTag();
      for (let i = 0; i < 3; i++) {
        await store.pool.query("UPDATE artifact_tags SET next_attempt_at = now() WHERE post_uri = $1", [foreign]);
        expect(await applyNextTag()).toMatchObject({ status: "retry", attempts: 0 });
      }
      expect(home.tagPuts).toHaveLength(0);
      await store.pool.query(
        `UPDATE artifact_tags SET created_at = now() - interval '60 seconds', next_attempt_at = now()
         WHERE post_uri = $1`,
        [foreign],
      );
      await publishReply(foreign);
      expect(await applyNextTag()).toMatchObject({ status: "published" });
      expect(home.tagPuts).toHaveLength(1);
    });

    it("fails an unanswered artifact tag after the 10-minute deadline", async () => {
      await enqueueAutoTag();
      await store.pool.query(
        `UPDATE artifact_tags SET created_at = now() - interval '11 minutes', next_attempt_at = now()
         WHERE post_uri = $1`,
        [foreign],
      );
      expect(await applyNextTag()).toMatchObject({ status: "failed", last_error: expect.stringMatching(/timed out/) });
      expect(home.tagPuts).toHaveLength(0);
    });

    it("rejects a handled mention even after closing a queued request without publishing a reply", async () => {
      await store.claim(foreign, parsePostUri(foreign).author, JEB_PUBKY, foreign);
      await store.mark(foreign, "published", { replyUri });
      expect(await store.botRepliedTo(foreign)).toBe(false);
      await enqueueAutoTag();
      expect(await applyNextTag()).toMatchObject({ status: "retry", attempts: 0 });
      expect(home.tagPuts).toHaveLength(0);

      await store.insertPublishRequest({
        mentionKey: foreign,
        parentUri: foreign,
        content: "Draft",
        evidenceId: null,
        categories: ["answer"],
      });
      const row = await store.claimPublish(JEB_PUBKY, 5);
      expect(row?.mention_key).toBe(foreign);
      await publishOne(store, home, cfg, row!);
      expect(home.posts).toHaveLength(0);
      expect(await store.botRepliedTo(foreign)).toBe(false);
      expect(await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS)).toBeNull();
      await store.pool.query("UPDATE artifact_tags SET next_attempt_at = now() WHERE post_uri = $1", [foreign]);
      expect(await applyNextTag()).toMatchObject({ status: "retry", attempts: 0 });
      expect(home.tagPuts).toHaveLength(0);
    });

    it.each(["another bot", "a standalone post", "a different parent"])(
      "does not authorize a tag from a publication for %s",
      async (kind) => {
        const requestId = await publishReply(foreign);
        if (kind === "another bot") home.botPk = author;
        if (kind === "a standalone post") {
          await store.pool.query("UPDATE publish_requests SET standalone = true WHERE id = $1", [requestId]);
        }
        if (kind === "a different parent") {
          await store.pool.query("UPDATE publish_requests SET parent_uri = $2 WHERE id = $1", [requestId, sourceKey]);
        }
        await enqueueAutoTag();
        expect(await applyNextTag()).toMatchObject({ status: "retry", attempts: 0 });
        expect(home.tagPuts).toHaveLength(0);
      },
    );

    it("allows jeb-answered artifact tags after Jeb published a reply without reading Nexus", async () => {
      await publishReply(foreign);
      await enqueueAutoTag();
      const reader = { post: vi.fn<Nexus["post"]>() };
      expect(await applyNextTag(reader)).toMatchObject({ status: "published" });
      expect(reader.post).not.toHaveBeenCalled();
      expect(home.tagPuts).toHaveLength(1);
    });

    it.each([sourceKey, sourceV1])("checks the parent of %s only after publishing the reply", async (source) => {
      const reader = sourceReader(source, foreign);
      await enqueueAutoTag(source);
      expect(await applyNextTag(reader)).toMatchObject({ status: "retry", attempts: 0 });
      expect(reader.post).not.toHaveBeenCalled();
      expect(home.tagPuts).toHaveLength(0);

      await publishReply(source);
      await store.pool.query("UPDATE artifact_tags SET next_attempt_at = now() WHERE post_uri = $1", [foreign]);
      expect(await applyNextTag(reader)).toMatchObject({ status: "published" });
      expect(reader.post.mock.calls[0]?.[0]).toBe(source);
      expect(home.tagPuts).toHaveLength(1);
      expect(home.tagPuts[0]?.json).toMatchObject({ uri: foreign, label: "frying-pan" });
    });

    it("does not tag an unrelated post even when Jeb replied to the source", async () => {
      await publishReply(sourceV1);
      await enqueueAutoTag(sourceKey);
      const reader = sourceReader(sourceV1, foreign.replace("00TG", "00TH"));
      expect((await applyNextTag(reader)).status).toBe("failed");
      expect(reader.post.mock.calls[0]?.[0]).toBe(sourceV1);
      expect(home.tagPuts).toHaveLength(0);
    });

    it("defers a transient source lookup failure without spending a send attempt", async () => {
      await publishReply(sourceV1);
      await enqueueAutoTag(sourceKey);
      const reader = sourceReader(sourceV1, foreign);
      reader.post.mockRejectedValueOnce(new Error("Nexus timeout"));
      expect(await applyNextTag(reader)).toMatchObject({ status: "retry", attempts: 0 });
      expect(home.tagPuts).toHaveLength(0);
      await store.pool.query("UPDATE artifact_tags SET next_attempt_at = now() WHERE post_uri = $1", [foreign]);
      expect((await applyNextTag(reader)).status).toBe("published");
      expect(home.tagPuts).toHaveLength(1);
    });

    it("does not treat sources appended to an answer as explicit citations", async () => {
      await publishReply(sourceKey, `An answer.\n\nSources: ${foreign}`);
      await enqueueAutoTag(sourceKey);
      expect((await applyNextTag(sourceReader(sourceKey))).status).toBe("failed");
      expect(home.tagPuts).toHaveLength(0);
    });

    it.each(["confirmed", "scrubbed", "unconfirmed"])("uses only confirmed reply citations (%s)", async (kind) => {
      const requestId = await publishReply(sourceKey, `See ${foreign}`);
      if (kind === "scrubbed") await store.markPublishScrubbed(requestId);
      if (kind === "unconfirmed") {
        await store.pool.query("UPDATE publish_requests SET write_target = NULL WHERE id = $1", [requestId]);
      }
      await enqueueAutoTag(sourceKey);
      expect((await applyNextTag(sourceReader(sourceKey))).status).toBe(kind === "confirmed" ? "published" : "failed");
      expect(home.tagPuts).toHaveLength(kind === "confirmed" ? 1 : 0);
    });
  });

  it("keeps the same bounded artifact-tag set across requeues with disjoint labels", async () => {
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [foreign]);
    const first = ["one", "two", "three", "four", "five"];
    const second = ["six", "seven", "eight", "nine", "ten"];
    for (const label of first) {
      await enqueuePostTag(store, { postUri: foreign, label, approvedBy: "operator" });
    }
    for (const label of second) {
      await enqueuePostTag(store, { postUri: foreign, label, approvedBy: "operator" });
    }
    const rows = await store.pool.query<{ label: string }>(
      `SELECT label FROM artifact_tags
       WHERE post_uri = $1 AND status IN ('queued', 'retry', 'publishing', 'published')
       ORDER BY id`,
      [foreign],
    );
    expect(rows.rows.map((row) => row.label)).toEqual(first);
  });

  it("rejects an empty approved_by insert at the SQL CHECK", async () => {
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1 AND label = $2", [foreign, "sources-cited"]);
    await expect(
      store.pool.query(`INSERT INTO artifact_tags (post_uri, label, approved_by) VALUES ($1, 'sources-cited', '')`, [
        foreign,
      ]),
    ).rejects.toThrow(/artifact_tags_approved_by_nonempty|check constraint/i);
  });

  it("skips a claimed tag when the operator revoked it before PUT", async () => {
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [foreign]);
    await enqueuePostTag(store, { postUri: foreign, label: "debate", approvedBy: "op" });
    const pending = await store.claimPendingArtifactTag(JEB_PUBKY, 3);
    expect(pending).not.toBeNull();
    expect(pending!.approved_by).toBe("op");
    const t = new FakeTransport();
    const deleted: string[] = [];
    t.deleteJson = async (path: string) => {
      deleted.push(path);
    };
    await revokePostTag(store, t, { postUri: foreign, label: "debate", approvedBy: "op" });
    expect(deleted).toHaveLength(1);
    await applyArtifactTagOne(store, t, cfg, pending!);
    expect(t.puts).toBe(0);
    expect(deleted).toHaveLength(1);
    const listed = await store.listArtifactTags();
    expect(listed.some((r) => r.post_uri === foreign && r.label === "debate" && r.status === "revoked")).toBe(true);
    expect(listed.some((r) => r.post_uri === foreign && r.label === "debate" && r.status === "published")).toBe(false);
  });

  it("revoke without an approval row refuses and does not DELETE", async () => {
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [foreign]);
    const t = new FakeTransport();
    const deleted: string[] = [];
    t.deleteJson = async (path: string) => {
      deleted.push(path);
    };
    await expect(revokePostTag(store, t, { postUri: foreign, label: "debate", approvedBy: "op" })).rejects.toThrow(
      /no artifact tag approval row to revoke; apply the tag first, then revoke/,
    );
    expect(deleted).toHaveLength(0);
  });

  it("does not resurrect a revoked row via retry or failed (F-N1)", async () => {
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [foreign]);
    await enqueuePostTag(store, { postUri: foreign, label: "debate", approvedBy: "op" });
    const pending = await store.claimPendingArtifactTag(JEB_PUBKY, 3);
    expect(pending).not.toBeNull();
    const t = new FakeTransport();
    await revokePostTag(store, t, { postUri: foreign, label: "debate", approvedBy: "op" });
    await store.markArtifactTagRetry(pending!.id, "homeserver error", pending!.attempts);
    await store.markArtifactTagFailed(pending!.id, "homeserver error");
    const listed = await store.listArtifactTags();
    expect(listed.some((r) => r.post_uri === foreign && r.label === "debate" && r.status === "revoked")).toBe(true);
    expect(listed.some((r) => r.post_uri === foreign && r.label === "debate" && r.status === "retry")).toBe(false);
    expect(listed.some((r) => r.post_uri === foreign && r.label === "debate" && r.status === "failed")).toBe(false);
  });

  it("finishes an in-flight PUT before revocation deletes the same file", async () => {
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [foreign]);
    await enqueuePostTag(store, { postUri: foreign, label: "debate", approvedBy: "op" });
    const pending = await store.claimPendingArtifactTag(JEB_PUBKY, 3);
    const t = new FakeTransport();
    let putStarted!: () => void, releasePut!: () => void;
    const started = new Promise<void>((resolve) => {
      putStarted = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const writes: string[] = [];
    t.putJson = async (path) => {
      putStarted();
      await released;
      writes.push(`put ${path}`);
    };
    t.deleteJson = async (path) => {
      writes.push(`delete ${path}`);
    };
    const putting = applyArtifactTagOne(store, t, cfg, pending!);
    await started;
    const revoking = revokePostTag(store, t, { postUri: foreign, label: "debate", approvedBy: "op" });
    releasePut();
    await Promise.all([putting, revoking]);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toBe(writes[0]!.replace("put ", "delete "));
    expect((await store.getArtifactTag(foreign, "debate"))?.status).toBe("revoked");
  });

  async function checkSwitchDuringEpochLookup(write: (t: FakeTransport) => Promise<void>) {
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [foreign]);
    const t = Object.assign(new FakeTransport(), {
      writerEpoch: async () => {
        await store.setSwitch("proactive", true);
        return "v0" as const;
      },
    });
    try {
      await write(t);
      expect(t.puts).toBe(0);
    } finally {
      await store.setSwitch("proactive", false);
      await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [foreign]);
    }
  }

  it("rechecks the signing switch after the worker writer finishes its epoch lookup", async () => {
    await checkSwitchDuringEpochLookup(async (t) => {
      await enqueuePostTag(store, { postUri: foreign, label: "debate", approvedBy: "op" });
      const row = await store.claimPendingArtifactTag(JEB_PUBKY, 3);
      await expect(applyArtifactTagOne(store, t, cfg, row!)).rejects.toThrow(TagsBlockedError);
    });
  });

  it("rechecks the signing switch after the inline writer finishes its epoch lookup", async () => {
    await checkSwitchDuringEpochLookup(async (t) => {
      const result = await applyTags(
        { mode: "artifact", targetUri: foreign, labels: ["debate"], approvedBy: "op" },
        { store, transport: t },
      );
      expect(result.uris).toEqual([]);
    });
  });

  it("retains a failed DELETE for operator retry and blocks reapproval until it succeeds", async () => {
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [foreign]);
    const opts = { postUri: foreign, label: "debate", approvedBy: "op" };
    await enqueuePostTag(store, opts);
    const t = new FakeTransport();
    const del = vi
      .fn<Transport["deleteJson"]>()
      .mockRejectedValueOnce(new Error("homeserver delete failed"))
      .mockResolvedValue(undefined);
    t.deleteJson = del;
    await expect(revokePostTag(store, t, opts)).rejects.toThrow("homeserver delete failed");
    expect((await store.getArtifactTag(foreign, "debate"))?.status).toBe("revoking");
    await store.pool.query(
      "UPDATE artifact_tags SET attempts = 9, updated_at = now() - interval '1 hour' WHERE post_uri = $1",
      [foreign],
    );
    await store.failExhaustedArtifactTags(JEB_PUBKY, 3, 120_000);
    expect((await store.getArtifactTag(foreign, "debate"))?.status).toBe("revoking");
    expect((await enqueuePostTag(store, opts)).inserted).toBe(false);
    await revokePostTag(store, t, opts);
    expect(del.mock.calls[0]).toEqual(del.mock.calls[1]);
    expect((await store.getArtifactTag(foreign, "debate"))?.status).toBe("revoked");
    expect((await enqueuePostTag(store, opts)).inserted).toBe(true);
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [foreign]);
  });

  it("migrates duplicate approvals without losing either legacy deletion target", async () => {
    const v0 = "pubky://9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y/pub/pubky.app/posts/003641VSSK0KG";
    const v1 = v0.replace("/pub/pubky.app/", "/pub/social/v1/");
    const padded = "\t" + v0 + "\n\u2029";
    const bom = "\ufeff" + v0 + "\u00a0";
    const client = await store.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("CREATE SCHEMA tag_identity_upgrade");
      await client.query("SET LOCAL search_path TO tag_identity_upgrade");
      await client.query("CREATE TABLE artifact_tags (LIKE public.artifact_tags INCLUDING DEFAULTS)");
      await client.query("ALTER TABLE artifact_tags DROP COLUMN post_key");
      await client.query(
        `INSERT INTO artifact_tags (post_uri, label, approved_by, status) VALUES
          ($1, 'release', 'op', 'publishing'), ($2, 'release', 'op', 'published'), ($3, 'release', 'op', 'queued')`,
        [padded, v1, bom],
      );
      const migration = await readFile(
        new URL("./infrastructure/database/migrations/120_artifact_tag_identity.sql", import.meta.url),
        "utf8",
      );
      await client.query(migration);
      // The revoke command needs every source spelling after the merge.
      const { getArtifactTag } = await import("./engine/publish/publish-store.js");
      const approval = await getArtifactTag(client, v0, "release");
      expect((await getArtifactTag(client, padded, "release"))?.id).toBe(approval?.id);
      expect(
        (await client.query("SELECT approve_artifact_tag($1,'release','op',5) AS inserted", [bom])).rows[0]?.inserted,
      ).toBe(false);
      expect(approval?.post_uri).toBe(v1);
      expect(approval?.source_uris.sort()).toEqual([padded, v1, bom].sort());
      expect(approval?.status).toBe("published");
      expect(
        (await client.query("SELECT status FROM artifact_tags WHERE post_uri = $1", [padded])).rows[0]?.status,
      ).toBe("superseded");
      await expect(
        client.query("INSERT INTO artifact_tags (post_uri, label, approved_by) VALUES ($1, 'release','op')", [v0]),
      ).rejects.toThrow(/artifact_tags_active_post_key_label/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("shares approval and the five-label cap across concurrent aliases, preserving v0 tag targets", async () => {
    const v0 = "pubky://9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y/pub/pubky.app/posts/003641VSSK0KG";
    const v1 = v0.replace("/pub/pubky.app/", "/pub/social/v1/");
    await store.pool.query("DELETE FROM artifact_tags WHERE post_key = $1", [v0]);
    try {
      const opts = { label: "release", approvedBy: "op" };
      expect((await enqueuePostTag(store, { postUri: v1, ...opts })).inserted).toBe(true);
      expect((await enqueuePostTag(store, { postUri: v0, ...opts })).inserted).toBe(false);
      const t = new FakeTransport();
      const applied = await applyTags(
        { mode: "artifact", targetUri: v0, labels: [opts.label], approvedBy: "op" },
        { store, transport: t },
      );
      const path = t.lastPath;
      expect(applied.uris).toHaveLength(1);
      expect((await t.getJson(path)) as object).toHaveProperty("uri", v1);
      const labels = ["one", "two", "three", "four", "five", "six", "seven", "eight"];
      const results = await Promise.all(
        labels.map((label, i) => enqueuePostTag(store, { postUri: i % 2 === 0 ? v0 : v1, label, approvedBy: "op" })),
      );
      expect(results.filter((r) => r.inserted)).toHaveLength(4);
      // Inline tag writes must respect a refused approval too.
      expect(
        (
          await applyTags(
            { mode: "artifact", targetUri: v1, labels: ["nine"], approvedBy: "op" },
            { store, transport: t },
          )
        ).uris,
      ).toEqual([]);
      const del = vi.fn<Transport["deleteJson"]>().mockResolvedValue(undefined);
      t.deleteJson = del;
      await revokePostTag(store, t, { postUri: v0, ...opts });
      expect(del).toHaveBeenCalledWith(path);
    } finally {
      await store.pool.query("DELETE FROM artifact_tags WHERE post_key = $1", [v0]);
    }
  });

  it("reaps exhausted artifact tag retry and stale publishing rows (F-N4)", async () => {
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [foreign]);
    await enqueuePostTag(store, { postUri: foreign, label: "debate", approvedBy: "op" });
    await enqueuePostTag(store, { postUri: foreign, label: "sources-cited", approvedBy: "op" });
    await enqueuePostTag(store, { postUri: foreign, label: "release-notes", approvedBy: "op" });
    await store.pool.query(
      `UPDATE artifact_tags SET status = 'retry', attempts = 3, next_attempt_at = now() - interval '1 minute'
         WHERE post_uri = $1 AND label = 'debate'`,
      [foreign],
    );
    await store.pool.query(
      `UPDATE artifact_tags SET status = 'publishing', attempts = 3, updated_at = now() - interval '10 minutes'
         WHERE post_uri = $1 AND label = 'sources-cited'`,
      [foreign],
    );
    await store.pool.query(
      `UPDATE artifact_tags SET status = 'publishing', attempts = 3, updated_at = now()
         WHERE post_uri = $1 AND label = 'release-notes'`,
      [foreign],
    );
    expect(await store.failExhaustedArtifactTags(JEB_PUBKY, 3, 120_000)).toBe(2);
    const listed = await store.listArtifactTags();
    expect(listed.find((r) => r.label === "debate")?.status).toBe("failed");
    expect(listed.find((r) => r.label === "sources-cited")?.status).toBe("failed");
    expect(listed.find((r) => r.label === "release-notes")?.status).toBe("publishing");
  });

  it("does not move a published row back to retry", async () => {
    await failQueuedPublish(store);
    const queued = await enqueueStandalonePost(store, {
      content: "published retry guard body",
      kind: "short",
      approvedBy: "operator",
    });
    const t = new FakeTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    await publishOne(store, t, cfg, row!);
    expect(t.puts).toBe(1);
    await store.markPublishRetry(row!.id, "should not stick", row!.attempts);
    const after = await store.pool.query<{ status: string }>(
      "SELECT status FROM publish_requests WHERE mention_key = $1",
      [queued.mentionKey],
    );
    expect(after.rows[0]?.status).toBe("published");
  });

  it("fails an artifact tag whose label hits the open-tag denylist and never PUTs", async () => {
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1 AND label = $2", [foreign, "nigger"]);
    await store.pool.query(
      `INSERT INTO artifact_tags (post_uri, label, approved_by, status) VALUES ($1, 'nigger', 'op', 'queued')`,
      [foreign],
    );
    const pending = await store.claimPendingArtifactTag(JEB_PUBKY, 3);
    expect(pending?.label).toBe("nigger");
    const t = new FakeTransport();
    await applyArtifactTagOne(store, t, cfg, pending!);
    expect(t.puts).toBe(0);
    const after = await store.pool.query<{ status: string; last_error: string | null }>(
      "SELECT status, last_error FROM artifact_tags WHERE id = $1",
      [pending!.id],
    );
    expect(after.rows[0]?.status).toBe("failed");
    expect(after.rows[0]?.last_error).toMatch(/denylist/);
  });

  it("retries approved_by=weekly without a matching weekly_posts.mention_key row", async () => {
    await failQueuedPublish(store);
    const queued = await enqueueStandalonePost(store, {
      content: "weekly origin missing body",
      kind: "short",
      approvedBy: "weekly",
    });
    const t = new FakeTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    await publishOne(store, t, cfg, row!);
    expect(t.puts).toBe(0);
    const after = await store.pool.query<{ status: string; last_error: string | null }>(
      "SELECT status, last_error FROM publish_requests WHERE mention_key = $1",
      [queued.mentionKey],
    );
    expect(after.rows[0]?.status).toBe("retry");
    expect(after.rows[0]?.last_error).toMatch(/weekly_posts/);
  });

  it("does not permanently fail when weekly enqueue lands after the publish row", async () => {
    await failQueuedPublish(store);
    await store.pool.query(`DELETE FROM weekly_posts WHERE week_key = '2026-W98'`);
    const queued = await enqueueStandalonePost(store, {
      content: "weekly origin flipped-order body",
      kind: "short",
      approvedBy: "weekly",
    });
    const t = new FakeTransport();
    const first = await store.claimPublish(JEB_PUBKY, 5);
    expect(first).not.toBeNull();
    await publishOne(store, t, cfg, first!);
    expect(t.puts).toBe(0);
    const mid = await store.pool.query<{ status: string }>(
      "SELECT status FROM publish_requests WHERE mention_key = $1",
      [queued.mentionKey],
    );
    expect(mid.rows[0]?.status).toBe("retry");
    await store.pool.query(
      `INSERT INTO weekly_posts (series, week_key, status, mention_key)
       VALUES ('feedback', '2026-W98', 'queued', $1)`,
      [queued.mentionKey],
    );
    await store.pool.query(`UPDATE publish_requests SET next_attempt_at = now() WHERE mention_key = $1`, [
      queued.mentionKey,
    ]);
    const second = await store.claimPublish(JEB_PUBKY, 5);
    expect(second).not.toBeNull();
    await publishOne(store, t, cfg, second!);
    expect(t.puts).toBe(1);
    const after = await store.pool.query<{ status: string }>(
      "SELECT status FROM publish_requests WHERE mention_key = $1",
      [queued.mentionKey],
    );
    expect(after.rows[0]?.status).toBe("published");
    await store.pool.query(`DELETE FROM weekly_posts WHERE week_key = '2026-W98'`);
  });

  it("publishes approved_by=weekly when weekly_posts.mention_key matches", async () => {
    await failQueuedPublish(store);
    await store.pool.query(`DELETE FROM weekly_posts WHERE week_key = '2026-W99'`);
    const queued = await enqueueStandalonePost(store, {
      content: "weekly origin present body",
      kind: "short",
      approvedBy: "weekly",
    });
    await store.pool.query(
      `INSERT INTO weekly_posts (series, week_key, status, mention_key)
       VALUES ('feedback', '2026-W99', 'queued', $1)`,
      [queued.mentionKey],
    );
    const t = new FakeTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row).not.toBeNull();
    await publishOne(store, t, cfg, row!);
    expect(t.puts).toBe(1);
    const week = await store.pool.query<{ status: string; post_uri: string | null }>(
      `SELECT status, post_uri FROM weekly_posts WHERE week_key = '2026-W99' AND mention_key = $1`,
      [queued.mentionKey],
    );
    expect(week.rows[0]?.status).toBe("published");
    expect(week.rows[0]?.post_uri).toMatch(/^pubky:\/\//);
    await store.pool.query(`DELETE FROM weekly_posts WHERE week_key = '2026-W99'`);
  });
});

describe("persona replies and tags switches at the publish boundaries", () => {
  let store: Store;
  let persona: RuntimePersona;
  const snapshot = () => ({
    id: persona.snapshot.pack.id,
    version: persona.snapshot.pack.version,
    hash: persona.snapshot.snapshotHash,
  });

  beforeAll(async () => {
    store = new Store(url);
    await store.migrate();
    persona = loadRuntimePersona({ appUrl: "https://pubky.app" });
    await store.pool.query("DELETE FROM persona_switches WHERE persona_id = $1", [persona.snapshot.pack.id]);
  });
  afterEach(async () => {
    await store.pool.query("DELETE FROM persona_switches WHERE persona_id = $1", [persona.snapshot.pack.id]);
  });
  afterAll(async () => {
    await store.close();
  });

  it("production hooks read the publishing persona's switches and fail closed without a store", async () => {
    const hooks = createRunPublishHooks(() => store, persona);
    expect(await hooks.personaSwitchOn!("replies")).toBe(false);
    expect(await hooks.personaSwitchOn!("tags")).toBe(false);
    await store.setPersonaSwitch("jeb", "replies", true, "publish-test");
    expect(await hooks.personaSwitchOn!("replies")).toBe(true);
    expect(await hooks.personaSwitchOn!("tags")).toBe(false);
    await store.setPersonaSwitch("jeb", "replies", false, "publish-test");
    await store.setPersonaSwitch("jeb", "global", true, "publish-test");
    expect(await hooks.personaSwitchOn!("replies")).toBe(true);
    expect(await hooks.personaSwitchOn!("tags")).toBe(true);
    expect(await createRunPublishHooks(() => null, persona).personaSwitchOn!("replies")).toBe(true);
    expect(createRunPublishHooks(() => store).personaSwitchOn).toBeUndefined();
  });

  it("the persona replies switch refuses the reply before any PUT and publishes once it clears", async () => {
    await failQueuedPublish(store);
    const key = "pubky://gggggggggggggggggggggggggggggggggggggggggggggggggggg/pub/pubky.app/posts/PERSONAREPLY1";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({ mentionKey: key, parentUri: key, content: "hello", evidenceId: null });
    const row = await store.claimPublish(JEB_PUBKY, 5);
    expect(row?.mention_key).toBe(key);
    const hooks = createRunPublishHooks(() => store, persona);
    const t = new FakeTransport();
    await store.setPersonaSwitch("jeb", "replies", true, "publish-test");
    await expect(enginePublishOne(store, t, cfg, { ...row!, persona_snapshot: snapshot() }, hooks)).rejects.toThrow(
      /replies switch on/,
    );
    expect(t.puts).toBe(0);
    await store.setPersonaSwitch("jeb", "replies", false, "publish-test");
    await enginePublishOne(store, t, cfg, { ...row!, persona_snapshot: snapshot() }, hooks);
    expect(t.puts).toBe(1);
    expect((await store.get(key))?.status).toBe("published");
  });

  it("the persona tags switch blocks tag PUTs without consuming an attempt", async () => {
    await failQueuedPublish(store);
    const key = "pubky://hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh/pub/pubky.app/posts/PERSONATAGS01";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    await store.pool.query(
      "UPDATE publish_requests SET tag_uris = '[]'::jsonb WHERE status = 'published' AND tag_uris IS NULL",
    );
    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({
      mentionKey: key,
      parentUri: key,
      content: "hello",
      evidenceId: null,
      categories: ["answer"],
    });
    const hooks = createRunPublishHooks(() => store, persona);
    const transport = new TagAwareTransport();
    const row = await store.claimPublish(JEB_PUBKY, 5);
    await enginePublishOne(store, transport, tagCfg, { ...row!, persona_snapshot: snapshot() }, hooks);
    const pending = await store.claimPendingTags(JEB_PUBKY, TAG_MAX_ATTEMPTS);
    expect(pending?.mention_key).toBe(key);
    await store.setPersonaSwitch("jeb", "tags", true, "publish-test");
    await expect(engineTagOne(store, transport, tagCfg, pending!, { tagVocabulary: [] }, hooks)).rejects.toBeInstanceOf(
      TagsBlockedError,
    );
    expect(transport.tagPuts).toHaveLength(0);
    const blocked = await store.pool.query<{ tag_uris: unknown; tag_attempts: number }>(
      "SELECT tag_uris, tag_attempts FROM publish_requests WHERE mention_key = $1",
      [key],
    );
    expect(blocked.rows[0]).toEqual({ tag_uris: null, tag_attempts: 0 });
    await store.setPersonaSwitch("jeb", "tags", false, "publish-test");
    await engineTagOne(store, transport, tagCfg, pending!, { tagVocabulary: [] }, hooks);
    expect(transport.tagPuts).toHaveLength(1);
  });
});

describe("pre-cutover publisher safety: pause deferral, identity check, and secret isolation", () => {
  let store: Store;
  const persona = loadRuntimePersona({ appUrl: "https://pubky.app" });

  beforeAll(async () => {
    store = new Store(url);
    await store.migrate();
  });

  afterEach(async () => {
    await store.setSwitch("global", false);
    await store.pool.query("UPDATE kill_switch SET disabled = FALSE WHERE id = 1");
    delete process.env.JEB_GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  });

  afterAll(async () => {
    await store.close();
  });

  it("paused publish_requests at attempts=4 (max=5) never burn retries to failed, do zero network I/O, and publish once after resume", async () => {
    await failQueuedPublish(store);
    const key = "pubky://pppppppppppppppppppppppppppppppppppppppppppppppppppp/pub/pubky.app/posts/PAUSEDDEFER01";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM evidence WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);

    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    const evId = await store.insertEvidence({
      mentionKey: key,
      intent: "answer",
      toolTrace: personaSnapshotTrace(personaWorkSnapshot(persona)),
      sources: [],
      model: "canned",
      tokens: 1,
      latencyMs: 1,
    });
    await store.insertPublishRequest({
      mentionKey: key,
      parentUri: key,
      content: "paused reply must survive maintenance",
      evidenceId: evId,
    });
    await store.pool.query(
      `UPDATE publish_requests
         SET status = 'retry', attempts = 4, reserving_claims = 4, next_attempt_at = now() - interval '1 second'
       WHERE mention_key = $1`,
      [key],
    );

    await store.setSwitch("global", true);
    let listCalls = 0;
    const t = new FakeTransport();
    const origList = t.listPosts.bind(t);
    t.listPosts = async () => {
      listCalls += 1;
      return origList();
    };
    const loopCfg = {
      disabledEnv: false,
      maxPublishAttempts: 5,
      publishStaleMs: 120_000,
      selfTags: false,
      databaseUrl: url,
      nexusUrl: "https://nexus.staging.pubky.app",
      writerEpoch: "v0" as const,
      secretKeyHex: "00".repeat(32),
      appUrl: "https://pubky.app",
    } as Config;

    t.botPk = JEB_PUBKY;
    const stop = await runPublish(loopCfg, { transport: t });
    try {
      await new Promise((res) => setTimeout(res, 250));
      const whilePaused = await store.pool.query<{ status: string; attempts: number; reserving_claims: number }>(
        "SELECT status, attempts, reserving_claims FROM publish_requests WHERE mention_key = $1",
        [key],
      );
      expect(whilePaused.rows[0]?.status).toBe("retry");
      expect(whilePaused.rows[0]?.attempts).toBe(4);
      expect(whilePaused.rows[0]?.reserving_claims).toBe(4);
      expect(t.puts, "zero network PUTs while paused").toBe(0);
      expect(listCalls, "zero network listPosts reads while paused").toBe(0);

      await store.setSwitch("global", false);
      await store.pool.query("UPDATE kill_switch SET disabled = FALSE WHERE id = 1");
      await store.pool.query(
        "UPDATE publish_requests SET next_attempt_at = now() - interval '1 second' WHERE mention_key = $1",
        [key],
      );
      const pubDeadline = Date.now() + 5_000;
      let published = false;
      while (Date.now() < pubDeadline) {
        const cur = await store.pool.query<{ status: string }>(
          "SELECT status FROM publish_requests WHERE mention_key = $1",
          [key],
        );
        if (cur.rows[0]?.status === "published") {
          published = true;
          break;
        }
        await new Promise((res) => setTimeout(res, 25));
      }
      expect(published).toBe(true);
      expect(t.puts).toBe(1);
    } finally {
      await stop();
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
      await store.pool.query("DELETE FROM evidence WHERE mention_key = $1", [key]);
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    }
  });

  it("skips 18 older paused proactive/collection rows at claim time so an allowed reply and weekly post progress without starvation", async () => {
    await failQueuedPublish(store);
    const pausedKeys: string[] = [];
    const replyKey = "pubky://vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv/pub/pubky.app/posts/ALLOWEDREPLY1";
    const weekKey = "2026-W96";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [replyKey]);
    await store.pool.query("DELETE FROM evidence WHERE mention_key = $1", [replyKey]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [replyKey]);
    await store.pool.query("DELETE FROM weekly_posts WHERE week_key = $1", [weekKey]);

    for (let i = 0; i < 18; i++) {
      const queued = await enqueueStandalonePost(store, {
        content: `paused standalone post #${i}`,
        kind: "short",
        approvedBy: "op",
      });
      pausedKeys.push(queued.mentionKey);
    }

    expect(await store.claim(replyKey, "author", "bot")).toBe("claimed");
    const evId = await store.insertEvidence({
      mentionKey: replyKey,
      intent: "answer",
      toolTrace: personaSnapshotTrace(personaWorkSnapshot(persona)),
      sources: [],
      model: "canned",
      tokens: 1,
      latencyMs: 1,
    });
    await store.insertPublishRequest({
      mentionKey: replyKey,
      parentUri: replyKey,
      content: "allowed reply must not starve behind 18 paused rows",
      evidenceId: evId,
    });
    const weekly = await enqueueStandalonePost(store, {
      content: "allowed weekly post must not starve behind 18 paused rows",
      kind: "short",
      approvedBy: "weekly",
    });
    await store.pool.query(
      `INSERT INTO weekly_posts (series, week_key, status, mention_key)
       VALUES ('feedback', $1, 'queued', $2)`,
      [weekKey, weekly.mentionKey],
    );

    await store.setSwitch("proactive", true);
    await store.setSwitch("collections", true);
    const t = new FakeTransport();
    const loopCfg = {
      disabledEnv: false,
      maxPublishAttempts: 5,
      publishStaleMs: 120_000,
      selfTags: false,
      databaseUrl: url,
      nexusUrl: "https://nexus.staging.pubky.app",
      writerEpoch: "v0" as const,
      secretKeyHex: "00".repeat(32),
      appUrl: "https://pubky.app",
    } as Config;

    t.botPk = JEB_PUBKY;
    const stop = await runPublish(loopCfg, { transport: t });
    try {
      const deadline = Date.now() + 5_000;
      let bothPublished = false;
      while (Date.now() < deadline) {
        const res = await store.pool.query<{ mention_key: string; status: string }>(
          "SELECT mention_key, status FROM publish_requests WHERE mention_key = ANY($1::text[])",
          [[replyKey, weekly.mentionKey]],
        );
        if (res.rows.length === 2 && res.rows.every((r) => r.status === "published")) {
          bothPublished = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(bothPublished).toBe(true);
      expect(t.puts).toBe(2);

      const pausedRows = await store.pool.query<{ status: string; attempts: number }>(
        "SELECT status, attempts FROM publish_requests WHERE mention_key = ANY($1::text[])",
        [pausedKeys],
      );
      expect(pausedRows.rows).toHaveLength(18);
      for (const r of pausedRows.rows) {
        expect(r.status).toBe("queued");
        expect(r.attempts).toBe(0);
      }
    } finally {
      await stop();
      await store.setSwitch("proactive", false);
      await store.setSwitch("collections", false);
      await store.pool.query("DELETE FROM weekly_posts WHERE week_key = $1", [weekKey]);
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key = ANY($1::text[])", [
        [...pausedKeys, replyKey, weekly.mentionKey],
      ]);
      await store.pool.query("DELETE FROM evidence WHERE mention_key = $1", [replyKey]);
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [replyKey]);
      await store.pool.query("DELETE FROM published WHERE publish_request_id IS NOT NULL");
    }
  });

  it("switch flip after claim under hard pause defers with zero I/O, preserving write_target and undoing both counters", async () => {
    await failQueuedPublish(store);
    const key = "pubky://qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq/pub/pubky.app/posts/PAUSEDERR0001";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({ mentionKey: key, parentUri: key, content: "hi", evidenceId: null });
    const row = (await store.claimPublish(JEB_PUBKY, 5))!;
    const reservedTarget = {
      owner: "a".repeat(52),
      epoch: "v0" as const,
      id: "00364J7PD0001",
      editId: "00364J7PD0001",
      base: null,
      before: null,
      digest: "d".repeat(64),
    };
    await store.reserveWriteTarget(row.id, row.attempts, reservedTarget, undefined, row.claim_token);

    let listCalls = 0;
    let getCalls = 0;
    const t = new FakeTransport();
    t.listPosts = async () => {
      listCalls += 1;
      return [];
    };
    t.getJson = async () => {
      getCalls += 1;
      return null;
    };
    await store.setSwitch("global", true);
    try {
      await expect(publishOne(store, t, cfg, { ...row, write_target: reservedTarget })).rejects.toBeInstanceOf(
        PublishBlockedError,
      );
      expect(listCalls).toBe(0);
      expect(getCalls).toBe(0);
      expect(t.puts).toBe(0);
      expect(
        await store.markPublishDeferred(
          row.id,
          row.attempts,
          "PublishBlockedError: replies switch on",
          row.claim_token,
        ),
      ).toBe(1);
      const after = await store.pool.query<{
        status: string;
        attempts: number;
        reserving_claims: number;
        write_target: unknown;
      }>("SELECT status, attempts, reserving_claims, write_target FROM publish_requests WHERE id = $1", [row.id]);
      expect(after.rows[0]).toEqual({
        status: "retry",
        attempts: 0,
        reserving_claims: 0,
        write_target: reservedTarget,
      });
    } finally {
      await store.setSwitch("global", false);
      await store.pool.query("UPDATE kill_switch SET disabled = FALSE WHERE id = 1");
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    }
  });

  it("replies-only soft pause confirms an already-PUT write_target read-only without another PUT, and defers if absent", async () => {
    await failQueuedPublish(store);
    const confirmedKey =
      "pubky://wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww/pub/pubky.app/posts/SOFTCONFIRM01";
    const absentKey = "pubky://wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww/pub/pubky.app/posts/SOFTABSENT001";
    for (const k of [confirmedKey, absentKey]) {
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [k]);
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [k]);
    }
    const { prepareWrite } = await import("./engine/publish/post-write.js");
    const { buildReplyPost } = await import("./engine/publish/post.js");

    expect(await store.claim(confirmedKey, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({
      mentionKey: confirmedKey,
      parentUri: confirmedKey,
      content: "already sent",
      evidenceId: null,
    });
    const row1 = (await store.claimPublish(JEB_PUBKY, 5))!;
    const tConfirmed = new FakeTransport();
    const target1 = await prepareWrite(
      tConfirmed,
      { type: "reply", parent: confirmedKey, content: "already sent" },
      "v0",
    );
    await store.reserveWriteTarget(row1.id, row1.attempts, target1, undefined, row1.claim_token);
    const built1 = buildReplyPost(tConfirmed.botPk, confirmedKey, "already sent", target1.id);
    tConfirmed.getJson = async (p?: string) => (p === built1.path ? built1.json : null);

    // Enable replies-only soft pause (NOT global, NOT kill_switch).
    await store.pool.query(
      "INSERT INTO switches (name, on_flag) VALUES ('replies', TRUE) ON CONFLICT (name) DO UPDATE SET on_flag = TRUE",
    );
    await store.pool.query("UPDATE kill_switch SET disabled = FALSE WHERE id = 1");

    try {
      await publishOne(store, tConfirmed, cfg, { ...row1, write_target: target1 });
      expect(tConfirmed.puts, "read-only confirmation must not issue another PUT").toBe(0);
      const mention = await store.get(confirmedKey);
      expect(mention?.status).toBe("published");
      expect(mention?.reply_uri).toBe(`pubky://${tConfirmed.botPk}/pub/pubky.app/posts/${target1.id}`);

      expect(await store.claim(absentKey, "author", "bot")).toBe("claimed");
      await store.insertPublishRequest({
        mentionKey: absentKey,
        parentUri: absentKey,
        content: "never sent",
        evidenceId: null,
      });
      const row2 = (await store.claimPublish(JEB_PUBKY, 5))!;
      const tAbsent = new FakeTransport();
      tAbsent.getJson = async () => {
        throw Object.assign(new Error("Not Found"), { status: 404 });
      };
      const target2 = await prepareWrite(tAbsent, { type: "reply", parent: absentKey, content: "never sent" }, "v0");
      await store.reserveWriteTarget(row2.id, row2.attempts, target2, undefined, row2.claim_token);
      await expect(publishOne(store, tAbsent, cfg, { ...row2, write_target: target2 })).rejects.toBeInstanceOf(
        PublishBlockedError,
      );
      expect(tAbsent.puts).toBe(0);
      await store.markPublishDeferred(
        row2.id,
        row2.attempts,
        "PublishBlockedError: replies switch on",
        row2.claim_token,
      );
      const afterAbsent = await store.pool.query<{
        status: string;
        attempts: number;
        reserving_claims: number;
        write_target: unknown;
      }>("SELECT status, attempts, reserving_claims, write_target FROM publish_requests WHERE id = $1", [row2.id]);
      expect(afterAbsent.rows[0]).toEqual({
        status: "retry",
        attempts: 0,
        reserving_claims: 0,
        write_target: target2,
      });
    } finally {
      await store.pool.query("DELETE FROM switches WHERE name = 'replies'");
      for (const k of [confirmedKey, absentKey]) {
        await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [k]);
        await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [k]);
      }
    }
  });

  it("runPublish fails fast on JEB_BOT_PK mismatch before opening store or transport", async () => {
    const secretHex = "55".repeat(32);
    const wrongPk = publicBotPk("66".repeat(32));
    let storeCreated = false;
    await expect(
      runPublish({
        disabledEnv: false,
        maxPublishAttempts: 5,
        databaseUrl: url,
        nexusUrl: "https://nexus.staging.pubky.app",
        writerEpoch: "v0" as const,
        secretKeyHex: secretHex,
        botPk: wrongPk,
      } as Config),
    ).rejects.toThrow(/JEB_BOT_PK/);

    const { runPublish: engineRunPublishDirect } = await import("./engine/publish/publisher.js");
    await expect(
      engineRunPublishDirect(
        {
          disabledEnv: false,
          maxPublishAttempts: 5,
          databaseUrl: url,
          nexusUrl: "https://nexus.staging.pubky.app",
          writerEpoch: "v0",
          secretKeyHex: secretHex,
          botPk: wrongPk,
        },
        {
          createStore: () => {
            storeCreated = true;
            return store;
          },
          listenHealth: () => {
            throw new Error("should not listen");
          },
          listenAdmin: () => {
            throw new Error("should not listen");
          },
          closeServer: async () => undefined,
          hooks: createRunPublishHooks(() => store, persona),
        },
      ),
    ).rejects.toThrow(/JEB_BOT_PK/);
    expect(storeCreated).toBe(false);
  });

  it("recovers crash on claim 4 -> 5 even when operator resumes before the 120s stale lease expires (publish_requests + artifact_tags)", async () => {
    await failQueuedPublish(store);
    const key = "pubky://rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr/pub/pubky.app/posts/CRASHDEFER001";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM evidence WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [key]);

    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    const evId = await store.insertEvidence({
      mentionKey: key,
      intent: "answer",
      toolTrace: personaSnapshotTrace(personaWorkSnapshot(persona)),
      sources: [],
      model: "canned",
      tokens: 1,
      latencyMs: 1,
    });
    await store.insertPublishRequest({
      mentionKey: key,
      parentUri: key,
      content: "crashed on claim 4->5 then resumed before stale expiry",
      evidenceId: evId,
    });
    await store.pool.query(
      `UPDATE publish_requests
         SET status = 'retry', attempts = 4, reserving_claims = 4, next_attempt_at = now() - interval '1 second'
       WHERE mention_key = $1`,
      [key],
    );
    await store.insertArtifactTag({ postUri: key, label: "release-notes", approvedBy: "op" });
    await store.pool.query(
      `UPDATE artifact_tags
         SET status = 'retry', attempts = $2, next_attempt_at = now() - interval '1 second'
       WHERE post_uri = $1`,
      [key, TAG_MAX_ATTEMPTS - 1],
    );

    const claimedPub = (await store.claimPublish(JEB_PUBKY, 5, 60_000))!;
    expect(claimedPub.attempts).toBe(5);
    const claimedTag = (await store.claimPendingArtifactTag(JEB_PUBKY, TAG_MAX_ATTEMPTS, 60_000))!;
    expect(claimedTag.attempts).toBe(TAG_MAX_ATTEMPTS);

    // Operator clears pause switches BEFORE stale lease expires; then lease expires.
    await store.setSwitch("global", false);
    await store.pool.query("UPDATE kill_switch SET disabled = FALSE WHERE id = 1");
    await store.pool.query("UPDATE publish_requests SET updated_at = now() - interval '5 minutes' WHERE id = $1", [
      claimedPub.id,
    ]);
    await store.pool.query("UPDATE artifact_tags SET updated_at = now() - interval '5 minutes' WHERE id = $1", [
      claimedTag.id,
    ]);

    const t = new FakeTransport();
    const loopCfg = {
      disabledEnv: false,
      maxPublishAttempts: 5,
      publishStaleMs: 60_000,
      selfTags: false,
      databaseUrl: url,
      nexusUrl: "https://nexus.staging.pubky.app",
      writerEpoch: "v0" as const,
      secretKeyHex: "00".repeat(32),
      appUrl: "https://pubky.app",
    } as Config;

    t.botPk = JEB_PUBKY;
    const stop = await runPublish(loopCfg, { transport: t });
    try {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const pub = await store.pool.query<{ status: string }>("SELECT status FROM publish_requests WHERE id = $1", [
          claimedPub.id,
        ]);
        const tag = await store.pool.query<{ status: string }>("SELECT status FROM artifact_tags WHERE id = $1", [
          claimedTag.id,
        ]);
        if (pub.rows[0]?.status === "published" && tag.rows[0]?.status === "published") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const pubFinal = await store.pool.query<{ status: string; attempts: number; reserving_claims: number }>(
        "SELECT status, attempts, reserving_claims FROM publish_requests WHERE id = $1",
        [claimedPub.id],
      );
      const tagFinal = await store.pool.query<{ status: string; attempts: number }>(
        "SELECT status, attempts FROM artifact_tags WHERE id = $1",
        [claimedTag.id],
      );
      expect(pubFinal.rows[0]).toEqual({ status: "published", attempts: 5, reserving_claims: 5 });
      expect(tagFinal.rows[0]).toEqual({ status: "published", attempts: TAG_MAX_ATTEMPTS });
      expect(t.puts).toBe(2);
    } finally {
      await stop();
      await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [key]);
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
      await store.pool.query("DELETE FROM evidence WHERE mention_key = $1", [key]);
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    }
  });

  it("rejects late results after an interrupted claim reuses the same attempt count", async () => {
    await failQueuedPublish(store);
    const key = "pubky://ssssssssssssssssssssssssssssssssssssssssssssssssssss/pub/pubky.app/posts/DEFERGUARD001";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [key]);
    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    await store.insertPublishRequest({ mentionKey: key, parentUri: key, content: "guarded", evidenceId: null });
    await store.insertArtifactTag({ postUri: key, label: "release-notes", approvedBy: "op" });

    try {
      const workerA = (await store.claimPublish(JEB_PUBKY, 5, 60_000))!;
      await store.pool.query("UPDATE publish_requests SET updated_at = now() - interval '5 minutes' WHERE id = $1", [
        workerA.id,
      ]);
      expect(await store.reclaimUnstartedStalePublishes(JEB_PUBKY, 60_000)).toBe(1);
      const workerB = (await store.claimPublish(JEB_PUBKY, 5, 60_000))!;
      expect(workerB.attempts).toBe(workerA.attempts);
      expect(workerB.claim_token).not.toBe(workerA.claim_token);

      // Worker A's late results must not overwrite worker B's active claim.
      expect(
        await store.markPublishDone(workerA.id, {
          attempt: workerA.attempts,
          replyUri: "stale",
          claimToken: workerA.claim_token,
        }),
      ).toBe(false);
      expect((await store.get(key))?.reply_uri).toBeNull();
      await store.markPublishRetry(workerA.id, "late retry", workerA.attempts, workerA.claim_token);
      await store.markPublishFailed(workerA.id, "late failure", workerA.attempts, workerA.claim_token);
      await store.markPublishFailedAuth(workerA.id, "late auth failure", workerA.attempts, workerA.claim_token);
      await store.holdPublish(workerA.id, workerA.attempts, "late hold", workerA.claim_token);
      expect(
        await store.markPublishDeferred(
          workerA.id,
          workerA.attempts,
          "PublishBlockedError: replies switch on",
          workerA.claim_token,
        ),
      ).toBe(0);
      const curPub = await store.pool.query<{ status: string; attempts: number }>(
        "SELECT status, attempts FROM publish_requests WHERE id = $1",
        [workerB.id],
      );
      expect(curPub.rows[0]).toEqual({ status: "publishing", attempts: 1 });

      // Same two-claim fencing proof for artifact_tags.
      const tagA = (await store.claimPendingArtifactTag(JEB_PUBKY, TAG_MAX_ATTEMPTS, 60_000))!;
      await store.pool.query("UPDATE artifact_tags SET updated_at = now() - interval '5 minutes' WHERE id = $1", [
        tagA.id,
      ]);
      await store.withArtifactTag(key, "release-notes", async (tag) => {
        expect(tag?.id).toBe(tagA.id);
        expect(await store.reclaimUnstartedStaleArtifactTags(JEB_PUBKY, 60_000)).toBe(0);
        expect(await store.claimPendingArtifactTag(JEB_PUBKY, TAG_MAX_ATTEMPTS, 60_000)).toBeNull();
        expect(await store.failExhaustedArtifactTags(JEB_PUBKY, 1, 60_000)).toBe(0);
      });
      expect(await store.reclaimUnstartedStaleArtifactTags(JEB_PUBKY, 60_000)).toBe(1);
      const tagB = (await store.claimPendingArtifactTag(JEB_PUBKY, TAG_MAX_ATTEMPTS, 60_000))!;
      expect(tagB.claim_token).not.toBe(tagA.claim_token);
      await expect(store.markArtifactTagSendStarted(tagA.id, tagA.attempts, tagA.claim_token)).rejects.toThrow(
        "claim was superseded",
      );
      expect(await store.markArtifactTagDone(tagA.id, "stale", tagA.claim_token)).toBe(0);
      await store.markArtifactTagRetry(tagA.id, "late retry", tagA.attempts, tagA.claim_token);
      await store.markArtifactTagFailed(tagA.id, "late failure", tagA.claim_token);
      expect(
        await store.markArtifactTagDeferUnanswered(
          tagA.id,
          "TagsBlockedError: replies switch on",
          tagA.attempts,
          tagA.claim_token,
        ),
      ).toBe(0);
      const curTag = await store.pool.query<{ status: string; attempts: number }>(
        "SELECT status, attempts FROM artifact_tags WHERE id = $1",
        [tagB.id],
      );
      expect(curTag.rows[0]).toEqual({ status: "publishing", attempts: 1 });

      for (const terminal of ["failed", "failed_auth", "superseded", "published"] as const) {
        await store.pool.query("UPDATE publish_requests SET status = $2, attempts = 3 WHERE id = $1", [
          workerB.id,
          terminal,
        ]);
        const affected = await store.markPublishDeferred(
          workerB.id,
          3,
          "PublishBlockedError: replies switch on",
          workerB.claim_token,
        );
        expect(affected, `status=${terminal} must not be overwritten`).toBe(0);
      }
    } finally {
      await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [key]);
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    }
  });

  it("marks a failed final artifact tag PUT at 3/3 failed even when only persona replies is paused", async () => {
    await failQueuedPublish(store);
    const key = "pubky://uuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu/pub/pubky.app/posts/TAGPAUSEALIGN";
    await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [key]);
    await store.pool.query("DELETE FROM persona_switches WHERE persona_id = 'jeb'");
    await store.insertArtifactTag({ postUri: key, label: "release-notes", approvedBy: "op" });
    await store.pool.query(
      `UPDATE artifact_tags
         SET status = 'retry', attempts = $2, next_attempt_at = now() - interval '1 second'
       WHERE post_uri = $1`,
      [key, TAG_MAX_ATTEMPTS],
    );
    await store.setPersonaSwitch("jeb", "replies", true, "publish-test");
    const t = new FakeTransport();
    const loopCfg = {
      disabledEnv: false,
      maxPublishAttempts: 5,
      publishStaleMs: 120_000,
      selfTags: false,
      databaseUrl: url,
      nexusUrl: "https://nexus.staging.pubky.app",
      writerEpoch: "v0" as const,
      secretKeyHex: "00".repeat(32),
      appUrl: "https://pubky.app",
    } as Config;

    t.botPk = JEB_PUBKY;
    const stop = await runPublish(loopCfg, { transport: t });
    try {
      const deadline = Date.now() + 5_000;
      let markedFailed = false;
      while (Date.now() < deadline) {
        const cur = await store.pool.query<{ status: string }>("SELECT status FROM artifact_tags WHERE post_uri = $1", [
          key,
        ]);
        if (cur.rows[0]?.status === "failed") {
          markedFailed = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(markedFailed).toBe(true);
      expect(t.puts).toBe(0);
    } finally {
      await stop();
      await store.pool.query("DELETE FROM persona_switches WHERE persona_id = 'jeb'");
      await store.pool.query("DELETE FROM artifact_tags WHERE post_uri = $1", [key]);
    }
  });

  it("hard pause (JEB_DISABLED=1, global, kill_switch) skips writerEpoch() and reauth() with zero transport I/O, even from authFailed state, and resumes cleanly", async () => {
    await failQueuedPublish(store);
    const key = "pubky://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz/pub/pubky.app/posts/HARDPAUSEIO01";
    await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM evidence WHERE mention_key = $1", [key]);
    await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);

    expect(await store.claim(key, "author", "bot")).toBe("claimed");
    const evId = await store.insertEvidence({
      mentionKey: key,
      intent: "answer",
      toolTrace: personaSnapshotTrace(personaWorkSnapshot(persona)),
      sources: [],
      model: "canned",
      tokens: 1,
      latencyMs: 1,
    });
    await store.insertPublishRequest({
      mentionKey: key,
      parentUri: key,
      content: "must wait until hard pause clears without any transport I/O",
      evidenceId: evId,
    });

    const modes = [
      { label: "JEB_DISABLED=1", disabledEnv: true, setDb: async () => undefined },
      { label: "switches.global", disabledEnv: false, setDb: async () => store.setSwitch("global", true) },
      {
        label: "kill_switch",
        disabledEnv: false,
        setDb: async () => {
          await store.pool.query("UPDATE kill_switch SET disabled = TRUE WHERE id = 1");
        },
      },
    ];

    try {
      for (const mode of modes) {
        await store.setSwitch("global", false);
        await store.pool.query("UPDATE kill_switch SET disabled = FALSE WHERE id = 1");
        await mode.setDb();

        let writerEpochCalls = 0;
        let reauthCalls = 0;
        let getCalls = 0;
        let listCalls = 0;
        const t = new FakeTransport();
        t.writerEpoch = async () => {
          writerEpochCalls += 1;
          return "v0";
        };
        t.reauth = async () => {
          reauthCalls += 1;
        };
        t.getJson = async () => {
          getCalls += 1;
          return null;
        };
        t.listPosts = async () => {
          listCalls += 1;
          return [];
        };

        t.botPk = JEB_PUBKY;
        const stop = await runPublish(
          {
            disabledEnv: mode.disabledEnv,
            maxPublishAttempts: 5,
            publishStaleMs: 120_000,
            selfTags: false,
            databaseUrl: url,
            nexusUrl: "https://nexus.staging.pubky.app",
            writerEpoch: "v0" as const,
            secretKeyHex: "00".repeat(32),
            appUrl: "https://pubky.app",
          } as Config,
          { transport: t },
        );
        try {
          await new Promise((r) => setTimeout(r, 250));
          expect(writerEpochCalls, `${mode.label}: writerEpoch must not run`).toBe(0);
          expect(reauthCalls, `${mode.label}: reauth must not run`).toBe(0);
          expect(getCalls, `${mode.label}: getJson must not run`).toBe(0);
          expect(listCalls, `${mode.label}: listPosts must not run`).toBe(0);
          expect(t.puts, `${mode.label}: putJson must not run`).toBe(0);
        } finally {
          await stop();
        }
      }

      // Now prove an already-authFailed publisher stops calling reauth() and writerEpoch()
      // across multiple WRITER_EPOCH_PROBE_MS cycles while hard-paused, and resumes cleanly when cleared.
      vi.useFakeTimers();
      const mockStore = new Store(url);
      let globalPaused = false;
      vi.spyOn(mockStore, "migrate").mockResolvedValue();
      vi.spyOn(mockStore, "killSwitchOn").mockResolvedValue(false);
      vi.spyOn(mockStore, "globalSwitchOn").mockImplementation(async () => globalPaused);
      vi.spyOn(mockStore, "switchOn").mockImplementation(async (name) => (name === "global" ? globalPaused : false));
      vi.spyOn(mockStore, "reclaimUnstartedStalePublishes").mockResolvedValue(0);
      vi.spyOn(mockStore, "reclaimUnstartedStaleArtifactTags").mockResolvedValue(0);
      vi.spyOn(mockStore, "failExhaustedPublishes").mockResolvedValue(0);
      vi.spyOn(mockStore, "failExhaustedArtifactTags").mockResolvedValue(0);
      const claimSpy = vi.spyOn(mockStore, "claimPublish").mockResolvedValue(null);
      vi.spyOn(mockStore, "claimPendingTags").mockResolvedValue(null);
      vi.spyOn(mockStore, "claimPendingArtifactTag").mockResolvedValue(null);

      let writerEpochCalls = 0;
      let reauthCalls = 0;
      let failAuth = true;
      const t = new FakeTransport();
      t.writerEpoch = async () => {
        writerEpochCalls += 1;
        if (failAuth) throw { data: { statusCode: 401 } };
        return "v0";
      };
      t.reauth = async () => {
        reauthCalls += 1;
        if (failAuth) throw new Error("reauth blocked while testing authFailed");
      };

      const stop = await runPublishLoop(
        {
          disabledEnv: false,
          maxPublishAttempts: 5,
          publishStaleMs: 120_000,
          selfTags: false,
          databaseUrl: url,
          nexusUrl: "https://nexus.staging.pubky.app",
          writerEpoch: "v0",
        },
        {
          transport: t,
          createStore: () => mockStore,
          hooks: createRunPublishHooks(() => null),
          listenHealth: () => {
            throw new Error("unexpected health listener");
          },
          listenAdmin: () => {
            throw new Error("unexpected admin listener");
          },
          closeServer: async () => undefined,
        },
      );
      try {
        // Initial unpaused tick hits 401 on writerEpoch -> invokes renewSession -> sets authFailed=true.
        await vi.advanceTimersByTimeAsync(0);
        expect(writerEpochCalls).toBe(1);
        expect(reauthCalls).toBe(1);
        expect(claimSpy).not.toHaveBeenCalled();

        // Engage hard pause; across 3 full WRITER_EPOCH_PROBE_MS cycles, zero reauth or writerEpoch calls may occur.
        globalPaused = true;
        await vi.advanceTimersByTimeAsync(WRITER_EPOCH_PROBE_MS * 3);
        expect(writerEpochCalls).toBe(1);
        expect(reauthCalls).toBe(1);
        expect(claimSpy).not.toHaveBeenCalled();

        // Clear hard pause and allow auth to succeed; next probe cycle reauthenticates, confirms writerEpoch, and claims.
        failAuth = false;
        globalPaused = false;
        await vi.advanceTimersByTimeAsync(WRITER_EPOCH_PROBE_MS);
        expect(reauthCalls).toBe(2);
        expect(writerEpochCalls).toBe(2);
        expect(claimSpy).toHaveBeenCalledTimes(1);
      } finally {
        await stop();
        vi.useRealTimers();
      }
    } finally {
      await store.setSwitch("global", false);
      await store.pool.query("UPDATE kill_switch SET disabled = FALSE WHERE id = 1");
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [key]);
      await store.pool.query("DELETE FROM evidence WHERE mention_key = $1", [key]);
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [key]);
    }
  });

  it.each([
    ["JEB_GITHUB_TOKEN", "test-github-token-forbidden"],
    ["JEB_GITHUB_TOKEN", ""],
    ["GITHUB_TOKEN", "test-github-token-forbidden"],
    ["GITHUB_TOKEN", ""],
    ["GH_TOKEN", "test-github-token-forbidden"],
    ["GH_TOKEN", ""],
  ])("runPublish refuses direct boot when %s=%j is present in process.env", async (name, value) => {
    process.env[name] = value;
    const t = new FakeTransport();
    await expect(
      runPublish(
        {
          disabledEnv: true,
          maxPublishAttempts: 5,
          databaseUrl: url,
          nexusUrl: "https://nexus.staging.pubky.app",
          writerEpoch: "v0" as const,
          secretKeyHex: "00".repeat(32),
        } as Config,
        { transport: t },
      ),
    ).rejects.toThrow(new RegExp(name));
  });
});
