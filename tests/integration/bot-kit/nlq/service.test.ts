import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Store, switchOnSql } from "../../../../apps/jeb/src/db.js";
import { configFromProcessEnv } from "../../../../apps/jeb/src/config.js";
import { INTENT_REGEX_TABLES } from "../../../../apps/jeb/src/intent.js";
import { publicScoutErrorCode, ScoutClient, ScoutToolError } from "@pubky/bot-kit/scout/client";
import { createScoutTools } from "@pubky/bot-kit/scout/tools";
import { noteScoutOutcome, resetScoutBreakerForTests } from "@pubky/bot-kit/scout/circuit";
import {
  ensureScoutSchemaCache,
  refreshScoutSchema,
  resetScoutSchemaCacheForTests,
  setActiveScoutSchemaForTests,
} from "@pubky/bot-kit/scout/schema-cache";
import { loadGoldenScoutGraph } from "@pubky/bot-kit/scout/schema-model";
import { queryNlq, nlqPublicReason } from "@pubky/bot-kit/nlq/service";
import {
  goldenWithoutRel,
  identitySummaryRules,
  startNlqScoutStub,
} from "../../../../packages/bot-kit/src/nlq/stub.js";
import type { Config } from "../../../../apps/jeb/src/config.js";
import type { PlanExecutorPort } from "@pubky/bot-kit/nlq/plan-port";
import { executeConversationalPlan } from "../../../../apps/pubchi/src/plan-executor.js";
import {
  createPubchiWebSearch,
  postgresPubchiWebBudget,
  PUBCHI_WEB_BUDGET_TOOL,
} from "../../../../apps/pubchi/src/web-search.js";
import { ownerBudgetKey } from "../../../../apps/pubchi/src/env.js";
import { UTC_DAY_START_SQL } from "@pubky/bot-kit/scout/budget";

const kimiLiveFixture = JSON.parse(
  readFileSync(new URL("../../../../packages/bot-kit/src/web/kimi-search-live.fixture.json", import.meta.url), "utf8"),
) as { search_results: Array<{ title: string; url: string; snippet: string }> };

const DB = process.env.DATABASE_URL ?? "postgres://127.0.0.1:5432/jeb_vitest";
const USER = "1111111111111111111111111111111111111111111111111111";
const USERB = "2222222222222222222222222222222222222222222222222222";

const store = new Store(DB);

beforeAll(async () => {
  process.env.DATABASE_URL ??= DB;
  await store.migrate();
});

beforeEach(() => {
  resetScoutSchemaCacheForTests();
  resetScoutBreakerForTests();
});

afterEach(() => {
  resetScoutSchemaCacheForTests();
  resetScoutBreakerForTests();
});

function cfg(over: Partial<Config> = {}): Config {
  process.env.DATABASE_URL ??= DB;
  return { ...configFromProcessEnv({ requireSecret: false }), scoutEnabled: true, scoutRawEnabled: false, ...over };
}

function closeStub(server: { close: (cb: () => void) => void }): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe("nlq schema fail-closed and guards", () => {
  it("returns schema_unavailable when /v1/schema cannot be fetched", async () => {
    const stub = await startNlqScoutStub({ schema: "fail" });
    const c = cfg({ scoutUrl: stub.url });
    const out = await queryNlq(
      { question: `who does ${USER} follow` },
      {
        cfg: c,
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client: new ScoutClient(c, store.pool),
      },
    );
    expect(out.outcome).toBe("schema_unavailable");
    expect(out.reason).toMatch(/schema is unavailable/i);
    expect(stub.calls).toEqual([]);
    await closeStub(stub.server);
  });

  it("rejects a planned template whose schema dependency is missing before any Scout query", async () => {
    const stub = await startNlqScoutStub({
      schema: goldenWithoutRel("FOLLOWS"),
      rules: identitySummaryRules(USER, USERB),
    });
    const c = cfg({ scoutUrl: stub.url });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    const out = await queryNlq(
      { question: `who does ${USER} follow` },
      {
        cfg: c,
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client,
      },
    );
    expect(out.outcome).toBe("schema_unsupported");
    expect(out.reason).toMatch(/FOLLOWS|rel:FOLLOWS/i);
    expect(stub.calls).toEqual([]);
    await closeStub(stub.server);
  });

  it("rejects raw Cypher when the operator switch is off", async () => {
    const stub = await startNlqScoutStub({
      rules: [{ status: 200, body: { results: [], count: 0, truncated: false } }],
    });
    const c = cfg({ scoutUrl: stub.url, scoutRawEnabled: false });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    const out = await queryNlq(
      { question: "MATCH (n:User) RETURN n.id LIMIT 5" },
      {
        cfg: c,
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client,
      },
    );
    expect(out.outcome).toBe("guard_rejected");
    expect(out.reason).toMatch(/raw cypher disabled/i);
    expect(stub.calls).toEqual([]);
    await closeStub(stub.server);
  });

  it("returns budget_exhausted as a typed outcome", async () => {
    const stub = await startNlqScoutStub({ rules: identitySummaryRules(USER, USERB) });
    await store.pool.query("DELETE FROM scout_queries");
    await store.pool.query(
      `INSERT INTO scout_queries (tool, cypher_hash, params_hash, rows, truncated, duration_ms, ok)
       VALUES ('search_posts', 'x', 'y', 0, false, 1, TRUE)`,
    );
    const c = cfg({ scoutUrl: stub.url, scoutDailyCeiling: 1 });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    const out = await queryNlq(
      { question: `who does ${USER} follow` },
      {
        cfg: c,
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client,
      },
    );
    expect(out.outcome).toBe("budget_exhausted");
    expect(out.reason).toMatch(/graph lookup unavailable|daily_scout_ceiling/i);
    expect(stub.calls).toEqual([]);
    await store.pool.query("DELETE FROM scout_queries");
    await closeStub(stub.server);
  });
});

describe("nlq provenance matches the answer-loop Scout tool", () => {
  it("returns the same get_identity_summary object the answer loop tool would", async () => {
    const stub = await startNlqScoutStub({ rules: identitySummaryRules(USER, USERB) });
    const time_range = { since: 1_700_000_000_000, until: 1_700_086_400_000 };
    const c = cfg({ scoutUrl: stub.url });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    const tools = createScoutTools({
      cfg: c,
      pool: store.pool,
      storeSwitchOn: async () => false,
      client,
    });
    const direct = await tools.get_identity_summary.execute({ pubky: USER, time_range });
    const nlq = await queryNlq(
      { question: `who does ${USER} follow`, scope: { time_range } },
      { cfg: c, pool: store.pool, tables: INTENT_REGEX_TABLES, client },
    );
    expect(nlq.outcome).toBe("ok");
    expect(nlq.results[0]).toEqual(direct);
    expect(nlq.results[0]).toMatchObject({ provenance: "scout", tool: "get_identity_summary" });
    expect(nlq.toolTrace.length).toBeGreaterThan(0);
    await closeStub(stub.server);
  });
});

describe("nlq schema cache and breaker (F-2)", () => {
  it("fetches schema at most once within TTL across N requests", async () => {
    const stub = await startNlqScoutStub({ rules: identitySummaryRules(USER, USERB) });
    const c = cfg({ scoutUrl: stub.url, scoutSchemaRefreshMs: 3_600_000, scoutMaxQps: 20 });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    expect(stub.schemaGets).toBe(1);
    ensureScoutSchemaCache(
      { scoutUrl: c.scoutUrl, scoutTimeoutMs: c.scoutTimeoutMs, scoutSchemaRefreshMs: 3_600_000 },
      client,
    );
    for (let i = 0; i < 5; i++) {
      const out = await queryNlq(
        { question: `who does ${USER} follow` },
        { cfg: c, pool: store.pool, tables: INTENT_REGEX_TABLES, client },
      );
      expect(out.outcome).toBe("ok");
    }
    expect(stub.schemaGets).toBe(1);
    await closeStub(stub.server);
  });

  it("returns circuit_open with zero schema or query calls when the breaker is open", async () => {
    const stub = await startNlqScoutStub({ rules: identitySummaryRules(USER, USERB) });
    const c = cfg({ scoutUrl: stub.url });
    for (let i = 0; i < 5; i++) noteScoutOutcome(false);
    const out = await queryNlq(
      { question: `who does ${USER} follow` },
      { cfg: c, pool: store.pool, tables: INTENT_REGEX_TABLES, client: new ScoutClient(c, store.pool) },
    );
    expect(out.outcome).toBe("circuit_open");
    expect(out.reason).toBe("graph lookup unavailable right now");
    expect(stub.schemaGets).toBe(0);
    expect(stub.calls).toEqual([]);
    await closeStub(stub.server);
  });
});

describe("nlq kill switch (F-3)", () => {
  it("returns switch_off with zero Scout calls when the scout switch row is on", async () => {
    const stub = await startNlqScoutStub({ rules: identitySummaryRules(USER, USERB) });
    const c = cfg({ scoutUrl: stub.url });
    setActiveScoutSchemaForTests(loadGoldenScoutGraph(), "live");
    await store.setSwitch("scout", true);
    try {
      const out = await queryNlq(
        { question: `who does ${USER} follow` },
        {
          cfg: c,
          pool: store.pool,
          tables: INTENT_REGEX_TABLES,
          client: new ScoutClient(c, store.pool),
          storeSwitchOn: () => switchOnSql(store.pool, "scout"),
        },
      );
      expect(out.outcome).toBe("switch_off");
      expect(out.reason).toBe("graph lookup unavailable right now");
      expect(stub.schemaGets).toBe(0);
      expect(stub.calls).toEqual([]);
    } finally {
      await store.setSwitch("scout", false);
      await closeStub(stub.server);
    }
  });
});

describe("nlq caller budgets (F-4 / F-N1)", () => {
  it("serves a key that was at cap yesterday", async () => {
    const stub = await startNlqScoutStub({ rules: identitySummaryRules(USER, USERB) });
    const c = cfg({ scoutUrl: stub.url, scoutPerMentionCap: 2, scoutMaxQps: 20 });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    await store.pool.query("DELETE FROM scout_queries");
    await store.pool.query(
      `INSERT INTO scout_queries (tool, cypher_hash, params_hash, rows, truncated, duration_ms, ok, mention_key, created_at)
       VALUES
         ('search_posts', 'a', 'b', 0, false, 1, TRUE, 'nlq:rollover', date_trunc('day', now()) - interval '12 hours'),
         ('search_posts', 'c', 'd', 0, false, 1, TRUE, 'nlq:rollover', date_trunc('day', now()) - interval '12 hours')`,
    );
    const out = await queryNlq(
      { question: `who does ${USER} follow` },
      {
        cfg: c,
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client,
        mentionKey: "nlq:rollover",
        nlqDailyQueries: 2,
      },
    );
    expect(out.outcome).toBe("ok");
    expect(stub.calls.length).toBeGreaterThan(0);
    await store.pool.query("DELETE FROM scout_queries");
    await closeStub(stub.server);
  });

  it("two profile_card calls (7 ok rows each) do not exhaust the service", async () => {
    const stub = await startNlqScoutStub();
    const c = cfg({
      scoutUrl: stub.url,
      scoutPerMentionCap: 12,
      scoutDailyCeiling: 400,
      scoutMaxQps: 50,
    });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    await store.pool.query("DELETE FROM scout_queries");
    const first = await queryNlq(
      { question: `profile card ${USER}`, asker: USERB },
      {
        cfg: c,
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client,
        mentionKey: "nlq:cards",
        nlqDailyQueries: 200,
      },
    );
    const second = await queryNlq(
      { question: `profile card ${USER}`, asker: USERB },
      {
        cfg: c,
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client,
        mentionKey: "nlq:cards",
        nlqDailyQueries: 200,
      },
    );
    expect(first.outcome).toBe("ok");
    expect(second.outcome).toBe("ok");
    const counted = await store.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM scout_queries WHERE mention_key = 'nlq:cards' AND ok = TRUE`,
    );
    expect(Number(counted.rows[0]?.n ?? 0)).toBe(14);
    const third = await queryNlq(
      { question: `who does ${USER} follow` },
      {
        cfg: c,
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client,
        mentionKey: "nlq:cards",
        nlqDailyQueries: 200,
      },
    );
    expect(third.outcome).toBe("ok");
    await store.pool.query("DELETE FROM scout_queries");
    await closeStub(stub.server);
  });

  it("applies JEB_NLQ_DAILY_QUERIES over mention_key LIKE nlq:%", async () => {
    const stub = await startNlqScoutStub({ rules: identitySummaryRules(USER, USERB) });
    const c = cfg({ scoutUrl: stub.url });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    await store.pool.query("DELETE FROM scout_queries");
    await store.pool.query(
      `INSERT INTO scout_queries (tool, cypher_hash, params_hash, rows, truncated, duration_ms, ok, mention_key)
       VALUES
         ('search_posts', 'a', 'b', 0, false, 1, TRUE, 'nlq:other'),
         ('search_posts', 'c', 'd', 0, false, 1, FALSE, 'nlq:127.0.0.1'),
         ('search_posts', 'e', 'f', 0, false, 1, TRUE, 'reason-key')`,
    );
    const out = await queryNlq(
      { question: `who does ${USER} follow` },
      {
        cfg: c,
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client,
        mentionKey: "nlq:fresh",
        nlqDailyQueries: 2,
      },
    );
    expect(out.outcome).toBe("budget_exhausted");
    expect(stub.calls).toEqual([]);
    await store.pool.query("DELETE FROM scout_queries");
    await closeStub(stub.server);
  });

  it("applies the per-caller daily ceiling independently of the global total", async () => {
    const stub = await startNlqScoutStub({ rules: identitySummaryRules(USER, USERB) });
    const c = cfg({ scoutUrl: stub.url, scoutMaxQps: 20 });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    await store.pool.query("DELETE FROM scout_queries");
    await store.pool.query(
      `INSERT INTO scout_queries (tool, cypher_hash, params_hash, rows, truncated, duration_ms, ok, mention_key)
       VALUES
         ('search_posts', 'a', 'b', 0, false, 1, TRUE, 'nlq:alice'),
         ('search_posts', 'c', 'd', 0, false, 1, TRUE, 'nlq:alice')`,
    );
    const out = await queryNlq(
      { question: `who does ${USER} follow` },
      {
        cfg: c,
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client,
        mentionKey: "nlq:alice",
        nlqDailyQueries: 2,
      },
    );
    expect(out.outcome).toBe("budget_exhausted");
    expect(stub.calls).toEqual([]);
    await store.pool.query("DELETE FROM scout_queries");
    await closeStub(stub.server);
  });

  it("counts ok = FALSE rows against the per-caller NLQ daily ceiling (NF-4)", async () => {
    const stub = await startNlqScoutStub({ rules: identitySummaryRules(USER, USERB) });
    const c = cfg({ scoutUrl: stub.url, scoutMaxQps: 20 });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    await store.pool.query("DELETE FROM scout_queries");
    await store.pool.query(
      `INSERT INTO scout_queries (tool, cypher_hash, params_hash, rows, truncated, duration_ms, ok, mention_key)
       VALUES
         ('search_posts', 'a', 'b', 0, false, 1, FALSE, 'nlq:flaky'),
         ('search_posts', 'c', 'd', 0, false, 1, FALSE, 'nlq:flaky')`,
    );
    const out = await queryNlq(
      { question: `who does ${USER} follow` },
      {
        cfg: c,
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client,
        mentionKey: "nlq:flaky",
        nlqDailyQueries: 2,
      },
    );
    expect(out.outcome).toBe("budget_exhausted");
    expect(stub.calls).toEqual([]);
    await store.pool.query("DELETE FROM scout_queries");
    await closeStub(stub.server);
  });

  it("still applies the all-time per-mention cap to reason-loop keys", async () => {
    const stub = await startNlqScoutStub({ rules: identitySummaryRules(USER, USERB) });
    const c = cfg({ scoutUrl: stub.url, scoutPerMentionCap: 2 });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    await store.pool.query("DELETE FROM scout_queries");
    await store.pool.query(
      `INSERT INTO scout_queries (tool, cypher_hash, params_hash, rows, truncated, duration_ms, ok, mention_key)
       VALUES
         ('search_posts', 'a', 'b', 0, false, 1, TRUE, 'reason-mention'),
         ('search_posts', 'c', 'd', 0, false, 1, TRUE, 'reason-mention')`,
    );
    const out = await queryNlq(
      { question: `who does ${USER} follow` },
      {
        cfg: c,
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client,
        mentionKey: "reason-mention",
        nlqDailyQueries: 200,
      },
    );
    expect(out.outcome).toBe("budget_exhausted");
    expect(stub.calls).toEqual([]);
    await store.pool.query("DELETE FROM scout_queries");
    await closeStub(stub.server);
  });
});

describe("nlq error mapping (F-5)", () => {
  it("does not reflect internal addresses from thrown errors", async () => {
    expect(nlqPublicReason(new Error("connect ECONNREFUSED 10.0.0.5:5432"))).toBe("internal error");
    expect(nlqPublicReason(new Error("connect ECONNREFUSED 10.0.0.5:5432"))).not.toContain("10.0.0.5");
    const stub = await startNlqScoutStub({ rules: identitySummaryRules(USER, USERB) });
    const c = cfg({ scoutUrl: stub.url });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    client.query = async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.5:5432");
    };
    const out = await queryNlq(
      { question: `who does ${USER} follow` },
      { cfg: c, pool: store.pool, tables: INTENT_REGEX_TABLES, client },
    );
    expect(out.outcome).toBe("tool_error");
    expect(out.reason).toBe("internal error");
    expect(out.reason).not.toContain("10.0.0.5");
    await closeStub(stub.server);
  });

  it("whitelists upstream error codes and keeps the raw code only in scout_queries", async () => {
    await store.pool.query("DELETE FROM scout_queries");
    const stub = await startNlqScoutStub({
      rules: [{ status: 400, body: { error: "10.0.0.5 leaked", message: "internal" } }],
    });
    const c = cfg({ scoutUrl: stub.url, scoutMaxQps: 20 });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    const out = await queryNlq(
      { question: `who does ${USER} follow` },
      { cfg: c, pool: store.pool, tables: INTENT_REGEX_TABLES, client, mentionKey: "nlq:leak" },
    );
    const raw = JSON.stringify(out);
    expect(raw).not.toContain("10.0.0.5 leaked");
    expect(raw).not.toContain("10.0.0.5");
    expect(out.outcome).toBe("tool_error");
    expect(out.results[0]).toMatchObject({ error: "upstream_error" });
    expect(out.toolTrace[0]).toMatchObject({ result: { error: "upstream_error" } });
    const stored = await store.pool.query<{ error_code: string | null }>(
      `SELECT error_code FROM scout_queries WHERE mention_key = 'nlq:leak' AND error_code IS NOT NULL`,
    );
    expect(stored.rows.some((r) => r.error_code === "10.0.0.5 leaked")).toBe(true);
    await store.pool.query("DELETE FROM scout_queries");
    await closeStub(stub.server);
  });

  it("whitelists BAD_INPUT as invalid arguments (NF-3)", () => {
    expect(publicScoutErrorCode("BAD_INPUT")).toBe("BAD_INPUT");
    expect(new ScoutToolError("BAD_INPUT", "invalid tag").toPublic()).toEqual({
      error: "BAD_INPUT",
      message: "invalid arguments",
    });
    expect(nlqPublicReason(new ScoutToolError("BAD_INPUT", "provide exactly one of target or topic"))).toBe(
      "invalid arguments",
    );
    expect(nlqPublicReason(new ScoutToolError("BAD_INPUT", "invalid tag"))).not.toBe(
      "graph lookup unavailable right now",
    );
  });
});

describe("nlq tool arg validation (F-6)", () => {
  it("returns unsupported for out-of-range graph_scope.hops", async () => {
    const stub = await startNlqScoutStub();
    const c = cfg({ scoutUrl: stub.url });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    const out = await queryNlq(
      { question: "emerging topics", scope: { graph_scope: { hops: 99 } } },
      { cfg: c, pool: store.pool, tables: INTENT_REGEX_TABLES, client },
    );
    expect(out.outcome).toBe("unsupported");
    expect(out.reason).toBe("tool arguments are invalid");
    expect(stub.calls).toEqual([]);
    await closeStub(stub.server);
  });

  it("returns unsupported for a malformed asker", async () => {
    const stub = await startNlqScoutStub();
    const c = cfg({ scoutUrl: stub.url });
    const client = new ScoutClient(c, store.pool);
    await refreshScoutSchema(client);
    const out = await queryNlq(
      { question: `profile card ${USER}`, asker: "not-a-pubky" },
      { cfg: c, pool: store.pool, tables: INTENT_REGEX_TABLES, client },
    );
    expect(out.outcome).toBe("unsupported");
    expect(out.reason).toBe("tool arguments are invalid");
    expect(stub.calls).toEqual([]);
    await closeStub(stub.server);
  });
});

describe("Pubchi deterministic conversational routes", () => {
  const noLookupScope = {
    time: null,
    graph: { kind: "none" as const },
    filters: [],
    complete: true,
  };

  it.each([
    "Can you build a feed of bitcoin posts from people I follow?",
    "Build me a feed of pubky posts, newest first",
    "I want a feed for people I follow",
  ])("routes feed request before regex fallback: %s", async (question) => {
    let routed: unknown;
    const executor: PlanExecutorPort = async (request) => {
      routed = request.plan;
      return { kind: "feed", results: [], tools: [], scope: noLookupScope, complete: true, feed: {} };
    };
    const out = await queryNlq(
      { question, asker: USER, pubchiMode: true },
      {
        cfg: cfg(),
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client: {} as never,
        planExecutor: executor,
      },
    );
    expect(out).toMatchObject({ outcome: "ok", planKind: "feed" });
    expect(routed).toMatchObject({ kind: "feed" });
    expect(out.planned.some((call) => call.tool === "get_emerging_topics")).toBe(false);
  });

  it("routes ecosystem explanations through knowledge before the model planner", async () => {
    let routed: unknown;
    const executor: PlanExecutorPort = async (request) => {
      routed = request.plan;
      return {
        kind: "answer",
        results: [{ chunks: [{ title: "Homeserver", url: "https://docs.pubky.org/homeservers" }] }],
        tools: ["knowledge"],
        scope: noLookupScope,
        complete: true,
        executed: [{ tool: "knowledge", args: { k: 6 } }],
      };
    };
    const out = await queryNlq(
      { question: "What is a Pubky homeserver and what does it store?", asker: USER, pubchiMode: true },
      {
        cfg: cfg(),
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client: {} as never,
        knowledge: { search: async () => ({ chunks: [] }) },
        planExecutor: executor,
      },
    );
    expect(out).toMatchObject({ outcome: "ok", planKind: "answer", knowledgeRoute: "deterministic" });
    expect(routed).toMatchObject({ kind: "knowledge", query: "What is a Pubky homeserver and what does it store?" });
  });

  it("routes courtesy-prefixed ecosystem explanations through knowledge", async () => {
    setActiveScoutSchemaForTests(loadGoldenScoutGraph(), "live");
    let routed: unknown;
    const executor: PlanExecutorPort = async (request) => {
      routed = request.plan;
      return { kind: "answer", results: [{ chunks: [] }], tools: ["knowledge"], scope: noLookupScope, complete: true };
    };
    const out = await queryNlq(
      { question: "Hey Pubchi, what is a Pubky homeserver?", asker: USER, pubchiMode: true },
      {
        cfg: cfg(),
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client: {} as never,
        knowledge: { search: async () => ({ chunks: [] }) },
        planExecutor: executor,
      },
    );
    expect(out).toMatchObject({ knowledgeRoute: "deterministic" });
    expect(routed).toMatchObject({ kind: "knowledge", query: "what is a Pubky homeserver?" });
  });

  it("dispatches a current-events question to the web executor", async () => {
    setActiveScoutSchemaForTests(loadGoldenScoutGraph(), "live");
    let routed: unknown;
    let forwardedWebSearch: unknown;
    let webCalls = 0;
    const executor: PlanExecutorPort = async (request) => {
      routed = request.plan;
      forwardedWebSearch = request.webSearch;
      return {
        kind: "answer",
        results: [{ results: [{ title: "Lightning news", url: "https://example.com/news" }] }],
        tools: ["web"],
        scope: noLookupScope,
        complete: true,
        executed: [{ tool: "web", args: { k: 5 } }],
      };
    };
    const out = await queryNlq(
      { question: "What is the latest news about the Lightning Network this week?", asker: USER, pubchiMode: true },
      {
        cfg: cfg(),
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client: {} as never,
        brain: { generate: async () => ({ text: "unused" }) } as never,
        webSearch: {
          search: async () => {
            webCalls += 1;
            return {};
          },
        },
        planExecutor: executor,
      },
    );
    expect(out).toMatchObject({ outcome: "ok" });
    expect(routed).toMatchObject({
      kind: "web",
      query: "What is the latest news about the Lightning Network this week?",
    });
    expect(forwardedWebSearch).toBeDefined();
    expect(webCalls).toBe(0);
  });

  it("prefers web over corpus when a Pubky definition also asks for news", async () => {
    setActiveScoutSchemaForTests(loadGoldenScoutGraph(), "live");
    let routed: unknown;
    const executor: PlanExecutorPort = async (request) => {
      routed = request.plan;
      expect(request.webSearch).toBeDefined();
      return {
        kind: "answer",
        results: [{ results: [{ title: "Pubky news", url: "https://example.com/news" }] }],
        tools: ["web"],
        scope: noLookupScope,
        complete: true,
        executed: [{ tool: "web", args: { k: 5 } }],
      };
    };
    const out = await queryNlq(
      { question: "what is Pubky, and has it been in the news", asker: USER, pubchiMode: true },
      {
        cfg: cfg(),
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client: {} as never,
        knowledge: { search: async () => ({ chunks: [] }) },
        webSearch: {
          search: async () => {
            throw new Error("must not search in the planner");
          },
        },
        planExecutor: executor,
      },
    );
    expect(out).toMatchObject({ outcome: "ok" });
    expect(routed).toMatchObject({ kind: "web", query: "what is Pubky, and has it been in the news" });
    expect(out.knowledgeRoute).toBeUndefined();
  });

  it("keeps knowledge-only for a non-news Pubky definition", async () => {
    setActiveScoutSchemaForTests(loadGoldenScoutGraph(), "live");
    let routed: unknown;
    const executor: PlanExecutorPort = async (request) => {
      routed = request.plan;
      return {
        kind: "answer",
        results: [{ chunks: [{ title: "Pubky", url: "https://docs.pubky.org/" }] }],
        tools: ["knowledge"],
        scope: noLookupScope,
        complete: true,
        executed: [{ tool: "knowledge", args: { k: 6 } }],
      };
    };
    const out = await queryNlq(
      { question: "What is Pubky", asker: USER, pubchiMode: true },
      {
        cfg: cfg(),
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client: {} as never,
        knowledge: { search: async () => ({ chunks: [] }) },
        webSearch: {
          search: async () => {
            throw new Error("must not search");
          },
        },
        planExecutor: executor,
      },
    );
    expect(out).toMatchObject({ outcome: "ok", knowledgeRoute: "deterministic" });
    expect(routed).toMatchObject({ kind: "knowledge", query: "What is Pubky" });
  });

  const plannerFixtures = JSON.parse(
    readFileSync(
      new URL("../../../../packages/bot-kit/src/nlq/fixtures/planner-knowledge-schema-invalid.json", import.meta.url),
      "utf8",
    ),
  ) as { outputs: Array<{ model: string; question: string; attempt: number; text: string }> };

  it.each(
    plannerFixtures.outputs
      .filter((output) => /^in one sentence/i.test(output.question))
      .map((output, index) => [index, output.model, output.attempt, output.question, output.text] as const),
  )(
    "routes a qualified ecosystem question through the model planner (fixture %i, %s attempt %i)",
    async (_index, _model, _attempt, question, text) => {
      setActiveScoutSchemaForTests(loadGoldenScoutGraph(), "live");
      const previousPlannerFlag = process.env.PUBCHI_PLANNER_ENABLED;
      process.env.PUBCHI_PLANNER_ENABLED = "1";
      let routed: unknown;
      let brainCalls = 0;
      try {
        const out = await queryNlq(
          { question, asker: USER, pubchiMode: true },
          {
            cfg: cfg(),
            pool: store.pool,
            tables: INTENT_REGEX_TABLES,
            client: {} as never,
            knowledge: { search: async () => ({ chunks: [] }) },
            brain: {
              generate: async () => {
                brainCalls += 1;
                return { text };
              },
            } as never,
            planExecutor: async (request) => {
              routed = request.plan;
              return {
                kind: "answer",
                results: [{ chunks: [{ title: "Pubky", url: "https://docs.pubky.org/" }] }],
                tools: ["knowledge"],
                scope: noLookupScope,
                complete: true,
                executed: [{ tool: "knowledge", args: { k: 6 } }],
              };
            },
          },
        );
        expect(out.knowledgeRoute).not.toBe("deterministic");
        expect(brainCalls).toBe(1);
        expect(routed).toEqual(expect.objectContaining({ kind: "knowledge", query: "What is Pubky?" }));
      } finally {
        if (previousPlannerFlag === undefined) delete process.env.PUBCHI_PLANNER_ENABLED;
        else process.env.PUBCHI_PLANNER_ENABLED = previousPlannerFlag;
      }
    },
  );

  it.each([
    "Briefly, who are the most followed users on Pubky?",
    "In one sentence, who tagged me most?",
    "Briefly, summarize this thread pubky://n9fzu63meroxfcxccz1budmqbn3e7yj97cy6jjyyoqpamacyod8y/pub/social/v1/posts/0035QYQSVNK60",
    "Quickly, what are the top posts on Pubky this week?",
    "Briefly, who follows me?",
    "Explain the replies on this thread",
    "Describe who replies to me most",
    "In short, who do I follow?",
  ])("keeps qualified graph and thread questions off the knowledge route: %s", async (question) => {
    setActiveScoutSchemaForTests(loadGoldenScoutGraph(), "live");
    const executed: unknown[] = [];
    const executor: PlanExecutorPort = async (request) => {
      executed.push(request.plan);
      return { kind: "answer", results: [], tools: [], scope: noLookupScope, complete: true, executed: [] };
    };
    const out = await queryNlq(
      { question, asker: USER, pubchiMode: true },
      {
        cfg: cfg(),
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client: {} as never,
        knowledge: {
          search: async () => {
            throw new Error("must not search the corpus");
          },
        },
        webSearch: {
          search: async () => {
            throw new Error("must not search the web");
          },
        },
        planExecutor: executor,
      },
    ).catch(() => null);
    expect(out?.knowledgeRoute).not.toBe("deterministic");
    expect(executed.every((plan) => (plan as { kind?: string }).kind !== "knowledge")).toBe(true);
  });

  it("routes a qualified news question to web", async () => {
    setActiveScoutSchemaForTests(loadGoldenScoutGraph(), "live");
    let routed: unknown;
    const executor: PlanExecutorPort = async (request) => {
      routed = request.plan;
      return {
        kind: "answer",
        results: [{ results: [] }],
        tools: ["web"],
        scope: noLookupScope,
        complete: true,
        executed: [{ tool: "web", args: { k: 5 } }],
      };
    };
    await queryNlq(
      { question: "Quickly, latest news about Pubky", asker: USER, pubchiMode: true },
      {
        cfg: cfg(),
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client: {} as never,
        knowledge: { search: async () => ({ chunks: [] }) },
        webSearch: {
          search: async () => {
            throw new Error("must not search in the planner");
          },
        },
        planExecutor: executor,
      },
    );
    expect(routed).toMatchObject({ kind: "web" });
  });

  it.each([
    "what's the latest news about bitcoin ETFs",
    "is it true that Google bought Pubky?",
    "did Google buy Pubky?",
  ])("routes rumor and ETF news to web: %s", async (question) => {
    setActiveScoutSchemaForTests(loadGoldenScoutGraph(), "live");
    let routed: unknown;
    const executor: PlanExecutorPort = async (request) => {
      routed = request.plan;
      expect(request.webSearch).toBeDefined();
      return {
        kind: "answer",
        results: [{ results: [] }],
        tools: ["web"],
        scope: noLookupScope,
        complete: true,
        executed: [{ tool: "web", args: { k: 5 } }],
      };
    };
    const out = await queryNlq(
      { question, asker: USER, pubchiMode: true },
      {
        cfg: cfg(),
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client: {} as never,
        knowledge: { search: async () => ({ chunks: [] }) },
        webSearch: { search: async () => ({}) },
        planExecutor: executor,
      },
    );
    expect(out).toMatchObject({ outcome: "ok" });
    expect(routed).toMatchObject({ kind: "web", query: question });
  });

  it("keeps the model answer path when web search is unavailable", async () => {
    setActiveScoutSchemaForTests(loadGoldenScoutGraph(), "live");
    let executorCalls = 0;
    const previousPlannerFlag = process.env.PUBCHI_PLANNER_ENABLED;
    process.env.PUBCHI_PLANNER_ENABLED = "1";
    try {
      const out = await queryNlq(
        { question: "What is the latest news about the Lightning Network this week?", asker: USER, pubchiMode: true },
        {
          cfg: cfg(),
          pool: store.pool,
          tables: INTENT_REGEX_TABLES,
          client: {} as never,
          brain: {
            generate: async () => ({
              text: JSON.stringify({
                kind: "answer",
                text: "The model answer remains available.",
                basis: "model",
                reason: "conversational",
              }),
            }),
          } as never,
          planExecutor: async () => {
            executorCalls += 1;
            return {
              kind: "answer",
              results: [],
              tools: [],
              scope: noLookupScope,
              complete: true,
              failureCode: "WEB_DISABLED",
            };
          },
        },
      );
      expect(out.answer).toBe("The model answer remains available.");
      expect(executorCalls).toBe(0);
    } finally {
      if (previousPlannerFlag === undefined) delete process.env.PUBCHI_PLANNER_ENABLED;
      else process.env.PUBCHI_PLANNER_ENABLED = previousPlannerFlag;
    }
  });

  it("does not spend web on a non-current model question", async () => {
    setActiveScoutSchemaForTests(loadGoldenScoutGraph(), "live");
    let executed = false;
    const out = await queryNlq(
      { question: "What is the history of the Lightning Network?", asker: USER, pubchiMode: true },
      {
        cfg: cfg(),
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client: {} as never,
        brain: {
          generate: async () => ({
            text: JSON.stringify({ kind: "answer", text: "A history.", basis: "model", reason: "conversational" }),
          }),
        } as never,
        webSearch: {
          search: async () => {
            executed = true;
            return {};
          },
        },
        planExecutor: async () => {
          executed = true;
          return { kind: "answer", results: [], tools: [], scope: noLookupScope, complete: true };
        },
      },
    );
    expect(out.planned.some((call) => call.tool === "search_web")).toBe(false);
    expect(executed).toBe(false);
  });

  it("does not label deterministic knowledge as a follow-up after a prior turn", async () => {
    const executor: PlanExecutorPort = async (request) => {
      expect(request.plan).toMatchObject({ kind: "knowledge" });
      return {
        kind: "answer",
        results: [{ chunks: [{ title: "Homeserver", url: "https://docs.pubky.org/homeservers" }] }],
        tools: ["knowledge"],
        scope: noLookupScope,
        complete: true,
        executed: [{ tool: "knowledge", args: { k: 6 } }],
      };
    };
    const out = await queryNlq(
      {
        question: "What is a Pubky homeserver and what does it store?",
        asker: USER,
        pubchiMode: true,
        conversationWindow: "USER: Who are the most tagged users this week?\nASSISTANT: I can look that up.",
      },
      {
        cfg: cfg(),
        pool: store.pool,
        tables: INTENT_REGEX_TABLES,
        client: {} as never,
        knowledge: { search: async () => ({ chunks: [] }) },
        planExecutor: executor,
      },
    );
    expect(out).toMatchObject({ knowledgeRoute: "deterministic" });
    expect(out.plannerSource).toBeUndefined();
  });

  it("does not knowledge-route graph-count or conversational questions", async () => {
    const routed: unknown[] = [];
    const executor: PlanExecutorPort = async (request) => {
      routed.push(request.plan);
      return { kind: "answer", results: [], tools: [], scope: noLookupScope, complete: true };
    };
    for (const question of ["how many pubky users are there?", "how are you?"]) {
      await queryNlq(
        { question, asker: USER, pubchiMode: true },
        {
          cfg: cfg(),
          pool: store.pool,
          tables: INTENT_REGEX_TABLES,
          client: {} as never,
          knowledge: { search: async () => ({ chunks: [] }) },
          planExecutor: executor,
        },
      );
    }
    expect(routed).toHaveLength(0);
  });

  it("reserves postgres web budget through the real executor for a Pav news phrase", async () => {
    setActiveScoutSchemaForTests(loadGoldenScoutGraph(), "live");
    const question = "what's the latest news about bitcoin ETFs";
    const owner = `fix11-web-${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
    const key = ownerBudgetKey(owner);
    const search = createPubchiWebSearch({
      providerConfig: {
        webProvider: "kimi",
        webEnabled: true,
        model: "kimi-k3",
        modelBaseUrl: "https://api.moonshot.ai/v1",
        modelApiKey: "test-key",
        webTimeoutMs: 7_500,
        webPerMentionCap: 20,
        webDailyCeiling: 500,
        webAllowedAuthorities: new Set(["S", "A", "B"] as const),
        webFetchMaxChars: 12_000,
        webPriceBasicUsd: 0.002,
        webPriceProUsd: 0.003,
        webPriceFetchUsd: 0.002,
      },
      owner,
      budget: postgresPubchiWebBudget(store.pool),
      providers: {
        kimi: async () => ({
          sources: kimiLiveFixture.search_results.map((row) => ({
            title: row.title,
            url: row.url,
            snippet: row.snippet,
          })),
          cost_usd: 0,
        }),
      },
    });
    try {
      const out = await queryNlq(
        { question, asker: owner, pubchiMode: true },
        {
          cfg: cfg(),
          pool: store.pool,
          tables: INTENT_REGEX_TABLES,
          client: {} as never,
          webSearch: search,
          planExecutor: executeConversationalPlan,
        },
      );
      expect(out).toMatchObject({ outcome: "ok", planned: [{ tool: "web" }] });
      expect(out.results).toEqual([
        expect.objectContaining({
          provider: "kimi",
          results: expect.arrayContaining([expect.objectContaining({ url: "https://github.com/pubky/pubky-core" })]),
        }),
      ]);
      const reserved = await store.pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM scout_queries
         WHERE tool = $1 AND mention_key = $2 AND created_at >= ${UTC_DAY_START_SQL}`,
        [PUBCHI_WEB_BUDGET_TOOL, key],
      );
      expect(reserved.rows[0]?.n).toBe("1");
    } finally {
      await store.pool.query("DELETE FROM scout_queries WHERE mention_key = $1", [key]);
    }
  });
});
