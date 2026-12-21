// From a built checkout, run npm run test:jeb-restart with DATABASE_URL pointing
// to an empty jeb_restart_test database on PostgreSQL 16 with pgvector available
// (CI uses pgvector/pgvector:pg16). Parallel checkouts may add a suffix, for
// example jeb_restart_test_ci. Only the homeserver transport is a fixture.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { postIdentityKey } from "@pubky/bot-kit/types";
import { buildPost, buildUri } from "pubky-social-specs";
import { Store } from "../../apps/jeb/dist/db.js";
import { runPublish } from "../../apps/jeb/dist/publish.js";
import { loadRuntimePersona, personaSnapshotTrace, personaWorkSnapshot } from "../../apps/jeb/dist/personas/runtime.js";

const databaseUrl = process.env.DATABASE_URL;
assert.ok(databaseUrl, "set DATABASE_URL to a fresh jeb_restart_test database");
assert.match(
  new URL(databaseUrl).pathname,
  /^\/jeb_restart_test(_[a-z0-9]+)*$/,
  "provide a fresh jeb_restart_test database",
);
const config = {
  databaseUrl,
  appUrl: "https://app.example",
  publishStaleMs: 100,
  maxPublishAttempts: 5,
  selfTags: false,
};
const botPk = "8kkppkmiubfq4pxn6f73nqrhhhgkb5xyfprntc9si3np9ydbotto";
process.env.JEB_BOT_PK = botPk;
const author = "dzswkfy7ek3bqnoc89jxuqqfbzhjrj6mi8qthgbxxcqkdugm3rio";
const mentionPrefix = `pubky://${author}/pub/pubky.app/posts/`;
const script = fileURLToPath(import.meta.url);

function readPuts(journal) {
  return readFileSync(journal, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function replyUri(path, epoch) {
  if (epoch === "v0") {
    assert.match(path, /^\/pub\/pubky\.app\/posts\/[A-Z0-9]{13}$/);
    return `pubky://${botPk}${path}`;
  }
  const match = /^\/pub\/social\/v1\/posts\/([A-Z0-9]{13})\/\1\.json$/.exec(path);
  assert.ok(match, `expected a v1 initial revision, got ${path}`);
  return buildUri(botPk, "post", match[1]);
}

async function runWorker(mode, journal, writerEpoch = "v0", port) {
  // Interrupt the write from another database connection after target reservation.
  // v0 re-reads the target, v1 lists private revisions immediately before the PUT.
  let interrupt = mode === "late-pause";
  const pauseAfterReservation = async () => {
    if (!interrupt) return;
    const control = new Store(databaseUrl);
    try {
      const { rowCount } = await control.pool.query(
        "SELECT 1 FROM publish_requests WHERE status = 'publishing' AND write_target IS NOT NULL",
      );
      if (!rowCount) return;
      await control.setSwitch("replies", true);
      interrupt = false;
    } finally {
      await control.close();
    }
  };
  const transport = {
    botPk,
    async writerEpoch() {
      return writerEpoch;
    },
    async listPostVersions(id, root = "public") {
      if (root === "private") await pauseAfterReservation();
      const prefix = root === "public" ? "/pub/" : "/priv/";
      return readPuts(journal)
        .map(({ path }) => path)
        .filter((path) => path.startsWith(`${prefix}social/v1/posts/${id}/`))
        .sort((left, right) => right.localeCompare(left));
    },
    async postHead(id) {
      const [path] = await this.listPostVersions(id);
      return path ? { path, json: await this.getJson(path) } : null;
    },
    async putBytes(path, bytes) {
      await this.putJson(path, JSON.parse(new TextDecoder().decode(bytes)));
    },
    async getBytes(path) {
      const post = await this.getJson(path);
      if (!post) throw Object.assign(new Error("missing"), { status: 404 });
      return new TextEncoder().encode(JSON.stringify(post));
    },
    async listPosts() {
      return readPuts(journal).map(({ path, post }) => ({
        parent: post.parent,
        uri: replyUri(path, writerEpoch),
      }));
    },
    async putJson(path, post) {
      appendFileSync(journal, JSON.stringify({ path, post }) + "\n");
      // Kill the OS process after the fixture accepted the PUT and before the
      // publisher can acknowledge it in Postgres. The journal survives.
      if (mode === "crash") process.kill(process.pid, "SIGKILL");
    },
    async getJson(path) {
      if (writerEpoch === "v0") await pauseAfterReservation();
      return readPuts(journal).find((put) => put.path === path)?.post;
    },
  };
  const stop = await runPublish({ ...config, writerEpoch, port: port && Number(port) - 2 }, { transport });
  process.once("SIGTERM", () => {
    void stop().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  });
}

async function enqueue(store, parent) {
  const mentionKey = postIdentityKey(parent);
  assert.equal(await store.claim(mentionKey, author, botPk, parent), "claimed");
  const persona = loadRuntimePersona(config);
  const evidenceId = await store.insertEvidence({
    mentionKey,
    intent: "answer",
    toolTrace: personaSnapshotTrace(personaWorkSnapshot(persona)),
    sources: [],
    model: "fixture",
    tokens: 0,
    latencyMs: 0,
  });
  assert.ok(await store.insertPublishRequest({ mentionKey, parentUri: parent, content: "Test reply", evidenceId }));
  return mentionKey;
}

async function waitForPublication(store, parent, child) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, "restarted publisher exited early");
    assert.equal(child.signalCode, null, "restarted publisher was terminated early");
    const mention = await store.get(parent);
    if (mention?.status === "published") return mention.reply_uri;
    await sleep(50);
  }
  throw new Error(`publisher did not finish ${parent}`);
}

async function stopPublisher(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    child.kill(signal);
    try {
      await once(child, "exit", { signal: AbortSignal.timeout(5_000) });
    } catch (error) {
      if (error.name !== "AbortError") throw error;
      continue;
    }
    if (signal === "SIGKILL") throw new Error("publisher ignored SIGTERM for 5 seconds and required SIGKILL");
    assert.equal(child.exitCode, 0, "publisher failed during shutdown");
    return;
  }
  child.unref();
  throw new Error("publisher still running 5 seconds after SIGKILL");
}

async function waitForReadiness(child, port, expected) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, "publisher exited before reaching " + expected);
    assert.equal(child.signalCode, null, "publisher was terminated before reaching " + expected);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(2_000) });
      const report = await response.json();
      if (report.roles.publish === expected) {
        assert.equal(response.status, expected === "ready" ? 200 : 503);
        return;
      }
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
    }
    await sleep(50);
  }
  throw new Error(`publisher did not reach ${expected}`);
}

async function verifyPausedRestart(store, dir, epoch) {
  const journal = join(dir, `${epoch}.jsonl`);
  writeFileSync(journal, "");
  const parent = buildUri(author, "post", buildPost(author, { content: `@pk:${botPk} Test mention` }).id);
  // Use a separate loopback listener for each scenario. The publisher listens on JEB_PORT + 2.
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  const start = (mode = "run") =>
    spawn(process.execPath, [script, mode, journal, epoch, String(port)], { stdio: "inherit" });
  const queue = async (key) => {
    const result = await store.pool.query(
      "SELECT status, attempts, parent_uri FROM publish_requests WHERE mention_key = $1",
      [key],
    );
    return result.rows;
  };
  let child = start();
  try {
    await waitForReadiness(child, port, "ready");
    await store.setSwitch("replies", true);
    await waitForReadiness(child, port, "paused");
    const key = await enqueue(store, parent);
    await stopPublisher(child);

    child = start();
    await waitForReadiness(child, port, "paused");
    assert.deepEqual(await queue(key), [{ status: "queued", attempts: 0, parent_uri: parent }]);
    assert.equal((await store.get(key)).reply_uri, null);
    assert.deepEqual(readPuts(journal), []);

    await stopPublisher(child);
    await store.setSwitch("replies", false);
    child = start("late-pause");
    await waitForReadiness(child, port, "paused");
    await stopPublisher(child);
    assert.deepEqual(readPuts(journal), []);
    const {
      rows: [deferred],
    } = await store.pool.query(
      "SELECT status, attempts, reserving_claims, claim_send_started, write_target FROM publish_requests WHERE mention_key = $1",
      [key],
    );
    assert.equal(deferred.status, "retry");
    assert.equal(deferred.attempts, 0);
    assert.equal(deferred.reserving_claims, 0);
    assert.equal(deferred.claim_send_started, false);
    assert.equal(deferred.write_target.epoch, epoch);
    assert.ok(deferred.write_target.id);
    child = start();
    await waitForReadiness(child, port, "paused");
    assert.deepEqual(readPuts(journal), []);
    await store.setSwitch("replies", false);
    const reply = await waitForPublication(store, key, child);
    await waitForReadiness(child, port, "ready");
    await stopPublisher(child);
    const puts = readPuts(journal);
    assert.equal(puts.length, 1);
    const [{ path, post }] = puts;
    assert.equal(post.parent, parent);
    assert.equal(post.content, "Test reply");
    assert.equal(reply, replyUri(path, epoch));
    assert.equal(path.split("/")[epoch === "v1" ? 5 : 4], deferred.write_target.id);

    child = start();
    // A ready poll proves the new worker actually ran its queue before the final assertions.
    await waitForReadiness(child, port, "ready");
    await stopPublisher(child);
    assert.equal((await store.get(key)).reply_uri, reply);
    assert.deepEqual(await queue(key), [{ status: "published", attempts: 1, parent_uri: parent }]);
    assert.deepEqual(readPuts(journal), puts);
    console.log(`PASS: ${epoch} writer preserved a paused v1 mention and its single reply across restarts`);
  } finally {
    await stopPublisher(child);
  }
}

async function verifyRestart() {
  const dir = mkdtempSync(join(tmpdir(), "jeb-restart-"));
  const journal = join(dir, "puts.jsonl");
  writeFileSync(journal, "");
  const store = new Store(databaseUrl);
  let restarted;
  try {
    const check = await store.pool.query(`
      SELECT to_regclass('public.publish_requests') AS queue,
             EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') AS has_pgvector
    `);
    assert.equal(check.rows[0].queue, null, "test requires a fresh database");
    assert.ok(check.rows[0].has_pgvector, "test requires pgvector (CI uses pgvector/pgvector:pg16)");
    await store.migrate();
    await store.setSwitch("collections", true);
    await verifyPausedRestart(store, dir, "v0");
    await verifyPausedRestart(store, dir, "v1");
    const original = mentionPrefix + "0000000000001";
    const later = mentionPrefix + "0000000000002";
    await enqueue(store, original);
    const first = spawnSync(process.execPath, [script, "crash", journal], { stdio: "inherit", timeout: 20_000 });
    if (first.error) throw first.error;
    assert.equal(first.signal, "SIGKILL");
    assert.equal(readPuts(journal).length, 1);
    const stuck = await store.pool.query("SELECT status FROM publish_requests WHERE mention_key = $1", [original]);
    assert.equal(stuck.rows[0].status, "publishing");

    restarted = spawn(process.execPath, [script, "recover", journal], { stdio: "inherit" });
    await once(restarted, "spawn");
    const recoveredUri = await waitForPublication(store, original, restarted);
    await enqueue(store, later);
    const laterUri = await waitForPublication(store, later, restarted);
    const puts = readPuts(journal);
    assert.deepEqual(
      puts.map(({ post }) => post.parent),
      [original, later],
    );
    assert.deepEqual(
      [recoveredUri, laterUri],
      puts.map(({ path }) => `pubky://${botPk}${path}`),
    );
  } finally {
    try {
      await stopPublisher(restarted);
    } finally {
      await store.close().finally(() => rmSync(dir, { recursive: true, force: true }));
    }
  }
  console.log("PASS: restarted Jeb reconciled the original reply and published one reply to the later mention");
}

if (process.argv[2]) {
  await runWorker(...process.argv.slice(2));
} else {
  await verifyRestart();
}
