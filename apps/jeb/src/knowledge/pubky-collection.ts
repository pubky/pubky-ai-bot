import { collectionMaxItems, loadCollectionDocuments as load } from "@pubky/bot-kit/knowledge/pubky-collection";
export * from "@pubky/bot-kit/knowledge/pubky-collection";

export function collectionOptions() {
  return {
    maxItems: collectionMaxItems(process.env.JEB_COLLECTION_MAX_ITEMS),
    appUrl: process.env.JEB_APP_URL,
    nexusUrl: process.env.JEB_NEXUS_URL,
  };
}

export function loadCollectionDocuments(...[entry, opts]: Parameters<typeof load>) {
  const defaults = collectionOptions();
  // A spread would let an explicit `undefined` replace an environment setting.
  return load(entry, {
    ...opts,
    maxItems: opts?.maxItems ?? defaults.maxItems,
    appUrl: opts?.appUrl ?? defaults.appUrl,
    nexusUrl: opts?.nexusUrl ?? defaults.nexusUrl,
  });
}
