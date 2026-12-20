import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  embedThreads as kitEmbedThreads,
  embedDevice as kitEmbedDevice,
  assertDimension,
  embedDtype as kitEmbedDtype,
  disposeLocalEmbeddings as kitDisposeLocalEmbeddings,
  KnowledgeUnavailableError,
  localEmbedder as kitLocalEmbedder,
  openaiCompatibleEmbedder as kitOpenaiCompatibleEmbedder,
  toSqlVector,
  warmLocalEmbeddings as kitWarmLocalEmbeddings,
  type Embedder,
  type EmbedDtype,
  type EmbedRuntime,
  type KnowledgeUnavailablePayload,
} from "@pubky/bot-kit/knowledge/embed";

export {
  assertDimension,
  KnowledgeUnavailableError,
  toSqlVector,
  type Embedder,
  type EmbedDtype,
  type EmbedRuntime,
  type KnowledgeUnavailablePayload,
};

/** Default cache stays at the Jeb repo root, not packages/bot-kit. */
export function modelCacheDir(): string {
  return (
    process.env.JEB_MODEL_CACHE ??
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../.cache/jeb-models")
  );
}

/** Contract and canned-reply processes never load onnxruntime. */
export function skipEmbeddingWarmup(): boolean {
  if (process.env.JEB_CONTRACT_MODE === "1") return true;
  const canned = process.env.JEB_CANNED_REPLY;
  return canned !== undefined && canned.trim() !== "";
}

export const embedDtype = () => kitEmbedDtype(process.env.JEB_EMBED_DTYPE);
export const embedThreads = () => kitEmbedThreads(process.env.JEB_EMBED_THREADS);
export const embedDevice = () => kitEmbedDevice(process.env.JEB_EMBED_DEVICE);

export function localFilesOnly(): boolean {
  if (process.env.JEB_MODEL_LOCAL_ONLY === "0") return false;
  if (process.env.JEB_MODEL_LOCAL_ONLY === "1") return true;
  return process.env.NODE_ENV === "production";
}

function runtime(): EmbedRuntime {
  return {
    cacheDir: modelCacheDir(),
    localFilesOnly: localFilesOnly(),
    dtype: process.env.JEB_EMBED_DTYPE,
    device: process.env.JEB_EMBED_DEVICE,
    threads: process.env.JEB_EMBED_THREADS,
  };
}

export function openaiCompatibleEmbedder(): Embedder {
  return kitOpenaiCompatibleEmbedder({
    model: process.env.JEB_EMBED_MODEL,
    apiKey: process.env.JEB_EMBED_API_KEY,
    baseUrl: process.env.JEB_EMBED_BASE_URL,
  });
}

export function localEmbedder(): Embedder {
  return kitLocalEmbedder(runtime());
}

export function embedderFromEnv(): Embedder {
  return process.env.JEB_EMBED_PROVIDER?.trim() === "openai-compatible" ? openaiCompatibleEmbedder() : localEmbedder();
}

export async function warmLocalEmbeddings(): Promise<number> {
  return kitWarmLocalEmbeddings(runtime());
}

export async function disposeLocalEmbeddings(): Promise<void> {
  await kitDisposeLocalEmbeddings();
}
