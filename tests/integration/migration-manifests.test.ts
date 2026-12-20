import pg from "pg";
import { expect, it } from "vitest";
import { DatabaseMigrator } from "../../apps/jeb/src/infrastructure/database/migrator.js";
import { PubchiMigrator } from "../../apps/pubchi/src/infrastructure/database/pubchi-migrator.js";

it("keeps the default Jeb and Pubchi migration directories separate", async () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const jeb = (await new DatabaseMigrator(pool).loadMigrations()).map((migration) => migration.filename);
    const pubchi = (await new PubchiMigrator(pool).loadMigrations()).map((migration) => migration.filename);
    expect(jeb).toContain("020_knowledge.sql");
    expect(pubchi).toContain("001_pubchi_foundation.sql");
    expect(jeb.filter((filename) => pubchi.includes(filename))).toEqual([]);
  } finally {
    await pool.end();
  }
});
