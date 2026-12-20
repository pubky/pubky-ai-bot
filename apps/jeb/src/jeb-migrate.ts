import { Store } from "./db.js";
import { assertNoKeyMaterial } from "./keys.js";

/** One-shot job. The owner URL is scoped to this process, never a supervisor option. */
export async function migrateJeb(): Promise<void> {
  assertNoKeyMaterial();
  const url = process.env.DATABASE_URL?.trim();
  const botPk = process.env.JEB_BOT_PK?.trim();
  if (!url) throw new Error("Jeb migration requires DATABASE_URL");
  if (!botPk || !/^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/.test(botPk)) {
    throw new Error("Jeb migration requires a valid public JEB_BOT_PK");
  }
  for (const name of [
    "JEB_SKIP_MIGRATIONS",
    "JEB_DATABASE_URL",
    "JEB_DB_URL_INGEST",
    "JEB_DB_URL_REASON",
    "JEB_DB_URL_PUBLISH",
    "PUBCHI_RUNTIME_DATABASE_URL",
    "PUBCHI_MIGRATOR_DATABASE_URL",
    "PUBCHI_KNOWLEDGE_TOKEN",
    "PUBCHI_SELF_HOSTED_BRAIN_API_KEY",
    "JEB_HOMESERVER",
    "JEB_SIGNUP_TOKEN",
    "ADMIN_TOKEN",
    "JEB_ADMIN_TOKEN",
    "JEB_NLQ_TOKEN",
    "JEB_MODEL_API_KEY",
    "JEB_EMBED_API_KEY",
    "JEB_BRAVE_API_KEY",
    "OPENAI_API_KEY",
    "MOONSHOT_API_KEY",
    "ANTHROPIC_API_KEY",
    "JEB_GITHUB_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
  ]) {
    if (process.env[name] !== undefined) throw new Error(`Jeb migration forbids ${name}`);
  }

  // Passing the operator identity disables the paused rehearsal exception.
  const store = new Store(url, botPk);
  try {
    await store.migrate();
    await store.assertPublisherIdentity(botPk);
  } finally {
    await store.close();
  }
}
