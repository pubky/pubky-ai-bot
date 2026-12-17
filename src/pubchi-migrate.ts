import { assertPubchiArgs } from "./pubchi-cli.js";
import { assertPubchiMigrationConfig, PUBCHI_MIGRATOR_ROLE, runPubchiMigrations } from "./pubchi-database.js";

assertPubchiArgs(PUBCHI_MIGRATOR_ROLE);
const databaseUrl = assertPubchiMigrationConfig();
await runPubchiMigrations(databaseUrl);
