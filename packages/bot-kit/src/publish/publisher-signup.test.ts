import { afterEach, expect, it, vi } from "vitest";
import * as home from "./homeserver.js";
import { runPublish, WRITER_EPOCH_PROBE_MS, type PublishStore, type PublishHooks } from "./publisher.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("does not replay a spent invitation when the resumed publisher retries a failed sign-in", async () => {
  vi.useFakeTimers();
  vi.stubEnv("JEB_SIGNUP_TOKEN", "once");
  const secretKeyHex = "55".repeat(32);
  const botPk = home.publicBotPk(secretKeyHex);
  const expectedKeys: (string | undefined)[] = [];
  let paused = true;
  const store = {
    migrate: async () => {},
    close: async () => {},
    globalSwitchOn: async () => paused,
  } as unknown as PublishStore;
  const hooks = { envSwitchOn: () => false, incrementAuthFailed: () => {} } as unknown as PublishHooks;
  const signup = vi.fn<home.SigninSigner["signup"]>().mockResolvedValue(undefined);
  const missing = new Error("not registered");
  const signin = vi
    .fn<home.SigninSigner["signin"]>()
    .mockRejectedValueOnce(missing)
    .mockRejectedValueOnce(new Error("timeout"))
    .mockRejectedValue(missing);
  const open = vi.spyOn(home, "openTransport").mockImplementation(async (opts) => {
    expectedKeys.push(opts.expectedBotPk);
    await home.signinOrSignup({ signup, signin }, opts, "test", (key) => key);
    throw new Error("Unexpected successful login");
  });
  const stop = await runPublish(
    {
      databaseUrl: "unused",
      secretKeyHex,
      homeserverPk: "test",
      signupToken: "once",
      nexusUrl: "http://localhost",
      writerEpoch: "v0",
      disabledEnv: false,
      maxPublishAttempts: 5,
    },
    {
      createStore: () => store,
      hooks,
      closeServer: async () => {},
      listenAdmin: () => {
        throw new Error("unexpected admin listener");
      },
      listenHealth: () => {
        throw new Error("unexpected health listener");
      },
    },
  );
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(open).not.toHaveBeenCalled();
    paused = false;
    await vi.advanceTimersByTimeAsync(WRITER_EPOCH_PROBE_MS + 100);
    expect(expectedKeys).toEqual([botPk, botPk]);
    expect(signin).toHaveBeenCalledTimes(3);
    expect(signup).toHaveBeenCalledExactlyOnceWith("test", "once");
  } finally {
    await stop();
  }
});
