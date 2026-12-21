import { createHash } from "node:crypto";
import type { Server } from "node:http";
import { isValidTagLabel } from "../tags/suggest.js";
import { parsePostUri } from "@pubky/bot-kit/types";
import { assertSigningKeyMatchesBotPk, existingReply, openTransport, type Transport } from "./homeserver.js";
import { getWriterEpoch, WriterEpochUnavailable, type WriterEpoch } from "./writer-epoch.js";
import {
  PublishReconciliationRequired,
  prepareWrite,
  writePrepared,
  type PostWrite,
  type WriteTarget,
} from "./post-write.js";
import { log, withMention } from "@pubky/bot-kit/log";
import { classifyAuthFailure, isAuthError, PublisherAuthError } from "../security/auth-error.js";
import { assertNoPublisherForbiddenEnv } from "../security/keys.js";
import { scanForSecrets, SECRET_DECLINE_REPLY } from "@pubky/bot-kit/security/secret-scrub";
import { awaitWithGrace, StoppingError } from "@pubky/bot-kit/shutdown";
import {
  assertAttachmentCount,
  buildQueuedCollection,
  buildStandalonePost,
  collectionMentionKey,
  parseStandalonePostId,
  type CollectionLayout,
  type StandalonePostKind,
} from "./post.js";
import {
  ARTIFACT_TAG_UNANSWERED_BACKOFF_MS,
  getPublishRequestPostId,
  type CollectionQueue,
  type LockedArtifactTag,
  type StandalonePublication,
  type PublishStore,
  type Queryable,
} from "./publish-store.js";
import { requireValidPersistedPostId, reuseValidPersistedPostId } from "./persisted-post-id.js";
import { MAX_OPEN_TAGS, recordOpenTagDenial, rejectOpenTagReason } from "@pubky/bot-kit/tags/policy";
import { autoArtifactSourceMention, isAutoArtifactApprover } from "../tags/approval.js";

export { ARTIFACT_TAG_UNANSWERED_BACKOFF_MS };
export { PersistedPostIdError } from "./persisted-post-id.js";
/** After this wall-clock age, an unanswered auto tag fails instead of deferring. */
export const ARTIFACT_TAG_UNANSWERED_DEADLINE_MS = 600_000;

export type { PublishStore, PublishClaimRow, PublishPausedScopes, PublishRequestInsert } from "./publish-store.js";

export type PublishGateConfig = {
  disabledEnv: boolean;
  selfTags?: boolean;
};

export type PublishLoopConfig = PublishGateConfig & {
  databaseUrl: string;
  nexusUrl: string;
  writerEpoch: WriterEpoch;
  secretKeyHex?: string;
  homeserverPk?: string;
  signupToken?: string;
  testnet?: boolean;
  botPk?: string;
  port?: number;
  bind?: string;
  adminPort?: number;
  adminToken?: string;
  maxPublishAttempts: number;
  publishStaleMs?: number;
};

export type OutboundScanHit = { rule: string };
export type OutboundScanResult = { clean: boolean; hits: OutboundScanHit[] };

/**
 * Jeb supplies the tag vocabulary, outbound checks and metrics at startup.
 */
export type PublishHooks = {
  envSwitchOn: (name: "replies" | "global" | "proactive" | "weekly" | "collections") => boolean;
  incrementSecurityEvent: (rule: string) => void;
  incrementReplies: (kind: "standalone" | "answer") => void;
  incrementMentions: (status: "processed") => void;
  incrementAuthFailed: () => void;
  scanOutboundText: (text: string) => OutboundScanResult;
  secretDeclineReply?: string;
  putReplyTags: (transport: Transport, replyUri: string, labels: string[], opts?: ReplyTagOptions) => Promise<string[]>;
  putArtifactTag: (
    transport: Transport,
    postUri: string,
    label: string,
    beforePut?: () => Promise<void>,
  ) => Promise<string>;
  deleteArtifactTag: (transport: Transport, postUri: string, label: string) => Promise<string>;
  isArtifactTagLabel: (label: string) => boolean;
  tagMaxAttempts: number;
  /** Same list passed into `tagOne` (`opts.tagVocabulary`). Empty = open vocabulary. */
  tagVocabulary: readonly string[];
  /** Best effort after commit. Durable state belongs in markPublishDone. */
  onStandalonePublished?: (info: StandalonePublication) => Promise<void>;
  verifyInteraction?: (
    sourceUri: string,
    targetUri: string,
    botPk: string,
  ) => Promise<"allowed" | "pending" | "unrelated">;
  /** Extra person/pubky tokens for open-tag denylist at the signing boundary. */
  openTagPersonTokens?: () => Promise<readonly string[]> | readonly string[];
  /** True when `weekly_posts.mention_key` matches this standalone row. */
  weeklyOriginExists?: (mentionKey: string) => Promise<boolean>;
  validatePersonaSnapshot?: (snapshot: unknown) => boolean;
  /** Publishing persona `global` OR stage switch; ORed with the fleet gates. */
  personaSwitchOn?: (
    stage: "replies" | "tags",
    locked?: Pick<LockedArtifactTag, "personaSwitchOn">,
  ) => Promise<boolean>;
};

export type ReplyTagOptions = {
  stopping?: () => boolean;
  onProgress?: () => void;
  beforePut?: () => Promise<void>;
};

export type TagOneOptions = {
  stopping?: () => boolean;
  /** Categories available to this publisher. */
  tagVocabulary: readonly string[];
};

export type PublishLoopDeps = {
  createStore: (databaseUrl: string) => PublishStore;
  listenHealth: (
    port: number,
    lastPoll: () => number | null,
    host?: string,
    extra?: () => Record<string, unknown> | Promise<Record<string, unknown>>,
  ) => Server;
  listenAdmin: (port: number, token: string | undefined, store: PublishStore, host?: string) => Server;
  closeServer: (server: Server | null) => Promise<void>;
  hooks: PublishHooks;
  transport?: Transport;
  onStart?: (store: PublishStore, botPk: string) => Promise<void>;
};

export function validatePublishShape(row: {
  mention_key: string;
  parent_uri: string;
  content: string;
  standalone?: boolean;
}): void {
  if (row.content.length > 50_000) throw new Error("content exceeds 50000");
  if (row.standalone) return;
  parsePostUri(row.parent_uri);
  if (row.mention_key !== row.parent_uri) {
    parsePostUri(row.mention_key);
  }
}

export async function hardPauseActive(
  store: Pick<PublishStore, "killSwitchOn" | "globalSwitchOn">,
  cfg: PublishGateConfig,
  envSwitchOn: PublishHooks["envSwitchOn"],
): Promise<boolean> {
  if (cfg.disabledEnv || envSwitchOn("global")) return true;
  if (store.killSwitchOn && (await store.killSwitchOn())) return true;
  if (store.globalSwitchOn && (await store.globalSwitchOn())) return true;
  return false;
}

export async function repliesBlocked(
  store: Pick<PublishStore, "switchOn">,
  cfg: PublishGateConfig,
  envSwitchOn: PublishHooks["envSwitchOn"],
): Promise<boolean> {
  return cfg.disabledEnv || envSwitchOn("replies") || envSwitchOn("global") || (await store.switchOn("replies"));
}

export async function personaStageBlocked(
  hooks: Pick<PublishHooks, "personaSwitchOn">,
  stage: "replies" | "tags",
): Promise<boolean> {
  return hooks.personaSwitchOn ? hooks.personaSwitchOn(stage) : false;
}

export async function proactiveBlocked(
  store: Pick<PublishStore, "switchOn">,
  cfg: PublishGateConfig,
  envSwitchOn: PublishHooks["envSwitchOn"],
): Promise<boolean> {
  return cfg.disabledEnv || envSwitchOn("proactive") || envSwitchOn("global") || (await store.switchOn("proactive"));
}

export async function weeklyBlocked(
  store: Pick<PublishStore, "switchOn">,
  cfg: PublishGateConfig,
  envSwitchOn: PublishHooks["envSwitchOn"],
): Promise<boolean> {
  return cfg.disabledEnv || envSwitchOn("weekly") || envSwitchOn("global") || (await store.switchOn("weekly"));
}

export async function collectionsBlocked(
  store: Pick<PublishStore, "switchOn">,
  cfg: PublishGateConfig,
  envSwitchOn: PublishHooks["envSwitchOn"],
): Promise<boolean> {
  return (
    cfg.disabledEnv || envSwitchOn("collections") || envSwitchOn("global") || (await store.switchOn("collections"))
  );
}

function standaloneSeed(opts: {
  content: string;
  kind: StandalonePostKind;
  attachments?: string[];
  collectionId?: string | null;
}): string {
  return JSON.stringify({
    content: opts.content,
    kind: opts.kind,
    attachments: opts.attachments ?? [],
    collectionId: opts.collectionId ?? null,
  });
}

/** Content-seed hash used as the standalone `mention_key` (`standalone:<sha256>`). */
export function standaloneMentionKey(opts: {
  content: string;
  kind: StandalonePostKind;
  attachments?: string[];
  collectionId?: string | null;
}): string {
  return `standalone:${createHash("sha256").update(standaloneSeed(opts)).digest("hex")}`;
}

export function standalonePostId(opts: {
  botPk: string;
  content: string;
  kind: StandalonePostKind;
  attachments?: string[];
}): string {
  return buildStandalonePost(opts.botPk, opts.content, opts.kind, opts.attachments ?? null).id;
}

export async function enqueueStandalonePost(
  store: PublishStore,
  opts: {
    content: string;
    kind: StandalonePostKind;
    botPk?: string;
    attachments?: string[];
    collectionId?: string | null;
    approvedBy: string;
    categories?: string[];
    client?: Queryable;
  },
): Promise<{ mentionKey: string; postId: string; inserted: boolean }> {
  const approvedBy = opts.approvedBy.trim();
  if (!approvedBy) throw new Error("approvedBy is required");
  if (opts.kind !== "short" && opts.kind !== "long") throw new Error("kind must be short or long");
  if (opts.attachments) assertAttachmentCount(opts.attachments.length);
  const postId = standalonePostId({
    botPk: opts.botPk ?? "a".repeat(52),
    content: opts.content,
    kind: opts.kind,
    attachments: opts.attachments,
  });
  const mentionKey = standaloneMentionKey(opts);
  const inserted = await store.insertPublishRequest({
    mentionKey,
    parentUri: mentionKey,
    content: opts.content,
    evidenceId: null,
    standalone: true,
    postKind: opts.kind,
    attachments: opts.attachments ?? null,
    collectionId: opts.collectionId ?? null,
    approvedBy,
    categories: opts.categories ?? [],
    replacePostId: postId,
    client: opts.client,
  });
  if (inserted) return { mentionKey, postId, inserted };
  const persisted = opts.client
    ? await getPublishRequestPostId(opts.client, mentionKey)
    : await store.getPublishRequestPostId(mentionKey);
  return { mentionKey, postId: requireValidPersistedPostId(mentionKey, persisted), inserted };
}

type CollectionUpsert = {
  botPk?: string;
  title: string;
  description: string;
  itemUris: string[];
  layout?: CollectionLayout;
  approvedBy: string;
};

/** Queue an operator-approved collection under its stable title lock. */
export async function enqueueCollectionUpsert(store: PublishStore, opts: CollectionUpsert) {
  return store.withCollectionUpdate(collectionMentionKey(opts.title), (queue) =>
    enqueueLockedCollectionUpsert(queue, opts),
  );
}

/** Caller holds the title lock. A refused insert must roll back supersession and membership together. */
export async function enqueueLockedCollectionUpsert(queue: CollectionQueue, opts: CollectionUpsert) {
  const approvedBy = opts.approvedBy.trim();
  if (!approvedBy) throw new Error("approvedBy is required");
  const built = buildQueuedCollection(opts.botPk ?? "a".repeat(52), opts);
  const title = opts.title.trim();
  const mentionKey = collectionMentionKey(title);
  const persisted = await queue.getPublishRequestPostId(mentionKey);
  const postId = reuseValidPersistedPostId(persisted, built.id);
  await queue.supersedePublishForReplace(mentionKey);
  const inserted = await queue.insertPublishRequest({
    mentionKey,
    parentUri: mentionKey,
    content: built.content,
    evidenceId: null,
    standalone: true,
    postKind: "collection",
    collectionId: title,
    approvedBy,
    replacePostId: postId,
  });
  if (!inserted) throw new Error("collection publish request was not inserted");
  return { mentionKey, postId, inserted, content: built.content };
}

export async function enqueuePostTag(
  store: Pick<PublishStore, "insertArtifactTag">,
  opts: { postUri: string; label: string; approvedBy: string },
  isArtifactTagLabel: (label: string) => boolean,
): Promise<{ inserted: boolean }> {
  parsePostUri(opts.postUri);
  const approvedBy = opts.approvedBy.trim();
  if (!approvedBy) throw new Error("approvedBy is required");
  if (!isArtifactTagLabel(opts.label)) {
    throw new Error(`invalid tag label: ${JSON.stringify(opts.label)}`);
  }
  const inserted = await store.insertArtifactTag({
    postUri: opts.postUri,
    label: opts.label,
    approvedBy,
  });
  return { inserted };
}

export async function revokePostTag(
  store: PublishStore,
  transport: Transport,
  opts: { postUri: string; label: string; approvedBy: string },
  hooks: Pick<PublishHooks, "isArtifactTagLabel" | "deleteArtifactTag">,
): Promise<void> {
  parsePostUri(opts.postUri);
  const approvedBy = opts.approvedBy.trim();
  if (!approvedBy) throw new Error("approvedBy is required");
  if (!hooks.isArtifactTagLabel(opts.label)) {
    throw new Error(`invalid tag label: ${JSON.stringify(opts.label)}`);
  }
  await store.withArtifactTag(opts.postUri, opts.label, async (tag) => {
    if (!tag) throw new Error("no artifact tag approval row to revoke; apply the tag first, then revoke");
    await tag.beginRevocation();
    for (const target of tag.source_uris) await hooks.deleteArtifactTag(transport, target, opts.label);
    await tag.finishRevocation();
  });
  log.info({ uri: opts.postUri, label: opts.label, by: approvedBy }, "artifact tag revoked");
}

/** Thrown when the replies/global kill switch blocks a tag pass; never counted as a tag attempt. */
export class TagsBlockedError extends Error {}

/** Thrown when a kill switch blocks a publish pass; deferred without burning a retry attempt. */
export class PublishBlockedError extends Error {
  constructor(
    message: string,
    /** Overrides the default pause backoff of the deferral. */
    readonly backoffMs?: number,
  ) {
    super(message);
  }
}

export async function tagOne(
  store: PublishStore,
  transport: Transport,
  cfg: PublishGateConfig,
  row: { id: number; mention_key: string; reply_uri: string; categories: string[] },
  opts: TagOneOptions,
  hooks: PublishHooks,
): Promise<void> {
  const stopping = opts.stopping ?? (() => false);
  if (stopping()) return;
  if (cfg.selfTags === false) return;
  const lg = withMention(row.mention_key);
  if (row.categories.length === 0) {
    if (stopping()) return;
    await store.markTagsDone(row.id, []);
    return;
  }
  if (await repliesBlocked(store, cfg, hooks.envSwitchOn)) throw new TagsBlockedError("replies switch on");
  if (await personaStageBlocked(hooks, "tags")) throw new TagsBlockedError("persona tags switch on");
  if (stopping()) return;
  const personTokens = (await hooks.openTagPersonTokens?.()) ?? [];
  const cleanLabels: string[] = [];
  for (const label of row.categories) {
    const denied = rejectOpenTagReason(label, {
      personTokens,
      incrementSecurityEvent: hooks.incrementSecurityEvent,
    });
    if (denied) {
      recordOpenTagDenial(denied, hooks.incrementSecurityEvent);
      lg.warn({ event: "security_event", reason: denied }, "open-tag denylist dropped outbound tag label");
      continue;
    }
    const scan = scanForSecrets(label);
    if (scan.clean) {
      cleanLabels.push(label);
      continue;
    }
    const rules = scan.hits.map((h) => h.rule);
    for (const rule of rules) hooks.incrementSecurityEvent(rule);
    lg.warn({ event: "security_event", rules }, "secret-scrubber dropped outbound tag label");
  }
  if (cleanLabels.length === 0) {
    if (stopping()) return;
    await store.markTagsDone(row.id, []);
    return;
  }
  try {
    const standaloneSelf = /^(?:weekly-recovery:)?standalone:/.test(row.mention_key);
    for (const label of cleanLabels) {
      if (opts.tagVocabulary.length > 0 && (opts.tagVocabulary as readonly string[]).includes(label)) continue;
      if (opts.tagVocabulary.length === 0 && hooks.isArtifactTagLabel(label)) continue;
      if (standaloneSelf && isValidTagLabel(label)) continue;
      if (opts.tagVocabulary.length > 0) {
        throw new Error(`tag label not in vocabulary: ${JSON.stringify(label)}`);
      }
      throw new Error(`invalid tag label: ${JSON.stringify(label)}`);
    }
    // Keep all local categories for collection routing. Only sign the first distinct safe labels.
    const labels = [...new Set(cleanLabels)].slice(0, MAX_OPEN_TAGS);
    const uris = await hooks.putReplyTags(transport, row.reply_uri, labels, { stopping });
    if (stopping()) return;
    await store.markTagsDone(row.id, uris);
    lg.info({ tag_uris: uris }, "reply tags published");
  } catch (e) {
    if (e instanceof StoppingError || stopping()) return;
    if (e instanceof WriterEpochUnavailable || e instanceof TagsBlockedError) throw e;
    await store.markTagRetry(row.id, String(e));
    lg.warn({ err: String(e) }, "reply tag PUT failed");
  }
}

export async function applyArtifactTagOne(
  store: PublishStore,
  transport: Transport,
  cfg: PublishGateConfig,
  row: {
    id: number;
    post_uri: string;
    label: string;
    approved_by?: string | null;
    attempts?: number;
    claim_token?: number;
    created_at?: Date;
  },
  hooks: PublishHooks,
): Promise<void> {
  const approvedBy = typeof row.approved_by === "string" ? row.approved_by.trim() : "";
  if (!approvedBy) {
    await store.markArtifactTagFailed(row.id, "artifact tag requires approved_by", row.claim_token);
    log.error(
      { event: "security_event", reason: "missing_approved_by", uri: row.post_uri },
      "artifact tag refused: row has null/empty approved_by",
    );
    return;
  }
  if (isAutoArtifactApprover(approvedBy)) {
    const source = autoArtifactSourceMention(approvedBy, row.post_uri);
    const proof =
      source && hooks.verifyInteraction
        ? await hooks.verifyInteraction(source, row.post_uri, transport.botPk)
        : "unrelated";
    if (proof !== "allowed" && proof !== "pending") {
      await store.markArtifactTagFailed(row.id, "artifact tag outside verified interaction", row.claim_token);
      return;
    }
    if (proof === "pending") {
      const createdAt = row.created_at instanceof Date ? row.created_at : new Date();
      if (Date.now() - createdAt.getTime() >= ARTIFACT_TAG_UNANSWERED_DEADLINE_MS) {
        await store.markArtifactTagFailed(
          row.id,
          "artifact tag waiting for published reply timed out",
          row.claim_token,
        );
        log.info({ uri: row.post_uri }, "artifact tag failed: unanswered past deadline");
        return;
      }
      await store.markArtifactTagDeferUnanswered(
        row.id,
        "artifact tag waiting for published reply",
        row.attempts,
        row.claim_token,
      );
      log.info({ uri: row.post_uri }, "artifact tag deferred: target not yet answered");
      return;
    }
  }
  if (!hooks.isArtifactTagLabel(row.label)) {
    await store.markArtifactTagFailed(row.id, "invalid tag label", row.claim_token);
    log.error(
      { event: "security_event", reason: "invalid_tag_label", uri: row.post_uri },
      "artifact tag refused: label failed open-vocabulary policy",
    );
    return;
  }
  const personTokens = (await hooks.openTagPersonTokens?.()) ?? [];
  const denied = rejectOpenTagReason(row.label, {
    personTokens,
    incrementSecurityEvent: hooks.incrementSecurityEvent,
  });
  if (denied) {
    recordOpenTagDenial(denied, hooks.incrementSecurityEvent);
    await store.markArtifactTagFailed(row.id, `open-tag denylist: ${denied}`, row.claim_token);
    log.error(
      { event: "security_event", reason: denied, uri: row.post_uri },
      "artifact tag refused: label failed open-tag denylist at signing boundary",
    );
    return;
  }
  const checkGates = async (locked?: LockedArtifactTag) => {
    // Reuse the lock holder's connection, including on the final check after reauthentication.
    const reader = locked ?? store;
    try {
      if (await repliesBlocked(reader, cfg, hooks.envSwitchOn)) throw new TagsBlockedError("replies switch on");
      if (await proactiveBlocked(reader, cfg, hooks.envSwitchOn)) throw new TagsBlockedError("proactive switch on");
      if (await hooks.personaSwitchOn?.("tags", locked)) throw new TagsBlockedError("persona tags switch on");
    } catch (error) {
      if (error instanceof TagsBlockedError) throw error;
      log.warn({ scope: "artifact", attempt: row.attempts }, "deferring tag write after failed pause check");
      throw new TagsBlockedError("tag pause check failed");
    }
  };
  await checkGates();
  const scan = scanForSecrets(row.label);
  if (!scan.clean) {
    const rules = scan.hits.map((h) => h.rule);
    for (const rule of rules) hooks.incrementSecurityEvent(rule);
    await store.markArtifactTagFailed(row.id, "secret-scrubber dropped outbound tag label", row.claim_token);
    log.warn({ event: "security_event", rules }, "secret-scrubber dropped outbound artifact tag");
    return;
  }
  await store.withArtifactTag(row.post_uri, row.label, async (tag) => {
    if (!tag || tag.id !== row.id || tag.status !== "publishing") return;
    const checkLocked = () => checkGates(tag);
    await checkLocked();
    if (row.attempts !== undefined) {
      await store.markArtifactTagSendStarted?.(row.id, row.attempts, row.claim_token);
    }
    const uri = await hooks.putArtifactTag(transport, tag.post_uri, row.label, checkLocked);
    if (await tag.markPublished(uri, row.claim_token))
      log.info({ uri: tag.post_uri, label: row.label }, "artifact tag published");
  });
}

export async function publishOne(
  store: PublishStore,
  transport: Transport,
  cfg: PublishGateConfig,
  row: {
    write_target?: WriteTarget | null;
    reconcile_only?: boolean;
    check_history?: boolean;
    resume_migration?: boolean;
    claim_token?: number;
    id: number;
    mention_key: string;
    parent_uri: string;
    content: string;
    attempts: number;
    fail_first_attempt: boolean;
    evidence_id?: number | null;
    scrubbed?: boolean;
    replace_post_id?: string | null;
    standalone?: boolean;
    post_kind?: string | null;
    attachments?: string[] | null;
    collection_id?: string | null;
    approved_by?: string | null;
    categories?: string[];
    persona_snapshot?: unknown;
  },
  hooks: PublishHooks,
  onProgress?: () => void,
): Promise<void> {
  const standalone = row.standalone === true;
  const lg = withMention(row.mention_key);
  validatePublishShape(row);
  if (!standalone) {
    if (hooks.validatePersonaSnapshot && !hooks.validatePersonaSnapshot(row.persona_snapshot)) {
      hooks.incrementSecurityEvent("persona_snapshot_invalid");
      await store.markPublishFailed(row.id, "invalid or missing persona snapshot", row.attempts, row.claim_token);
      lg.error(
        { event: "persona_snapshot_rejected", outcome: "invalid" },
        "publish refused: invalid or missing persona snapshot",
      );
      return;
    }
    const claimed = await store.get(row.mention_key);
    if (!claimed) throw new Error("mention_key not claimed");
    if (claimed.status === "published") {
      await store.markPublishDone(row.id, { attempt: row.attempts, claimToken: row.claim_token });
      return;
    }
    if (claimed.status === "skipped" || claimed.status === "failed") {
      await store.markPublishDone(row.id, { attempt: row.attempts, claimToken: row.claim_token });
      lg.info({ status: claimed.status }, "publish skipped: mention skipped or failed");
      return;
    }
  }

  const replaceId = row.replace_post_id?.trim().toUpperCase() || null;
  if (replaceId && !/^[A-Z0-9]{13}$/.test(replaceId)) {
    await store.markPublishFailed(row.id, "invalid replace_post_id shape", row.attempts, row.claim_token);
    lg.error(
      { event: "security_event", reason: "invalid_replace_post_id" },
      "publish refused: replace_post_id failed /^[A-Z0-9]{13}$/ shape check",
    );
    return;
  }
  if (standalone) {
    const approvedBy = typeof row.approved_by === "string" ? row.approved_by.trim() : "";
    if (!approvedBy) {
      await store.markPublishFailed(row.id, "standalone publish requires approved_by", row.attempts, row.claim_token);
      lg.error(
        { event: "security_event", reason: "missing_approved_by" },
        "publish refused: standalone row has null/empty approved_by",
      );
      return;
    }
    if (row.post_kind !== "collection") {
      const kind: StandalonePostKind = row.post_kind === "long" ? "long" : "short";
      const expectedKey = standaloneMentionKey({
        content: row.content,
        kind,
        attachments: row.attachments ?? undefined,
        collectionId: row.collection_id,
      });
      if (row.mention_key !== expectedKey && row.mention_key !== `weekly-recovery:${expectedKey}`) {
        await store.markPublishFailed(
          row.id,
          "standalone mention_key does not match content-seed hash",
          row.attempts,
          row.claim_token,
        );
        lg.error(
          { event: "security_event", reason: "mention_key_mismatch" },
          "publish refused: standalone mention_key does not match content-seed hash",
        );
        return;
      }
    }
    if (approvedBy === "weekly") {
      const exists = hooks.weeklyOriginExists ? await hooks.weeklyOriginExists(row.mention_key) : false;
      if (!exists) {
        await store.markPublishSendStarted?.(row.id, row.attempts, row.claim_token);
        await store.markPublishRetry(
          row.id,
          "weekly approved_by requires matching weekly_posts.mention_key",
          row.attempts,
          row.claim_token,
        );
        lg.error(
          { event: "security_event", reason: "weekly_origin_missing" },
          "publish deferred: approved_by=weekly without a matching weekly_posts row",
        );
        return;
      }
    }
    if (replaceId) {
      try {
        parseStandalonePostId(replaceId);
      } catch {
        await store.markPublishFailed(row.id, "invalid replace_post_id shape", row.attempts, row.claim_token);
        lg.error(
          { event: "security_event", reason: "invalid_replace_post_id" },
          "publish refused: replace_post_id is not a valid Pubky post id",
        );
        return;
      }
    }
  }

  const weeklyRow = standalone && (row.approved_by ?? "").trim() === "weekly";
  // Switch read failures are not failed PUTs. Defer through the existing
  // claim-token fence without persisting a driver error in last_error.
  const readGate = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch {
      lg.warn({ attempt: row.attempts }, "deferring publish after failed pause check");
      throw new PublishBlockedError("publish pause check failed");
    }
  };
  const pausedWriteReason = () =>
    readGate(async (): Promise<string | null> => {
      if ((await repliesBlocked(store, cfg, hooks.envSwitchOn)) || (await personaStageBlocked(hooks, "replies"))) {
        return "replies switch on";
      }
      if (weeklyRow && (await weeklyBlocked(store, cfg, hooks.envSwitchOn))) return "weekly switch on";
      if (standalone && !weeklyRow && (await proactiveBlocked(store, cfg, hooks.envSwitchOn)))
        return "proactive switch on";
      if (standalone && row.post_kind === "collection" && (await collectionsBlocked(store, cfg, hooks.envSwitchOn))) {
        return "collections switch on";
      }
      return null;
    });
  const checkWriteSwitches = async (): Promise<void> => {
    const reason = await pausedWriteReason();
    if (reason) throw new PublishBlockedError(reason);
  };

  // Hard pause (`JEB_DISABLED=1`, `global`, `kill_switch`, or persona `global`/`replies`)
  // defers with ZERO network I/O.
  const checkHardPause = async (): Promise<void> => {
    if (
      await readGate(
        async () =>
          (await hardPauseActive(store, cfg, hooks.envSwitchOn)) || (await personaStageBlocked(hooks, "replies")),
      )
    ) {
      throw new PublishBlockedError("replies switch on");
    }
  };
  await checkHardPause();

  // Soft pause (e.g. replies-only pause): defer with zero I/O when no target was
  // reserved yet; if a target IS already reserved (`row.write_target`), allow
  // read-only confirmation (`verifyOnly=true`) without issuing another PUT.
  const initialPauseReason = row.reconcile_only ? null : await pausedWriteReason();
  const pauseConfirmOnly = initialPauseReason !== null && Boolean(row.write_target);
  if (initialPauseReason !== null && !row.write_target) {
    throw new PublishBlockedError(initialPauseReason);
  }

  let renewed = false;
  const withSession = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof WriterEpochUnavailable || !isAuthError(error)) throw error;
      // An operator can pause during the failed request or the sign-in itself.
      await checkHardPause();
      if (renewed) throw new PublisherAuthError(String(error));
      renewed = true;
      try {
        await transport.reauth();
        await checkHardPause();
        return await operation();
      } catch (retryError) {
        if (!(retryError instanceof WriterEpochUnavailable) && isAuthError(retryError)) {
          await checkHardPause();
          throw new PublisherAuthError(String(retryError));
        }
        throw retryError;
      }
    }
  };
  const epoch = await withSession(() => getWriterEpoch(transport));
  onProgress?.();
  if (!standalone && !replaceId && !row.write_target && row.check_history !== false) {
    await store.markPublishSendStarted?.(row.id, row.attempts, row.claim_token);
    const found = await withSession(() => existingReply(transport, row.parent_uri, epoch, onProgress));
    if (found) {
      await store.markPublishDone(row.id, { attempt: row.attempts, claimToken: row.claim_token, replyUri: found });
      return;
    }
  }

  if (!row.reconcile_only && !pauseConfirmOnly) {
    await checkWriteSwitches();
    if (row.fail_first_attempt && row.attempts <= 1) {
      await store.markPublishSendStarted?.(row.id, row.attempts, row.claim_token);
      await store.clearFailFirst(row.id);
      throw new Error("fail_first_attempt");
    }
  } else if (!row.write_target) {
    throw new Error("publish attempts exhausted without a matching stored post");
  }

  const collection = standalone && row.post_kind === "collection";
  const decline = hooks.secretDeclineReply ?? SECRET_DECLINE_REPLY;
  let content = row.content;
  if (row.scrubbed) {
    if (collection) {
      await store.markPublishFailed(row.id, "secret-scrubber blocked collection upsert", row.attempts, row.claim_token);
      lg.warn(
        { event: "security_event" },
        "secret-scrubber blocked collection; decline is not a valid collection envelope",
      );
      return;
    }
    content = decline;
  } else {
    const scan = hooks.scanOutboundText(row.content);
    if (!scan.clean) {
      const rules = scan.hits.map((h) => h.rule);
      for (const rule of rules) hooks.incrementSecurityEvent(rule);
      lg.warn({ event: "security_event", rules }, "secret-scrubber blocked outbound reply");
      await store.markPublishScrubbed(row.id);
      await store.appendEvidenceSecurityEvents(row.evidence_id ?? null, rules);
      await store.setPublishCategories(row.id, ["declined"]);
      if (collection) {
        await store.markPublishFailed(
          row.id,
          "secret-scrubber blocked collection upsert",
          row.attempts,
          row.claim_token,
        );
        return;
      }
      content = decline;
    }
  }

  const putStarted = Date.now();
  let op: PostWrite;
  if (!standalone) {
    op = { type: "reply", parent: row.parent_uri, content, id: replaceId ?? undefined };
  } else {
    if (!replaceId) throw new Error("standalone publish requires replace_post_id");
    if (collection) {
      const envelope = JSON.parse(content) as {
        name?: string;
        description?: string;
        items?: string[];
        layout?: CollectionLayout;
      };
      if (typeof envelope.name !== "string" || !Array.isArray(envelope.items))
        throw new Error("collection content is not a valid envelope");
      op = {
        type: "collection",
        id: replaceId,
        collection: {
          title: envelope.name,
          description: envelope.description ?? "",
          itemUris: envelope.items,
          layout: envelope.layout,
        },
      };
    } else {
      op = {
        type: "standalone",
        id: replaceId,
        content,
        kind: row.post_kind === "long" ? "long" : "short",
        attachments: row.attachments ?? null,
      };
    }
  }

  const verifyOnly = Boolean(row.reconcile_only || pauseConfirmOnly);
  const candidate =
    row.write_target ?? (await withSession(() => prepareWrite(transport, op, epoch, undefined, onProgress)));
  if (!verifyOnly) {
    await checkWriteSwitches();
  }
  const target = verifyOnly
    ? candidate
    : await store.reserveWriteTarget(row.id, row.attempts, candidate, undefined, row.claim_token);
  onProgress?.();
  const moveUnusedTarget =
    row.resume_migration && !verifyOnly
      ? (next: WriteTarget) => store.reserveWriteTarget(row.id, row.attempts, next, target, row.claim_token)
      : undefined;

  const published = await withSession(async () => {
    await checkHardPause();
    const currentPause = row.reconcile_only ? null : await pausedWriteReason();
    if (currentPause !== null) {
      // Soft pause (including after a 401 reauth): read-only confirmation ONLY, never PUT.
      try {
        return await writePrepared(transport, op, target, true, undefined, onProgress);
      } catch (confirmErr) {
        if (
          confirmErr instanceof Error &&
          confirmErr.message === "publish attempts exhausted without a matching stored post"
        ) {
          throw new PublishBlockedError(currentPause, PUBLISH_CONFIRM_BACKOFF_MS);
        }
        throw confirmErr;
      }
    }
    return writePrepared(transport, op, target, Boolean(row.reconcile_only), moveUnusedTarget, onProgress, async () => {
      await checkHardPause();
      await checkWriteSwitches();
    });
  });

  const publishMs = Date.now() - putStarted;
  let article: StandalonePublication | "declined" | undefined;
  if (standalone && !collection) {
    article =
      row.scrubbed === true || content === decline
        ? "declined"
        : {
            approvedBy: row.approved_by?.trim() ?? "",
            uri: published.uri,
            postId: parsePostUri(published.uri).postId,
            kind: row.post_kind === "long" ? "long" : "short",
            content,
            categories: row.categories ?? [],
            requestId: row.id,
            mentionKey: row.mention_key,
          };
  }
  const completed = await store.markPublishDone(row.id, {
    attempt: row.attempts,
    claimToken: row.claim_token,
    replyUri: published.uri,
    standalone: article,
  });
  if (!completed) return;
  if (article && article !== "declined" && hooks.onStandalonePublished) {
    try {
      await hooks.onStandalonePublished(article);
    } catch (e) {
      lg.warn({ err: String(e) }, "onStandalonePublished hook failed after commit");
    }
  }
  await store.mergeEvidencePhaseMs(row.evidence_id ?? null, { publish: publishMs });
  hooks.incrementReplies(standalone ? "standalone" : "answer");
  hooks.incrementMentions("processed");
  lg.info({ reply_uri: published.uri, publish_ms: publishMs, standalone }, "published");
}

export const PUBLISH_TICK_MS = 40;
export const PUBLISH_IDLE_MAX_MS = 1_500;
export const PUBLISH_REAP_INTERVAL_MS = 15_000;
export const WRITER_EPOCH_PROBE_MS = 30_000;
/**
 * A paused row with a reserved target is read again from the homeserver and Nexus on
 * every claim, for as long as the pause lasts. Only an earlier worker's late PUT can
 * change the result, so read it less often than the 500 ms pause backoff.
 */
export const PUBLISH_CONFIRM_BACKOFF_MS = 5_000;
/** Minimum spacing between two "publisher tick failed" lines. */
export const TICK_FAILURE_LOG_MS = 60_000;

export async function runPublish(cfg: PublishLoopConfig, deps: PublishLoopDeps): Promise<() => Promise<void>> {
  assertNoPublisherForbiddenEnv();
  let botPk: string;
  if (!deps.transport) {
    if (!process.env.PUBKY_BOT_SECRET_KEY_HEX && !process.env.PUBKY_BOT_MNEMONIC && !cfg.secretKeyHex) {
      throw new Error("publish requires key material");
    }
    botPk = assertSigningKeyMatchesBotPk(cfg.secretKeyHex ?? "", cfg.botPk);
    log.info({ bot: botPk, verified_bot_pk: true }, "publisher signing identity verified");
  } else {
    botPk = deps.transport.botPk;
    if (!botPk || (cfg.botPk?.trim() && botPk !== cfg.botPk.trim())) {
      throw new Error("JEB_BOT_PK does not match transport public key");
    }
  }
  const store = deps.createStore(cfg.databaseUrl);
  try {
    await store.migrate(botPk);
    await deps.onStart?.(store, botPk);
  } catch (error) {
    await store.close();
    throw error;
  }
  let transport = deps.transport;
  let stopped = false;
  let authFailed = false;
  let epochPaused = false;
  let nextEpochProbeAt = 0;
  let hardPaused = false;
  let repliesPaused = false;
  let lastTickAt: number | null = null;
  // Only completed I/O counts. Startup and resume still need one full tick,
  // and a hung operation must age out even while the tick is in flight.
  const recordProgress = () => {
    if (lastTickAt !== null) lastTickAt = Date.now();
  };

  // An unexpected tick error, such as a database outage, is otherwise visible only as a
  // stale readiness poll. Log the error kind, never the driver message, and at most one
  // error line per interval even when ticks alternate between failing and passing.
  let failedTicks = 0;
  let tickFailureLoggedAt = -Infinity;
  let tickFailureOpen = false;
  const noteTickFailure = (error: unknown) => {
    failedTicks += 1;
    if (Date.now() - tickFailureLoggedAt < TICK_FAILURE_LOG_MS) return;
    tickFailureLoggedAt = Date.now();
    tickFailureOpen = true;
    const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
    log.error(
      {
        error: typeof name === "string" ? name : typeof error,
        code: typeof code === "string" ? code : undefined,
        failed_ticks: failedTicks,
      },
      "publisher tick failed",
    );
  };
  // failed_ticks counts consecutive failures, so every success resets it.
  const noteTickSuccess = () => {
    if (tickFailureOpen) {
      tickFailureOpen = false;
      log.info({ failed_ticks: failedTicks }, "publisher tick recovered");
    }
    failedTicks = 0;
  };

  // When the write that releases a claim fails, the row stays `publishing` until stale
  // recovery, which charges the attempt once a send has started. Say so and let the tick
  // move on.
  const release = async (queue: "publish" | "artifact", id: number, write: () => Promise<unknown>) => {
    try {
      await write();
    } catch {
      log.warn({ queue, id }, "claim release not written; stale recovery will reclaim the row");
    }
  };

  const hooks = deps.hooks;

  const refreshHardPause = async (): Promise<boolean> => {
    hardPaused = await hardPauseActive(store, cfg, hooks.envSwitchOn);
    if (hardPaused) {
      nextEpochProbeAt = 0;
      lastTickAt = null;
    }
    return hardPaused;
  };
  // Share the one-shot invitation across resumes. An unconfirmed signup may
  // already have created the account.
  const transportOptions = {
    secretKeyHex: cfg.secretKeyHex ?? "",
    homeserverPk: cfg.homeserverPk ?? "",
    signupToken: cfg.signupToken,
    beforeSignup: async () => {
      if (stopped) throw new PublishBlockedError("publisher stopping");
      if ((await refreshHardPause()) || stopped) throw new PublishBlockedError("signup paused");
    },
    testnet: cfg.testnet === true,
    nexusUrl: cfg.nexusUrl,
    writerEpoch: cfg.writerEpoch,
    expectedBotPk: botPk,
  };
  const signIn = async (phase: "startup" | "resume"): Promise<Transport | undefined> => {
    try {
      const session = await openTransport(transportOptions);
      authFailed = false;
      return session;
    } catch (e) {
      if (e instanceof PublishBlockedError) return;
      if (!authFailed) {
        log.error({ reason: classifyAuthFailure(e, botPk) }, "publisher auth failed");
        if (phase === "startup") process.exit(1);
        hooks.incrementAuthFailed();
      }
      // The parent does not restart this child. Keep health/admin live and
      // use the same retry interval as session renewal, without claiming work.
      authFailed = true;
    }
  };
  // Keep fail-fast sign-in on normal boot. A paused publisher can still serve
  // health and admin requests, then open its first session after resume.
  if (!transport && !(await refreshHardPause())) transport = await signIn("startup");
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tickInFlight: Promise<void> | null = null;
  const health =
    cfg.port && Number.isFinite(cfg.port)
      ? deps.listenHealth(
          cfg.port + 2,
          () => (stopped ? null : lastTickAt),
          cfg.bind,
          async () => {
            // Held requests wait for an operator and get no fallback reply. Null means the count failed.
            const held = await store.countHeldPublishes().catch(() => null);
            return {
              role: "publish",
              paused: hardPaused || repliesPaused,
              publisher_auth: authFailed ? "failed" : transport ? "ok" : hardPaused ? "paused" : "checking",
              writer_epoch: hardPaused || epochPaused ? "paused" : nextEpochProbeAt ? "confirmed" : "checking",
              held_publishes: held,
            };
          },
        )
      : null;
  const admin =
    cfg.adminPort && Number.isFinite(cfg.adminPort)
      ? deps.listenAdmin(cfg.adminPort, cfg.adminToken, store, "127.0.0.1")
      : null;

  const stopping = () => stopped;
  let idleDelayMs = PUBLISH_TICK_MS;
  let lastReapAt = -Infinity;

  const renewSession = async (session: Transport): Promise<boolean> => {
    try {
      await session.reauth();
      authFailed = false;
      nextEpochProbeAt = 0;
      return true;
    } catch (error) {
      if (!authFailed) {
        hooks.incrementAuthFailed();
        log.error({ reason: classifyAuthFailure(error, session.botPk) }, "publisher reauthentication failed");
      }
      authFailed = true;
      return false;
    }
  };

  // Ordinarily the next tick renews the session before claiming more work. On
  // the last claim there is no next attempt, so retry the idempotent tag PUT
  // once in this claim. A failed renewal or another rejection exhausts it.
  async function tagPut<T>(
    session: Transport,
    scope: "reply" | "artifact",
    attempt: number,
    send: (beforePut: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const checkGates = async () => {
      let paused: boolean;
      try {
        paused =
          stopped ||
          (await refreshHardPause()) ||
          (await repliesBlocked(store, cfg, hooks.envSwitchOn)) ||
          (scope === "artifact" && (await proactiveBlocked(store, cfg, hooks.envSwitchOn))) ||
          (await personaStageBlocked(hooks, "tags")) ||
          stopped;
      } catch {
        // A failed switch read must not consume a tag attempt or expose database errors.
        log.warn({ scope, attempt }, "deferring tag write after failed pause check");
        throw new TagsBlockedError("tag pause check failed");
      }
      if (paused) throw new TagsBlockedError("tag publication paused");
    };
    const putOnce = async (retry: boolean) => {
      try {
        return await send(checkGates);
      } catch (error) {
        if (error instanceof WriterEpochUnavailable || error instanceof TagsBlockedError || !isAuthError(error))
          throw error;
        authFailed = true;
        hooks.incrementAuthFailed();
        log.error({ scope, attempt, retry }, "publisher tag authentication failed");
        throw new PublisherAuthError("tag publication not authorized");
      }
    };
    try {
      return await putOnce(false);
    } catch (error) {
      if (!(error instanceof PublisherAuthError) || attempt !== hooks.tagMaxAttempts) throw error;
      await checkGates();
      if (!(await renewSession(session))) throw new PublisherAuthError("tag session renewal failed");
      await checkGates();
      return putOnce(true);
    }
  }

  const tagHooks = (attempt: number): PublishHooks => ({
    ...hooks,
    putReplyTags: (session, uri, labels, opts) =>
      tagPut(session, "reply", attempt, (beforePut) =>
        hooks.putReplyTags(session, uri, labels, { ...opts, onProgress: recordProgress, beforePut }),
      ),
    // Same gate as reply tags, then the check on the connection that holds the post lock.
    putArtifactTag: (session, uri, label, checkLocked) =>
      tagPut(session, "artifact", attempt, (beforePut) =>
        hooks.putArtifactTag(session, uri, label, async () => {
          await beforePut();
          await checkLocked?.();
        }),
      ),
  });

  const tick = (): void => {
    if (stopped) return;
    let didWork = false;
    let failed = false;
    // A tick that ends paused by the writer epoch is neither a failure nor a recovery.
    let epochPausedTick = false;
    tickInFlight = (async () => {
      try {
        const staleMs = cfg.publishStaleMs ?? 120_000;

        // Refund unstarted claims on every tick, including hard pauses. The
        // claim queries can pick up stale rows between exhaustion sweeps.
        await store.reclaimUnstartedStalePublishes?.(botPk, staleMs);
        await store.reclaimUnstartedStaleArtifactTags?.(botPk, staleMs);

        // Hard pause (`JEB_DISABLED=1`, `global`, `kill_switch`) skips ALL
        // transport/homeserver/Nexus network I/O (including reauth and
        // writerEpoch probes).
        if (await refreshHardPause()) return;
        didWork = !transport || authFailed || epochPaused;
        // Shutdown drains an in-flight tick with an existing session. Avoid
        // opening a new session solely to drain a paused boot.
        if (!transport) {
          if (stopped) return;
          transport = await signIn("resume");
          if (!transport || stopped || (await refreshHardPause())) return;
        }

        if (!authFailed || (!stopped && (await renewSession(transport)) && !(await refreshHardPause()))) {
          if (Date.now() >= nextEpochProbeAt) {
            await getWriterEpoch(transport);
            nextEpochProbeAt = Date.now() + WRITER_EPOCH_PROBE_MS;
            if (epochPaused) log.info("writer epoch confirmed; resuming publish and tag queues");
            epochPaused = false;
          }

          const fleetRepliesPaused = await repliesBlocked(store, cfg, hooks.envSwitchOn);
          const personaRepliesPaused = await personaStageBlocked(hooks, "replies");
          repliesPaused = fleetRepliesPaused || personaRepliesPaused;
          if (repliesPaused) lastTickAt = null;
          const proactivePaused = await proactiveBlocked(store, cfg, hooks.envSwitchOn);
          const weeklyPaused = await weeklyBlocked(store, cfg, hooks.envSwitchOn);
          const collectionsPaused = await collectionsBlocked(store, cfg, hooks.envSwitchOn);
          const personaTagsPaused = await personaStageBlocked(hooks, "tags");

          // Unified pause predicates shared across recovery, exhaustion, claim, and PUT:
          const replyTagsPaused = fleetRepliesPaused || personaTagsPaused;
          const artifactTagsPaused = fleetRepliesPaused || proactivePaused || personaTagsPaused;

          const nowMs = Date.now();
          if (nowMs - lastReapAt >= PUBLISH_REAP_INTERVAL_MS) {
            await store.failExhaustedPublishes(botPk, cfg.maxPublishAttempts, cfg.publishStaleMs);
            if (!artifactTagsPaused) {
              await store.failExhaustedArtifactTags(botPk, hooks.tagMaxAttempts, cfg.publishStaleMs);
            }
            lastReapAt = nowMs;
          }

          const row = personaRepliesPaused
            ? null
            : await store.claimPublish(botPk, cfg.maxPublishAttempts, cfg.publishStaleMs, {
                hardPaused: false,
                replies: fleetRepliesPaused,
                proactive: proactivePaused,
                weekly: weeklyPaused,
                collections: collectionsPaused,
                allowConfirmWithTarget: !personaRepliesPaused,
              });
          if (row) {
            didWork = true;
            try {
              await publishOne(store, transport, cfg, row, hooks, recordProgress);
              recordProgress();
            } catch (e) {
              if (e instanceof WriterEpochUnavailable) {
                await release("publish", row.id, () =>
                  store.deferForWriterEpoch("publish", row.id, row.attempts, WRITER_EPOCH_PROBE_MS, row.claim_token),
                );
                throw e;
              }
              if (e instanceof PublishBlockedError) {
                await release("publish", row.id, () =>
                  store.markPublishDeferred(row.id, row.attempts, String(e), row.claim_token, e.backoffMs),
                );
              } else if (e instanceof PublishReconciliationRequired) {
                await store.holdPublish(row.id, row.attempts, e.message, row.claim_token);
                log.warn({ request_id: row.id, err: e.message }, "publish held for operator reconciliation");
              } else if (e instanceof PublisherAuthError) {
                authFailed = true;
                hooks.incrementAuthFailed();
                log.error(
                  { reason: classifyAuthFailure(e, transport.botPk), mention_key: row.mention_key },
                  "publisher auth failed",
                );
                await store.markPublishFailedAuth(row.id, e.message, row.attempts, row.claim_token);
              } else {
                await store.markPublishRetry(row.id, String(e), row.attempts, row.claim_token);
              }
            }
          }

          if (stopped || authFailed) return;
          if (cfg.selfTags !== false && !replyTagsPaused) {
            try {
              if (stopped) return;
              const tagRow = await store.claimPendingTags(botPk, hooks.tagMaxAttempts);
              if (tagRow && !stopped) {
                await tagOne(
                  store,
                  transport,
                  cfg,
                  tagRow,
                  { stopping, tagVocabulary: hooks.tagVocabulary },
                  tagHooks(tagRow.attempts),
                );
                // Keep the idle backoff when a gate defers the same uncharged row.
                didWork = true;
              }
            } catch (e) {
              if (e instanceof WriterEpochUnavailable) throw e;
              // The artifact pause snapshot predates the block observed by this tag pass.
              if (e instanceof TagsBlockedError || e instanceof StoppingError) return;
              log.warn({ err: String(e) }, "reply tag pass failed");
            }
          }
          if (stopped || authFailed) return;
          if (!artifactTagsPaused) {
            try {
              const artifactRow = await store.claimPendingArtifactTag(botPk, hooks.tagMaxAttempts, cfg.publishStaleMs);
              if (artifactRow && !stopped) {
                didWork = true;
                try {
                  await applyArtifactTagOne(store, transport, cfg, artifactRow, tagHooks(artifactRow.attempts));
                } catch (e) {
                  if (e instanceof WriterEpochUnavailable) {
                    await release("artifact", artifactRow.id, () =>
                      store.deferForWriterEpoch(
                        "artifact",
                        artifactRow.id,
                        artifactRow.attempts,
                        WRITER_EPOCH_PROBE_MS,
                        artifactRow.claim_token,
                      ),
                    );
                    throw e;
                  }
                  if (e instanceof TagsBlockedError) {
                    await release("artifact", artifactRow.id, () =>
                      store.markArtifactTagDeferUnanswered(
                        artifactRow.id,
                        String(e),
                        artifactRow.attempts,
                        artifactRow.claim_token,
                      ),
                    );
                    return;
                  }
                  await store.markArtifactTagRetry(
                    artifactRow.id,
                    String(e),
                    artifactRow.attempts,
                    artifactRow.claim_token,
                  );
                }
              }
            } catch (e) {
              if (e instanceof WriterEpochUnavailable) throw e;
              if (!(e instanceof TagsBlockedError)) {
                log.warn({ err: String(e) }, "artifact tag pass failed");
              }
            }
          }
          if (!repliesPaused && !authFailed) lastTickAt = Date.now();
        }
      } catch (error) {
        if (error instanceof WriterEpochUnavailable) {
          if (!epochPaused)
            log.warn({ err: error.message }, "writer epoch unavailable; pausing publish and tag queues");
          epochPaused = true;
          epochPausedTick = true;
          lastTickAt = null;
          nextEpochProbeAt = 0;
          try {
            if (error.sessionAuthRequired && transport && !stopped && !(await refreshHardPause())) {
              await renewSession(transport);
            }
          } catch (pauseReadError) {
            // A rejected tick would never be rescheduled.
            failed = true;
            noteTickFailure(pauseReadError);
          }
        } else {
          failed = true;
          noteTickFailure(error);
        }
      }
    })();
    void tickInFlight.then(() => {
      if (!failed && !epochPausedTick) noteTickSuccess();
      if (stopped) return;
      if (didWork) idleDelayMs = PUBLISH_TICK_MS;
      timer = setTimeout(tick, epochPaused || authFailed ? WRITER_EPOCH_PROBE_MS : idleDelayMs);
      if (!didWork) idleDelayMs = Math.min(PUBLISH_IDLE_MAX_MS, idleDelayMs * 2);
    });
  };
  tick();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await awaitWithGrace(tickInFlight);
    await deps.closeServer(health);
    await deps.closeServer(admin);
    await store.close();
  };
}
