import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { closeServer, listenHealth } from "./health.js";
import { createReadiness } from "./readiness.js";

const address = { address: "127.0.0.1", family: "IPv4", port: 8080 };
const ingest = { role: "ingest" as const, paused: false, database: true };
const reason = { ...ingest, role: "reason" as const };
const publish = {
  role: "publish" as const,
  paused: false,
  publisher_auth: "ok",
  writer_epoch: "confirmed",
  held_publishes: 0,
};
const healthy = { ingest: "ready", reason: "ready", publish: "ready" };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("keeps diagnostics accessible while a mismatched writer blocks readiness and recovers without a restart", async () => {
  const state = { ...publish, writer_epoch: "paused", diagnostic: "private" };
  const server = listenHealth("publish", 0, Date.now, "127.0.0.1", () => state);
  try {
    await once(server, "listening");
    const bound = server.address();
    if (!bound || typeof bound === "string") throw new Error("Expected TCP listener");
    const base = `http://127.0.0.1:${bound.port}`;
    const health = await fetch(base + "/healthz");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, ...state });
    const blocked = await fetch(base + "/readyz");
    expect(blocked.status).toBe(503);
    expect(blocked.headers.get("cache-control")).toBe("no-store");
    expect(await blocked.json()).toEqual({ ok: false, roles: { publish: "writer_epoch" } });
    state.writer_epoch = "confirmed";
    const ready = await fetch(base + "/readyz");
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ ok: true, roles: { publish: "ready" } });
    expect((await fetch(base + "/readyz-extra")).status).toBe(404);
    expect((await fetch(base + "/readyz", { method: "POST" })).status).toBe(404);
  } finally {
    await closeServer(server);
  }
});

it.each([
  [{ ...ingest, database: false }, "database"],
  [{ ...reason, database: false }, "database"],
  [{ ...publish, publisher_auth: "failed" }, "publisher_auth"],
  [{ ...publish, writer_epoch: "checking" }, "writer_epoch"],
  [{ ...publish, held_publishes: null }, "database"],
  [{ ...publish, held_publishes: "0" }, "database"],
  [{ ...publish, held_publishes: 1 }, "held_publishes"],
  [{ ...publish, paused: true, publisher_auth: "paused", writer_epoch: "paused" }, "paused"],
] as const)("rejects %j as %s", async (details, failure) => {
  const probe = createReadiness(Date.now, () => details, false, details.role);
  expect(await probe(address)).toEqual({ ok: false, roles: { [details.role]: failure } });
});

it.each([ingest, reason, publish])("requires fresh, unpaused progress for $role even when idle", async (worker) => {
  vi.useFakeTimers();
  const now = Date.now();
  let lastPoll: number | null = null;
  let paused = false;
  const probe = createReadiness(
    () => lastPoll,
    () => ({ ...worker, paused }),
    false,
    worker.role,
  );
  const check = async (state: string) => {
    expect(await probe(address)).toEqual({ ok: state === "ready", roles: { [worker.role]: state } });
  };
  await check("starting");
  paused = true;
  await check("paused");
  paused = false;
  lastPoll = now - 30_000;
  await check("ready");
  lastPoll--;
  await check("stale");
  lastPoll = now + 1;
  await check("stale");
  lastPoll = now;
  await check("ready");
});

it("uses the preflight freshness override only for ingest", async () => {
  vi.stubEnv("JEB_MAX_POLL_AGE_MS", "60000");
  const lastPoll = () => Date.now() - 45_000;
  expect((await createReadiness(lastPoll, () => ingest, false, "ingest")(address)).ok).toBe(true);
  expect((await createReadiness(lastPoll, () => reason, false, "reason")(address)).ok).toBe(false);
  vi.stubEnv("JEB_MAX_POLL_AGE_MS", "invalid");
  expect((await createReadiness(lastPoll, () => ingest, false, "ingest")(address)).ok).toBe(false);
});

it("times out a stuck local query, bounds outstanding work and recovers", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const query = vi.fn<() => Promise<typeof reason>>(async () => {
    await blocked;
    return reason;
  });
  const probe = createReadiness(Date.now, query, false, "reason");
  const first = probe(address);
  await vi.advanceTimersByTimeAsync(1000);
  expect(await first).toEqual({ ok: false, roles: { reason: "unavailable" } });
  expect((await probe(address)).ok).toBe(false);
  expect(query).toHaveBeenCalledTimes(1);
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect((await probe(address)).ok).toBe(true);
  expect(query).toHaveBeenCalledTimes(2);
});

it("aggregates the two sibling ports, fails closed and reports only known role states", async () => {
  const request = globalThis.fetch;
  const sibling = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", sibling);
  const extra = vi.fn<(readiness?: boolean) => Promise<typeof ingest>>(async () => ingest);
  const server = listenHealth("ingest", 0, Date.now, "127.0.0.1", extra, true);
  try {
    await once(server, "listening");
    const bound = server.address();
    if (!bound || typeof bound === "string") throw new Error("Expected TCP listener");
    const url = `http://127.0.0.1:${bound.port}/readyz`;
    const ready = (worker: string) => Response.json({ ok: true, roles: { [worker]: "ready" } });
    sibling.mockResolvedValueOnce(ready("reason")).mockResolvedValueOnce(ready("publish"));
    const good = await request(url);
    expect(good.status).toBe(200);
    expect(await good.json()).toEqual({ ok: true, roles: healthy });
    expect(extra).toHaveBeenCalledWith(true);
    expect(sibling.mock.calls.map(([input]) => (input instanceof URL ? input.href : input))).toEqual([
      `http://127.0.0.1:${bound.port + 1}/readyz`,
      `http://127.0.0.1:${bound.port + 2}/readyz`,
    ]);
    expect(sibling.mock.calls[0][1]?.redirect).toBe("error");
    sibling
      .mockRejectedValueOnce(new Error("private"))
      .mockResolvedValueOnce(
        Response.json({ ok: false, roles: { publish: "held_publishes" }, details: "private" }, { status: 503 }),
      );
    const blocked = await request(url);
    expect(blocked.status).toBe(503);
    expect(await blocked.json()).toEqual({
      ok: false,
      roles: { ...healthy, reason: "unavailable", publish: "held_publishes" },
    });
    extra.mockRejectedValueOnce(new Error("private"));
    sibling
      .mockResolvedValueOnce(ready("publish"))
      .mockResolvedValueOnce(Response.json({ ok: true, roles: { publish: "ready" } }, { status: 503 }));
    const unavailable = await request(url);
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({
      ok: false,
      roles: { ingest: "unavailable", reason: "unavailable", publish: "unavailable" },
    });
  } finally {
    await closeServer(server);
  }
});

it.each(["", "0", "-1", "50000.0", "5e4", "+50000", "0xc350", " 50000", "50000 ", "9007199254740992"])(
  "rejects invalid ingest freshness limit %j even after a fresh poll",
  async (value) => {
    vi.stubEnv("JEB_MAX_POLL_AGE_MS", value);
    const probe = createReadiness(Date.now, () => ingest, false, "ingest");
    expect(await probe(address)).toEqual({ ok: false, roles: { ingest: "stale" } });
  },
);

it("shares in-flight sibling checks until their last caller disconnects", async () => {
  const signals: AbortSignal[] = [];
  const sibling = vi.fn<typeof fetch>(
    (_url, options) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = options!.signal!;
        signals.push(signal);
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  );
  vi.stubGlobal("fetch", sibling);
  const probe = createReadiness(Date.now, () => ingest, true, "ingest");
  const callers = Array.from({ length: 24 }, () => new AbortController());
  const pending = callers.map((caller) => probe(address, caller.signal));
  expect(sibling).toHaveBeenCalledTimes(2);
  for (const caller of callers.slice(1)) caller.abort();
  expect(signals.map((s) => s.aborted)).toEqual([false, false]);
  callers[0]!.abort();
  expect(signals.map((s) => s.aborted)).toEqual([true, true]);
  await Promise.all(pending);
  sibling
    .mockResolvedValueOnce(Response.json({ ok: true, roles: { reason: "ready" } }))
    .mockResolvedValueOnce(Response.json({ ok: true, roles: { publish: "ready" } }));
  expect((await probe(address)).ok).toBe(true);
});

it("does not let one caller abort a sibling response still needed by another", async () => {
  let respond!: (response: Response) => void;
  const sibling = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ok: true, roles: { reason: "ready" } }))
    .mockImplementationOnce(
      (_url, opts) =>
        new Promise<Response>((resolve, reject) => {
          opts!.signal!.addEventListener("abort", () => reject(new Error("aborted")));
          respond = resolve;
        }),
    );
  vi.stubGlobal("fetch", sibling);
  const probe = createReadiness(Date.now, () => ingest, true, "ingest");
  const abort = new AbortController();
  const first = probe(address, abort.signal);
  const second = probe(address);
  abort.abort();
  respond(Response.json({ ok: true, roles: { publish: "ready" } }));
  expect(await second).toEqual({ ok: true, roles: healthy });
  await first;
});
