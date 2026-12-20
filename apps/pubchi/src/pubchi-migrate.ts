import { log } from "@pubky/bot-kit/log";
import { assertPubchiArgs } from "./pubchi-cli.js";
import { assertPubchiMigrationConfig, PUBCHI_MIGRATOR_ROLE, runPubchiMigrations } from "./pubchi-database.js";

log.level = process.env.JEB_LOG_LEVEL ?? "info";

assertPubchiArgs(PUBCHI_MIGRATOR_ROLE);
const databaseUrl = assertPubchiMigrationConfig();
await runPubchiMigrations(databaseUrl);
