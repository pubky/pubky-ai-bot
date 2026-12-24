import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createScoutTools } from "./tools.js";
import {
  AdmissionDeadlineError,
  admittedInTime,
  postgresC5ScoutBudget,
  postgresComposedQueryBudget,
  type ReservedSlot,
  reservedSlots,
  reserveScoutCall,
  SCOUT_BUDGET_LOCK_TIMEOUT,
  withScoutBudgetLock,
} from "./budget.js";

const STEPS = {
  BEGIN: /^BEGIN/,
  pg_advisory_xact_lock: /pg_advisory_xact_lock/,
  INSERT: /INSERT INTO/,
  COMMIT: /^COMMIT/,
  ROLLBACK: /^ROLLBACK/,
};
type Step = keyof typeof STEPS;

// A checked-out connection whose named statements reject.
function failingClient(failures: Partial<Record<Step, unknown>>) {
  const statements: string[] = [];
  const release = vi.fn<(destroy?: boolean) => void>();
  const query = async (sql: string) => {
    statements.push(sql);
    const failed = (Object.keys(failures) as Step[]).find((step) => STEPS[step].test(sql));
    if (failed) throw failures[failed];
    if (sql.includes("count(*)")) return { rows: [{ n: "0" }], rowCount: 1 };
    return {
      rows: sql.includes("RETURNING") ? [{ id: "1", at: "2026-12-23 12:00:00.123456+00" }] : [],
      rowCount: sql.includes("INSERT") ? 1 : null,
    };
  };
  const pool = {
    query: () => {
      throw new Error("expected a transaction");
    },
    connect: async () => ({ query, release, on: vi.fn<() => void>(), off: vi.fn<() => void>() }),
  } as unknown as pg.Pool;
  return { pool, statements, release };
}

const limits = { scoutPerMentionCap: 1, scoutDailyCeiling: 10, scoutRawPerUserDaily: 2, scoutRawGlobalDaily: 5 };
const composed = (pool: pg.Pool) =>
  postgresComposedQueryBudget(pool, { ownerKey: String, ownerDailyCap: 1, globalDailyCap: 1 }).allow("alice");
const c5 = (pool: pg.Pool) =>
  postgresC5ScoutBudget(pool, { ownerKey: String, ownerDailyCap: 1, tool: "c5" }).reserve("alice", 1);
const call = (pool: pg.Pool) => reserveScoutCall(pool, limits, { tool: "search_posts", mentionKey: "m", raw: false });

describe("Scout budget transactions", () => {
  const helpers = { composed, c5, call };
  const steps: Step[] = ["BEGIN", "pg_advisory_xact_lock", "INSERT", "COMMIT"];
  const cases = Object.entries(helpers).flatMap(([name, run]) => steps.map((step) => ({ name, run, step })));

  it.each(cases)("$name rolls back, rethrows and keeps the connection when $step fails", async ({ run, step }) => {
    const error = new Error(`${step} failed`);
    const { pool, statements, release } = failingClient({ [step]: error });
    await expect(run(pool)).rejects.toBe(error);
    expect(statements[0]).toBe("BEGIN ISOLATION LEVEL READ COMMITTED");
    expect(statements.at(-1)).toBe("ROLLBACK");
    expect(release.mock.calls).toEqual([[false]]);
  });

  it.each(Object.entries(helpers))("%s discards the connection when the rollback also fails", async (_name, run) => {
    const error = new Error("insert failed");
    const { pool, release } = failingClient({ INSERT: error, ROLLBACK: new Error("connection lost") });
    await expect(run(pool)).rejects.toBe(error);
    expect(release.mock.calls).toEqual([[true]]);
  });

  it.each([
    ["composed", composed],
    ["c5", c5],
  ] as const)("%s bounds the lock wait and denies when it times out", async (_name, run) => {
    const timeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    const { pool, statements, release } = failingClient({ pg_advisory_xact_lock: timeout });
    expect(await run(pool)).toBe(false);
    expect(statements).toEqual([
      "BEGIN ISOLATION LEVEL READ COMMITTED",
      `SET LOCAL lock_timeout = '${SCOUT_BUDGET_LOCK_TIMEOUT}'`,
      expect.stringContaining("pg_advisory_xact_lock"),
      "ROLLBACK",
    ]);
    expect(release.mock.calls).toEqual([[false]]);
  });

  const insert = async (client: pg.PoolClient) => {
    return reservedSlots(await client.query<ReservedSlot>("INSERT INTO scout_queries RETURNING id, at"));
  };
  const admit = (pool: pg.Pool, remainingMs: () => number) =>
    withScoutBudgetLock(pool, "tool", "scope", insert, remainingMs);

  it("ends a request with no time left before it checks out a connection", async () => {
    const connect = vi.fn<() => Promise<never>>();
    const pool = { query: vi.fn<() => never>(), connect } as unknown as pg.Pool;
    await expect(admit(pool, () => 0)).rejects.toBeInstanceOf(AdmissionDeadlineError);
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([
    [60.9, "60ms", "60ms"],
    [5_000, SCOUT_BUDGET_LOCK_TIMEOUT, "5000ms"],
  ])("bounds the locks and the reservation by the %s ms left", async (left, lock, statement) => {
    const { pool, statements } = failingClient({});
    expect(await admit(pool, () => left)).toBe(true);
    expect(statements.filter((sql) => sql.startsWith("SET LOCAL"))).toEqual([
      `SET LOCAL lock_timeout = '${lock}'`,
      `SET LOCAL statement_timeout = '${statement}'`,
    ]);
    expect(statements.at(-1)).toBe("COMMIT");
  });

  it("tells a wait that ended with the request from a contended lock", async () => {
    const timeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    const { pool, statements } = failingClient({ pg_advisory_xact_lock: timeout });
    await expect(admit(pool, () => 60)).rejects.toBeInstanceOf(AdmissionDeadlineError);
    expect(statements.at(-1)).toBe("ROLLBACK");
    expect(await admit(pool, () => 5_000)).toBe(false);
  });

  it("ends a reservation that the server cancelled as out of time", async () => {
    const canceled = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    const { pool, statements } = failingClient({ INSERT: canceled });
    await expect(admit(pool, () => 60)).rejects.toBeInstanceOf(AdmissionDeadlineError);
    expect(statements.at(-1)).toBe("ROLLBACK");
  });

  it("charges nothing at whichever step the time runs out", async () => {
    const seen = new Set<string>();
    for (let step = 0; step < 14; step += 1) {
      const { pool, statements } = failingClient({});
      let reads = 0;
      const outcome = await admit(pool, () => (reads++ < step ? 50 : 0)).catch((error: Error) => error.name);
      // Zero would turn a PostgreSQL timeout off.
      expect(statements.join("\n"), `step ${step}`).not.toMatch(/timeout = '(?:0|-)/);
      await new Promise((resolve) => setImmediate(resolve));
      const last = statements.some((sql) => sql.startsWith("DELETE"))
        ? "DELETE and COMMIT"
        : (statements.at(-1)?.split(" ")[0] ?? "nothing sent");
      seen.add(`${outcome}, ${statements.includes("COMMIT") ? "committed" : "not committed"}, ends with ${last}`);
    }
    // What was committed too late is deleted again, in a transaction of its own. Everything else late never commits.
    expect([...seen]).toEqual([
      "AdmissionDeadlineError, not committed, ends with nothing sent",
      "AdmissionDeadlineError, not committed, ends with ROLLBACK",
      "AdmissionDeadlineError, committed, ends with DELETE and COMMIT",
      "true, committed, ends with COMMIT",
    ]);
  });

  it("gives up a lost connection before it takes the slot back on another one", async () => {
    const lost = new Error("Connection terminated unexpectedly");
    const first = failingClient({ COMMIT: lost, ROLLBACK: lost });
    const second = failingClient({});
    const connections = [await first.pool.connect(), await second.pool.connect()];
    // What the lost connection had been told each time a connection was asked for.
    const releasedBefore: unknown[] = [];
    const connect = async () => {
      releasedBefore.push([...first.release.mock.calls]);
      return connections.shift()!;
    };
    const pool = { query: vi.fn<() => never>(), connect } as unknown as pg.Pool;
    await expect(admit(pool, () => 1_000)).rejects.toBe(lost);
    await vi.waitFor(() => expect(second.release).toHaveBeenCalledOnce());
    expect(releasedBefore).toEqual([[], [[true]]]);
    expect(second.statements).toEqual([
      "BEGIN ISOLATION LEVEL READ COMMITTED",
      expect.stringMatching(/^SET LOCAL lock_timeout/),
      expect.stringContaining("pg_advisory_xact_lock"),
      expect.stringMatching(/^DELETE FROM scout_queries/),
      "COMMIT",
    ]);
    expect(first.release).toHaveBeenCalledOnce();
    expect(second.release.mock.calls).toEqual([[false]]);
  });

  it("tries again when the connection that takes the slot back is lost too", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const lost = new Error("Connection terminated unexpectedly");
      const clients = [
        failingClient({ COMMIT: lost, ROLLBACK: lost }),
        failingClient({ BEGIN: lost }),
        failingClient({ COMMIT: lost }),
        failingClient({}),
      ];
      const connections = await Promise.all(clients.map(({ pool }) => pool.connect()));
      const pool = { query: vi.fn<() => never>(), connect: async () => connections.shift()! } as unknown as pg.Pool;
      await expect(admit(pool, () => 60_000)).rejects.toBe(lost);
      await vi.advanceTimersByTimeAsync(60_000);
      // The delete is by id, so repeating it is safe.
      expect(clients.map(({ release }) => release.mock.calls)).toEqual([[[true]], [[true]], [[true]], [[false]]]);
      expect(clients[3]?.statements).toContain("COMMIT");
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers at the deadline while the commit is still running, then takes the slot back", async () => {
    const { pool, statements, release } = failingClient({});
    const client = await pool.connect();
    let finishCommit = () => {};
    const slow = {
      query: vi.fn<() => never>(),
      connect: async () => ({
        ...client,
        release,
        query: async (sql: string) => {
          if (sql === "COMMIT" && !statements.includes("COMMIT")) {
            await new Promise<void>((resolve) => (finishCommit = resolve));
          }
          return client.query(sql);
        },
      }),
    } as unknown as pg.Pool;
    const deadline = performance.now() + 30;
    await expect(admit(slow, () => deadline - performance.now())).rejects.toBeInstanceOf(AdmissionDeadlineError);
    expect(release).not.toHaveBeenCalled();
    finishCommit();
    // Before the connection goes back, in a transaction that has a lock timeout again.
    await vi.waitFor(() => expect(release.mock.calls).toEqual([[false]]));
    expect(statements.slice(statements.indexOf("COMMIT"))).toEqual([
      "COMMIT",
      "BEGIN ISOLATION LEVEL READ COMMITTED",
      expect.stringMatching(/^SET LOCAL lock_timeout/),
      expect.stringContaining("pg_advisory_xact_lock"),
      expect.stringMatching(/^DELETE FROM scout_queries/),
      "COMMIT",
    ]);
  });

  it("stops waiting for a busy pool and returns the connection that arrives late", async () => {
    const { pool, statements, release } = failingClient({});
    const client = await pool.connect();
    let arrive = (_client: pg.PoolClient) => {};
    const busy = {
      query: vi.fn<() => never>(),
      connect: () => new Promise<pg.PoolClient>((resolve) => (arrive = resolve)),
    } as unknown as pg.Pool;
    await expect(admit(busy, () => 20)).rejects.toBeInstanceOf(AdmissionDeadlineError);
    expect(release).not.toHaveBeenCalled();
    arrive(client);
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(statements).toEqual([]);
  });

  it("lets an optional read treat only a passed deadline as not admitted", async () => {
    expect(await admittedInTime(Promise.resolve(true))).toBe(true);
    expect(await admittedInTime(Promise.reject(new AdmissionDeadlineError()))).toBe(false);
    const outage = new Error("connection terminated");
    await expect(admittedInTime(Promise.reject(outage))).rejects.toBe(outage);
  });

  it("commits a denial and returns the connection", async () => {
    const { pool, statements, release } = failingClient({});
    expect(await withScoutBudgetLock(pool, "tool", "scope", async () => null)).toBe(false);
    expect(statements.at(-1)).toBe("COMMIT");
    expect(release.mock.calls).toEqual([[false]]);
  });

  it("reserves on a query-only pool for C5 and denies composed queries", async () => {
    const statements: string[] = [];
    const pool = {
      query: async (sql: string) => {
        statements.push(sql);
        return { rows: [{ n: "0" }], rowCount: 1 };
      },
    } as unknown as pg.Pool;
    expect(await c5(pool)).toBe(true);
    expect(statements.map((sql) => sql.trim().split(/\s+/)[0])).toEqual(["SELECT", "INSERT"]);
    expect(await composed(pool)).toBe(false);
  });
});

describe("Scout call reservation release", () => {
  it("returns the call's result when the release fails", async () => {
    const { pool } = failingClient({});
    const deleted: unknown[][] = [];
    pool.query = (async (sql: string, values: unknown[]) => {
      if (!sql.startsWith("DELETE FROM scout_queries")) throw new Error(`unexpected pool query: ${sql}`);
      deleted.push(values);
      throw new Error("connection lost");
    }) as never;
    const tools = createScoutTools({
      cfg: {
        ...limits,
        scoutUrl: "http://127.0.0.1:9",
        scoutTimeoutMs: 1_000,
        scoutLimitMax: 25,
        scoutEnabled: true,
        scoutRawEnabled: true,
        scoutProfilePropMax: 3,
        scoutClaimantCap: 12,
      },
      pool,
      mentionKey: "m",
      storeSwitchOn: async () => false,
      client: { query: async () => ({ envelope: { results: [{ id: "a" }], count: 1, truncated: false } }) } as never,
    });
    const out = await tools.query_graph.execute({
      cypher: "MATCH (u:User {id: $id}) RETURN u.id LIMIT 1",
      params: { id: "a" },
    });
    expect(out).toMatchObject({ provenance: "scout", count: 1 });
    expect(deleted).toEqual([["1"]]);
  });
});
