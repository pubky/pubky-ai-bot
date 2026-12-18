import { Keypair, Pubky, PublicKey, type Session } from "@synonymdev/pubky";
import { isNotRegistered } from "../security/auth-error.js";
import { registerDispatchedInvitation } from "@pubky/bot-kit/security/secret-scrub";
import { log } from "@pubky/bot-kit/log";
import { parseUri, buildUri, decodeObject } from "pubky-social-specs";
import type { CollectionLayout, StandalonePostKind } from "./post.js";
import { PublishReconciliationRequired, writePost, type PostHead } from "./post-write.js";
import { isStorageNotFound, resolveWriterEpoch, WriterEpochUnavailable, type WriterEpoch } from "./writer-epoch.js";
import { POSTS_PREFIX, samePost } from "@pubky/bot-kit/types";

export interface Published {
  path: string;
  uri: string;
  json: Record<string, unknown>;
}

type ListPostsOptions = { untilParent?: string; epoch?: WriterEpoch; onProgress?: () => void };

export interface Transport {
  botPk: string;
  putJson(path: string, json: unknown): Promise<void>;
  /** Raw bytes PUT (pubky-app HomeserverService.putBlob → session.storage.putBytes). No content-type header. */
  putBytes(path: string, body: Uint8Array): Promise<void>;
  getJson(path: string): Promise<unknown>;
  getBytes?(path: string): Promise<Uint8Array>;
  /** Delete a homeserver path (tag revoke). */
  deleteJson(path: string): Promise<void>;
  listPosts(opts?: ListPostsOptions): Promise<Array<{ parent?: string; uri: string }>>;
  writerEpoch?(): Promise<WriterEpoch>;
  postHead?(id: string): Promise<PostHead | null>;
  listPostVersions?(id: string, root?: "public" | "private"): Promise<string[]>;
  reauth(): Promise<void>;
}

/** Definitive "no posts directory yet" (first publish) — not a transient failure. */
export function isDirNotFound(e: unknown): boolean {
  if (isStorageNotFound(e)) return true;
  // Older transports supplied just this message. Never let a response body override SDK metadata.
  return (
    e instanceof Error &&
    e.name === "Error" &&
    !("data" in e || "status" in e) &&
    e.message === "Request failed: Server responded with an error: 404 Not Found - Directory Not Found"
  );
}

// Shown in the account's grant list for both initial sign-in and session renewal.
const CLIENT_ID = "pubky-ai-bot";

export type SigninSigner = {
  signin(clientId: string): Promise<Session>;
  signup(homeserver: unknown, token: string): Promise<void>;
};

/** Try registration once per shared options object. Guard both signup and its follow-up session. */
export async function signinOrSignup(
  signer: SigninSigner,
  opts: { homeserverPk: string; signupToken?: string; beforeSignup?: () => Promise<void> },
  botPk: string,
  resolveHomeserver: (pk: string) => unknown = (pk) => PublicKey.from(pk),
): Promise<Session> {
  try {
    return await signer.signin(CLIENT_ID);
  } catch (e) {
    if (!isNotRegistered(e, botPk) || !opts.signupToken || !opts.homeserverPk) throw e;
    const homeserver = resolveHomeserver(opts.homeserverPk);
    // PublicKey.from also accepts URLs, which may contain credentials.
    const homeserverKey = homeserver instanceof PublicKey ? homeserver.z32() : undefined;
    await opts.beforeSignup?.();
    // The SDK can create the account and then fail to publish PKDNS. Claim
    // the invitation after local checks, before dispatching either operation.
    const token = opts.signupToken;
    if (!token) throw e;
    opts.signupToken = undefined;
    registerDispatchedInvitation(token);
    if (process.env.JEB_SIGNUP_TOKEN?.trim() === token) delete process.env.JEB_SIGNUP_TOKEN;
    try {
      await signer.signup(homeserver, token);
    } catch {
      // SDK request errors can include the invitation URL. CLI callers print the error message.
      const message = "Signup unconfirmed. Check the homeserver account and PKDNS record before retrying.";
      log.error({ event: "signup_unconfirmed", bot: botPk, homeserver: homeserverKey }, message);
      throw new Error(message);
    }
    log.info({ homeserver: homeserverKey }, `signup performed for _pubky.${botPk}`);
    await opts.beforeSignup?.();
    return signer.signin(CLIENT_ID);
  }
}

export class SessionTransport implements Transport {
  constructor(
    readonly botPk: string,
    private session: Session,
    private readonly pubky: Pubky,
    private readonly signer: Pick<SigninSigner, "signin">,
    private readonly writerConfig: { writerEpoch: WriterEpoch; nexusUrl: string },
  ) {}

  async putJson(path: string, json: unknown): Promise<void> {
    await this.session.storage.putJson(path as never, json);
  }

  async putBytes(path: string, body: Uint8Array): Promise<void> {
    await this.session.storage.putBytes(path as never, body);
  }

  async getJson(path: string): Promise<unknown> {
    const json = await this.session.storage.getJson(path as never);
    if (json == null) throw new Error("homeserver returned an empty JSON object value");
    return json;
  }

  getBytes(path: string): Promise<Uint8Array> {
    return this.session.storage.getBytes(path as never);
  }

  async deleteJson(path: string): Promise<void> {
    await this.session.storage.delete(path as never);
  }

  async reauth(): Promise<void> {
    this.session = await this.signer.signin(CLIENT_ID);
  }

  writerEpoch(): Promise<WriterEpoch> {
    return resolveWriterEpoch(this, this.writerConfig.writerEpoch, this.writerConfig.nexusUrl);
  }

  private async *listPaths(prefix: string, onProgress?: () => void): AsyncGenerator<string> {
    const origin = `pubky://${this.botPk}`;
    const address = `pubky${this.botPk}${prefix}`;
    let cursor: string | null = null;
    for (;;) {
      let urls: string[];
      try {
        urls = prefix.startsWith("/priv/")
          ? await this.session.storage.list(prefix as never, cursor, true, 200, false)
          : await this.pubky.publicStorage.list(address as never, cursor, true, 200, false);
      } catch (error) {
        if (cursor === null && isDirNotFound(error)) return;
        throw error;
      }
      if (!Array.isArray(urls)) throw new Error("invalid homeserver post listing");
      if (!urls.length) return;
      for (const url of urls) {
        const normalized = url.startsWith("pubky://") ? url : url.replace(/^pubky/, "pubky://");
        if (!normalized.startsWith(origin + prefix))
          throw new Error("homeserver listed a post outside the requested tree");
        yield normalized.slice(origin.length);
      }
      const next = urls[urls.length - 1]!;
      if (next === cursor) throw new Error("homeserver post cursor did not advance");
      cursor = next;
      onProgress?.();
    }
  }

  async listPostVersions(id: string, root: "public" | "private" = "public"): Promise<string[]> {
    const uri = buildUri(this.botPk, "post", id);
    const paths: string[] = [];
    const prefix = uri
      .slice(`pubky://${this.botPk}`.length)
      .replace(/^\/pub\//, root === "private" ? "/priv/" : "/pub/");
    for await (const path of this.listPaths(prefix + "/")) {
      const at = parseUri(`pubky://${this.botPk}${path}`);
      if (at.kind === "post" && at.id === id && at.editId) paths.push(path);
    }
    // The edit id is the first 13 bytes of the last component, before an optional slug.
    return paths.sort().reverse();
  }

  async postHead(id: string): Promise<PostHead | null> {
    const [path] = await this.listPostVersions(id);
    if (!path) return null;
    const body = await this.getBytes(path);
    decodeObject(`pubky://${this.botPk}${path}`, body, "post");
    return { path, json: JSON.parse(new TextDecoder().decode(body)), body };
  }

  async listPosts(opts?: ListPostsOptions): Promise<Array<{ parent?: string; uri: string }>> {
    const out: Array<{ parent?: string; uri: string }> = [];
    const matches = (parent: string | undefined) =>
      !!parent && !!opts?.untilParent && (parent === opts.untilParent || samePost(parent, opts.untilParent));
    const socialIds = new Set<string>();
    let unreadable: string | undefined;
    if (opts?.epoch === "v1") {
      for await (const path of this.listPaths("/pub/social/v1/posts/", opts?.onProgress)) {
        let at;
        try {
          at = parseUri(`pubky://${this.botPk}${path}`);
        } catch {
          unreadable ??= path;
          continue;
        }
        // Reverse lexical LIST orders a post's largest edit id first, including slugged revisions.
        if (at.kind !== "post" || !at.editId || socialIds.has(at.id)) continue;
        socialIds.add(at.id);
        const bytes = await this.getBytes(path);
        opts?.onProgress?.();
        let current;
        try {
          current = decodeObject(`pubky://${this.botPk}${path}`, bytes, "post");
        } catch {
          unreadable ??= path;
          continue;
        }
        const parent = current.parent ?? undefined;
        out.push({ parent, uri: buildUri(this.botPk, "post", at.id) });
        if (matches(parent)) return out;
      }
    }
    for await (const path of this.listPaths(POSTS_PREFIX, opts?.onProgress)) {
      if (socialIds.has(path.slice(POSTS_PREFIX.length))) continue;
      const uri = `pubky://${this.botPk}${path}`;
      const json = (await this.pubky.publicStorage.getJson(uri as never)) as { parent?: string };
      opts?.onProgress?.();
      out.push({ parent: json.parent, uri });
      if (matches(json.parent)) {
        if (opts?.epoch === "v1")
          throw new PublishReconciliationRequired(
            `previous reply has no migrated v1 version; reconcile ${uri} before publishing`,
          );
        return out;
      }
    }
    if (unreadable)
      throw new PublishReconciliationRequired(`cannot verify historical replies; unreadable path: ${unreadable}`);
    return out;
  }
}

export function publicBotPk(secretKeyHex: string): string {
  if (!/^[0-9a-fA-F]{64}$/.test(secretKeyHex)) throw new Error("secret must be 32-byte hex");
  const raw = Buffer.from(secretKeyHex, "hex");
  return Keypair.fromSecret(raw).publicKey.z32();
}

/**
 * Derive the public key from `secretKeyHex` and fail fast when `configuredBotPk`
 * is set and disagrees. Never echoes secret material or raw unvalidated
 * configured input in the thrown error.
 */
export function assertSigningKeyMatchesBotPk(secretKeyHex: string, configuredBotPk?: string): string {
  const derived = publicBotPk(secretKeyHex);
  const configured = configuredBotPk?.trim();
  if (configured && configured !== derived) {
    throw new Error(`JEB_BOT_PK does not match public key derived from signing key (derived=${derived})`);
  }
  return derived;
}

export async function openTransport(opts: {
  secretKeyHex: string;
  homeserverPk: string;
  signupToken?: string;
  beforeSignup?: () => Promise<void>;
  testnet: boolean;
  nexusUrl: string;
  writerEpoch: WriterEpoch;
  expectedBotPk?: string;
}): Promise<Transport> {
  const botPk = assertSigningKeyMatchesBotPk(opts.secretKeyHex, opts.expectedBotPk);
  const raw = Buffer.from(opts.secretKeyHex, "hex");
  const keypair = Keypair.fromSecret(raw);
  const pubky = opts.testnet ? Pubky.testnet() : new Pubky();
  const signer = pubky.signer(keypair);
  const session = await signinOrSignup(signer, opts, botPk);
  return new SessionTransport(botPk, session, pubky, signer, {
    writerEpoch: opts.writerEpoch,
    nexusUrl: opts.nexusUrl,
  });
}

export async function publishReply(
  t: Transport,
  parentUri: string,
  content: string,
  replacePostId?: string | null,
): Promise<Published> {
  return writePost(t, { type: "reply", parent: parentUri, content, id: replacePostId ?? undefined });
}

export async function getWriterEpoch(t: Transport): Promise<WriterEpoch> {
  // Legacy injected test transports model only the v0 tree.
  try {
    return t.writerEpoch ? await t.writerEpoch() : "v0";
  } catch (error) {
    throw WriterEpochUnavailable.from(error);
  }
}

export async function existingReply(
  t: Transport,
  parentUri: string,
  epoch: WriterEpoch = "v0",
  onProgress?: () => void,
): Promise<string | null> {
  const posts = await t.listPosts({ untilParent: parentUri, epoch, onProgress });
  return posts.find((p) => p.parent === parentUri || (!!p.parent && samePost(p.parent, parentUri)))?.uri ?? null;
}

export function publishStandalone(
  t: Transport,
  content: string,
  kind: StandalonePostKind,
  postId: string,
  attachments: string[] | null,
  edit = false,
): Promise<Published> {
  return writePost(t, { type: "standalone", content, kind, id: postId, attachments, edit });
}

export function publishCollection(
  t: Transport,
  opts: { title: string; description: string; itemUris: string[]; layout?: CollectionLayout },
  postId: string,
): Promise<Published> {
  return writePost(t, { type: "collection", id: postId, collection: opts });
}
