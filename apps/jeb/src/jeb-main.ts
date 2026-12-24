import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { configFromProcessEnv, parseRole, type Config } from "./config.js";
import { Store } from "./db.js";
import { runIngest } from "./ingest.js";
import { runPublish } from "./publish.js";
import { runReason } from "./reason.js";
import { assertSigningKeyMatchesBotPk } from "./homeserver.js";
import {
  assertNoKeyMaterial,
  assertNoPublisherForbiddenEnv,
  ingestChildEnv,
  publishChildEnv,
  reasonChildEnv,
} from "./keys.js";
import { log } from "./log.js";
import { envSwitchOn } from "./switches.js";
import { runKnowledgeIngest } from "./knowledge/run-ingest.js";
import { mentionUrisFromArgv, replaceFlagFromArgv, replyUriFromArgv, runRequeue } from "./requeue.js";
import { superviseRoles } from "./role-supervisor.js";
import { runCollectionsCli } from "./collections.js";
import { runTagsCli } from "./tags.js";
import pg from "pg";

async function runAll(cfg: Config): Promise<0 | 1> {
  const botPk = assertSigningKeyMatchesBotPk(cfg.secretKeyHex, cfg.botPk);
  const parentStore = new Store(cfg.databaseUrl);
  try {
    await parentStore.migrate(botPk);
    await parentStore.assertPublisherIdentity(botPk);
    const chunks = await parentStore.knowledgeChunkCount();
    if (chunks === 0) {
      log.info("knowledge corpus empty; run --role ingest-knowledge");
    }
  } finally {
    await parentStore.close();
  }
  const self = fileURLToPath(import.meta.url);
  return superviseRoles((watch) => {
    const spawnRole = (role: "ingest" | "reason" | "publish", env: NodeJS.ProcessEnv) => {
      // Only supervised roles share a host and consecutive health ports.
      const args = [self, "--role", role];
      if (role === "ingest") args.push("--aggregate-readiness");
      const child = spawn(process.execPath, args, {
        env: { ...env, JEB_BOT_PK: botPk, JEB_SKIP_MIGRATIONS: "1" },
        stdio: "inherit",
      });
      watch(role, child);
    };
    // Only the publisher receives the signing key and admin listener.
    spawnRole("ingest", ingestChildEnv(process.env));
    spawnRole("reason", reasonChildEnv(process.env));
    spawnRole("publish", publishChildEnv(process.env));
    log.info({ role: "all", bot: botPk }, "started");
  });
}

function argFlag(flag: string, argv = process.argv): boolean {
  return argv.includes(flag);
}

function argValue(flag: string, argv = process.argv): string | undefined {
  const i = argv.indexOf(flag);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("-")) return argv[i + 1];
  return undefined;
}

const role = parseRole();
if (role === "pubchi" || role === "pubchi-migrate") throw new Error("Use the dedicated Pubchi entry point");
if (role === "jeb-migrate") {
  const { migrateJeb } = await import("./jeb-migrate.js");
  await migrateJeb();
  process.exit(0);
}
if (role === "publish") {
  assertNoPublisherForbiddenEnv();
}
const requireSecret = role === "all" || role === "publish" || role === "tags";
if (!requireSecret) assertNoKeyMaterial();
// Importing the shared configuration must never load Jeb's signing-key reader.
const cfg = requireSecret
  ? configFromProcessEnv({ role, requireSecret, secretKeyHex: (await import("./signing-key.js")).secretFromEnv() })
  : configFromProcessEnv({ role, requireSecret });

if (cfg.scrubDisabledRules.size > 0) {
  log.warn(
    { event: "security_event", rules: [...cfg.scrubDisabledRules] },
    "secret-scrubber rules disabled via JEB_SCRUB_DISABLED_RULES (emergency valve)",
  );
}

if (role === "ingest-knowledge") {
  const result = await runKnowledgeIngest({
    databaseUrl: cfg.databaseUrl,
    full: argFlag("--full"),
    sourceFilter: argValue("--source"),
  });
  if (!result.ok) {
    log.info({ err: result.error }, "ingest-knowledge failed");
    console.error(result.error);
    process.exit(1);
  }
  console.log(JSON.stringify(result.report, null, 2));
  const { deleted, refused, unavailable } = result.report.ingest;
  const summary = { chunks: result.report.db.chunks, deleted, refused, unavailable, wall_ms: result.report.wall_ms };
  if (unavailable > 0) log.warn(summary, "ingest-knowledge incomplete, unavailable content kept its index");
  else log.info(summary, "ingest-knowledge done");
  process.exit(result.exitCode);
}

if (role === "requeue") {
  const uris = mentionUrisFromArgv(process.argv);
  if (uris.length === 0) {
    console.error("requeue requires --mention <post URI>");
    process.exit(1);
  }
  let replyUri: string | undefined;
  try {
    replyUri = replyUriFromArgv(process.argv);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  const result = await runRequeue(cfg, uris, {
    replace: replaceFlagFromArgv(process.argv),
    replyUri,
  });
  for (const line of result.lines) console.log(line);
  process.exit(result.ok ? 0 : 1);
}

if (role === "drafts") {
  const { runDraftsRole } = await import("./drafts/cli.js");
  const result = await runDraftsRole(cfg);
  for (const line of result.lines) console.log(line);
  process.exit(result.ok ? 0 : 1);
}

if (role === "optouts") {
  const store = new Store(cfg.databaseUrl);
  await store.migrate();
  try {
    const rows = await store.listUserOptouts();
    for (const row of rows) {
      const at = row.opted_out_at instanceof Date ? row.opted_out_at.toISOString() : String(row.opted_out_at);
      console.log(`${row.pubky}\t${at}\t${row.reason ?? ""}`);
    }
    console.log(`count=${rows.length}`);
  } finally {
    await store.close();
  }
  process.exit(0);
}

if (role === "tags") {
  const result = await runTagsCli(cfg);
  for (const line of result.lines) console.log(line);
  process.exit(result.ok ? 0 : 1);
}

if (role === "scout-canary") {
  const { runScoutCanaryOnce } = await import("./scout/canary.js");
  const store = new Store(cfg.databaseUrl);
  let code = 1;
  try {
    await store.migrate();
    const result = await runScoutCanaryOnce(cfg, store.pool, () => store.tripScoutSwitch());
    console.log(JSON.stringify(result, null, 2));
    code = result.outcome === "fail" ? 1 : result.outcome === "unknown" ? 2 : 0;
  } finally {
    await store.close();
  }
  process.exit(code);
}

if (role === "collections") {
  const result = await runCollectionsCli(cfg);
  for (const line of result.lines) console.log(line);
  process.exit(result.ok ? 0 : 1);
}

if (role === "weekly") {
  const { runWeeklyCli } = await import("./weekly/cli.js");
  const result = await runWeeklyCli(cfg);
  for (const line of result.lines) console.log(line);
  process.exit(result.ok ? 0 : 1);
}

if (role === "projects") {
  const { runProjectsCli } = await import("./weekly/projects-cli.js");
  const result = await runProjectsCli(cfg);
  for (const line of result.lines) console.log(line);
  process.exit(result.ok ? 0 : 1);
}

if (role === "nlq") {
  const { runNlqProcess } = await import("@pubky/bot-kit/nlq/process");
  const { nlqBind: parseNlqBind, parseNlqDailyQueries, parseNlqPort } = await import("@pubky/bot-kit/nlq/env");
  const { INTENT_REGEX_TABLES } = await import("./intent.js");
  const { DatabaseMigrator } = await import("./infrastructure/database/migrator.js");
  const { switchOnSql } = await import("./db.js");
  const pool = new pg.Pool({ connectionString: cfg.databaseUrl });
  const migrator = new DatabaseMigrator(pool);
  await migrator.prepareRuntime();
  const nlqBind = parseNlqBind(process.env.JEB_NLQ_BIND);
  const nlqPort = parseNlqPort(process.env.JEB_NLQ_PORT);
  const stopNlq = await runNlqProcess({
    assertNoKeyMaterial,
    envSwitchOn,
    token: process.env.JEB_NLQ_TOKEN,
    allowNonLoopback: process.env.JEB_NLQ_BIND_DANGEROUS === "1",
    cfg: {
      ...cfg,
      nexusUrl: cfg.nexusUrl,
      nlqPort,
      nlqBind,
      nlqDailyQueries: parseNlqDailyQueries(process.env.JEB_NLQ_DAILY_QUERIES),
    },
    pool,
    tables: INTENT_REGEX_TABLES,
    storeSwitchOn: () => switchOnSql(pool, "scout"),
  });
  const stop = async () => {
    await stopNlq();
    await pool.end();
  };
  process.on("SIGINT", () => void stop().then(() => process.exit(0)));
  process.on("SIGTERM", () => void stop().then(() => process.exit(0)));
  log.info({ role, bot: cfg.botPk, bind: nlqBind, port: nlqPort }, "started");
} else if (role === "all") {
  process.exit(await runAll(cfg));
} else {
  let stop: () => Promise<void>;
  if (role === "ingest") stop = await runIngest(cfg, argFlag("--aggregate-readiness"));
  else if (role === "reason") stop = await runReason(cfg);
  else stop = await runPublish(cfg);

  process.on("SIGINT", () => void stop().then(() => process.exit(0)));
  process.on("SIGTERM", () => void stop().then(() => process.exit(0)));
  log.info({ role, bot: cfg.botPk }, "started");
}
