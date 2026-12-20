import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  buildFile,
  buildPost,
  buildUri,
  decodeContent,
  decodeObject,
  editPost,
  encodeContent,
  encodeObject,
  parseUri,
  planPublish,
  type Post,
} from "pubky-social-specs";
import { allocateUniquePostId, PUBKY_POST_ID_RE } from "@pubky/bot-kit/crockford";
import { parsePostUri, samePost } from "@pubky/bot-kit/types";
import {
  buildCollectionPost,
  buildReplyPost,
  buildStandalonePost,
  type CollectionLayout,
  type StandalonePostKind,
} from "./post.js";
import type { Published, Transport } from "./homeserver.js";
import { detectImageContentType, MAX_ATTACHMENT_BYTES } from "./upload.js";
import { getWriterEpoch, isStorageNotFound, type WriterEpoch } from "./writer-epoch.js";

type Collection = { title: string; description: string; itemUris: string[]; layout?: CollectionLayout };
export type PostWrite =
  | { type: "reply"; parent: string; content: string; id?: string }
  | {
      type: "standalone";
      kind: StandalonePostKind;
      content: string;
      attachments: string[] | null;
      id: string;
      edit?: boolean;
    }
  | { type: "collection"; collection: Collection; id: string };

/** Only placement and fingerprints survive a retry. The signer rebuilds bytes from the approved row. */
export type WriteTarget = {
  owner: string;
  epoch: WriterEpoch;
  id: string;
  editId: string;
  base: string | null;
  before: string | null;
  digest: string;
};
export class PublishReconciliationRequired extends Error {}

export type PostHead = { path: string; json: Record<string, unknown>; body?: Uint8Array };
type PreparedPost = Published & { body?: Uint8Array };

const bytes = (json: unknown) => new TextEncoder().encode(JSON.stringify(json));
const fingerprint = (json: unknown): string => {
  // The SDK and Postgres may order JSON keys differently.
  const sort = (_: string, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value;
  return createHash("sha256").update(JSON.stringify(json, sort)).digest("hex");
};

// v0 WASM bindings differ on whether empty optional fields are absent, null or undefined.
function legacyFields(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).filter(([k, v]) => v != null || (k !== "embed" && k !== "attachments" && k !== "parent")),
  );
}

function matchesLegacy(stored: unknown, expected: unknown): boolean {
  return isDeepStrictEqual(legacyFields(stored), legacyFields(expected));
}

async function readMaybe(t: Transport, path: string): Promise<unknown> {
  try {
    return await t.getJson(path);
  } catch (error) {
    if (isStorageNotFound(error)) return null;
    throw error;
  }
}

async function readVersion(t: Transport, path: string, migrating = false): Promise<PostHead | null> {
  if (!t.getBytes) {
    const json = await readMaybe(t, path);
    if (json == null) return null;
    return { path, json: json as Record<string, unknown> };
  }
  let body: Uint8Array;
  try {
    body = await t.getBytes(path);
  } catch (error) {
    if (isStorageNotFound(error)) return null;
    throw error;
  }
  try {
    return { path, json: JSON.parse(new TextDecoder().decode(body)), body };
  } catch (error) {
    if (migrating) throw new PublishReconciliationRequired(`cannot decode migrated revision: ${path}`);
    throw error;
  }
}

function decodeHead(owner: string, head: PostHead): Post {
  return decodeObject(`pubky://${owner}${head.path}`, head.body ?? bytes(head.json), "post");
}

function v1Reference(uri: string): string {
  let parsed;
  try {
    parsed = parsePostUri(uri);
  } catch {
    return uri;
  }
  return buildUri(parsed.author, "post", parsed.postId);
}

function articleText(content: string): { title: string; body: string } {
  let value;
  try {
    value = JSON.parse(content);
  } catch {
    /* Legacy long replies are plain text. */
  }
  if (typeof value?.title === "string" && typeof value.body === "string")
    return { title: value.title, body: value.body };
  const line =
    content
      .split("\n")
      .find((s) => s.trim())
      ?.trim() || "Reply";
  return { title: Array.from(line).slice(0, 100).join(""), body: content };
}

function isReplyArticle(content: string): boolean {
  return Array.from(content).length > 2000;
}

/** Ignore metadata which the v1 article writer never puts in the public reply. */
export function visibleReplyText(content: string, epoch: string | null): string {
  if (epoch !== "v1" || !isReplyArticle(content)) return content;
  const { title, body } = articleText(content);
  return `${title}\n${body}`;
}

export function buildV1NewPost(owner: string, input: PostWrite) {
  if (input.type === "collection") {
    const c = input.collection;
    return buildPost(owner, {
      kind: "collection",
      name: c.title,
      description: c.description,
      layout: c.layout,
      items: [...new Set(c.itemUris.map(v1Reference))].map((uri) => ({ uri })),
    });
  }
  const parent = input.type === "reply" ? input.parent : null;
  const attachments = input.type === "standalone" ? input.attachments?.map((uri) => ({ uri })) : undefined;
  const article = input.type === "reply" ? isReplyArticle(input.content) : input.kind === "long";
  if (article) return buildPost(owner, { kind: "article", ...articleText(input.content), parent, attachments });
  return buildPost(owner, { kind: "note", content: input.content, parent, attachments });
}

function preserveVersion(previous: Post, next: Post): Post {
  const oldEnvelope = decodeContent(previous);
  const newEnvelope = decodeContent(next);
  let content = next.content;
  if (oldEnvelope?.kind === "collection" && newEnvelope?.kind === "collection") {
    const old = oldEnvelope.content;
    const items = newEnvelope.content.items.map((item) => {
      const prior = old.items.find((existing) => v1Reference(existing.uri) === item.uri);
      return prior ? { ...prior, uri: item.uri } : item;
    });
    content = encodeContent({ ...old, ...newEnvelope.content, items, cover_image: old.cover_image });
  } else if (oldEnvelope?.kind === "article" && newEnvelope?.kind === "article") {
    content = encodeContent({
      ...oldEnvelope.content,
      ...newEnvelope.content,
      cover_image: oldEnvelope.content.cover_image,
    });
  }
  const attachments = next.attachments.map((a) => previous.attachments.find((p) => p.uri === a.uri) ?? a);
  return { ...previous, content, kind: next.kind, parent: previous.parent, attachments };
}

function build(
  t: Transport,
  op: PostWrite,
  target: Pick<WriteTarget, "epoch" | "id" | "editId">,
  base: PostHead | null,
): PreparedPost {
  const { epoch, id, editId } = target;
  if (!/^[A-Z0-9]{13}$/.test(id) || (op.id && id !== op.id)) throw new Error("invalid reserved post id");
  if (epoch === "v0") {
    if (op.type === "reply") return buildReplyPost(t.botPk, op.parent, op.content, id);
    const post =
      op.type === "collection"
        ? buildCollectionPost(t.botPk, op.collection, id)
        : buildStandalonePost(t.botPk, op.content, op.kind, op.attachments, id);
    return { path: post.path, uri: post.url, json: post.json };
  }
  let post = buildV1NewPost(t.botPk, op).object;
  if (base) {
    const url = `pubky://${t.botPk}${base.path}`;
    const at = parseUri(url);
    if (at.kind !== "post" || at.root !== "public" || at.id !== id || !at.editId) throw new Error("invalid edit base");
    post = preserveVersion(decodeHead(t.botPk, base), post);
  }
  // An unchanged head may have a slug. Keep its actual path so an idempotent replay
  // cannot introduce a second filename for the same revision.
  const baseAt = base && parseUri(`pubky://${t.botPk}${base.path}`);
  const slug = baseAt?.kind === "post" && baseAt.editId === editId ? baseAt.slug : undefined;
  const { put, copies } = planPublish(t.botPk, { id, editId, post, slug });
  if (copies.length) throw new Error("cannot publish a private attachment");
  return {
    path: put.path,
    uri: buildUri(t.botPk, "post", id),
    json: JSON.parse(new TextDecoder().decode(put.body)),
    body: put.body,
  };
}

async function head(t: Transport, id: string, onProgress?: () => void): Promise<PostHead | null> {
  if (!t.postHead) throw new Error("transport cannot resolve v1 post versions");
  return t.postHead(id, onProgress);
}

/** Rebuild the migrator's public media URI from the bot's own v0 descriptor and blob. */
async function migratedImage(
  t: Transport,
  uri: string,
  onProgress?: () => void,
): Promise<{ uri: string; name: string } | null> {
  const origin = `pubky://${t.botPk}`;
  const prefix = origin + "/pub/pubky.app/files/";
  if (!uri.startsWith(prefix) || !PUBKY_POST_ID_RE.test(uri.slice(prefix.length)) || !t.getBytes) return null;
  const metadata = await readMaybe(t, uri.slice(origin.length));
  onProgress?.();
  if (!metadata || typeof metadata !== "object") return null;
  const { name, src, size, content_type } = metadata as Record<string, unknown>;
  const blobs = origin + "/pub/pubky.app/blobs/";
  if (
    typeof name !== "string" ||
    typeof src !== "string" ||
    !src.startsWith(blobs) ||
    !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(src.slice(blobs.length)) ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > MAX_ATTACHMENT_BYTES
  )
    return null;
  let media: Uint8Array;
  try {
    media = await t.getBytes(src.slice(origin.length));
  } catch (error) {
    if (isStorageNotFound(error)) return null;
    throw error;
  }
  onProgress?.();
  if (media.length !== size) return null;
  const type = detectImageContentType(media);
  if (type !== content_type) return null;
  const file = buildFile(t.botPk, { bytes: media, type });
  return file.id === src.slice(blobs.length) ? { uri: file.url, name } : null;
}

async function matchesMigratedPost(
  t: Transport,
  op: PostWrite,
  stored: Post,
  onProgress?: () => void,
): Promise<boolean> {
  const expected = buildV1NewPost(t.botPk, op).object;
  if (
    stored.parent !== expected.parent &&
    !(stored.parent && expected.parent && samePost(stored.parent, expected.parent))
  )
    return false;
  expected.parent = stored.parent;
  const article = decodeContent(expected);
  const filePrefix = `pubky://${t.botPk}/pub/pubky.app/files/`;
  let cover: string | null = null;
  if (article?.kind === "article" && op.type !== "collection") {
    // An explicit v0 cover wins over the first attached image.
    let legacy;
    try {
      legacy = JSON.parse(op.content);
    } catch {
      /* A plain-text long post has no explicit cover. */
    }
    if (typeof legacy?.cover_image === "string") {
      cover = legacy.cover_image;
      if (legacy.cover_image.startsWith(filePrefix)) {
        const image = await migratedImage(t, legacy.cover_image, onProgress);
        if (!image) return false;
        cover = image.uri;
      }
    }
  }
  const attachments: Post["attachments"] = [];
  for (const item of expected.attachments) {
    if (!item.uri.startsWith(filePrefix)) {
      attachments.push(item);
      continue;
    }
    const image = await migratedImage(t, item.uri, onProgress);
    if (!image) return false;
    if (!cover && article?.kind === "article") cover = image.uri;
    else attachments.push({ ...item, ...image });
  }
  expected.attachments = attachments;
  if (cover && article?.kind === "article")
    expected.content = encodeContent({ ...article.content, cover_image: cover });
  return isDeepStrictEqual(stored, expected);
}

export async function prepareWrite(
  t: Transport,
  op: PostWrite,
  epoch: WriterEpoch,
  id = op.id ?? allocateUniquePostId(),
  onProgress?: () => void,
): Promise<WriteTarget> {
  let editId = id;
  let base: PostHead | null = null;
  const legacyPath = `/pub/pubky.app/posts/${id}`;
  let before: unknown = null;
  if (epoch === "v1") {
    base = await head(t, id, onProgress);
    if (base) {
      const baseUrl = `pubky://${t.botPk}${base.path}`;
      const current = decodeHead(t.botPk, base);
      if (op.type === "reply" && (!current.parent || !samePost(current.parent, op.parent))) {
        throw new Error("replacement reply belongs to a different parent");
      }
      if (op.type === "collection" && current.kind !== "collection")
        throw new Error("reserved collection id belongs to a different post");
      const intended = preserveVersion(current, buildV1NewPost(t.botPk, op).object);
      if (isDeepStrictEqual(current, intended)) {
        const at = parseUri(baseUrl);
        if (at.kind !== "post" || !at.editId) throw new Error("invalid v1 head");
        editId = at.editId;
      } else {
        if (!op.id || (op.type === "standalone" && !op.edit)) throw new Error("reserved post id is already in use");
        editId = editPost(t.botPk, baseUrl, intended).editId;
      }
    } else if (
      op.id &&
      (op.type === "reply" || (op.type === "standalone" && op.edit) || (await readMaybe(t, legacyPath)) != null)
    ) {
      throw new PublishReconciliationRequired("existing post has no migrated v1 head; reconcile before publishing");
    }
  } else {
    before = await readMaybe(t, legacyPath);
    if (before && op.type === "reply" && op.id) {
      const parent = (before as { parent?: unknown }).parent;
      if (typeof parent !== "string" || !samePost(parent, op.parent))
        throw new Error("replacement reply belongs to a different parent");
    }
  }
  const pub = build(t, op, { epoch, id, editId }, base);
  if (before != null && !matchesLegacy(before, pub.json) && (!op.id || (op.type === "standalone" && !op.edit))) {
    throw new Error("reserved post id is already in use");
  }
  return {
    owner: t.botPk,
    epoch,
    id,
    editId,
    base: base?.path ?? null,
    before: before == null ? null : fingerprint(legacyFields(before)),
    digest: pub.body ? createHash("sha256").update(pub.body).digest("hex") : fingerprint(legacyFields(pub.json)),
  };
}

export async function writePrepared(
  t: Transport,
  op: PostWrite,
  target: WriteTarget,
  verifyOnly = false,
  moveUnusedTarget?: (target: WriteTarget) => Promise<WriteTarget>,
  onProgress?: () => void,
  beforePut?: () => Promise<void>,
): Promise<Published> {
  if (target.owner !== t.botPk || (target.epoch !== "v0" && target.epoch !== "v1"))
    throw new Error("invalid publish identity or epoch");
  const epoch = await getWriterEpoch(t);
  onProgress?.();
  let base: PostHead | null = null;
  if (target.base !== null) {
    const at = parseUri(`pubky://${t.botPk}${target.base}`);
    if (target.epoch !== "v1" || at.kind !== "post" || at.root !== "public" || at.id !== target.id || !at.editId)
      throw new Error("invalid publish base version");
    base = await readVersion(t, target.base);
    onProgress?.();
    if (!base) throw new Error("publish base version disappeared");
  }
  const pub = build(t, op, target, base);
  const digest = pub.body ? createHash("sha256").update(pub.body).digest("hex") : fingerprint(legacyFields(pub.json));
  if (digest !== target.digest) throw new Error("prepared publish no longer matches the approved content");
  const version = target.epoch === "v1" ? await readVersion(t, pub.path) : null;
  const there = target.epoch === "v1" ? version?.json : await readMaybe(t, pub.path);
  onProgress?.();
  if (epoch !== target.epoch) {
    if (epoch === "v1" && target.epoch === "v0") {
      // The official migration writes the original revision at <id>/<id>.json. A later edit
      // must neither hide a successful migration nor make an unrelated initial write look successful.
      const migrated = await readVersion(t, `/pub/social/v1/posts/${target.id}/${target.id}.json`, true);
      onProgress?.();
      if (migrated && (there == null || matchesLegacy(there, pub.json))) {
        let content: Post;
        try {
          content = decodeHead(t.botPk, migrated);
        } catch {
          throw new PublishReconciliationRequired(`cannot decode migrated revision: ${migrated.path}`);
        }
        if (await matchesMigratedPost(t, op, content, onProgress)) {
          return { path: migrated.path, uri: buildUri(t.botPk, "post", target.id), json: migrated.json };
        }
      }
      // An operator may resume a held NEW post, under the very same id, after draining old writers.
      // Never turn a missing replacement, a private draft or an unreadable object into a fresh reply.
      if (
        !verifyOnly &&
        moveUnusedTarget &&
        target.before === null &&
        there == null &&
        !migrated &&
        !(op.type === "reply" && op.id) &&
        !(op.type === "standalone" && op.edit) &&
        t.listPostVersions &&
        !(await t.listPostVersions(target.id, "public", onProgress)).length &&
        !(await t.listPostVersions(target.id, "private", onProgress)).length
      ) {
        const candidate = await prepareWrite(t, op, epoch, target.id, onProgress);
        if (!candidate.base)
          return writePrepared(t, op, await moveUnusedTarget(candidate), false, undefined, onProgress, beforePut);
      }
    }
    throw new PublishReconciliationRequired(
      "writer epoch changed with a pending publish; reconcile the prepared write",
    );
  }
  const matches = (stored: PostHead) => {
    const encoded = encodeObject(`pubky://${t.botPk}${stored.path}`, decodeHead(t.botPk, stored));
    return pub.body !== undefined && Buffer.from(encoded).equals(pub.body);
  };
  if (version ? matches(version) : matchesLegacy(there, pub.json)) return pub;
  // A worker can die after its final allowed PUT. Its successor only verifies that write.
  if (verifyOnly) throw new Error("publish attempts exhausted without a matching stored post");
  if (target.epoch === "v1") {
    if (there != null || (await head(t, target.id, onProgress))?.path !== base?.path)
      throw new Error("post head changed before publish");
    // Post ids and revision ids share their identity across both roots, including private drafts.
    if (!t.listPostVersions) throw new Error("transport cannot check the private versions of this post");
    const privatePaths = await t.listPostVersions(target.id, "private", onProgress);
    onProgress?.();
    if (!base && privatePaths.length) throw new Error("reserved post id belongs to a private draft");
    if (
      privatePaths.some((path) => {
        const at = parseUri(`pubky://${t.botPk}${path}`);
        return at.kind === "post" && at.editId === target.editId;
      })
    )
      throw new Error("prepared revision id is already used in the private tree");
  } else if (
    (there == null ? null : fingerprint(legacyFields(there))) !== target.before &&
    (there == null ? null : fingerprint(there)) !== target.before
  ) {
    throw new Error("legacy post changed before publish");
  }
  // Epoch and conflict checks can take several network round trips. Authorize only
  // an actual write, after the last read and on every replay of this target.
  await beforePut?.();
  if (pub.body && t.getBytes) await t.putBytes(pub.path, pub.body);
  else await t.putJson(pub.path, pub.json);
  onProgress?.();
  if (target.epoch === "v1") {
    const stored = await readVersion(t, pub.path);
    if (!stored || !matches(stored)) throw new Error("published version did not match readback");
  } else if (!matchesLegacy(await t.getJson(pub.path), pub.json)) {
    throw new Error("published post did not match readback");
  }
  return pub;
}

export async function writePost(t: Transport, op: PostWrite): Promise<Published> {
  return writePrepared(t, op, await prepareWrite(t, op, await getWriterEpoch(t)));
}
