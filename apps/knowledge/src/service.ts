import { once } from "node:events";
import pg from "pg";
import { embedderFromEnv, embeddingRuntime } from "./embedding.js";
import { disposeLocalEmbeddings, warmLocalEmbeddings } from "@pubky/bot-kit/knowledge/embed";
import { log } from "@pubky/bot-kit/log";
import { assertNoKeyMaterial } from "@pubky/bot-kit/security/keyless";
import { knowledgeAddressFromEnv } from "./address.js";
import { assertReadOnly } from "./read-only.js";
import { assertKnowledgeEndpointConfig, listenKnowledge } from "./http.js";
import { KnowledgeStartupError } from "./startup-error.js";

const FORBIDDEN_CREDENTIALS = [
  "JEB_SIGNUP_TOKEN",
  "JEB_GITHUB_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "ADMIN_TOKEN",
  "JEB_ADMIN_TOKEN",
  "JEB_NLQ_TOKEN",
  "JEB_MODEL_API_KEY",
  "PUBCHI_SELF_HOSTED_BRAIN_API_KEY",
  "JEB_BRAVE_API_KEY",
  "OPENAI_API_KEY",
  "MOONSHOT_API_KEY",
  "ANTHROPIC_API_KEY",
  "JEB_DATABASE_URL",
  "JEB_DB_URL_INGEST",
  "JEB_DB_URL_REASON",
  "JEB_DB_URL_PUBLISH",
  "PUBCHI_RUNTIME_DATABASE_URL",
  "PUBCHI_MIGRATOR_DATABASE_URL",
];

export function knowledgeConfigFromEnv() {
  try {
    assertNoKeyMaterial(process.env);
  } catch {
    throw new KnowledgeStartupError("forbidden_credentials");
  }
  if (FORBIDDEN_CREDENTIALS.some((name) => process.env[name] !== undefined)) {
    throw new KnowledgeStartupError("forbidden_credentials");
  }
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl || !/^postgres(?:ql)?:\/\//i.test(databaseUrl) || !URL.canParse(databaseUrl)) {
    throw new KnowledgeStartupError("invalid_database_url");
  }
  const token = process.env.PUBCHI_KNOWLEDGE_TOKEN?.trim() ?? "";
  const privateHost = process.env.JEB_KNOWLEDGE_PRIVATE_HOST?.trim() ?? "";
  assertKnowledgeEndpointConfig(token, privateHost);
  const { bind, port } = knowledgeAddressFromEnv();
  const provider = process.env.JEB_EMBED_PROVIDER?.trim() || "local";
  if (provider !== "local" && provider !== "openai-compatible") throw new KnowledgeStartupError("embedding_config");
  return { databaseUrl, token, privateHost, bind, port, local: provider === "local" };
}

export async function startKnowledge(config: ReturnType<typeof knowledgeConfigFromEnv>) {
  let pool: pg.Pool | undefined;
  async function release(): Promise<void> {
    await Promise.all([pool?.end(), config.local ? disposeLocalEmbeddings() : undefined]);
  }

  let reason: KnowledgeStartupError["reason"] = "embedding_config";
  try {
    const embedder = embedderFromEnv(process.env);
    reason = "database_check";
    // Require the login's own read-only default. A connection override could mask a misconfigured role.
    pool = new pg.Pool({
      connectionString: config.databaseUrl,
      max: 4,
      connectionTimeoutMillis: 2_000,
      statement_timeout: 2_000,
      query_timeout: 2_500,
    });
    pool.on("error", () => log.error("Knowledge database connection lost"));
    await assertReadOnly(pool);
    if (config.local) {
      reason = "embedding_warmup";
      await warmLocalEmbeddings(embeddingRuntime(process.env));
    }
    reason = "listener";
    const { bind, port, token, privateHost } = config;
    const server = listenKnowledge({ bind, port, token, privateHost, pool, embedder });
    await once(server, "listening");
    return {
      server,
      async close() {
        try {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        } finally {
          await release();
        }
      },
    };
  } catch (error) {
    await release();
    throw error instanceof KnowledgeStartupError ? error : new KnowledgeStartupError(reason);
  }
}
