import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdmissionDeadlineError, postgresC5ScoutBudget } from "@pubky/bot-kit/scout/budget";

const TOOL = "recovery_test";
const budgetOn = (pool: pg.Pool) =>
  postgresC5ScoutBudget(pool, { tool: TOOL, ownerKey: (owner) => `${TOOL}:${owner}`, ownerDailyCap: 10 });

describe("a commit of a reservation that is lost or late", () => {
  const pools: pg.Pool[] = [];
  const open = (config: pg.PoolConfig) => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ...config });
    pools.push(pool);
    return pool;
  };
  afterEach(async () => {
    await open({ max: 1 }).query("DELETE FROM scout_queries WHERE tool = $1", [TOOL]);
    await Promise.all(pools.splice(0).map((pool) => pool.end()));
  });

  /** The server needs 100 ms to commit. The client is cut off 20 ms after it asked, for the first `losses` commits. */
  function poolThatLoses(max: number, losses: number) {
    const pool = open({ max, options: "-c commit_delay=100000 -c commit_siblings=0" });
    let left = losses;
    let sent = () => {};
    const committing = new Promise<void>((resolve) => (sent = resolve));
    const connect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
    const lossy = async () => {
      const client = await connect();
      const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
      const release = client.release.bind(client);
      const socket = (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream;
      return Object.assign(client, {
        query: (...args: unknown[]) => {
          const answer = query(...args);
          if (args[0] === "COMMIT") {
            sent();
            if (left > 0) setTimeout(() => socket.destroy(), 20);
            left -= 1;
          }
          return answer;
        },
        release: (destroy?: boolean) => {
          Object.assign(client, { query, release });
          release(destroy);
        },
      });
    };
    return Object.assign(Object.create(pool) as pg.Pool, { connect: lossy, query: pool.query.bind(pool), committing });
  }

  const ledger = async (pool: pg.Pool) =>
    (
      await pool.query<{ key: string }>("SELECT mention_key AS key FROM scout_queries WHERE tool = $1 ORDER BY 1", [
        TOOL,
      ])
    ).rows;

  it("takes the slots back once that commit is visible, on a pool with one connection", async () => {
    const pool = poolThatLoses(1, 1);
    const observer = open({ max: 1 });
    expect(await budgetOn(observer).reserve("other", 1)).toBe(true);
    const started = performance.now();
    await expect(
      budgetOn(pool).reserve("alice", 2, undefined, () => 5_000 - (performance.now() - started)),
    ).rejects.toThrow(/connection/i);
    // No checkout timeout is set, so this would wait forever if the lost connection kept its place.
    expect((await pool.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
    expect(await ledger(observer)).toEqual([{ key: `${TOOL}:other` }]);
  });

  it("deletes only its own row, although the server gave the id to someone else after a crash", async () => {
    const pool = poolThatLoses(1, 1);
    const holder = open({ max: 1 });
    const lock = await holder.connect();
    const observer = open({ max: 1 });
    try {
      const started = performance.now();
      const reservation = budgetOn(pool).reserve("alice", 1, undefined, () => 5_000 - (performance.now() - started));
      // Queue for the lock behind the lost transaction and ahead of its recovery.
      const locked = pool.committing
        .then(() => lock.query("BEGIN"))
        .then(() => lock.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [TOOL, `${TOOL}:alice`]));
      await expect(reservation).rejects.toThrow(/connection/i);
      await locked;
      const taken = await observer.query(
        "UPDATE scout_queries SET mention_key = $2, created_at = created_at + interval '1 millisecond' WHERE tool = $1",
        [TOOL, `${TOOL}:bob`],
      );
      expect(taken.rowCount).toBe(1);
      await lock.query("COMMIT");
      // The recovery is done once the pool of one answers.
      await pool.query("SELECT 1");
      expect(await ledger(observer)).toEqual([{ key: `${TOOL}:bob` }]);
    } finally {
      lock.release();
    }
  });

  it("lets others use the pool while the lock stays taken, and recovers later", async () => {
    const pool = poolThatLoses(1, 1);
    const lock = await open({ max: 1 }).connect();
    try {
      const started = performance.now();
      const reservation = budgetOn(pool).reserve("alice", 1, undefined, () => 5_000 - (performance.now() - started));
      const locked = pool.committing
        .then(() => lock.query("BEGIN"))
        .then(() => lock.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [TOOL, `${TOOL}:alice`]));
      await expect(reservation).rejects.toThrow(/connection/i);
      await locked;
      await pool.query("SELECT 1");
      expect(performance.now() - started).toBeLessThan(4_000);
      expect(await ledger(pool)).toHaveLength(1);
      await lock.query("COMMIT");
      await vi.waitFor(async () => expect(await ledger(pool)).toEqual([]), { timeout: 8_000, interval: 100 });
    } finally {
      lock.release();
    }
  }, 20_000);

  it("frees a late slot before the next request in the queue counts it", async () => {
    const pool = open({ max: 1, options: "-c commit_delay=100000 -c commit_siblings=0" });
    const budget = postgresC5ScoutBudget(pool, { tool: TOOL, ownerKey: () => `${TOOL}:alice`, ownerDailyCap: 1 });
    const started = performance.now();
    const within = (ms: number) => () => ms - (performance.now() - started);
    const late = budget.reserve("alice", 1, undefined, within(60));
    const next = budget.reserve("alice", 1, undefined, within(5_000));
    await expect(late).rejects.toBeInstanceOf(AdmissionDeadlineError);
    expect(await next).toBe(true);
    expect(await ledger(pool)).toHaveLength(1);
  });

  it("gives the connection back after a late commit, although the table is locked for longer", async () => {
    const pool = poolThatLoses(1, 0);
    await pool.query("SELECT 1");
    const locker = await open({ max: 1 }).connect();
    try {
      await locker.query("BEGIN");
      const deadline = performance.now() + 60;
      const reservation = budgetOn(pool).reserve("alice", 1, undefined, () => deadline - performance.now());
      // Queued behind the commit, so it is granted before anything can delete the slot.
      const locked = pool.committing.then(() => locker.query("LOCK TABLE scout_queries IN ACCESS EXCLUSIVE MODE"));
      await expect(reservation).rejects.toBeInstanceOf(AdmissionDeadlineError);
      await locked;
      // Longer than one attempt may wait for a lock.
      const started = performance.now();
      while (performance.now() - started < 3_000) {
        const asked = performance.now();
        await pool.query("SELECT 1");
        expect(performance.now() - asked).toBeLessThan(2_600);
      }
      expect((await locker.query("SELECT 1 FROM scout_queries WHERE tool = $1", [TOOL])).rowCount).toBe(1);
      await locker.query("COMMIT");
      await vi.waitFor(async () => expect(await ledger(pool)).toEqual([]), { timeout: 8_000, interval: 100 });
    } finally {
      locker.release();
    }
  }, 20_000);

  it("recovers when every connection of the pool is lost at once", async () => {
    const pool = poolThatLoses(4, 4);
    const owners = ["a", "b", "c", "d"];
    const started = performance.now();
    const outcomes = await Promise.allSettled(
      owners.map((owner) => budgetOn(pool).reserve(owner, 1, undefined, () => 5_000 - (performance.now() - started))),
    );
    expect(outcomes.map((outcome) => outcome.status)).toEqual(owners.map(() => "rejected"));
    expect(await ledger(pool)).toEqual([]);
    expect(await budgetOn(pool).reserve("a", 1)).toBe(true);
    expect(await ledger(pool)).toEqual([{ key: `${TOOL}:a` }]);
  });
});
