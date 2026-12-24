#!/usr/bin/env npx tsx
/**
 * Operator tool: publish a standalone post under the bot key.
 *
 *   npm run post:publish -- --file ./intro.txt
 *   npm run post:publish -- --dry-run --file ./intro.txt
 *   npm run post:publish -- --kind long --file ./essay.json
 *
 * `--file` is UTF-8. `--kind long` accepts plain text or JSON `{title, body}`
 * (the latter is stored as the post `content`, matching operator long posts).
 * `--attach <path>` (repeatable, max 10): PNG/JPEG/WebP/GIF ≤ 5 MiB each.
 * `--edit <postId>`: overwrite an existing post in place (same URI). Existing
 * v0 attachments are dropped unless repeated via `--keep-attachment <file uri>`.
 * A v1 edit keeps its existing attachments when no attachment options are given.
 * Use `--clear-attachments` with --edit to explicitly remove them all.
 * Media is written before the post. v0 uses a blob and file descriptor.
 * v1 writes content-addressed bytes and attaches the public file URI.
 * Specs validation: 2000 chars (short) / 50000 (long) via createPost.
 * Key loading is in src/signing-key.ts. Refuses under JEB_CONTRACT_MODE=1 and under
 * the replies/global kill switches (publish, --edit, and --delete). Publish
 * and --edit also refuse when the proactive switch is on, and read the
 * switches again directly before each media and post write. Voice linter
 * warnings are printed and do not block.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { buildUri, decodeObject } from "pubky-social-specs";
import { allocateUniquePostId } from "@pubky/bot-kit/crockford";
import {
  buildV1NewPost,
  prepareWrite,
  writePrepared,
  type PostWrite,
} from "../apps/jeb/src/engine/publish/post-write.js";
import { writerConfigFromEnv } from "../apps/jeb/src/writer-config.js";
import { Store } from "../apps/jeb/src/db.js";
import { assertSigningKeyMatchesBotPk, getWriterEpoch, openTransport } from "../apps/jeb/src/homeserver.js";
import { secretFromEnv } from "../apps/jeb/src/signing-key.js";
import { postAppUrl } from "../apps/jeb/src/links.js";
import {
  assertAttachmentCount,
  assertPostPublishAllowed,
  buildStandalonePost,
  contentFromFile,
  deleteOwnedPost,
  parseEditId,
  parseStandalonePostId,
  parseKind,
  resolvePostPublishSwitches,
} from "../apps/jeb/src/post.js";
import { assertOutboundClean } from "../apps/jeb/src/outbound-gate.js";
import { envSwitchOn } from "../apps/jeb/src/switches.js";
import {
  MAX_ATTACHMENT_BYTES,
  assertUploadBytesClean,
  describeMedia,
  ownMediaReference,
  planMediaUpload,
  putMedia,
  type MediaUpload,
} from "../apps/jeb/src/upload.js";
import { lintVoice } from "../apps/jeb/src/voice.js";

const dryRun = process.argv.includes("--dry-run");

function flagValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  if (!v || v.startsWith("--")) throw new Error(`${name} requires a value`);
  return v;
}

function flagValues(name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] !== name) continue;
    const v = process.argv[i + 1];
    if (!v || v.startsWith("--")) throw new Error(`${name} requires a file path`);
    out.push(v);
  }
  return out;
}

function trySecret(): string | undefined {
  try {
    return secretFromEnv();
  } catch {
    return undefined;
  }
}

function warnVoice(content: string): void {
  const { violations } = lintVoice(content);
  for (const v of violations) {
    process.stderr.write(`voice warning: ${v.rule}: ${v.detail}\n`);
  }
}

// Opened on the first database read and reused for the recheck before each write.
let switchStore: Store | undefined;

async function loadWriteSwitches(): Promise<{ repliesOn: boolean; proactiveOn: boolean }> {
  const envRepliesOn = envSwitchOn("replies");
  const envGlobalOn = envSwitchOn("global");
  const envProactiveOn = envSwitchOn("proactive");
  let storeRepliesOn = false;
  let storeProactiveOn = false;
  const dbUrl = process.env.DATABASE_URL?.trim();
  if (dbUrl && ((!envRepliesOn && !envGlobalOn) || !envProactiveOn)) {
    if (!switchStore) {
      const store = new Store(dbUrl);
      try {
        await store.migrate();
      } catch (error) {
        await store.close();
        throw error;
      }
      switchStore = store;
    }
    if (!envRepliesOn && !envGlobalOn) storeRepliesOn = await switchStore.switchOn("replies");
    if (!envProactiveOn) storeProactiveOn = await switchStore.switchOn("proactive");
  }
  return resolvePostPublishSwitches({
    envRepliesOn,
    envGlobalOn,
    envProactiveOn,
    storeRepliesOn,
    storeProactiveOn,
  });
}

/** `--delete <id>`: remove a post published under the bot key. Attachments are left in place. */
async function deletePost(id: string): Promise<void> {
  const secret = dryRun ? trySecret() : secretFromEnv();
  const configuredBotPk = process.env.JEB_BOT_PK?.trim();
  const botPk = secret ? assertSigningKeyMatchesBotPk(secret, configuredBotPk) : configuredBotPk;
  if (!botPk || !/^[a-z0-9]{52}$/.test(botPk)) {
    throw new Error("bot id unknown: set key material (publisher env) or JEB_BOT_PK");
  }
  const postPath = `/pub/pubky.app/posts/${id}`;
  const writerConfig = writerConfigFromEnv();
  if (dryRun) {
    const ref = writerConfig.writerEpoch === "v1" ? buildUri(botPk, "post", id) : `pubky://${botPk}${postPath}`;
    process.stdout.write(`would delete: ${ref}\n`);
    return;
  }
  if (!secret) throw new Error("key material required to delete the post");
  const transport = await openTransport({
    secretKeyHex: secret,
    homeserverPk: process.env.JEB_HOMESERVER?.trim() ?? "",
    signupToken: process.env.JEB_SIGNUP_TOKEN?.trim() || undefined,
    testnet: process.env.JEB_TESTNET === "1",
    ...writerConfig,
    expectedBotPk: configuredBotPk,
  });
  const deleted = await deleteOwnedPost(transport, id);
  process.stdout.write(`deleted: ${deleted}\n`);
}

async function main(): Promise<void> {
  assertPostPublishAllowed({ contractMode: process.env.JEB_CONTRACT_MODE === "1", repliesSwitchOn: false });

  const deleteIdRaw = flagValue("--delete");
  if (deleteIdRaw !== undefined) {
    if (!dryRun) {
      const { repliesOn } = await loadWriteSwitches();
      assertPostPublishAllowed({ contractMode: false, repliesSwitchOn: repliesOn });
    }
    await deletePost(parseEditId(deleteIdRaw));
    return;
  }

  const filePath = flagValue("--file");
  if (!filePath) throw new Error("--file <path> is required");
  const kindOption = flagValue("--kind");
  let kind = parseKind(kindOption);
  const raw = await readFile(filePath, "utf8");
  let content = contentFromFile(raw, kind);
  // Register a file-backed signing key before the first outbound check.
  const secret = trySecret();
  // Outbound gate: refuse to put secret-shaped text under the bot key,
  // even by hand. Rule ids only; the matched text is never printed.
  assertOutboundClean(content);
  const attachPaths = flagValues("--attach");
  const editIdRaw = flagValue("--edit");
  const editId = editIdRaw === undefined ? undefined : parseStandalonePostId(editIdRaw);
  const keptRaw = flagValues("--keep-attachment");
  if (keptRaw.length > 0 && editId === undefined) throw new Error("--keep-attachment requires --edit");
  const clearAttachments = process.argv.includes("--clear-attachments");
  if (clearAttachments && !editId) throw new Error("--clear-attachments requires --edit");
  if (clearAttachments && (keptRaw.length || attachPaths.length)) {
    throw new Error("--clear-attachments cannot be combined with --attach or --keep-attachment");
  }
  assertAttachmentCount(attachPaths.length + keptRaw.length);

  const configuredBotPk = process.env.JEB_BOT_PK?.trim();
  const botPk = secret ? assertSigningKeyMatchesBotPk(secret, configuredBotPk) : configuredBotPk;
  if (!botPk || !/^[a-z0-9]{52}$/.test(botPk)) {
    throw new Error("bot id unknown: set key material (publisher env) or JEB_BOT_PK");
  }

  const writerConfig = writerConfigFromEnv();
  const epoch = writerConfig.writerEpoch;
  const uploads: MediaUpload[] = [];
  for (const attachPath of attachPaths) {
    const bytes = new Uint8Array(await readFile(attachPath));
    // Text/unknown payloads are secret-scanned before any PUT under the bot
    // key (recognized binary image types are exempt).
    assertUploadBytesClean(bytes);
    uploads.push(
      planMediaUpload(epoch, botPk, bytes, path.basename(attachPath), {
        maxBytes: MAX_ATTACHMENT_BYTES,
        label: "attachment",
      }),
    );
  }
  const kept = keptRaw.map((k) => ownMediaReference(k, botPk));
  let attachments = [...kept, ...uploads.map((u) => u.fileUrl)];
  const id = editId ?? allocateUniquePostId();
  if (epoch === "v0" && editId) {
    process.stderr.write("warning: v0 --edit writes a standalone post; editing a reply will drop its parent\n");
  }
  if (dryRun) {
    warnVoice(content);
    for (const upload of uploads) process.stdout.write(describeMedia(botPk, upload));
    if (epoch === "v1") {
      const preview = buildV1NewPost(botPk, { type: "standalone", kind, content, attachments, id });
      process.stdout.write(`${new TextDecoder().decode(preview.body)}\n`);
      process.stdout.write(editId ? `edit target: ${buildUri(botPk, "post", editId)}\n` : `path: ${preview.path}\n`);
    } else {
      const post = buildStandalonePost(botPk, content, kind, attachments, id);
      process.stdout.write(`${JSON.stringify(post.json, null, 2)}\npath: ${post.path}\n`);
    }
    return;
  }

  // An operator can pause during sign-in, the checks below or an upload.
  // Read the switches again directly before every write, as the publisher does.
  const assertWritable = async (): Promise<void> => {
    const { repliesOn, proactiveOn } = await loadWriteSwitches();
    assertPostPublishAllowed({
      contractMode: false,
      repliesSwitchOn: repliesOn,
      proactiveSwitchOn: proactiveOn,
    });
  };
  await assertWritable();
  if (!secret) throw new Error("key material required to publish the post");

  const transport = await openTransport({
    secretKeyHex: secret,
    homeserverPk: process.env.JEB_HOMESERVER?.trim() ?? "",
    signupToken: process.env.JEB_SIGNUP_TOKEN?.trim() || undefined,
    testnet: process.env.JEB_TESTNET === "1",
    ...writerConfig,
    expectedBotPk: configuredBotPk,
  });
  if ((await getWriterEpoch(transport)) !== epoch) throw new Error("writer epoch changed before publish");
  let expectedHead: string | undefined;
  if (epoch === "v1" && editId) {
    const current = await transport.postHead?.(editId);
    if (!current) throw new Error("v1 edit requires an existing post head");
    expectedHead = current.path;
    const at = `pubky://${botPk}${current.path}`;
    const head = decodeObject(at, current.body ?? new TextEncoder().encode(JSON.stringify(current.json)), "post");
    if (kindOption === undefined) {
      if (head.kind !== "article" && head.kind !== "note")
        throw new Error(`cannot edit ${head.kind} as text without --kind`);
      kind = head.kind === "article" ? "long" : "short";
      content = contentFromFile(raw, kind);
      assertOutboundClean(content);
    }
    if (!clearAttachments && !attachments.length) attachments = head.attachments.map((a) => a.uri);
  }
  warnVoice(content);
  const op: PostWrite = { type: "standalone", kind, content, attachments, id, edit: Boolean(editId) };
  const target = await prepareWrite(transport, op, epoch);
  if (expectedHead && target.base !== expectedHead) throw new Error("post changed while preparing the edit");
  for (const upload of uploads) {
    await putMedia(transport, upload, assertWritable);
    process.stdout.write(`file uri: ${upload.fileUrl}\n`);
  }
  const post = await writePrepared(transport, op, target, false, undefined, undefined, assertWritable);
  const appLink = postAppUrl(botPk, id);
  process.stdout.write(`${post.uri}\n`);
  process.stdout.write(`${appLink}\n`);
}

async function run(): Promise<void> {
  try {
    await main();
  } finally {
    await switchStore?.close().catch(() => {});
  }
}

run()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
