// Run each phase in its own Node process from the built checkout.
// Only crash and recover receive the staging bot's private key.
import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Pubky, PublicKey } from "@synonymdev/pubky";
import { parseUri } from "pubky-social-specs";

const STAGING = "https://nexus.staging.pubky.app";
const STAGING_HOMESERVER = "ufibwbmed6jeq9k4p583go95wofakh9fwpp4k734trq79pd9u1uy";
const [phase, parentUri] = process.argv.slice(2);
assert.ok(
  ["prepare", "crash", "recover", "verify"].includes(phase) && parentUri,
  "Usage: node tests/staging/jeb-social-restart.mjs prepare|crash|recover|verify <public v1 post URI>",
);
assert.equal(process.env.JEB_NEXUS_URL, STAGING, "Expected the staging Nexus");
assert.equal(process.env.JEB_HOMESERVER, STAGING_HOMESERVER, "Expected the staging homeserver");
const expectedEpoch = process.env.JEB_WRITER_EPOCH;
assert.ok(["v0", "v1"].includes(expectedEpoch), "Set the staging bot's expected writer epoch");
const botPk = process.env.JEB_BOT_PK;
assert.ok(botPk && /^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/.test(botPk), "Expected a staging bot public key");
const signerPhase = phase === "crash" || phase === "recover";
assert.ok(
  !process.env.PUBKY_BOT_SECRET_KEY_FILE && !process.env.PUBKY_BOT_MNEMONIC && !process.env.JEB_SIGNUP_TOKEN,
  "This check uses a registered staging bot and accepts a hex key only in writer phases",
);
assert.ok(
  signerPhase
    ? /^[0-9a-f]{64}$/i.test(process.env.PUBKY_BOT_SECRET_KEY_HEX ?? "")
    : !process.env.PUBKY_BOT_SECRET_KEY_HEX,
  "Only crash and recover should receive PUBKY_BOT_SECRET_KEY_HEX",
);
const dbUrl = new URL(process.env.DATABASE_URL);
assert.ok(
  ["postgres:", "postgresql:"].includes(dbUrl.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(dbUrl.hostname) &&
    /^\/jeb_social_stage_[a-z0-9_]+$/.test(dbUrl.pathname) &&
    !dbUrl.search &&
    !dbUrl.hash,
  "Use a dedicated loopback jeb_social_stage_* database",
);
const at = parseUri(parentUri);
assert.ok(
  at.kind === "post" &&
    at.root === "public" &&
    !at.editId &&
    parentUri === `pubky://${at.owner}/pub/social/v1/posts/${at.id}`,
  "Expected an absolute canonical v1 post URI",
);
assert.notEqual(at.owner, botPk, "The conversation requires two staging accounts");

// In particular, suppress ordinary publisher logs before forcing the crash.
process.env.JEB_LOG_LEVEL = "silent";
const { Store } = await import("../../apps/jeb/dist/db.js");
const { Nexus } = await import("../../apps/jeb/dist/nexus.js");
const { parsePostUri, postIdentityKey, samePost } = await import("../../apps/jeb/dist/types.js");
const { configFromProcessEnv } = await import("../../apps/jeb/dist/config.js");
const { ingestOne } = await import("../../apps/jeb/dist/ingest.js");
const { loadRuntimePersona, personaWorkSnapshot } = await import("../../apps/jeb/dist/personas/runtime.js");
const store = new Store(dbUrl.href);
const nexus = new Nexus(STAGING, 10_000);
const key = postIdentityKey(parentUri);
const cfg = configFromProcessEnv({ role: signerPhase ? "publish" : "reason", requireSecret: false });
assert.equal(cfg.databaseUrl, process.env.DATABASE_URL, "Use the staging database for all Jeb roles");
cfg.cannedReply = `Staging compatibility check for post ${at.id}.`;
cfg.modelApiKey = undefined;
cfg.imageEnabled = false;
const persona = loadRuntimePersona(cfg);

async function stagingIdentity(pk) {
  const server = await new Pubky().getHomeserverOf(PublicKey.from(pk));
  assert.equal(server?.z32(), STAGING_HOMESERVER, "PKDNS must resolve the account to staging");
}

async function indexedNotification() {
  for (let i = 0; i < 36; i++) {
    const batch = await nexus.notifications(botPk, null, 50);
    const note = batch.find(
      (n) => n.body?.type === "mention" && n.body.post_uri === parentUri && n.body.mentioned_by === at.owner,
    );
    if (note) return note;
    await delay(2500);
  }
  throw new Error("Staging Nexus did not deliver this mention");
}

async function queuedRequest() {
  const result = await store.pool.query(
    `SELECT id, mention_key, parent_uri, content, status, attempts, write_target
    FROM publish_requests WHERE mention_key = ANY($1::text[]) ORDER BY id`,
    [[key, parentUri]],
  );
  assert.equal(result.rows.length, 1, "Expected exactly one request for this parent");
  const row = result.rows[0];
  assert.equal(row.mention_key, key);
  assert.equal(row.parent_uri, parentUri);
  assert.ok(row.content.includes(cfg.cannedReply), "The normal reason step must supply the controlled reply");
  return row;
}

async function prepare() {
  const { timestampMsFromPostId } = await import("@pubky/bot-kit/crockford");
  const created = timestampMsFromPostId(at.id);
  assert.ok(
    created && created <= Date.now() + 30_000 && Date.now() - created < 2 * 3600_000,
    "Prepare requires a newly created staging post (within two hours)",
  );
  const present = await store.pool.query(`SELECT tablename FROM pg_catalog.pg_tables
    WHERE schemaname = 'public' AND tablename IN ('handled_mentions', 'publish_requests', 'work_queue')`);
  if (present.rowCount) {
    assert.equal(present.rowCount, 3, "Partly initialized staging database");
    const prior = await store.pool.query(
      `SELECT
      EXISTS (SELECT FROM handled_mentions WHERE bot_id IS DISTINCT FROM $1 OR status <> 'published'
              UNION ALL SELECT FROM work_queue WHERE target_bot_pk IS DISTINCT FROM $1 OR status <> 'done'
              UNION ALL SELECT FROM publish_requests WHERE target_bot_pk IS DISTINCT FROM $1 OR status <> 'published') AS unfinished,
      EXISTS (SELECT FROM handled_mentions WHERE mention_key = ANY($2::text[])
              UNION ALL SELECT FROM work_queue WHERE mention_key = ANY($2::text[])
              UNION ALL SELECT FROM publish_requests WHERE mention_key = ANY($2::text[])) AS reused`,
      [botPk, [key, parentUri]],
    );
    assert.equal(prior.rows[0].unfinished, false, "Prior scenarios must be complete and belong to this staging bot");
    assert.equal(prior.rows[0].reused, false, "Each prepare phase requires a different parent");
  }
  await store.migrate();
  const bound = await store.pool.query("SELECT bot_pk FROM personas WHERE id = 'jeb'");
  assert.equal(bound.rows[0]?.bot_pk, botPk, "The database persona must be bound to this staging bot");
  const note = await indexedNotification();
  const view = await nexus.post(parentUri);
  assert.ok(view && view.details.uri === parentUri && view.details.author === at.owner);
  assert.equal(view.counts?.replies, 0, "Prepare requires a fresh post with zero replies");
  await ingestOne(store, botPk, note, undefined, personaWorkSnapshot(persona));
  const work = await store.claimWork(persona.snapshot.pack.id);
  assert.ok(work && work.mention_key === key && work.source_uri === parentUri);
  assert.equal(work.target_bot_pk, botPk);
  const { InjectionDetector } = await import("../../apps/jeb/dist/injection-detector.js");
  const { reasonOne } = await import("../../apps/jeb/dist/reason.js");
  await reasonOne(cfg, store, nexus, new InjectionDetector(), botPk, work, undefined, undefined, persona);
  const request = await queuedRequest();
  assert.equal(request.status, "queued");
  assert.equal(request.attempts, 0);
}

async function publish() {
  const { publicBotPk, openTransport } = await import("../../apps/jeb/dist/engine/publish/homeserver.js");
  const { publishOne, createRunPublishHooks } = await import("../../apps/jeb/dist/publish.js");
  const secret = process.env.PUBKY_BOT_SECRET_KEY_HEX;
  assert.equal(publicBotPk(secret), botPk, "Staging secret must match JEB_BOT_PK");
  const transport = await openTransport({
    secretKeyHex: secret,
    homeserverPk: STAGING_HOMESERVER,
    testnet: false,
    nexusUrl: STAGING,
    writerEpoch: expectedEpoch,
  });
  assert.equal(transport.botPk, botPk);
  assert.equal(await transport.writerEpoch(), expectedEpoch);
  const before = await queuedRequest();
  assert.equal(before.status, phase === "crash" ? "queued" : "publishing");
  assert.equal(before.attempts, phase === "crash" ? 0 : 1);
  if (phase === "recover") {
    assert.ok(
      before.write_target?.id && before.write_target.owner === botPk && before.write_target.epoch === expectedEpoch,
    );
    await delay(250); // Let the initial publishing lease expire in real time.
  }
  const claim = await store.claimPublish(botPk, 5, 200);
  assert.ok(claim && String(claim.id) === String(before.id), "The worker must reclaim the original request");
  for (const method of ["putJson", "putBytes"]) {
    const put = transport[method].bind(transport);
    transport[method] = async (path, value) => {
      assert.equal(phase, "crash", "Recovery must recognize the already committed PUT");
      const prepared = await queuedRequest();
      const target = prepared.write_target;
      assert.ok(
        target && target.epoch === expectedEpoch && target.owner === botPk,
        "Target must be durable before PUT",
      );
      const expectedPath =
        expectedEpoch === "v0"
          ? `/pub/pubky.app/posts/${target.id}`
          : `/pub/social/v1/posts/${target.id}/${target.editId}.json`;
      assert.equal(path, expectedPath);
      const json = method === "putBytes" ? JSON.parse(new TextDecoder().decode(value)) : value;
      assert.equal(json.parent, parentUri);
      await put(path, value);
      writeSync(1, path + "\n");
      process.exit(86);
    };
  }
  await publishOne(
    store,
    transport,
    cfg,
    claim,
    createRunPublishHooks(() => store, persona),
  );
  assert.equal(phase, "recover", "Expected a real PUT followed by exit 86");
  const after = await queuedRequest();
  assert.deepEqual(after.write_target, before.write_target);
  assert.equal(after.status, "published");
}

async function verify() {
  const request = await queuedRequest();
  assert.equal(request.status, "published");
  assert.equal(request.attempts, 2);
  assert.equal(request.write_target?.epoch, expectedEpoch);
  assert.equal(request.write_target?.owner, botPk);
  const handled = await store.get(key);
  assert.ok(handled?.status === "published" && handled.source_uri === parentUri && handled.reply_uri);
  const replyUri = handled.reply_uri;
  const parsed = parsePostUri(replyUri);
  assert.equal(parsed.author, botPk);
  assert.equal(parsed.postId, request.write_target.id);
  assert.equal(
    replyUri,
    `pubky://${botPk}/pub/${expectedEpoch === "v0" ? "pubky.app" : "social/v1"}/posts/${parsed.postId}`,
  );
  let indexed = false;
  for (let n = 0; n < 48; n++) {
    const [parent, reply, children] = await Promise.all([
      nexus.post(parentUri),
      nexus.post(replyUri),
      nexus.postReplies(at.owner, at.id, 30),
    ]);
    if (reply && parent?.counts?.replies >= 1) {
      assert.equal(reply.details.uri, replyUri);
      assert.equal(reply.relationships?.replied, parentUri);
      assert.equal(parent.counts.replies, 1);
      assert.ok(Array.isArray(children));
      const matches = children.filter((p) => p.details?.author === botPk && samePost(p.details.uri, replyUri));
      if (matches.length === 1 && children.length === 1) {
        indexed = true;
        break;
      }
    }
    await delay(2500);
  }
  assert.ok(indexed, "Staging Nexus must show exactly one reply under the original parent");
  const note = await indexedNotification();
  for (const uri of [parentUri, key]) {
    await ingestOne(
      store,
      botPk,
      { ...note, body: { ...note.body, post_uri: uri } },
      undefined,
      personaWorkSnapshot(persona),
    );
  }
  const counts = await store.pool.query(
    `SELECT
    (SELECT count(*)::int FROM handled_mentions WHERE mention_key = ANY($1::text[])) AS mentions,
    (SELECT count(*)::int FROM work_queue WHERE mention_key = ANY($1::text[])) AS jobs,
    (SELECT count(*)::int FROM publish_requests WHERE mention_key = ANY($1::text[])) AS requests`,
    [[key, parentUri]],
  );
  assert.deepEqual(counts.rows[0], { mentions: 1, jobs: 1, requests: 1 });
  assert.equal((await queuedRequest()).attempts, 2);
  console.log(replyUri);
}

try {
  await Promise.all([stagingIdentity(botPk), stagingIdentity(at.owner)]);
  if (phase === "prepare") await prepare();
  else if (phase === "verify") await verify();
  else await publish();
} finally {
  await store.close();
}
