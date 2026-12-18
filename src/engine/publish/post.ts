import { createHash } from "node:crypto";
import { getValidationLimits, PubkyAppPostKind, PubkySpecsBuilder } from "pubky-app-specs";
import { allocateUniquePostId, PUBKY_POST_ID_RE, timestampMsFromPostId } from "../../bot-kit/crockford.js";
import type { PubkyAppCollectionContent, PubkyAppCollectionLayout } from "pubky-app-specs";
import { jsonRecord } from "./upload.js";
import { postIdentityKey, POSTS_PREFIX } from "../../bot-kit/types.js";

export type StandalonePostKind = "short" | "long";

export const MAX_POST_ATTACHMENTS = 10;

export interface BuiltStandalonePost {
  json: Record<string, unknown>;
  path: string;
  url: string;
  id: string;
  content: string;
  kind: StandalonePostKind;
}

export interface BuiltReplyPost {
  json: Record<string, unknown>;
  path: string;
  uri: string;
}

/** Operator-facing gate: the standalone post writer obeys the same write-path
 * switches as replies, plus the proactive switch, and never runs in contract mode. */
export function assertPostPublishAllowed(opts: {
  contractMode: boolean;
  repliesSwitchOn: boolean;
  proactiveSwitchOn?: boolean;
}): void {
  if (opts.contractMode) throw new Error("refusing to publish post: JEB_CONTRACT_MODE=1");
  if (opts.repliesSwitchOn) throw new Error("refusing to publish post: replies/global switch is on");
  if (opts.proactiveSwitchOn) throw new Error("refusing to publish post: proactive switch is on");
}

/** Combine env + DB switch bits the same way `scripts/post.ts` does. */
export function resolvePostPublishSwitches(opts: {
  envRepliesOn: boolean;
  envGlobalOn: boolean;
  envProactiveOn: boolean;
  storeRepliesOn?: boolean;
  storeProactiveOn?: boolean;
}): { repliesOn: boolean; proactiveOn: boolean } {
  return {
    repliesOn: opts.envRepliesOn || opts.envGlobalOn || opts.storeRepliesOn === true,
    proactiveOn: opts.envProactiveOn || opts.storeProactiveOn === true,
  };
}

export type CollectionLayout = Exclude<PubkyAppCollectionLayout, "unknown">;

export interface BuiltCollectionPost {
  json: Record<string, unknown>;
  path: string;
  url: string;
  id: string;
  envelope: PubkyAppCollectionContent;
  content: string;
}

export function collectionItemLimit(): number {
  const limits = getValidationLimits() as { collectionItemsMaxCount?: number };
  const n = limits.collectionItemsMaxCount;
  return typeof n === "number" && n > 0 ? n : 100;
}

export function collectionMentionKey(title: string): string {
  return `collection:${createHash("sha256").update(title.trim()).digest("hex")}`;
}

/** Compatibility helper; collection queueing uses a monotonic spec id. */
export function collectionPostId(title: string): string {
  void title;
  return allocateUniquePostId();
}

function homeserverPostLocation(botPk: string, id: string): { path: string; url: string; id: string } {
  return {
    path: `/pub/pubky.app/posts/${id}`,
    url: `pubky://${botPk}/pub/pubky.app/posts/${id}`,
    id,
  };
}

export function parseCollectionLayout(raw: string | undefined): CollectionLayout | undefined {
  if (raw === undefined || raw === "") return undefined;
  const k = raw.trim().toLowerCase();
  if (k === "grid" || k === "list" || k === "visual") return k;
  throw new Error("layout must be grid, list, or visual");
}

function assertCollectionItems(itemUris: string[]): string[] {
  if (!Array.isArray(itemUris)) {
    throw new Error("itemUris must be a list of pubky:// URIs");
  }
  const cap = collectionItemLimit();
  if (itemUris.length > cap) {
    throw new Error(`itemUris exceeds spec collectionItemsMaxCount (${cap})`);
  }
  const items = itemUris.map((u) => u.trim()).filter(Boolean);
  for (const uri of items) {
    if (!uri.startsWith("pubky://")) throw new Error(`collection item is not a pubky:// URI: ${uri}`);
  }
  return items;
}

function collectionItemKey(uri: string): string {
  // Legacy members already use the key spelling. Leave the SDK to validate
  // them, including older IDs the v1 parser would not accept.
  return uri.includes("/pub/social/v1/") ? postIdentityKey(uri) : uri;
}

/** Preserve original ordering, preferring the public v1 URI for a migrated member. */
export function distinctCollectionItems(uris: readonly string[]): string[] {
  const items = new Map<string, string>();
  for (const uri of uris) {
    const key = collectionItemKey(uri);
    if (!items.has(key) || uri !== key) items.set(key, uri);
  }
  return [...items.values()];
}

/**
 * The queue stores observed public URIs, before we know the signing epoch. Give
 * the v0 SDK a validated legacy spelling for v1 references only during validation.
 * The v0 wire builder stays strict and the v1 writer encodes its own item objects.
 */
export function buildQueuedCollection(
  botPk: string,
  opts: { title: string; description: string; itemUris: string[]; layout?: CollectionLayout },
): Pick<BuiltCollectionPost, "id" | "content"> {
  const items = distinctCollectionItems(assertCollectionItems(opts.itemUris));
  const itemUris = items.map(collectionItemKey);
  const { id, envelope } = buildCollectionPost(botPk, { ...opts, itemUris });
  return { id, content: JSON.stringify({ ...envelope, items }) };
}

/**
 * Build a `kind=collection` post via `createCollectionPost`, then assert the
 * stored `content` JSON round-trips as `PubkyAppCollectionContent`.
 */
export function buildCollectionPost(
  botPk: string,
  opts: { title: string; description: string; itemUris: string[]; layout?: CollectionLayout },
  editId?: string,
): BuiltCollectionPost {
  const name = opts.title.trim();
  if (!name) throw new Error("title is required");
  const items = assertCollectionItems(opts.itemUris);
  const description = opts.description.trim() || null;
  const specs = new PubkySpecsBuilder(botPk);
  const { post } = specs.createCollectionPost(name, description, items, null, opts.layout ?? null);
  const content = String(post.toJson().content ?? "");
  let envelope: PubkyAppCollectionContent;
  try {
    envelope = JSON.parse(content) as PubkyAppCollectionContent;
  } catch {
    throw new Error("collection content is not JSON");
  }
  if (envelope.name !== name) throw new Error("collection envelope name did not round-trip");
  if (!Array.isArray(envelope.items) || envelope.items.length !== items.length) {
    throw new Error("collection envelope items did not round-trip");
  }
  const id = editId === undefined ? allocateUniquePostId() : parseEditId(editId);
  return {
    json: jsonRecord(post.toJson()),
    ...homeserverPostLocation(botPk, id),
    envelope,
    content,
  };
}

export function parseKind(raw: string | undefined): StandalonePostKind {
  const k = (raw ?? "short").trim().toLowerCase();
  if (k === "short" || k === "long") return k;
  throw new Error("--kind must be short or long");
}

/**
 * For `--kind long`, a file may be plain text or JSON `{title, body}`.
 * Operator long posts on the network store that JSON object as `content`.
 */
export function contentFromFile(raw: string, kind: StandalonePostKind): string {
  const text = raw.replace(/^\uFEFF/, "");
  if (kind !== "long") return text;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return text;
  }
  if (
    parsed !== null &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    typeof (parsed as { title?: unknown }).title === "string" &&
    typeof (parsed as { body?: unknown }).body === "string"
  ) {
    const title = (parsed as { title: string }).title;
    const body = (parsed as { body: string }).body;
    return JSON.stringify({ title, body });
  }
  return text;
}

export function assertAttachmentCount(count: number): void {
  if (count > MAX_POST_ATTACHMENTS) {
    throw new Error(`--attach may be repeated at most ${MAX_POST_ATTACHMENTS} times (got ${count})`);
  }
}

/**
 * Build and validate a standalone post via pubky-app-specs
 * (`PubkySpecsBuilder.createPost(content, kind, null, null, attachments)`).
 * Throws if spec validation rejects the object.
 */
export function buildStandalonePost(
  botPk: string,
  content: string,
  kind: StandalonePostKind,
  attachments: string[] | null = null,
  editId?: string,
): BuiltStandalonePost {
  const list = attachments && attachments.length > 0 ? attachments : null;
  if (list) assertAttachmentCount(list.length);
  const specs = new PubkySpecsBuilder(botPk);
  const specKind = kind === "long" ? PubkyAppPostKind.Long : PubkyAppPostKind.Short;
  const { post } = specs.createPost(content, specKind, null, null, list);
  const id = editId === undefined ? allocateUniquePostId() : parseStandalonePostId(editId);
  return {
    json: jsonRecord(post.toJson()),
    ...homeserverPostLocation(botPk, id),
    content,
    kind,
  };
}

/**
 * Reply-post JSON + homeserver path. Same `createPost` arguments as the
 * publisher PUT (kind from length, parent URI, no attachments).
 */
export function buildReplyPost(
  botPk: string,
  parentUri: string,
  content: string,
  replacePostId?: string | null,
): BuiltReplyPost {
  const specs = new PubkySpecsBuilder(botPk);
  const kind = content.length > 2000 ? PubkyAppPostKind.Long : PubkyAppPostKind.Short;
  const { post } = specs.createPost(
    content.slice(0, kind === PubkyAppPostKind.Long ? 50_000 : 2000),
    kind,
    parentUri,
    null,
    null,
  );
  const json = post.toJson() as Record<string, unknown>;
  const persisted = replacePostId?.trim().toUpperCase();
  if (persisted) {
    const path = `${POSTS_PREFIX}${persisted}`;
    return { json, path, uri: `pubky://${botPk}${path}` };
  }
  const loc = homeserverPostLocation(botPk, allocateUniquePostId());
  return { json, path: loc.path, uri: loc.url };
}

/** `--edit <id>`: overwrite an existing post under the bot key in place (same URI). */
export function parseEditId(raw: string): string {
  const id = raw.trim().toUpperCase();
  if (!/^[A-Z0-9]{13}$/.test(id)) throw new Error("--edit must be a 13-character post id");
  return id;
}

export function parseStandalonePostId(raw: string): string {
  const id = raw.trim().toUpperCase();
  if (!PUBKY_POST_ID_RE.test(id)) throw new Error("--edit must be a strict 13-character Pubky post id");
  if (timestampMsFromPostId(id) === null) {
    throw new Error("--edit must be a timestamp-based Crockford post id");
  }
  return id;
}

/** `--keep-attachment <uri>`: an existing file URI under the bot key to keep on an edited post. */
export function parseKeptAttachment(raw: string, botPk: string): string {
  const uri = raw.trim();
  const prefix = `pubky://${botPk}/pub/pubky.app/files/`;
  if (!uri.startsWith(prefix) || !/^[0-9A-HJKMNP-TV-Z]{13}$/.test(uri.slice(prefix.length))) {
    throw new Error("--keep-attachment must be a pubky://<bot>/pub/pubky.app/files/<id> URI under the bot key");
  }
  return uri;
}
