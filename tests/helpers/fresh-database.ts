import pg from "pg";
import { expect } from "vitest";
import { adminDatabaseUrl, rewriteDatabaseName, suiteDatabaseName } from "./suite-database.js";

// Never run one app's migrations on top of the other app's tables.
export async function withFreshDatabase(run: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Expected a pinned suite database");
  expect(new pg.Client({ connectionString: url }).database).toBe(suiteDatabaseName());

  const name = `jeb_vitest_contract_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminDatabaseUrl(url) });
  const pool = new pg.Pool({ connectionString: rewriteDatabaseName(url, name) });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
    try {
      const current = await pool.query<{ name: string }>("SELECT current_database() AS name");
      expect(current.rows[0]?.name).toBe(name);
      await run(pool);
    } finally {
      await pool.end();
      await admin.query(`DROP DATABASE ${name}`);
    }
  } finally {
    await admin.end();
  }
}
