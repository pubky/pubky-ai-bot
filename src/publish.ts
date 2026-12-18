import type { Config } from "./config.js";
import { Store } from "./db.js";
import { closeServer, listenAdmin, listenHealth } from "./health.js";
import { metrics } from "./metrics.js";
import { log } from "./log.js";
import { envSwitchOn } from "./switches.js";
import {
  deleteArtifactTag,
  isArtifactTagLabel,
  putArtifactTag,
  putReplyTags,
  TAG_MAX_ATTEMPTS,
} from "./reply-tags.js";
import { scanOutboundText } from "./outbound-gate.js";
import { SECRET_DECLINE_REPLY } from "./secret-scrub.js";
import type { Transport } from "./homeserver.js";
import {
  applyArtifactTagOne as engineApplyArtifactTagOne,
  enqueueCollectionUpsert as engineEnqueueCollectionUpsert,
  enqueuePostTag as engineEnqueuePostTag,
  enqueueStandalonePost as engineEnqueueStandalonePost,
  publishOne as enginePublishOne,
  revokePostTag as engineRevokePostTag,
  runPublish as engineRunPublish,
  tagOne as engineTagOne,
  type PublishHooks,
  type PublishStore,
} from "./engine/publish/publisher.js";
import { appendPublishedToCollections, reconcileCollections, retryPendingCollections } from "./collections-maintain.js";
import { JEB_PUBKY } from "./weekly/types.js";
import { listTrackedProjectsSafe } from "./weekly/store.js";
import { assertKnowledgeEndpointConfig, listenKnowledge } from "./knowledge/http.js";
import {
  loadRuntimePersona,
  matchesPersonaSnapshot,
  type RuntimePersona,
} from "./personas/runtime.js";

export {
  validatePublishShape,
  standalonePostId,
  standaloneMentionKey,
  PublishBlockedError,
  TagsBlockedError,
  PersistedPostIdError,
  type PublishStore,
  type PublishHooks,
  type TagOneOptions,
} from "./engine/publish/publisher.js";

function publishHooks(): PublishHooks {
  return {
    envSwitchOn,
    incrementSecurityEvent: (rule) => metrics.incrementSecurityEvent(rule),
    incrementReplies: (kind) => metrics.incrementReplies(kind),
    incrementMentions: (status) => metrics.incrementMentions(status),
    incrementAuthFailed: () => metrics.incrementAuthFailed(),
    scanOutboundText,
    secretDeclineReply: SECRET_DECLINE_REPLY,
    putReplyTags,
    putArtifactTag,
    deleteArtifactTag,
    isArtifactTagLabel,
    tagMaxAttempts: TAG_MAX_ATTEMPTS,
    tagVocabulary: [],
    openTagPersonTokens: () => [JEB_PUBKY],
  };
}

export function storePublishHooks(store: Store): PublishHooks {
  return {
    ...publishHooks(),
    botRepliedTo: (uri) => store.botRepliedTo(uri),
    openTagPersonTokens: async () => {
      const tokens = new Set<string>([JEB_PUBKY]);
      try {
        const projects = await listTrackedProjectsSafe(store.pool);
        for (const p of projects) {
          for (const id of p.pubky_ids) tokens.add(id);
        }
      } catch {
        /* JEB_PUBKY alone still covers the production key */
      }
      return [...tokens];
    },
    weeklyOriginExists: async (mentionKey) => {
      const r = await store.pool.query(
        `SELECT 1 FROM weekly_posts WHERE mention_key = $1
         UNION ALL SELECT 1 FROM weekly_legacy_recoveries WHERE replacement_mention_key = $1 LIMIT 1`,
        [mentionKey],
      );
      return (r.rowCount ?? 0) > 0;
    },
  };
}

export async function enqueueStandalonePost(
  store: Store,
  opts: {
    content: string;
    kind: "short" | "long";
    botPk?: string;
    attachments?: string[];
    collectionId?: string | null;
    approvedBy: string;
    categories?: string[];
    client?: { query: import("pg").Pool["query"] };
  },
): Promise<{ mentionKey: string; postId: string; inserted: boolean }> {
  return engineEnqueueStandalonePost(store, { ...opts, botPk: opts.botPk ?? JEB_PUBKY });
}

export async function enqueueCollectionUpsert(
  store: Store,
  opts: {
    botPk?: string;
    title: string;
    description: string;
    itemUris: string[];
    layout?: import("./post.js").CollectionLayout;
    approvedBy: string;
  },
): Promise<{ mentionKey: string; postId: string; inserted: boolean; content: string }> {
  return engineEnqueueCollectionUpsert(store, { ...opts, botPk: opts.botPk ?? JEB_PUBKY });
}

export async function enqueuePostTag(
  store: Store,
  opts: { postUri: string; label: string; approvedBy: string },
): Promise<{ inserted: boolean }> {
  return engineEnqueuePostTag(store, opts, isArtifactTagLabel);
}

export async function revokePostTag(
  store: Store,
  transport: Transport,
  opts: { postUri: string; label: string; approvedBy: string },
): Promise<void> {
  return engineRevokePostTag(store, transport, opts, publishHooks());
}

export async function tagOne(
  store: Store,
  transport: Transport,
  cfg: Config,
  row: { id: number; mention_key: string; reply_uri: string; categories: string[] },
  opts?: { stopping?: () => boolean },
): Promise<void> {
  return engineTagOne(store, transport, cfg, row, { ...opts, tagVocabulary: [] }, storePublishHooks(store));
}

export async function applyArtifactTagOne(
  store: Store,
  transport: Transport,
  cfg: Config,
  row: {
    id: number;
    post_uri: string;
    label: string;
    approved_by?: string | null;
    attempts?: number;
    created_at?: Date;
  },
): Promise<void> {
  return engineApplyArtifactTagOne(store, transport, cfg, row, storePublishHooks(store));
}

export async function publishOne(
  store: Store,
  transport: Transport,
  cfg: Config,
  row: {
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
    persona_snapshot?: unknown | null;
  },
  hooks?: PublishHooks,
): Promise<void> {
  return enginePublishOne(store, transport, cfg, row, hooks ?? storePublishHooks(store));
}

export function createRunPublishHooks(
  getStore: () => Store | null,
  persona?: RuntimePersona,
): PublishHooks {
  return {
    ...publishHooks(),
    ...(persona
      ? {
          validatePersonaSnapshot: (snapshot: unknown) => matchesPersonaSnapshot(snapshot, persona),
          personaSwitchOn: async (stage, locked) => {
            const store = locked ?? getStore();
            if (!store) return true;
            return store.personaSwitchOn(persona.snapshot.pack.id, stage);
          },
        }
      : {}),
    botRepliedTo: async (postUri) => {
      const store = getStore();
      if (!store) return false;
      return store.botRepliedTo(postUri);
    },
    onStandalonePublished: async (info) => {
      const store = getStore();
      if (!store) return;
      // pending_items was committed with the publication. The retry loop
      // picks it up if this immediate append fails or the process stops.
      await appendPublishedToCollections(store, { uri: info.uri, kind: info.kind, self_tags: info.categories });
    },
    openTagPersonTokens: async () => {
      const tokens = new Set<string>([JEB_PUBKY]);
      const store = getStore();
      if (store) {
        try {
          const projects = await listTrackedProjectsSafe(store.pool);
          for (const p of projects) {
            for (const id of p.pubky_ids) tokens.add(id);
          }
        } catch {
          /* JEB_PUBKY alone still covers the production key */
        }
      }
      return [...tokens];
    },
    weeklyOriginExists: async (mentionKey) => {
      const store = getStore();
      if (!store) return false;
      const r = await store.pool.query(
        `SELECT 1 FROM weekly_posts WHERE mention_key = $1
         UNION ALL SELECT 1 FROM weekly_legacy_recoveries WHERE replacement_mention_key = $1 LIMIT 1`,
        [mentionKey],
      );
      return (r.rowCount ?? 0) > 0;
    },
  };
}

export async function runPublish(cfg: Config, opts?: { transport?: Transport }): Promise<() => Promise<void>> {
  const knowledgeEnabled = process.env.JEB_KNOWLEDGE_ENDPOINT_ENABLED === "1";
  const token = process.env.PUBCHI_KNOWLEDGE_TOKEN?.trim() ?? "";
  const privateHost = process.env.JEB_KNOWLEDGE_PRIVATE_HOST?.trim() ?? "";
  assertKnowledgeEndpointConfig(knowledgeEnabled, token, privateHost);
  let loopStore: Store | null = null;
  let knowledgeServer: import("node:http").Server | null = null;
  const persona = loadRuntimePersona(cfg);
  const hooks = createRunPublishHooks(() => loopStore, persona);
  const stop = await engineRunPublish(cfg, {
    createStore: (url) => new Store(url),
    listenHealth,
    listenAdmin: (port, token, store, host) => listenAdmin(port, token, store as Store, host, cfg),
    closeServer,
    hooks,
    transport: opts?.transport,
    onStart: async (store, botPk) => {
      loopStore = store as Store;
      await loopStore.assertPublisherIdentity(botPk);
      await reconcileCollections(loopStore);
      if (knowledgeEnabled) {
        knowledgeServer = listenKnowledge({
          pool: loopStore.pool,
          token,
          privateHost,
          bind: process.env.JEB_KNOWLEDGE_BIND?.trim() || "::",
          port: Number(process.env.JEB_KNOWLEDGE_PORT ?? "8091"),
        });
      }
    },
  });
  // A collection may remain held across restarts. Retry only outstanding additions
  // once it is released, even if no other standalone article is published.
  let retrying: Promise<unknown> | undefined;
  const retryTimer = setInterval(() => {
    if (!loopStore || retrying) return;
    retrying = retryPendingCollections(loopStore)
      .catch((error) => { log.warn({ err: String(error) }, "collection retry failed"); })
      .finally(() => { retrying = undefined; });
  }, 60_000);
  retryTimer.unref();
  return async () => {
    clearInterval(retryTimer);
    await retrying;
    if (knowledgeServer) {
      await new Promise<void>((resolve) => knowledgeServer!.close(() => resolve()));
      knowledgeServer = null;
    }
    await stop();
  };
}
