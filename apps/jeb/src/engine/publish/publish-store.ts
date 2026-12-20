import type { WriteTarget } from "./post-write.js";
import type { MentionStatus, Queryable } from "../queue/ingest-store.js";
import type { SwitchName } from "@pubky/bot-kit/policy/switches";
import { postIdentityKey } from "@pubky/bot-kit/types";
import { MAX_OPEN_TAGS } from "@pubky/bot-kit/tags/policy";
import { AUTO_INTERACTION_APPROVER_PREFIX } from "../tags/approval.js";

export type { Queryable, MentionStatus };

export type StandalonePublication = {
  approvedBy: string;
  uri: string;
  postId: string;
  kind: "short" | "long";
  content: string;
  categories: string[];
  requestId: number;
  mentionKey: string;
};

export type PublishCompletion = {
  attempt: number;
  replyUri?: string;
  claimToken?: number;
  /** Persist linked state in the same transaction as the winning claim. */
  standalone?: StandalonePublication | "declined";
};

export type PublishRequestInsert = {
  mentionKey: string;
  parentUri: string;
  content: string;
  evidenceId: number | null;
  failFirstAttempt?: boolean;
  categories?: string[];
  replacePostId?: string | null;
  standalone?: boolean;
  postKind?: "short" | "long" | "collection" | null;
  attachments?: string[] | null;
  collectionId?: string | null;
  approvedBy?: string | null;
  client?: Queryable;
};

export type PublishClaimRow = {
  reconcile_only: boolean;
  check_history: boolean;
  resume_migration: boolean;
  write_target: WriteTarget | null;
  claim_token?: number;
  id: number;
  mention_key: string;
  parent_uri: string;
  content: string;
  evidence_id: number | null;
  attempts: number;
  fail_first_attempt: boolean;
  scrubbed: boolean;
  replace_post_id: string | null;
  standalone: boolean;
  post_kind: string | null;
  attachments: string[] | null;
  collection_id: string | null;
  approved_by: string | null;
  categories: string[];
  persona_snapshot: unknown;
};

export type PublishPausedScopes = {
  hardPaused?: boolean;
  replies?: boolean;
  proactive?: boolean;
  weekly?: boolean;
  collections?: boolean;
  /**
   * When true under a soft pause (not hardPaused), rows with an existing
   * `write_target` stay claimable for read-only homeserver confirmation
   * (`verifyOnly=true`) without issuing a PUT.
   */
  allowConfirmWithTarget?: boolean;
};

export type PendingTagRow = {
  id: number;
  /** One-based like artifact claims. Reply tag failures are counted after the PUT. */
  attempts: number;
  mention_key: string;
  reply_uri: string;
  categories: string[];
};

export type PendingArtifactTagRow = {
  id: number;
  post_uri: string;
  label: string;
  attempts: number;
  claim_token?: number;
  approved_by: string | null;
  created_at: Date;
};

export type ArtifactTagRow = {
  approved_by?: string;
  post_uri: string;
  source_uris: string[];
  id: number;
  status: string;
  tag_uri: string | null;
};

export type LockedArtifactTag = ArtifactTagRow & {
  switchOn(name: SwitchName): Promise<boolean>;
  personaSwitchOn(personaId: string, stage: "replies" | "tags"): Promise<boolean>;
  markPublished(tagUri: string, claimToken?: number): Promise<number>;
  beginRevocation(): Promise<void>;
  finishRevocation(): Promise<void>;
};

export interface ArtifactTagWriter {
  withArtifactTag<T>(postUri: string, label: string, run: (tag: LockedArtifactTag | null) => Promise<T>): Promise<T>;
}

import type { MarkExtra as HandledMentionMark } from "../queue/work-store.js";
export type { HandledMentionMark };

export type CollectionQueue = Pick<
  PublishStore,
  "getPublishRequestPostId" | "supersedePublishForReplace" | "insertPublishRequest"
>;

export interface PublishStore extends ArtifactTagWriter {
  withCollectionUpdate<T>(mentionKey: string, run: (queue: CollectionQueue) => Promise<T>): Promise<T>;
  ping(): Promise<boolean>;
  migrate(botPk?: string): Promise<void>;
  close(): Promise<void>;
  killSwitchOn?(): Promise<boolean>;
  globalSwitchOn?(): Promise<boolean>;
  switchOn(name: SwitchName): Promise<boolean>;
  setSwitch(name: SwitchName | "global", on: boolean): Promise<void>;
  get(mentionKey: string): Promise<{
    status: MentionStatus;
    reply_uri: string | null;
    root_uri: string | null;
    updated_at: Date;
    author: string | null;
    skip_reason: string | null;
    fallback_reason: string | null;
    notice_suppressed: boolean;
    quota_notice: string | null;
  } | null>;
  mark(mentionKey: string, status: MentionStatus, extra?: HandledMentionMark): Promise<void>;
  insertPublishRequest(row: PublishRequestInsert): Promise<boolean>;
  getPublishRequestPostId(mentionKey: string): Promise<string | null>;
  claimPublish(
    botPk: string,
    maxAttempts: number,
    staleMs?: number,
    pausedScopes?: PublishPausedScopes,
  ): Promise<PublishClaimRow | null>;
  markPublishSendStarted?(id: number, attempt: number, claimToken?: number): Promise<void>;
  reclaimUnstartedStalePublishes?(botPk: string, staleMs: number): Promise<number>;
  reclaimUnstartedStaleArtifactTags?(botPk: string, staleMs: number): Promise<number>;
  failExhaustedPublishes(botPk: string, maxAttempts: number, staleMs?: number): Promise<number>;
  failExhaustedArtifactTags(botPk: string, maxAttempts: number, staleMs?: number): Promise<number>;
  deferForWriterEpoch(
    queue: "publish" | "artifact",
    id: number,
    attempts: number,
    backoffMs: number,
    claimToken?: number,
  ): Promise<void>;
  reserveWriteTarget(
    id: number,
    attempt: number,
    target: WriteTarget,
    previous?: WriteTarget,
    claimToken?: number,
  ): Promise<WriteTarget>;
  holdPublish(id: number, attempt: number, reason: string, claimToken?: number): Promise<void>;
  countHeldPublishes(): Promise<number>;
  markPublishDone(id: number, result: PublishCompletion): Promise<boolean>;
  markPublishRetry(id: number, err: string, attempts: number, claimToken?: number): Promise<void>;
  markPublishDeferred(
    id: number,
    attempt: number,
    err: string,
    claimToken?: number,
    backoffMs?: number,
  ): Promise<number>;
  markPublishFailed(id: number, err: string, attempt: number, claimToken?: number): Promise<void>;
  /** Hold a persisted target for verification. Only unreserved requests can become failed_auth. */
  markPublishFailedAuth(id: number, err: string, attempt: number, claimToken?: number): Promise<void>;
  markPublishScrubbed(id: number): Promise<void>;
  setPublishCategories(id: number, categories: string[]): Promise<void>;
  clearFailFirst(id: number): Promise<void>;
  supersedePublishForReplace(mentionKey: string): Promise<void>;
  claimPendingTags(botPk: string, maxAttempts: number): Promise<PendingTagRow | null>;
  markTagsDone(id: number, tagUris: string[]): Promise<void>;
  markTagRetry(id: number, err: string): Promise<void>;
  insertArtifactTag(row: { postUri: string; label: string; approvedBy: string }): Promise<boolean>;
  claimPendingArtifactTag(botPk: string, maxAttempts: number, staleMs?: number): Promise<PendingArtifactTagRow | null>;
  markArtifactTagSendStarted?(id: number, attempt: number, claimToken?: number): Promise<void>;
  markArtifactTagDone(id: number, tagUri: string, claimToken?: number): Promise<number>;
  markArtifactTagRetry(id: number, err: string, attempts: number, claimToken?: number): Promise<void>;
  markArtifactTagDeferUnanswered(id: number, err: string, attempt?: number, claimToken?: number): Promise<number>;
  markArtifactTagFailed(id: number, err: string, claimToken?: number): Promise<void>;
  getArtifactTag(postUri: string, label: string): Promise<ArtifactTagRow | null>;
  markArtifactTagRevoked(id: number): Promise<void>;
  mergeEvidencePhaseMs(evidenceId: number | null, patch: Record<string, number>): Promise<void>;
  appendEvidenceSecurityEvents(evidenceId: number | null, rules: string[]): Promise<void>;
}

export async function supersedePublishForReplace(db: Queryable, mentionKey: string): Promise<void> {
  const result = await db.query(
    `WITH current AS MATERIALIZED (
       SELECT id, (status IN ('publishing', 'held') OR (status <> 'published' AND
                   (write_target IS NOT NULL OR recovery_action IS NOT NULL))) AS busy
       FROM publish_requests WHERE mention_key = $1 AND status IN ('queued', 'retry', 'publishing', 'published', 'held')
       FOR UPDATE
     ), changed AS (
       UPDATE publish_requests SET status = 'superseded', updated_at = now()
       WHERE id IN (SELECT id FROM current) AND NOT EXISTS (SELECT 1 FROM current WHERE busy)
     ) SELECT EXISTS (SELECT 1 FROM current WHERE busy) AS busy`,
    [mentionKey],
  );
  if (result.rows[0]?.busy)
    throw new Error("publish is in flight or awaiting reconciliation; finish recovery before replacing");
}

export { markMention as markHandledMention } from "../queue/work-store.js";

export async function insertPublishRequest(db: Queryable, row: PublishRequestInsert): Promise<boolean> {
  const exec = row.client ?? db;
  const r = await exec.query(
    `INSERT INTO publish_requests (
         mention_key, parent_uri, content, evidence_id, fail_first_attempt, categories, replace_post_id,
         standalone, post_kind, attachments, collection_id, approved_by
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10::jsonb, $11, $12)
       ON CONFLICT (mention_key) WHERE status IN ('queued', 'retry', 'publishing', 'published', 'held') DO NOTHING
       RETURNING id`,
    [
      row.mentionKey,
      row.parentUri,
      row.content,
      row.evidenceId,
      row.failFirstAttempt ?? false,
      JSON.stringify(row.categories ?? []),
      row.replacePostId ?? null,
      row.standalone === true,
      row.postKind ?? null,
      row.attachments ? JSON.stringify(row.attachments) : null,
      row.collectionId ?? null,
      row.approvedBy ?? null,
    ],
  );
  return (r.rowCount ?? 0) > 0;
}

/** One target per row, across worker restarts and authentication renewal. A stale claimant cannot reserve a target. */
export async function reserveWriteTarget(
  db: Queryable,
  id: number,
  attempt: number,
  target: WriteTarget,
  previous?: WriteTarget,
  claimToken?: number,
): Promise<WriteTarget> {
  const result = await db.query(
    `UPDATE publish_requests
       SET write_target = CASE WHEN $4::jsonb IS NULL THEN COALESCE(write_target, $3::jsonb) ELSE $3::jsonb END,
           claim_send_started = TRUE,
           updated_at = now()
     WHERE id = $1
       AND attempts = $2
       AND status = 'publishing'
       AND ($5::bigint IS NULL OR claim_token = $5)
       AND ($4::jsonb IS NULL OR (recovery_action = 'resume' AND write_target = $4::jsonb))
     RETURNING write_target`,
    [id, attempt, JSON.stringify(target), previous ? JSON.stringify(previous) : null, claimToken ?? null],
  );
  if (!result.rows[0]) throw new Error("publish claim was superseded");
  return result.rows[0].write_target as WriteTarget;
}

export async function getPublishRequestPostId(db: Queryable, mentionKey: string): Promise<string | null> {
  const r = await db.query(
    `SELECT replace_post_id FROM publish_requests WHERE mention_key = $1 ORDER BY id DESC LIMIT 1`,
    [mentionKey],
  );
  const postId = r.rows[0]?.replace_post_id;
  return typeof postId === "string" ? postId : null;
}

function publishScopePredicate(scope: "proactive" | "weekly" | "collections"): string {
  if (scope === "weekly") return "(standalone = TRUE AND COALESCE(TRIM(approved_by), '') = 'weekly')";
  if (scope === "proactive") return "(standalone = TRUE AND COALESCE(TRIM(approved_by), '') <> 'weekly')";
  return "(standalone = TRUE AND post_kind = 'collection')";
}

export async function claimPublish(
  db: Queryable,
  botPk: string,
  maxAttempts: number,
  staleMs = 120_000,
  pausedScopes?: PublishPausedScopes,
): Promise<PublishClaimRow | null> {
  if (pausedScopes?.hardPaused) return null;
  if (pausedScopes?.replies && !pausedScopes?.allowConfirmWithTarget) return null;

  const filters: string[] = [];
  if (pausedScopes?.replies) {
    // Soft replies pause: only allow read-only confirmation of rows with a reserved write_target.
    filters.push("write_target IS NOT NULL");
  } else {
    const excludeScope = (scope: "proactive" | "weekly" | "collections") =>
      pausedScopes?.allowConfirmWithTarget
        ? `NOT (${publishScopePredicate(scope)} AND write_target IS NULL)`
        : `NOT ${publishScopePredicate(scope)}`;
    if (pausedScopes?.weekly) filters.push(excludeScope("weekly"));
    if (pausedScopes?.proactive) filters.push(excludeScope("proactive"));
    if (pausedScopes?.collections) filters.push(excludeScope("collections"));
  }
  const scopeFilter = filters.length > 0 ? ` AND ${filters.join(" AND ")}` : "";
  // A paused reservation may need repeated read-only checks. After deferral it
  // goes behind every already-due request, even if the worker is slower than
  // the backoff. Keep the normal FIFO order when no confirmations compete.
  const claimOrder = filters.length && pausedScopes?.allowConfirmWithTarget ? "next_attempt_at, id" : "id";

  const r = await db.query(
    `WITH candidate AS (
       SELECT id FROM publish_requests
       WHERE target_bot_pk = $3 AND recovery_action IS DISTINCT FROM 'hold' AND attempts <= $1 AND (
           (status IN ('queued', 'retry') AND next_attempt_at <= now()
             AND (attempts < $1 OR write_target IS NOT NULL OR last_error IS NOT NULL))
           OR (status = 'publishing' AND updated_at < now() - ($2::text || ' milliseconds')::interval)
         )${scopeFilter}
       ORDER BY ${claimOrder} FOR UPDATE SKIP LOCKED LIMIT 1
     ), updated AS (
       UPDATE publish_requests p
       SET status = 'publishing',
           attempts = attempts + 1,
           reserving_claims = reserving_claims + 1,
           claim_token = claim_token + 1,
           claim_send_started = FALSE,
           updated_at = now()
       WHERE p.id = (SELECT id FROM candidate)
       RETURNING p.id, p.mention_key, p.parent_uri, p.content, p.evidence_id, p.attempts,
         p.fail_first_attempt, p.scrubbed, p.replace_post_id, p.standalone, p.post_kind,
         p.attachments, p.collection_id, p.approved_by, p.categories, p.write_target,
         p.recovery_action, p.reserving_claims, p.claim_token,
         (p.attempts > $1) AS reconcile_only
     )
     SELECT updated.*,
       -- A row without a target was never written if every claim on it reserved before its PUT.
       -- A release without reservations advances attempts alone, so its claims keep the check on.
       NOT (updated.recovery_action IS NULL AND updated.reserving_claims = updated.attempts AND
         EXISTS (SELECT 1 FROM handled_mentions h WHERE h.mention_key = updated.mention_key AND h.publisher_tracks_reply) AND
         NOT EXISTS (SELECT 1 FROM publish_requests prior WHERE prior.mention_key = updated.mention_key AND prior.id < updated.id)
       ) AS check_history,
       (
         SELECT item->'persona_snapshot'
         FROM evidence e, jsonb_array_elements(COALESCE(e.tool_trace, '[]'::jsonb)) item
         WHERE e.id = updated.evidence_id AND item ? 'persona_snapshot'
         LIMIT 1
       ) AS persona_snapshot
     FROM updated`,
    [maxAttempts, String(staleMs), botPk],
  );
  const row = r.rows[0];
  if (!row) return null;
  const attachments = Array.isArray(row.attachments) ? row.attachments.map(String) : null;
  return {
    id: Number(row.id),
    check_history: row.check_history !== false,
    resume_migration: row.recovery_action === "resume",
    reconcile_only: row.reconcile_only === true,
    write_target: (row.write_target as WriteTarget | null) ?? null,
    claim_token: Number(row.claim_token ?? 0),
    mention_key: row.mention_key as string,
    parent_uri: row.parent_uri as string,
    content: row.content as string,
    evidence_id: row.evidence_id === null ? null : Number(row.evidence_id),
    attempts: Number(row.attempts),
    fail_first_attempt: row.fail_first_attempt === true,
    scrubbed: row.scrubbed === true,
    replace_post_id: typeof row.replace_post_id === "string" ? row.replace_post_id : null,
    standalone: row.standalone === true,
    post_kind: typeof row.post_kind === "string" ? row.post_kind : null,
    attachments,
    collection_id: typeof row.collection_id === "string" ? row.collection_id : null,
    approved_by: typeof row.approved_by === "string" ? row.approved_by : null,
    categories: Array.isArray(row.categories) ? row.categories.map(String) : [],
    persona_snapshot: row.persona_snapshot ?? null,
  };
}

/** Mark that this active claim has progressed past switch checks to an actual send/verify attempt. */
export async function markPublishSendStarted(
  db: Queryable,
  id: number,
  attempt: number,
  claimToken?: number,
): Promise<void> {
  await db.query(
    `UPDATE publish_requests
       SET claim_send_started = TRUE, updated_at = now()
     WHERE id = $1
       AND status = 'publishing'
       AND attempts = $2
       AND ($3::bigint IS NULL OR claim_token = $3)`,
    [id, attempt, claimToken ?? null],
  );
}

/**
 * Recover stale `publishing` rows where a worker exited after claim and before
 * any send attempt (`claim_send_started = FALSE` and `write_target IS NULL`),
 * undoing BOTH claim counters (`attempts` and `reserving_claims`) together.
 * Runs regardless of current pause state so an interrupted claim never fails
 * without a PUT even if the operator resumed before the stale threshold.
 */
export async function reclaimUnstartedStalePublishes(db: Queryable, botPk: string, staleMs = 120_000): Promise<number> {
  const r = await db.query(
    `UPDATE publish_requests
       SET status = 'retry',
           attempts = GREATEST(attempts - 1, 0),
           reserving_claims = GREATEST(reserving_claims - 1, 0),
           claim_send_started = FALSE,
           next_attempt_at = now(),
           updated_at = now()
     WHERE target_bot_pk = $2 AND status = 'publishing'
       AND claim_send_started = FALSE
       AND write_target IS NULL
       AND attempts > 0
       AND updated_at < now() - ($1::text || ' milliseconds')::interval`,
    [String(staleMs), botPk],
  );
  return r.rowCount ?? 0;
}

/**
 * Recover stale `publishing` artifact_tags rows where a worker exited after
 * claim and before any PUT attempt (`claim_send_started = FALSE`), undoing the
 * claim attempt counter even if switches were cleared before the stale window.
 * All stale tag paths respect the per-post lock held by withArtifactTag
 * across a live PUT or revocation, even if it outlasts the stale interval.
 */
export async function reclaimUnstartedStaleArtifactTags(
  db: Queryable,
  botPk: string,
  staleMs = 120_000,
): Promise<number> {
  const r = await db.query(
    `UPDATE artifact_tags
       SET status = 'retry',
           attempts = GREATEST(attempts - 1, 0),
           claim_send_started = FALSE,
           next_attempt_at = now(),
           updated_at = now()
     WHERE target_bot_pk = $2 AND status = 'publishing'
       AND claim_send_started = FALSE
       AND attempts > 0
       AND updated_at < now() - ($1::text || ' milliseconds')::interval
       AND pg_try_advisory_xact_lock(hashtextextended(post_key, 0))`,
    [String(staleMs), botPk],
  );
  return r.rowCount ?? 0;
}

export async function failExhaustedPublishes(
  db: Queryable,
  botPk: string,
  maxAttempts: number,
  staleMs = 120_000,
): Promise<number> {
  // The claim at maxAttempts + 1 can only verify the last write. If that
  // worker dies or cannot verify its reserved target, keep the active slot.
  const r = await db.query(
    `UPDATE publish_requests
       SET status = CASE WHEN status = 'publishing' OR write_target IS NOT NULL THEN 'held' ELSE 'failed' END,
           recovery_action = CASE WHEN status = 'publishing' OR write_target IS NOT NULL THEN 'hold' ELSE recovery_action END,
           last_error = CASE WHEN status = 'publishing' THEN 'final publish verification interrupted' ELSE last_error END,
           updated_at = now()
       WHERE target_bot_pk = $3 AND recovery_action IS DISTINCT FROM 'hold' AND (
         (status = 'retry' AND (attempts > $1 OR
           (attempts = $1 AND write_target IS NULL AND last_error IS NULL)))
         OR (status = 'publishing' AND attempts > $1
           AND updated_at < now() - ($2::text || ' milliseconds')::interval)
       )`,
    [maxAttempts, String(staleMs), botPk],
  );
  return r.rowCount ?? 0;
}

export async function failExhaustedArtifactTags(
  db: Queryable,
  botPk: string,
  maxAttempts: number,
  staleMs = 120_000,
): Promise<number> {
  const r = await db.query(
    `UPDATE artifact_tags SET status = 'failed', updated_at = now()
       WHERE target_bot_pk = $3 AND attempts >= $1 AND (
         status = 'retry'
         OR (status = 'publishing' AND updated_at < now() - ($2::text || ' milliseconds')::interval
           AND pg_try_advisory_xact_lock(hashtextextended(post_key, 0)))
       )`,
    [maxAttempts, String(staleMs), botPk],
  );
  return r.rowCount ?? 0;
}

export async function holdPublish(
  db: Queryable,
  id: number,
  attempt: number,
  reason: string,
  claimToken?: number,
): Promise<void> {
  await db.query(
    `UPDATE publish_requests SET status = 'held', recovery_action = 'hold', last_error = $3, updated_at = now()
       WHERE id = $1 AND attempts = $2 AND status = 'publishing'
         AND ($4::bigint IS NULL OR claim_token = $4)`,
    [id, attempt, reason, claimToken ?? null],
  );
}

/** Requests waiting for an operator. They keep their queue slot, so the deadline fallback stays off. */
export async function countHeldPublishes(db: Queryable): Promise<number> {
  const r = await db.query("SELECT count(*)::int AS held FROM publish_requests WHERE status = 'held'");
  return Number(r.rows[0]?.held ?? 0);
}

export async function markPublishDone(
  db: Queryable,
  id: number,
  result: { attempt: number; replyUri?: string; claimToken?: number },
): Promise<boolean> {
  // Only the current claim can acknowledge the mention and run post-publish hooks.
  // Standalone requests may have no mention, so report whether the queue UPDATE won.
  const done = await db.query(
    `WITH completed AS (
       UPDATE publish_requests SET status = 'published', confirmed_reply_uri = $3, updated_at = now()
       WHERE id = $1 AND attempts = $2 AND status = 'publishing'
         AND ($4::bigint IS NULL OR claim_token = $4) RETURNING mention_key
     ), acknowledged AS (
       UPDATE handled_mentions h SET status = 'published', reply_uri = $3, updated_at = now()
       FROM completed WHERE $3::text IS NOT NULL AND h.mention_key = completed.mention_key
     ) SELECT 1 FROM completed`,
    [id, result.attempt, result.replyUri ?? null, result.claimToken ?? null],
  );
  return done.rows.length === 1;
}

export async function markPublishScrubbed(db: Queryable, id: number): Promise<void> {
  await db.query(`UPDATE publish_requests SET scrubbed = TRUE, updated_at = now() WHERE id = $1`, [id]);
}

export async function setPublishCategories(db: Queryable, id: number, categories: string[]): Promise<void> {
  await db.query(`UPDATE publish_requests SET categories = $2::jsonb, updated_at = now() WHERE id = $1`, [
    id,
    JSON.stringify(categories),
  ]);
}

/** Return this worker's claim without spending an attempt. Leave the prepared target and any completed work intact. */
export async function deferForWriterEpoch(
  db: Queryable,
  queue: "publish" | "artifact",
  id: number,
  attempts: number,
  backoffMs: number,
  claimToken?: number,
): Promise<void> {
  const table = queue === "publish" ? "publish_requests" : "artifact_tags";
  // Return the deferred claim on both counters. Their difference, the claims of an older release, is kept.
  const claims = queue === "publish" ? ", reserving_claims = GREATEST(reserving_claims - 1, 0)" : "";
  await db.query(
    `UPDATE ${table}
       SET status = 'retry',
           attempts = attempts - 1${claims},
           claim_send_started = FALSE,
           last_error = 'waiting for writer epoch',
           next_attempt_at = now() + ($3::text || ' milliseconds')::interval,
           updated_at = now()
     WHERE id = $1
       AND status = 'publishing'
       AND attempts = $2
       AND ($4::bigint IS NULL OR claim_token = $4)
       AND attempts > 0`,
    [id, attempts, backoffMs, claimToken ?? null],
  );
}

export async function markPublishRetry(
  db: Queryable,
  id: number,
  err: string,
  attempts: number,
  claimToken?: number,
): Promise<void> {
  const backoffMs = Math.min(30_000, 500 * 2 ** Math.max(0, attempts - 1));
  await db.query(
    `UPDATE publish_requests SET status = 'retry', last_error = $2,
       next_attempt_at = now() + ($3::text || ' milliseconds')::interval, updated_at = now()
       WHERE id = $1 AND status = 'publishing' AND attempts = $4
         AND ($5::bigint IS NULL OR claim_token = $5)`,
    [id, err.slice(0, 500), String(backoffMs), attempts, claimToken ?? null],
  );
}

/** Backoff when a kill switch defers a claimed publish row without burning an attempt. */
export const PUBLISH_PAUSED_BACKOFF_MS = 500;

/**
 * Release a publish_requests row blocked by a kill switch back to `retry` while
 * preserving `write_target` and undoing BOTH claim counters (`attempts` and
 * `reserving_claims`) together. Fenced strictly to the owning claim
 * `(id, status='publishing', attempts, claim_token)` so a late refusal from
 * worker A can never revert worker B's active claim.
 */
export async function markPublishDeferred(
  db: Queryable,
  id: number,
  attempt: number,
  err: string,
  claimToken?: number,
  backoffMs = PUBLISH_PAUSED_BACKOFF_MS,
): Promise<number> {
  const r = await db.query(
    `UPDATE publish_requests
       SET status = 'retry',
           last_error = $4,
           attempts = attempts - 1,
           reserving_claims = GREATEST(reserving_claims - 1, 0),
           claim_send_started = FALSE,
           next_attempt_at = now() + ($5::text || ' milliseconds')::interval,
           updated_at = now()
     WHERE id = $1
       AND status = 'publishing'
       AND attempts = $2
       AND ($3::bigint IS NULL OR claim_token = $3)
       AND attempts > 0`,
    [id, attempt, claimToken ?? null, err.slice(0, 500), String(backoffMs)],
  );
  return r.rowCount ?? 0;
}

export async function clearFailFirst(db: Queryable, id: number): Promise<void> {
  await db.query("UPDATE publish_requests SET fail_first_attempt = FALSE WHERE id = $1", [id]);
}

export async function claimPendingTags(
  db: Queryable,
  botPk: string,
  maxAttempts: number,
): Promise<PendingTagRow | null> {
  const r = await db.query(
    `SELECT p.id, p.mention_key, CASE WHEN p.standalone THEN a.uri ELSE p.confirmed_reply_uri END AS reply_uri, p.categories, p.tag_attempts + 1 AS attempts
       FROM publish_requests p
       LEFT JOIN published a ON p.standalone AND a.publish_request_id = p.id
       WHERE p.target_bot_pk = $2 AND p.status = 'published' AND p.tag_uris IS NULL AND p.tag_attempts < $1
         AND p.categories <> '[]'::jsonb AND CASE WHEN p.standalone THEN a.uri ELSE p.confirmed_reply_uri END IS NOT NULL
       ORDER BY p.id LIMIT 1`,
    [maxAttempts, botPk],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    id: Number(row.id),
    mention_key: row.mention_key as string,
    reply_uri: row.reply_uri as string,
    attempts: Number(row.attempts),
    categories: Array.isArray(row.categories) ? row.categories.map(String) : [],
  };
}

export async function markTagsDone(db: Queryable, id: number, tagUris: string[]): Promise<void> {
  await db.query(`UPDATE publish_requests SET tag_uris = $2::jsonb, updated_at = now() WHERE id = $1`, [
    id,
    JSON.stringify(tagUris),
  ]);
}

export async function markTagRetry(db: Queryable, id: number, err: string): Promise<void> {
  await db.query(
    `UPDATE publish_requests SET tag_attempts = tag_attempts + 1, last_error = $2, updated_at = now() WHERE id = $1`,
    [id, err.slice(0, 500)],
  );
}

export async function markPublishFailed(
  db: Queryable,
  id: number,
  err: string,
  attempt: number,
  claimToken?: number,
): Promise<void> {
  await db.query(
    `UPDATE publish_requests SET status = 'failed', last_error = $3, updated_at = now()
       WHERE id = $1 AND attempts = $2 AND status = 'publishing'
         AND ($4::bigint IS NULL OR claim_token = $4)`,
    [id, attempt, err.slice(0, 500), claimToken ?? null],
  );
}

export async function markPublishFailedAuth(
  db: Queryable,
  id: number,
  err: string,
  attempt: number,
  claimToken?: number,
): Promise<void> {
  // The target may have been reserved after claim, and the PUT may already have succeeded.
  await db.query(
    `UPDATE publish_requests
       SET status = CASE WHEN write_target IS NULL THEN 'failed_auth' ELSE 'held' END,
           recovery_action = CASE WHEN write_target IS NULL THEN recovery_action ELSE 'hold' END,
           last_error = CASE WHEN write_target IS NULL THEN $3 ELSE 'cannot authenticate to verify a reserved post' END,
           updated_at = now()
       WHERE id = $1 AND attempts = $2 AND status = 'publishing'
         AND ($4::bigint IS NULL OR claim_token = $4)`,
    [id, attempt, err.slice(0, 500), claimToken ?? null],
  );
}

export async function insertArtifactTag(
  db: Queryable,
  row: { postUri: string; label: string; approvedBy: string },
): Promise<boolean> {
  const target = row.postUri.trim();
  // The restricted reason worker may supply only the source mention. Postgres
  // constructs the approval marker and enforces the same per-post cap.
  const r = row.approvedBy.startsWith(AUTO_INTERACTION_APPROVER_PREFIX)
    ? await db.query("SELECT public.enqueue_interaction_tag($1, $2, $3) AS inserted", [
        target,
        row.label,
        row.approvedBy.slice(AUTO_INTERACTION_APPROVER_PREFIX.length),
      ])
    : await db.query("SELECT public.approve_artifact_tag($1, $2, $3, $4) AS inserted", [
        target,
        row.label,
        row.approvedBy,
        MAX_OPEN_TAGS,
      ]);
  return r.rows[0]?.inserted === true;
}

export async function claimPendingArtifactTag(
  db: Queryable,
  botPk: string,
  maxAttempts: number,
  staleMs = 120_000,
): Promise<PendingArtifactTagRow | null> {
  const r = await db.query(
    `UPDATE artifact_tags
       SET status = 'publishing',
           attempts = attempts + 1,
           claim_token = claim_token + 1,
           claim_send_started = FALSE,
           updated_at = now()
       WHERE id = (
         SELECT id FROM artifact_tags
         WHERE target_bot_pk = $3 AND attempts < $1 AND (
           (status IN ('queued', 'retry') AND next_attempt_at <= now())
           OR (status = 'publishing' AND updated_at < now() - ($2::text || ' milliseconds')::interval
             AND pg_try_advisory_xact_lock(hashtextextended(post_key, 0)))
         )
         ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1
       )
       RETURNING id, post_uri, label, attempts, claim_token, approved_by, created_at`,
    [maxAttempts, String(staleMs), botPk],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    id: Number(row.id),
    post_uri: row.post_uri as string,
    label: row.label as string,
    attempts: Number(row.attempts),
    claim_token: Number(row.claim_token ?? 0),
    approved_by: typeof row.approved_by === "string" ? row.approved_by : null,
    created_at: row.created_at instanceof Date ? row.created_at : new Date(row.created_at as string),
  };
}

export async function markArtifactTagSendStarted(
  db: Queryable,
  id: number,
  attempt: number,
  claimToken?: number,
): Promise<void> {
  const started = await db.query(
    `UPDATE artifact_tags
       SET claim_send_started = TRUE, updated_at = now()
     WHERE id = $1
       AND status = 'publishing'
       AND attempts = $2
       AND ($3::bigint IS NULL OR claim_token = $3)`,
    [id, attempt, claimToken ?? null],
  );
  if (claimToken !== undefined && !started.rowCount) throw new Error("artifact tag claim was superseded");
}

export async function markArtifactTagDone(
  db: Queryable,
  id: number,
  tagUri: string,
  claimToken?: number,
): Promise<number> {
  const r = await db.query(
    `UPDATE artifact_tags SET status = 'published', tag_uri = $2, updated_at = now()
       WHERE id = $1 AND status = 'publishing'
         AND ($3::bigint IS NULL OR claim_token = $3)`,
    [id, tagUri, claimToken ?? null],
  );
  return r.rowCount ?? 0;
}

export async function markArtifactTagRetry(
  db: Queryable,
  id: number,
  err: string,
  attempts: number,
  claimToken?: number,
): Promise<void> {
  const backoffMs = Math.min(30_000, 500 * 2 ** Math.max(0, attempts - 1));
  await db.query(
    `UPDATE artifact_tags SET status = 'retry', last_error = $2,
       next_attempt_at = now() + ($3::text || ' milliseconds')::interval, updated_at = now()
       WHERE id = $1 AND status IN ('queued', 'retry', 'publishing')
         AND ($4::bigint IS NULL OR (status = 'publishing' AND claim_token = $4))`,
    [id, err.slice(0, 500), String(backoffMs), claimToken ?? null],
  );
}

/** Unanswered or switch-blocked auto tags: undo the claim increment, fenced to the owning claim. */
export const ARTIFACT_TAG_UNANSWERED_BACKOFF_MS = 30_000;

export async function markArtifactTagDeferUnanswered(
  db: Queryable,
  id: number,
  err: string,
  attempt?: number,
  claimToken?: number,
): Promise<number> {
  const r = await db.query(
    `UPDATE artifact_tags
       SET status = 'retry',
           last_error = $2,
           attempts = GREATEST(attempts - 1, 0),
           claim_send_started = FALSE,
           next_attempt_at = now() + ($3::text || ' milliseconds')::interval,
           updated_at = now()
     WHERE id = $1
       AND status = 'publishing'
       AND ($4::int IS NULL OR attempts = $4)
       AND ($5::bigint IS NULL OR claim_token = $5)`,
    [id, err.slice(0, 500), String(ARTIFACT_TAG_UNANSWERED_BACKOFF_MS), attempt ?? null, claimToken ?? null],
  );
  return r.rowCount ?? 0;
}

export async function markArtifactTagFailed(
  db: Queryable,
  id: number,
  err: string,
  claimToken?: number,
): Promise<void> {
  await db.query(
    `UPDATE artifact_tags SET status = 'failed', last_error = $2, updated_at = now()
       WHERE id = $1 AND status IN ('queued', 'retry', 'publishing')
         AND ($3::bigint IS NULL OR (status = 'publishing' AND claim_token = $3))`,
    [id, err.slice(0, 500), claimToken ?? null],
  );
}

export async function getArtifactTag(
  db: Queryable,
  postUri: string,
  label: string,
  botPk?: string,
): Promise<ArtifactTagRow | null> {
  // Scope both the approval and the historical URI spellings used for DELETE.
  const r = await db.query(
    `WITH owned AS (
       SELECT id, post_uri, status, tag_uri, approved_by FROM artifact_tags
       WHERE post_key = $1 AND label = $2 AND target_bot_pk = COALESCE($3, public.persona_default_bot_pk())
     )
     SELECT id, post_uri, status, tag_uri, approved_by, ARRAY(SELECT DISTINCT post_uri FROM owned) AS source_uris
       FROM owned WHERE status <> 'superseded'
       ORDER BY (status IN ('queued','retry','publishing','published','revoking')) DESC, id DESC LIMIT 1`,
    [postIdentityKey(postUri), label, botPk ?? null],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    id: Number(row.id),
    status: String(row.status),
    post_uri: String(row.post_uri),
    source_uris: row.source_uris as string[],
    approved_by: typeof row.approved_by === "string" ? row.approved_by : "",
    tag_uri: typeof row.tag_uri === "string" ? row.tag_uri : null,
  };
}

export async function markArtifactTagRevoked(db: Queryable, id: number): Promise<void> {
  await db.query(`UPDATE artifact_tags SET status = 'revoked', updated_at = now() WHERE id = $1`, [id]);
}
