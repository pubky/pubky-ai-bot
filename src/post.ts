export * from "./engine/publish/post.js";

import { buildUri, deletionPaths } from "pubky-social-specs";
import { getWriterEpoch, type Transport } from "./homeserver.js";
import { isStorageNotFound } from "./engine/publish/writer-epoch.js";

export async function deleteOwnedPost(transport: Transport, id: string): Promise<string> {
  const legacy = `/pub/pubky.app/posts/${id}`;
  if ((await getWriterEpoch(transport)) === "v0") {
    await transport.deleteJson(legacy);
    return `pubky://${transport.botPk}${legacy}`;
  }
  if (!transport.listPostVersions) throw new Error("transport cannot list post revisions");
  const [published, drafts] = await Promise.all([
    transport.listPostVersions(id, "public"),
    transport.listPostVersions(id, "private"),
  ]);
  // Validate the whole plan before deleting. The official order removes the
  // retained legacy copy before public revisions so a reindex cannot revive it.
  for (const path of deletionPaths({ kind: "post", id, listings: [legacy, ...published, ...drafts] })) {
    try {
      await transport.deleteJson(path);
    } catch (error) {
      if (!isStorageNotFound(error)) throw error;
    }
  }
  return buildUri(transport.botPk, "post", id);
}
