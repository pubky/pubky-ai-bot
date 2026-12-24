import pg from "pg";
import { log } from "@pubky/bot-kit/log";
import { INTENT_REGEX_TABLES } from "@pubky/bot-kit/nlq/intent-tables";
import { envSwitchOn } from "./env.js";
import { switchOn } from "@pubky/bot-kit/queue/switch-store";
import { PubchiMigrator } from "./infrastructure/database/pubchi-migrator.js";
import { assertPubchiArgs } from "./pubchi-cli.js";
import { pubchiConfigFromEnv } from "./pubchi-config.js";
import {
  PUBCHI_RUNTIME_ROLE,
  pubchiRuntimeReadiness,
  requirePubchiMigrationsReady,
  requirePubchiRuntimeTables,
} from "./pubchi-database.js";
import { runPubchiProcess } from "./process.js";

log.level = process.env.JEB_LOG_LEVEL ?? "info";

assertPubchiArgs(PUBCHI_RUNTIME_ROLE);
const cfg = pubchiConfigFromEnv();
const pool = new pg.Pool({ connectionString: cfg.databaseUrl });
// Without a listener, an idle connection that the database closes ends the process.
pool.on("error", () => log.error("Pubchi database connection lost"));
const migrator = new PubchiMigrator(pool);
let stopPubchi: () => Promise<void>;
try {
  await requirePubchiMigrationsReady(migrator);
  await requirePubchiRuntimeTables(pool);
  stopPubchi = await runPubchiProcess({
    mode: "runtime",
    cfg,
    pool,
    tables: INTENT_REGEX_TABLES,
    storeSwitchOn: () => switchOn(pool, "scout"),
    feedSwitchOn: async () => envSwitchOn("feed") || (await switchOn(pool, "feed")),
    readiness: () => pubchiRuntimeReadiness(pool, migrator, { cacheTtlMs: 60_000 }),
  });
} catch (error) {
  await pool.end();
  throw error;
}

async function close(): Promise<void> {
  try {
    await stopPubchi();
  } finally {
    await pool.end();
  }
}

let stopping = false;
function shutdown(): void {
  if (stopping) return;
  stopping = true;
  void close().then(
    () => process.exit(0),
    () => {
      log.error("Pubchi shutdown failed");
      process.exit(1);
    },
  );
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
log.info({ role: PUBCHI_RUNTIME_ROLE, mode: "runtime", bind: cfg.pubchiBind, port: cfg.pubchiPort }, "started");
