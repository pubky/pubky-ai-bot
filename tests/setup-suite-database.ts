import { registerScrubEnvironment } from "@pubky/bot-kit/security/secret-scrub";
import {
  databaseName,
  knowledgeWorkerDatabaseUrl,
  pinSuiteDatabaseEnv,
  resetWorkerDatabase,
  suiteDatabaseName,
} from "./helpers/suite-database.js";

// Integration tests can call app modules directly without their startup code.
registerScrubEnvironment(process.env);
const url = pinSuiteDatabaseEnv();
const name = databaseName(url);
if (name !== suiteDatabaseName()) {
  throw new Error(`test worker DATABASE_URL names ${name}, expected ${suiteDatabaseName()}`);
}
process.env.JEB_KNOWLEDGE_TEST_DATABASE_URL = knowledgeWorkerDatabaseUrl().url;
if (process.env.JEB_DB_URL_REASON || process.env.JEB_DB_URL_INGEST || process.env.JEB_DB_URL_PUBLISH) {
  throw new Error("test worker must not keep per-role database URLs (they can point a role at a live database)");
}
await resetWorkerDatabase();
