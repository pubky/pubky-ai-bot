/**
 * Operator helper for cutover and rollback maintenance windows.
 *
 * Subcommands:
 *   snapshot-and-drain [--timeout-ms 120000] [--poll-ms 500]
 *     1. Snapshots pre-maintenance switches + kill_switch idempotently under
 *        the shared transaction-scoped advisory lock.
 *     2. Pauses new mention intake and new weekly scheduling (`consumption`,
 *        `weekly_schedule`) without flipping `weekly`, `global`, or `kill_switch`
 *        so already-accepted replies and queued weekly posts drain cleanly.
 *     3. Polls work_queue, publish_requests, held publishes, artifact_tags,
 *        and pending collection_rules updates until all reach 0.
 *     4. Prints JSON including `window_start_ms` derived from the snapshot's
 *        persisted `captured_at` (identical across retries).
 *
 *   global-pause [--allow-undrained]
 *     Acquires the shared advisory lock, verifies the switch snapshot exists and
 *     all queues/holds/pending collections are clear, then asserts full global
 *     pause (switches + kill_switch).
 *
 *   verify-and-advance [--window-start-ms <ms>] [--window-end-ms <ms>]
 *                      [--bot-pk <z32>] [--nexus-url <url>]
 *     1. Verifies the saved maintenance_switch_snapshot (deriving window_start_ms
 *        from captured_at, or requiring an exact match if --window-start-ms is
 *        supplied) and active global pause.
 *     2. Strictly fetches Nexus notifications since cursor_state.last_ts,
 *        rejects malformed known mention/reply events, honors prior recorded
 *        maintenance windows, clamps clock-skewed post-maintenance notifications,
 *        and verifies zero active queues, holds, or pending collection updates.
 *     3. Atomically rechecks snapshot + global pause + drained queues under the
 *        advisory lock, records intentional prior-window skips, inserts
 *        [window_start_ms, window_end_ms] into public.maintenance_windows, and
 *        advances cursor_state.last_ts.
 *     4. Fails closed with zero DB mutations on any violation (exit 2 when
 *        verification returns `advanced: false`; exit 1 on missing/invalid
 *        preconditions, arguments, or DB/Nexus transport errors).
 *
 *   restore-switches
 *     Atomically restores exact pre-maintenance switches and kill_switch from
 *     public.maintenance_switch_snapshot under the shared advisory lock. Fails
 *     closed if no snapshot exists.
 *
 * Env: DATABASE_URL (required), JEB_BOT_PK, JEB_NEXUS_URL.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  activeQueueCounts,
  advanceCursorForMaintenanceWindow,
  assertGlobalPauseWithSnapshot,
  databaseNowMs,
  pauseIntakeForDrain,
  queuesDrained,
  restoreSwitchesFromSnapshot,
  snapshotSwitchesForMaintenance,
  type Queryable,
} from "../../src/engine/maintenance.js";
import { Nexus } from "../../packages/bot-kit/src/nexus/nexus.js";

class UsageError extends Error {}

function flagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--")) {
    return argv[idx + 1];
  }
  return undefined;
}

function parseIntArg(raw: string | undefined, name: string, fallback?: number): number {
  if (raw === undefined) {
    if (fallback !== undefined) return fallback;
    throw new UsageError(`${name} is required`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new UsageError(`${name} must be a non-negative integer`);
  }
  return n;
}

/**
 * Map arbitrary driver/network/validation errors to fixed safe categories so
 * raw database hostnames, role names, or connection URIs are never printed.
 */
export function classifyMaintenanceCliError(error: unknown): string {
  if (error instanceof UsageError) return `invalid_arguments: ${error.message}`;
  const msg = error instanceof Error ? error.message : String(error);
  const code =
    error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "";
  if (
    /maintenance_switch_snapshot|queues are still active|invalid maintenance window|exceeds reference clock|windowStartMs|requires withTransaction|SAVEPOINT/i.test(
      msg,
    )
  ) {
    return "maintenance_precondition_failed";
  }
  if (/notifications_http_|notifications_invalid_/i.test(msg)) {
    return "nexus_response_invalid";
  }
  if (
    /fetch failed|abort|timeout|ECONN|ENOTFOUND|EAI_AGAIN/i.test(msg) ||
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND"
  ) {
    return "upstream_or_db_connection_failed";
  }
  if (/invalid percent-encoded|invalid uri|invalid url|ERR_INVALID_URL/i.test(msg) || code === "ERR_INVALID_URL") {
    return "invalid_connection_uri";
  }
  if (
    code === "28P01" ||
    code === "28000" ||
    /password authentication|authentication failed|no password supplied/i.test(msg)
  ) {
    return "db_auth_failed";
  }
  if (code === "42501" || /permission denied|must be owner/i.test(msg)) {
    return "db_permission_denied";
  }
  if (code === "42P01" || code === "3D000" || /does not exist/i.test(msg)) {
    return "db_missing_object";
  }
  if (/ssl|tls|certificate/i.test(msg)) {
    return "db_tls_failed";
  }
  return "maintenance_operation_failed";
}

async function withTx<T>(pool: pg.Pool, fn: (tx: Queryable) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client as unknown as Queryable);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore rollback error */
    }
    throw e;
  } finally {
    client.release();
  }
}

async function ensureSnapshotTable(tx: Queryable): Promise<void> {
  await tx.query(
    `CREATE TABLE IF NOT EXISTS public.maintenance_switch_snapshot (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       captured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       kill_switch_disabled BOOLEAN NOT NULL,
       switch_flags JSONB NOT NULL
     )`,
  );
}

async function ensureWindowsTable(tx: Queryable): Promise<void> {
  await tx.query(
    `CREATE TABLE IF NOT EXISTS public.maintenance_windows (
       id BIGSERIAL PRIMARY KEY,
       bot_id TEXT NOT NULL,
       nexus_url TEXT NOT NULL,
       started_at_ms BIGINT NOT NULL,
       ended_at_ms BIGINT NOT NULL,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       CHECK (started_at_ms >= 0 AND ended_at_ms >= started_at_ms)
     )`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_maintenance_windows_bot_nexus_end
       ON public.maintenance_windows (bot_id, nexus_url, ended_at_ms DESC)`,
  );
  await tx.query(`
    DO $$
    DECLARE
      tbl TEXT;
    BEGIN
      FOREACH tbl IN ARRAY ARRAY['publisher_history_cutover', 'maintenance_windows'] LOOP
        IF to_regclass('public.' || tbl) IS NOT NULL
           AND NOT has_table_privilege('public', 'public.' || tbl, 'SELECT') THEN
          EXECUTE format('GRANT SELECT ON public.%I TO PUBLIC', tbl);
        END IF;
      END LOOP;
    END $$;
  `);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new UsageError("DATABASE_URL is required");

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  try {
    if (cmd === "snapshot-and-drain") {
      const timeoutMs = parseIntArg(flagValue(argv, "--timeout-ms"), "--timeout-ms", 120_000);
      const pollMs = Math.max(50, parseIntArg(flagValue(argv, "--poll-ms"), "--poll-ms", 500));
      const { snapshot, windowStartMs } = await withTx(pool, async (tx) => {
        await ensureSnapshotTable(tx);
        const snap = await snapshotSwitchesForMaintenance(tx);
        await pauseIntakeForDrain(tx);
        return { snapshot: snap, windowStartMs: snap.windowStartMs };
      });
      const deadline = Date.now() + timeoutMs;
      let counts = await activeQueueCounts(pool as unknown as Queryable);
      while (!queuesDrained(counts)) {
        if (Date.now() >= deadline) {
          process.stdout.write(
            `${JSON.stringify({ ok: false, drained: false, window_start_ms: windowStartMs, active_queues: counts }, null, 2)}\n`,
          );
          process.exitCode = 2;
          return;
        }
        await new Promise((r) => setTimeout(r, pollMs));
        counts = await activeQueueCounts(pool as unknown as Queryable);
      }
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            drained: true,
            window_start_ms: windowStartMs,
            snapshot_captured_at: snapshot.capturedAt.toISOString(),
            active_queues: counts,
          },
          null,
          2,
        )}\n`,
      );
      return;
    }

    if (cmd === "global-pause") {
      const allowUndrained = argv.includes("--allow-undrained");
      const counts = await withTx(pool, async (tx) => {
        await ensureSnapshotTable(tx);
        return assertGlobalPauseWithSnapshot(tx, { allowUndrained });
      });
      process.stdout.write(`${JSON.stringify({ ok: true, paused: true, active_queues: counts }, null, 2)}\n`);
      return;
    }

    if (cmd === "verify-and-advance") {
      const explicitStart = flagValue(argv, "--window-start-ms");
      const windowStartMs = explicitStart !== undefined ? parseIntArg(explicitStart, "--window-start-ms") : undefined;
      const explicitEnd = flagValue(argv, "--window-end-ms");
      const dbNow = await databaseNowMs(pool as unknown as Queryable);
      const windowEndMs = explicitEnd !== undefined ? parseIntArg(explicitEnd, "--window-end-ms") : dbNow;
      const botPk = (flagValue(argv, "--bot-pk") ?? process.env.JEB_BOT_PK ?? "").trim();
      const nexusUrl = (flagValue(argv, "--nexus-url") ?? process.env.JEB_NEXUS_URL ?? "").trim();
      if (!botPk) throw new UsageError("--bot-pk or JEB_BOT_PK is required");
      if (!nexusUrl) throw new UsageError("--nexus-url or JEB_NEXUS_URL is required");
      const nexus = new Nexus(nexusUrl, 10_000);
      const res = await advanceCursorForMaintenanceWindow({
        db: pool as unknown as Queryable,
        withTransaction: (fn) =>
          withTx(pool, async (tx) => {
            await ensureWindowsTable(tx);
            return fn(tx);
          }),
        nexus,
        botPk,
        nexusUrl,
        windowStartMs,
        windowEndMs,
        nowMs: dbNow,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      if (!res.advanced) process.exitCode = 2;
      return;
    }

    if (cmd === "restore-switches") {
      const restored = await withTx(pool, async (tx) => {
        await ensureSnapshotTable(tx);
        return restoreSwitchesFromSnapshot(tx);
      });
      process.stdout.write(`${JSON.stringify({ ok: true, restored }, null, 2)}\n`);
      return;
    }

    throw new UsageError(
      "usage: maintenance-window.ts <snapshot-and-drain|global-pause|verify-and-advance|restore-switches>",
    );
  } finally {
    await pool.end();
  }
}

const isDirectRun = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((error: unknown) => {
    console.error(classifyMaintenanceCliError(error));
    process.exit(1);
  });
}
