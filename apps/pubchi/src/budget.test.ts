import { afterAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { Keypair } from "@synonymdev/pubky";
import { memoryTokenBudget, memoryTokenBucket, postgresTokenBudget, signerBudgetKey } from "./budget.js";
import { ownerBudgetKey } from "./env.js";
import { TEST_OWNER, testTenant } from "./test-helpers.js";

const BOT_A = Keypair.fromSecret(new Uint8Array(32).fill(0xaa)).publicKey.z32();
const BOT_B = Keypair.fromSecret(new Uint8Array(32).fill(0xbb)).publicKey.z32();

describe("owner-keyed budgets", () => {
  it("two bindings under the same owner share one bucket and one daily ceiling", async () => {
    const t1 = testTenant({ bot: BOT_A, owner: TEST_OWNER });
    const t2 = testTenant({ bot: BOT_B, owner: TEST_OWNER });
    expect(ownerBudgetKey(t1.owner)).toBe(`pubchi:${TEST_OWNER}`);
    expect(ownerBudgetKey(t1.owner)).toBe(ownerBudgetKey(t2.owner));

    const bucket = memoryTokenBucket({ ratePerSec: 0.0001, burst: 1 });
    expect(bucket.take(t1)).toBe(true);
    expect(bucket.take(t2)).toBe(false);

    const budget = memoryTokenBudget({ dailyCeiling: 10, perRequestCap: 10 });
    const first = await budget.reserve(t1, 10);
    expect(first.ok).toBe(true);
    const second = await budget.reserve(t2, 1);
    expect(second).toEqual({ ok: false, code: "BUDGET_EXCEEDED" });
  });

  it("concurrent reserve does not overshoot the ceiling", async () => {
    const tenant = testTenant();
    const budget = memoryTokenBudget({ dailyCeiling: 10, perRequestCap: 10 });
    const results = await Promise.all([budget.reserve(tenant, 8), budget.reserve(tenant, 8)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toHaveLength(1);
    expect(budget.spent.get(ownerBudgetKey(tenant.owner))).toBe(8);
  });

  it("refund restores budget so a later reserve can succeed", async () => {
    const tenant = testTenant();
    const budget = memoryTokenBudget({ dailyCeiling: 10, perRequestCap: 10 });
    const reserved = await budget.reserve(tenant, 10);
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    await budget.refund(reserved.reservation);
    const again = await budget.reserve(tenant, 10);
    expect(again.ok).toBe(true);
  });

  it("resizes an existing reservation without reopening the ceiling race", async () => {
    const tenant = testTenant();
    const budget = memoryTokenBudget({ dailyCeiling: 10, perRequestCap: 10 });
    const reserved = await budget.reserve(tenant, 10);
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    const resized = await budget.resize(reserved.reservation, 1);
    expect(resized.tokens).toBe(1);
    expect(budget.spent.get(ownerBudgetKey(tenant.owner))).toBe(1);
    await budget.settle(resized);
    expect(budget.resized.size).toBe(0);
  });

  it("clamps resize-up and makes a second resize a no-op", async () => {
    const tenant = testTenant();
    const budget = memoryTokenBudget({ dailyCeiling: 10, perRequestCap: 10 });
    const reserved = await budget.reserve(tenant, 8);
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    const resized = await budget.resize(reserved.reservation, 1);
    expect(resized.tokens).toBe(1);
    const again = await budget.resize(reserved.reservation, 8);
    expect(again.tokens).toBe(1);
    expect(budget.spent.get(ownerBudgetKey(tenant.owner))).toBe(1);
  });

  it("keeps terminal reservations terminal across settle and refund sequences", async () => {
    const tenant = testTenant();
    const budget = memoryTokenBudget({ dailyCeiling: 30, perRequestCap: 10 });

    const settled = await budget.reserve(tenant, 10);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    await budget.settle(settled.reservation);
    expect((await budget.resize(settled.reservation, 1)).tokens).toBe(10);
    await budget.refund(settled.reservation);
    expect(budget.spent.get(ownerBudgetKey(tenant.owner))).toBe(10);

    const resized = await budget.reserve(tenant, 10);
    expect(resized.ok).toBe(true);
    if (!resized.ok) return;
    const resizedReservation = await budget.resize(resized.reservation, 4);
    await budget.refund(resizedReservation);
    expect((await budget.resize(resizedReservation, 5)).tokens).toBe(0);

    const refunded = await budget.reserve(tenant, 10);
    expect(refunded.ok).toBe(true);
    if (!refunded.ok) return;
    await budget.refund(refunded.reservation);
    await budget.refund(refunded.reservation);
    expect((await budget.resize(refunded.reservation, 5)).tokens).toBe(0);
    expect(budget.spent.get(ownerBudgetKey(tenant.owner))).toBe(10);
    expect(budget.resized.size).toBe(0);
  });

  it("keeps a terminal marker effective across UTC midnight", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T23:59:59Z"));
      const tenant = testTenant();
      const budget = memoryTokenBudget({ dailyCeiling: 10, perRequestCap: 10 });
      const reserved = await budget.reserve(tenant, 10);
      expect(reserved.ok).toBe(true);
      if (!reserved.ok) return;
      await budget.settle(reserved.reservation);
      vi.setSystemTime(new Date("2026-01-02T00:00:01Z"));
      expect((await budget.resize(reserved.reservation, 1)).tokens).toBe(10);
      await budget.refund(reserved.reservation);
      expect(budget.spent.get(ownerBudgetKey(tenant.owner))).toBe(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles a reservation into the day it was created", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T23:59:59Z"));
      const tenant = testTenant();
      const budget = memoryTokenBudget({ dailyCeiling: 20, perRequestCap: 20 });
      const reserved = await budget.reserve(tenant, 10);
      expect(reserved.ok).toBe(true);
      if (!reserved.ok) return;
      vi.setSystemTime(new Date("2026-01-02T00:00:01Z"));
      await budget.settle(reserved.reservation);
      expect(budget.spentByDay.get(`pubchi:${tenant.owner}:2026-01-01`)).toBe(10);
      expect(budget.spentByDay.get(`pubchi:${tenant.owner}:2026-01-02`)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("prunes daily spend older than two UTC days", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-03T12:00:00Z"));
      const tenant = testTenant();
      const budget = memoryTokenBudget({ dailyCeiling: 20, perRequestCap: 20 });
      budget.spentByDay.set(`pubchi:${tenant.owner}:2025-12-31`, 1);
      budget.spentByDay.set(`pubchi:${tenant.owner}:2026-01-01`, 2);
      await budget.reserve(tenant, 0);
      expect(budget.spentByDay.has(`pubchi:${tenant.owner}:2025-12-31`)).toBe(false);
      expect(budget.spentByDay.get(`pubchi:${tenant.owner}:2026-01-01`)).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps terminal reservations with FIFO eviction", async () => {
    const budget = memoryTokenBudget({ dailyCeiling: 1, perRequestCap: 1 });
    const utcDay = new Date().toISOString().slice(0, 10);
    for (let index = 0; index < 100_000; index += 1) {
      budget.terminalReservations.set(`terminal-${index}`, {
        id: `terminal-${index}`,
        key: "pubchi:cap",
        tokens: 0,
        owner: TEST_OWNER,
        utcDay,
      });
    }
    await budget.refund({
      id: "terminal-100000",
      key: "pubchi:cap",
      tokens: 0,
      owner: TEST_OWNER,
      utcDay,
    });
    expect(budget.terminalReservations.size).toBe(100_000);
    expect(budget.terminalReservations.has("terminal-0")).toBe(false);
    expect(budget.terminalReservations.has("terminal-100000")).toBe(true);
  });
});

const pgUrl = process.env.DATABASE_URL?.trim() || "postgres://127.0.0.1:5432/jeb_pubchi_w3";

describe("postgres token budget", () => {
  const pool = new pg.Pool({ connectionString: pgUrl });
  afterAll(async () => {
    await pool.end();
  });

  it("releases the client when BEGIN rejects", async () => {
    const release = vi.fn<pg.PoolClient["release"]>();
    const query = vi
      .fn<(sql: string) => Promise<{ rows: never[] }>>()
      .mockRejectedValueOnce(new Error("begin failed"))
      .mockResolvedValue({ rows: [] });
    const client = Object.assign(new pg.Client(), { query, release });
    const budget = postgresTokenBudget(
      {
        query: () => {
          throw new Error("expected a transaction on the connected client");
        },
        connect: async () => client,
      },
      { dailyCeiling: 10, perRequestCap: 10 },
    );

    await expect(budget.reserve(testTenant(), 1, TEST_OWNER)).rejects.toThrow("begin failed");
    expect(release).toHaveBeenCalledTimes(1);
  });

  // A signer reservation on a checked-out client whose matching statements reject.
  function reserveWithFailures(failures: Record<string, Error>) {
    const statements: string[] = [];
    const release = vi.fn<pg.PoolClient["release"]>();
    const query = async (sql: string) => {
      statements.push(sql.trim().split(/\s+/)[0]);
      const failed = Object.keys(failures).find((statement) => sql.trim().startsWith(statement));
      if (failed) throw failures[failed];
      return { rows: [{ reserved: "1", utc_day: "2026-09-10" }] };
    };
    const budget = postgresTokenBudget(
      {
        query: () => {
          throw new Error("expected a transaction on the connected client");
        },
        connect: async () => Object.assign(new pg.Client(), { query, release }),
      },
      { dailyCeiling: 10, perRequestCap: 10 },
    );
    return { attempt: budget.reserve(testTenant(), 1, TEST_OWNER), statements, release };
  }

  it("rolls back a failed reservation and keeps a healthy client", async () => {
    const failure = new Error("insert failed");
    const { attempt, statements, release } = reserveWithFailures({ INSERT: failure });
    await expect(attempt).rejects.toBe(failure);
    expect(statements).toEqual(["BEGIN", "INSERT", "ROLLBACK"]);
    expect(release.mock.calls).toEqual([[false]]);
  });

  it("keeps the reservation error and discards the client when the rollback also fails", async () => {
    const failure = new Error("insert failed");
    const { attempt, release } = reserveWithFailures({ INSERT: failure, ROLLBACK: new Error("connection lost") });
    await expect(attempt).rejects.toBe(failure);
    expect(release.mock.calls).toEqual([[true]]);
  });

  it("discards the client without a rollback when the COMMIT outcome is unknown", async () => {
    const failure = new Error("connection lost");
    const { attempt, statements, release } = reserveWithFailures({ COMMIT: failure });
    await expect(attempt).rejects.toBe(failure);
    expect(statements).toEqual(["BEGIN", "INSERT", "INSERT", "COMMIT"]);
    expect(release.mock.calls).toEqual([[true]]);
  });

  it("UTC-day window ignores session TimeZone", async () => {
    const client = await pool.connect();
    const key = `pubchi:k1-utc-${Date.now()}`;
    const tenant = testTenant({ owner: key.slice("pubchi:".length) });
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS pubchi_budget_day (
          mention_key TEXT NOT NULL,
          utc_day DATE NOT NULL,
          reserved BIGINT NOT NULL DEFAULT 0,
          PRIMARY KEY (mention_key, utc_day)
        )
      `);
      await client.query("DELETE FROM pubchi_budget_day WHERE mention_key = $1", [key]);
      await client.query("SET TIME ZONE 'Asia/Tokyo'");
      const days = await client.query<{ tokyo: string; utc: string }>(
        `SELECT CURRENT_DATE::text AS tokyo, (now() AT TIME ZONE 'UTC')::date::text AS utc`,
      );
      expect(days.rows[0]?.tokyo).toBeTruthy();
      expect(days.rows[0]?.utc).toBeTruthy();
      if (days.rows[0] && days.rows[0].tokyo !== days.rows[0].utc) {
        await client.query(
          `INSERT INTO pubchi_budget_day (mention_key, utc_day, reserved) VALUES ($1, CURRENT_DATE, 999999)`,
          [key],
        );
      }
      const budget = postgresTokenBudget({ query: client.query.bind(client) }, { dailyCeiling: 10, perRequestCap: 5 });
      const checkBefore = await budget.check(tenant);
      expect(checkBefore.ok).toBe(true);
      const reserved = await budget.reserve(tenant, 3);
      expect(reserved.ok).toBe(true);
      const stored = await client.query<{ utc_day: string }>(
        `SELECT utc_day::text FROM pubchi_budget_day
         WHERE mention_key = $1 AND utc_day = (now() AT TIME ZONE 'UTC')::date`,
        [key],
      );
      expect(stored.rows[0]?.utc_day).toBe(days.rows[0]?.utc);
      const checkAfter = await budget.check(tenant);
      expect(checkAfter.ok).toBe(true);
    } finally {
      await client.query("DELETE FROM pubchi_budget_day WHERE mention_key = $1", [key]);
      await client.query("SET TIME ZONE DEFAULT");
      client.release();
    }
  });

  it("enforces the owner ceiling on the first reservation of a UTC day", async () => {
    const tenant = testTenant({ owner: `first-reservation-${Date.now()}` });
    const budget = postgresTokenBudget(pool, { dailyCeiling: 5, perRequestCap: 10 });
    try {
      expect(await budget.reserve(tenant, 6)).toEqual({ ok: false, code: "BUDGET_EXCEEDED" });
      expect((await budget.reserve(tenant, 5)).ok).toBe(true);
    } finally {
      await pool.query("DELETE FROM pubchi_budget_day WHERE mention_key = $1", [ownerBudgetKey(tenant.owner)]);
    }
  });

  it("atomic reserve rejects a concurrent overshoot", async () => {
    const client = await pool.connect();
    const owner = `k1owner${Date.now().toString(16).padEnd(52, "a").slice(0, 52)}`;
    const tenant = testTenant({ owner });
    const key = ownerBudgetKey(owner);
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS pubchi_budget_day (
          mention_key TEXT NOT NULL,
          utc_day DATE NOT NULL,
          reserved BIGINT NOT NULL DEFAULT 0,
          PRIMARY KEY (mention_key, utc_day)
        )
      `);
      await client.query("DELETE FROM pubchi_budget_day WHERE mention_key = $1", [key]);
      const budget = postgresTokenBudget(pool, { dailyCeiling: 10, perRequestCap: 10 });
      const results = await Promise.all([budget.reserve(tenant, 8), budget.reserve(tenant, 8)]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok)).toHaveLength(1);
      const row = await client.query<{ reserved: string }>(
        `SELECT reserved::text FROM pubchi_budget_day WHERE mention_key = $1`,
        [key],
      );
      expect(row.rows[0]?.reserved).toBe("8");
    } finally {
      await client.query("DELETE FROM pubchi_budget_day WHERE mention_key = $1", [key]);
      client.release();
    }
  });

  it("rolls back the owner reservation when the signer sub-cap rejects", async () => {
    const client = await pool.connect();
    const owner = `k1signerrollback${Date.now().toString(16).padEnd(52, "a").slice(0, 52)}`;
    const tenant = testTenant({ owner });
    const key = ownerBudgetKey(owner);
    const signerKey = `pubchi:${owner}:signer:${TEST_OWNER}`;
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS pubchi_budget_day (
          mention_key TEXT NOT NULL,
          utc_day DATE NOT NULL,
          reserved BIGINT NOT NULL DEFAULT 0,
          PRIMARY KEY (mention_key, utc_day)
        )
      `);
      await client.query("DELETE FROM pubchi_budget_day WHERE mention_key IN ($1, $2)", [key, signerKey]);
      const budget = postgresTokenBudget(pool, { dailyCeiling: 10, perRequestCap: 10, signerDailyCeiling: 1 });
      const reserved = await budget.reserve(tenant, 10, TEST_OWNER);
      expect(reserved).toEqual({ ok: false, code: "BUDGET_EXCEEDED" });
      const rows = await client.query<{ mention_key: string; reserved: string }>(
        `SELECT mention_key, reserved::text FROM pubchi_budget_day WHERE mention_key IN ($1, $2)`,
        [key, signerKey],
      );
      expect(rows.rows).toEqual([]);
    } finally {
      await client.query("DELETE FROM pubchi_budget_day WHERE mention_key IN ($1, $2)", [key, signerKey]);
      client.release();
    }
  });

  it("rejects foreign, cloned and forged handles before changing either table", async () => {
    const tenant = testTenant({ owner: `replay-${Date.now()}` });
    const key = ownerBudgetKey(tenant.owner);
    const limits = { dailyCeiling: 30, perRequestCap: 10 };
    const issuer = postgresTokenBudget(pool, limits);
    const other = postgresTokenBudget(pool, limits);
    try {
      const result = await issuer.reserve(tenant, 10);
      if (!result.ok) throw new Error("reservation failed");
      const original = result.reservation;
      const resized = await issuer.resize(original, 4);
      expect(Object.isFrozen(original)).toBe(true);
      expect(Object.isFrozen(resized)).toBe(true);
      await issuer.settle(original);
      for (const [budget, copy] of [
        [other, original],
        [other, resized],
        [issuer, { ...resized }],
        [issuer, { ...original, tokens: 100 }],
      ] as const) {
        await expect(budget.settle(copy)).rejects.toThrow("Unknown Pubchi budget reservation");
        await expect(budget.refund(copy)).rejects.toThrow("Unknown Pubchi budget reservation");
        await expect(budget.resize(copy, 1)).rejects.toThrow("Unknown Pubchi budget reservation");
      }
      await issuer.refund(resized);
      const balance = await pool.query("SELECT reserved::int AS n FROM pubchi_budget_day WHERE mention_key = $1", [
        key,
      ]);
      const usage = await pool.query("SELECT total_tokens AS n FROM token_usage WHERE mention_key = $1", [key]);
      expect(balance.rows).toEqual([{ n: 4 }]);
      expect(usage.rows).toEqual([{ n: 4 }]);
    } finally {
      await pool.query("DELETE FROM token_usage WHERE mention_key = $1", [key]);
      await pool.query("DELETE FROM pubchi_budget_day WHERE mention_key = $1", [key]);
    }
  });

  function databaseError(code?: string) {
    return Object.assign(new pg.DatabaseError(code ?? "missing SQLSTATE", 0, "error"), { code });
  }

  const refused = Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
  const rejectedWrites = [
    ["resize", refused],
    ["refund", refused],
    ["settle", refused],
    ["settle", databaseError("42501")],
    ["settle", databaseError("42P01")],
    ["resize", databaseError("22003")],
    ["resize", databaseError("25006")],
    ["refund", databaseError("55P03")],
    ["refund", databaseError("53100")],
  ] as const;
  it.each(rejectedWrites)(
    "allows a queued refund when %s fails with %s and preserves earlier spend",
    async (operation, error) => {
      const tenant = testTenant({ owner: `rejected-${operation}-${Date.now()}` });
      const key = ownerBudgetKey(tenant.owner);
      const keys = [key, `${key}:signer:${TEST_OWNER}`];
      const checkout = vi.fn<() => Promise<pg.PoolClient>>(() => pool.connect());
      const budget = postgresTokenBudget(
        { query: pool.query.bind(pool), connect: checkout },
        { dailyCeiling: 30, perRequestCap: 10 },
      );
      try {
        // A zero baseline would hide an excessive refund behind GREATEST(0, ...).
        const previous = await budget.reserve(tenant, 10, TEST_OWNER);
        if (!previous.ok) throw new Error("reservation failed");
        await budget.settle(previous.reservation);
        const reserved = await budget.reserve(tenant, 10, TEST_OWNER);
        if (!reserved.ok) throw new Error("reservation failed");
        const original = reserved.reservation;
        const handle = operation === "resize" ? original : await budget.resize(original, 4);
        if (error === refused) {
          checkout.mockRejectedValueOnce(error);
        } else {
          checkout.mockResolvedValueOnce(
            Object.assign(new pg.Client(), {
              query: vi.fn<() => Promise<pg.QueryResult>>().mockRejectedValueOnce(error),
              release: vi.fn<pg.PoolClient["release"]>(),
            }),
          );
        }
        const write = operation === "resize" ? budget.resize(handle, 0) : budget[operation](handle);
        const refund = budget.refund(original);
        await expect(write).rejects.toMatchObject({ phase: error === refused ? "checkout" : "query", cause: error });
        await refund;
        await budget.refund(handle);
        await budget.settle(original);
        const balances = await pool.query(
          "SELECT reserved::int AS n FROM pubchi_budget_day WHERE mention_key = ANY($1)",
          [keys],
        );
        expect(balances.rows).toEqual([{ n: 10 }, { n: 10 }]);
        const usage = await pool.query("SELECT total_tokens AS n FROM token_usage WHERE mention_key = $1", [key]);
        expect(usage.rows).toEqual([{ n: 10 }]);
      } finally {
        await pool.query("DELETE FROM token_usage WHERE mention_key = $1", [key]);
        await pool.query("DELETE FROM pubchi_budget_day WHERE mention_key = ANY($1)", [keys]);
      }
    },
  );

  // The same error as a checkout failure cannot justify replay after dispatch.
  const lostAcknowledgements = [
    ["resize", refused],
    ["refund", refused],
    ["settle", refused],
    ["settle", databaseError("08006")],
    ["settle", databaseError("40003")],
    ["settle", databaseError("57P01")],
    ["settle", databaseError("58000")],
    ["settle", databaseError("XX000")],
    ["settle", databaseError()],
    ["settle", Object.assign(new Error("not a Postgres response"), { code: "42501" })],
  ] as const;
  it.each(lostAcknowledgements)(
    "does not replay a committed %s after losing its acknowledgement (%s)",
    async (operation, lost) => {
      const tenant = testTenant({ owner: `lost-ack-${operation}-${Date.now()}` });
      const key = ownerBudgetKey(tenant.owner);
      const keys = [key, `${key}:signer:${TEST_OWNER}`];
      const checkout = vi.fn<() => Promise<pg.PoolClient>>(() => pool.connect());
      const interrupted = Object.assign(new pg.Client(), {
        query: async (sql: string, params: unknown[]) => {
          await pool.query(sql, params);
          interrupted.emit("error", lost);
          throw lost;
        },
        release: vi.fn<pg.PoolClient["release"]>(),
      });
      const budget = postgresTokenBudget(
        { query: pool.query.bind(pool), connect: checkout },
        { dailyCeiling: 30, perRequestCap: 10 },
      );
      try {
        const previous = await budget.reserve(tenant, 10, TEST_OWNER);
        if (!previous.ok) throw new Error("reservation failed");
        await budget.settle(previous.reservation);
        const current = await budget.reserve(tenant, 10, TEST_OWNER);
        if (!current.ok) throw new Error("reservation failed");
        const original = current.reservation;
        const handle = operation === "resize" ? original : await budget.resize(original, 4);
        checkout.mockResolvedValueOnce(interrupted);
        const write = operation === "resize" ? budget.resize(handle, 0) : budget[operation](handle);
        // HTTP tries to refund after an error. A queued operation must see the same uncertain state.
        const refund = budget.refund(handle);
        await expect(write).rejects.toMatchObject({ phase: "query", cause: lost });
        expect(interrupted.release).toHaveBeenCalledExactlyOnceWith(true);
        expect(interrupted.listenerCount("error")).toBe(0);
        await expect(refund).rejects.toThrow("unknown outcome");
        await expect(budget.settle(original)).rejects.toThrow("unknown outcome");
        await expect(budget.resize(original, 0)).rejects.toThrow("unknown outcome");
        const expected = operation === "settle" ? 14 : 10;
        const balances = await pool.query(
          "SELECT reserved::int AS n FROM pubchi_budget_day WHERE mention_key = ANY($1)",
          [keys],
        );
        expect(balances.rows).toEqual([{ n: expected }, { n: expected }]);
        const usage = await pool.query("SELECT sum(total_tokens)::int AS n FROM token_usage WHERE mention_key = $1", [
          key,
        ]);
        expect(usage.rows).toEqual([{ n: expected }]);
      } finally {
        await pool.query("DELETE FROM token_usage WHERE mention_key = $1", [key]);
        await pool.query("DELETE FROM pubchi_budget_day WHERE mention_key = ANY($1)", [keys]);
      }
    },
  );

  it.each(["resize", "refund"] as const)("locks the owner before the signer during %s", async (operation) => {
    const tenant = testTenant({ owner: `order-${operation}-${Date.now()}` });
    const blocker = await pool.connect();
    // Make the old unordered UPDATE visit the signer first, regardless of planner statistics.
    const writer = new pg.Pool({
      connectionString: pgUrl,
      max: 1,
      options: "-c enable_indexscan=off -c enable_bitmapscan=off",
    });
    try {
      const budget = postgresTokenBudget(writer, { dailyCeiling: 30, perRequestCap: 10 });
      const result = await budget.reserve(tenant, 10, TEST_OWNER);
      if (!result.ok) throw new Error("reservation failed");
      const { reservation } = result;
      const { key, signerKey, utcDay } = reservation;
      const {
        rows: [session],
      } = await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      // Move the owner tuple behind the signer and simulate reserve() holding its first lock.
      await blocker.query("UPDATE pubchi_budget_day SET reserved = reserved WHERE mention_key = $1", [key]);
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM pubchi_budget_day WHERE mention_key = $1 FOR UPDATE", [key]);
      const pending = operation === "resize" ? budget.resize(reservation, 4) : budget.refund(reservation);
      try {
        await vi.waitFor(
          async () => {
            const wait = await blocker.query("SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked", [
              session.pid,
            ]);
            expect(wait.rows[0].blocked).toBe(true);
          },
          { timeout: 5_000, interval: 10 },
        );
        // reserve() must still be able to lock the signer without creating a cycle.
        const signer = await blocker.query("SELECT 1 FROM pubchi_budget_day WHERE mention_key = $1 FOR UPDATE NOWAIT", [
          signerKey,
        ]);
        expect(signer.rowCount).toBe(1);
      } finally {
        await blocker.query("ROLLBACK");
        await pending;
      }
      const { rows } = await writer.query(
        "SELECT reserved::int AS n FROM pubchi_budget_day WHERE mention_key = ANY($1) AND utc_day = $2",
        [[key, signerKey], utcDay],
      );
      const n = operation === "resize" ? 4 : 0;
      expect(rows).toEqual([{ n }, { n }]);
    } finally {
      blocker.release(true);
      await writer.end();
      await pool.query("DELETE FROM pubchi_budget_day WHERE mention_key = ANY($1)", [
        [ownerBudgetKey(tenant.owner), signerBudgetKey(tenant.owner, TEST_OWNER)],
      ]);
    }
  });

  it.each(["resize", "refund"] as const)("rolls back both balances if the signer %s fails", async (operation) => {
    const client = await pool.connect();
    try {
      // A temporary table isolates the injected failure from other budget users.
      await client.query(`CREATE TEMP TABLE pubchi_budget_day (
        mention_key text, utc_day date, reserved bigint, PRIMARY KEY (mention_key, utc_day),
        CONSTRAINT signer_failure CHECK (mention_key NOT LIKE '%:signer:%' OR reserved >= 10)
      )`);
      const budget = postgresTokenBudget({ query: client.query.bind(client) }, { dailyCeiling: 30, perRequestCap: 10 });
      const reserved = await budget.reserve(testTenant(), 10, TEST_OWNER);
      if (!reserved.ok) throw new Error("reservation failed");
      const balances = async () =>
        (await client.query("SELECT reserved::int AS n FROM pubchi_budget_day ORDER BY mention_key")).rows;
      const adjust = () =>
        operation === "resize" ? budget.resize(reserved.reservation, 4) : budget.refund(reserved.reservation);
      await expect(adjust()).rejects.toMatchObject({
        phase: "query",
        sqlstate: "23514",
        cause: expect.objectContaining({ constraint: "signer_failure" }),
      });
      expect(await balances()).toEqual([{ n: 10 }, { n: 10 }]);
      await client.query("ALTER TABLE pubchi_budget_day DROP CONSTRAINT signer_failure");
      await adjust();
      const n = operation === "resize" ? 4 : 0;
      expect(await balances()).toEqual([{ n }, { n }]);
    } finally {
      await client.query("DROP TABLE IF EXISTS pg_temp.pubchi_budget_day");
      client.release();
    }
  });

  it.each(["settle", "refund"] as const)("keeps only the first concurrent terminal operation (%s)", async (first) => {
    const tenant = testTenant({ owner: `terminal-${first}-${Date.now()}` });
    const key = ownerBudgetKey(tenant.owner);
    const budget = postgresTokenBudget(pool, { dailyCeiling: 30, perRequestCap: 10 });
    try {
      const reserved = await budget.reserve(tenant, 10);
      if (!reserved.ok) throw new Error("reservation failed");
      const r = reserved.reservation;
      await Promise.all([budget[first](r), budget.settle(r), budget.refund(r)]);
      const expected = first === "settle" ? 10 : 0;
      const balance = await pool.query("SELECT reserved::int AS n FROM pubchi_budget_day WHERE mention_key = $1", [
        key,
      ]);
      const usage = await pool.query(
        "SELECT COALESCE(sum(total_tokens), 0)::int AS n FROM token_usage WHERE mention_key = $1",
        [key],
      );
      expect(balance.rows).toEqual([{ n: expected }]);
      expect(usage.rows).toEqual([{ n: expected }]);
    } finally {
      await pool.query("DELETE FROM token_usage WHERE mention_key = $1", [key]);
      await pool.query("DELETE FROM pubchi_budget_day WHERE mention_key = $1", [key]);
    }
  });

  it("keeps terminal reservations terminal across settle and refund sequences", async () => {
    const client = await pool.connect();
    const owner = `k1terminal${Date.now().toString(16).padEnd(52, "a").slice(0, 52)}`;
    const tenant = testTenant({ owner });
    const key = ownerBudgetKey(owner);
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS pubchi_budget_day (
          mention_key TEXT NOT NULL,
          utc_day DATE NOT NULL,
          reserved BIGINT NOT NULL DEFAULT 0,
          PRIMARY KEY (mention_key, utc_day)
        )
      `);
      await client.query("DELETE FROM pubchi_budget_day WHERE mention_key = $1", [key]);
      const budget = postgresTokenBudget({ query: client.query.bind(client) }, { dailyCeiling: 30, perRequestCap: 10 });

      const settled = await budget.reserve(tenant, 10);
      expect(settled.ok).toBe(true);
      if (!settled.ok) return;
      await budget.settle(settled.reservation);
      expect((await budget.resize(settled.reservation, 1)).tokens).toBe(10);
      await budget.refund(settled.reservation);

      const resized = await budget.reserve(tenant, 10);
      expect(resized.ok).toBe(true);
      if (!resized.ok) return;
      const resizedReservation = await budget.resize(resized.reservation, 4);
      await budget.refund(resizedReservation);
      expect((await budget.resize(resizedReservation, 5)).tokens).toBe(0);

      const refunded = await budget.reserve(tenant, 10);
      expect(refunded.ok).toBe(true);
      if (!refunded.ok) return;
      await budget.refund(refunded.reservation);
      await budget.refund(refunded.reservation);
      expect((await budget.resize(refunded.reservation, 5)).tokens).toBe(0);
      const row = await client.query<{ reserved: string }>(
        `SELECT reserved::text FROM pubchi_budget_day WHERE mention_key = $1`,
        [key],
      );
      expect(row.rows[0]?.reserved).toBe("10");
    } finally {
      await client.query("DELETE FROM pubchi_budget_day WHERE mention_key = $1", [key]);
      client.release();
    }
  });

  it("keeps a terminal marker effective across UTC midnight", async () => {
    const client = await pool.connect();
    const owner = `k1midnight${Date.now().toString(16).padEnd(52, "a").slice(0, 52)}`;
    const tenant = testTenant({ owner });
    const key = ownerBudgetKey(owner);
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS pubchi_budget_day (
          mention_key TEXT NOT NULL,
          utc_day DATE NOT NULL,
          reserved BIGINT NOT NULL DEFAULT 0,
          PRIMARY KEY (mention_key, utc_day)
        )
      `);
      await client.query("DELETE FROM pubchi_budget_day WHERE mention_key = $1", [key]);
      const budget = postgresTokenBudget({ query: client.query.bind(client) }, { dailyCeiling: 10, perRequestCap: 10 });
      const reserved = await budget.reserve(tenant, 10);
      expect(reserved.ok).toBe(true);
      if (!reserved.ok) return;
      vi.useFakeTimers();
      vi.setSystemTime(new Date(`${reserved.reservation.utcDay}T23:59:59Z`));
      await budget.settle(reserved.reservation);
      const nextDay = new Date(`${reserved.reservation.utcDay}T00:00:01Z`);
      nextDay.setUTCDate(nextDay.getUTCDate() + 1);
      vi.setSystemTime(nextDay);
      expect((await budget.resize(reserved.reservation, 1)).tokens).toBe(10);
      await budget.refund(reserved.reservation);
      const row = await client.query<{ reserved: string }>(
        `SELECT reserved::text FROM pubchi_budget_day WHERE mention_key = $1`,
        [key],
      );
      expect(row.rows[0]?.reserved).toBe("10");
    } finally {
      vi.useRealTimers();
      await client.query("DELETE FROM pubchi_budget_day WHERE mention_key = $1", [key]);
      client.release();
    }
  });
});
