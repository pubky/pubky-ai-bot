/**
 * Real-Postgres integration: seed W36-like rows, recoverLegacyWeeklyPost --apply,
 * claimPublish + publishOne through createRunPublishHooks (the runPublish loop
 * hooks). This is the test that catches P1-A (recovery row left queued).
 *
 * Run after npm run build against a disposable migrated database for the Jeb fixture.
 */
import assert from "node:assert/strict";
import { Store } from "../apps/jeb/dist/db.js";
import { recoverLegacyWeeklyPost } from "../apps/jeb/dist/weekly/store.js";
import { JEB_PUBKY } from "../apps/jeb/dist/weekly/types.js";
import { publishOne, standaloneMentionKey } from "../apps/jeb/dist/engine/publish/publisher.js";
import { createRunPublishHooks } from "../apps/jeb/dist/publish.js";

const url = process.env.DATABASE_URL ?? "postgres://127.0.0.1:5432/jeb_stage1_test";
if (/railway|prod|production/i.test(url)) {
  throw new Error("refusing to run recovery integration against a production-looking DATABASE_URL");
}

const OLD_ID = "FFFFFFFFFFFFF";
const CONTENT = JSON.stringify({ title: "W36 prove", body: `prove-p1-a ${Date.now()}` });
const ORIGIN_KEY = standaloneMentionKey({ content: CONTENT, kind: "long" });
const OLD_URI = `pubky://${JEB_PUBKY}/pub/pubky.app/posts/${OLD_ID}`;

class FakeTransport {
  botPk = JEB_PUBKY;
  puts = 0;
  lastPath = "";
  files = new Map();
  async putBytes() {}
  async putJson(path, json) {
    this.files.set(path, json);
    this.puts += 1;
    this.lastPath = path;
  }
  async getJson(path) {
    return this.files.get(path) ?? null;
  }
  async listPosts() {
    return [];
  }
  async reauth() {}
  async deleteJson() {}
}

// Weekly recovery and article registration commit together in Store.markPublishDone.
// Only the transport is fake. No collections worker is running in this proof.
process.env.JEB_SWITCH_COLLECTIONS = "1";
const store = new Store(url, JEB_PUBKY);
const { pool } = store;
let oldReqId;
let seededMention = false;
let seededWeekly = false;
try {
  const active = await pool.query("SELECT 1 FROM publish_requests LIMIT 1");
  assert.equal(active.rowCount, 0, "use a disposable database with an empty publish queue");
  const occupied = await pool.query(
    `SELECT 1 FROM weekly_posts WHERE series = 'feedback' AND week_key = '2026-W36'
     UNION ALL SELECT 1 FROM weekly_legacy_recoveries WHERE series = 'feedback' AND week_key = '2026-W36'`,
  );
  assert.equal(occupied.rowCount, 0, "use a disposable database without a feedback row or recovery for 2026-W36");
  const identity = await pool.query("SELECT bot_pk FROM personas WHERE id = 'jeb'");
  assert.equal(identity.rows[0]?.bot_pk, JEB_PUBKY, "migrate the fixture database for Jeb first");

  const ins = await pool.query(
    `INSERT INTO publish_requests
     (mention_key, parent_uri, content, evidence_id, categories, replace_post_id, standalone, post_kind, approved_by, status)
   VALUES ($1, $1, $2, NULL, '[]'::jsonb, $3, TRUE, 'long', 'weekly', 'published')
   RETURNING id`,
    [ORIGIN_KEY, CONTENT, OLD_ID],
  );
  oldReqId = ins.rows[0].id;
  await pool.query(
    `INSERT INTO handled_mentions (mention_key, status, author, bot_id, reply_uri)
   VALUES ($1, 'published', $2, $2, $3)`,
    [ORIGIN_KEY, JEB_PUBKY, OLD_URI],
  );
  seededMention = true;
  await pool.query(
    `INSERT INTO weekly_posts (series, week_key, post_uri, mention_key, status, tags)
   VALUES ('feedback', '2026-W36', $1, $2, 'published', '{}')`,
    [OLD_URI, ORIGIN_KEY],
  );

  seededWeekly = true;
  const applied = await recoverLegacyWeeklyPost(pool, {
    series: "feedback",
    weekKey: "2026-W36",
    botPk: JEB_PUBKY,
    dryRun: false,
  });
  assert.equal(applied.status, "applied");
  assert.match(applied.replacementUri, /\/posts\/[0-9A-HJKMNP-TV-Z]{13}$/);

  const rec = await pool.query(
    `SELECT status, replacement_post_uri, replacement_mention_key FROM weekly_legacy_recoveries
   WHERE series = 'feedback' AND week_key = '2026-W36'`,
  );
  assert.equal(rec.rows[0].status, "queued");
  assert.equal(rec.rows[0].replacement_post_uri, null);
  const replacementKey = rec.rows[0].replacement_mention_key;

  const row = await store.claimPublish(JEB_PUBKY, 5);
  assert.ok(row, "claimPublish should return the recovery request");
  assert.equal(row.mention_key, replacementKey);

  const hooks = createRunPublishHooks(() => store);
  const t = new FakeTransport();
  await publishOne(store, t, { disabledEnv: false, maxPublishAttempts: 5 }, row, hooks);
  assert.equal(t.puts, 1);
  const articles = await pool.query("SELECT uri FROM published WHERE publish_request_id = $1", [row.id]);
  assert.deepEqual(articles.rows, [{ uri: applied.replacementUri }]);

  const after = await pool.query(
    `SELECT r.status AS rec_status, r.replacement_post_uri, w.post_uri, w.status AS weekly_status
     FROM weekly_legacy_recoveries r
     JOIN weekly_posts w ON w.series = r.series AND w.week_key = r.week_key
    WHERE r.series = 'feedback' AND r.week_key = '2026-W36'`,
  );
  assert.equal(after.rows[0].rec_status, "published", "P1-A: recovery must leave queued");
  assert.ok(after.rows[0].replacement_post_uri, "P1-A: replacement_post_uri must be recorded");
  assert.equal(after.rows[0].post_uri, after.rows[0].replacement_post_uri);
  assert.notEqual(after.rows[0].post_uri, OLD_URI);
  assert.equal(after.rows[0].weekly_status, "published");

  console.log("PASS recovery integration via runPublish hooks", after.rows[0].replacement_post_uri);
} finally {
  try {
    // Even an assertion immediately after recovery can fail before we read
    // the replacement key. Only clean a replacement bound to our own seed.
    if (seededWeekly) {
      const recovery = await pool.query(
        `DELETE FROM weekly_legacy_recoveries WHERE old_publish_request_id = $1 AND old_mention_key = $2
         RETURNING replacement_mention_key`,
        [oldReqId, ORIGIN_KEY],
      );
      const replacement = recovery.rows[0]?.replacement_mention_key;
      if (replacement) {
        await pool.query(
          "DELETE FROM published WHERE publish_request_id IN (SELECT id FROM publish_requests WHERE mention_key = $1)",
          [replacement],
        );
        await pool.query("DELETE FROM publish_requests WHERE mention_key = $1 AND parent_uri = $2", [
          replacement,
          ORIGIN_KEY,
        ]);
        await pool.query("DELETE FROM handled_mentions WHERE mention_key = $1 AND bot_id = $2", [
          replacement,
          JEB_PUBKY,
        ]);
      }
      await pool.query(
        "DELETE FROM weekly_posts WHERE series = 'feedback' AND week_key = '2026-W36' AND mention_key = $1",
        [ORIGIN_KEY],
      );
    }
    if (oldReqId) await pool.query("DELETE FROM publish_requests WHERE id = $1", [oldReqId]);
    if (seededMention) await pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [ORIGIN_KEY]);
  } finally {
    await store.close();
  }
}
