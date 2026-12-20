// Keep these diagnostics independent of driver messages, paths and environment values.
const messages = {
  forbidden_credentials: "Knowledge does not accept key material or non-retrieval credentials",
  invalid_database_url: "DATABASE_URL must identify the read-only corpus database",
  invalid_bind: "Invalid JEB_KNOWLEDGE_BIND",
  invalid_port: "Invalid JEB_KNOWLEDGE_PORT",
  invalid_token: "PUBCHI_KNOWLEDGE_TOKEN must be at least 32 bytes",
  invalid_private_host: "JEB_KNOWLEDGE_PRIVATE_HOST must be a hostname without scheme, port or path",
  embedding_config: "Check JEB_EMBED_PROVIDER, JEB_EMBED_MODEL and JEB_EMBED_API_KEY",
  database_check: "Could not connect to the corpus database or check access",
  unsafe_database_role: "Knowledge requires a dedicated read-only corpus login",
  embedding_warmup: "Local embedding model failed to load or warm up",
  listener: "Could not start the Knowledge listener",
};

export class KnowledgeStartupError extends Error {
  constructor(readonly reason: keyof typeof messages) {
    super(messages[reason]);
  }
}
