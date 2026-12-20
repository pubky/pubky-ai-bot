import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import pg from "pg";

/** Database name reserved for `vitest` / `npm test`. Never a live bot. */
export const SUITE_DATABASE_NAME = "jeb_vitest";

/** Shared local-dev default; host/user come from DATABASE_URL when set. */
export const DEFAULT_SUITE_DATABASE_URL = `postgres://127.0.0.1:5432/${SUITE_DATABASE_NAME}`;

const FORBIDDEN_DATABASE_NAMES = new Set(["jeb_stage1_test", "jeb", "postgres"]);
const SUITE_DATABASE_SUFFIX_PATTERN = /^[a-z0-9_]{1,16}$/;
const KNOWLEDGE_TEST_DEFAULT = "postgres://127.0.0.1:5432/jeb_knowledge_unit";
const KNOWLEDGE_URL_KEY = "JEB_KNOWLEDGE_TEST_DATABASE_URL";
const TARGET_OVERRIDE = /^(host|hostaddr|port|database|dbname|service|connectionString)$/i;

function guardedDatabaseName(key: string, connectionString: string): string {
  try {
    const url = new URL(connectionString);
    // Resolve names the same way as the pools, including pg's defaults for
    // protected URLs. Constructing a client does not open a connection.
    const { database } = new pg.Client({ connectionString });
    if (
      /^postgres(ql)?:\/\//i.test(connectionString) &&
      database?.trim() &&
      !database.includes("\0") &&
      Buffer.byteLength(database) <= 63
    ) {
      if (key !== KNOWLEDGE_URL_KEY) return database;
      // Destructive tests require a single explicit target. Ordinary options
      // such as sslmode and application_name are OK.
      if (
        url.hostname &&
        !url.hash &&
        !database.includes("/") &&
        database === decodeURI(url.pathname.slice(1)) &&
        ![...url.searchParams.keys()].some((k) => TARGET_OVERRIDE.test(k))
      )
        return database;
    }
  } catch {
    // Parser errors can include credentials.
  }
  throw new Error(`Cannot verify ${key} for knowledge tests. Use a PostgreSQL URL with an explicit database name.`);
}

// Compare database names even across different hosts and ports. DNS aliases,
// loopback addresses and port forwarding can all reach the same database.
function botDatabaseNames(env: NodeJS.ProcessEnv): Set<string> {
  const names = new Set<string>(JSON.parse(env.JEB_TEST_BOT_DATABASE_NAMES ?? "[]"));
  for (const key of ["DATABASE_URL", "JEB_DB_URL_REASON", "JEB_DB_URL_INGEST", "JEB_DB_URL_PUBLISH"]) {
    const url = env[key]?.trim();
    if (url) names.add(guardedDatabaseName(key, url));
  }
  return names;
}

export function knowledgeTestDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env[KNOWLEDGE_URL_KEY]?.trim() || KNOWLEDGE_TEST_DEFAULT;
  const name = guardedDatabaseName(KNOWLEDGE_URL_KEY, url);
  const protectedNames = botDatabaseNames(env);
  for (const key of [
    "JEB_EVAL_DATABASE_URL",
    "JEB_SUITE_DATABASE_URL",
    "JEB_DATABASE_URL",
    "PUBCHI_RUNTIME_DATABASE_URL",
    "PUBCHI_MIGRATOR_DATABASE_URL",
  ]) {
    const target = env[key]?.trim();
    if (target) protectedNames.add(guardedDatabaseName(key, target));
  }
  if (
    protectedNames.has(name) ||
    FORBIDDEN_DATABASE_NAMES.has(name) ||
    ["jeb_eval", "pubchi", "template0", "template1"].includes(name) ||
    name === SUITE_DATABASE_NAME ||
    name.startsWith(`${SUITE_DATABASE_NAME}_`)
  ) {
    throw new Error(
      `${KNOWLEDGE_URL_KEY} must name a separate disposable database. Knowledge tests delete data. ` +
        "Do not reuse DATABASE_URL, a role database, the Vitest suite or JEB_EVAL_DATABASE_URL.",
    );
  }
  return url;
}

export function databaseName(url: string): string {
  const u = new URL(url.replace(/^postgres(ql)?:\/\//, "http://"));
  return decodeURIComponent(u.pathname.replace(/^\//, ""));
}

export function postgresProtocol(url: string): "postgres" | "postgresql" {
  return url.startsWith("postgresql://") ? "postgresql" : "postgres";
}

export function formatPostgresUrl(url: string, pathname: string): string {
  const u = new URL(url.replace(/^postgres(ql)?:\/\//, "http://"));
  u.pathname = pathname.startsWith("/") ? pathname : `/${pathname}`;
  const proto = postgresProtocol(url);
  const auth = u.username ? `${u.username}${u.password ? `:${u.password}` : ""}@` : "";
  return `${proto}://${auth}${u.host}${u.pathname}${u.search}`;
}

export function rewriteDatabaseName(url: string, name: string): string {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) {
    throw new Error(`refusing unsafe database name ${name}`);
  }
  return formatPostgresUrl(url, `/${name}`);
}

export function adminDatabaseUrl(url: string): string {
  return formatPostgresUrl(url, "/postgres");
}

export function worktreeRoot(): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: process.cwd(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return process.cwd();
  }
}

export function defaultSuiteDatabaseSuffix(root: string = worktreeRoot()): string {
  return createHash("sha256").update(root).digest("hex").slice(0, 6);
}

export function suiteDatabaseName(env: NodeJS.ProcessEnv = process.env, root: string = worktreeRoot()): string {
  const configured = env.JEB_SUITE_DATABASE_SUFFIX;
  if (configured === "") return SUITE_DATABASE_NAME;
  const suffix = configured === undefined ? defaultSuiteDatabaseSuffix(root) : configured.trim();
  if (!SUITE_DATABASE_SUFFIX_PATTERN.test(suffix) || FORBIDDEN_DATABASE_NAMES.has(suffix)) {
    throw new Error(`refusing unsafe suite database suffix ${suffix}`);
  }
  return `${SUITE_DATABASE_NAME}_${suffix}`;
}

/**
 * Resolve the suite URL from this repo's existing env idiom: take host and
 * credentials from `JEB_SUITE_DATABASE_URL` or `DATABASE_URL`, then force the
 * database name to the per-worktree suite name so a shell leftover pointing at
 * `jeb_stage1_test` cannot be inherited by the suite.
 */
export function suiteDatabaseUrl(env: NodeJS.ProcessEnv = process.env, root: string = worktreeRoot()): string {
  const template = env.JEB_SUITE_DATABASE_URL?.trim() || env.DATABASE_URL?.trim() || DEFAULT_SUITE_DATABASE_URL;
  const url = rewriteDatabaseName(template, suiteDatabaseName(env, root));
  const name = databaseName(url);
  if (
    FORBIDDEN_DATABASE_NAMES.has(name) ||
    (name !== SUITE_DATABASE_NAME && !name.startsWith(`${SUITE_DATABASE_NAME}_`))
  ) {
    throw new Error(`tests must not use database ${name}; expected ${SUITE_DATABASE_NAME} or a safe suffix`);
  }
  return url;
}

export function pinSuiteDatabaseEnv(env: NodeJS.ProcessEnv = process.env): string {
  // Config, global setup and workers all pin the suite. Keep only names across
  // rewrites, even when an explicit eval URL masks the original DATABASE_URL.
  env.JEB_TEST_BOT_DATABASE_NAMES = JSON.stringify([...botDatabaseNames(env)]);
  const originalDb = env.DATABASE_URL?.trim();
  const url = suiteDatabaseUrl(env);
  if (!env.JEB_EVAL_DATABASE_URL?.trim()) {
    if (originalDb && databaseName(originalDb) !== suiteDatabaseName(env)) {
      env.JEB_EVAL_DATABASE_URL = originalDb;
    } else {
      env.JEB_EVAL_DATABASE_URL = rewriteDatabaseName(url, "jeb_eval");
    }
  }
  env.DATABASE_URL = url;
  delete env.JEB_DB_URL_REASON;
  delete env.JEB_DB_URL_INGEST;
  delete env.JEB_DB_URL_PUBLISH;
  delete env.JEB_SKIP_MIGRATIONS;
  return url;
}

export function postgresUnreachableError(url: string, cause: unknown): Error {
  const u = new URL(url.replace(/^postgres(ql)?:\/\//, "http://"));
  const role = u.username || "(default role)";
  const hint =
    `Jeb tests need a reachable Postgres to create and migrate the suite database. ` +
    `Start Postgres (e.g. brew services start postgresql@17) and ensure role "${role}" can connect to ${u.host}. ` +
    `Do not skip these tests; a green skip hides the same class of failure as a shared database.`;
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new Error(`${hint} (${detail})`);
}

export async function ensureSuiteDatabase(url: string): Promise<void> {
  const name = databaseName(url);
  if (name !== SUITE_DATABASE_NAME && !name.startsWith(`${SUITE_DATABASE_NAME}_`)) {
    throw new Error(`refusing to create database ${name}`);
  }
  const admin = new pg.Client({ connectionString: adminDatabaseUrl(url) });
  try {
    await admin.connect();
  } catch (e) {
    throw postgresUnreachableError(url, e);
  }
  try {
    const found = await admin.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname = $1", [name]);
    if (found.rowCount === 0) {
      await admin.query(`CREATE DATABASE ${name}`);
    }
  } catch (e) {
    throw postgresUnreachableError(url, e);
  } finally {
    await admin.end();
  }
}

export async function ownedPublicTables(client: pg.Client): Promise<string[]> {
  const r = await client.query<{ relname: string }>(
    `SELECT c.relname
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind = 'r'
        AND c.relname <> 'migrations'
      ORDER BY c.relname`,
  );
  return r.rows.map((row) => row.relname);
}

export type ForeignClient = { pid: number; application_name: string; state: string };

export async function foreignClientBackends(client: pg.Client): Promise<ForeignClient[]> {
  const r = await client.query<ForeignClient>(
    `SELECT pid, coalesce(application_name, '') AS application_name, coalesce(state, '') AS state
       FROM pg_stat_activity
      WHERE datname = current_database()
        AND pid <> pg_backend_pid()
        AND backend_type = 'client backend'`,
  );
  return r.rows;
}

/**
 * Tables a live bot writes while answering. Migration seed rows
 * (`kill_switch`, `collection_rules`, `tracked_projects`) are expected and
 * are not treated as a collision.
 */
export const SUITE_COLLISION_TABLES = [
  "handled_mentions",
  "work_queue",
  "publish_requests",
  "evidence",
  "token_usage",
  "scout_queries",
  "web_queries",
  "corrections",
] as const;

export async function nonemptyOwnedTables(client: pg.Client): Promise<Array<{ table: string; n: number }>> {
  const present = new Set(await ownedPublicTables(client));
  const out: Array<{ table: string; n: number }> = [];
  for (const table of SUITE_COLLISION_TABLES) {
    if (!present.has(table)) continue;
    const r = await client.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${quoteIdent(table)}`);
    const n = r.rows[0]?.n ?? 0;
    if (n > 0) out.push({ table, n });
  }
  return out;
}

function quoteIdent(name: string): string {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`refusing to quote ${name}`);
  return `"${name}"`;
}

export function collisionError(opts: {
  database: string;
  foreign: ForeignClient[];
  rows: Array<{ table: string; n: number }>;
}): Error {
  const bits: string[] = [];
  if (opts.foreign.length > 0) {
    const detail = opts.foreign
      .map((f) => `pid=${f.pid} app=${f.application_name || "(none)"} state=${f.state || "(none)"}`)
      .join("; ");
    bits.push(
      `${opts.foreign.length} other client connection(s) to "${opts.database}" (${detail}). ` +
        `A stray bot (for example \`--role reason\` inherited from a sibling worktree) or another test run is using this database.`,
    );
  }
  if (opts.rows.length > 0) {
    const detail = opts.rows.map((r) => `${r.table}=${r.n}`).join(", ");
    bits.push(
      `database "${opts.database}" is not empty at suite start (${detail}). ` +
        `A previous suite crashed before teardown, or another process wrote rows. ` +
        `This used to surface as scattered assertion failures and was misread as leftover row pollution.`,
    );
  }
  return new Error(
    `Jeb test database collision: ${bits.join(" ")} ` +
      `Kill the extra process (or drop leftover rows in ${opts.database}) and re-run. ` +
      `Tests never use jeb_stage1_test; live bots must not be pointed at ${opts.database}.`,
  );
}

export async function assertSuiteDatabaseIdle(url: string, expectedName: string = databaseName(url)): Promise<void> {
  const client = new pg.Client({ connectionString: url, application_name: "jeb-vitest-setup" });
  try {
    await client.connect();
  } catch (e) {
    throw postgresUnreachableError(url, e);
  }
  try {
    const current = await client.query<{ current_database: string }>("SELECT current_database()");
    const name = current.rows[0]?.current_database ?? "";
    if (name !== expectedName) {
      throw new Error(`suite connected to ${name}, expected ${expectedName}`);
    }
    const foreign = await foreignClientBackends(client);
    const rows = await nonemptyOwnedTables(client);
    if (foreign.length > 0 || rows.length > 0) {
      throw collisionError({ database: name, foreign, rows });
    }
  } finally {
    await client.end();
  }
}

export async function truncateOwnedTables(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url, application_name: "jeb-vitest-teardown" });
  await client.connect();
  try {
    const present = new Set(await ownedPublicTables(client));
    const tables = SUITE_COLLISION_TABLES.filter((t) => present.has(t));
    if (tables.length === 0) return;
    const list = tables.map(quoteIdent).join(", ");
    await client.query(`TRUNCATE ${list} CASCADE`);
  } finally {
    await client.end();
  }
}

export function findPgBinary(name: "pg_dump" | "pg_restore", major: number): string {
  const candidates = [`/opt/homebrew/opt/postgresql@${major}/bin/${name}`, `/usr/lib/postgresql/${major}/bin/${name}`];
  const bin = candidates.find((candidate) => existsSync(candidate)) ?? name;
  let version: string;
  try {
    version = execFileSync(bin, ["--version"], { encoding: "utf8" }).trim();
  } catch (cause) {
    throw new Error(`Cannot run ${bin} --version. Install the PostgreSQL ${major} client tools.`, { cause });
  }
  const reportedMajor = version.match(/\(PostgreSQL\)\s+(\d+)(?:\.|\s|$)/)?.[1];
  if (Number(reportedMajor) !== major) {
    throw new Error(`Expected ${name} for PostgreSQL ${major}, got ${version} from ${bin}.`);
  }
  return bin;
}
