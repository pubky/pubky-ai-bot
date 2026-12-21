import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { killSwitchOn, setSwitch, switchOn } from "@pubky/bot-kit/queue/switch-store";
import { ScoutClient } from "@pubky/bot-kit/scout/client";
import {
  checkNlqDailyBudget,
  checkScoutBudgets,
  postgresC5ScoutBudget,
  postgresComposedQueryBudget,
  releaseScoutCall,
  reserveScoutCall,
  resetScoutBreakerForTests,
} from "@pubky/bot-kit/scout/budget";
import { createScoutTools } from "@pubky/bot-kit/scout/tools";
import { startScoutStub } from "../../../apps/jeb/src/scout/stub.js";
import { finalizeWebCall, reserveWebCall } from "@pubky/bot-kit/web/budget";
import { insertWebQuery } from "@pubky/bot-kit/web/web-store";
import { ScoutWriteCanary } from "@pubky/bot-kit/scout/canary";
import { KnowledgeStore } from "@pubky/bot-kit/knowledge/store";
import { LOCAL_EMBED_DIM, LOCAL_EMBED_MODEL } from "@pubky/bot-kit/knowledge/types";
import type { PersonaLedgerIdentity } from "@pubky/bot-kit/policy/persona-ledger";
import { DatabaseMigrator } from "../../../apps/jeb/src/infrastructure/database/migrator.js";
import { PubchiMigrator } from "../../../apps/pubchi/src/infrastructure/database/pubchi-migrator.js";
import { C5_SCOUT_BUDGET, COMPOSED_QUERY_BUDGET } from "../../../apps/pubchi/src/env.js";
import { postgresPubchiKnowledgeBudget } from "../../../apps/pubchi/src/knowledge-budget.js";
import { postgresPubchiWebBudget } from "../../../apps/pubchi/src/web-search.js";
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

async function insertFailedRawQuery(pool: pg.Pool, mentionKey: string) {
  await pool.query(
    `INSERT INTO scout_queries (tool, cypher_hash, params_hash, rows, truncated, duration_ms, ok, error_code, mention_key)
     VALUES ('query_graph', 'raw', 'raw', 0, FALSE, 1, FALSE, 'TIMEOUT', $1)`,
    [mentionKey],
  );
}

async function ageRow(pool: pg.Pool, id: string | undefined, minutes: number) {
  await pool.query("UPDATE scout_queries SET created_at = now() - make_interval(mins => $2) WHERE id = $1", [
    id,
    minutes,
  ]);
}

// The raw caps keep counting failed raw queries but drop an orphaned admission once stale.
async function checkRawGlobalSql(pool: pg.Pool) {
  const raw = { tool: "query_graph", mentionKey: "raw-orphan", raw: true };
  await insertFailedRawQuery(pool, "raw-failed");
  const orphan = await reserveScoutCall(pool, limits, raw);
  expect(orphan.blocked).toBe(false);
  const probe = { ...raw, mentionKey: "raw-probe" };
  const twoRaw = { ...limits, scoutRawGlobalDaily: 2 };
  expect(await checkScoutBudgets(pool, twoRaw, probe)).toEqual({ blocked: true, reason: "raw_global_daily_cap" });
  await ageRow(pool, orphan.reservationId, 11);
  expect(await checkScoutBudgets(pool, twoRaw, probe)).toEqual({ blocked: false });
  expect(await checkScoutBudgets(pool, { ...limits, scoutRawGlobalDaily: 1 }, probe)).toEqual({
    blocked: true,
    reason: "raw_global_daily_cap",
  });
  await pool.query("DELETE FROM scout_queries WHERE mention_key IN ('raw-orphan', 'raw-failed')");
}

// Pubchi has no handled_mentions table, so only Jeb can attribute raw calls to an author.
async function checkRawPerUserSql(pool: pg.Pool) {
  const keys = ["raw-user-orphan", "raw-user-failed"];
  for (const key of keys) {
    await pool.query("INSERT INTO handled_mentions (mention_key, status, author) VALUES ($1, 'published', 'bob')", [
      key,
    ]);
  }
  const raw = { tool: "query_graph", mentionKey: keys[0], author: "bob", raw: true };
  await insertFailedRawQuery(pool, keys[1]);
  const orphan = await reserveScoutCall(pool, limits, raw);
  expect(orphan.blocked).toBe(false);
  const probe = { ...raw, mentionKey: "raw-user-probe" };
  const twoPerUser = { ...limits, scoutRawGlobalDaily: 100, scoutRawPerUserDaily: 2 };
  expect(await checkScoutBudgets(pool, twoPerUser, probe)).toEqual({
    blocked: true,
    reason: "raw_per_user_daily_cap",
  });
  await ageRow(pool, orphan.reservationId, 11);
  expect(await checkScoutBudgets(pool, twoPerUser, probe)).toEqual({ blocked: false });
  expect(await checkScoutBudgets(pool, { ...twoPerUser, scoutRawPerUserDaily: 1 }, probe)).toEqual({
    blocked: true,
    reason: "raw_per_user_daily_cap",
  });
  await pool.query("DELETE FROM scout_queries WHERE mention_key = ANY($1::text[])", [keys]);
  await pool.query("DELETE FROM handled_mentions WHERE mention_key = ANY($1::text[])", [keys]);
}

async function checkSharedSql(pool: pg.Pool) {
  expect(await switchOn(pool, "scout")).toBe(false);
  await setSwitch(pool, "scout", true);
  expect(await switchOn(pool, "scout")).toBe(true);
  await setSwitch(pool, "scout", false);

  // The global switch drives every named switch and the legacy row.
  expect(await killSwitchOn(pool)).toBe(false);
  await setSwitch(pool, "global", true);
  expect(await killSwitchOn(pool)).toBe(true);
  expect(await switchOn(pool, "scout")).toBe(true);
  await setSwitch(pool, "global", false);
  expect(await killSwitchOn(pool)).toBe(false);
  expect(await switchOn(pool, "scout")).toBe(false);

  const call = { tool: "search_posts", mentionKey: "contract", raw: false };
  const reservation = await reserveScoutCall(pool, limits, call);
  expect(reservation.blocked).toBe(false);
  expect(await checkScoutBudgets(pool, limits, call)).toEqual({ blocked: true, reason: "per_mention_scout_cap" });
  await releaseScoutCall(pool, reservation.reservationId!);
  expect(await checkScoutBudgets(pool, limits, call)).toEqual({ blocked: false });

  // A call that died before releasing keeps its row. It stops counting once stale.
  const orphan = await reserveScoutCall(pool, limits, call);
  expect(await reserveScoutCall(pool, limits, call)).toEqual({ blocked: true, reason: "per_mention_scout_cap" });
  const age = (minutes: number) =>
    pool.query("UPDATE scout_queries SET created_at = now() - make_interval(mins => $2) WHERE id = $1", [
      orphan.reservationId,
      minutes,
    ]);
  const elsewhere = { ...call, mentionKey: "other" };
  const oneADay = { ...limits, scoutDailyCeiling: 1 };
  // Before any aging: an aged row can fall into the previous UTC day just after midnight.
  expect(await checkScoutBudgets(pool, oneADay, elsewhere)).toEqual({ blocked: true, reason: "daily_scout_ceiling" });
  await age(9);
  expect(await checkScoutBudgets(pool, limits, call)).toEqual({ blocked: true, reason: "per_mention_scout_cap" });
  await age(11);
  expect(await checkScoutBudgets(pool, oneADay, elsewhere)).toEqual({ blocked: false });
  const next = await reserveScoutCall(pool, limits, call);
  expect(next.blocked).toBe(false);
  await releaseScoutCall(pool, next.reservationId!);
  await releaseScoutCall(pool, orphan.reservationId!);

  await checkRawGlobalSql(pool);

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

  it("charges one composed slot per admission whatever happens to the query", async () => {
    const scout = await startScoutStub([
      { match: (cypher) => cypher.includes("$fail"), status: 500, body: { error: "INTERNAL_ERROR", message: "down" } },
      { status: 200, body: { results: [{ id: "alice" }], count: 1, truncated: false } },
    ]);
    try {
      await withFreshDatabase(async (pool) => {
        await new PubchiMigrator(pool).runMigrations();
        const cfg = {
          ...limits,
          scoutUrl: scout.url,
          scoutTimeoutMs: 2_000,
          scoutLimitMax: 10,
          scoutEnabled: true,
          scoutRawEnabled: true,
          scoutProfilePropMax: 3,
          scoutClaimantCap: 5,
        };
        const { query_graph: graph } = createScoutTools({
          cfg,
          pool,
          client: new ScoutClient(cfg, pool),
          mentionKey: COMPOSED_QUERY_BUDGET.ownerKey("alice"),
          persistent: true,
          storeSwitchOn: async () => false,
        });
        const alice = postgresComposedQueryBudget(pool, { ...COMPOSED_QUERY_BUDGET, ownerDailyCap: 5 });
        const everyone = postgresComposedQueryBudget(pool, { ...COMPOSED_QUERY_BUDGET, globalDailyCap: 6 });

        expect(await alice.allow("alice")).toBe(true);
        expect(
          await graph.executeComposed({ cypher: "MATCH (u:User {id: $id}) RETURN u.id LIMIT 1", params: { id: "a" } }),
        ).toMatchObject({ count: 1 });
        expect(await alice.allow("alice")).toBe(true);
        expect(await graph.executeComposed({ cypher: "MATCH (n) DETACH DELETE n LIMIT 1" })).toMatchObject({
          error: "QUERY_REJECTED",
        });
        expect(await alice.allow("alice")).toBe(true);
        expect(
          await graph.executeComposed({
            cypher: "MATCH (u:User {id: $fail}) RETURN u.id LIMIT 1",
            params: { fail: "a" },
          }),
        ).toMatchObject({ error: "INTERNAL_ERROR" });
        // Cancelled after admission: nothing runs.
        expect(await alice.allow("alice")).toBe(true);

        const ledger = await pool.query(
          `SELECT ok, error_code, count(*)::int AS n FROM scout_queries
           WHERE tool = 'composed_cypher' AND mention_key = 'pubchi:alice' GROUP BY ok, error_code ORDER BY error_code`,
        );
        expect(ledger.rows).toEqual([
          { ok: false, error_code: "BUDGET_RESERVED", n: 4 },
          { ok: false, error_code: "INTERNAL_ERROR", n: 1 },
          { ok: true, error_code: null, n: 1 },
        ]);
        expect(await alice.allow("alice")).toBe(true);
        expect(await alice.allow("alice")).toBe(false);
        expect(await everyone.allow("bob")).toBe(true);
        expect(await everyone.allow("bob")).toBe(false);
      });
    } finally {
      resetScoutBreakerForTests();
      await new Promise<void>((resolve) => scout.server.close(() => resolve()));
    }
  });

  it.each(["repeatable read", "serializable"])(
    "admits one caller for the last slot when sessions default to %s",
    async (isolation) => {
      await withFreshDatabase(async (admin) => {
        await new PubchiMigrator(admin).runMigrations();
        const pool = new pg.Pool({
          ...admin.options,
          options: `-c default_transaction_isolation=${isolation.replace(" ", "\\ ")}`,
        });
        try {
          const shown = await pool.query("SHOW default_transaction_isolation");
          expect(shown.rows).toEqual([{ default_transaction_isolation: isolation }]);
          const c5 = postgresC5ScoutBudget(pool, { ...C5_SCOUT_BUDGET, ownerDailyCap: 1 });
          const call = { tool: "search_posts", mentionKey: "last-slot", raw: false };
          const budgets = [
            postgresPubchiKnowledgeBudget(pool, { ownerDailyCap: 1 }),
            postgresComposedQueryBudget(pool, { ...COMPOSED_QUERY_BUDGET, globalDailyCap: 1 }),
            postgresPubchiWebBudget(pool, { globalDailyCap: 1 }),
            { allow: (owner: string) => c5.reserve(owner, 1) },
            { allow: async () => !(await reserveScoutCall(pool, limits, call)).blocked },
          ];
          for (const budget of budgets) await raceLastSlot(pool, budget, ["alice", "alice"]);
        } finally {
          await pool.end();
        }
      });
    },
  );

  it("admits nothing and writes nothing when a cap is zero", async () => {
    await withFreshDatabase(async (pool) => {
      await new PubchiMigrator(pool).runMigrations();
      const c5 = postgresC5ScoutBudget(pool, { ...C5_SCOUT_BUDGET, ownerDailyCap: 0 });
      expect(await c5.reserve("alice", 1)).toBe(false);
      for (const budget of [
        postgresPubchiKnowledgeBudget(pool, { ownerDailyCap: 0 }),
        postgresComposedQueryBudget(pool, { ...COMPOSED_QUERY_BUDGET, ownerDailyCap: 0 }),
        postgresComposedQueryBudget(pool, { ...COMPOSED_QUERY_BUDGET, globalDailyCap: 0 }),
        postgresPubchiWebBudget(pool, { ownerDailyCap: 0 }),
        postgresPubchiWebBudget(pool, { globalDailyCap: 0 }),
      ]) {
        expect(await budget.allow("alice")).toBe(false);
      }
      expect((await pool.query("SELECT id FROM scout_queries")).rows).toEqual([]);
    });
  });

  it("denies a composed query instead of queueing behind a held global lock", async () => {
    await withFreshDatabase(async (pool) => {
      await new PubchiMigrator(pool).runMigrations();
      const budget = postgresComposedQueryBudget(pool, COMPOSED_QUERY_BUDGET);
      const holder = await pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock(hashtext('composed_cypher'), hashtext('global'))");
        const started = Date.now();
        expect(await budget.allow("alice")).toBe(false);
        expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
        expect(pool.idleCount).toBe(pool.totalCount - 1);
      } finally {
        try {
          await holder.query("ROLLBACK");
        } finally {
          holder.release();
        }
      }
      expect((await pool.query("SELECT id FROM scout_queries")).rows).toEqual([]);
      expect(await budget.allow("alice")).toBe(true);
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
      await checkRawPerUserSql(pool);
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
      // The shared check left one executed row on this persona, so one admission fills the ceiling of two.
      const second = { tool: "search_posts", mentionKey: "persona-2", raw: false, persona };
      expect(await reserveScoutCall(pool, limits, second)).toEqual({
        blocked: true,
        reason: "persona_daily_scout_ceiling",
      });
      // The persona ceiling drops a stale admission too.
      await pool.query("UPDATE scout_queries SET created_at = now() - interval '11 minutes' WHERE id = $1", [
        reservation.reservationId,
      ]);
      const afterStale = await reserveScoutCall(pool, limits, second);
      expect(afterStale.blocked).toBe(false);
      await releaseScoutCall(pool, afterStale.reservationId!);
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
  it("runs the web audit, canary and knowledge SQL on the Jeb tables", async () => {
    const scout = await startScoutStub([
      {
        match: (cypher) => cypher.includes("MATCH (n:JebCanary)"),
        status: 200,
        body: { results: [{ c: 0 }], count: 1, truncated: false },
      },
      { status: 400, body: { error: "READ_ONLY", message: "writes disabled" } },
    ]);
    try {
      await withFreshDatabase(async (pool) => {
        await new DatabaseMigrator(pool).runMigrations();

        await insertWebQuery(pool, { provider: "brave", queryHash: "hash", ok: true, sourcesCount: 2, durationMs: 3 });
        const web = await pool.query("SELECT provider, ok, sources_count, mention_key FROM web_queries");
        expect(web.rows).toEqual([{ provider: "brave", ok: true, sources_count: 2, mention_key: null }]);

        const canary = new ScoutWriteCanary(
          {
            scoutUrl: scout.url,
            scoutTimeoutMs: 2_000,
            scoutSchemaRefreshMs: 21_600_000,
            skipSchemaRefresh: true,
            scoutCanaryUnknownThreshold: 3,
          },
          pool,
          async () => {
            throw new Error("the switch must not flip on a pass");
          },
        );
        expect((await canary.run()).outcome).toBe("pass");
        const runs = await pool.query("SELECT outcome, accepted_probe, switch_flipped FROM scout_canary");
        expect(runs.rows).toEqual([{ outcome: "pass", accepted_probe: null, switch_flipped: false }]);

        const store = new KnowledgeStore(pool);
        const embedding = Array.from({ length: LOCAL_EMBED_DIM }, (_, index) => (index === 0 ? 1 : 0));
        await store.upsertSource(
          {
            id: "contract-docs",
            product: "pubky",
            component: "core",
            kind: "http",
            location: "https://example.com/docs",
            include: [],
            exclude: [],
            status: "canonical",
            audience: "developer",
            confidentiality: "public",
            owner: "contract",
          },
          LOCAL_EMBED_MODEL,
          LOCAL_EMBED_DIM,
        );
        const sourceUrl = "https://example.com/docs/guide";
        await store.replaceDocument(
          { sourceId: "contract-docs", path: "guide.md", sourceUrl, version: "1", contentHash: "h1" },
          [{ content: "Homeservers store public Pubky data.", ordinal: 0, hash: "c1", embedding, metadata: {} }],
        );
        expect(await store.getDocumentHash("contract-docs", "guide.md")).toBe("h1");
        const found = await store.hybridSearch({
          query: "homeservers",
          queryEmbedding: embedding,
          confidentiality: "public",
          statuses: ["canonical"],
          historical: false,
          k: 3,
          perSourceCap: 2,
        });
        expect(found.chunks).toMatchObject([{ source_id: "contract-docs", source_url: sourceUrl }]);
        await store.recordAnswerEvidence("contract", [
          { chunkId: found.chunks[0]!.id, score: 1, sourceUrl, product: "pubky", status: "canonical" },
        ]);
        await store.recordRefusal("contract-docs", "secret.md", "env_secret");
        const evidence = await pool.query("SELECT mention_key FROM knowledge_answer_evidence");
        expect(evidence.rows).toEqual([{ mention_key: "contract" }]);
        const refusals = await pool.query("SELECT path, rule FROM knowledge_refusals");
        expect(refusals.rows).toEqual([{ path: "secret.md", rule: "env_secret" }]);
        expect(await store.deleteMissingDocuments("contract-docs", [])).toBe(1);
        expect(await store.deleteSource("contract-docs")).toBe(0);
      });
    } finally {
      resetScoutBreakerForTests();
      await new Promise<void>((resolve) => scout.server.close(() => resolve()));
    }
  });
});
