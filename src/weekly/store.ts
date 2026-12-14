import { writerConfigFromEnv } from "../writer-config.js";
import { buildUri } from "pubky-social-specs";
import type pg from "pg";
import { isoWeekKey, updatesWindow } from "./week-key.js";
import { postIdentityKey } from "../types.js";
import { buildStandalonePost } from "../bot-kit/publish/post.js";
import { standaloneMentionKey } from "../bot-kit/publish/publisher.js";
import { timestampMsFromPostId } from "../bot-kit/crockford.js";
import {
  FEEDBACK_QUOTE_MAX,
  isFeedbackKind,
  SEEDED_TRACKED_PROJECTS,
  type FeedbackItem,
  type FeedbackKind,
  type FeedbackSource,
  type ProjectStatus,
  type TrackedProject,
  type WeeklyPostRow,
  type WeeklyPostStatus,
  type WeeklySeries,
} from "./types.js";

export type WeeklyQueryable = { query: pg.Pool["query"] };

function asKinds(raw: unknown): FeedbackKind[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((k): k is FeedbackKind => typeof k === "string" && isFeedbackKind(k));
}

function mapFeedback(row: {
  id: string | number;
  post_uri: string;
  author_pk: string;
  kinds: unknown;
  quote: string;
  detected_at: Date;
  week_key: string;
  source: FeedbackSource;
  included_in_post_uri: string | null;
}): FeedbackItem {
  return {
    id: Number(row.id),
    post_uri: row.post_uri,
    author_pk: row.author_pk,
    kinds: asKinds(row.kinds),
    quote: row.quote,
    detected_at: row.detected_at,
    week_key: row.week_key,
    source: row.source,
    included_in_post_uri: row.included_in_post_uri,
  };
}

function mapProject(row: {
  id: string;
  name: string;
  aliases: string[] | null;
  tags: string[] | null;
  pubky_ids: string[] | null;
  status: ProjectStatus;
}): TrackedProject {
  return {
    id: row.id,
    name: row.name,
    aliases: row.aliases ?? [],
    tags: row.tags ?? [],
    pubky_ids: row.pubky_ids ?? [],
    status: row.status,
  };
}

export async function upsertFeedbackItem(
  db: WeeklyQueryable,
  row: {
    postUri: string;
    authorPk: string;
    kinds: FeedbackKind[];
    quote: string;
    weekKey: string;
    source: FeedbackSource;
  },
): Promise<"inserted" | "merged"> {
  const quote = row.quote.slice(0, FEEDBACK_QUOTE_MAX);
  const r = await db.query<{ inserted: boolean }>(
    `INSERT INTO feedback_items (post_uri, author_pk, kinds, quote, week_key, source)
     VALUES ($1, $2, $3::text[], $4, $5, $6)
     ON CONFLICT (post_key) DO UPDATE SET
       post_uri = CASE WHEN feedback_items.post_uri = feedback_items.post_key
                       THEN EXCLUDED.post_uri ELSE feedback_items.post_uri END,
       kinds = (
         SELECT ARRAY(SELECT DISTINCT unnest(feedback_items.kinds || EXCLUDED.kinds))
       ),
       quote = CASE
         WHEN char_length(btrim(feedback_items.quote)) = 0 OR feedback_items.quote = '[filtered]'
           THEN EXCLUDED.quote
         ELSE feedback_items.quote
       END
     RETURNING (xmax = 0) AS inserted`,
    [row.postUri, row.authorPk, row.kinds, quote, row.weekKey, row.source],
  );
  return r.rows[0]?.inserted === true ? "inserted" : "merged";
}

function missingRelation(e: unknown): boolean {
  const code = typeof e === "object" && e && "code" in e ? String((e as { code?: string }).code) : "";
  const msg = e instanceof Error ? e.message : String(e);
  return code === "42P01" || /does not exist/i.test(msg);
}

export async function listUnincludedFeedbackSince(
  db: WeeklyQueryable,
  since: Date,
  until?: Date,
): Promise<FeedbackItem[]> {
  const r = until
    ? await db.query(
        `SELECT id, post_uri, author_pk, kinds, quote, detected_at, week_key, source, included_in_post_uri
         FROM feedback_items
         WHERE included_in_post_uri IS NULL AND detected_at >= $1 AND detected_at <= $2
         ORDER BY detected_at ASC`,
        [since, until],
      )
    : await db.query(
        `SELECT id, post_uri, author_pk, kinds, quote, detected_at, week_key, source, included_in_post_uri
         FROM feedback_items
         WHERE included_in_post_uri IS NULL AND detected_at >= $1
         ORDER BY detected_at ASC`,
        [since],
      );
  return r.rows.map(mapFeedback);
}

export async function listUnincludedFeedbackSinceSafe(
  db: WeeklyQueryable,
  since: Date,
  until?: Date,
): Promise<FeedbackItem[]> {
  try {
    return await listUnincludedFeedbackSince(db, since, until);
  } catch (e) {
    if (missingRelation(e)) return [];
    throw e;
  }
}

export async function markFeedbackIncluded(
  db: WeeklyQueryable,
  ids: number[],
  postUri: string,
): Promise<void> {
  if (ids.length === 0) return;
  await db.query(`UPDATE feedback_items SET included_in_post_uri = $2 WHERE id = ANY($1::bigint[])`, [
    ids,
    postUri,
  ]);
}

export async function getWeeklyPost(
  db: WeeklyQueryable,
  series: WeeklySeries,
  weekKey: string,
): Promise<WeeklyPostRow | null> {
  const r = await db.query(
    `SELECT series, week_key, post_uri, mention_key, status, tags
     FROM weekly_posts WHERE series = $1 AND week_key = $2`,
    [series, weekKey],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    series: row.series,
    week_key: row.week_key,
    post_uri: row.post_uri,
    mention_key: row.mention_key,
    status: row.status,
    tags: row.tags ?? [],
  };
}

/** Claim the (series, week_key) slot. Returns false if already claimed. */
export async function claimWeeklySlot(
  db: WeeklyQueryable,
  series: WeeklySeries,
  weekKey: string,
  mentionKey?: string | null,
): Promise<boolean> {
  const r = await db.query(
    `INSERT INTO weekly_posts (series, week_key, status, mention_key)
     VALUES ($1, $2, 'queued', $3)
     ON CONFLICT (series, week_key) DO NOTHING
     RETURNING series`,
    [series, weekKey, mentionKey ?? null],
  );
  return (r.rowCount ?? 0) === 1;
}

export async function finishWeeklySlot(
  db: WeeklyQueryable,
  series: WeeklySeries,
  weekKey: string,
  patch: {
    status: WeeklyPostStatus;
    postUri?: string | null;
    mentionKey?: string | null;
    tags?: string[];
  },
): Promise<void> {
  await db.query(
    `UPDATE weekly_posts
     SET status = $3, post_uri = COALESCE($4, post_uri), mention_key = COALESCE($5, mention_key),
         tags = COALESCE($6::text[], tags)
     WHERE series = $1 AND week_key = $2`,
    [series, weekKey, patch.status, patch.postUri ?? null, patch.mentionKey ?? null, patch.tags ?? null],
  );
}

export async function listTrackedProjects(
  db: WeeklyQueryable,
  status?: ProjectStatus,
): Promise<TrackedProject[]> {
  const r = status
    ? await db.query(
        `SELECT id, name, aliases, tags, pubky_ids, status FROM tracked_projects WHERE status = $1 ORDER BY name`,
        [status],
      )
    : await db.query(`SELECT id, name, aliases, tags, pubky_ids, status FROM tracked_projects ORDER BY status, name`);
  return r.rows.map(mapProject);
}

export async function listTrackedProjectsSafe(
  db: WeeklyQueryable,
  status?: ProjectStatus,
): Promise<TrackedProject[]> {
  try {
    return await listTrackedProjects(db, status);
  } catch (e) {
    if (missingRelation(e)) {
      return status ? SEEDED_TRACKED_PROJECTS.filter((p) => p.status === status) : [...SEEDED_TRACKED_PROJECTS];
    }
    throw e;
  }
}

export async function getTrackedProject(db: WeeklyQueryable, id: string): Promise<TrackedProject | null> {
  const r = await db.query(
    `SELECT id, name, aliases, tags, pubky_ids, status FROM tracked_projects WHERE id = $1`,
    [id],
  );
  return r.rows[0] ? mapProject(r.rows[0]) : null;
}

export async function insertTrackedProject(db: WeeklyQueryable, project: TrackedProject): Promise<boolean> {
  const r = await db.query(
    `INSERT INTO tracked_projects (id, name, aliases, tags, pubky_ids, status)
     VALUES ($1, $2, $3::text[], $4::text[], $5::text[], $6)
     ON CONFLICT (id) DO NOTHING
     RETURNING id`,
    [project.id, project.name, project.aliases, project.tags, project.pubky_ids, project.status],
  );
  return (r.rowCount ?? 0) === 1;
}

export async function promoteTrackedProject(db: WeeklyQueryable, id: string): Promise<boolean> {
  const r = await db.query(
    `UPDATE tracked_projects SET status = 'active' WHERE id = $1 AND status = 'candidate' RETURNING id`,
    [id],
  );
  return (r.rowCount ?? 0) === 1;
}

export async function removeTrackedProject(db: WeeklyQueryable, id: string): Promise<boolean> {
  const r = await db.query(`DELETE FROM tracked_projects WHERE id = $1 RETURNING id`, [id]);
  return (r.rowCount ?? 0) === 1;
}

export async function listCorrectionsSince(
  db: WeeklyQueryable,
  since: Date,
): Promise<Array<{ reply_uri: string; reason: string; created_at: Date }>> {
  const r = await db.query<{ reply_uri: string; reason: string; created_at: Date }>(
    `SELECT reply_uri, reason, created_at FROM corrections WHERE created_at >= $1 ORDER BY created_at ASC`,
    [since],
  );
  return r.rows;
}

export async function listCorrectionsSinceSafe(
  db: WeeklyQueryable,
  since: Date,
): Promise<Array<{ reply_uri: string; reason: string; created_at: Date }>> {
  try {
    return await listCorrectionsSince(db, since);
  } catch (e) {
    if (missingRelation(e)) return [];
    throw e;
  }
}

/** Both live mentions and Sunday catch-up draw from the week in which the model ran. */
export async function feedbackTokensUsed(db: WeeklyQueryable, now: Date, timeZone: string): Promise<number> {
  const { sinceMs, untilMs } = updatesWindow(isoWeekKey(now, timeZone), timeZone);
  const r = await db.query<{ total: string | null }>(
    `SELECT SUM(total_tokens)::text AS total FROM token_usage
     WHERE mention_key LIKE 'feedback:%' AND created_at >= $1 AND created_at < $2`,
    [new Date(sinceMs), new Date(untilMs + 1)],
  );
  return Number(r.rows[0]?.total ?? 0);
}

export async function weeklyTokensUsed(db: WeeklyQueryable, mentionKeyPrefix: string): Promise<number> {
  const r = await db.query<{ total: string | null }>(
    `SELECT SUM(total_tokens)::text AS total FROM token_usage WHERE mention_key LIKE $1`,
    [`${mentionKeyPrefix}%`],
  );
  const val = r.rows[0]?.total ? parseInt(r.rows[0].total, 10) : 0;
  return Number.isNaN(val) ? 0 : val;
}

/** Candidates already passed the issue's source-time filter. Detection can be later. */
export async function feedbackForPosts(db: WeeklyQueryable, uris: string[]) {
  if (uris.length === 0) return [];
  const r = await db.query<Pick<FeedbackItem, "post_uri" | "kinds" | "included_in_post_uri">>(
    `SELECT post_uri, kinds, included_in_post_uri FROM feedback_items WHERE post_key = ANY($1::text[])`,
    [uris.map(postIdentityKey)],
  );
  return r.rows;
}

export async function existingFeedbackUris(db: WeeklyQueryable, uris: string[]): Promise<Set<string>> {
  if (uris.length === 0) return new Set();
  const keys = uris.map(postIdentityKey);
  const r = await db.query<{ post_key: string }>(
    `SELECT post_key FROM feedback_items WHERE post_key = ANY($1::text[])`,
    [keys],
  );
  const found = new Set(r.rows.map((row) => row.post_key));
  return new Set(uris.filter((_, i) => found.has(keys[i]!)));
}

export async function authorExcluded(
  db: WeeklyQueryable,
  author: string,
  blocklist?: ReadonlySet<string>,
): Promise<boolean> {
  if (blocklist?.has(author)) return true;
  const opted = await db.query(`SELECT 1 FROM user_optouts WHERE pubky = $1 AND opted_in_at IS NULL`, [author]);
  if ((opted.rowCount ?? 0) > 0) return true;
  const blocked = await db.query(`SELECT 1 FROM blacklist WHERE public_key = $1`, [author]);
  return (blocked.rowCount ?? 0) > 0;
}

/** Queued rows created before the start of today in `timeZone` (fire day has ended). */
export async function reapStaleWeeklyQueued(
  db: WeeklyQueryable,
  cutoff: Date,
): Promise<number> {
  const r = await db.query(
    `UPDATE weekly_posts SET status = 'skipped'
     WHERE status = 'queued' AND post_uri IS NULL AND created_at < $1`,
    [cutoff],
  );
  return r.rowCount ?? 0;
}

export async function countStaleWeeklyQueued(db: WeeklyQueryable, cutoff: Date): Promise<number> {
  const r = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM weekly_posts
     WHERE status = 'queued' AND post_uri IS NULL AND created_at < $1`,
    [cutoff],
  );
  return Number(r.rows[0]?.n ?? 0);
}

export async function markWeeklyPublished(
  db: WeeklyQueryable,
  mentionKey: string,
  postUri?: string | null,
): Promise<number> {
  // The queue may reserve a v0 URI before the account migrates. Record the actual
  // published URI on both the weekly and all feedback rows covered by that article.
  const r = await db.query(
    `WITH previous AS MATERIALIZED (
       SELECT series, week_key, post_uri FROM weekly_posts WHERE mention_key = $1 FOR UPDATE
     ), published AS (
       UPDATE weekly_posts w SET status = 'published', post_uri = COALESCE($2, w.post_uri)
       FROM previous p WHERE (w.series,w.week_key) = (p.series,p.week_key)
       RETURNING p.post_uri AS previous_uri, w.post_uri AS actual_uri
     ), feedback AS (
       UPDATE feedback_items f SET included_in_post_uri = p.actual_uri FROM published p
       WHERE f.included_in_post_uri = p.previous_uri AND p.previous_uri IS DISTINCT FROM p.actual_uri
     )
     SELECT count(*)::int AS count FROM published`,
    [mentionKey, postUri ?? null],
  );
  return Number(r.rows[0]?.count ?? 0);
}

/** Latest skipped unpublished week per series (operator health). */
export async function lastSkippedWeeklyBySeries(
  db: WeeklyQueryable,
): Promise<Partial<Record<WeeklySeries, string>>> {
  const r = await db.query<{ series: WeeklySeries; week_key: string }>(
    `SELECT DISTINCT ON (series) series, week_key
     FROM weekly_posts
     WHERE status = 'skipped' AND post_uri IS NULL
     ORDER BY series, week_key DESC`,
  );
  const out: Partial<Record<WeeklySeries, string>> = {};
  for (const row of r.rows) out[row.series] = row.week_key;
  return out;
}

/** Delete a latched skipped slot so `claimWeeklySlot` can take it again. */
export async function reclaimSkippedWeeklySlot(
  db: WeeklyQueryable,
  series: WeeklySeries,
  weekKey: string,
): Promise<boolean> {
  const r = await db.query(
    `DELETE FROM weekly_posts WHERE series = $1 AND week_key = $2 AND status = 'skipped' AND post_uri IS NULL RETURNING series`,
    [series, weekKey],
  );
  return (r.rowCount ?? 0) === 1;
}

export async function recoverLegacyWeeklyPost(
  db: WeeklyQueryable,
  opts: { series: WeeklySeries; weekKey: string; botPk: string; dryRun: boolean },
): Promise<{ status: "dry-run" | "applied" | "already-recovered"; oldUri: string; replacementUri: string }> {
  if (opts.weekKey !== "2026-W36") throw new Error("legacy recovery only supports 2026-W36");
  const client = db as pg.Pool;
  const c = await client.connect();
  try {
    await c.query("BEGIN");
    const row = await c.query<{
      post_uri: string;
      mention_key: string;
      status: WeeklyPostStatus;
    }>(
      `SELECT post_uri, mention_key, status FROM weekly_posts
       WHERE series = $1 AND week_key = $2 FOR UPDATE`,
      [opts.series, opts.weekKey],
    );
    if (!row.rows[0]?.post_uri || !row.rows[0].mention_key) throw new Error("weekly row is missing URI or mention key");
    const oldUri = String(row.rows[0].post_uri);
    const existing = await c.query<{ replacement_post_uri: string | null }>(
      `SELECT replacement_post_uri FROM weekly_legacy_recoveries
       WHERE series = $1 AND week_key = $2`,
      [opts.series, opts.weekKey],
    );
    if (existing.rows[0]) {
      await c.query("ROLLBACK");
      return {
        status: "already-recovered",
        oldUri,
        replacementUri: existing.rows[0].replacement_post_uri ?? "pending",
      };
    }
    if (row.rows[0].status !== "published") {
      throw new Error("weekly row must be published");
    }
    const expectedPrefix = `pubky://${opts.botPk}/pub/pubky.app/posts/`;
    const oldId = oldUri.startsWith(expectedPrefix) ? oldUri.slice(expectedPrefix.length) : "";
    if (!/^[0-9A-F]{13}$/.test(oldId) || timestampMsFromPostId(oldId) !== null) {
      throw new Error("weekly row does not contain a legacy hexadecimal post URI");
    }
    const publish = await c.query<{
      id: string;
      content: string;
      approved_by: string | null;
      standalone: boolean;
      post_kind: string | null;
      replace_post_id: string | null;
    }>(
      `SELECT id, content, approved_by, standalone, post_kind, replace_post_id
       FROM publish_requests WHERE mention_key = $1 FOR UPDATE`,
      [row.rows[0].mention_key],
    );
    const old = publish.rows[0];
    if (
      !old ||
      old.approved_by !== "weekly" ||
      !old.standalone ||
      old.post_kind !== "long" ||
      old.replace_post_id?.toUpperCase() !== oldId.toUpperCase()
    ) {
      throw new Error("weekly row does not have the expected weekly publish request");
    }
    const owner = await c.query<{ author: string | null; bot_id: string | null }>(
      `SELECT author, bot_id FROM handled_mentions WHERE mention_key = $1`,
      [row.rows[0].mention_key],
    );
    if (owner.rows[0]?.author !== opts.botPk || owner.rows[0]?.bot_id !== opts.botPk) {
      throw new Error("weekly publish record is not owned by the configured bot key");
    }
    const replacementId = buildStandalonePost(opts.botPk, old.content, "long").id;
    const replacementMentionKey = `weekly-recovery:${standaloneMentionKey({ content: old.content, kind: "long" })}`;
    const replacementUri = writerConfigFromEnv().writerEpoch === "v1"
      ? buildUri(opts.botPk, "post", replacementId)
      : `pubky://${opts.botPk}/pub/pubky.app/posts/${replacementId}`;
    if (opts.dryRun) {
      await c.query("ROLLBACK");
      return { status: "dry-run", oldUri, replacementUri };
    }
    await c.query(
      `INSERT INTO weekly_legacy_recoveries
       (series, week_key, old_post_uri, old_mention_key, old_publish_request_id, replacement_mention_key)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [opts.series, opts.weekKey, oldUri, row.rows[0].mention_key, old.id, replacementMentionKey],
    );
    await c.query(
      `INSERT INTO publish_requests
       (mention_key, parent_uri, content, evidence_id, categories, replace_post_id, standalone, post_kind, approved_by)
       SELECT $1, mention_key, content, evidence_id, categories, $2, standalone, post_kind, approved_by
       FROM publish_requests WHERE id = $3`,
      [replacementMentionKey, replacementId, old.id],
    );
    await c.query("COMMIT");
    return { status: "applied", oldUri, replacementUri };
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

export async function markWeeklyRecoveryPublished(db: WeeklyQueryable, mentionKey: string, uri: string): Promise<void> {
  await db.query(
    `WITH done AS (
       UPDATE weekly_legacy_recoveries
       SET status = 'published', replacement_post_uri = $2, published_at = now()
       WHERE replacement_mention_key = $1 AND status = 'queued'
       RETURNING series, week_key
     )
     UPDATE weekly_posts w SET status = 'published', post_uri = $2
     FROM done WHERE w.series = done.series AND w.week_key = done.week_key`,
    [mentionKey, uri],
  );
}
