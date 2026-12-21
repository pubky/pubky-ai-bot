// Run on stdin in the packaged Pubchi image with the same login as the HTTP service.
import assert from "node:assert/strict";
import pg from "pg";
import {
  postgresComposedQueryBudget,
  releaseScoutCall,
  reserveScoutCall,
  SCOUT_CALL_RESERVED,
} from "@pubky/bot-kit/scout/budget";
import { postgresTokenBudget } from "./dist/budget.js";
import { COMPOSED_QUERY_BUDGET } from "./dist/env.js";
import { postgresPubchiKnowledgeBudget } from "./dist/knowledge-budget.js";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  const privileges = await pool.query(`
    SELECT current_user,
      has_database_privilege(current_database(), 'CREATE, TEMP') AS database_create,
      has_schema_privilege('public', 'CREATE') AS schema_create,
      has_table_privilege('token_usage', 'SELECT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS extra_usage,
      has_table_privilege('scout_queries', 'UPDATE') AS scout_update
  `);
  assert.deepEqual(privileges.rows, [
    {
      current_user: "pubchi_runtime",
      database_create: false,
      schema_create: false,
      extra_usage: false,
      scout_update: false,
    },
  ]);

  const budget = postgresTokenBudget(pool, { dailyCeiling: 10, perRequestCap: 1 });
  await budget.charge({ owner: "runtime-probe" }, 1);
  await assert.rejects(pool.query("SELECT * FROM token_usage"), { code: "42501" });
  await assert.rejects(pool.query("DELETE FROM token_usage WHERE false"), { code: "42501" });

  const limits = { scoutPerMentionCap: 1, scoutDailyCeiling: 10, scoutRawPerUserDaily: 1, scoutRawGlobalDaily: 1 };
  const call = { tool: "search_posts", mentionKey: "runtime-probe", raw: false };
  const reservation = await reserveScoutCall(pool, limits, call);
  assert.equal(reservation.blocked, false, reservation.reason);
  assert.ok(reservation.reservationId);
  const rows = async () =>
    (await pool.query("SELECT id::text, error_code FROM scout_queries WHERE mention_key = $1", [call.mentionKey])).rows;
  assert.deepEqual(await rows(), [{ id: reservation.reservationId, error_code: SCOUT_CALL_RESERVED }]);
  await releaseScoutCall(pool, reservation.reservationId);
  assert.deepEqual(await rows(), []);

  const knowledge = postgresPubchiKnowledgeBudget(pool, { ownerDailyCap: 1 });
  const composed = postgresComposedQueryBudget(pool, { ...COMPOSED_QUERY_BUDGET, globalDailyCap: 1 });
  for (const [ledger, secondOwner] of [
    [knowledge, "alice"],
    [composed, "bob"],
  ]) {
    const outcomes = await Promise.all([ledger.allow("alice"), ledger.allow(secondOwner)]);
    assert.deepEqual(outcomes.sort(), [false, true]);
  }
  console.log("PASS: restricted Pubchi grants, token charge, Scout cleanup and concurrent budgets");
} finally {
  await pool.end();
}
