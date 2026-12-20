import { localEmbedder, openaiCompatibleEmbedder, type EmbedRuntime } from "@pubky/bot-kit/knowledge/embed";

export function embeddingRuntime(env: NodeJS.ProcessEnv): EmbedRuntime {
  return {
    cacheDir: env.JEB_MODEL_CACHE,
    dtype: env.JEB_EMBED_DTYPE,
    device: env.JEB_EMBED_DEVICE,
    threads: env.JEB_EMBED_THREADS,
    localFilesOnly:
      env.JEB_MODEL_LOCAL_ONLY === "1" || (env.JEB_MODEL_LOCAL_ONLY !== "0" && env.NODE_ENV === "production"),
  };
}

export function embedderFromEnv(env: NodeJS.ProcessEnv) {
  if (env.JEB_EMBED_PROVIDER?.trim() === "openai-compatible") {
    return openaiCompatibleEmbedder({
      model: env.JEB_EMBED_MODEL,
      apiKey: env.JEB_EMBED_API_KEY,
      baseUrl: env.JEB_EMBED_BASE_URL,
    });
  }
  return localEmbedder(embeddingRuntime(env));
}
