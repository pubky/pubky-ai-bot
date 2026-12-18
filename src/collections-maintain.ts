import {
  capNewestItems,
  JEB_COLLECTION_RULES,
  matchingCollectionKeys,
  ruleByKey,
  type CollectionRule,
  type PublishedPost,
} from "./engine/collections/rules.js";
import { collectionItemLimit, collectionMentionKey, distinctCollectionItems } from "./engine/publish/post.js";
import { enqueueLockedCollectionUpsert } from "./engine/publish/publisher.js";
import { hasActivePublish } from "./engine/queue/ingest-store.js";
import type { Queryable, Store } from "./db.js";
import { log } from "./log.js";
import { envSwitchOn } from "./switches.js";

export const COLLECTIONS_APPROVER = "jeb";

export async function collectionsBlocked(store: Pick<Store, "switchOn">): Promise<boolean> {
  return envSwitchOn("collections") || envSwitchOn("global") || (await store.switchOn("collections"));
}

export function ruleFromRow(row: {
  collection_key: string;
  title: string;
  description: string;
  match_series: string | null;
  match_self_tag: string | null;
}): CollectionRule {
  return {
    collection_key: row.collection_key,
    title: row.title,
    description: row.description,
    match: {
      ...(row.match_series ? { series: row.match_series } : {}),
      ...(row.match_self_tag ? { self_tag: row.match_self_tag } : {}),
    },
  };
}

export async function seedCollectionRules(store: Store): Promise<number> {
  return store.seedCollectionRules(JEB_COLLECTION_RULES);
}

/** Reconcile seeds and drain any additions left behind by a restart. */
export async function reconcileCollections(store: Store): Promise<{ created: string[]; skipped: string[] }> {
  if (await collectionsBlocked(store)) {
    log.info({ event: "collections_reconcile" }, "collections switch on; skip reconcile");
    return { created: [], skipped: JEB_COLLECTION_RULES.map((r) => r.collection_key) };
  }
  await seedCollectionRules(store);
  const keys = JEB_COLLECTION_RULES.map((r) => r.collection_key);
  const created = await maintainCollections(store, keys, "reconcile");
  return { created, skipped: keys.filter((key) => !created.includes(key)) };
}

export async function recordPublishedStandalone(
  store: Store,
  row: {
    uri: string;
    postId: string;
    kind: "short" | "long";
    content: string;
    selfTags: string[];
    series?: string | null;
    publishRequestId: number;
  },
  db?: Queryable,
): Promise<void> {
  const keys = matchingCollectionKeys({ uri: row.uri, kind: row.kind, self_tags: row.selfTags, series: row.series });
  await store.seedCollectionRules(
    JEB_COLLECTION_RULES.filter((rule) => keys.includes(rule.collection_key)),
    db,
  );
  await store.upsertPublished(
    {
      collectionKeys: keys,
      uri: row.uri,
      postId: row.postId,
      kind: row.kind,
      content: row.content,
      selfTags: row.selfTags,
      series: row.series ?? null,
      publishRequestId: row.publishRequestId,
    },
    db,
  );
}

export async function appendPublishedToCollections(store: Store, post: PublishedPost): Promise<string[]> {
  if (await collectionsBlocked(store)) return [];
  return maintainCollections(store, matchingCollectionKeys(post), { append: post.uri });
}

/** Only retry outstanding additions. An unchanged or held collection must never be republished by a timer. */
export async function retryPendingCollections(store: Store): Promise<string[]> {
  if (await collectionsBlocked(store)) return [];
  return maintainCollections(store, await store.pendingCollectionKeys(), "retry");
}

type CollectionAction = "reconcile" | "retry" | "rebuild" | { append: string };

async function maintainCollections(store: Store, keys: string[], action: CollectionAction): Promise<string[]> {
  const changed: string[] = [];
  for (const key of keys) {
    try {
      if ((await updateCollection(store, key, action)).queued) changed.push(key);
    } catch (error) {
      log.warn({ err: String(error), rule: key }, "collection update deferred");
    }
  }
  return changed;
}

export async function appendUriToCollection(store: Store, key: string, uri: string): Promise<boolean> {
  return (await updateCollection(store, key, { append: uri })).queued;
}

export async function rebuildCollection(store: Store, key: string): Promise<{ items: string[]; queued: boolean }> {
  if (await collectionsBlocked(store)) throw new Error("collections switch is on");
  await seedCollectionRules(store);
  return updateCollection(store, key, "rebuild");
}

async function updateCollection(store: Store, key: string, action: CollectionAction) {
  const rule = (await store.getCollectionRule(key)) ?? ruleByKey(key);
  if (!rule) throw new Error(`unknown collection ${key}`);
  const mentionKey = collectionMentionKey(rule.title);
  return store.withCollectionUpdate(mentionKey, async (queue, client) => {
    // A failed or refused enqueue rolls back this drain, the old request and membership.
    const pending = await store.takePendingCollectionItems(key, client);
    let items: string[];
    if (action === "rebuild") {
      const published = await store.listPublished(client);
      items = distinctCollectionItems(
        published.filter((post) => matchingCollectionKeys(post, [rule]).length).map((p) => p.uri),
      );
    } else {
      const current = await store.listCollectionItemUris(key, client);
      const additions = typeof action === "object" ? [...pending, action.append] : pending;
      items = distinctCollectionItems([...current, ...additions]);
      const unchanged = items.length === current.length && items.every((uri, index) => uri === current[index]);
      if (unchanged && (action !== "reconcile" || (await hasActivePublish(client, mentionKey)))) {
        return { items: current, queued: false };
      }
    }
    items = capNewestItems(items, collectionItemLimit());
    await enqueueLockedCollectionUpsert(queue, {
      title: rule.title,
      description: rule.description,
      itemUris: items,
      layout: "list",
      approvedBy: COLLECTIONS_APPROVER,
    });
    await store.replaceCollectionItems(key, items, client);
    return { items, queued: true };
  });
}
