#!/usr/bin/env npx tsx
/**
 * Operator tool: publish Jeb's transparent bot profile
 * under the bot key in its configured writer epoch.
 *
 *   npm run profile:publish            # PUT via the SDK
 *   npm run profile:publish -- --dry-run   # print the JSON, no network, no key needed
 *   npm run profile:publish -- --dry-run --image ./avatar.png
 *
 * Links come from JEB_SOURCE_URL (source repo) and JEB_HOW_I_WORK_POST_URI
 * (or JEB_POLICY_URL, or --how-i-work <uri>) for the How I work post
 * (content/announcement.json).
 * --how-i-work without a URI fails. Copy from JEB_PROFILE_NAME /
 * JEB_PROFILE_BIO / JEB_PROFILE_STATUS. Key loading is in src/signing-key.ts.
 * Refuses under JEB_CONTRACT_MODE=1 and under the replies/global kill switches.
 *
 * --image-uri <uri> reuses a public file owned by the bot.
 * --image <path> accepts an image up to 1 MiB. v0 writes a blob and file descriptor.
 * v1 writes the image bytes once at a content-addressed public file URI.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Store } from "../apps/jeb/src/db.js";
import { assertSigningKeyMatchesBotPk, getWriterEpoch, openTransport } from "../apps/jeb/src/homeserver.js";
import { secretFromEnv } from "../apps/jeb/src/signing-key.js";
import {
  assertProfilePublishAllowed,
  buildBotProfile,
  MAX_AVATAR_BYTES,
  resolveHowIWorkPostUri,
  writeV1BotProfile,
} from "../apps/jeb/src/profile.js";
import { loadRuntimePersona } from "../apps/jeb/src/personas/runtime.js";
import {
  assertUploadBytesClean,
  describeMedia,
  ownMediaReference,
  planMediaUpload,
  putMedia,
  type MediaUpload,
} from "../apps/jeb/src/upload.js";
import { writerConfigFromEnv } from "../apps/jeb/src/writer-config.js";
import { assertOutboundClean } from "../apps/jeb/src/outbound-gate.js";
import { envSwitchOn } from "../apps/jeb/src/switches.js";

const dryRun = process.argv.includes("--dry-run");

function flagValue(name: string, what: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  if (!v || v.startsWith("--")) throw new Error(`${name} requires ${what}`);
  return v;
}

function trySecret(): string | undefined {
  try {
    return secretFromEnv();
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  assertProfilePublishAllowed({ contractMode: process.env.JEB_CONTRACT_MODE === "1", repliesSwitchOn: false });

  const secret = dryRun ? trySecret() : secretFromEnv();
  const configuredBotPk = process.env.JEB_BOT_PK?.trim();
  const botPk = secret ? assertSigningKeyMatchesBotPk(secret, configuredBotPk) : configuredBotPk;
  if (!botPk || !/^[a-z0-9]{52}$/.test(botPk)) {
    throw new Error("bot id unknown: set key material (publisher env) or JEB_BOT_PK");
  }

  const persona = loadRuntimePersona({
    appUrl: process.env.JEB_APP_URL?.trim().replace(/\/$/, "") || "https://pubky.app",
  });
  const copy = persona.snapshot.profile;
  const imagePath = flagValue("--image", "a file path");
  const howIWorkRequested = process.argv.includes("--how-i-work");
  const configuredPolicy = (process.env.JEB_HOW_I_WORK_POST_URI ?? process.env.JEB_POLICY_URL)?.trim();
  const policyUrl = resolveHowIWorkPostUri({
    cliUri: howIWorkRequested
      ? flagValue("--how-i-work", "a pubky:// or https:// URI")
      : configuredPolicy
        ? undefined
        : persona.policyUrl,
    requested: howIWorkRequested,
  });
  const writerConfig = writerConfigFromEnv();
  const epoch = writerConfig.writerEpoch;
  const imageUri = flagValue("--image-uri", "an existing public file URI under the bot key");
  if (imagePath && imageUri) throw new Error("use --image or --image-uri, not both");
  const keptImage = imageUri ? ownMediaReference(imageUri, botPk) : null;
  let avatar: MediaUpload | undefined;
  if (imagePath) {
    const bytes = new Uint8Array(await readFile(imagePath));
    // Text/unknown payloads are secret-scanned before any PUT under the bot
    // key (recognized binary image types are exempt).
    assertUploadBytesClean(bytes);
    avatar = planMediaUpload(epoch, botPk, bytes, path.basename(imagePath), {
      maxBytes: MAX_AVATAR_BYTES,
      label: "avatar",
    });
  }

  const profile = buildBotProfile(
    botPk,
    {
      sourceUrl: process.env.JEB_SOURCE_URL?.trim() || undefined,
      policyUrl,
    },
    { name: copy.name, bio: copy.bio, status: copy.status, image: avatar?.fileUrl ?? keptImage },
    epoch,
  );
  // Outbound gate: refuse to put secret-shaped text under the bot key,
  // even by hand. Rule ids only; the matched text is never printed.
  assertOutboundClean(JSON.stringify(profile.json));

  if (dryRun) {
    if (avatar) process.stdout.write(describeMedia(botPk, avatar));
    process.stdout.write(`${JSON.stringify(profile.json, null, 2)}\n`);
    return;
  }

  let repliesOn = envSwitchOn("replies") || envSwitchOn("global");
  const dbUrl = process.env.DATABASE_URL?.trim();
  if (!repliesOn && dbUrl) {
    const store = new Store(dbUrl);
    try {
      await store.migrate();
      repliesOn = await store.switchOn("replies");
    } finally {
      await store.close();
    }
  }
  assertProfilePublishAllowed({ contractMode: false, repliesSwitchOn: repliesOn });
  if (!secret) throw new Error("key material required to publish the profile");

  const transport = await openTransport({
    secretKeyHex: secret,
    homeserverPk: process.env.JEB_HOMESERVER?.trim() ?? "",
    signupToken: process.env.JEB_SIGNUP_TOKEN?.trim() || undefined,
    testnet: process.env.JEB_TESTNET === "1",
    ...writerConfig,
    expectedBotPk: configuredBotPk,
  });
  if ((await getWriterEpoch(transport)) !== epoch) throw new Error("writer epoch changed before publishing profile");
  if (epoch === "v1") {
    await writeV1BotProfile(transport, profile, avatar);
  } else {
    if (avatar) await putMedia(transport, avatar);
    await transport.putJson(profile.path, profile.json);
    const read = await transport.getJson(profile.path);
    if (!read || typeof read !== "object") throw new Error("profile readback failed");
  }
  if (avatar) process.stdout.write(`file uri: ${avatar.fileUrl}\n`);
  process.stdout.write(`profile published at ${profile.url}\n`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
