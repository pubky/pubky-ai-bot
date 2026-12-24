import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { Store } from "../../apps/jeb/src/db.js";
import {
  adminDatabaseUrl,
  assertSuiteDatabaseIdle,
  collisionError,
  createWorkerDatabases,
  databaseName,
  defaultSuiteDatabaseSuffix,
  DEFAULT_SUITE_DATABASE_URL,
  knowledgeTestDatabaseUrl,
  knowledgeWorkerDatabaseUrl,
  lockSuiteDatabase,
  pinSuiteDatabaseEnv,
  resetWorkerDatabase,
  rewriteDatabaseName,
  SUITE_DATABASE_NAME,
  suiteDatabaseName,
  suiteDatabaseUrl,
} from "./suite-database.js";

describe("suite database URL", () => {
  it("rewrites jeb_stage1_test to the legacy jeb_vitest name when suffix is empty", () => {
    expect(
      suiteDatabaseUrl({
        DATABASE_URL: "postgres://local_dev@127.0.0.1:5432/jeb_stage1_test",
        JEB_SUITE_DATABASE_SUFFIX: "",
      }),
    ).toBe("postgres://local_dev@127.0.0.1:5432/jeb_vitest");
  });

  it("derives a stable default suffix from the worktree root", () => {
    const root = "/worktrees/alpha";
    expect(suiteDatabaseName({}, root)).toBe(`${SUITE_DATABASE_NAME}_${defaultSuiteDatabaseSuffix(root)}`);
    expect(suiteDatabaseName({}, root)).toBe(suiteDatabaseName({}, root));
  });

  it("uses an explicit suffix and rejects unsafe suffixes", () => {
    expect(suiteDatabaseName({ JEB_SUITE_DATABASE_SUFFIX: "feature_1" })).toBe("jeb_vitest_feature_1");
    expect(() => suiteDatabaseName({ JEB_SUITE_DATABASE_SUFFIX: "BAD-NAME" })).toThrow(/unsafe suite database suffix/);
    expect(() => suiteDatabaseName({ JEB_SUITE_DATABASE_SUFFIX: "x".repeat(17) })).toThrow(
      /unsafe suite database suffix/,
    );
  });

  it("keeps forbidden database names rejected", () => {
    for (const forbidden of ["jeb_stage1_test", "jeb", "postgres"]) {
      expect(() => suiteDatabaseUrl({ JEB_SUITE_DATABASE_SUFFIX: forbidden })).toThrow(/unsafe suite database suffix/);
    }
  });

  it("uses different names for different fake worktree roots", () => {
    expect(suiteDatabaseUrl({}, "/worktrees/one")).not.toBe(suiteDatabaseUrl({}, "/worktrees/two"));
  });

  it("defaults to a per-worktree name when DATABASE_URL is unset", () => {
    const url = suiteDatabaseUrl({}, "/worktrees/alpha");
    expect(url).toBe(
      `postgres://127.0.0.1:5432/${SUITE_DATABASE_NAME}_${defaultSuiteDatabaseSuffix("/worktrees/alpha")}`,
    );
    expect(databaseName(DEFAULT_SUITE_DATABASE_URL)).toBe(SUITE_DATABASE_NAME);
  });

  it("pins DATABASE_URL and drops per-role URLs so a reason worker cannot inherit jeb_stage1_test", () => {
    const env: NodeJS.ProcessEnv = {
      DATABASE_URL: "postgres://local_dev@127.0.0.1:5432/jeb_stage1_test",
      JEB_DB_URL_REASON: "postgres://reason@127.0.0.1:5432/jeb_stage1_test",
      JEB_DB_URL_INGEST: "postgres://ingest@127.0.0.1:5432/jeb_stage1_test",
    };
    const url = pinSuiteDatabaseEnv(env);
    expect(url).toMatch(/\/jeb_vitest_[a-z0-9]{6}$/);
    expect(env.DATABASE_URL).toBe(url);
    expect(env.JEB_DB_URL_REASON).toBeUndefined();
    expect(env.JEB_DB_URL_INGEST).toBeUndefined();
    expect(env.JEB_EVAL_DATABASE_URL).toBe("postgres://local_dev@127.0.0.1:5432/jeb_stage1_test");
  });

  it("this worker is connected to jeb_vitest, not jeb_stage1_test", async () => {
    expect(databaseName(process.env.DATABASE_URL ?? "")).toBe(suiteDatabaseName());
    const store = new Store(process.env.DATABASE_URL ?? "");
    try {
      const r = await store.pool.query<{ current_database: string }>("SELECT current_database()");
      expect(r.rows[0]?.current_database).toBe(databaseName(process.env.DATABASE_URL ?? ""));
      expect(r.rows[0]?.current_database).not.toBe("jeb_stage1_test");
    } finally {
      await store.close();
    }
  });
});

describe("knowledge test database URL", () => {
  it("uses the documented default and preserves custom disposable URLs", () => {
    expect(knowledgeTestDatabaseUrl({})).toBe("postgres://127.0.0.1:5432/jeb_knowledge_unit");
    const url = "postgresql://tester@db:5433/worker_1?sslmode=disable&application_name=tests";
    expect(
      knowledgeTestDatabaseUrl({
        DATABASE_URL: "postgres://db/worker_2",
        JEB_KNOWLEDGE_TEST_DATABASE_URL: `  ${url}  `,
      }),
    ).toBe(url);
  });

  it.each([
    "DATABASE_URL",
    "JEB_EVAL_DATABASE_URL",
    "JEB_SUITE_DATABASE_URL",
    "JEB_DATABASE_URL",
    "PUBCHI_RUNTIME_DATABASE_URL",
    "PUBCHI_MIGRATOR_DATABASE_URL",
  ])("refuses aliases of %s despite credentials, encoding and options", (key) => {
    const env = {
      [key]: "postgres://reader@localhost:5432/my_corpus?sslmode=disable",
      JEB_KNOWLEDGE_TEST_DATABASE_URL: "postgresql://other@[::1]/my%5fcorpus?application_name=test",
    };
    expect(() => knowledgeTestDatabaseUrl(env)).toThrow(/separate disposable database/);
  });

  it("keeps the original bot and role names after repeated pins with a separate eval URL", () => {
    const env: NodeJS.ProcessEnv = {
      DATABASE_URL: "postgres://bot:secret@localhost/bot_data",
      JEB_DB_URL_REASON: "postgres://reason:secret@localhost/reason_data",
      JEB_DB_URL_INGEST: "postgres://ingest:secret@localhost/ingest_data",
      JEB_DB_URL_PUBLISH: "postgres://publish:secret@localhost/publish_data",
      JEB_EVAL_DATABASE_URL: "postgres://localhost/corpus",
      JEB_SUITE_DATABASE_URL: "postgres://localhost/postgres",
      JEB_SUITE_DATABASE_SUFFIX: "worker_1",
    };
    pinSuiteDatabaseEnv(env);
    pinSuiteDatabaseEnv(env);
    expect(env.DATABASE_URL).toBe("postgres://localhost/jeb_vitest_worker_1");
    expect(JSON.stringify(env)).not.toContain("secret");
    for (const name of ["bot_data", "reason_data", "ingest_data", "publish_data", "corpus", "jeb_vitest_worker_1"]) {
      env.JEB_KNOWLEDGE_TEST_DATABASE_URL = `postgresql://other@127.0.0.1:5432/${name}`;
      expect(() => knowledgeTestDatabaseUrl(env)).toThrow(/separate disposable database/);
    }
  });

  it("checks the default against the original database too", () => {
    const env = {
      DATABASE_URL: "postgres://localhost/jeb_knowledge_unit",
      JEB_EVAL_DATABASE_URL: "postgres://localhost/eval_corpus",
    };
    pinSuiteDatabaseEnv(env);
    expect(() => knowledgeTestDatabaseUrl(env)).toThrow(/separate disposable database/);
  });

  it.each([
    "jeb",
    "jeb_stage1_test",
    "pubchi",
    "postgres",
    "template0",
    "template1",
    "jeb_eval",
    "jeb_vitest",
    "jeb_vitest_other",
  ])("refuses reserved database %s even without the corresponding environment variable", (name) => {
    expect(() =>
      knowledgeTestDatabaseUrl({
        JEB_KNOWLEDGE_TEST_DATABASE_URL: `postgres://localhost/${name}`,
      }),
    ).toThrow(/separate disposable database/);
  });

  it.each([
    "bad URL",
    "http://db/example",
    "postgres://db/",
    "postgres://db/a/b",
    "postgres://db/a?host=other",
    "postgres://db/a?dbname=other",
    "postgres://db/jeb%00extra",
    `postgres://db/${"a".repeat(64)}`,
  ])("fails closed on missing or ambiguous targets (%s)", (url) => {
    expect(() => knowledgeTestDatabaseUrl({ JEB_KNOWLEDGE_TEST_DATABASE_URL: url })).toThrow(
      /Cannot verify JEB_KNOWLEDGE_TEST_DATABASE_URL/,
    );
  });

  it("fails closed without exposing credentials from malformed protected URLs", () => {
    expect(() => knowledgeTestDatabaseUrl({ JEB_EVAL_DATABASE_URL: "postgres://user:secret@db:bad/db" })).toThrow(
      /^Cannot verify JEB_EVAL_DATABASE_URL[^:]*$/,
    );
  });
});

describe("databases of parallel workers", () => {
  const server = "postgres://tester:pw@db:5433";
  const worker = (id: string, env: NodeJS.ProcessEnv = {}) => ({
    JEB_SUITE_DATABASE_URL: `${server}/anything`,
    JEB_SUITE_DATABASE_SUFFIX: "abc",
    VITEST_POOL_ID: id,
    ...env,
  });

  it("gives each worker its own suite and knowledge database", () => {
    expect(suiteDatabaseUrl(worker("1"))).toBe(`${server}/jeb_vitest_abc_w1`);
    expect(suiteDatabaseUrl(worker("2"))).toBe(`${server}/jeb_vitest_abc_w2`);
    const knowledge = { JEB_KNOWLEDGE_TEST_DATABASE_URL: "postgres://kb/disposable?sslmode=disable" };
    expect(knowledgeWorkerDatabaseUrl(worker("2", knowledge))).toEqual({
      template: "postgres://kb/disposable?sslmode=disable",
      url: "postgres://kb/disposable_abc_w2?sslmode=disable",
    });
  });

  it("keeps knowledge tests on the suite server when no knowledge database is set", () => {
    expect(knowledgeWorkerDatabaseUrl(worker("1")).url).toBe(`${server}/jeb_knowledge_unit_abc_w1`);
  });

  it("does not rename a database twice", () => {
    const { url } = knowledgeWorkerDatabaseUrl(worker("1"));
    expect(knowledgeWorkerDatabaseUrl(worker("1", { JEB_KNOWLEDGE_TEST_DATABASE_URL: url })).url).toBe(url);
  });

  it("keeps an uppercase or hyphenated knowledge database name", () => {
    const env = worker("1", { JEB_KNOWLEDGE_TEST_DATABASE_URL: `${server}/My-Kb` });
    expect(databaseName(knowledgeWorkerDatabaseUrl(env).url)).toBe("My-Kb_abc_w1");
  });

  describe("before anything is dropped", () => {
    const template = process.env.DATABASE_URL ?? DEFAULT_SUITE_DATABASE_URL;
    const suffix = `p${Date.now().toString(36)}`;
    const url = (name: string) => rewriteDatabaseName(template, name);
    const env = (extra: NodeJS.ProcessEnv) => ({
      JEB_SUITE_DATABASE_URL: template,
      JEB_SUITE_DATABASE_SUFFIX: suffix,
      ...extra,
    });

    it.each<[string, string, (name: string) => NodeJS.ProcessEnv]>([
      [
        "the eval database",
        `kb_${suffix}_w1`,
        (n) => ({ JEB_KNOWLEDGE_TEST_DATABASE_URL: url("kb"), JEB_EVAL_DATABASE_URL: url(n) }),
      ],
      [
        "the eval database with no knowledge URL",
        `jeb_knowledge_unit_${suffix}_w2`,
        (n) => ({ JEB_EVAL_DATABASE_URL: url(n) }),
      ],
      ["a suite copy", `jeb_vitest_${suffix}_w1`, (n) => ({ JEB_EVAL_DATABASE_URL: url(n) })],
      ["the suite template", `jeb_vitest_${suffix}_template`, (n) => ({ PUBCHI_RUNTIME_DATABASE_URL: url(n) })],
      ["the knowledge source itself", `mine_${suffix}_w1`, (n) => ({ JEB_KNOWLEDGE_TEST_DATABASE_URL: url(n) })],
    ])("refuses a run that would drop %s", async (_, name, extra) => {
      const admin = new pg.Client({ connectionString: adminDatabaseUrl(template) });
      await admin.connect();
      try {
        await admin.query(`CREATE DATABASE ${name}`);
        await expect(createWorkerDatabases(2, env(extra(name)))).rejects.toThrow(`Tests would drop ${name}`);
        const found = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
        expect(found.rowCount).toBe(1);
      } finally {
        await admin.query(`DROP DATABASE IF EXISTS ${name}`);
        await admin.end();
      }
    });
  });

  it("admits one run at a time and the next one after it ends", async () => {
    const url = rewriteDatabaseName(
      process.env.DATABASE_URL ?? DEFAULT_SUITE_DATABASE_URL,
      `jeb_vitest_lock_${Date.now()}`,
    );
    const attempts = await Promise.allSettled([lockSuiteDatabase(url), lockSuiteDatabase(url)]);
    const held = attempts.filter((a) => a.status === "fulfilled");
    expect(held).toHaveLength(1);
    await expect(lockSuiteDatabase(url)).rejects.toThrow(/Another test run is using jeb_vitest_lock_/);
    await held[0].value();
    await (
      await lockSuiteDatabase(url)
    )();
  });

  it("closes the connection of the test run lock when the lock query fails", async () => {
    const url = rewriteDatabaseName(process.env.DATABASE_URL ?? DEFAULT_SUITE_DATABASE_URL, "jeb_vitest_lock_failed");
    const end = vi.spyOn(pg.Client.prototype, "end");
    const client = pg.Client.prototype as unknown as { query(sql: string): Promise<unknown> };
    vi.spyOn(client, "query").mockRejectedValueOnce(new Error("query failed"));
    try {
      await expect(lockSuiteDatabase(url)).rejects.toThrow("query failed");
      expect(end).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("still refuses to copy a protected database", () => {
    const env = worker("1", { JEB_KNOWLEDGE_TEST_DATABASE_URL: `${server}/jeb_eval` });
    expect(() => knowledgeWorkerDatabaseUrl(env)).toThrow(/separate disposable database/);
  });

  it("starts each file from the migrated schema and removes the copies", async () => {
    const template = process.env.DATABASE_URL ?? DEFAULT_SUITE_DATABASE_URL;
    const env = { JEB_SUITE_DATABASE_URL: template, JEB_SUITE_DATABASE_SUFFIX: `t${Date.now().toString(36)}` };
    const base = suiteDatabaseUrl(env);
    const admin = new pg.Client({ connectionString: adminDatabaseUrl(template) });
    await admin.connect();
    const copies = async () =>
      (
        await admin.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE $1 ORDER BY 1", [
          `%${env.JEB_SUITE_DATABASE_SUFFIX}\\_%`,
        ])
      ).rows.map((row) => row.datname);
    try {
      await admin.query(`CREATE DATABASE ${databaseName(base)}`);
      const setup = new pg.Client({ connectionString: base });
      await setup.connect();
      await setup.query("CREATE TABLE migrated (id int)");
      await setup.end();

      const remove = await createWorkerDatabases(2, env);
      const second = { ...env, VITEST_POOL_ID: "2" };
      const rows = async (sql: string) => {
        const copy = new pg.Client({ connectionString: suiteDatabaseUrl(second) });
        await copy.connect();
        try {
          return (await copy.query(sql)).rows;
        } finally {
          await copy.end();
        }
      };
      await resetWorkerDatabase(second);
      await rows("INSERT INTO migrated VALUES (1)");
      await resetWorkerDatabase(second);
      expect(await rows("SELECT * FROM migrated")).toEqual([]);
      await expect(resetWorkerDatabase(env)).rejects.toThrow(/only a test worker/);
      const reserved = { ...second, JEB_EVAL_DATABASE_URL: suiteDatabaseUrl(second) };
      await expect(resetWorkerDatabase(reserved)).rejects.toThrow(/refusing to reset/);
      // A direct call is refused for every configured name, and the database it names stays as it is.
      const oid = async () =>
        (await admin.query("SELECT oid FROM pg_database WHERE datname = $1", [databaseName(suiteDatabaseUrl(second))]))
          .rows;
      const before = await oid();
      for (const key of [
        "JEB_DB_URL_REASON",
        "JEB_DB_URL_INGEST",
        "JEB_DB_URL_PUBLISH",
        "JEB_DATABASE_URL",
        "JEB_KNOWLEDGE_TEST_DATABASE_URL",
      ]) {
        const collision = { ...second, [key]: suiteDatabaseUrl(second) };
        await expect(resetWorkerDatabase(collision), key).rejects.toThrow(/refusing to reset/);
      }
      // Without a path PostgreSQL uses the user name, and a parameter can name another database.
      const worker = databaseName(suiteDatabaseUrl(second));
      for (const unclear of [`postgres://${worker}@127.0.0.1:5432`, `postgres://127.0.0.1/other?dbname=${worker}`]) {
        const hidden = { ...second, JEB_KNOWLEDGE_TEST_DATABASE_URL: unclear };
        await expect(resetWorkerDatabase(hidden), unclear).rejects.toThrow(/JEB_KNOWLEDGE_TEST_DATABASE_URL/);
      }
      const recorded = {
        ...second,
        JEB_TEST_BOT_DATABASE_NAMES: JSON.stringify([databaseName(suiteDatabaseUrl(second))]),
      };
      await expect(resetWorkerDatabase(recorded)).rejects.toThrow(/refusing to reset/);
      expect(before).toHaveLength(1);
      expect(await oid()).toEqual(before);
      // The worker itself pins its environment again for every file and may still reset its copy.
      const pinned: NodeJS.ProcessEnv = { ...second };
      for (let file = 0; file < 2; file += 1) pinSuiteDatabaseEnv(pinned);
      await resetWorkerDatabase(pinned);
      expect(await oid()).not.toEqual(before);
      expect(await copies()).not.toEqual([]);
      await remove();
      expect(await copies()).toEqual([]);
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS ${databaseName(base)} WITH (FORCE)`);
      await admin.end();
    }
  });
});

describe("collision guard", () => {
  const dbName = `jeb_vitest_guard_${Date.now()}`;
  const created: string[] = [];

  afterAll(async () => {
    const admin = new pg.Client({
      connectionString: adminDatabaseUrl(process.env.DATABASE_URL ?? DEFAULT_SUITE_DATABASE_URL),
    });
    await admin.connect();
    try {
      for (const name of created) {
        await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      }
    } finally {
      await admin.end();
    }
  });

  it("fails loudly when another client is connected or owned tables have rows", async () => {
    const template = process.env.DATABASE_URL ?? DEFAULT_SUITE_DATABASE_URL;
    const url = rewriteDatabaseName(template, dbName);
    const admin = new pg.Client({ connectionString: adminDatabaseUrl(template) });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
      created.push(dbName);
    } finally {
      await admin.end();
    }
    const store = new Store(url);
    const holder = new pg.Client({ connectionString: url, application_name: "stray-reason" });
    try {
      await store.migrate();
      await holder.connect();
      await store.claim("pubky://guard/pub/pubky.app/posts/GUARD00000001", "a", "bot");
      await expect(assertSuiteDatabaseIdle(url, dbName)).rejects.toThrow(/Jeb test database collision/);
      await expect(assertSuiteDatabaseIdle(url, dbName)).rejects.toThrow(/stray-reason|not empty|other client/i);
    } finally {
      await holder.end().catch(() => undefined);
      await store.close();
    }
  });

  it("collisionError names the stray-bot cause", () => {
    const err = collisionError({
      database: SUITE_DATABASE_NAME,
      foreign: [{ pid: 9, application_name: "stray-reason", state: "idle" }],
      rows: [{ table: "handled_mentions", n: 1 }],
    });
    expect(err.message).toMatch(/jeb_vitest/);
    expect(err.message).toMatch(/--role reason/);
    expect(err.message).toMatch(/jeb_stage1_test/);
  });
});
