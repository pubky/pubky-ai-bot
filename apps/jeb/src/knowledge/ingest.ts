import {
  citeUrl,
  cloneGitSource as kitCloneGitSource,
  contentHash,
  emptyMetrics,
  GIT_CLONE_MAX_BYTES,
  GIT_CLONE_TIMEOUT_MS,
  GIT_SOURCE_URL,
  gitChildEnv as kitGitChildEnv,
  HTTP_SOURCE_MAX_BYTES,
  HTTP_SOURCE_TIMEOUT_MS,
  ingestSource as kitIngestSource,
  listSourceFiles,
  readSourceFile as kitReadSourceFile,
} from "@pubky/bot-kit/knowledge/ingest";
import { collectionOptions } from "./pubky-collection.js";
import type { Embedder } from "./embed.js";
import { evaluateGate } from "./gate.js";
import { KnowledgeStore } from "./store.js";
import type { IngestMetrics, SourceEntry } from "./types.js";

export {
  citeUrl,
  contentHash,
  emptyMetrics,
  GIT_CLONE_MAX_BYTES,
  GIT_CLONE_TIMEOUT_MS,
  GIT_SOURCE_URL,
  HTTP_SOURCE_MAX_BYTES,
  HTTP_SOURCE_TIMEOUT_MS,
  listSourceFiles,
};

function gitEnv() {
  return { PATH: process.env.PATH, HOME: process.env.HOME };
}

export function gitChildEnv() {
  return kitGitChildEnv(gitEnv());
}

export function cloneGitSource(entry: SourceEntry) {
  return kitCloneGitSource(entry, gitEnv());
}

export function readSourceFile(entry: SourceEntry, path: string, opts?: Parameters<typeof kitReadSourceFile>[2]) {
  return kitReadSourceFile(entry, path, { ...opts, gitEnv: gitEnv() });
}

export async function ingestSource(
  store: KnowledgeStore,
  entry: SourceEntry,
  embedder: Embedder,
  opts: { full: boolean; metrics: IngestMetrics },
): Promise<void> {
  return kitIngestSource(store, entry, embedder, {
    ...opts,
    gate: evaluateGate,
    gitEnv: gitEnv(),
    skipLocal: process.env.JEB_SOURCES_SKIP_LOCAL === "1",
    collection: collectionOptions(),
  });
}
