import { once } from "node:events";
import pg from "pg";
import { disposeLocalEmbeddings, embedderFromEnv, warmLocalEmbeddings } from "@pubky/bot-kit/knowledge/embed";
import { log } from "@pubky/bot-kit/log";
import { assertNoKeyMaterial } from "@pubky/bot-kit/security/keyless";
import { knowledgeAddressFromEnv } from "./address.js";
import { assertReadOnly } from "./read-only.js";
import { assertKnowledgeEndpointConfig, listenKnowledge } from "./http.js";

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
  "PUBCHI_RUNTIME_DATABASE_URL",
  "PUBCHI_MIGRATOR_DATABASE_URL",
];

export function knowledgeConfigFromEnv() {
  assertNoKeyMaterial();
  if (FORBIDDEN_CREDENTIALS.some((name) => process.env[name] !== undefined)) {
    throw new Error("Knowledge does not accept non-retrieval credentials");
  }
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl || !/^postgres(?:ql)?:\/\//i.test(databaseUrl) || !URL.canParse(databaseUrl)) {
    throw new Error("DATABASE_URL must identify the read-only corpus database");
  }
  const token = process.env.PUBCHI_KNOWLEDGE_TOKEN?.trim() ?? "";
  const privateHost = process.env.JEB_KNOWLEDGE_PRIVATE_HOST?.trim() ?? "";
  assertKnowledgeEndpointConfig(token, privateHost);
  const { bind, port } = knowledgeAddressFromEnv();
  const provider = process.env.JEB_EMBED_PROVIDER?.trim() || "local";
  if (provider !== "local" && provider !== "openai-compatible") throw new Error("Invalid JEB_EMBED_PROVIDER");
  return { databaseUrl, token, privateHost, bind, port, local: provider === "local" };
}

export async function startKnowledge(config: ReturnType<typeof knowledgeConfigFromEnv>) {
  const embedder = embedderFromEnv();
  // Require the login's own read-only default. A connection override could mask a misconfigured role.
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: 4,
    connectionTimeoutMillis: 2_000,
    statement_timeout: 2_000,
    query_timeout: 2_500,
  });
  pool.on("error", () => log.error("Knowledge database connection lost"));

  async function release(): Promise<void> {
    await Promise.all([pool.end(), config.local ? disposeLocalEmbeddings() : undefined]);
  }

  try {
    await assertReadOnly(pool);
    if (config.local) await warmLocalEmbeddings();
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
    throw error;
  }
}
