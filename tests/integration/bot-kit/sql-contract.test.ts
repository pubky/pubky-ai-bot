import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { setSwitch, switchOn } from "@pubky/bot-kit/queue/switch-store";
import { ScoutClient } from "@pubky/bot-kit/scout/client";
import {
  checkNlqDailyBudget,
  checkScoutBudgets,
  postgresC5ScoutBudget,
  postgresComposedQueryBudget,
  releaseScoutCall,
  reserveScoutCall,
} from "@pubky/bot-kit/scout/budget";
import { finalizeWebCall, reserveWebCall } from "@pubky/bot-kit/web/budget";
import type { PersonaLedgerIdentity } from "@pubky/bot-kit/policy/persona-ledger";
import { DatabaseMigrator } from "../../../apps/jeb/src/infrastructure/database/migrator.js";
import { PubchiMigrator } from "../../../apps/pubchi/src/infrastructure/database/pubchi-migrator.js";
import { C5_SCOUT_BUDGET, COMPOSED_QUERY_BUDGET } from "../../../apps/pubchi/src/env.js";
import { postgresPubchiKnowledgeBudget } from "../../../apps/pubchi/src/knowledge-budget.js";
import { withFreshDatabase } from "../../helpers/fresh-database.js";

const limits = {
  scoutPerMentionCap: 1,
  scoutDailyCeiling: 10,
  scoutRawPerUserDaily: 2,
  scoutRawGlobalDaily: 5,
};

async function recordQuery(pool: pg.Pool, key: string, identity?: PersonaLedgerIdentity) {
  const client = new ScoutClient(
    { scoutUrl: "http://127.0.0.1:9", scoutTimeoutMs: 100, scoutLimitMax: 10 },
    pool,
    identity,
  );
  await client.record({
    tool: "search_posts",
    cypher: "MATCH (n) RETURN n LIMIT 1",
    params: {},
    rows: 1,
    truncated: false,
    duration_ms: 1,
    ok: true,
    error_code: null,
    mention_key: key,
  });
}

async function checkSharedSql(pool: pg.Pool) {
  expect(await switchOn(pool, "scout")).toBe(false);
  await setSwitch(pool, "scout", true);
  expect(await switchOn(pool, "scout")).toBe(true);
  await setSwitch(pool, "scout", false);

  const call = { tool: "search_posts", mentionKey: "contract", raw: false };
  const reservation = await reserveScoutCall(pool, limits, call);
  expect(reservation.blocked).toBe(false);
  expect(await checkScoutBudgets(pool, limits, call)).toEqual({ blocked: true, reason: "per_mention_scout_cap" });
  await releaseScoutCall(pool, reservation.reservationId!);
  expect(await checkScoutBudgets(pool, limits, call)).toEqual({ blocked: false });
  await recordQuery(pool, call.mentionKey);
  expect(await checkNlqDailyBudget(pool, 1, call.mentionKey)).toEqual({ blocked: true, reason: "nlq_daily_ceiling" });
}

// Hold writes but allow reads. Without serialization both callers will have
// counted the last slot by the time they block on INSERT. With serialization
// the second caller waits on the advisory lock before it can count.
async function raceLastSlot(
  pool: pg.Pool,
  budget: { allow(owner: string): Promise<boolean> },
  owners: [string, string],
) {
  const gate = await pool.connect();
  let attempts;
  try {
    await gate.query("BEGIN");
    await gate.query("LOCK TABLE scout_queries IN SHARE MODE");
    attempts = Promise.allSettled(owners.map((owner) => budget.allow(owner)));
    await vi.waitFor(
      async () => {
        const waiting = await gate.query(
          `SELECT pid FROM pg_locks WHERE NOT granted
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND (locktype = 'advisory' OR relation = 'scout_queries'::regclass)`,
        );
        expect(waiting.rowCount).toBe(owners.length);
      },
      { timeout: 5_000, interval: 10 },
    );
  } finally {
    try {
      await gate.query("ROLLBACK");
    } finally {
      gate.release();
    }
  }
  expect(await attempts).toEqual(
    expect.arrayContaining([
      { status: "fulfilled", value: true },
      { status: "fulfilled", value: false },
    ]),
  );
}

describe("Bot Kit SQL on independent application migrations", () => {
  it("admits one concurrent retrieval for the last knowledge slot of an owner", async () => {
    await withFreshDatabase(async (pool) => {
      await new PubchiMigrator(pool).runMigrations();
      const budget = postgresPubchiKnowledgeBudget(pool, { ownerDailyCap: 2 });
      expect(await budget.allow("alice")).toBe(true);
      await raceLastSlot(pool, budget, ["alice", "alice"]);
      expect(await budget.allow("bob")).toBe(true);
      const ledger = await pool.query(
        `SELECT mention_key FROM scout_queries WHERE tool = 'knowledge_search' AND error_code = 'BUDGET_RESERVED'
         ORDER BY mention_key`,
      );
      expect(ledger.rows).toEqual([
        { mention_key: "pubchi:alice" },
        { mention_key: "pubchi:alice" },
        { mention_key: "pubchi:bob" },
      ]);
    });
  });

  it("admits one concurrent owner for the last global composed query slot", async () => {
    await withFreshDatabase(async (pool) => {
      await new PubchiMigrator(pool).runMigrations();
      const budget = postgresComposedQueryBudget(pool, { ...COMPOSED_QUERY_BUDGET, globalDailyCap: 2 });
      expect(await budget.allow("seed")).toBe(true);
      await raceLastSlot(pool, budget, ["alice", "bob"]);
      const ledger = await pool.query(
        `SELECT mention_key FROM scout_queries WHERE tool = 'composed_cypher' AND error_code = 'BUDGET_RESERVED'
         ORDER BY id`,
      );
      expect(ledger.rows).toEqual([
        { mention_key: "pubchi:seed" },
        { mention_key: expect.stringMatching(/^pubchi:(alice|bob)$/) },
      ]);
    });
  });

  it("releases the transaction and leaves the slot available after a reservation fails", async () => {
    await withFreshDatabase(async (pool) => {
      await new PubchiMigrator(pool).runMigrations();
      const budgets = [
        postgresPubchiKnowledgeBudget(pool, { ownerDailyCap: 1 }),
        postgresComposedQueryBudget(pool, { ...COMPOSED_QUERY_BUDGET, globalDailyCap: 1 }),
      ];
      await pool.query(
        "ALTER TABLE scout_queries ADD CONSTRAINT fail_reservation CHECK (error_code <> 'BUDGET_RESERVED')",
      );
      for (const budget of budgets) {
        await expect(budget.allow("alice")).rejects.toMatchObject({ constraint: "fail_reservation" });
        expect(pool.idleCount).toBe(pool.totalCount);
      }
      await pool.query("ALTER TABLE scout_queries DROP CONSTRAINT fail_reservation");
      for (const budget of budgets) {
        expect(await budget.allow("alice")).toBe(true);
        expect(await budget.allow("alice")).toBe(false);
      }
    });
  });

  it("uses the base Scout ledger and deployed owner keys on Pubchi", async () => {
    await withFreshDatabase(async (pool) => {
      await new PubchiMigrator(pool).runMigrations();
      await checkSharedSql(pool);
      const c5 = postgresC5ScoutBudget(pool, C5_SCOUT_BUDGET);
      expect(await c5.reserve("alice", 1)).toBe(true);
      expect(await c5.reserve("alice", 20)).toBe(false);
      const composed = postgresComposedQueryBudget(pool, { ...COMPOSED_QUERY_BUDGET, ownerDailyCap: 1 });
      expect(await composed.allow("alice")).toBe(true);
      expect(await composed.allow("alice")).toBe(false);
      const ledger = await pool.query(
        "SELECT tool, mention_key FROM scout_queries WHERE error_code = 'BUDGET_RESERVED' ORDER BY id",
      );
      expect(ledger.rows).toEqual([
        { tool: "pubchi_c5", mention_key: "pubchi:alice:c5" },
        { tool: "composed_cypher", mention_key: "pubchi:alice" },
      ]);
      const columns = await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'scout_queries' AND column_name = 'persona_id'",
      );
      expect(columns.rows).toEqual([]);
    });
  });

  it("supports base rows and persona-attributed Scout and web calls on Jeb", async () => {
    await withFreshDatabase(async (pool) => {
      await new DatabaseMigrator(pool).runMigrations();
      await checkSharedSql(pool);
      const {
        rows: [identity],
      } = await pool.query<PersonaLedgerIdentity>(
        `SELECT id, current_version AS version, manifest_hash AS "manifestHash", bot_pk AS "botPk" FROM personas WHERE id = 'jeb'`,
      );
      const persona = { identity, dailyCeiling: 2, perMentionCeiling: 1 };
      const reservation = await reserveScoutCall(pool, limits, {
        tool: "query_graph",
        mentionKey: "persona",
        author: "alice",
        raw: true,
        persona,
      });
      expect(reservation.blocked).toBe(false);
      await releaseScoutCall(pool, reservation.reservationId!);
      await recordQuery(pool, "persona", identity);
      const web = await reserveWebCall(
        pool,
        { webDailyCeiling: 3, webPerMentionCap: 1 },
        {
          provider: "brave",
          queryHash: "hash",
          mentionKey: "persona",
          persona,
        },
      );
      expect(web.blocked).toBe(false);
      await finalizeWebCall(pool, web.reservationId!, { provider: "brave", ok: true, sourcesCount: 1, durationMs: 1 });
      const result = await pool.query(
        `SELECT persona_version FROM scout_queries WHERE mention_key = 'persona' AND ok
         UNION ALL SELECT persona_version FROM web_queries WHERE mention_key = 'persona' AND ok`,
      );
      expect(result.rows).toEqual([{ persona_version: identity.version }, { persona_version: identity.version }]);
    });
  });
});
