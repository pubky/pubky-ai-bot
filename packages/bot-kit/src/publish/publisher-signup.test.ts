import { afterEach, expect, it, vi } from "vitest";
import * as home from "./homeserver.js";
import { runPublish, WRITER_EPOCH_PROBE_MS, type PublishStore, type PublishHooks } from "./publisher.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function startPausedPublisher() {
  vi.useFakeTimers();
  vi.stubEnv("JEB_SIGNUP_TOKEN", "once");
  const secretKeyHex = "55".repeat(32);
  const botPk = home.publicBotPk(secretKeyHex);
  const expectedKeys: (string | undefined)[] = [];
  const globalSwitchOn = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  const store = {
    migrate: async () => {},
    close: async () => {},
    globalSwitchOn,
  } as unknown as PublishStore;
  const hooks = { envSwitchOn: () => false, incrementAuthFailed: () => {} } as unknown as PublishHooks;
  const missing = Object.assign(
    new Error(`Request failed: Invalid request/URI: could not resolve homeserver for ${botPk}`),
    {
      name: "RequestError",
      data: { reason: "InvalidRequest" },
    },
  );
  const signup = vi.fn<home.SigninSigner["signup"]>().mockResolvedValue(undefined);
  const signin = vi.fn<home.SigninSigner["signin"]>().mockRejectedValue(missing);
  const open = vi.spyOn(home, "openTransport").mockImplementation(async (opts) => {
    expectedKeys.push(opts.expectedBotPk);
    await home.signinOrSignup({ signup, signin }, opts, botPk, (key) => key);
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
  await vi.advanceTimersByTimeAsync(0);
  expect(open).not.toHaveBeenCalled();
  globalSwitchOn.mockResolvedValue(false);
  return { stop, signup, signin, missing, expectedKeys, botPk, globalSwitchOn };
}

it.each(["signup", "sign-in"])("never replays the invitation on resume after failed %s", async (failure) => {
  const { stop, signup, signin, missing, expectedKeys, botPk } = await startPausedPublisher();
  try {
    if (failure === "signup") signup.mockRejectedValue(new Error("PKDNS publication failed"));
    else signin.mockRejectedValueOnce(missing).mockRejectedValueOnce(new Error("timeout"));
    await vi.advanceTimersByTimeAsync(WRITER_EPOCH_PROBE_MS + 100);
    expect(expectedKeys).toEqual([botPk, botPk]);
    expect(signin).toHaveBeenCalledTimes(failure === "signup" ? 2 : 3);
    expect(signup).toHaveBeenCalledExactlyOnceWith("test", "once");
  } finally {
    await stop();
  }
});

it("skips the session request when stopped during the post-signup pause check", async () => {
  const { stop, signup, signin, globalSwitchOn } = await startPausedPublisher();
  let release!: (paused: boolean) => void;
  const pending = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  signup.mockImplementationOnce(async () => {
    globalSwitchOn.mockReturnValueOnce(pending);
  });
  await vi.advanceTimersByTimeAsync(100);
  const stopped = stop();
  release(false);
  await stopped;
  expect(signup).toHaveBeenCalledTimes(1);
  expect(signin).toHaveBeenCalledTimes(1);
});
