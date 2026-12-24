import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { adminDatabaseUrl, DEFAULT_SUITE_DATABASE_URL, findPgBinary } from "../../../tests/helpers/suite-database.js";
import { DatabaseMigrator } from "./infrastructure/database/migrator.js";
import { Store } from "./db.js";

const adminUrl = process.env.DATABASE_URL ?? DEFAULT_SUITE_DATABASE_URL;

function adminConnection(): string {
  return adminDatabaseUrl(adminUrl);
}

it.each(["pg_dump", "pg_restore"] as const)("requires a matching %s version on PATH", (name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-pg-client-"));
  const install = (version: string) => {
    const script = `#!/bin/sh\n[ "$1" = "--version" ] && echo "${name} (PostgreSQL) ${version}"\n`;
    fs.writeFileSync(path.join(dir, name), script, { mode: 0o755 });
  };
  try {
    vi.stubEnv("PATH", dir);
    // A fictitious server major forces PATH lookup even on machines with versioned clients.
    expect(() => findPgBinary(name, 999)).toThrow(`Cannot run ${name} --version`);
    install("17.2");
    expect(() => findPgBinary(name, 999)).toThrow(`Expected ${name} for PostgreSQL 999, got ${name} (PostgreSQL) 17.2`);
    install("999.1");
    expect(findPgBinary(name, 999)).toBe(name);
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("DatabaseMigrator advisory lock", () => {
  const dbName = `jeb_miglock_${Date.now()}`;
  const created: string[] = [];
  const fixtureDirectories: string[] = [];

  afterAll(async () => {
    const admin = new pg.Client({ connectionString: adminConnection() });
    await admin.connect();
    try {
      for (const name of created) {
        await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      }
    } finally {
      await admin.end();
    }
    for (const directory of fixtureDirectories) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it.each([true, false])("preserves legacy main data with a migration ledger present=%s", async (withLedger) => {
    const name = `jeb_legacy_${Date.now()}`;
    const admin = new pg.Client({ connectionString: adminConnection() });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${name}`);
      created.push(name);
    } finally {
      await admin.end();
    }
    const pool = new pg.Pool({ connectionString: new URL(`/${name}`, adminConnection()).href });
    try {
      await pool.query(`
        CREATE TABLE mentions (mention_id text UNIQUE, post_id text);
        CREATE TABLE token_usage (mention_id text REFERENCES mentions(mention_id), total_tokens int);
        INSERT INTO mentions VALUES ('legacy', 'source');
        INSERT INTO token_usage VALUES ('legacy', 42);
      `);
      if (withLedger) {
        await pool.query(`
          CREATE TABLE migrations (id integer PRIMARY KEY, filename text NOT NULL);
          INSERT INTO migrations VALUES (1, '001_initial_schema.sql');
        `);
      }
      await expect(new DatabaseMigrator(pool).runMigrations()).rejects.toThrow(/legacy|001_initial_schema/i);
      expect((await pool.query("SELECT * FROM token_usage")).rows).toEqual([
        { mention_id: "legacy", total_tokens: 42 },
      ]);
      expect(
        (await pool.query("SELECT to_regclass('public.handled_mentions') AS new_table")).rows[0].new_table,
      ).toBeNull();
    } finally {
      await pool.end();
    }
  });

  it("two concurrent migrate calls on a fresh database both succeed", async () => {
    const admin = new pg.Client({ connectionString: adminConnection() });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
      created.push(dbName);
    } finally {
      await admin.end();
    }
    const u = new URL(adminUrl.replace(/^postgres(ql)?:\/\//, "http://"));
    const url = `postgres://${u.username}${u.password ? `:${u.password}` : ""}@${u.host}/${dbName}`;
    const a = new Store(url);
    const b = new Store(url);
    try {
      await Promise.all([a.migrate(), b.migrate()]);
      const applied = await a.pool.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM migrations");
      expect(applied.rows[0]?.n).toBeGreaterThan(0);
      const migrator = new DatabaseMigrator(a.pool);
      const files = await migrator.loadMigrations();
      const ids = await migrator.getAppliedMigrations();
      expect(ids).toEqual(files.map((m) => m.id));
      const persona = await a.pool.query<{
        bot_pk: string;
        current_version: string;
        manifest_hash: string;
        corpus_namespace: string;
      }>(
        `SELECT p.bot_pk, p.current_version, p.manifest_hash, v.corpus_namespace
         FROM personas p
         JOIN persona_versions v
           ON v.persona_id = p.id AND v.version = p.current_version
         WHERE p.id = 'jeb'`,
      );
      expect(persona.rows).toEqual([
        {
          bot_pk: "9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y",
          current_version: "1.2.0",
          manifest_hash: "a2be94e2b6f2fe1f65bc5b67f2598cebafa33e407103f7a5cbb17a0ffbeee7b0",
          corpus_namespace: "global",
        },
      ]);
      const docsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../docs");
      const preflightSql = fs
        .readFileSync(path.join(docsDir, "persona-migration-preflight.sql"), "utf8")
        .replace(/^\\set ON_ERROR_STOP on\s*/m, "");
      await a.pool.query(`SET jeb.bot_pk = '9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y';\n${preflightSql}`);
      const verifySql = fs
        .readFileSync(path.join(docsDir, "persona-migration-verify.sql"), "utf8")
        .replace(/^\\set ON_ERROR_STOP on\s*/m, "");
      await expect(a.pool.query(verifySql)).resolves.toBeDefined();

      await a.pool.query(
        "UPDATE persona_versions SET budget_json = '{}'::jsonb WHERE persona_id = 'jeb' AND version = '1.2.0'",
      );
      await a.pool.query("DELETE FROM migrations WHERE id = 116");
      await expect(migrator.runMigrations()).rejects.toThrow(/immutable snapshot/);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("upgrades existing holds without exposing them to legacy workers or losing either unique index", async () => {
    const name = dbName + "_held";
    const admin = new pg.Client({ connectionString: adminConnection() });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${name}`);
      created.push(name);
    } finally {
      await admin.end();
    }
    const source = fileURLToPath(new URL("./infrastructure/database/migrations", import.meta.url));
    const legacy = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-pre-held-"));
    fixtureDirectories.push(legacy);
    for (const file of fs.readdirSync(source)) {
      if (file.endsWith(".sql") && parseInt(file, 10) < 122) {
        fs.copyFileSync(path.join(source, file), path.join(legacy, file));
      }
    }
    const pool = new pg.Pool({ connectionString: new URL("/" + name, adminConnection()).href });
    try {
      await new DatabaseMigrator(pool, legacy).runMigrations();
      await pool.query(`INSERT INTO publish_requests (mention_key, parent_uri, content, status, attempts, recovery_action)
        VALUES ('prior', 'prior', 'answer', 'retry', 5, 'hold'), ('normal', 'normal', 'next', 'retry', 1, NULL)`);
      const migrator = new DatabaseMigrator(pool);
      await migrator.runMigrations();
      await migrator.runMigrations();
      const rows = await pool.query("SELECT mention_key, status, attempts FROM publish_requests ORDER BY id");
      expect(rows.rows).toEqual([
        { mention_key: "prior", status: "held", attempts: 5 },
        { mention_key: "normal", status: "retry", attempts: 1 },
      ]);
      const indexes = await pool.query(`SELECT indexdef FROM pg_indexes WHERE schemaname='public'
        AND indexname IN ('publish_requests_active_mention_key', 'publish_requests_active_persona_mention')`);
      expect(indexes.rows).toHaveLength(2);
      for (const { indexdef } of indexes.rows) expect(indexdef).toContain("'held'");
      const duplicate = await pool.query(`INSERT INTO publish_requests (mention_key, parent_uri, content)
        VALUES ('prior', 'prior', 'legacy fallback')
        ON CONFLICT (mention_key) WHERE status IN ('queued','retry','publishing','published') DO NOTHING`);
      expect(duplicate.rowCount).toBe(0);
      await pool.query("UPDATE migrations SET filename='117_maintenance_windows.sql' WHERE id=117");
      expect(await migrator.allMigrationsApplied()).toBe(false);
      await expect(migrator.runMigrations()).rejects.toThrow(/117_maintenance_windows/);
    } finally {
      await pool.end();
    }
  });

  it("migration 050 dedupes pre-existing duplicate active rows before creating the indexes (R-07)", async () => {
    const dbName = `jeb_migdedupe_${Date.now()}`;
    const admin = new pg.Client({ connectionString: adminConnection() });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
      created.push(dbName);
    } finally {
      await admin.end();
    }
    const u = new URL(adminUrl.replace(/^postgres(ql)?:\/\//, "http://"));
    const url = `postgres://${u.username}${u.password ? `:${u.password}` : ""}@${u.host}/${dbName}`;
    const store = new Store(url);
    try {
      await store.migrate();
      // Simulate a database that ran the pre-fix race: make 050 pending again,
      // drop its indexes, and seed duplicate active rows.
      await store.pool.query("DELETE FROM migrations WHERE id = 50");
      await store.pool.query("DROP INDEX IF EXISTS work_queue_active_mention_key");
      await store.pool.query("DROP INDEX IF EXISTS publish_requests_active_mention_key");
      await store.pool.query("DROP INDEX IF EXISTS work_queue_active_persona_mention");
      await store.pool.query("DROP INDEX IF EXISTS publish_requests_active_persona_mention");
      const dupWork = "pubky://dup/pub/pubky.app/posts/WORK000000001";
      const dupPub = "pubky://dup/pub/pubky.app/posts/PUB0000000001";
      for (let i = 0; i < 2; i++) {
        await store.pool.query(
          `INSERT INTO work_queue (mention_key, author, kind, payload, status) VALUES ($1, 'a', 'mention', '{}'::jsonb, 'queued')`,
          [dupWork],
        );
        await store.pool.query(
          `INSERT INTO publish_requests (mention_key, parent_uri, content, status) VALUES ($1, $1, 'c', 'queued')`,
          [dupPub],
        );
      }

      const migrator = new DatabaseMigrator(store.pool);
      await migrator.runMigrations();
      // Idempotent: a second run is a no-op success.
      await migrator.runMigrations();

      const work = await store.pool.query<{ n: number }>(
        "SELECT COUNT(*)::int AS n FROM work_queue WHERE mention_key = $1",
        [dupWork],
      );
      const pubs = await store.pool.query<{ n: number }>(
        "SELECT COUNT(*)::int AS n FROM publish_requests WHERE mention_key = $1",
        [dupPub],
      );
      expect(work.rows[0]?.n).toBe(1);
      expect(pubs.rows[0]?.n).toBe(1);
      const indexes = await store.pool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
         AND indexname IN ('work_queue_active_mention_key', 'publish_requests_active_mention_key')`,
      );
      expect(indexes.rows.map((r) => r.indexname).sort()).toEqual([
        "publish_requests_active_mention_key",
        "work_queue_active_mention_key",
      ]);
      // The unique constraint is live again.
      await expect(
        store.pool.query(
          `INSERT INTO work_queue (mention_key, author, kind, payload, status) VALUES ($1, 'a', 'mention', '{}'::jsonb, 'queued')`,
          [dupWork],
        ),
      ).rejects.toMatchObject({
        code: "23505",
        constraint: expect.stringMatching(/^work_queue_active_(?:mention_key|persona_mention)$/),
      });
    } finally {
      await store.close();
    }
  });

  it("persona migrations preserve and constrain legacy Jeb rows idempotently", async () => {
    const personaDbName = `jeb_persona_${Date.now()}`;
    const admin = new pg.Client({ connectionString: adminConnection() });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${personaDbName}`);
      created.push(personaDbName);
    } finally {
      await admin.end();
    }

    const migrationSource = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "infrastructure/database/migrations",
    );
    const legacyMigrations = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-migrations-pre-110-"));
    fixtureDirectories.push(legacyMigrations);
    for (const filename of fs.readdirSync(migrationSource)) {
      const id = Number(filename.match(/^(\d+)_/)?.[1] ?? Number.NaN);
      if (filename.endsWith(".sql") && Number.isFinite(id) && id < 110) {
        fs.copyFileSync(path.join(migrationSource, filename), path.join(legacyMigrations, filename));
      }
    }

    const u = new URL(adminUrl.replace(/^postgres(ql)?:\/\//, "http://"));
    const url = `postgres://${u.username}${u.password ? `:${u.password}` : ""}@${u.host}/${personaDbName}`;
    const store = new Store(url);
    const stagingBotPk = "a".repeat(52);
    const historicalBotPk = "3mi6jsxs9xezxc3a7xn6g7j49q6dsosxsjp39m8pgijuwed4oemy";
    const previousBotPk = process.env.JEB_BOT_PK;
    process.env.JEB_BOT_PK = stagingBotPk;
    const tables = [
      "handled_mentions",
      "work_queue",
      "evidence",
      "publish_requests",
      "token_usage",
      "routing_audit",
      "web_queries",
      "scout_queries",
      "artifact_tags",
      "knowledge_answer_evidence",
    ] as const;
    try {
      await new DatabaseMigrator(store.pool, legacyMigrations).runMigrations();
      await store.pool.query(
        "INSERT INTO cursor_state (bot_id, nexus_url) VALUES ($1, 'https://nexus.staging.pubky.app')",
        [stagingBotPk],
      );
      await store.pool.query(
        "INSERT INTO handled_mentions (mention_key, status, bot_id) VALUES ('legacy-handled', 'published', $1)",
        [stagingBotPk],
      );
      await store.pool.query(
        "INSERT INTO handled_mentions (mention_key, status, bot_id) VALUES ('legacy-old-bot', 'published', $1)",
        [historicalBotPk],
      );
      await store.pool.query(
        "INSERT INTO work_queue (mention_key, author, kind, payload, status) VALUES ('legacy-work', 'author', 'mention', '{}'::jsonb, 'done')",
      );
      await store.pool.query("INSERT INTO evidence (mention_key, intent) VALUES ('legacy-evidence', 'answer')");
      await store.pool.query(
        "INSERT INTO publish_requests (mention_key, parent_uri, content, status) VALUES ('legacy-publish', 'pubky://parent', 'answer', 'published')",
      );
      await store.pool.query(
        "INSERT INTO token_usage (mention_key, public_key, phase, total_tokens) VALUES ('legacy-token', 'author', 'answer', 10)",
      );
      await store.pool.query("INSERT INTO routing_audit (mention_key, intent) VALUES ('legacy-routing', 'answer')");
      await store.pool.query(
        "INSERT INTO web_queries (provider, query_hash, ok, duration_ms, mention_key) VALUES ('kimi', 'hash', true, 1, 'legacy-web')",
      );
      await store.pool.query(
        "INSERT INTO scout_queries (tool, cypher_hash, params_hash, duration_ms, ok, mention_key) VALUES ('top_posts', 'cypher', 'params', 1, true, 'legacy-scout')",
      );
      await store.pool.query(
        "INSERT INTO artifact_tags (post_uri, label, approved_by, status) VALUES ('pubky://post', 'answer', 'operator', 'published')",
      );
      await store.pool.query(
        "INSERT INTO knowledge_answer_evidence (mention_key, score) VALUES ('legacy-knowledge', 1)",
      );
      const docsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../docs");
      const preflightSql = fs
        .readFileSync(path.join(docsDir, "persona-migration-preflight.sql"), "utf8")
        .replace(/^\\set ON_ERROR_STOP on\s*/m, "");
      await store.pool.query(`SET jeb.bot_pk = '${stagingBotPk}';\n${preflightSql}`);

      const before = new Map<string, number>();
      for (const table of tables) {
        const result = await store.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
        before.set(table, result.rows[0]!.n);
      }

      const migrator = new DatabaseMigrator(store.pool);
      await migrator.runMigrations();
      for (const table of tables) {
        const result = await store.pool.query<{ n: number; incomplete: number }>(
          `SELECT count(*)::int AS n,
                  count(*) FILTER (
                    WHERE persona_id IS NULL
                       OR persona_version IS NULL
                       OR persona_manifest_hash IS NULL
                       OR target_bot_pk IS NULL
                  )::int AS incomplete
           FROM ${table}`,
        );
        expect(result.rows[0]).toEqual({ n: before.get(table), incomplete: 0 });
        const identity = await store.pool.query<{
          persona_id: string;
          persona_version: string;
          target_bot_pk: string;
        }>(`SELECT DISTINCT persona_id, persona_version, target_bot_pk FROM ${table}`);
        expect(identity.rows).toEqual([{ persona_id: "jeb", persona_version: "1.0.0", target_bot_pk: stagingBotPk }]);
      }
      const verifySql = fs
        .readFileSync(path.join(docsDir, "persona-migration-verify.sql"), "utf8")
        .replace(/^\\set ON_ERROR_STOP on\s*/m, "");
      await expect(store.pool.query(verifySql)).resolves.toBeDefined();

      const orphans = await store.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n
         FROM (
           SELECT persona_id, persona_version, persona_manifest_hash, target_bot_pk FROM handled_mentions
           UNION ALL SELECT persona_id, persona_version, persona_manifest_hash, target_bot_pk FROM work_queue
           UNION ALL SELECT persona_id, persona_version, persona_manifest_hash, target_bot_pk FROM evidence
           UNION ALL SELECT persona_id, persona_version, persona_manifest_hash, target_bot_pk FROM publish_requests
           UNION ALL SELECT persona_id, persona_version, persona_manifest_hash, target_bot_pk FROM token_usage
           UNION ALL SELECT persona_id, persona_version, persona_manifest_hash, target_bot_pk FROM routing_audit
           UNION ALL SELECT persona_id, persona_version, persona_manifest_hash, target_bot_pk FROM web_queries
           UNION ALL SELECT persona_id, persona_version, persona_manifest_hash, target_bot_pk FROM scout_queries
           UNION ALL SELECT persona_id, persona_version, persona_manifest_hash, target_bot_pk FROM artifact_tags
           UNION ALL SELECT persona_id, persona_version, persona_manifest_hash, target_bot_pk FROM knowledge_answer_evidence
         ) r
         LEFT JOIN persona_versions pv
           ON pv.persona_id = r.persona_id
          AND pv.version = r.persona_version
          AND pv.manifest_hash = r.persona_manifest_hash
         LEFT JOIN personas p
           ON p.id = r.persona_id
          AND p.bot_pk = r.target_bot_pk
         WHERE pv.persona_id IS NULL OR p.id IS NULL`,
      );
      expect(orphans.rows[0]!.n).toBe(0);

      const defaulted = await store.pool.query<{
        persona_id: string;
        persona_version: string;
        target_bot_pk: string;
      }>(
        "INSERT INTO routing_audit (mention_key, intent) VALUES ('post-migration-default', 'answer') RETURNING persona_id, persona_version, target_bot_pk",
      );
      expect(defaulted.rows[0]).toEqual({
        persona_id: "jeb",
        persona_version: "1.2.0",
        target_bot_pk: stagingBotPk,
      });
      await expect(
        store.pool.query("UPDATE routing_audit SET target_bot_pk = $1 WHERE mention_key = 'post-migration-default'", [
          "b".repeat(52),
        ]),
      ).rejects.toMatchObject({ code: "23503", constraint: "routing_audit_persona_identity_fk" });

      const constraints = await store.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n
         FROM pg_constraint
         WHERE conname ~ '_persona_(version_fk|identity_fk|identity_present)$'
           AND convalidated`,
      );
      expect(constraints.rows[0]!.n).toBe(tables.length * 3);
      const indexes = await store.pool.query<{ name: string; valid: boolean }>(
        `SELECT c.relname AS name, i.indisvalid AS valid
         FROM pg_class c
         JOIN pg_index i ON i.indexrelid = c.oid
         WHERE c.relname IN (
           'handled_mentions_persona_mention',
           'work_queue_active_persona_mention',
           'publish_requests_active_persona_mention',
           'artifact_tags_active_persona_uri_label',
           'token_usage_persona_created',
           'web_queries_persona_created',
           'scout_queries_persona_created',
           'knowledge_answer_evidence_persona_created'
         )
         ORDER BY c.relname`,
      );
      expect(indexes.rows).toHaveLength(8);
      expect(indexes.rows.every((row) => row.valid)).toBe(true);

      const nextHash = "d".repeat(64);
      await store.pool.query(
        `INSERT INTO persona_versions (
           persona_id, version, manifest_hash, profile_json, capability_json,
           budget_json, tag_json, corpus_namespace, status, reviewed_at
         )
         SELECT persona_id, '1.3.0', $1, profile_json, capability_json,
                budget_json, tag_json, 'persona/jeb/1.3.0', 'active', now()
         FROM persona_versions
         WHERE persona_id = 'jeb' AND version = '1.2.0'`,
        [nextHash],
      );
      await store.pool.query("UPDATE personas SET current_version = '1.3.0', manifest_hash = $1 WHERE id = 'jeb'", [
        nextHash,
      ]);
      const rolledDefault = await store.pool.query<{ persona_version: string; persona_manifest_hash: string }>(
        `INSERT INTO routing_audit (mention_key, intent)
         VALUES ('post-version-default', 'answer')
         RETURNING persona_version, persona_manifest_hash`,
      );
      expect(rolledDefault.rows[0]).toEqual({
        persona_version: "1.3.0",
        persona_manifest_hash: nextHash,
      });

      await store.pool.query("DELETE FROM public.migrations WHERE id BETWEEN 110 AND 116");
      await new DatabaseMigrator(store.pool).runMigrations();
      const applied = await store.pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM public.migrations WHERE id BETWEEN 110 AND 116",
      );
      expect(applied.rows[0]!.n).toBe(7);
      for (const table of tables) {
        const result = await store.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
        const extra = table === "routing_audit" ? 2 : 0;
        expect(result.rows[0]!.n).toBe(before.get(table)! + extra);
      }
    } finally {
      if (previousBotPk === undefined) delete process.env.JEB_BOT_PK;
      else process.env.JEB_BOT_PK = previousBotPk;
      await store.close();
    }
  }, 180_000);

  it("rejects an unreviewed key in Jeb identity history", async () => {
    const rogueDbName = `jeb_persona_rogue_${Date.now()}`;
    const admin = new pg.Client({ connectionString: adminConnection() });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${rogueDbName}`);
      created.push(rogueDbName);
    } finally {
      await admin.end();
    }
    const migrationSource = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "infrastructure/database/migrations",
    );
    const legacyMigrations = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-migrations-rogue-pre-110-"));
    fixtureDirectories.push(legacyMigrations);
    for (const filename of fs.readdirSync(migrationSource)) {
      const id = Number(filename.match(/^(\d+)_/)?.[1] ?? Number.NaN);
      if (filename.endsWith(".sql") && Number.isFinite(id) && id < 110) {
        fs.copyFileSync(path.join(migrationSource, filename), path.join(legacyMigrations, filename));
      }
    }
    const u = new URL(adminUrl.replace(/^postgres(ql)?:\/\//, "http://"));
    const url = `postgres://${u.username}${u.password ? `:${u.password}` : ""}@${u.host}/${rogueDbName}`;
    const store = new Store(url);
    const currentBot = "a".repeat(52);
    const previousBotPk = process.env.JEB_BOT_PK;
    process.env.JEB_BOT_PK = currentBot;
    try {
      await new DatabaseMigrator(store.pool, legacyMigrations).runMigrations();
      await store.pool.query("INSERT INTO cursor_state (bot_id, nexus_url) VALUES ($1, 'https://nexus.example')", [
        currentBot,
      ]);
      await store.pool.query(
        "INSERT INTO handled_mentions (mention_key, status, bot_id) VALUES ('rogue-history', 'failed', $1)",
        ["c".repeat(52)],
      );
      await expect(new DatabaseMigrator(store.pool).runMigrations()).rejects.toThrow(
        /outside the reviewed Jeb allowlist/,
      );
      const personaTable = await store.pool.query<{ table_name: string | null }>(
        "SELECT to_regclass('public.personas')::text AS table_name",
      );
      expect(personaTable.rows[0]?.table_name).toBeNull();
    } finally {
      if (previousBotPk === undefined) delete process.env.JEB_BOT_PK;
      else process.env.JEB_BOT_PK = previousBotPk;
      await store.close();
    }
  }, 60_000);

  it("expands one table per transaction and fails fast on a blocked table", async () => {
    const lockDbName = `jeb_persona_lock_${Date.now()}`;
    const admin = new pg.Client({ connectionString: adminConnection() });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${lockDbName}`);
      created.push(lockDbName);
    } finally {
      await admin.end();
    }

    const migrationSource = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "infrastructure/database/migrations",
    );
    const legacyMigrations = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-migrations-lock-pre-110-"));
    fixtureDirectories.push(legacyMigrations);
    for (const filename of fs.readdirSync(migrationSource)) {
      const id = Number(filename.match(/^(\d+)_/)?.[1] ?? Number.NaN);
      if (filename.endsWith(".sql") && Number.isFinite(id) && id < 110) {
        fs.copyFileSync(path.join(migrationSource, filename), path.join(legacyMigrations, filename));
      }
    }

    const u = new URL(adminUrl.replace(/^postgres(ql)?:\/\//, "http://"));
    const url = `postgres://${u.username}${u.password ? `:${u.password}` : ""}@${u.host}/${lockDbName}`;
    const store = new Store(url);
    const blocker = new pg.Client({ connectionString: url });
    const previousBotPk = process.env.JEB_BOT_PK;
    process.env.JEB_BOT_PK = "a".repeat(52);
    try {
      await new DatabaseMigrator(store.pool, legacyMigrations).runMigrations();
      await store.pool.query(
        "INSERT INTO cursor_state (bot_id, nexus_url) VALUES ($1, 'https://nexus.staging.pubky.app')",
        ["a".repeat(52)],
      );
      await blocker.connect();
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE evidence IN ACCESS EXCLUSIVE MODE");

      const started = Date.now();
      await expect(new DatabaseMigrator(store.pool).runMigrations()).rejects.toMatchObject({
        code: "55P03",
      });
      expect(Date.now() - started).toBeLessThan(8_000);

      const expanded = await store.pool.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name IN ('handled_mentions', 'work_queue', 'evidence')
           AND column_name = 'persona_id'
         ORDER BY table_name`,
      );
      expect(expanded.rows).toEqual([
        { table_name: "handled_mentions", column_name: "persona_id" },
        { table_name: "work_queue", column_name: "persona_id" },
      ]);
      const proofClient = await store.pool.connect();
      try {
        await proofClient.query("SET lock_timeout = '500ms'");
        await expect(
          proofClient.query(
            "INSERT INTO handled_mentions (mention_key, status, bot_id) VALUES ('lock-release-proof', 'processing', $1)",
            ["a".repeat(52)],
          ),
        ).resolves.toBeDefined();
      } finally {
        await proofClient.query("RESET lock_timeout").catch(() => undefined);
        proofClient.release();
      }

      await blocker.query("ROLLBACK");
      await new DatabaseMigrator(store.pool).runMigrations();
      const phases = await store.pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM migrations WHERE id BETWEEN 110 AND 116",
      );
      expect(phases.rows[0]!.n).toBe(7);
    } finally {
      if (previousBotPk === undefined) delete process.env.JEB_BOT_PK;
      else process.env.JEB_BOT_PK = previousBotPk;
      await blocker.query("ROLLBACK").catch(() => undefined);
      await blocker.end().catch(() => undefined);
      await store.close();
    }
  }, 30_000);

  it("migrates cleanly both fresh (0 -> 128) and staged upgrade (116 -> 122 -> 128) with zero ID collisions", async () => {
    const freshDb = `jeb_migfresh127_${Date.now()}`;
    const upgradeDb = `jeb_migup127_${Date.now()}`;
    const admin = new pg.Client({ connectionString: adminConnection() });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${freshDb}`);
      created.push(freshDb);
      await admin.query(`CREATE DATABASE ${upgradeDb}`);
      created.push(upgradeDb);
    } finally {
      await admin.end();
    }
    const u = new URL(adminUrl.replace(/^postgres(ql)?:\/\//, "http://"));
    const makeUrl = (name: string) => `postgres://${u.username}${u.password ? `:${u.password}` : ""}@${u.host}/${name}`;
    const previousBotPk = process.env.JEB_BOT_PK;
    process.env.JEB_BOT_PK = "a".repeat(52);
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "jeb-mig-116-122-"));
    const migSrc = path.join(path.dirname(fileURLToPath(import.meta.url)), "infrastructure/database/migrations");
    const dir116 = path.join(tmpDir, "to116");
    const dir122 = path.join(tmpDir, "to122");
    await fs.promises.mkdir(dir116, { recursive: true });
    await fs.promises.mkdir(dir122, { recursive: true });
    const allFiles = (await fs.promises.readdir(migSrc)).filter((f) => f.endsWith(".sql") && !f.startsWith("._"));
    for (const f of allFiles) {
      const num = parseInt(f.split("_")[0] ?? "0", 10);
      if (num <= 116) await fs.promises.copyFile(path.join(migSrc, f), path.join(dir116, f));
      if (num <= 122) await fs.promises.copyFile(path.join(migSrc, f), path.join(dir122, f));
    }

    const freshStore = new Store(makeUrl(freshDb));
    const upgradeStore = new Store(makeUrl(upgradeDb));
    try {
      await new DatabaseMigrator(freshStore.pool).runMigrations();
      const freshHead = await freshStore.pool.query<{ id: number; filename: string }>(
        "SELECT id, filename FROM public.migrations ORDER BY id DESC LIMIT 1",
      );
      expect(freshHead.rows[0]).toEqual({ id: 128, filename: "128_interaction_tag_hygiene.sql" });

      await new DatabaseMigrator(upgradeStore.pool, dir116).runMigrations();
      expect(
        (await upgradeStore.pool.query<{ max: number }>("SELECT max(id)::int AS max FROM public.migrations")).rows[0]
          ?.max,
      ).toBe(116);

      // Stage C1 pause-drain + global-pause SQL must work cleanly on a legacy
      // schema-116 DB (before 122_publish_holds.sql adds collection_rules.pending_items),
      // survive the 116 -> 122 -> 128 migration with its snapshot intact, and restore cleanly.
      const opsSqlDir = path.resolve(process.cwd(), "ops/sql");
      await upgradeStore.pool.query(
        "INSERT INTO public.switches (name, on_flag) VALUES ('proactive', TRUE) ON CONFLICT (name) DO UPDATE SET on_flag = TRUE",
      );
      await upgradeStore.pool.query(
        await fs.promises.readFile(path.join(opsSqlDir, "maintenance-pause-drain.sql"), "utf8"),
      );
      await upgradeStore.pool.query(
        await fs.promises.readFile(path.join(opsSqlDir, "maintenance-global-pause.sql"), "utf8"),
      );

      await new DatabaseMigrator(upgradeStore.pool, dir122).runMigrations();
      expect(
        (await upgradeStore.pool.query<{ max: number }>("SELECT max(id)::int AS max FROM public.migrations")).rows[0]
          ?.max,
      ).toBe(122);
      // Earlier reason workers provisioned this table on first use.
      await upgradeStore.pool.query(`
        CREATE TABLE debug_state (id INT PRIMARY KEY DEFAULT 1, ancestors JSONB NOT NULL DEFAULT '[]');
        INSERT INTO debug_state (ancestors) VALUES ('[{"uri":"before-upgrade","createdAt":1}]');
      `);
      const id = "0035N8NR4ATE0";
      const legacy = `pubky://${"a".repeat(52)}/pub/pubky.app/posts/${id}`;
      const social = legacy.replace("/pub/pubky.app/", "/pub/social/v1/");
      const other = social.replace("a".repeat(52), "b".repeat(52));
      await upgradeStore.pool.query(
        `INSERT INTO published (uri, post_id, kind, content, publish_request_id)
         VALUES ($1, $4, 'long', 'legacy', 42), ($2, $4, 'long', 'migrated', 42),
                ($3, $4, 'long', 'different author', 42)`,
        [legacy, social, other, id],
      );
      // Ambiguous request links must abort the whole migration, including any alias repair.
      await expect(new DatabaseMigrator(upgradeStore.pool).runMigrations()).rejects.toMatchObject({ code: "23505" });
      expect(
        (await upgradeStore.pool.query("SELECT uri FROM published WHERE publish_request_id = 42")).rows,
      ).toHaveLength(3);
      await upgradeStore.pool.query("DELETE FROM published WHERE uri = $1", [other]);
      await new DatabaseMigrator(upgradeStore.pool).runMigrations();
      const upHead = await upgradeStore.pool.query<{ id: number; filename: string }>(
        "SELECT id, filename FROM public.migrations ORDER BY id DESC LIMIT 1",
      );
      expect(upHead.rows[0]).toEqual({ id: 128, filename: "128_interaction_tag_hygiene.sql" });
      expect(await upgradeStore.getDebugAncestors()).toEqual([{ uri: "before-upgrade", createdAt: 1 }]);

      expect(
        (
          await upgradeStore.pool.query(
            "SELECT uri, publish_request_id::int AS request FROM published ORDER BY content",
          )
        ).rows,
      ).toEqual([
        { uri: legacy, request: null },
        { uri: social, request: 42 },
      ]);
      const insert =
        "INSERT INTO published (uri, post_id, kind, content, publish_request_id) VALUES ($1, $2, 'long', '', $3)";
      await expect(upgradeStore.pool.query(insert, [other, id, 42])).rejects.toMatchObject({ code: "23505" });
      await upgradeStore.pool.query(insert, [other, id, null]);
      expect(
        (await upgradeStore.pool.query("SELECT uri FROM published WHERE publish_request_id IS NULL")).rows,
      ).toHaveLength(2);

      await upgradeStore.pool.query(
        await fs.promises.readFile(path.join(opsSqlDir, "maintenance-restore-switches.sql"), "utf8"),
      );
      const restored = await upgradeStore.pool.query<{ name: string; on_flag: boolean }>(
        "SELECT name, on_flag FROM public.switches ORDER BY name",
      );
      expect(restored.rows).toEqual([{ name: "proactive", on_flag: true }]);

      for (const s of [freshStore, upgradeStore]) {
        const cols = await s.pool.query<{ table_name: string; column_name: string }>(
          `SELECT table_name, column_name FROM information_schema.columns
           WHERE table_schema = 'public'
             AND ((table_name = 'handled_mentions' AND column_name = 'source_uri')
               OR (table_name = 'publish_requests' AND column_name IN ('write_target', 'reserving_claims', 'claim_token', 'claim_send_started'))
               OR (table_name = 'artifact_tags' AND column_name IN ('claim_token', 'claim_send_started')))
           ORDER BY table_name, column_name`,
        );
        expect(cols.rows).toHaveLength(7);
        const tables = await s.pool.query<{ reg: string | null }>(
          `SELECT to_regclass('public.maintenance_windows')::text AS reg`,
        );
        expect(tables.rows[0]?.reg).toBe("maintenance_windows");
        const priv = await s.pool.query<{ ok: boolean }>(
          `SELECT has_table_privilege('public', 'public.maintenance_windows', 'SELECT') AS ok`,
        );
        expect(priv.rows[0]?.ok).toBe(true);
      }
    } finally {
      if (previousBotPk === undefined) delete process.env.JEB_BOT_PK;
      else process.env.JEB_BOT_PK = previousBotPk;
      await freshStore.close();
      await upgradeStore.close();
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  // The 116 schema is built from this checkout's files, so this cannot notice
  // an edited historical migration. It does run every data change from 117
  // onward against rows shaped like those of a deployed schema-116 database.
  it("upgrades a populated schema-116 database to the head in one step", async () => {
    const name = `jeb_mig116_seeded_${Date.now()}`;
    const admin = new pg.Client({ connectionString: adminConnection() });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${name}`);
      created.push(name);
    } finally {
      await admin.end();
    }
    const migrations = fileURLToPath(new URL("./infrastructure/database/migrations", import.meta.url));
    const schema116 = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-schema-116-"));
    fixtureDirectories.push(schema116);
    for (const file of fs.readdirSync(migrations)) {
      if (file.endsWith(".sql") && parseInt(file, 10) <= 116) {
        fs.copyFileSync(path.join(migrations, file), path.join(schema116, file));
      }
    }
    const pool = new pg.Pool({ connectionString: new URL("/" + name, adminConnection()).href });
    const bot = "a".repeat(52);
    const legacy = (id: string, author = bot) => `pubky://${author}/pub/pubky.app/posts/${id}`;
    const social = (id: string, author = bot) => `pubky://${author}/pub/social/v1/posts/${id}`;
    const previousBotPk = process.env.JEB_BOT_PK;
    process.env.JEB_BOT_PK = bot;
    try {
      await new DatabaseMigrator(pool, schema116).runMigrations();
      const mention = legacy("0035N8NR4ATE0", "b".repeat(52));
      await pool.query(
        `INSERT INTO handled_mentions (mention_key, status, bot_id, reply_uri)
         VALUES ($1, 'published', $2, $3), ('failed-mention', 'failed', $2, NULL)`,
        [mention, bot, legacy("0035N8NR4ATE2")],
      );
      await pool.query(
        `INSERT INTO work_queue (mention_key, author, kind, payload, status)
         VALUES ($1, 'author', 'mention', '{}', 'done'), ('queued-mention', 'author', 'mention', '{}', 'queued')`,
        [mention],
      );
      const {
        rows: [{ id: answered }],
      } = await pool.query<{ id: string }>(
        `INSERT INTO publish_requests (mention_key, parent_uri, content, status, attempts)
         VALUES ($1, $1, 'answer', 'published', 1), ('retry-mention', 'parent', 'again', 'retry', 2),
                ('failed-mention', 'parent', 'never', 'failed', 3)
         RETURNING id`,
        [mention],
      );
      // An article that exists under both addresses, and unlinked history.
      await pool.query(
        `INSERT INTO published (uri, post_id, kind, content, publish_request_id)
         VALUES ($1, '0035N8NR4ATE4', 'long', 'legacy', $3), ($2, '0035N8NR4ATE4', 'long', 'migrated', $3),
                ($4, '0035N8NR4ATE6', 'short', 'recovered', NULL), ($5, '0035N8NR4ATE8', 'short', 'recovered', NULL)`,
        [legacy("0035N8NR4ATE4"), social("0035N8NR4ATE4"), answered, legacy("0035N8NR4ATE6"), legacy("0035N8NR4ATE8")],
      );
      // The same tag approved under both spellings, and one with padding.
      await pool.query(
        `INSERT INTO artifact_tags (post_uri, label, approved_by, status)
         VALUES ($1, 'news', 'operator', 'queued'), ($2, 'news', 'operator', 'published'),
                ($3, 'docs', 'jeb-answered', 'queued'), ($4, 'docs', 'operator', 'failed')`,
        [social("0035N8NR4ATEA"), legacy("0035N8NR4ATEA"), ` ${mention}\n`, mention],
      );
      await pool.query(
        `INSERT INTO feedback_items (post_uri, author_pk, kinds, quote, week_key, source, included_in_post_uri)
         VALUES ($1, 'author', '{bug}', 'short', '2026-W01', 'tag', $4),
                ($2, 'author', '{idea}', 'the longer quote', '2026-W02', 'classifier', NULL),
                ($3, 'author', '{praise}', 'alone', '2026-W02', 'classifier', NULL)`,
        [legacy("0035N8NR4ATEC"), social("0035N8NR4ATEC"), legacy("0035N8NR4ATEE"), legacy("0035N8NR4ATE4")],
      );
      await pool.query("INSERT INTO switches (name, on_flag) VALUES ('proactive', TRUE)");

      const migrator = new DatabaseMigrator(pool);
      await migrator.runMigrations();
      await migrator.runMigrations();
      expect(await migrator.allMigrationsApplied()).toBe(true);
      const read = async (sql: string) => (await pool.query(sql)).rows;

      // 117 to 119 add columns. Existing mentions and work stay as they were.
      expect(
        await read(
          "SELECT status, reply_uri, source_uri, publisher_tracks_reply FROM handled_mentions ORDER BY status",
        ),
      ).toEqual([
        { status: "failed", reply_uri: null, source_uri: null, publisher_tracks_reply: false },
        { status: "published", reply_uri: legacy("0035N8NR4ATE2"), source_uri: null, publisher_tracks_reply: false },
      ]);
      expect(await read("SELECT mention_key, status FROM work_queue ORDER BY id")).toEqual([
        { mention_key: mention, status: "done" },
        { mention_key: "queued-mention", status: "queued" },
      ]);
      // 122 holds nothing without a recovery action. 127 must not treat the
      // mention's reply_uri as a publisher confirmation.
      expect(
        await read(
          `SELECT status, attempts, reserving_claims, write_target, recovery_action, confirmed_reply_uri
           FROM publish_requests ORDER BY id`,
        ),
      ).toEqual(
        [
          ["published", 1],
          ["retry", 2],
          ["failed", 3],
        ].map(([status, attempts]) => ({
          status,
          attempts,
          reserving_claims: 0,
          write_target: null,
          recovery_action: null,
          confirmed_reply_uri: null,
        })),
      );
      // 124 credits the request to the v1 address and keeps the history rows.
      expect(await read("SELECT content, publish_request_id FROM published ORDER BY content, uri")).toEqual([
        { content: "legacy", publish_request_id: null },
        { content: "migrated", publish_request_id: answered },
        { content: "recovered", publish_request_id: null },
        { content: "recovered", publish_request_id: null },
      ]);
      // 120 keeps one active approval for each post and label, the published one first.
      expect(await read("SELECT post_uri, label, status, post_key FROM artifact_tags ORDER BY id")).toEqual([
        { post_uri: social("0035N8NR4ATEA"), label: "news", status: "superseded", post_key: legacy("0035N8NR4ATEA") },
        { post_uri: legacy("0035N8NR4ATEA"), label: "news", status: "published", post_key: legacy("0035N8NR4ATEA") },
        { post_uri: ` ${mention}\n`, label: "docs", status: "queued", post_key: mention },
        { post_uri: mention, label: "docs", status: "failed", post_key: mention },
      ]);
      // 117 merges the two addresses of one feedback post into the v1 row.
      expect(
        await read(
          `SELECT post_uri, kinds, quote, week_key, source, included_in_post_uri,
                  jsonb_array_length(prior_sources) AS originals
           FROM feedback_items ORDER BY id`,
        ),
      ).toEqual([
        {
          post_uri: social("0035N8NR4ATEC"),
          kinds: ["bug", "idea"],
          quote: "the longer quote",
          week_key: "2026-W01",
          source: "tag",
          included_in_post_uri: legacy("0035N8NR4ATE4"),
          originals: 2,
        },
        {
          post_uri: legacy("0035N8NR4ATEE"),
          kinds: ["praise"],
          quote: "alone",
          week_key: "2026-W02",
          source: "classifier",
          included_in_post_uri: null,
          originals: null,
        },
      ]);
      expect(await read("SELECT name, on_flag FROM switches")).toEqual([{ name: "proactive", on_flag: true }]);
    } finally {
      if (previousBotPk === undefined) delete process.env.JEB_BOT_PK;
      else process.env.JEB_BOT_PK = previousBotPk;
      await pool.end();
    }
  }, 30_000);

  it("counts pre-127 interaction targets across aliases and limits concurrent additions", async () => {
    const name = dbName + "_interaction";
    const admin = new pg.Client({ connectionString: adminConnection() });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${name}`);
      created.push(name);
    } finally {
      await admin.end();
    }
    const migrations = fileURLToPath(new URL("./infrastructure/database/migrations", import.meta.url));
    const legacy = fs.mkdtempSync(path.join(os.tmpdir(), "jeb-pre-interaction-cap-"));
    fixtureDirectories.push(legacy);
    for (const file of fs.readdirSync(migrations)) {
      if (file.endsWith(".sql") && parseInt(file, 10) < 127) {
        fs.copyFileSync(path.join(migrations, file), path.join(legacy, file));
      }
    }
    const pool = new pg.Pool({ connectionString: new URL("/" + name, adminConnection()).href });
    const social = "pubky://a5c5o4eocnk98c7u4fcayrduwgbu5kqy7qphcfs7trxqbcxcngko/pub/social/v1/posts/00363DRJZP1EC";
    const source = social.replace("/social/v1/", "/pubky.app/");
    const post = (n: number) => source.replace("00363DRJZP1EC", String(n).padStart(13, "0"));
    const sql = "SELECT public.enqueue_interaction_tag($1, $2, $3) AS inserted";
    const enqueue = async (target: string, mention: string, label = "news") =>
      (await pool.query<{ inserted: boolean }>(sql, [target, label, mention])).rows[0]?.inserted;
    const helper = "public.enqueue_interaction_tag(text,text,text)";
    const granted = `jeb_tag_reason_${Date.now()}`;
    try {
      await new DatabaseMigrator(pool, legacy).runMigrations();
      expect(await enqueue(post(2), social)).toBe(true);
      await pool.query("UPDATE artifact_tags SET status = 'published'");
      await pool.query(`CREATE ROLE ${granted} NOLOGIN; GRANT EXECUTE ON FUNCTION ${helper} TO ${granted}`);
      await new DatabaseMigrator(pool).runMigrations();
      // Migrations 127 and 128 replace the function in place. The grant from
      // 126 survives, PUBLIC stays out and the search path stays pinned.
      const replaced = await pool.query(
        `SELECT has_function_privilege($1, oid, 'EXECUTE') AS granted,
                has_function_privilege('public', oid, 'EXECUTE') AS public, prosecdef, proconfig
         FROM pg_proc WHERE oid = $2::regprocedure`,
        [granted, helper],
      );
      expect(replaced.rows).toEqual([
        { granted: true, public: false, prosecdef: true, proconfig: ["search_path=pg_catalog, public, pg_temp"] },
      ]);

      for (const invalid of ["", "  ", "\t\n\u00a0\ufeff", " " + social, source + "?q=1", social.slice(0, -1) + "D"]) {
        expect(await enqueue(source, invalid)).toBe(false);
        expect(await enqueue(invalid, source)).toBe(false);
      }
      const client = await pool.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        expect((await client.query(sql, [source, "news", source])).rows[0].inserted).toBe(false);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }

      // One prior target leaves two other posts and the mention itself.
      const attempts = await Promise.all(
        [3, 4, 5, 6, 7, 8].map((n) => enqueue(post(n), n % 2 ? social : `\u00a0${source}\t`)),
      );
      expect(attempts.filter(Boolean)).toHaveLength(2);
      expect(await enqueue(source, social)).toBe(true);
      expect(await enqueue(post(9), source)).toBe(false);
      const alias = post(2).replace("/pubky.app/", "/social/v1/");
      expect(await enqueue(alias, source)).toBe(false);
      expect(await enqueue(alias, source, "homeserver")).toBe(true);
    } finally {
      await pool.query(`DROP OWNED BY ${granted}; DROP ROLE ${granted}`).catch(() => undefined);
      await pool.end();
    }
  });

  it("head-128 pg_dump -Fc + pg_restore --no-acl strips PUBLIC SELECT grants; bootstrap-jeb-grants.sql and DatabaseMigrator both restore least-privilege ingest access", async () => {
    const stamp = Date.now();
    const srcDb = `jeb_noacl_src_${stamp}`;
    const dstDb = `jeb_noacl_dst_${stamp}`;
    const ingestRole = `jeb_noacl_ingest_${stamp}`;
    const previousBotPk = process.env.JEB_BOT_PK;
    process.env.JEB_BOT_PK = "9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y";

    const admin = new pg.Client({ connectionString: adminConnection() });
    await admin.connect();
    try {
      for (const name of [srcDb, dstDb]) {
        await admin.query(`DROP DATABASE IF EXISTS ${name}`);
        await admin.query(`CREATE DATABASE ${name}`);
        created.push(name);
      }
      await admin.query(`CREATE ROLE ${ingestRole} NOLOGIN`);
    } finally {
      await admin.end();
    }

    const u = new URL(adminUrl.replace(/^postgres(ql)?:\/\//, "http://"));
    const makeUrl = (name: string) => `postgres://${u.username}${u.password ? `:${u.password}` : ""}@${u.host}/${name}`;

    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "jeb-noacl-test-"));
    const dumpFile = path.join(tmpDir, "head127.dump");
    const srcStore = new Store(makeUrl(srcDb));
    const dstStore = new Store(makeUrl(dstDb));
    try {
      // 1. Migrate source DB to head 128 (includes migrations 119 + 123 PUBLIC SELECT grants).
      await new DatabaseMigrator(srcStore.pool).runMigrations();
      await srcStore.pool.query(
        `INSERT INTO public.maintenance_windows (bot_id, nexus_url, started_at_ms, ended_at_ms)
         VALUES ('bot1', 'http://nexus.invalid', 1700000000000, 1700000060000)`,
      );

      // 2. Dump source and restore into destination with --no-owner --no-acl (exact Stage C3 / Rollback flags).
      // Newer clients can emit settings the target server rejects, e.g. transaction_timeout on PG16.
      const {
        rows: [{ major }],
      } = await dstStore.pool.query<{ major: number }>(
        "SELECT current_setting('server_version_num')::int / 10000 AS major",
      );
      const dump = findPgBinary("pg_dump", major);
      const restore = findPgBinary("pg_restore", major);
      execFileSync(dump, ["-Fc", "-f", dumpFile, makeUrl(srcDb)], { stdio: "pipe" });
      execFileSync(
        restore,
        ["--no-owner", "--no-acl", "--no-comments", "--exit-on-error", "-d", makeUrl(dstDb), dumpFile],
        { stdio: "pipe" },
      );

      // Verify restored ledger is already at head 128 and grant typical least-privilege ingest access
      // (WITHOUT explicit grants on maintenance_windows or publisher_history_cutover).
      const head = await dstStore.pool.query<{ max: number }>("SELECT max(id)::int AS max FROM public.migrations");
      expect(head.rows[0]?.max).toBe(128);
      await dstStore.pool.query(`GRANT USAGE ON SCHEMA public TO ${ingestRole}`);
      await dstStore.pool.query(
        `GRANT SELECT, INSERT, UPDATE ON public.cursor_state, public.handled_mentions, public.work_queue TO ${ingestRole}`,
      );
      await dstStore.pool.query(
        `GRANT SELECT ON public.switches, public.kill_switch, public.publish_requests TO ${ingestRole}`,
      );

      const allowed = (count: Promise<number>) => expect(count).resolves.toBeGreaterThanOrEqual(0);
      const denied = (count: Promise<number>) => expect(count).rejects.toThrow(/permission denied/i);
      const assertRoleSelect = async (check: (count: Promise<number>) => Promise<void>) => {
        const client = await dstStore.pool.connect();
        try {
          await client.query(`SET ROLE ${ingestRole}`);
          for (const tbl of ["maintenance_windows", "publisher_history_cutover"]) {
            const count = client
              .query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${tbl}`)
              .then((result) => Number(result.rows[0]?.n));
            await check(count);
          }
        } finally {
          await client.query("RESET ROLE").catch(() => undefined);
          client.release();
        }
      };

      // 3. Prove --no-acl stripped BOTH PUBLIC SELECT grants on the restored head-128 DB.
      await assertRoleSelect(denied);
      const publicCanExecute = async () =>
        (
          await dstStore.pool.query(
            "SELECT has_function_privilege('public', 'public.trip_scout_switch()', 'EXECUTE') AS scout, " +
              "has_function_privilege('public', 'public.enqueue_interaction_tag(text,text,text)', 'EXECUTE') AS tag",
          )
        ).rows[0];
      expect(await publicCanExecute()).toEqual({ scout: true, tag: true });

      // 4. Prove ops/sql/bootstrap-jeb-grants.sql restores BOTH grants idempotently.
      const grantsSql = await fs.promises.readFile(
        path.resolve(process.cwd(), "ops/sql/bootstrap-jeb-grants.sql"),
        "utf8",
      );
      await dstStore.pool.query(grantsSql);
      await assertRoleSelect(allowed);
      expect(await publicCanExecute()).toEqual({ scout: false, tag: false });

      await dstStore.pool.query(
        "GRANT EXECUTE ON FUNCTION public.trip_scout_switch(), public.enqueue_interaction_tag(text,text,text) TO PUBLIC",
      );
      // 5. Revoke again (simulating another head-128 --no-acl restore with 0 pending migrations)
      //    and prove DatabaseMigrator.runMigrations() also heals BOTH grants independently of the ledger.
      await dstStore.pool.query("REVOKE SELECT ON public.maintenance_windows FROM PUBLIC");
      await dstStore.pool.query("REVOKE SELECT ON public.publisher_history_cutover FROM PUBLIC");
      await assertRoleSelect(denied);
      await new DatabaseMigrator(dstStore.pool).runMigrations();
      await assertRoleSelect(allowed);
      expect(await publicCanExecute()).toEqual({ scout: false, tag: false });
    } finally {
      if (previousBotPk === undefined) delete process.env.JEB_BOT_PK;
      else process.env.JEB_BOT_PK = previousBotPk;
      await dstStore.pool.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${ingestRole}`).catch(() => undefined);
      await dstStore.pool.query(`REVOKE USAGE ON SCHEMA public FROM ${ingestRole}`).catch(() => undefined);
      await srcStore.close();
      await dstStore.close();
      const dropAdmin = new pg.Client({ connectionString: adminConnection() });
      await dropAdmin.connect();
      try {
        await dropAdmin.query(`DROP ROLE IF EXISTS ${ingestRole}`);
      } finally {
        await dropAdmin.end();
      }
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});
