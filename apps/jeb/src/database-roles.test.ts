import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { adminDatabaseUrl, rewriteDatabaseName } from "../../../tests/helpers/suite-database.js";
import { reconcileCollections, retryPendingCollections } from "./collections-maintain.js";
import { Store } from "./db.js";
import { approveDraftToPublishRequest } from "./drafts/publish-request.js";
import { JEB_COLLECTION_RULES } from "./engine/collections/rules.js";
import { publicBotPk } from "./homeserver.js";
import { migrateJeb } from "./jeb-migrate.js";

// Run the real supervisor startup checks but never launch network workers.
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn<typeof spawn>(),
}));
vi.mock("./role-supervisor.js", () => ({
  superviseRoles(start: (watch: () => void) => void) {
    start(() => {});
    throw new Error("captured all roles");
  },
}));

afterEach(() => vi.unstubAllEnvs());

it.each(["PUBKY_BOT_SECRET_KEY_HEX", "PUBKY_BOT_SECRET_KEY_FILE", "PUBKY_BOT_MNEMONIC"])(
  "rejects %s before opening a migration connection",
  async (name) => {
    vi.stubEnv(name, "");
    await expect(migrateJeb()).rejects.toThrow(/key material/);
  },
);

async function verifyPublisherCollections(writer: Store, setup: pg.Client, bot: string) {
  vi.stubEnv("JEB_DISABLED", "0");
  vi.stubEnv("JEB_SWITCH_GLOBAL", "0");
  vi.stubEnv("JEB_SWITCH_COLLECTIONS", "0");
  // Exercise both INSERT and ON CONFLICT UPDATE at unpaused publisher startup.
  await setup.query("DELETE FROM collection_rules WHERE collection_key = 'pubky-explained'");
  expect((await reconcileCollections(writer)).created).toEqual(JEB_COLLECTION_RULES.map((rule) => rule.collection_key));
  await expect(writer.pool.query("DELETE FROM collection_rules")).rejects.toMatchObject({ code: "42501" });

  // A draft is created outside the publisher. Its loopback admin listener
  // approves it, then publication must persist the pending collection update.
  await setup.query("INSERT INTO drafts (format, body) VALUES ('pubky_explained', 'Example article')");
  const [draft] = await writer.listDrafts("draft");
  const approved = await approveDraftToPublishRequest(writer, { draftId: draft.id, decidedBy: "operator" });
  const row = await writer.claimPublish(bot, 3, 120_000, { collections: true });
  expect(row?.id).toBe(approved.publishRequestId);
  const uri = `pubky://${bot}/pub/pubky.app/posts/${approved.postId}`;
  expect(
    await writer.markPublishDone(row!.id, {
      attempt: row!.attempts,
      claimToken: row!.claim_token,
      replyUri: uri,
      standalone: {
        approvedBy: "operator",
        uri,
        postId: approved.postId,
        kind: "short",
        content: row!.content,
        categories: row!.categories,
        requestId: row!.id,
        mentionKey: row!.mention_key,
      },
    }),
  ).toBe(true);
  expect((await writer.getDraft(draft.id))?.status).toBe("published");
  expect(await retryPendingCollections(writer)).toEqual(["pubky-explained"]);
  expect(await writer.listCollectionItemUris("pubky-explained")).toEqual([uri]);
}

it("runs the keyless job as owner and completes a queue cycle with three restricted logins", async () => {
  const id = `jeb_roles_${randomBytes(6).toString("hex")}`;
  const [owner, ingest, reason, publish] = ["owner", "ingest", "reason", "publish"].map((suffix) => `${id}_${suffix}`);
  const password = randomBytes(16).toString("hex");
  const base = process.env.DATABASE_URL!;
  const url = (user: string) => {
    const connection = new URL(rewriteDatabaseName(base, id));
    connection.username = user;
    connection.password = password;
    return connection.toString();
  };
  const secret = "45".repeat(32);
  const bot = publicBotPk(secret);
  const admin = new pg.Client({ connectionString: adminDatabaseUrl(base) });
  const setup = new pg.Client({ connectionString: rewriteDatabaseName(base, id) });
  const roles: string[] = [];
  const inbox = new Store(url(ingest));
  const worker = new Store(url(reason));
  const writer = new Store(url(publish));
  const workers = [inbox, worker, writer];
  await admin.connect();
  try {
    for (const role of [owner, ingest, reason, publish]) {
      await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT PASSWORD '${password}'`);
      roles.push(role);
    }
    await admin.query(`CREATE DATABASE ${id} OWNER ${owner}`);
    try {
      await setup.connect();
      await setup.query(`REVOKE CONNECT, TEMP ON DATABASE ${id} FROM PUBLIC`);
      await setup.query("CREATE EXTENSION vector; CREATE EXTENSION pg_trgm");
      vi.stubEnv("JEB_SKIP_MIGRATIONS", "1");
      const probe = new Store(url(owner));
      try {
        await expect(probe.migrate()).rejects.toThrow(/jeb-migrate/);
        expect((await setup.query("SELECT to_regclass('public.migrations') AS ledger")).rows[0].ledger).toBeNull();
      } finally {
        await probe.close();
      }
      const migrate = (pk: string) =>
        execFileSync(process.execPath, ["apps/jeb/dist/jeb-main.js", "--role", "jeb-migrate"], {
          env: { DATABASE_URL: url(owner), JEB_BOT_PK: pk },
          stdio: "pipe",
        });
      migrate(bot);
      expect(() => migrate("y".repeat(52))).toThrow(/different bot/);
      // An unknown ID must block even a pending migration with a lower ID.
      await setup.query(`
        DELETE FROM public.migrations WHERE id = 125;
        DROP TABLE public.debug_state;
        DROP VIEW public.scout_switch;
        INSERT INTO public.migrations (id, filename) VALUES (999, '999_other_branch.sql');
      `);
      const ledger = async () => (await setup.query("SELECT * FROM public.migrations ORDER BY id")).rows;
      const before = await ledger();
      expect(() => migrate(bot)).toThrow(/unknown Jeb migration 999/i);
      expect(await ledger()).toEqual(before);
      expect((await setup.query("SELECT to_regclass('public.debug_state') AS debug")).rows[0].debug).toBeNull();
      await setup.query("DELETE FROM public.migrations WHERE id = 999");
      migrate(bot);
      const connection = new URL(url(owner));
      const grant = (publisher = publish) =>
        execFileSync(
          "psql",
          [
            "-X",
            "-d",
            id,
            "-h",
            connection.hostname,
            "-p",
            connection.port || "5432",
            "-U",
            owner,
            "-v",
            `ingest_role=${ingest}`,
            "-v",
            `reason_role=${reason}`,
            "-v",
            `publish_role=${publisher}`,
            "-f",
            "ops/sql/bootstrap-jeb-runtime.sql",
          ],
          { env: { PATH: process.env.PATH, PGPASSWORD: password }, stdio: "pipe" },
        );
      expect(() => grant(reason)).toThrow(/distinct/);
      grant();
      grant();

      await setup.query("UPDATE public.migrations SET filename = 'unexpected.sql' WHERE id = 119");
      await expect(inbox.migrate()).rejects.toThrow(/jeb-migrate/);
      await setup.query("DELETE FROM public.migrations WHERE id = 119");
      await expect(inbox.migrate()).rejects.toThrow(/jeb-migrate/);
      await setup.query("INSERT INTO public.migrations (id, filename) VALUES (119, '119_publish_recovery.sql')");
      for (const store of workers) {
        await store.migrate();
        await store.switchOn("global");
        await store.personaSwitchOn("jeb", "ingest");
        await expect(store.pool.query("CREATE TABLE public.denied (n int)")).rejects.toMatchObject({ code: "42501" });
        await expect(store.pool.query("CREATE TEMP TABLE denied (n int)")).rejects.toMatchObject({ code: "42501" });
        await expect(store.pool.query("ALTER TABLE handled_mentions ADD COLUMN denied int")).rejects.toMatchObject({
          code: "42501",
        });
        await expect(store.pool.query("DELETE FROM migrations")).rejects.toMatchObject({ code: "42501" });
        await expect(store.pool.query("UPDATE personas SET enabled = false")).rejects.toMatchObject({ code: "42501" });
      }
      vi.stubEnv("PUBKY_BOT_SECRET_KEY_HEX", secret);
      vi.stubEnv("JEB_BOT_PK", bot);
      vi.stubEnv("JEB_NEXUS_URL", "http://127.0.0.1:9999");
      vi.stubEnv("DATABASE_URL", url(reason));
      vi.stubEnv("JEB_DB_URL_INGEST", url(ingest));
      vi.stubEnv("JEB_DB_URL_REASON", url(reason));
      vi.stubEnv("JEB_DB_URL_PUBLISH", url(publish));
      await expect(import("./jeb-main.js")).rejects.toThrow("captured all roles");
      const calls = vi.mocked(spawn).mock.calls;
      expect(calls).toHaveLength(3);
      for (const [index, login] of [ingest, reason, publish].entries()) {
        const child = calls[index][2].env!;
        expect(child.DATABASE_URL).toBe(url(login));
        expect(child.JEB_SKIP_MIGRATIONS).toBe("1");
        expect(child.PUBKY_BOT_SECRET_KEY_HEX).toBe(login === publish ? secret : undefined);
      }
      await writer.assertPublisherIdentity(bot);
      const key = "db-roles-mention";
      const nexus = "http://127.0.0.1:9999";
      await inbox.getCursor(bot, nexus);
      await inbox.listMaintenanceWindows(bot, nexus);
      expect(await inbox.claim(key, "alice", bot)).toBe("claimed");
      expect(await inbox.enqueueWork(key, "alice", "mention", { mentionKey: key })).toBe(true);
      await inbox.setCursor(bot, nexus, 1000, true);
      expect(await inbox.hasActiveWork(key, 500)).toBe(true);
      expect(await inbox.hasActivePublish(key)).toBe(false);
      await expect(inbox.claimWork()).rejects.toMatchObject({ code: "42501" });
      const job = await worker.claimWork("jeb");
      expect(job?.mention_key).toBe(key);
      await worker.mark(key, "processing", { rootUri: key });
      const ancestors = [{ uri: "test", createdAt: 1 }];
      await worker.setDebugAncestors(ancestors);
      expect(await worker.getDebugAncestors()).toEqual(ancestors);
      const evidenceId = await worker.insertEvidence({
        mentionKey: key,
        intent: "answer",
        toolTrace: [],
        sources: [],
        model: null,
        tokens: null,
        latencyMs: null,
      });
      const request = { mentionKey: key, parentUri: key, content: "test", evidenceId };
      await expect(inbox.insertPublishRequest(request)).rejects.toMatchObject({ code: "42501" });
      expect(await worker.insertPublishRequest(request)).toBe(true);
      await expect(worker.pool.query("UPDATE publish_requests SET approved_by = 'operator'")).rejects.toMatchObject({
        code: "42501",
      });
      await expect(
        worker.pool.query("INSERT INTO publish_requests (status) VALUES ('published')"),
      ).rejects.toMatchObject({ code: "42501" });
      await worker.finishWork(job!.id, "done");
      await expect(worker.claimPublish(bot, 3)).rejects.toMatchObject({ code: "42501" });
      await expect(writer.claimWork()).rejects.toMatchObject({ code: "42501" });
      await expect(writer.setDebugAncestors([])).rejects.toMatchObject({ code: "42501" });
      const row = await writer.claimPublish(bot, 3);
      expect(row?.mention_key).toBe(key);
      await writer.markPublishSendStarted(row!.id, row!.attempts, row!.claim_token);
      expect(
        await writer.markPublishDone(row!.id, {
          attempt: row!.attempts,
          claimToken: row!.claim_token,
          replyUri: "test-reply",
        }),
      ).toBe(true);
      await writer.mergeEvidencePhaseMs(evidenceId, { publish: 1 });
      expect((await inbox.get(key))?.status).toBe("published");
      expect(await writer.claimPendingArtifactTag(bot, 3)).toBeNull();
      await verifyPublisherCollections(writer, setup, bot);
      await worker.tripScoutSwitch();
      expect(await inbox.switchOn("scout")).toBe(true);
      await writer.setSwitch("scout", false);
      expect(await inbox.switchOn("scout")).toBe(false);
      await worker.tripScoutSwitch();
      expect(await inbox.switchOn("scout")).toBe(true);
      await expect(worker.setSwitch("replies", false)).rejects.toMatchObject({ code: "42501" });
      await expect(
        worker.pool.query("INSERT INTO public.scout_switch (name, on_flag) VALUES ('replies', FALSE)"),
      ).rejects.toMatchObject({ code: "44000" });
      await writer.setSwitch("global", true);
      expect(await inbox.switchOn("consumption")).toBe(true);
    } finally {
      await Promise.all(workers.map((store) => store.close()));
      await setup.end();
      await admin.query(`DROP DATABASE ${id}`);
    }
  } finally {
    for (const role of roles) await admin.query(`DROP ROLE ${role}`);
    await admin.end();
  }
}, 30_000);
