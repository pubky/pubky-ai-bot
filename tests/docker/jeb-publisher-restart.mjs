// From a built checkout, run npm run test:jeb-restart with DATABASE_URL pointing
// to an empty jeb_restart_test database on PostgreSQL 16 with pgvector available
// (CI uses pgvector/pgvector:pg16). Only the homeserver transport is a fixture.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Store } from "../../apps/jeb/dist/db.js";
import { runPublish } from "../../apps/jeb/dist/publish.js";
import { loadRuntimePersona, personaSnapshotTrace, personaWorkSnapshot } from "../../apps/jeb/dist/personas/runtime.js";

const databaseUrl = process.env.DATABASE_URL;
assert.ok(databaseUrl, "set DATABASE_URL to a fresh jeb_restart_test database");
assert.equal(new URL(databaseUrl).pathname, "/jeb_restart_test", "provide a fresh jeb_restart_test database");
const config = {
  databaseUrl,
  appUrl: "https://app.example",
  publishStaleMs: 100,
  maxPublishAttempts: 5,
  selfTags: false,
};
const botPk = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
process.env.JEB_BOT_PK = botPk;
const author = "4444444444444444444444444444444444444444444444444444";
const mentionPrefix = `pubky://${author}/pub/pubky.app/posts/`;
const script = fileURLToPath(import.meta.url);

function readPuts(journal) {
  return readFileSync(journal, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function runWorker(mode, journal) {
  const transport = {
    botPk,
    async listPosts() {
      return readPuts(journal).map(({ path, post }) => ({ parent: post.parent, uri: `pubky://${botPk}${path}` }));
    },
    async putJson(path, post) {
      appendFileSync(journal, JSON.stringify({ path, post }) + "\n");
      // Kill the OS process after the fixture accepted the PUT and before the
      // publisher can acknowledge it in Postgres. The journal survives.
      if (mode === "crash") process.kill(process.pid, "SIGKILL");
    },
    async getJson(path) {
      return readPuts(journal).find((put) => put.path === path)?.post;
    },
  };
  const stop = await runPublish(config, { transport });
  process.once("SIGTERM", () => {
    void stop().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  });
}

async function enqueue(store, parent) {
  assert.equal(await store.claim(parent, author, botPk), "claimed");
  const persona = loadRuntimePersona(config);
  const evidenceId = await store.insertEvidence({
    mentionKey: parent,
    intent: "answer",
    toolTrace: personaSnapshotTrace(personaWorkSnapshot(persona)),
    sources: [],
    model: "fixture",
    tokens: 0,
    latencyMs: 0,
  });
  await store.insertPublishRequest({ mentionKey: parent, parentUri: parent, content: "Test reply", evidenceId });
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
    return;
  }
  child.unref();
  throw new Error("publisher still running 5 seconds after SIGKILL");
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
  await runWorker(process.argv[2], process.argv[3]);
} else {
  await verifyRestart();
}
