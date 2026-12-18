import pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { createProbePersona, deleteProbePersona } from "../../../tests/helpers/probe-persona.js";
import { adminDatabaseUrl, rewriteDatabaseName } from "../../../tests/helpers/suite-database.js";
import type { Config } from "./config.js";
import type { Transport } from "./homeserver.js";
import { JEB_PUBKY } from "./weekly/types.js";

// Stop before spawning real workers or calling process.exit.
vi.mock("./role-supervisor.js", () => ({
  superviseRoles: vi.fn<() => never>(() => {
    throw new Error("reached supervisor");
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

it.each([
  ["0", "0", false],
  ["1", "0", false],
  ["0", "1", false],
  ["1", "1", true],
] as const)(
  "checks the registered signer before migrations and worker startup (disabled=%s, global=%s)",
  async (disabled, global, rehearsal) => {
    vi.stubEnv("PUBKY_BOT_SECRET_KEY_HEX", "45".repeat(32));
    vi.stubEnv("JEB_BOT_PK", undefined);
    vi.stubEnv("JEB_DISABLED", disabled);
    vi.stubEnv("JEB_SWITCH_GLOBAL", global);
    vi.stubEnv("JEB_NEXUS_URL", "http://127.0.0.1:9999");
    const { Store } = await import("./db.js");
    const { DatabaseMigrator } = await import("./infrastructure/database/migrator.js");
    const ddl = vi.spyOn(DatabaseMigrator.prototype, "createMigrationsTable");
    const close = vi.spyOn(Store.prototype, "close");
    const { superviseRoles } = await import("./role-supervisor.js");
    vi.mocked(superviseRoles).mockClear();
    await expect(import("./jeb-main.js")).rejects.toThrow(rehearsal ? /reached supervisor/ : /different bot/);
    expect(ddl).toHaveBeenCalledTimes(rehearsal ? 1 : 0);
    expect(superviseRoles).toHaveBeenCalledTimes(rehearsal ? 1 : 0);
    expect(close).toHaveBeenCalledTimes(1);
  },
);

it("rejects a mismatched standalone publisher before any transport call", async () => {
  const { runPublish } = await import("./publish.js");
  const { Store } = await import("./db.js");
  const { DatabaseMigrator } = await import("./infrastructure/database/migrator.js");
  const ddl = vi.spyOn(DatabaseMigrator.prototype, "createMigrationsTable");
  const close = vi.spyOn(Store.prototype, "close");
  const writerEpoch = vi.fn<NonNullable<Transport["writerEpoch"]>>();
  const cfg = { databaseUrl: process.env.DATABASE_URL, appUrl: "https://pubky.app" } as Config;
  const transport = { botPk: "y".repeat(52), writerEpoch } as unknown as Transport;
  await expect(runPublish(cfg, { transport })).rejects.toThrow(/different bot/);
  expect(ddl).not.toHaveBeenCalled();
  expect(writerEpoch).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
});

it("rejects a mismatched publisher on the migration lock connection before DDL", async () => {
  vi.stubEnv("JEB_SKIP_MIGRATIONS", "0");
  const { Store } = await import("./db.js");
  const store = new Store(process.env.DATABASE_URL!, "y".repeat(52));
  // A second checkout while holding the lock would otherwise wait forever.
  store.pool.options.max = 1;
  store.pool.options.connectionTimeoutMillis = 2_000;
  try {
    await expect(store.migrate()).rejects.toThrow(/different bot/);
    expect(store.pool.idleCount).toBe(1);
  } finally {
    await store.close();
  }
});

it("refuses a missing identity even on a fully paused rehearsal", async () => {
  vi.stubEnv("JEB_DISABLED", "1");
  vi.stubEnv("JEB_SWITCH_GLOBAL", "1");
  const { Store } = await import("./db.js");
  const store = new Store(process.env.DATABASE_URL!);
  try {
    vi.spyOn(store.pool, "query").mockResolvedValueOnce({ rows: [] } as never);
    await expect(store.assertPublisherIdentity(JEB_PUBKY)).rejects.toThrow(/missing/);
  } finally {
    await store.close();
  }
});

it("requires the registered publisher even when migrations are skipped", async () => {
  const { Store } = await import("./db.js");
  const store = new Store(process.env.DATABASE_URL!);
  try {
    vi.stubEnv("JEB_SKIP_MIGRATIONS", "1");
    await store.migrate(JEB_PUBKY);
    await expect(store.assertPublisherIdentity(JEB_PUBKY)).resolves.toBeUndefined();
    await expect(store.assertPublisherIdentity("y".repeat(52))).rejects.toThrow(/different bot/);
  } finally {
    await store.close();
  }
});

const postUri = `pubky://${"b".repeat(52)}/pub/pubky.app/posts/003641VSSK0KG`;

it.each(["0", "1"])("never lets a rehearsal key revoke a tag (skip migrations=%s)", async (skip) => {
  vi.stubEnv("JEB_DISABLED", "1");
  vi.stubEnv("JEB_SWITCH_GLOBAL", "1");
  vi.stubEnv("JEB_SKIP_MIGRATIONS", skip);
  const { DatabaseMigrator } = await import("./infrastructure/database/migrator.js");
  const ddl = vi.spyOn(DatabaseMigrator.prototype, "createMigrationsTable");
  const homeserver = await import("./homeserver.js");
  const open = vi.spyOn(homeserver, "openTransport").mockRejectedValue(new Error("unexpected sign-in"));
  const { runTagsCli } = await import("./tags.js");
  const cfg = { secretKeyHex: "45".repeat(32), databaseUrl: process.env.DATABASE_URL } as Config;
  await expect(runTagsCli(cfg, ["--role", "tags", "revoke", postUri, "debate", "--by", "op"])).rejects.toThrow(
    /different bot/,
  );
  expect(ddl).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it.each([undefined, JEB_PUBKY])(
  "isolates tag approvals and historical deletion targets (operator key=%s)",
  async (operatorBotPk) => {
    const { Store } = await import("./db.js");
    const { revokePostTag } = await import("./publish.js");
    const store = new Store(process.env.DATABASE_URL!, operatorBotPk);
    const other = await createProbePersona(store.pool, "revoke-probe");
    const label = "debate";
    const alias = postUri.replace("/pub/pubky.app/", "/pub/social/v1/");
    const deleteJson = vi.fn<NonNullable<Transport["deleteJson"]>>().mockResolvedValue(undefined);
    const transport = { botPk: JEB_PUBKY, deleteJson } as unknown as Transport;
    const opts = { postUri, label, approvedBy: "op" };
    try {
      await store.pool.query(
        `INSERT INTO artifact_tags (post_uri, label, approved_by, status, persona_id, persona_version, persona_manifest_hash, target_bot_pk)
       VALUES ($1,$2,'op','published',$3,$4,$5,$6)`,
        [alias, label, other.id, other.version, other.manifestHash, other.botPk],
      );
      await expect(store.getArtifactTag(postUri, label)).resolves.toBeNull();
      await expect(revokePostTag(store, transport, opts)).rejects.toThrow(/no artifact tag approval/);
      expect(deleteJson).not.toHaveBeenCalled();
      const updated = await store.pool.query(
        "UPDATE artifact_tags SET status = 'superseded' WHERE post_uri = $1 AND target_bot_pk = $2 AND status = 'published'",
        [alias, other.botPk],
      );
      expect(updated.rowCount).toBe(1);
      await store.insertArtifactTag(opts);
      expect((await store.getArtifactTag(postUri, label))?.source_uris).toEqual([postUri]);
      await revokePostTag(store, transport, opts);
      expect(deleteJson).toHaveBeenCalledTimes(1);
    } finally {
      await store.pool.query("DELETE FROM artifact_tags WHERE post_key = $1 AND label = $2", [postUri, label]);
      await deleteProbePersona(store.pool, other.id);
      await store.close();
    }
  },
);

it("validates a revoke command before deriving its signer or migrating", async () => {
  const { Store } = await import("./db.js");
  const homeserver = await import("./homeserver.js");
  const derive = vi.spyOn(homeserver, "assertSigningKeyMatchesBotPk");
  const migrate = vi.spyOn(Store.prototype, "migrate").mockRejectedValue(new Error("unexpected migration"));
  const { runTagsCli } = await import("./tags.js");
  const revoke = (...args: string[]) => runTagsCli({} as Config, ["--role", "tags", "revoke", ...args]);
  await expect(revoke(postUri, "debate")).resolves.toMatchObject({ ok: false });
  await expect(revoke(postUri, "debate", "--by", "op", "extra")).resolves.toMatchObject({ ok: false });
  await expect(revoke(postUri, "debate", "--by", "   ")).resolves.toMatchObject({ ok: false });
  await expect(revoke("bad-uri", "debate", "--by", "op")).rejects.toThrow(/canonical post URI/);
  await expect(revoke(postUri, "Not valid", "--by", "op")).rejects.toThrow(/invalid tag label/);
  expect(derive).not.toHaveBeenCalled();
  expect(migrate).not.toHaveBeenCalled();
});

it("keeps a previously approved tag visible to its verified signer after the persona is disabled", async () => {
  const { Store } = await import("./db.js");
  // Isolate both the persona switch and the claim from other suites' queued tags.
  const name = `jeb_vitest_tag_owner_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminDatabaseUrl(process.env.DATABASE_URL!) });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    const store = new Store(rewriteDatabaseName(process.env.DATABASE_URL!, name));
    const label = "revoke-test";
    try {
      await store.migrate(JEB_PUBKY);
      await store.assertPublisherIdentity(JEB_PUBKY);
      await store.insertArtifactTag({ postUri, label, approvedBy: "op" });
      await store.pool.query("UPDATE public.personas SET enabled = FALSE WHERE id = 'jeb'");
      const claim = await store.claimPendingArtifactTag(JEB_PUBKY, 3);
      expect(claim).toMatchObject({ post_uri: postUri, label });
      expect((await store.getArtifactTag(postUri, label))?.id).toBe(claim?.id);
      await store.withArtifactTag(postUri, label, async (tag) => {
        expect(tag?.id).toBe(claim?.id);
        await tag?.markPublished("test-tag-uri", claim?.claim_token);
      });
      expect((await store.getArtifactTag(postUri, label))?.status).toBe("published");
    } finally {
      await store.close();
      await admin.query(`DROP DATABASE ${name}`);
    }
  } finally {
    await admin.end();
  }
});
