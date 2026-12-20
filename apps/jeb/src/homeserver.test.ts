import { buildPost, buildUri, editPost } from "pubky-social-specs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertSigningKeyMatchesBotPk,
  existingReply,
  isDirNotFound,
  openTransport,
  publicBotPk,
  SessionTransport,
  signinOrSignup,
  type SigninSigner,
} from "./homeserver.js";
import { log } from "./log.js";
import { scanForSecrets } from "./secret-scrub.js";
import { POSTS_PREFIX } from "./types.js";

const BOT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

interface FakeStorage {
  listCalls: Array<{ cursor: string | null; reverse: boolean | null; limit: number | null }>;
  pages: string[][];
  listError?: Error;
  json: Record<string, { parent?: string }>;
}

function transportWith(storage: FakeStorage): SessionTransport {
  const pubky = {
    publicStorage: {
      list: async (_addr: string, cursor?: string | null, reverse?: boolean | null, limit?: number | null) => {
        if (storage.listError) throw storage.listError;
        storage.listCalls.push({ cursor: cursor ?? null, reverse: reverse ?? null, limit: limit ?? null });
        return storage.pages.shift() ?? [];
      },
      getJson: async (url: string) => {
        const j = storage.json[url];
        if (!j) throw new Error("not found");
        return j;
      },
    },
  };
  return new SessionTransport(BOT, {} as never, pubky as never, {} as never, {
    writerEpoch: "v0",
    nexusUrl: "http://localhost",
  });
}

describe("SessionTransport.listPosts (F-05)", () => {
  it("propagates list errors — never swallows them into an empty listing", async () => {
    const t = transportWith({ listCalls: [], pages: [], listError: new Error("homeserver unreachable"), json: {} });
    await expect(t.listPosts()).rejects.toThrow(/homeserver unreachable/);
    await expect(existingReply(t, "pubky://x/pub/pubky.app/posts/0000000000001")).rejects.toThrow(
      /homeserver unreachable/,
    );
  });

  it("treats 404 directory-not-found (pre-first-PUT) as a definitive empty listing", async () => {
    const err = new Error("Request failed: Server responded with an error: 404 Not Found - Directory Not Found");
    expect(isDirNotFound(err)).toBe(true);
    expect(isDirNotFound(new Error("ECONNREFUSED"))).toBe(false);
    const t = transportWith({ listCalls: [], pages: [], listError: err, json: {} });
    await expect(t.listPosts()).resolves.toEqual([]);
  });

  it("propagates per-post fetch errors — an unreadable post is not silently skipped", async () => {
    const t = transportWith({ listCalls: [], pages: [["pubky://" + BOT + POSTS_PREFIX + "A"]], json: {} });
    await expect(t.listPosts()).rejects.toThrow(/not found/);
  });

  it("pages newest-first beyond the first 200 until the listing is exhausted", async () => {
    const page1 = Array.from({ length: 200 }, (_, i) => `pubky://${BOT}${POSTS_PREFIX}P${String(i).padStart(3, "0")}`);
    const page2 = [`pubky://${BOT}${POSTS_PREFIX}LAST`];
    const json: Record<string, { parent?: string }> = {};
    for (const u of page1) json[u] = { parent: "pubky://x/pub/pubky.app/posts/0000000000001" };
    json[page2[0]] = { parent: "pubky://x/pub/pubky.app/posts/0000000000002" };
    const storage: FakeStorage = { listCalls: [], pages: [page1, page2], json };
    const t = transportWith(storage);
    const posts = await t.listPosts();
    expect(posts).toHaveLength(201);
    expect(storage.listCalls).toHaveLength(3);
    expect(storage.listCalls[0].cursor).toBeNull();
    expect(storage.listCalls[0].reverse).toBe(true);
    expect(storage.listCalls[1].cursor, "second page keyed by last entry of first page").toBe(page1[199]);
    const found = await existingReply(
      transportWith({ listCalls: [], pages: [page1, page2], json }),
      "pubky://x/pub/pubky.app/posts/0000000000002",
    );
    expect(found).toBe(`pubky://${BOT}${POSTS_PREFIX}LAST`);
  });

  it("stops paging as soon as untilParent is found", async () => {
    const page1 = Array.from({ length: 200 }, (_, i) => `pubky://${BOT}${POSTS_PREFIX}P${String(i).padStart(3, "0")}`);
    const json: Record<string, { parent?: string }> = {};
    for (const u of page1) json[u] = { parent: "pubky://x/pub/pubky.app/posts/0000000000001" };
    json[page1[3]] = { parent: "pubky://x/pub/pubky.app/posts/0000000000007" };
    const storage: FakeStorage = { listCalls: [], pages: [page1], json };
    const found = await existingReply(transportWith(storage), "pubky://x/pub/pubky.app/posts/0000000000007");
    expect(found).toBe(`pubky://${BOT}${POSTS_PREFIX}P003`);
    expect(storage.listCalls, "no further pages fetched after a match").toHaveLength(1);
  });
});

describe("Social v1 homeserver recovery", () => {
  const owner = "8kkppkmiubfq4pxn6f73nqrhhhgkb5xyfprntc9si3np9ydbotto";
  const author = "dzswkfy7ek3bqnoc89jxuqqfbzhjrj6mi8qthgbxxcqkdugm3rio";

  it("reports progress for each advancing page of migrated replies even if all v0 reads are skipped", async () => {
    const posts = [buildPost(owner, { content: "First" }), buildPost(owner, { content: "Second" })];
    const files = new Map<string, Uint8Array>(posts.map((post) => [post.path, post.body]));
    const pages = [
      posts.map((post) => `pubky://${owner}${post.path}`),
      [],
      ...posts.map((post) => [`pubky://${owner}${POSTS_PREFIX}${post.id}`]),
      [],
    ];
    const home = new SessionTransport(
      owner,
      { storage: { getBytes: (path: string) => files.get(path) } } as never,
      { publicStorage: { list: () => pages.shift() } } as never,
      {} as never,
      { writerEpoch: "v1", nexusUrl: "http://localhost" },
    );
    const onProgress = vi.fn<() => void>();
    expect(await home.listPosts({ epoch: "v1", onProgress })).toHaveLength(2);
    // Two GETs and three nonempty LIST pages, including the two v0 mirrors.
    expect(onProgress).toHaveBeenCalledTimes(5);
  });

  it("reports completed edit history pages and the head read", async () => {
    const first = buildPost(owner, { content: "First" });
    const next = editPost(owner, first.url, { ...first.object, content: "Updated" });
    const pages = [[`pubky://${owner}${next.path}`], [`pubky://${owner}${first.path}`], []];
    const home = new SessionTransport(
      owner,
      { storage: { getBytes: () => next.body } } as never,
      { publicStorage: { list: () => pages.shift() } } as never,
      {} as never,
      { writerEpoch: "v1", nexusUrl: "http://localhost" },
    );
    const remaining: number[] = [];
    const result = await home.postHead(first.id, () => remaining.push(pages.length));
    expect(result?.path).toBe(next.path);
    expect(remaining).toEqual([2, 1, 0]);
  });

  it("follows a capped listing, reads only the newest slugged version and verifies the parent alias", async () => {
    const parent = buildPost(author, { content: "Parent" });
    const original = buildPost(owner, { content: "No longer the head" });
    const revised = editPost(
      owner,
      original.url,
      { ...original.object, parent: buildUri(author, "post", parent.id) },
      { slug: "latest" },
    );
    const unrelated = buildPost(owner, { content: "Latest unrelated post" });
    const files = new Map([unrelated, revised, original].map((p) => [p.path, p.body]));
    const getBytes = vi.fn<typeof files.get>((path) => files.get(path));
    const ordered = [...files.keys()]
      .sort()
      .reverse()
      .map((p) => `pubky://${owner}${p}`);
    const list = vi.fn<(address: string, cursor: string | null) => string[]>((_address, cursor) => {
      const index = cursor ? ordered.indexOf(cursor) + 1 : 0;
      return ordered.slice(index, index + 1);
    });
    const home = new SessionTransport(
      owner,
      { storage: { getBytes } } as never,
      { publicStorage: { list } } as never,
      {} as never,
      { writerEpoch: "v1", nexusUrl: "http://localhost" },
    );
    const found = await existingReply(home, `pubky://${author}/pub/pubky.app/posts/${parent.id}`, "v1");
    expect(found).toBe(buildUri(owner, "post", original.id));
    expect(list.mock.calls.length).toBeGreaterThan(1);
    expect(getBytes).toHaveBeenCalledWith(revised.path);
    expect(getBytes).not.toHaveBeenCalledWith(original.path);
  });
});

describe("signinOrSignup", () => {
  const homeserver = "8pinxxgqs41n4aididenw5apqp1urfmzdztr8jt4abrkdn435ewo";
  const botPk = "ufibwbmed6jeq9k4p583go95wofakh9fwpp4k734trq79pd9u1uy";
  const session = { id: "sess" } as never;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function pkarrMissing(): Error {
    const err = new Error(
      `Pkarr operation failed: Pkarr record is malformed or missing required data: No HTTPS endpoints found in PKARR record for \`_pubky.${botPk}\``,
    );
    err.name = "PkarrError";
    return err;
  }

  it("signs up once on missing pkarr HTTPS endpoints, then drops the token", async () => {
    let signins = 0;
    let signups = 0;
    const prev = process.env.JEB_SIGNUP_TOKEN;
    process.env.JEB_SIGNUP_TOKEN = "once";
    const opts = { homeserverPk: "homeserverpk", signupToken: "once" };
    try {
      const got = await signinOrSignup(
        {
          signin: async (clientId) => {
            expect(clientId).toBe("pubky-ai-bot");
            signins += 1;
            if (signins === 1) throw pkarrMissing();
            expect(signups).toBe(1);
            expect(opts.signupToken).toBeUndefined();
            expect(process.env.JEB_SIGNUP_TOKEN).toBeUndefined();
            return session;
          },
          signup: async (_hs, token) => {
            signups += 1;
            expect(token).toBe("once");
          },
        },
        opts,
        botPk,
        (pk) => pk,
      );
      expect(got).toBe(session);
      expect(signins).toBe(2);
      expect(signups).toBe(1);
      expect(opts.signupToken).toBeUndefined();
      expect(process.env.JEB_SIGNUP_TOKEN).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.JEB_SIGNUP_TOKEN;
      else process.env.JEB_SIGNUP_TOKEN = prev;
    }
  });

  function missingHomeserver(key: string, reason = "InvalidRequest") {
    return Object.assign(new Error(`Request failed: Invalid request/URI: could not resolve homeserver for ${key}`), {
      name: "RequestError",
      data: { reason },
    });
  }

  it("consumes the token once when SDK signup succeeds but the new session fails", async () => {
    const signin = vi
      .fn<SigninSigner["signin"]>()
      .mockRejectedValueOnce(missingHomeserver(botPk))
      .mockRejectedValue(new Error("timeout"));
    const signup = vi.fn<SigninSigner["signup"]>().mockResolvedValue(undefined);
    const opts = { homeserverPk: "homeserverpk", signupToken: "once" };
    vi.stubEnv("JEB_SIGNUP_TOKEN", "once");
    try {
      await expect(signinOrSignup({ signin, signup }, opts, botPk, (pk) => pk)).rejects.toThrow("timeout");
      expect(signup).toHaveBeenCalledExactlyOnceWith("homeserverpk", "once");
      expect(signin.mock.calls).toEqual([["pubky-ai-bot"], ["pubky-ai-bot"]]);
      expect(opts.signupToken).toBeUndefined();
      expect(process.env.JEB_SIGNUP_TOKEN).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the invitation until validation and the pause check both pass", async () => {
    vi.stubEnv("JEB_SIGNUP_TOKEN", "once");
    const signin = vi.fn<SigninSigner["signin"]>().mockRejectedValue(missingHomeserver(botPk));
    const signup = vi.fn<SigninSigner["signup"]>();
    const opts = { homeserverPk: "invalid", signupToken: "once" };
    await expect(signinOrSignup({ signin, signup }, opts, botPk)).rejects.toMatchObject({ name: "InvalidInput" });
    const paused = new Error("paused");
    const beforeSignup = vi.fn<() => Promise<void>>().mockRejectedValue(paused);
    const guarded = { ...opts, beforeSignup };
    await expect(signinOrSignup({ signin, signup }, guarded, botPk, (pk) => pk)).rejects.toBe(paused);
    expect(signup).not.toHaveBeenCalled();
    expect(guarded.signupToken).toBe("once");
    expect(process.env.JEB_SIGNUP_TOKEN).toBe("once");
  });

  it("reports an unconfirmed registration without exposing the invitation and still allows sign-in", async () => {
    const token = "private-invitation";
    vi.stubEnv("JEB_SIGNUP_TOKEN", token);
    const errorLog = vi.spyOn(log, "error").mockImplementation(() => log);
    const infoLog = vi.spyOn(log, "info").mockImplementation(() => log);
    const signin = vi
      .fn<SigninSigner["signin"]>()
      .mockRejectedValueOnce(missingHomeserver(botPk))
      .mockResolvedValue(session);
    const signup = vi
      .fn<SigninSigner["signup"]>()
      .mockRejectedValue(new Error("request failed ?signup_token=" + token));
    const opts = { homeserverPk: `https://${homeserver}/?signup_token=${token}`, signupToken: token };
    const open = () => signinOrSignup({ signin, signup }, opts, botPk);
    const attempt = open();
    await expect(attempt).rejects.toThrow(/^Signup unconfirmed/);
    await expect(attempt).rejects.not.toThrow(token);
    expect(opts.signupToken).toBeUndefined();
    expect(process.env.JEB_SIGNUP_TOKEN).toBeUndefined();
    expect(infoLog).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "signup_unconfirmed", homeserver }),
      expect.any(String),
    );
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(token);
    await expect(open()).resolves.toBe(session);
    expect(signup).toHaveBeenCalledExactlyOnceWith(expect.anything(), token);
    expect(scanForSecrets("quoted " + token).clean).toBe(false);
  });

  it("defers the follow-up session if a pause starts during registration", async () => {
    vi.stubEnv("JEB_SIGNUP_TOKEN", "once");
    const paused = new Error("paused");
    let blocked = false;
    const signin = vi
      .fn<SigninSigner["signin"]>()
      .mockRejectedValueOnce(missingHomeserver(botPk))
      .mockResolvedValue(session);
    const signup = vi.fn<SigninSigner["signup"]>(async () => {
      blocked = true;
    });
    const opts = {
      homeserverPk: "homeserverpk",
      signupToken: "once",
      beforeSignup: async () => {
        if (blocked) throw paused;
      },
    };
    const open = () => signinOrSignup({ signin, signup }, opts, botPk, (pk) => pk);
    await expect(open()).rejects.toBe(paused);
    expect(signin).toHaveBeenCalledTimes(1);
    expect(opts.signupToken).toBeUndefined();
    expect(process.env.JEB_SIGNUP_TOKEN).toBeUndefined();
    blocked = false;
    await expect(open()).resolves.toBe(session);
    expect(signup).toHaveBeenCalledTimes(1);
  });

  it("does not register on an unrelated SDK lookup failure", async () => {
    const signup = vi.fn<SigninSigner["signup"]>().mockResolvedValue(undefined);
    for (const error of [missingHomeserver(BOT), missingHomeserver(botPk, "Network")]) {
      const opts = { homeserverPk: "homeserverpk", signupToken: "once" };
      const signin = vi.fn<SigninSigner["signin"]>().mockRejectedValue(error);
      await expect(signinOrSignup({ signin, signup }, opts, botPk, (pk) => pk)).rejects.toBe(error);
      expect(opts.signupToken).toBe("once");
    }
    expect(signup).not.toHaveBeenCalled();
  });

  it("uses the same grant client ID for returning users and session renewal", async () => {
    const signer = {
      signin: vi.fn<SigninSigner["signin"]>().mockResolvedValue(session),
      signup: vi.fn<SigninSigner["signup"]>(),
    };
    const existing = await signinOrSignup(signer, { homeserverPk: "" }, botPk);
    const home = new SessionTransport(botPk, existing, {} as never, signer, {
      writerEpoch: "v0",
      nexusUrl: "http://localhost",
    });
    await home.reauth();
    expect(signer.signin.mock.calls).toEqual([["pubky-ai-bot"], ["pubky-ai-bot"]]);
    expect(signer.signup).not.toHaveBeenCalled();
  });

  it("logs one info line on signup naming the account, never the token (R-05)", async () => {
    const spy = vi.spyOn(log, "info").mockImplementation(() => log);
    const prev = process.env.JEB_SIGNUP_TOKEN;
    process.env.JEB_SIGNUP_TOKEN = "secret-signup-token";
    const opts = {
      homeserverPk: `https://${homeserver}/?signup_token=secret-signup-token`,
      signupToken: "secret-signup-token",
    };
    try {
      await signinOrSignup(
        {
          signin: vi.fn<SigninSigner["signin"]>().mockRejectedValueOnce(pkarrMissing()).mockResolvedValue(session),
          signup: async () => {},
        },
        opts,
        botPk,
      );
      const signupCalls = spy.mock.calls.filter((c) => String(c[1]).includes("signup performed"));
      expect(signupCalls).toHaveLength(1);
      const [fields, msg] = signupCalls[0] as [Record<string, unknown>, string];
      expect(msg).toBe(`signup performed for _pubky.${botPk}`);
      expect(fields.homeserver).toBe(homeserver);
      expect(JSON.stringify(signupCalls[0])).not.toContain("secret-signup-token");
    } finally {
      if (prev === undefined) delete process.env.JEB_SIGNUP_TOKEN;
      else process.env.JEB_SIGNUP_TOKEN = prev;
    }
  });

  it("does not signup on 503 or timeout", async () => {
    let signups = 0;
    const opts = { homeserverPk: "homeserverpk", signupToken: "once" };
    await expect(
      signinOrSignup(
        {
          signin: async () => {
            throw new Error("503 Service Unavailable");
          },
          signup: async () => {
            signups += 1;
          },
        },
        opts,
        botPk,
        (pk) => pk,
      ),
    ).rejects.toThrow(/503/);
    await expect(
      signinOrSignup(
        {
          signin: async () => {
            throw new Error("timeout");
          },
          signup: async () => {
            signups += 1;
          },
        },
        opts,
        botPk,
        (pk) => pk,
      ),
    ).rejects.toThrow(/timeout/);
    expect(signups).toBe(0);
    expect(opts.signupToken).toBe("once");
  });
});

describe("assertSigningKeyMatchesBotPk and openTransport identity check", () => {
  const secretHexA = "11".repeat(32);
  const secretHexB = "22".repeat(32);

  it("returns the derived public key when JEB_BOT_PK matches or is unset", () => {
    const derivedA = publicBotPk(secretHexA);
    expect(derivedA).toMatch(/^[a-z0-9]{52}$/);
    expect(assertSigningKeyMatchesBotPk(secretHexA, derivedA)).toBe(derivedA);
    expect(assertSigningKeyMatchesBotPk(secretHexA, `  ${derivedA}  `)).toBe(derivedA);
    expect(assertSigningKeyMatchesBotPk(secretHexA, undefined)).toBe(derivedA);
    expect(assertSigningKeyMatchesBotPk(secretHexA, "")).toBe(derivedA);
  });

  it("throws a mismatch error without echoing secret or raw unvalidated JEB_BOT_PK input", () => {
    const derivedA = publicBotPk(secretHexA);
    const derivedB = publicBotPk(secretHexB);
    expect(derivedA).not.toBe(derivedB);
    const accidentalSecretInBotPk = "ff".repeat(32);
    let errMsg = "";
    try {
      assertSigningKeyMatchesBotPk(secretHexA, accidentalSecretInBotPk);
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg).toContain(derivedA);
    expect(errMsg).toMatch(/JEB_BOT_PK/);
    expect(errMsg).not.toContain(secretHexA);
    expect(errMsg).not.toContain(accidentalSecretInBotPk);
  });

  it("rejects non-32-byte hex secrets before key derivation", () => {
    expect(() => assertSigningKeyMatchesBotPk("abcd", undefined)).toThrow(/32-byte hex/);
  });

  it("openTransport fails fast on JEB_BOT_PK mismatch before any network signin", async () => {
    const derivedB = publicBotPk(secretHexB);
    await expect(
      openTransport({
        secretKeyHex: secretHexA,
        homeserverPk: derivedB,
        testnet: false,
        nexusUrl: "https://nexus.staging.pubky.app",
        writerEpoch: "v0",
        expectedBotPk: derivedB,
      }),
    ).rejects.toThrow(/JEB_BOT_PK/);
  });
});
