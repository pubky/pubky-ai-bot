import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { memoryPubchiKnowledgeBudget, postgresPubchiKnowledgeBudget } from "./knowledge-budget.js";

function unexpectedPoolQuery(): never {
  throw new Error("expected a transaction");
}

describe("Pubchi knowledge retrieval budget", () => {
  it("caps one owner at forty daily retrievals without affecting another owner", async () => {
    const budget = memoryPubchiKnowledgeBudget();
    for (let index = 0; index < 40; index += 1) expect(await budget.allow("owner-a")).toBe(true);
    expect(await budget.allow("owner-a")).toBe(false);
    expect(await budget.allow("owner-b")).toBe(true);
  });

  it("denies retrieval when the pool cannot open a transaction", async () => {
    const budget = postgresPubchiKnowledgeBudget({ query: unexpectedPoolQuery });
    expect(await budget.allow("owner-a")).toBe(false);
  });

  it("locks the owner's knowledge counter on the connection that reserves the slot", async () => {
    const query = vi.fn<(sql: string, values?: unknown[]) => Promise<{ rows: Array<{ id: string; at: string }> }>>(
      async (sql) => ({
        rows: sql.includes("INSERT") ? [{ id: "1", at: "2026-12-23 12:00:00+00" }] : [],
      }),
    );
    const release = vi.fn<pg.PoolClient["release"]>();
    const client = Object.assign(new pg.Client(), { query, release });
    const budget = postgresPubchiKnowledgeBudget({ query: unexpectedPoolQuery, connect: async () => client });
    expect(await budget.allow("owner-a")).toBe(true);
    expect(query.mock.calls).toEqual([
      ["BEGIN ISOLATION LEVEL READ COMMITTED"],
      [expect.stringContaining("lock_timeout")],
      [expect.stringContaining("pg_advisory_xact_lock"), ["knowledge_search", "pubchi:owner-a"]],
      [
        expect.stringContaining("INSERT INTO scout_queries"),
        ["knowledge_search", "budget-reservation", "pubchi:owner-a", 40],
      ],
      ["COMMIT"],
    ]);
    expect(release).toHaveBeenCalledOnce();
  });
});
