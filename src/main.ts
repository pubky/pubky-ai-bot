import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { configFromProcessEnv, parseRole, type Config } from "./config.js";
import { Store } from "./db.js";
import { runIngest } from "./ingest.js";
import { runPublish } from "./publish.js";
import { runReason } from "./reason.js";
import { assertSigningKeyMatchesBotPk } from "./homeserver.js";
import { assertNoPublisherForbiddenEnv, ingestChildEnv, publishChildEnv, reasonChildEnv } from "./keys.js";
import { log } from "./log.js";
import { runKnowledgeIngest } from "./knowledge/run-ingest.js";
import { mentionUrisFromArgv, replaceFlagFromArgv, replyUriFromArgv, runRequeue } from "./requeue.js";
import { SHUTDOWN_GRACE_MS } from "./shutdown.js";
import { runCollectionsCli } from "./collections.js";
import { runTagsCli } from "./tags.js";
import { assertPubchiProductionConfig } from "./pubchi-production.js";
import {
  assertPubchiMigrationConfig,
  PUBCHI_MIGRATOR_ROLE,
  PUBCHI_RUNTIME_ROLE,
  pubchiRuntimeReadiness,
  requirePubchiMigrationsReady,
  requirePubchiRuntimeTables,
  runPubchiMigrations,
} from "./pubchi-database.js";
import { envSwitchOn } from "./switches.js";
import pg from "pg";

async function runAll(cfg: Config): Promise<() => Promise<void>> {
  const botPk = assertSigningKeyMatchesBotPk(cfg.secretKeyHex, cfg.botPk);
  const parentStore = new Store(cfg.databaseUrl);
  await parentStore.migrate();
  try {
    const chunks = await parentStore.knowledgeChunkCount();
    if (chunks === 0) {
      log.info("knowledge corpus empty; run --role ingest-knowledge");
    }
  } finally {
    await parentStore.close();
  }
  const self = fileURLToPath(import.meta.url);
  const children: ChildProcess[] = [];
  const spawnRole = (role: "ingest" | "reason" | "publish", env: NodeJS.ProcessEnv) => {
    const child = spawn(process.execPath, [self, "--role", role], {
      env: { ...env, JEB_BOT_PK: botPk, JEB_SKIP_MIGRATIONS: "1" },
      stdio: "inherit",
    });
    child.on("exit", (code) => {
      if (code && code !== 0) log.info({ role, code }, "child exited");
    });
    children.push(child);
  };
  // Minimal env per role: ingest, reason, and publish each get explicit
  // allowlists. Only publish holds the signing key and admin listener; none of
  // the three child roles receive JEB_GITHUB_TOKEN, GITHUB_TOKEN, or GH_TOKEN.
  spawnRole("ingest", ingestChildEnv(process.env));
  spawnRole("reason", reasonChildEnv(process.env));
  spawnRole("publish", publishChildEnv(process.env));
  return async () => {
    for (const c of children) c.kill("SIGTERM");
    await Promise.all(
      children.map(
        (c) =>
          new Promise<void>((resolve) => {
            if (c.exitCode !== null) {
              resolve();
              return;
            }
            const t = setTimeout(resolve, SHUTDOWN_GRACE_MS);
            c.once("exit", () => {
              clearTimeout(t);
              resolve();
            });
          }),
      ),
    );
    for (const c of children) {
      if (c.exitCode === null) c.kill("SIGKILL");
    }
  };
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
if (role === "publish") {
  assertNoPublisherForbiddenEnv();
}
const requireSecret = role === "all" || role === "publish" || role === "tags";
const cfg = configFromProcessEnv({ requireSecret, role });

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
  log.info({ chunks: result.report.db.chunks, wall_ms: result.report.wall_ms }, "ingest-knowledge done");
  process.exit(0);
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
  await store.migrate();
  let code = 1;
  try {
    const result = await runScoutCanaryOnce(cfg, store.pool, () => store.setSwitch("scout", true));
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

if (role === PUBCHI_MIGRATOR_ROLE) {
  assertPubchiMigrationConfig();
  await runPubchiMigrations(cfg.databaseUrl);
  process.exit(0);
} else if (role === PUBCHI_RUNTIME_ROLE) {
  assertPubchiProductionConfig(cfg);
  const { assertNoKeyMaterial } = await import("./keys.js");
  assertNoKeyMaterial();
  const { runPubchiProcess } = await import("./pubchi/process.js");
  const { parsePubchiPort, pubchiBind } = await import("./pubchi/env.js");
  const { INTENT_REGEX_TABLES } = await import("./intent.js");
  const { PubchiMigrator } = await import("./infrastructure/database/pubchi-migrator.js");
  const { switchOnSql } = await import("./db.js");
  const pool = new pg.Pool({ connectionString: cfg.databaseUrl });
  const migrator = new PubchiMigrator(pool);
  try {
    await requirePubchiMigrationsReady(migrator);
    await requirePubchiRuntimeTables(pool);
  } catch (error) {
    await pool.end();
    throw error;
  }
  const bind = pubchiBind(process.env.PUBCHI_BIND);
  const port = parsePubchiPort(process.env.PUBCHI_PORT);
  const stopPubchi = await runPubchiProcess({
    mode: "runtime",
    cfg: {
      databaseUrl: cfg.databaseUrl,
      nexusUrl: cfg.nexusUrl,
      scoutUrl: cfg.scoutUrl,
      scoutEnabled: cfg.scoutEnabled,
      scoutTimeoutMs: cfg.scoutTimeoutMs,
      scoutLimitMax: cfg.scoutLimitMax,
      scoutRawEnabled: cfg.scoutRawEnabled,
      scoutPerMentionCap: cfg.scoutPerMentionCap,
      scoutDailyCeiling: cfg.scoutDailyCeiling,
      scoutRawPerUserDaily: cfg.scoutRawPerUserDaily,
      scoutRawGlobalDaily: cfg.scoutRawGlobalDaily,
      scoutProfilePropMax: cfg.scoutProfilePropMax,
      scoutClaimantCap: cfg.scoutClaimantCap,
      scoutMaxQps: cfg.scoutMaxQps,
      scoutSchemaRefreshMs: cfg.scoutSchemaRefreshMs,
      pubchiPort: port,
      pubchiBind: bind,
      brain: cfg.brain,
      model: cfg.model,
      modelApiKey: cfg.modelApiKey,
      modelBaseUrl: cfg.modelBaseUrl,
      modelTemperature: cfg.modelTemperature,
      brainEgressDangerous: cfg.brainEgressDangerous,
      webProvider: cfg.webProvider,
      braveApiKey: cfg.braveApiKey,
      testnet: cfg.testnet,
    },
    pool,
    tables: INTENT_REGEX_TABLES,
    storeSwitchOn: () => switchOnSql(pool, "scout"),
    feedSwitchOn: async () => envSwitchOn("feed") || (await switchOnSql(pool, "feed")),
    readiness: () => pubchiRuntimeReadiness(pool, migrator, { cacheTtlMs: 60_000 }),
  });
  const stop = async () => {
    await stopPubchi();
    await pool.end();
  };
  process.on("SIGINT", () => void stop().then(() => process.exit(0)));
  process.on("SIGTERM", () => void stop().then(() => process.exit(0)));
  log.info({ role, mode: "runtime", bind, port }, "started");
} else if (role === "nlq") {
  const { assertNoKeyMaterial } = await import("./keys.js");
  assertNoKeyMaterial();
  const { runNlqProcess } = await import("./bot-kit/nlq/process.js");
  const { nlqBind: parseNlqBind, parseNlqDailyQueries, parseNlqPort } = await import("./bot-kit/nlq/env.js");
  const { INTENT_REGEX_TABLES } = await import("./intent.js");
  const { DatabaseMigrator } = await import("./infrastructure/database/migrator.js");
  const { switchOnSql } = await import("./db.js");
  const pool = new pg.Pool({ connectionString: cfg.databaseUrl });
  const migrator = new DatabaseMigrator(pool);
  if (process.env.JEB_SKIP_MIGRATIONS !== "1") await migrator.runMigrations();
  const nlqBind = parseNlqBind(process.env.JEB_NLQ_BIND);
  const nlqPort = parseNlqPort(process.env.JEB_NLQ_PORT);
  const stopNlq = await runNlqProcess({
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
} else {
  let stop: () => Promise<void>;
  if (role === "all") stop = await runAll(cfg);
  else if (role === "ingest") stop = await runIngest(cfg);
  else if (role === "reason") stop = await runReason(cfg);
  else stop = await runPublish(cfg);

  process.on("SIGINT", () => void stop().then(() => process.exit(0)));
  process.on("SIGTERM", () => void stop().then(() => process.exit(0)));
  log.info({ role, bot: cfg.botPk }, "started");
}
