import type pg from "pg";
import { ownerBudgetKey } from "./env.js";
import {
  type RemainingMs,
  RESERVED_SLOT_SQL,
  type ReservedSlot,
  reservedSlots,
  type ScoutBudgetPool,
  UTC_DAY_START_SQL,
  withScoutBudgetLock,
} from "@pubky/bot-kit/scout/budget";

export type PubchiKnowledgeBudget = {
  allow(owner: string, remainingMs?: RemainingMs): Promise<boolean>;
};

export function memoryPubchiKnowledgeBudget(
  opts: { ownerDailyCap?: number; clock?: () => number } = {},
): PubchiKnowledgeBudget & { counts: Map<string, number> } {
  const counts = new Map<string, number>();
  const cap = opts.ownerDailyCap ?? 40;
  const clock = opts.clock ?? Date.now;
  return {
    counts,
    async allow(owner) {
      const day = new Date(clock()).toISOString().slice(0, 10);
      const key = `${day}:${ownerBudgetKey(owner)}`;
      const count = counts.get(key) ?? 0;
      if (count >= cap) return false;
      counts.set(key, count + 1);
      return true;
    },
  };
}

const KNOWLEDGE_TOOL = "knowledge_search";

export function postgresPubchiKnowledgeBudget(
  pool: ScoutBudgetPool,
  opts: { ownerDailyCap?: number } = {},
): PubchiKnowledgeBudget {
  const cap = opts.ownerDailyCap ?? 40;
  return {
    async allow(owner, remainingMs) {
      const key = ownerBudgetKey(owner);
      const reserve = async (client: pg.PoolClient) => {
        const reserved = await client.query<ReservedSlot>(
          `INSERT INTO scout_queries (tool, cypher_hash, params_hash, rows, truncated, duration_ms, ok, error_code, mention_key)
           SELECT $1, $2, $2, 0, FALSE, 0, FALSE, 'BUDGET_RESERVED', $3
           FROM scout_queries
           WHERE tool = $1 AND mention_key = $3 AND created_at >= ${UTC_DAY_START_SQL}
           HAVING count(*) < $4
           RETURNING ${RESERVED_SLOT_SQL}`,
          [KNOWLEDGE_TOOL, "budget-reservation", key, cap],
        );
        return reservedSlots(reserved);
      };
      return withScoutBudgetLock(pool, KNOWLEDGE_TOOL, key, reserve, remainingMs);
    },
  };
}
