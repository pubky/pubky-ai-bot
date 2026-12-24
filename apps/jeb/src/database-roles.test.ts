import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { MAX_OPEN_TAGS, TAG_MAX_HYPHEN_WORDS, TAG_STYLE_MAX_CHARS } from "@pubky/bot-kit/tags/policy";
import { afterEach, expect, it, vi } from "vitest";
import { adminDatabaseUrl, findPgBinary, rewriteDatabaseName } from "../../../tests/helpers/suite-database.js";
import type { Nexus } from "./nexus.js";
import { closeServer } from "./health.js";
import { startScoutStub } from "./scout/stub.js";
import { reconcileCollections, retryPendingCollections } from "./collections-maintain.js";
import { Store } from "./db.js";
import { approveDraftToPublishRequest } from "./drafts/publish-request.js";
import { JEB_COLLECTION_RULES } from "./engine/collections/rules.js";
import { publicBotPk, type Transport } from "./homeserver.js";
import { migrateJeb } from "./jeb-migrate.js";
import { applyArtifactTagOne } from "./engine/publish/publisher.js";
import { storePublishHooks } from "./publish.js";
import { enqueueAnsweredArtifactTags } from "./tags-propose.js";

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

// Restore into a fresh database so the source grants cannot mask missing
// privileges. Apply only the split-role bootstrap, without an owner restart.
async function verifyRestore(
  admin: pg.Client,
  id: string,
  owner: string,
  url: (role: string) => string,
  ingest: string,
  reason: string,
  publish: string,
  major: number,
  grant: (publisher: string, db: string) => void,
  finish: (db: string) => void,
) {
  const restored = `${id}_restored`;
  const dir = mkdtempSync(join(tmpdir(), "jeb-roles-"));
  const dump = join(dir, "jeb.dump");
  const restoredUrl = (role: string) => rewriteDatabaseName(url(role), restored);
  const [reader, worker, writer] = [ingest, reason, publish].map((role) => new Store(restoredUrl(role)));
  try {
    execFileSync(findPgBinary("pg_dump", major), ["-Fc", "-f", dump, url(owner)], { stdio: "pipe" });
    await admin.query(`CREATE DATABASE ${restored} OWNER ${owner}`);
    await admin.query(`REVOKE CONNECT, TEMP ON DATABASE ${restored} FROM PUBLIC`);
    const db = new pg.Client({ connectionString: rewriteDatabaseName(process.env.DATABASE_URL!, restored) });
    await db.connect();
    try {
      await db.query("CREATE EXTENSION vector; CREATE EXTENSION pg_trgm");
    } finally {
      await db.end();
    }
    execFileSync(
      findPgBinary("pg_restore", major),
      ["--no-owner", "--no-acl", "--no-comments", "--exit-on-error", "-d", restoredUrl(owner), dump],
      { stdio: "pipe" },
    );
    grant(publish, restored);
    for (const store of [reader, worker, writer]) await store.migrate();
    await reader.listMaintenanceWindows("bot", "http://nexus.invalid");
    expect(await reader.claim("restore", "alice", "bot")).toBe("claimed");
    await worker.tripScoutSwitch();
    expect(await writer.switchOn("scout")).toBe(true);
    await writer.setSwitch("scout", false);
    await expect(reader.tripScoutSwitch()).rejects.toMatchObject({ code: "42501" });
    finish(restored);
  } finally {
    await Promise.all([reader.close(), worker.close(), writer.close()]);
    await admin.query(`DROP DATABASE IF EXISTS ${restored}`);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function verifyInteractionTags(inbox: Store, worker: Store, writer: Store, bot: string, key: string) {
  const source = key.replace("/pubky.app/", "/social/v1/");
  const tag = { targetUri: key, sourceMentionUri: source, labels: ["homeserver"] };
  await enqueueAnsweredArtifactTags(worker, tag);
  const row = await writer.claimPendingArtifactTag(bot, 3);
  expect(row).toMatchObject({ post_uri: key, label: "homeserver", approved_by: `jeb-interaction:${source}` });
  const transport = {
    botPk: bot,
    putJson: vi.fn<Transport["putJson"]>().mockResolvedValue(undefined),
    putBytes: vi.fn<Transport["putBytes"]>(),
    getJson: vi.fn<Transport["getJson"]>(),
    deleteJson: vi.fn<Transport["deleteJson"]>(),
    listPosts: vi.fn<Transport["listPosts"]>(),
    reauth: vi.fn<Transport["reauth"]>(),
  };
  await applyArtifactTagOne(writer, transport, { disabledEnv: false }, row!, storePublishHooks(writer));
  expect(transport.putJson).toHaveBeenCalledTimes(1);
  expect(await writer.listArtifactTags()).toMatchObject([{ status: "published" }]);

  await expect(
    worker.pool.query("INSERT INTO artifact_tags (post_uri, label, approved_by) VALUES ($1, 'news', 'operator')", [
      key,
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(worker.insertArtifactTag({ postUri: key, label: "news", approvedBy: "operator" })).rejects.toMatchObject(
    {
      code: "42501",
    },
  );
  for (const other of [inbox, writer]) {
    await expect(enqueueAnsweredArtifactTags(other, tag)).rejects.toMatchObject({ code: "42501" });
  }

  // A real reply is not authority to sign tags on unrelated posts.
  const unrelated = key.slice(0, -1) + "G";
  await enqueueAnsweredArtifactTags(worker, { ...tag, targetUri: unrelated });
  const replay = await writer.claimPendingArtifactTag(bot, 3);
  expect(replay?.post_uri).toBe(unrelated);
  const post = vi.fn<Nexus["post"]>().mockResolvedValue({
    details: {
      uri: key,
      content: "No references",
      author: key.split("/")[2]!,
      id: key.slice(-13),
      kind: "short",
      indexed_at: 0,
    },
  });
  await applyArtifactTagOne(writer, transport, { disabledEnv: false }, replay!, storePublishHooks(writer, { post }));
  expect(post).toHaveBeenCalledWith(key, { strict: true });
  expect(await writer.getArtifactTag(unrelated, "homeserver")).toMatchObject({ status: "failed" });
  expect(transport.putJson).toHaveBeenCalledTimes(1);

  // A weekly worker can insert an already-handled record. That record is
  // deliberately insufficient, even when the URI looks like Jeb's reply.
  const forged = key.slice(0, -1) + "J";
  const fakeReply = `pubky://${bot}/pub/pubky.app/posts/00363DRJZP1EM`;
  await worker.pool.query(
    "INSERT INTO handled_mentions (mention_key,status,author,bot_id,reply_uri) VALUES ($1,'published','alice',$2,$3)",
    [forged, bot, fakeReply],
  );
  await enqueueAnsweredArtifactTags(worker, { ...tag, targetUri: forged, sourceMentionUri: forged });
  const pending = await writer.claimPendingArtifactTag(bot, 3);
  expect(pending?.post_uri).toBe(forged);
  await applyArtifactTagOne(writer, transport, { disabledEnv: false }, pending!, storePublishHooks(writer));
  expect(await writer.getArtifactTag(forged, "homeserver")).toMatchObject({ status: "retry" });
  expect(transport.putJson).toHaveBeenCalledTimes(1);
  await expect(worker.pool.query("UPDATE handled_mentions SET reply_uri = $1", [fakeReply])).rejects.toMatchObject({
    code: "42501",
  });
  await expect(
    worker.pool.query("UPDATE publish_requests SET confirmed_reply_uri = $1", [fakeReply]),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    worker.pool.query("INSERT INTO publish_requests (confirmed_reply_uri) VALUES ($1)", [fakeReply]),
  ).rejects.toMatchObject({ code: "42501" });

  // Concurrent approvals for either spelling share the same per-post limit.
  await Promise.all(
    ["one", "two", "three", "four", "five", "six"].map((label, i) =>
      enqueueAnsweredArtifactTags(worker, { ...tag, targetUri: i % 2 ? key : source, labels: [label] }),
    ),
  );
  expect((await writer.listArtifactTags()).filter((t) => [key, source].includes(t.post_uri))).toHaveLength(
    MAX_OPEN_TAGS,
  );

  // Direct SQL from the reason login gets the publisher's label rules, and a
  // padded legacy URI is stored the way the publisher will hash it.
  const plain = key.slice(0, -1) + "H";
  const enqueue = async (target: string, label: string, mention = target) =>
    (
      await worker.pool.query<{ inserted: boolean }>("SELECT public.enqueue_interaction_tag($1, $2, $3) AS inserted", [
        target,
        label,
        mention,
      ])
    ).rows[0]?.inserted;
  const widest = "a".repeat(TAG_STYLE_MAX_CHARS);
  const words = (count: number) => Array.from({ length: count }, () => "a").join("-");
  for (const label of ["", "News", "new s", "news\n", "a--b", "-a", "a-", "\u00fcber", widest + "a"]) {
    expect(await enqueue(plain, label), JSON.stringify(label)).toBe(false);
  }
  expect(await enqueue(plain, words(TAG_MAX_HYPHEN_WORDS + 1))).toBe(false);
  expect(await enqueue(`\t${plain} `, widest, `\u00a0${plain}\n`)).toBe(true);
  expect(await enqueue(plain, words(TAG_MAX_HYPHEN_WORDS))).toBe(true);
  const stored = await writer.pool.query(
    "SELECT post_uri, label, approved_by FROM artifact_tags WHERE post_key = $1 ORDER BY id",
    [plain],
  );
  expect(stored.rows).toEqual(
    [widest, words(TAG_MAX_HYPHEN_WORDS)].map((label) => ({
      post_uri: plain,
      label,
      approved_by: `jeb-interaction:${plain}`,
    })),
  );
}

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

// Allow for cold CI runners running real migration, restore and worker processes.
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
        DELETE FROM public.migrations WHERE id >= 125;
        DROP TABLE public.debug_state;
        DROP VIEW IF EXISTS public.scout_switch;
        DROP FUNCTION IF EXISTS public.trip_scout_switch();
        DROP FUNCTION IF EXISTS public.enqueue_interaction_tag(text,text,text);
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
      const asOwner = (file: string, database: string, ...variables: string[]) =>
        execFileSync(
          "psql",
          [
            "-X",
            "-d",
            database,
            "-h",
            connection.hostname,
            "-p",
            connection.port || "5432",
            "-U",
            owner,
            "-v",
            "ON_ERROR_STOP=1",
            ...variables.flatMap((variable) => ["-v", variable]),
            "-f",
            file,
          ],
          { env: { PATH: process.env.PATH, PGPASSWORD: password }, stdio: "pipe" },
        );
      const grant = (publisher = publish, database = id) =>
        asOwner(
          "ops/sql/bootstrap-jeb-runtime.sql",
          database,
          `ingest_role=${ingest}`,
          `reason_role=${reason}`,
          `publish_role=${publisher}`,
        );
      expect(() => grant(reason)).toThrow(/distinct/);
      // A restore with --no-acl needs the worker grants even when the
      // operator's own checks and the two PUBLIC read grants already pass.
      const split = {
        JEB_DB_URL_INGEST: url(ingest),
        JEB_DB_URL_REASON: url(reason),
        JEB_DB_URL_PUBLISH: url(publish),
      };
      const preflight = (overrides: Record<string, string>, expected: number) => {
        const result = spawnSync("bash", ["scripts/ops/preflight-handoff.sh", "--jeb-only", "--db-only"], {
          env: { PATH: process.env.PATH, JEB_DATABASE_URL: url(owner), ...overrides },
          encoding: "utf8",
        });
        const output = result.stdout + result.stderr;
        expect(output.includes(password) || output.includes("postgres://")).toBe(false);
        expect(result.status, output).toBe(expected);
        return output;
      };
      preflight({}, 0);
      const missingGrants = preflight(split, 1);
      for (const role of ["ingest", "reason", "publish"]) {
        expect(missingGrants).toContain(`FAIL  jeb ${role} runtime login`);
      }
      grant();
      grant();
      const {
        rows: [{ major }],
      } = await setup.query<{ major: number }>("SELECT current_setting('server_version_num')::int / 10000 AS major");
      const passes = (output: string) => {
        for (const role of ["ingest", "reason", "publish"]) {
          expect(output).toContain(`PASS  jeb ${role} runtime login and grants`);
        }
      };
      const restoredUrls = (db: string) =>
        Object.fromEntries(
          Object.entries({ JEB_DATABASE_URL: url(owner), ...split }).map(([name, value]) => [
            name,
            rewriteDatabaseName(value, db),
          ]),
        );
      await verifyRestore(
        admin,
        id,
        owner,
        url,
        ingest,
        reason,
        publish,
        major,
        (publisher, db) => {
          grant(publisher, db);
          // The same logins also have grants in the restored database.
          preflight(split, 0);
          // The workers pass on the restored database itself. Only the two
          // PUBLIC reads from bootstrap-jeb-grants.sql are still missing.
          const restored = preflight(restoredUrls(db), 1);
          passes(restored);
          expect(restored.match(/^FAIL.*$/gm)).toEqual(
            ["maintenance_windows", "publisher_history_cutover"].map(
              (table) => `FAIL  jeb table ${table} PUBLIC SELECT (privilege_missing)`,
            ),
          );
        },
        (db) => {
          asOwner("ops/sql/bootstrap-jeb-grants.sql", db);
          passes(preflight(restoredUrls(db), 0));
        },
      );

      // Re-provision logins with stale privileges, including grants at column level.
      await setup.query(`
        REVOKE EXECUTE ON FUNCTION public.persona_default_bot_pk() FROM PUBLIC;
        GRANT INSERT, UPDATE ON public.switches TO ${reason};
        GRANT SELECT ON public.switches TO ${reason} WITH GRANT OPTION;
        GRANT UPDATE (status) ON public.publish_requests TO ${ingest};
        GRANT USAGE ON public.artifact_tags_id_seq TO ${reason};
        GRANT EXECUTE ON FUNCTION public.trip_scout_switch() TO ${ingest};
        ${major >= 17 ? "GRANT MAINTAIN ON public.work_queue TO " + ingest : ""}`);
      grant();
      await expect(worker.setSwitch("global", true)).rejects.toMatchObject({ code: "42501" });
      await expect(inbox.tripScoutSwitch()).rejects.toMatchObject({ code: "42501" });
      await expect(worker.pool.query("SELECT nextval('public.artifact_tags_id_seq')")).rejects.toMatchObject({
        code: "42501",
      });
      passes(preflight(split, 0));
      // Both SQL files list granted columns by hand, so a new column on one of
      // these tables is denied to every worker with a column grant (42501).
      // When a count changes, first decide who reads and writes the column in
      // bootstrap-jeb-runtime.sql and preflight-jeb-runtime.sql.
      const { rows: granted } = await setup.query<{ name: string; columns: number }>(
        `SELECT c.relname::text AS name, count(*)::int AS columns
         FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         WHERE c.relnamespace = 'public'::regnamespace
           AND EXISTS (SELECT FROM pg_attribute g CROSS JOIN aclexplode(g.attacl) WHERE g.attrelid = c.oid)
         GROUP BY c.relname`,
      );
      expect(Object.fromEntries(granted.map(({ name, columns }) => [name, columns]))).toEqual({
        artifact_tags: 18,
        collection_rules: 7,
        evidence: 19,
        feedback_items: 11,
        handled_mentions: 18,
        kill_switch: 2,
        migrations: 3,
        publish_requests: 32,
        switches: 3,
        work_queue: 13,
      });
      // The shell and the connection checks are exercised above and below.
      // For each ACL variant run just the production SQL as all three real
      // logins, without repeating the operator's full handoff preflight.
      const verifyWorkerGrants = async (expected: "ok" | "privilege_excessive") => {
        const results = await Promise.all(
          Object.entries({ ingest, reason, publish }).map(async ([role, login]) => {
            const { stdout } = await promisify(execFile)(
              "psql",
              ["-XwAtq", "-v", "ON_ERROR_STOP=1", "-v", `worker=${role}`, "-f", "ops/sql/preflight-jeb-runtime.sql"],
              {
                env: {
                  PATH: process.env.PATH,
                  PGHOST: connection.hostname,
                  PGPORT: connection.port || "5432",
                  PGDATABASE: id,
                  PGUSER: login,
                  PGPASSWORD: password,
                },
                timeout: 10_000,
              },
            );
            return [role, stdout.trim()];
          }),
        );
        expect(Object.fromEntries(results)).toEqual({ ingest: expected, reason: expected, publish: expected });
      };
      // PUBLIC must not duplicate even a read granted directly to every login.
      for (const read of ["SELECT ON public.switches", "SELECT (id, filename) ON public.migrations"]) {
        await setup.query(`GRANT ${read} TO PUBLIC`);
        await verifyWorkerGrants("privilege_excessive");
        await setup.query(`REVOKE ${read} FROM PUBLIC`);
      }
      // Each login has a different grant outside the worker policy.
      await setup.query(`
        CREATE SCHEMA extra;
        CREATE TABLE extra.switches (id int);
        GRANT USAGE, CREATE ON SCHEMA extra TO ${ingest};
        GRANT SELECT ON extra.switches TO ${reason};
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ${publish};
      `);
      await verifyWorkerGrants("privilege_excessive");
      await setup.query(`
        DROP TABLE extra.switches;
        DROP SCHEMA extra;
        ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT ON TABLES FROM ${publish};
      `);
      await verifyWorkerGrants("ok");
      // PUBLIC needs no direct grant. A usable schema exposes everything in
      // it, including the default EXECUTE on an elevated routine.
      await setup.query(`
        CREATE SCHEMA extra;
        CREATE FUNCTION extra.elevated() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1';
        GRANT USAGE ON SCHEMA extra TO PUBLIC;
      `);
      await verifyWorkerGrants("privilege_excessive");
      expect(() => grant()).toThrow(/PUBLIC access to another schema/);
      await setup.query("DROP SCHEMA extra CASCADE");
      // PUBLIC default privileges would open objects created later.
      for (const [scope, privilege] of [
        ["IN SCHEMA public", "SELECT ON TABLES"],
        [`FOR ROLE ${owner}`, "USAGE ON SEQUENCES"],
      ]) {
        await setup.query(`ALTER DEFAULT PRIVILEGES ${scope} GRANT ${privilege} TO PUBLIC`);
        await verifyWorkerGrants("privilege_excessive");
        expect(() => grant()).toThrow(/PUBLIC default privileges/);
        await setup.query(`ALTER DEFAULT PRIVILEGES ${scope} REVOKE ${privilege} FROM PUBLIC`);
      }
      // A global function entry repeats the built-in PUBLIC EXECUTE. Accept it.
      await setup.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} GRANT EXECUTE ON FUNCTIONS TO CURRENT_USER`);
      expect((await setup.query("SELECT defaclacl::text AS acl FROM pg_default_acl")).rows).toEqual([
        { acl: expect.stringMatching(/[{,]=X\//) },
      ]);
      await verifyWorkerGrants("ok");
      grant();
      await setup.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} REVOKE EXECUTE ON FUNCTIONS FROM CURRENT_USER`);
      // Tablespaces and server parameters belong to the cluster and outlive
      // this database, so always revoke them.
      await admin.query(`GRANT CREATE ON TABLESPACE pg_default TO ${ingest}, ${publish}`);
      await admin.query(`GRANT SET ON PARAMETER work_mem TO ${reason}`);
      try {
        await verifyWorkerGrants("privilege_excessive");
        expect(() => grant()).toThrow(/privileges remain/);
      } finally {
        await admin.query(`REVOKE CREATE ON TABLESPACE pg_default FROM ${ingest}, ${publish}`);
        await admin.query(`REVOKE SET ON PARAMETER work_mem FROM ${reason}`);
      }
      await verifyWorkerGrants("ok");
      // Every login inherits these from PUBLIC, and no direct grant shows it.
      for (const target of [
        "CREATE ON TABLESPACE pg_default",
        "SET ON PARAMETER work_mem",
        "ALTER SYSTEM ON PARAMETER work_mem",
      ]) {
        await admin.query(`GRANT ${target} TO PUBLIC`);
        try {
          await verifyWorkerGrants("privilege_excessive");
          expect(() => grant(), target).toThrow(/PUBLIC privileges on a tablespace or server parameter/);
        } finally {
          await admin.query(`REVOKE ${target} FROM PUBLIC`);
        }
      }
      await verifyWorkerGrants("ok");
      await setup.query("GRANT UPDATE ON public.switches TO PUBLIC");
      expect(() => grant()).toThrow(/PUBLIC grants/);
      await setup.query("REVOKE UPDATE ON public.switches FROM PUBLIC");
      await setup.query(`CREATE FUNCTION public.owned_by_worker() RETURNS int LANGUAGE sql AS 'SELECT 1';
        ALTER FUNCTION public.owned_by_worker() OWNER TO ${reason}`);
      expect(() => grant()).toThrow(/ownership/);
      await setup.query("DROP FUNCTION public.owned_by_worker()");
      await setup.query(`REVOKE EXECUTE ON FUNCTION public.trip_scout_switch() FROM ${reason}`);
      await setup.query(`REVOKE EXECUTE ON FUNCTION public.persona_default_bot_pk() FROM ${ingest}`);
      const missingFunctions = preflight(split, 1);
      expect(missingFunctions).toContain("FAIL  jeb reason runtime login (privilege_missing)");
      expect(missingFunctions).toContain("FAIL  jeb ingest runtime login (privilege_missing)");
      grant();
      // Valid grants alone cannot make a read-only login usable or make
      // unqualified worker SQL resolve to the intended schema.
      await admin.query(`ALTER ROLE ${ingest} SET search_path = pg_catalog`);
      await admin.query(`ALTER ROLE ${reason} SET default_transaction_read_only = on`);
      const settings = preflight(split, 1);
      expect(settings).toContain("FAIL  jeb ingest runtime login (unsafe_login)");
      expect(settings).toContain("FAIL  jeb reason runtime login (unsafe_login)");
      await admin.query(`ALTER ROLE ${ingest} RESET search_path`);
      await admin.query(`ALTER ROLE ${reason} RESET default_transaction_read_only`);
      // The suite DB has its own migrated ledger on the same server.
      const wrong = preflight(
        { JEB_DB_URL_INGEST: base, JEB_DB_URL_REASON: url(ingest), JEB_DB_URL_PUBLISH: url(owner) },
        1,
      );
      expect(wrong).toContain("FAIL  jeb ingest runtime login (database_mismatch)");
      expect(wrong).toContain("FAIL  jeb reason runtime login");
      expect(wrong).toContain("FAIL  jeb publish runtime login (unsafe_login)");
      const invalid = preflight({ ...split, JEB_DB_URL_REASON: url(reason).replace(password, password + "%zz") }, 1);
      expect(invalid).toContain("FAIL  jeb reason runtime login (invalid_connection_uri)");
      await setup.query(`
        REVOKE USAGE ON SEQUENCE work_queue_id_seq FROM ${ingest};
        GRANT UPDATE (status) ON publish_requests TO ${reason};
        REVOKE UPDATE (pending_items) ON collection_rules FROM ${publish};
      `);
      const drift = preflight(split, 1);
      expect(drift).toContain("FAIL  jeb ingest runtime login (privilege_missing)");
      expect(drift).toContain("FAIL  jeb reason runtime login (privilege_excessive)");
      expect(drift).toContain("FAIL  jeb publish runtime login (privilege_missing)");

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
      const key = "pubky://a5c5o4eocnk98c7u4fcayrduwgbu5kqy7qphcfs7trxqbcxcngko/pub/pubky.app/posts/00363DRJZP1EC";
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
          replyUri: `pubky://${bot}/pub/pubky.app/posts/00363DRJZP1EG`,
        }),
      ).toBe(true);
      await writer.mergeEvidencePhaseMs(evidenceId, { publish: 1 });
      expect((await inbox.get(key))?.status).toBe("published");
      expect(await writer.claimPendingArtifactTag(bot, 3)).toBeNull();
      await verifyInteractionTags(inbox, worker, writer, bot, key);
      await verifyPublisherCollections(writer, setup, bot);
      await worker.tripScoutSwitch();
      expect(await inbox.switchOn("scout")).toBe(true);
      await writer.setSwitch("scout", false);
      expect(await inbox.switchOn("scout")).toBe(false);
      // A standalone canary must trip the same switch using only the reason login.
      const stub = await startScoutStub([{ status: 200, body: { results: [], count: 0, truncated: false } }]);
      try {
        await expect(
          promisify(execFile)(process.execPath, ["apps/jeb/dist/jeb-main.js", "--role", "scout-canary"], {
            env: { JEB_DB_URL_REASON: url(reason), JEB_SKIP_MIGRATIONS: "1", JEB_SCOUT_URL: stub.url, JEB_BOT_PK: bot },
            timeout: 10_000,
          }),
        ).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"switchFlipped": true') });
      } finally {
        await closeServer(stub.server);
      }
      // The standalone CLI cannot invalidate the parent process's switch cache.
      expect((await inbox.pool.query("SELECT on_flag FROM public.switches WHERE name='scout'")).rows).toEqual([
        { on_flag: true },
      ]);
      await expect(worker.setSwitch("replies", false)).rejects.toMatchObject({ code: "42501" });
      await expect(
        worker.pool.query("UPDATE public.switches SET on_flag=false WHERE name='scout'"),
      ).rejects.toMatchObject({ code: "42501" });
      expect(
        (await worker.pool.query("SELECT to_regclass('public.scout_switch') AS legacy")).rows[0].legacy,
      ).toBeNull();
      for (const other of [inbox, writer]) {
        await expect(other.tripScoutSwitch()).rejects.toMatchObject({ code: "42501" });
      }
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
}, 90_000);
