import { timestampMsFromPostId } from "@pubky/bot-kit/crockford";
import { notificationSchema } from "@pubky/bot-kit/nexus-schema";
import { ALL_SWITCHES } from "@pubky/bot-kit/policy/switches";
import {
  getHandledMention,
  insertMaintenanceWindow,
  listMaintenanceWindows,
  readCursor,
  recordMaintenanceSkip,
  type CursorState,
  type MaintenanceWindow,
  type Queryable,
} from "./queue/ingest-store.js";
import { mentionKey, parsePostUri, postIdentityKey, type Notification } from "@pubky/bot-kit/types";

export type { Queryable };

/**
 * Transaction-scoped PostgreSQL advisory lock key serializing maintenance
 * switch snapshot, intake pause, global pause, cursor advance, and exact
 * restore across all SQL scripts and TypeScript helpers.
 */
export const JEB_MAINTENANCE_SWITCH_LOCK = 2026121001;

/** Default maximum future clock-skew allowance for `windowEndMs` relative to the reference clock. */
export const DEFAULT_MAX_FUTURE_SKEW_MS = 60_000;

/** Minimum Unix millisecond value accepted (rejects accidental Unix seconds). */
const MIN_UNIX_MS = 1_000_000_000_000;

const KNOWN_ACTIONABLE_NOTIFICATION_TYPES = new Set(["mention", "reply"]);

export type NotificationPageClient = {
  notificationsStrict(
    botPk: string,
    end: number | null,
    limit?: number,
    opts?: { start?: number; skip?: number },
  ): Promise<Notification[]>;
};

export type ActiveQueueCounts = {
  work: number;
  publish: number;
  heldPublishes: number;
  artifactTags: number;
  pendingCollections: number;
};

export type PriorWindowSkipCandidate = {
  mentionKey: string;
  sourceUri: string;
  author: string;
  effectiveTs: number;
  notificationTs: number;
};

export type PreMaintenanceAccountedResult = {
  ok: boolean;
  reason?: string;
  cursor: CursorState;
  nextCursorTs: number;
  clockSkewClamped: boolean;
  windowStartMs: number;
  windowEndMs: number;
  activeQueues: ActiveQueueCounts;
  checkedNotifications: number;
  preMaintenanceCount: number;
  duringMaintenanceCount: number;
  postMaintenanceCount: number;
  priorWindowSkips: PriorWindowSkipCandidate[];
  unaccounted: Array<{
    mentionKey: string;
    sourceUri: string;
    effectiveTs: number;
    notificationTs: number;
    status: string | null;
  }>;
  malformed: Array<{ type: string | null; notificationTs: number; reason: string }>;
  truncated: boolean;
};

export type AdvanceCursorResult = {
  advanced: boolean;
  cursor: CursorState;
  verification: PreMaintenanceAccountedResult;
};

export type SwitchSnapshotRow = {
  capturedAt: Date;
  windowStartMs: number;
  killSwitchDisabled: boolean;
  switchFlags: Record<string, boolean>;
};

/**
 * Determine the effective creation timestamp (Unix ms) of a mention/reply
 * notification. Decodes the canonical Crockford Base32 post ID when valid so
 * late-indexed Nexus notifications retain their true authoring time; falls
 * back to `n.timestamp` for non-Crockford synthetic test IDs.
 */
export function notificationEffectiveTimestampMs(n: Notification, nowMs?: number): number | null {
  const parsed = mentionKey(n);
  if (!parsed) return null;
  try {
    const { postId } = parsePostUri(parsed.key);
    const refNow = nowMs ?? Math.max(Date.now(), n.timestamp);
    const postTs = timestampMsFromPostId(postId, refNow);
    if (postTs !== null) return postTs;
  } catch {
    /* fall through to notification timestamp */
  }
  return Number.isFinite(n.timestamp) ? n.timestamp : null;
}

/** True when a notification's effective timestamp falls inside any completed maintenance window. */
export function isInMaintenanceWindow(n: Notification, windows: readonly MaintenanceWindow[], nowMs?: number): boolean {
  if (windows.length === 0) return false;
  const effectiveTs = notificationEffectiveTimestampMs(n, nowMs);
  if (effectiveTs === null) return false;
  return windows.some((w) => effectiveTs >= w.startedAtMs && effectiveTs <= w.endedAtMs);
}

/** True when a mention/reply notification was created strictly before the maintenance window started. */
export function isPreMaintenanceNotification(n: Notification, windowStartMs: number, nowMs?: number): boolean {
  const effectiveTs = notificationEffectiveTimestampMs(n, nowMs);
  return effectiveTs !== null && effectiveTs < windowStartMs;
}

export async function activeQueueCounts(db: Queryable): Promise<ActiveQueueCounts> {
  const r = await db.query(
    `SELECT
       (SELECT COUNT(*)::int FROM public.work_queue WHERE status IN ('queued', 'claimed')) AS active_work,
       (SELECT COUNT(*)::int FROM public.publish_requests WHERE status IN ('queued', 'retry', 'publishing')) AS active_publish,
       (SELECT COUNT(*)::int FROM public.publish_requests WHERE status = 'held') AS held_publishes,
       (SELECT COUNT(*)::int FROM public.artifact_tags WHERE status IN ('queued', 'retry', 'publishing', 'revoking')) AS active_artifact_tags,
       CASE
         WHEN EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'collection_rules' AND column_name = 'pending_items'
         ) THEN (
           SELECT COUNT(*)::int FROM public.collection_rules
           WHERE CASE
             WHEN jsonb_typeof(to_jsonb(collection_rules)->'pending_items') = 'array'
               THEN jsonb_array_length(to_jsonb(collection_rules)->'pending_items')
             ELSE 0
           END > 0
         )
         ELSE 0
       END AS pending_collections`,
  );
  const row = r.rows[0] ?? {};
  return {
    work: Number(row.active_work ?? 0),
    publish: Number(row.active_publish ?? 0),
    heldPublishes: Number(row.held_publishes ?? 0),
    artifactTags: Number(row.active_artifact_tags ?? 0),
    pendingCollections: Number(row.pending_collections ?? 0),
  };
}

export function queuesDrained(counts: ActiveQueueCounts): boolean {
  return (
    counts.work === 0 &&
    counts.publish === 0 &&
    counts.heldPublishes === 0 &&
    counts.artifactTags === 0 &&
    counts.pendingCollections === 0
  );
}

export function formatQueueCounts(counts: ActiveQueueCounts): string {
  return `work=${counts.work}, publish=${counts.publish}, held=${counts.heldPublishes}, artifact_tags=${counts.artifactTags}, pending_collections=${counts.pendingCollections}`;
}

export async function databaseNowMs(db: Queryable): Promise<number> {
  const r = await db.query(`SELECT FLOOR(EXTRACT(EPOCH FROM now()) * 1000)::bigint AS now_ms`);
  const val = Number(r.rows[0]?.now_ms);
  if (!Number.isSafeInteger(val) || val <= 0) {
    throw new Error("failed to read database clock");
  }
  return val;
}

/** Read-only lookup of the active maintenance switch snapshot (returns null if absent). */
export async function readMaintenanceSwitchSnapshot(
  db: Queryable,
  opts: { forUpdate?: boolean } = {},
): Promise<SwitchSnapshotRow | null> {
  const lockClause = opts.forUpdate ? " FOR UPDATE" : "";
  const r = await db.query(
    `SELECT captured_at,
            FLOOR(EXTRACT(EPOCH FROM captured_at) * 1000)::bigint AS window_start_ms,
            kill_switch_disabled,
            switch_flags
       FROM public.maintenance_switch_snapshot
       WHERE id = 1${lockClause}`,
  );
  const row = r.rows[0];
  if (!row) return null;
  const rawFlags = (row.switch_flags ?? {}) as Record<string, unknown>;
  const switchFlags: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(rawFlags)) switchFlags[k] = v === true;
  const capturedAt = row.captured_at instanceof Date ? row.captured_at : new Date(String(row.captured_at));
  const windowStartMs = Number(row.window_start_ms);
  return {
    capturedAt,
    windowStartMs: Number.isSafeInteger(windowStartMs) ? windowStartMs : capturedAt.getTime(),
    killSwitchDisabled: row.kill_switch_disabled === true,
    switchFlags,
  };
}

/** Verify global pause is active (`switches.global = TRUE` and `kill_switch.disabled = TRUE`). */
export async function isGlobalPauseActive(db: Queryable): Promise<boolean> {
  const r = await db.query(
    `SELECT
       COALESCE((SELECT disabled FROM public.kill_switch WHERE id = 1), FALSE) AS ks,
       COALESCE((SELECT on_flag FROM public.switches WHERE name = 'global'), FALSE) AS gl`,
  );
  return r.rows[0]?.ks === true && r.rows[0]?.gl === true;
}

/**
 * Snapshot pre-maintenance `switches` and `kill_switch` idempotently under the
 * shared transaction-scoped advisory lock. Re-running after pause switches are
 * flipped keeps the original baseline (`ON CONFLICT (id) DO NOTHING`) and
 * returns the original persisted `windowStartMs` derived from `captured_at`.
 */
export async function snapshotSwitchesForMaintenance(db: Queryable): Promise<SwitchSnapshotRow> {
  await db.query("SELECT pg_advisory_xact_lock($1)", [JEB_MAINTENANCE_SWITCH_LOCK]);
  await db.query(
    `INSERT INTO public.maintenance_switch_snapshot (id, kill_switch_disabled, switch_flags)
     SELECT
       1,
       COALESCE((SELECT disabled FROM public.kill_switch WHERE id = 1), FALSE),
       COALESCE((SELECT jsonb_object_agg(name, on_flag) FROM public.switches), '{}'::jsonb)
     ON CONFLICT (id) DO NOTHING`,
  );
  const snap = await readMaintenanceSwitchSnapshot(db, { forUpdate: true });
  if (!snap) throw new Error("failed to read maintenance_switch_snapshot");
  return snap;
}

/**
 * Stop autonomous mention intake and new weekly scheduling (`consumption`,
 * `weekly_schedule`) without flipping `weekly`, `global`, or `kill_switch`, so
 * already-accepted work_queue, publish_requests (including queued weekly
 * posts), and artifact_tags rows drain cleanly. Serialized under the shared
 * advisory lock.
 */
export async function pauseIntakeForDrain(db: Queryable): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock($1)", [JEB_MAINTENANCE_SWITCH_LOCK]);
  await db.query(
    `INSERT INTO public.switches (name, on_flag, updated_at)
     SELECT n, TRUE, now()
       FROM unnest(ARRAY['consumption', 'weekly_schedule']) AS n
     ON CONFLICT (name) DO UPDATE SET on_flag = TRUE, updated_at = now()`,
  );
}

/**
 * Assert the full global pause after locking the shared advisory lock and
 * snapshot row (`FOR UPDATE`), and verifying queues, holds, and pending
 * collection updates are drained (unless `allowUndrained` is explicitly true).
 */
export async function assertGlobalPauseWithSnapshot(
  db: Queryable,
  opts: { allowUndrained?: boolean } = {},
): Promise<ActiveQueueCounts> {
  await db.query("SELECT pg_advisory_xact_lock($1)", [JEB_MAINTENANCE_SWITCH_LOCK]);
  const snap = await db.query(`SELECT 1 FROM public.maintenance_switch_snapshot WHERE id = 1 FOR UPDATE`);
  if ((snap.rowCount ?? 0) === 0) {
    throw new Error("maintenance_switch_snapshot missing; snapshot switches before asserting global pause");
  }
  const counts = await activeQueueCounts(db);
  if (!opts.allowUndrained && !queuesDrained(counts)) {
    throw new Error(`refusing global pause while queues are still active (${formatQueueCounts(counts)}); drain first`);
  }
  const names = ["global", ...ALL_SWITCHES];
  await db.query(
    `INSERT INTO public.switches (name, on_flag, updated_at)
     SELECT n, TRUE, now()
       FROM unnest($1::text[]) AS n
     ON CONFLICT (name) DO UPDATE SET on_flag = TRUE, updated_at = now()`,
    [names],
  );
  await db.query(`UPDATE public.kill_switch SET disabled = TRUE WHERE id = 1`);
  return counts;
}

/**
 * Restore the exact pre-maintenance `switches` and `kill_switch` state from
 * `maintenance_switch_snapshot` and clear the snapshot row under the shared
 * advisory lock. Fails closed if no snapshot exists.
 */
export async function restoreSwitchesFromSnapshot(
  db: Queryable,
): Promise<{ killSwitchDisabled: boolean; switchFlags: Record<string, boolean> }> {
  await db.query("SELECT pg_advisory_xact_lock($1)", [JEB_MAINTENANCE_SWITCH_LOCK]);
  const snap = await readMaintenanceSwitchSnapshot(db, { forUpdate: true });
  if (!snap) {
    throw new Error("maintenance_switch_snapshot row missing; refusing to blindly clear switches");
  }
  const { switchFlags, killSwitchDisabled } = snap;

  await db.query(
    `DELETE FROM public.switches s
       WHERE NOT (($1::jsonb) ? s.name)`,
    [JSON.stringify(switchFlags)],
  );
  await db.query(
    `INSERT INTO public.switches (name, on_flag, updated_at)
     SELECT key, (value)::boolean, now()
       FROM jsonb_each_text($1::jsonb)
     ON CONFLICT (name) DO UPDATE
       SET on_flag = EXCLUDED.on_flag,
           updated_at = now()`,
    [JSON.stringify(switchFlags)],
  );
  await db.query(`UPDATE public.kill_switch SET disabled = $1 WHERE id = 1`, [killSwitchDisabled]);
  await db.query(`DELETE FROM public.maintenance_switch_snapshot WHERE id = 1`);
  return { killSwitchDisabled, switchFlags };
}

/**
 * Verify that all pre-maintenance Nexus notifications (since `cursor_state.last_ts`)
 * are accounted for in `handled_mentions` with terminal status (`published` or
 * `skipped`) or fall inside a prior recorded maintenance window for the same
 * `(botPk, nexusUrl)`, and that queues/holds/pending collections are empty.
 * Read-only (never inserts into `cursor_state` or `handled_mentions`).
 * Fails closed on:
 * - missing/mismatched maintenance_switch_snapshot or Unix-seconds timestamps,
 * - inactive global pause or missing initialized bot/Nexus cursor (when `requireSavedPause` is true),
 * - malformed Nexus responses or malformed known `mention`/`reply` events,
 * - pagination truncation, far-future `windowEndMs`, active queues/holds/pending
 *   collection updates, or any unaccounted pre-maintenance mention.
 * Clamps `nextCursorTs` when a post-maintenance mention (`effectiveTs > windowEndMs`)
 * has a clock-skewed Nexus timestamp `< windowEndMs` so replay is never dropped.
 */
export async function verifyPreMaintenanceAccounted(opts: {
  db: Queryable;
  nexus: NotificationPageClient;
  botPk: string;
  nexusUrl: string;
  windowStartMs?: number;
  windowEndMs: number;
  requireSavedPause?: boolean;
  pageSize?: number;
  maxPages?: number;
  nowMs?: number;
  maxFutureSkewMs?: number;
}): Promise<PreMaintenanceAccountedResult> {
  const requireSavedPause = opts.requireSavedPause ?? true;
  const savedSnap = await readMaintenanceSwitchSnapshot(opts.db);
  if (requireSavedPause && !savedSnap) {
    throw new Error(
      "maintenance_switch_snapshot missing; cannot verify or advance cursor without a saved pause snapshot",
    );
  }
  const resolvedStartMs = opts.windowStartMs ?? savedSnap?.windowStartMs;
  if (resolvedStartMs === undefined) {
    throw new Error("windowStartMs is required when no maintenance_switch_snapshot exists");
  }
  if (
    !Number.isSafeInteger(resolvedStartMs) ||
    !Number.isSafeInteger(opts.windowEndMs) ||
    resolvedStartMs < MIN_UNIX_MS ||
    opts.windowEndMs < MIN_UNIX_MS ||
    opts.windowEndMs < resolvedStartMs
  ) {
    throw new Error(
      `invalid maintenance window [${resolvedStartMs}, ${opts.windowEndMs}] (Unix milliseconds required)`,
    );
  }
  if (savedSnap && opts.windowStartMs !== undefined && opts.windowStartMs !== savedSnap.windowStartMs) {
    throw new Error(
      `windowStartMs (${opts.windowStartMs}) does not match saved maintenance_switch_snapshot captured_at (${savedSnap.windowStartMs})`,
    );
  }
  const refNowMs = opts.nowMs ?? (await databaseNowMs(opts.db));
  const maxSkewMs = Math.max(0, Math.floor(opts.maxFutureSkewMs ?? DEFAULT_MAX_FUTURE_SKEW_MS));
  if (opts.windowEndMs > refNowMs + maxSkewMs) {
    throw new Error(`maintenance window end exceeds reference clock by more than ${maxSkewMs}ms`);
  }

  const globalPaused = await isGlobalPauseActive(opts.db);
  const cursor = await readCursor(opts.db, opts.botPk, opts.nexusUrl);
  // A cutover must resume the exact ingest cursor, never bootstrap a new URL or bot.
  const missingCursor = requireSavedPause && !cursor.firstBootDone;
  const activeQueues = await activeQueueCounts(opts.db);
  const priorWindows = await listMaintenanceWindows(opts.db, opts.botPk, opts.nexusUrl, 500);
  const pageSize = Math.max(1, Math.min(200, Math.floor(opts.pageSize ?? 100)));
  const maxPages = Math.max(1, Math.min(50, Math.floor(opts.maxPages ?? 20)));

  const collected: Notification[] = [];
  const seen = new Set<string>();
  let truncated = false;

  for (let page = 0; !missingCursor && page < maxPages; page++) {
    const batch = await opts.nexus.notificationsStrict(
      opts.botPk,
      cursor.lastTs > 0 ? cursor.lastTs : null,
      pageSize,
      page > 0 ? { skip: page * pageSize } : undefined,
    );
    if (!Array.isArray(batch)) {
      throw new Error("notifications_invalid_response_not_array");
    }
    if (batch.length === 0) break;
    let added = 0;
    for (let i = 0; i < batch.length; i++) {
      const checked = notificationSchema.safeParse(batch[i]);
      if (!checked.success) {
        throw new Error(`notifications_invalid_entry_at_${i}`);
      }
      const n = checked.data as Notification;
      const parsed = mentionKey(n);
      const dedupeKey = parsed
        ? `${postIdentityKey(parsed.key)}@${n.timestamp}`
        : `raw:${n.timestamp}:${JSON.stringify(n.body)}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      collected.push(n);
      added += 1;
    }
    if (batch.length < pageSize) break;
    if (added === 0 || page === maxPages - 1) {
      truncated = true;
      break;
    }
  }

  let preMaintenanceCount = 0;
  let duringMaintenanceCount = 0;
  let postMaintenanceCount = 0;
  let minSkewedPostNotifTs: number | null = null;
  const unaccounted: PreMaintenanceAccountedResult["unaccounted"] = [];
  const priorWindowSkips: PriorWindowSkipCandidate[] = [];
  const malformed: PreMaintenanceAccountedResult["malformed"] = [];

  for (const n of collected) {
    const rawType = typeof n.body?.type === "string" ? n.body.type.trim() : "";
    if (!rawType) {
      malformed.push({
        type: null,
        notificationTs: n.timestamp,
        reason: "notification body.type is missing or not a non-empty string",
      });
      continue;
    }
    const lowerType = rawType.toLowerCase();
    if (!KNOWN_ACTIONABLE_NOTIFICATION_TYPES.has(lowerType)) {
      continue;
    }
    const parsed = mentionKey(n);
    if (!parsed) {
      malformed.push({
        type: rawType,
        notificationTs: n.timestamp,
        reason: `malformed ${lowerType} notification could not be parsed by mentionKey`,
      });
      continue;
    }
    const effectiveTs = notificationEffectiveTimestampMs(n, refNowMs);
    if (effectiveTs === null) {
      malformed.push({
        type: rawType,
        notificationTs: n.timestamp,
        reason: `missing effective timestamp for ${lowerType} notification`,
      });
      continue;
    }
    const key = postIdentityKey(parsed.key);
    if (effectiveTs < resolvedStartMs) {
      preMaintenanceCount += 1;
      const handled = await getHandledMention(opts.db, key);
      if (handled && (handled.status === "published" || handled.status === "skipped")) {
        continue;
      }
      // Honor prior recorded maintenance windows for the same (bot, nexus)
      // when a cutover-window mention first surfaces during a later rollback.
      if (!handled && isInMaintenanceWindow(n, priorWindows, refNowMs)) {
        priorWindowSkips.push({
          mentionKey: key,
          sourceUri: parsed.key,
          author: parsed.author,
          effectiveTs,
          notificationTs: n.timestamp,
        });
        continue;
      }
      unaccounted.push({
        mentionKey: key,
        sourceUri: parsed.key,
        effectiveTs,
        notificationTs: n.timestamp,
        status: handled?.status ?? null,
      });
    } else if (effectiveTs <= opts.windowEndMs) {
      duringMaintenanceCount += 1;
    } else {
      postMaintenanceCount += 1;
      if (n.timestamp < opts.windowEndMs) {
        minSkewedPostNotifTs =
          minSkewedPostNotifTs === null ? n.timestamp : Math.min(minSkewedPostNotifTs, n.timestamp);
      }
    }
  }

  const clockSkewClamped = minSkewedPostNotifTs !== null;
  const nextCursorTs = clockSkewClamped ? Math.min(opts.windowEndMs, minSkewedPostNotifTs!) : opts.windowEndMs;

  let reason: string | undefined;
  if (requireSavedPause && !globalPaused) {
    reason = "global pause is not active; run maintenance-global-pause before advancing cursor";
  } else if (missingCursor) {
    reason =
      "no initialized cursor for this bot and Nexus URL; check the exact ingest settings, including trailing slashes";
  } else if (truncated) {
    reason = `notification listing truncated after ${maxPages} pages (${collected.length} items); cannot verify all pre-maintenance mentions`;
  } else if (malformed.length > 0) {
    reason = `${malformed.length} malformed actionable notification(s) could not be parsed; refusing to advance cursor`;
  } else if (!queuesDrained(activeQueues)) {
    reason = `active queues or holds not clear (${formatQueueCounts(activeQueues)})`;
  } else if (unaccounted.length > 0) {
    reason = `${unaccounted.length} pre-maintenance mention(s) not yet accounted for in handled_mentions`;
  }

  return {
    ok: reason === undefined,
    ...(reason ? { reason } : {}),
    cursor,
    nextCursorTs,
    clockSkewClamped,
    windowStartMs: resolvedStartMs,
    windowEndMs: opts.windowEndMs,
    activeQueues,
    checkedNotifications: collected.length,
    preMaintenanceCount,
    duringMaintenanceCount,
    postMaintenanceCount,
    priorWindowSkips,
    unaccounted,
    malformed,
    truncated,
  };
}

/**
 * Verify all pre-maintenance notifications are accounted for (read-only on
 * failure), then inside a REQUIRED active transaction under
 * `pg_advisory_xact_lock(2026121001)`:
 *   1. Re-verify the exact same saved `maintenance_switch_snapshot` (`FOR UPDATE`),
 *      active global pause, unchanged initialized cursor, and drained queues/holds/pending collections.
 *   2. Atomically record any intentional prior-window skips in `handled_mentions`.
 *   3. Record `[windowStartMs, windowEndMs]` in `public.maintenance_windows`.
 *   4. Advance `public.cursor_state.last_ts` to `GREATEST(last_ts, nextCursorTs)`.
 *
 * Rejects non-transactional callers (requires `withTransaction` and enforces
 * PostgreSQL transaction-block membership via `SAVEPOINT`).
 */
export async function advanceCursorForMaintenanceWindow(opts: {
  db: Queryable;
  withTransaction: <T>(fn: (tx: Queryable) => Promise<T>) => Promise<T>;
  nexus: NotificationPageClient;
  botPk: string;
  nexusUrl: string;
  windowStartMs?: number;
  windowEndMs: number;
  requireSavedPause?: boolean;
  pageSize?: number;
  maxPages?: number;
  nowMs?: number;
  maxFutureSkewMs?: number;
}): Promise<AdvanceCursorResult> {
  if (typeof opts.withTransaction !== "function") {
    throw new Error("advanceCursorForMaintenanceWindow requires withTransaction (refusing non-transactional pool)");
  }
  const requireSavedPause = opts.requireSavedPause ?? true;
  const verification = await verifyPreMaintenanceAccounted(opts);
  if (!verification.ok) {
    return { advanced: false, cursor: verification.cursor, verification };
  }

  return opts.withTransaction(async (tx) => {
    // Server-enforced proof that `tx` is inside an active transaction block
    // (PostgreSQL rejects SAVEPOINT outside a transaction with SQLSTATE 25P01).
    await tx.query("SAVEPOINT sp_maintenance_cursor_advance");
    await tx.query("RELEASE SAVEPOINT sp_maintenance_cursor_advance");

    await tx.query("SELECT pg_advisory_xact_lock($1)", [JEB_MAINTENANCE_SWITCH_LOCK]);

    if (requireSavedPause) {
      const snap = await readMaintenanceSwitchSnapshot(tx, { forUpdate: true });
      if (!snap || snap.windowStartMs !== verification.windowStartMs) {
        return {
          advanced: false,
          cursor: verification.cursor,
          verification: {
            ...verification,
            ok: false,
            reason: "maintenance_switch_snapshot changed or vanished before cursor advance commit",
          },
        };
      }
      if (!(await isGlobalPauseActive(tx))) {
        return {
          advanced: false,
          cursor: verification.cursor,
          verification: {
            ...verification,
            ok: false,
            reason: "global pause was cleared before cursor advance commit",
          },
        };
      }
      // Lock the cursor verified before Nexus pagination through the final advance.
      const locked = await tx.query(
        `SELECT 1 FROM public.cursor_state
         WHERE bot_id = $1 AND nexus_url = $2 AND first_boot_done AND last_ts = $3
         FOR UPDATE`,
        [opts.botPk, opts.nexusUrl, verification.cursor.lastTs],
      );
      if (locked.rowCount !== 1) {
        return {
          advanced: false,
          cursor: verification.cursor,
          verification: {
            ...verification,
            ok: false,
            reason: "ingest cursor changed or vanished before cursor advance",
          },
        };
      }
    }

    const counts = await activeQueueCounts(tx);
    if (!queuesDrained(counts)) {
      return {
        advanced: false,
        cursor: verification.cursor,
        verification: {
          ...verification,
          ok: false,
          activeQueues: counts,
          reason: `active queues or holds became non-empty before cursor advance (${formatQueueCounts(counts)})`,
        },
      };
    }

    for (const skip of verification.priorWindowSkips) {
      await recordMaintenanceSkip(tx, skip.mentionKey, skip.author, opts.botPk, skip.sourceUri);
    }

    await insertMaintenanceWindow(tx, opts.botPk, opts.nexusUrl, verification.windowStartMs, verification.windowEndMs);
    const r = await tx.query(
      `INSERT INTO public.cursor_state (bot_id, nexus_url, last_ts, first_boot_done)
       VALUES ($1, $2, $3, TRUE)
       ON CONFLICT (bot_id, nexus_url)
       DO UPDATE SET last_ts = GREATEST(cursor_state.last_ts, EXCLUDED.last_ts),
                     first_boot_done = TRUE
       RETURNING last_ts, first_boot_done`,
      [opts.botPk, opts.nexusUrl, verification.nextCursorTs],
    );
    const row = r.rows[0] as { last_ts: string | number; first_boot_done: boolean };
    return {
      advanced: true,
      cursor: { lastTs: Number(row.last_ts), firstBootDone: row.first_boot_done === true },
      verification,
    };
  });
}
