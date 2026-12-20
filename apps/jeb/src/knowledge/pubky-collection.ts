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
  return load(entry, { ...collectionOptions(), ...opts });
}
