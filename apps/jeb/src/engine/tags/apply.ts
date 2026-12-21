import { buildTag, buildUri } from "pubky-social-specs";
import { getWriterEpoch } from "../publish/homeserver.js";
import { isStorageNotFound, type WriterEpoch } from "../publish/writer-epoch.js";
import { PubkySpecsBuilder } from "pubky-app-specs";
import type { Transport } from "../publish/homeserver.js";
import { enqueuePostTag, type ReplyTagOptions } from "../publish/publisher.js";
import { StoppingError } from "@pubky/bot-kit/shutdown";
import { parsePostUri, postIdentityKey } from "@pubky/bot-kit/types";
import { isValidOpenTagLabel, rejectOpenTagReason } from "@pubky/bot-kit/tags/policy";
import { AUTO_ARTIFACT_APPROVER } from "./approval.js";
import type { TagStore } from "./tag-store.js";

export type ApplyTagsMode = "artifact";

export type ApplyTagsInput = {
  targetUri: string;
  labels: string[];
  mode: ApplyTagsMode;
  approvedBy?: string;
  personTokens?: string[];
};

export type ApplyTagsResult = { inserted: boolean };

export type ApplyTagsDeps = {
  store: Pick<TagStore, "insertArtifactTag" | "botRepliedTo">;
};

function assertOpenLabels(labels: string[], personTokens?: readonly string[]): void {
  const seen = new Set<string>();
  for (const label of labels) {
    if (seen.has(label)) continue;
    seen.add(label);
    const reason = rejectOpenTagReason(label, { personTokens });
    if (reason) throw new Error(`invalid tag label: ${JSON.stringify(label)} (${reason})`);
  }
}

/**
 * Builds and PUTs one tag per label on `replyUri`, returning the tag URIs.
 *
 * Hard rule: only ever the bot's own reply — the URI author must equal the
 * transport's bot key, checked before any PUT. Re-PUT is idempotent: the tag
 * id is a hash of uri+label, so a retry overwrites the same object.
 */
export async function putReplyTags(
  transport: Transport,
  replyUri: string,
  labels: string[],
  opts?: ReplyTagOptions & { vocab?: readonly string[] },
): Promise<string[]> {
  const { author } = parsePostUri(replyUri);
  if (author.toLowerCase() !== transport.botPk.toLowerCase()) {
    throw new Error("refusing to tag a post not authored by the bot key");
  }
  const epoch = await getWriterEpoch(transport);
  const uris: string[] = [];
  const seen = new Set<string>();
  for (const label of labels) {
    if (seen.has(label)) continue;
    seen.add(label);
    if (opts?.stopping?.()) throw new StoppingError();
    if (!isValidOpenTagLabel(label)) throw new Error(`invalid tag label: ${JSON.stringify(label)}`);
    if (opts?.vocab && opts.vocab.length > 0 && !(opts.vocab as readonly string[]).includes(label)) {
      throw new Error(`tag label not in vocabulary: ${JSON.stringify(label)}`);
    }
    const tag = artifactTagObject(transport.botPk, replyUri, label, opts?.vocab, epoch);
    // A pause can arrive during the epoch probe or a preceding label's PUT.
    await opts?.beforePut?.();
    if (opts?.stopping?.()) throw new StoppingError();
    await transport.putJson(tag.path, tag.json);
    opts?.onProgress?.();
    uris.push(tag.url);
  }
  return uris;
}

export function artifactTagObject(
  botPk: string,
  postUri: string,
  label: string,
  _vocab?: readonly string[],
  epoch: WriterEpoch = "v0",
): { path: string; url: string; json: unknown } {
  const { author, postId } = parsePostUri(postUri);
  if (!isValidOpenTagLabel(label)) throw new Error(`invalid tag label: ${JSON.stringify(label)}`);
  if (epoch === "v1") {
    // The migrator rewrites post targets to their stable v1 reference before hashing the tag id.
    const tag = buildTag(botPk, buildUri(author, "post", postId), label);
    return { path: tag.path, url: tag.url, json: JSON.parse(new TextDecoder().decode(tag.body)) };
  }
  const specs = new PubkySpecsBuilder(botPk);
  // Older approvals can contain padding. The v0 SDK already strips accepted
  // padding before hashing, but rejects a leading BOM. Keep the epoch spelling.
  const { tag, meta } = specs.createTag(postUri.trim(), label);
  return { path: meta.path, url: meta.url, json: tag.toJson() };
}

export async function putArtifactTag(
  transport: Transport,
  postUri: string,
  label: string,
  vocab?: readonly string[],
  beforePut?: () => Promise<void>,
): Promise<string> {
  const epoch = await getWriterEpoch(transport);
  const built = artifactTagObject(transport.botPk, postUri, label, vocab, epoch);
  await beforePut?.();
  await transport.putJson(built.path, built.json);
  return built.url;
}

export async function deleteArtifactTag(
  transport: Transport,
  postUri: string,
  label: string,
  vocab?: readonly string[],
): Promise<string> {
  const epoch = await getWriterEpoch(transport);
  const built = artifactTagObject(transport.botPk, postUri, label, vocab, epoch);
  // A migrated tag can still have its original v0 file; either spelling of the target
  // was legal before migration. Remove those copies before the indexed v1 file.
  const paths = new Set<string>();
  if (epoch === "v1") {
    const { author, postId } = parsePostUri(postUri);
    for (const target of [postIdentityKey(postUri), buildUri(author, "post", postId)]) {
      paths.add(artifactTagObject(transport.botPk, target, label, vocab, "v0").path);
    }
  }
  paths.add(built.path);
  for (const path of paths) {
    try {
      await transport.deleteJson(path);
    } catch (error) {
      if (!isStorageNotFound(error)) throw error;
    }
  }
  return built.path;
}

/**
 * Approval gate for artifact tags. It only queues: every tag PUT goes through
 * the publisher (`tagOne` / `applyArtifactTagOne`), which checks the pause
 * switches immediately before the write.
 *
 * Operator `approvedBy` is required unless Jeb already replied to the target
 * (`botRepliedTo`); then `approved_by` is the auto sentinel, which the
 * publisher verifies against a confirmed reply before signing.
 */
export async function applyTags(input: ApplyTagsInput, deps: ApplyTagsDeps): Promise<ApplyTagsResult> {
  parsePostUri(input.targetUri);
  assertOpenLabels(input.labels, input.personTokens);
  let approvedBy = (input.approvedBy ?? "").trim();
  if (!approvedBy) {
    if (await deps.store.botRepliedTo?.(input.targetUri)) approvedBy = AUTO_ARTIFACT_APPROVER;
    else throw new Error("approvedBy is required");
  }

  let inserted = false;
  for (const label of new Set(input.labels)) {
    const queued = await enqueuePostTag(
      deps.store,
      { postUri: input.targetUri, label, approvedBy },
      isValidOpenTagLabel,
    );
    if (queued.inserted) inserted = true;
  }
  return { inserted };
}
