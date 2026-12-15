import { PUBKY_POST_ID_FUTURE_SLACK_MS, timestampMsFromPostId } from "../crockford.js";
import { tryParsePostUri } from "../types.js";

/** pg.Pool / PoolClient compatible query surface — Kit does not import `pg`. */
export type Queryable = {
  query: (
    queryText: string,
    values?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

export type MentionStatus = "processing" | "published" | "failed" | "skipped";

export type HandledMentionRow = {
  status: MentionStatus;
  source_uri?: string | null;
  reply_uri: string | null;
  root_uri: string | null;
  updated_at: Date;
  author: string | null;
  skip_reason: string | null;
  fallback_reason: string | null;
  notice_suppressed: boolean;
  quota_notice: string | null;
};

export type CursorState = { lastTs: number; firstBootDone: boolean };

export type MaintenanceWindow = { startedAtMs: number; endedAtMs: number };

/**
 * Queue subset ingest uses: cursor, handled_mentions claim, work enqueue,
 * plus ping/switch/migrate/close that the ingest loop already called on Store.
 */
export interface IngestStore {
  ping(): Promise<boolean>;
  migrate(): Promise<void>;
  close(): Promise<void>;
  switchOn(name: "consumption"): Promise<boolean>;
  getCursor(botId: string, nexusUrl: string): Promise<CursorState>;
  setCursor(botId: string, nexusUrl: string, lastTs: number, firstBootDone: boolean): Promise<void>;
  listMaintenanceWindows?(botId: string, nexusUrl: string): Promise<MaintenanceWindow[]>;
  recordMaintenanceSkip?(mentionKey: string, author: string, botId: string, sourceUri?: string): Promise<void>;
  get(mentionKey: string): Promise<HandledMentionRow | null>;
  claim(mentionKey: string, author: string, botId: string, sourceUri?: string): Promise<"claimed" | "exists" | "historical">;
  hasActiveWork(mentionKey: string, staleMs: number): Promise<boolean>;
  hasActivePublish(mentionKey: string): Promise<boolean>;
  enqueueWork(mentionKey: string, author: string, kind: string, payload: unknown): Promise<boolean>;
}

export async function getCursor(db: Queryable, botId: string, nexusUrl: string): Promise<CursorState> {
  const r = await db.query(
    `INSERT INTO cursor_state (bot_id, nexus_url, last_ts, first_boot_done) VALUES ($1, $2, 0, FALSE)
       ON CONFLICT (bot_id, nexus_url) DO UPDATE SET bot_id = EXCLUDED.bot_id
       RETURNING last_ts, first_boot_done`,
    [botId, nexusUrl],
  );
  const row = r.rows[0] as { last_ts: string | number; first_boot_done: boolean };
  return { lastTs: Number(row.last_ts), firstBootDone: row.first_boot_done };
}

/** Read-only cursor lookup that never inserts a row on miss (used by fail-closed verification). */
export async function readCursor(db: Queryable, botId: string, nexusUrl: string): Promise<CursorState> {
  const r = await db.query(
    `SELECT last_ts, first_boot_done FROM cursor_state WHERE bot_id = $1 AND nexus_url = $2`,
    [botId, nexusUrl],
  );
  const row = r.rows[0] as { last_ts: string | number; first_boot_done: boolean } | undefined;
  if (!row) return { lastTs: 0, firstBootDone: false };
  return { lastTs: Number(row.last_ts), firstBootDone: row.first_boot_done === true };
}

export async function setCursor(
  db: Queryable,
  botId: string,
  nexusUrl: string,
  lastTs: number,
  firstBootDone: boolean,
): Promise<void> {
  await db.query(
    `INSERT INTO cursor_state (bot_id, nexus_url, last_ts, first_boot_done) VALUES ($1, $2, $3, $4)
       ON CONFLICT (bot_id, nexus_url) DO UPDATE SET last_ts = EXCLUDED.last_ts, first_boot_done = EXCLUDED.first_boot_done`,
    [botId, nexusUrl, lastTs, firstBootDone],
  );
}

export async function listMaintenanceWindows(
  db: Queryable,
  botId: string,
  nexusUrl: string,
  limit = 100,
): Promise<MaintenanceWindow[]> {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const r = await db.query(
    `SELECT started_at_ms, ended_at_ms
       FROM public.maintenance_windows
       WHERE bot_id = $1 AND nexus_url = $2
       ORDER BY ended_at_ms DESC
       LIMIT $3`,
    [botId, nexusUrl, safeLimit],
  );
  return r.rows.map((row) => ({
    startedAtMs: Number(row.started_at_ms),
    endedAtMs: Number(row.ended_at_ms),
  }));
}

export async function insertMaintenanceWindow(
  db: Queryable,
  botId: string,
  nexusUrl: string,
  startedAtMs: number,
  endedAtMs: number,
): Promise<void> {
  if (!Number.isSafeInteger(startedAtMs) || !Number.isSafeInteger(endedAtMs) || startedAtMs < 0 || endedAtMs < startedAtMs) {
    throw new Error(`invalid maintenance window [${startedAtMs}, ${endedAtMs}]`);
  }
  await db.query(
    `INSERT INTO public.maintenance_windows (bot_id, nexus_url, started_at_ms, ended_at_ms)
       VALUES ($1, $2, $3, $4)`,
    [botId, nexusUrl, startedAtMs, endedAtMs],
  );
}

/**
 * Record a maintenance-window skip in handled_mentions under the canonical
 * `postIdentityKey` while preserving the observed public `source_uri`, without
 * enqueuing work or overwriting any prior row for the same mention_key.
 */
export async function recordMaintenanceSkip(
  db: Queryable,
  mentionKey: string,
  author: string,
  botId: string,
  sourceUri?: string,
): Promise<void> {
  await db.query(
    `INSERT INTO handled_mentions (mention_key, status, author, bot_id, source_uri, skip_reason)
       VALUES ($1, 'skipped', $2, $3, $4, 'maintenance_window')
       ON CONFLICT (mention_key) DO NOTHING`,
    [mentionKey, author, botId, sourceUri ?? null],
  );
}

export async function claim(
  db: Queryable,
  mentionKey: string,
  author: string,
  botId: string,
  sourceUri?: string,
): Promise<"claimed" | "exists" | "historical"> {
  // On a rebuilt database, a first local claim can be a redelivery of an old, answered post.
  // Account for the clock skew permitted in post ids before treating this database as authoritative.
  const source = sourceUri && tryParsePostUri(sourceUri);
  const createdAt = source ? timestampMsFromPostId(source.postId) : null;
  const earliestCreation = createdAt === null ? null : new Date(createdAt - PUBKY_POST_ID_FUTURE_SLACK_MS);
  const r = await db.query(
    `INSERT INTO handled_mentions (mention_key, status, author, bot_id, source_uri, publisher_tracks_reply)
       VALUES ($1, 'processing', $2, $3, $4, EXISTS (SELECT 1 FROM public.publisher_history_cutover WHERE started_at < $5::timestamptz))
       ON CONFLICT (mention_key) DO UPDATE
         SET status = 'processing', root_uri = NULL, author = EXCLUDED.author,
             source_uri = COALESCE(EXCLUDED.source_uri, handled_mentions.source_uri), updated_at = now()
         WHERE handled_mentions.status = 'failed'
           AND handled_mentions.bot_id = EXCLUDED.bot_id
       RETURNING mention_key, bot_id`,
    [mentionKey, author, botId, sourceUri ?? null, earliestCreation],
  );
  if (r.rowCount === 1) return "claimed";
  const existing = await db.query(
    "SELECT bot_id FROM handled_mentions WHERE mention_key = $1",
    [mentionKey],
  );
  const existingBot = existing.rows[0]?.bot_id;
  return typeof existingBot === "string" && existingBot !== botId ? "historical" : "exists";
}

export async function getHandledMention(db: Queryable, mentionKey: string): Promise<HandledMentionRow | null> {
  const r = await db.query(
    `SELECT status, reply_uri, root_uri, source_uri, updated_at, author, skip_reason, fallback_reason, notice_suppressed, quota_notice FROM handled_mentions WHERE mention_key = $1`,
    [mentionKey],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    status: row.status as MentionStatus,
    source_uri: row.source_uri as string | null,
    reply_uri: row.reply_uri as string | null,
    root_uri: row.root_uri as string | null,
    updated_at: row.updated_at as Date,
    author: row.author as string | null,
    skip_reason: (row.skip_reason as string | null) ?? null,
    fallback_reason: (row.fallback_reason as string | null) ?? null,
    notice_suppressed: row.notice_suppressed === true,
    quota_notice: (row.quota_notice as string | null) ?? null,
  };
}

export async function hasActiveWork(db: Queryable, mentionKey: string, staleMs: number): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM work_queue
       WHERE mention_key = $1 AND (
         status = 'queued'
         OR (status = 'claimed' AND claimed_at IS NOT NULL
             AND claimed_at >= now() - ($2::text || ' milliseconds')::interval)
       )
       LIMIT 1`,
    [mentionKey, String(staleMs)],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function hasActivePublish(db: Queryable, mentionKey: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM publish_requests
       WHERE mention_key = $1 AND status IN ('queued', 'retry', 'publishing', 'published', 'held')
       LIMIT 1`,
    [mentionKey],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function enqueueWork(
  db: Queryable,
  mentionKey: string,
  author: string,
  kind: string,
  payload: unknown,
): Promise<boolean> {
  const r = await db.query(
    `INSERT INTO work_queue (mention_key, author, kind, payload, status)
       VALUES ($1, $2, $3, $4::jsonb, 'queued')
       ON CONFLICT (mention_key) WHERE status IN ('queued', 'claimed') DO NOTHING
       RETURNING id`,
    [mentionKey, author, kind, JSON.stringify(payload)],
  );
  return (r.rowCount ?? 0) > 0;
}
