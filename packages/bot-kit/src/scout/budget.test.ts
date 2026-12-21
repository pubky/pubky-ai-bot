import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createScoutTools } from "./tools.js";
import {
  postgresC5ScoutBudget,
  postgresComposedQueryBudget,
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
    return { rows: sql.includes("RETURNING") ? [{ id: "1" }] : [], rowCount: sql.includes("INSERT") ? 1 : null };
  };
  const pool = {
    query: () => {
      throw new Error("expected a transaction");
    },
    connect: async () => ({ query, release }),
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

  it("commits a denial and returns the connection", async () => {
    const { pool, statements, release } = failingClient({});
    expect(await withScoutBudgetLock(pool, "tool", "scope", async () => false)).toBe(false);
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
