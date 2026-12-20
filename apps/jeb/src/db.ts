import pg from "pg";
import { recordPublishedStandalone } from "./collections-maintain.js";
import { WEEKLY_APPROVED_BY } from "./weekly/types.js";
import { markWeeklyPublished, markWeeklyRecoveryPublished } from "./weekly/store.js";
import { postIdentityKey, samePost, tryParsePostUri } from "./types.js";
import { DatabaseMigrator } from "./infrastructure/database/migrator.js";
import type { PersonaWorkSnapshot } from "./personas/runtime.js";
import type { SwitchName } from "./switches.js";
import type { Draft, DraftEvidence, DraftFormat, DraftRow, DraftStatus } from "./drafts/types.js";
import {
  claim as claimSql,
  enqueueWork as enqueueWorkSql,
  getCursor as getCursorSql,
  getHandledMention,
  hasActivePublish as hasActivePublishSql,
  hasActiveWork as hasActiveWorkSql,
  insertMaintenanceWindow as insertMaintenanceWindowSql,
  listMaintenanceWindows as listMaintenanceWindowsSql,
  recordMaintenanceSkip as recordMaintenanceSkipSql,
  setCursor as setCursorSql,
  type IngestStore,
  type MaintenanceWindow,
  type MentionStatus,
  type Queryable as IngestQueryable,
} from "./engine/queue/ingest-store.js";
import {
  clearSwitchCache,
  killSwitchOn as killSwitchOnSql,
  setSwitch as setSwitchSql,
  switchOn as switchOnSql,
  type SwitchStore,
} from "@pubky/bot-kit/queue/switch-store";

export { switchOnSql };
import {
  personaSwitchOn as personaSwitchOnSql,
  setPersonaSwitch as setPersonaSwitchSql,
  type PersonaStageSwitch,
  type PersonaSwitchName,
} from "./personas/switches.js";
import {
  claimWork as claimWorkSql,
  finishWork as finishWorkSql,
  heartbeatWork as heartbeatWorkSql,
  listStaleProcessingMentions as listStaleProcessingMentionsSql,
  markMention as markMentionSql,
  reapStaleWork as reapStaleWorkSql,
  retryWork as retryWorkSql,
  type MarkExtra,
  type WorkItem,
  type WorkStore,
} from "./engine/queue/work-store.js";
import type { PolicyStore } from "./engine/policy/policy.js";
import { collectionItemLimit, collectionMentionKey } from "./engine/publish/post.js";
import {
  claimPendingArtifactTag as claimPendingArtifactTagSql,
  claimPendingTags as claimPendingTagsSql,
  claimPublish as claimPublishSql,
  holdPublish as holdPublishSql,
  countHeldPublishes as countHeldPublishesSql,
  clearFailFirst as clearFailFirstSql,
  failExhaustedArtifactTags as failExhaustedArtifactTagsSql,
  failExhaustedPublishes as failExhaustedPublishesSql,
  getArtifactTag as getArtifactTagSql,
  insertArtifactTag as insertArtifactTagSql,
  insertPublishRequest as insertPublishRequestSql,
  getPublishRequestPostId as getPublishRequestPostIdSql,
  markArtifactTagDeferUnanswered as markArtifactTagDeferUnansweredSql,
  markArtifactTagDone as markArtifactTagDoneSql,
  markArtifactTagFailed as markArtifactTagFailedSql,
  markArtifactTagRetry as markArtifactTagRetrySql,
  markArtifactTagRevoked as markArtifactTagRevokedSql,
  markArtifactTagSendStarted as markArtifactTagSendStartedSql,
  markPublishDeferred as markPublishDeferredSql,
  markPublishDone as markPublishDoneSql,
  markPublishFailed as markPublishFailedSql,
  markPublishFailedAuth as markPublishFailedAuthSql,
  markPublishRetry as markPublishRetrySql,
  markPublishScrubbed as markPublishScrubbedSql,
  markPublishSendStarted as markPublishSendStartedSql,
  markTagRetry as markTagRetrySql,
  markTagsDone as markTagsDoneSql,
  reclaimUnstartedStaleArtifactTags as reclaimUnstartedStaleArtifactTagsSql,
  reclaimUnstartedStalePublishes as reclaimUnstartedStalePublishesSql,
  setPublishCategories as setPublishCategoriesSql,
  supersedePublishForReplace as supersedePublishForReplaceSql,
  reserveWriteTarget as reserveWriteTargetSql,
  deferForWriterEpoch as deferForWriterEpochSql,
  type LockedArtifactTag,
  type PendingTagRow,
  type PublishClaimRow,
  type PublishCompletion,
  type PublishPausedScopes,
  type CollectionQueue,
  type PublishStore,
} from "./engine/publish/publish-store.js";
import { insertWebQuery as insertWebQuerySql, type WebQueryInsert, type WebStore } from "@pubky/bot-kit/web/web-store";
import {
  listArtifactTags as listArtifactTagsSql,
  markSelfTagsDone as markSelfTagsDoneSql,
  recordTagEvent as recordTagEventSql,
  type TagEvent,
  type TagStore,
} from "./engine/tags/tag-store.js";

export type Queryable = { query: pg.Pool["query"] };

export type { MentionStatus };

/** Transaction-scoped lock for the proactive daily cap (audit A2 F-1). */
export const JEB_PROACTIVE_CAP_LOCK = 2016090401;

export class Store implements IngestStore, SwitchStore, PolicyStore, WorkStore, PublishStore, WebStore, TagStore {
  readonly pool: pg.Pool;
  private verifiedPublisherPk?: string;

  constructor(
    url: string,
    private readonly operatorBotPk?: string,
  ) {
    this.pool = new pg.Pool({ connectionString: url, max: 8 });
  }

  async migrate(botPk = this.operatorBotPk): Promise<void> {
    const migrator = new DatabaseMigrator(this.pool);
    await migrator.prepareRuntime(botPk, botPk ? (lock) => this.checkPublisherIdentity(lock, botPk) : undefined);
  }

  assertPublisherIdentity(botPk: string): Promise<void> {
    return this.checkPublisherIdentity(this.pool, botPk);
  }

  private async checkPublisherIdentity(db: Queryable, botPk: string): Promise<void> {
    const identity = await db.query<{ bot_pk: string }>("SELECT bot_pk FROM public.personas WHERE id = 'jeb'");
    const registered = identity.rows[0]?.bot_pk;
    if (!registered) throw new Error("Jeb database is missing its registered publisher identity");
    if (registered === botPk) {
      // Already queued tags retain their original owner even when disabling
      // the persona turns off the database default for new approvals.
      this.verifiedPublisherPk = botPk;
      return;
    }
    // Stage B3 runs a throwaway signer against a restored copy. Only the
    // two process-level stops survive admin switch changes until restart.
    // An operator's revoke command actually signs a DELETE, even while paused.
    if (!this.operatorBotPk && process.env.JEB_DISABLED === "1" && process.env.JEB_SWITCH_GLOBAL === "1") return;
    throw new Error("Jeb database belongs to a different bot. Check the signing key and DATABASE_URL.");
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  async killSwitchOn(): Promise<boolean> {
    return killSwitchOnSql(this.ingestDb());
  }

  async globalSwitchOn(): Promise<boolean> {
    const r = await this.pool.query<{ on_flag: boolean }>("SELECT on_flag FROM switches WHERE name = 'global'");
    return r.rows[0]?.on_flag === true;
  }

  async switchOn(name: SwitchName | "global"): Promise<boolean> {
    // Maintenance SQL and the admin listener can change these switches in
    // another process. A cached result cannot authorize a write or resume.
    const readOnly = name === "scout" || name === "web" || name === "feed";
    return switchOnSql(this.ingestDb(), name, readOnly ? undefined : { cacheTtlMs: 0 });
  }

  async tripScoutSwitch(): Promise<void> {
    await this.pool.query("SELECT public.trip_scout_switch()");
    clearSwitchCache();
  }

  async setSwitch(name: SwitchName | "global", on: boolean): Promise<void> {
    await setSwitchSql(this.ingestDb(), name, on);
  }

  async personaSwitchOn(personaId: string, stage: PersonaStageSwitch): Promise<boolean> {
    return personaSwitchOnSql(this.pool, personaId, stage);
  }

  async setPersonaSwitch(personaId: string, name: PersonaSwitchName, on: boolean, actor: string): Promise<void> {
    await setPersonaSwitchSql(this.pool, personaId, name, on, actor);
  }

  async insertWebQuery(row: WebQueryInsert): Promise<void> {
    await insertWebQuerySql(this.ingestDb(), row);
  }

  private ingestDb(): IngestQueryable {
    return this.pool as unknown as IngestQueryable;
  }

  async getCursor(botId: string, nexusUrl: string): Promise<{ lastTs: number; firstBootDone: boolean }> {
    return getCursorSql(this.ingestDb(), botId, nexusUrl);
  }

  async setCursor(botId: string, nexusUrl: string, lastTs: number, firstBootDone: boolean): Promise<void> {
    await setCursorSql(this.ingestDb(), botId, nexusUrl, lastTs, firstBootDone);
  }

  async listMaintenanceWindows(botId: string, nexusUrl: string, limit?: number): Promise<MaintenanceWindow[]> {
    return listMaintenanceWindowsSql(this.ingestDb(), botId, nexusUrl, limit);
  }

  async insertMaintenanceWindow(
    botId: string,
    nexusUrl: string,
    startedAtMs: number,
    endedAtMs: number,
  ): Promise<void> {
    await insertMaintenanceWindowSql(this.ingestDb(), botId, nexusUrl, startedAtMs, endedAtMs);
  }

  async recordMaintenanceSkip(mentionKey: string, author: string, botId: string, sourceUri?: string): Promise<void> {
    await recordMaintenanceSkipSql(this.ingestDb(), mentionKey, author, botId, sourceUri);
  }

  async claim(
    mentionKey: string,
    author: string,
    botId: string,
    sourceUri?: string,
  ): Promise<"claimed" | "exists" | "historical"> {
    return claimSql(this.ingestDb(), mentionKey, author, botId, sourceUri);
  }

  /**
   * Operator reopen: set skipped/failed/processing rows back to processing
   * and clear skip/fallback reasons. Published rows are left alone.
   */
  async reopenMentionForRequeue(
    mentionKey: string,
    author: string,
    botId: string,
    sourceUri?: string,
  ): Promise<"reopened" | "published" | "historical"> {
    const r = await this.pool.query(
      `INSERT INTO handled_mentions (mention_key, status, author, bot_id, source_uri, skip_reason, fallback_reason, notice_suppressed, quota_notice)
       VALUES ($1, 'processing', $2, $3, $4, NULL, NULL, FALSE, NULL)
       ON CONFLICT (mention_key) DO UPDATE
         SET status = 'processing', root_uri = NULL,
             publisher_tracks_reply = FALSE,
             author = EXCLUDED.author,
             source_uri = COALESCE(EXCLUDED.source_uri, handled_mentions.source_uri),
             skip_reason = NULL,
             fallback_reason = NULL,
             notice_suppressed = FALSE,
             quota_notice = NULL,
             updated_at = now()
         WHERE handled_mentions.status <> 'published'
           AND handled_mentions.bot_id = EXCLUDED.bot_id
       RETURNING mention_key`,
      [mentionKey, author, botId, sourceUri ?? null],
    );
    if (r.rowCount === 1) return "reopened";
    const existing = await this.pool.query<{ bot_id: string | null; status: string }>(
      "SELECT bot_id, status FROM handled_mentions WHERE mention_key = $1",
      [mentionKey],
    );
    return existing.rows[0]?.bot_id && existing.rows[0].bot_id !== botId ? "historical" : "published";
  }

  /**
   * Make the replacement target durable before recovery can see the reopened
   * mention. Keep reply_uri until the in-place write succeeds.
   */
  async reopenMentionForReplace(
    mentionKey: string,
    author: string,
    botId: string,
    sourceUri: string,
    work: { kind: string; replacePostId: string; persona: PersonaWorkSnapshot },
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await supersedePublishForReplaceSql(client, mentionKey);
      const r = await client.query(
        `INSERT INTO handled_mentions (mention_key, status, author, bot_id, source_uri, skip_reason, fallback_reason, notice_suppressed, quota_notice)
         VALUES ($1, 'processing', $2, $3, $4, NULL, NULL, FALSE, NULL)
         ON CONFLICT (mention_key) DO UPDATE
           SET status = 'processing', root_uri = NULL,
               author = EXCLUDED.author,
               source_uri = COALESCE(EXCLUDED.source_uri, handled_mentions.source_uri),
               skip_reason = NULL,
               fallback_reason = NULL,
               notice_suppressed = FALSE,
               quota_notice = NULL,
               updated_at = now()
           WHERE handled_mentions.bot_id = EXCLUDED.bot_id
         RETURNING mention_key`,
        [mentionKey, author, botId, sourceUri ?? null],
      );
      if (r.rowCount === 0) {
        const existing = await client.query<{ bot_id: string | null }>(
          "SELECT bot_id FROM handled_mentions WHERE mention_key = $1",
          [mentionKey],
        );
        // A row without an identity stays published, and the publisher would drop its replacement.
        throw new Error(
          existing.rows[0]?.bot_id
            ? "refusing to replace a mention handled by a historical Jeb identity"
            : "refusing to replace a mention without a recorded Jeb identity",
        );
      }
      const payload = { mentionKey, replace_post_id: work.replacePostId, persona: work.persona };
      if (!(await enqueueWorkSql(client, mentionKey, author, work.kind, payload))) {
        // A claimed worker already has a copy of the old payload. Editing it
        // in place would let that worker publish without the replacement ID.
        // A queued job starts a fresh deadline and retry budget. Recovery
        // matches its creation time against the reopened mention's updated_at.
        const updated = await client.query(
          `UPDATE work_queue SET payload = payload || $2::jsonb, author = $3, kind = $4,
                   attempts = 0, claimed_at = NULL, created_at = now()
             WHERE mention_key = $1 AND status = 'queued'`,
          [mentionKey, JSON.stringify(payload), author, work.kind],
        );
        if (updated.rowCount !== 1) {
          await client.query("ROLLBACK");
          return false;
        }
      }
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async withLockedTransaction<T>(key: string, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
      const result = await run(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async withCollectionUpdate<T>(
    mentionKey: string,
    run: (queue: CollectionQueue, client: Queryable) => Promise<T>,
  ): Promise<T> {
    return this.withLockedTransaction(mentionKey, (client) =>
      run(
        {
          getPublishRequestPostId: (key) => getPublishRequestPostIdSql(client, key),
          supersedePublishForReplace: (key) => supersedePublishForReplaceSql(client, key),
          insertPublishRequest: (row) => insertPublishRequestSql(client, row),
        },
        client,
      ),
    );
  }

  async withThreadAdmission<T>(rootUri: string, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    return this.withLockedTransaction(`thread:${postIdentityKey(rootUri)}`, run);
  }

  /** Drop the unique-index occupancy so a new publish_requests row can insert. */
  async supersedePublishForReplace(mentionKey: string): Promise<void> {
    await supersedePublishForReplaceSql(this.ingestDb(), mentionKey);
  }

  async get(mentionKey: string): Promise<{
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
  } | null> {
    return getHandledMention(this.ingestDb(), mentionKey);
  }

  async mark(
    mentionKey: string,
    status: MentionStatus,
    extra?: MarkExtra,
    db: IngestQueryable = this.ingestDb(),
  ): Promise<void> {
    await markMentionSql(db, mentionKey, status, extra);
  }

  /**
   * R-01(a): reap work rows whose claim went stale (crash/restart of the
   * reason process between claimWork and finishWork). Rows under the attempt
   * cap go back to `queued` with attempts + 1. Exhausted work rows become
   * `failed`. The reason loop verifies the source before queuing a fallback
   * or marking the mention as deleted.
   */
  async reapStaleWork(
    staleMs: number,
    maxAttempts: number,
  ): Promise<{ requeued: number; failed: number; exhaustedKeys: string[] }> {
    // Do not mark the mention failed: the reason tick inserts a fallback reply
    // so a policy-passed mention never ends with zero published answers.
    return reapStaleWorkSql(this.ingestDb(), staleMs, maxAttempts);
  }

  /**
   * R-01(b): find `handled_mentions` rows stuck in `processing` with no
   * active work row and no active publish request past the same window
   * (e.g. a crash between the ingest claim and the enqueue). Runs after
   * reapStaleWork in the reason tick, so a requeued row still protects its
   * mention while a terminally failed one does not.
   */
  async listStaleProcessingMentions(staleMs: number): Promise<string[]> {
    return listStaleProcessingMentionsSql(this.ingestDb(), staleMs);
  }

  /** A crash before policy passed must not turn exhausted work into a fresh attempt. */
  async failExhaustedUnverifiedMention(mentionKey: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE handled_mentions h SET status = 'failed', updated_at = now()
       WHERE h.mention_key = $1 AND h.status = 'processing' AND h.root_uri IS NULL
         AND (SELECT w.status FROM work_queue w
              WHERE w.mention_key = h.mention_key AND w.created_at >= h.updated_at
              ORDER BY w.id DESC LIMIT 1) = 'failed'`,
      [mentionKey],
    );
    return result.rowCount === 1;
  }

  /** Mentions past the reply deadline with no active publish request yet. */
  async listOverdueUnpublished(deadlineMs: number): Promise<
    Array<{
      mention_key: string;
      source_uri: string | null;
      author: string;
      work_id: number;
      replace_post_id: string | null;
    }>
  > {
    const r = await this.pool.query<{
      mention_key: string;
      source_uri: string | null;
      author: string;
      work_id: string;
      replace_post_id: string | null;
    }>(
      `SELECT h.mention_key, h.source_uri, h.author, w.id::text AS work_id,
              w.payload->>'replace_post_id' AS replace_post_id
       FROM handled_mentions h
       -- Orphans go through the stale sweep, which checks the source again
       -- and recovers the replacement target even from a terminal work row.
       JOIN work_queue w ON w.mention_key = h.mention_key AND w.status IN ('queued', 'claimed')
       WHERE h.status = 'processing'
         -- The reason worker sets root_uri after source and policy checks. A backlog
         -- can be older than the deadline before the first source lookup.
         AND h.root_uri IS NOT NULL
         AND w.created_at < now() - ($1::text || ' milliseconds')::interval
         AND NOT EXISTS (
           SELECT 1 FROM publish_requests p
           WHERE p.mention_key = h.mention_key AND p.status IN ('queued', 'retry', 'publishing', 'published', 'held')
         )`,
      [String(deadlineMs)],
    );
    return r.rows.map((row) => ({
      mention_key: row.mention_key,
      source_uri: row.source_uri,
      author: row.author,
      work_id: Number(row.work_id),
      replace_post_id: row.replace_post_id,
    }));
  }

  async publishedInThread(
    botId: string,
    rootUri: string,
    exceptKey?: string,
    db: Queryable = this.pool,
  ): Promise<number> {
    const r = await db.query(
      `SELECT COUNT(*)::int AS n FROM handled_mentions
       WHERE bot_id = $1 AND root_uri = $2 AND status IN ('published', 'processing')
         AND ($3::text IS NULL OR mention_key <> $3)`,
      [botId, rootUri, exceptKey ?? null],
    );
    return r.rows[0]?.n ?? 0;
  }

  async publishedByAuthorLastHour(author: string): Promise<number> {
    const r = await this.pool.query(
      `SELECT COUNT(*)::int AS n FROM handled_mentions
       WHERE author = $1 AND status = 'published' AND updated_at > now() - interval '1 hour'`,
      [author],
    );
    return r.rows[0]?.n ?? 0;
  }

  async oldestPublishedByAuthorLastHour(author: string): Promise<Date | null> {
    const r = await this.pool.query<{ updated_at: Date }>(
      `SELECT updated_at FROM handled_mentions
       WHERE author = $1 AND status = 'published' AND updated_at > now() - interval '1 hour'
       ORDER BY updated_at ASC LIMIT 1`,
      [author],
    );
    return r.rows[0]?.updated_at ?? null;
  }

  async publishedByAuthorInThread(
    author: string,
    rootUri: string,
    exceptKey?: string,
    db: Queryable = this.pool,
  ): Promise<number> {
    const r = await db.query(
      `SELECT COUNT(*)::int AS n FROM handled_mentions
       WHERE author = $1 AND root_uri = $2 AND status IN ('published', 'processing')
         AND ($3::text IS NULL OR mention_key <> $3)`,
      [author, rootUri, exceptKey ?? null],
    );
    return r.rows[0]?.n ?? 0;
  }

  async blacklistHas(publicKey: string): Promise<boolean> {
    const r = await this.pool.query("SELECT 1 FROM blacklist WHERE public_key = $1", [publicKey]);
    return (r.rowCount ?? 0) > 0;
  }

  async isUserOptedOut(pubky: string): Promise<boolean> {
    const r = await this.pool.query(`SELECT 1 FROM user_optouts WHERE pubky = $1 AND opted_in_at IS NULL`, [pubky]);
    return (r.rowCount ?? 0) > 0;
  }

  async setUserOptOut(pubky: string, reason: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO user_optouts (pubky, opted_out_at, opted_in_at, reason)
       VALUES ($1, now(), NULL, $2)
       ON CONFLICT (pubky) DO UPDATE SET
         opted_out_at = now(), opted_in_at = NULL, reason = EXCLUDED.reason`,
      [pubky, reason.slice(0, 500)],
    );
  }

  async setUserOptIn(pubky: string): Promise<void> {
    await this.pool.query(`UPDATE user_optouts SET opted_in_at = now() WHERE pubky = $1 AND opted_in_at IS NULL`, [
      pubky,
    ]);
  }

  async countActiveOptouts(): Promise<number> {
    const r = await this.pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM user_optouts WHERE opted_in_at IS NULL`,
    );
    return Number(r.rows[0]?.n ?? 0);
  }

  async listUserOptouts(): Promise<
    Array<{ pubky: string; opted_out_at: Date; opted_in_at: Date | null; reason: string | null }>
  > {
    const r = await this.pool.query<{
      pubky: string;
      opted_out_at: Date;
      opted_in_at: Date | null;
      reason: string | null;
    }>(
      `SELECT pubky, opted_out_at, opted_in_at, reason FROM user_optouts
       WHERE opted_in_at IS NULL ORDER BY opted_out_at ASC`,
    );
    return r.rows;
  }

  async recordRateEvent(publicKey: string, db: Queryable = this.pool): Promise<void> {
    await db.query("INSERT INTO rate_limit_events (public_key) VALUES ($1)", [publicKey]);
  }

  async rateCountLastHour(publicKey: string, db: Queryable = this.pool): Promise<number> {
    const r = await db.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM rate_limit_events
       WHERE public_key = $1 AND occurred_at > now() - interval '1 hour'`,
      [publicKey],
    );
    return r.rows[0]?.n ?? 0;
  }

  /**
   * Active means `queued` or a non-stale `claimed` row. A stale claim (crash
   * before finishWork) must not block re-delivery — the reason-tick reaper
   * requeues it, and the partial unique index keeps the re-enqueue a no-op
   * until then.
   */
  async hasActiveWork(mentionKey: string, staleMs: number): Promise<boolean> {
    return hasActiveWorkSql(this.ingestDb(), mentionKey, staleMs);
  }

  async hasActivePublish(mentionKey: string): Promise<boolean> {
    return hasActivePublishSql(this.ingestDb(), mentionKey);
  }

  /** Returns true when a new queued row was inserted. */
  async enqueueWork(mentionKey: string, author: string, kind: string, payload: unknown): Promise<boolean> {
    return enqueueWorkSql(this.ingestDb(), mentionKey, author, kind, payload);
  }

  async mergeWorkPayload(mentionKey: string, payload: unknown): Promise<void> {
    await this.pool.query(
      `UPDATE work_queue SET payload = payload || $2::jsonb
       WHERE mention_key = $1 AND status IN ('queued', 'claimed')`,
      [mentionKey, JSON.stringify(payload)],
    );
  }

  /** Replacement target carried by the newest work attempt, including terminal rows. */
  async latestWorkReplacePostId(mentionKey: string): Promise<string | null> {
    const result = await this.pool.query<{ replace_post_id: string | null }>(
      `SELECT payload->>'replace_post_id' AS replace_post_id
       FROM work_queue
       WHERE mention_key = $1
       ORDER BY id DESC
       LIMIT 1`,
      [mentionKey],
    );
    return result.rows[0]?.replace_post_id ?? null;
  }

  /**
   * Newest persona snapshot recorded for a mention: the answer evidence that
   * handled it first, otherwise the work item that routed it. Rows written
   * before snapshots existed carry none and are ignored.
   */
  async persistedPersonaSnapshot(
    mentionKey: string,
  ): Promise<{ source: "evidence" | "work_queue"; snapshot: unknown } | null> {
    const evidence = await this.pool.query<{ snapshot: unknown }>(
      `SELECT item->'persona_snapshot' AS snapshot
       FROM evidence e,
         jsonb_array_elements(
           CASE WHEN jsonb_typeof(e.tool_trace) = 'array' THEN e.tool_trace ELSE '[]'::jsonb END
         ) item
       WHERE e.mention_key = $1 AND jsonb_typeof(item) = 'object' AND item ? 'persona_snapshot'
       ORDER BY e.id DESC
       LIMIT 1`,
      [mentionKey],
    );
    if (evidence.rows[0]) return { source: "evidence", snapshot: evidence.rows[0].snapshot };
    const work = await this.pool.query<{ snapshot: unknown }>(
      `SELECT payload->'persona' AS snapshot
       FROM work_queue
       WHERE mention_key = $1 AND jsonb_typeof(payload) = 'object' AND payload ? 'persona'
       ORDER BY id DESC
       LIMIT 1`,
      [mentionKey],
    );
    if (work.rows[0]) return { source: "work_queue", snapshot: work.rows[0].snapshot };
    return null;
  }

  async claimWork(personaId?: string): Promise<WorkItem | null> {
    return claimWorkSql(this.ingestDb(), personaId);
  }

  async finishWork(id: number, status: "done" | "failed"): Promise<void> {
    await finishWorkSql(this.ingestDb(), id, status);
  }

  async retryWork(id: number): Promise<void> {
    await retryWorkSql(this.ingestDb(), id);
  }

  async heartbeatWork(id: number): Promise<void> {
    await heartbeatWorkSql(this.ingestDb(), id);
  }

  async knowledgeChunkCount(): Promise<number> {
    try {
      const r = await this.pool.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM knowledge_chunks");
      return Number(r.rows[0]?.n ?? 0);
    } catch {
      return 0;
    }
  }

  async insertEvidence(row: {
    mentionKey: string;
    intent: string;
    toolTrace: unknown;
    sources: unknown;
    model: string | null;
    tokens: number | null;
    latencyMs: number | null;
    voiceViolations?: unknown;
    phaseMs?: unknown;
    categories?: string[];
    kind?: string;
    fallbackReason?: string;
    quotaNotice?: string;
  }): Promise<number> {
    const r = await this.pool.query<{ id: string }>(
      `INSERT INTO evidence (mention_key, intent, tool_trace, sources, model, tokens, latency_ms, voice_violations, phase_ms, categories, kind, fallback_reason, quota_notice)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11, $12, $13) RETURNING id`,
      [
        row.mentionKey,
        row.intent,
        JSON.stringify(row.toolTrace),
        JSON.stringify(row.sources),
        row.model,
        row.tokens,
        row.latencyMs,
        JSON.stringify(row.voiceViolations ?? []),
        JSON.stringify(row.phaseMs ?? {}),
        JSON.stringify(row.categories ?? []),
        row.kind ?? null,
        row.fallbackReason ?? null,
        row.quotaNotice ?? null,
      ],
    );
    return Number(r.rows[0].id);
  }

  /** Distinct knowledge products whose chunks were used as evidence for a mention. */
  async knowledgeProducts(mentionKey: string): Promise<string[]> {
    const r = await this.pool.query<{ product: string }>(
      `SELECT DISTINCT product FROM knowledge_answer_evidence WHERE mention_key = $1`,
      [mentionKey],
    );
    return r.rows.map((row) => row.product);
  }

  /** Returns true when a new request was inserted. Duplicate active/published keys are a no-op. */
  async insertPublishRequest(row: {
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
  }): Promise<boolean> {
    return insertPublishRequestSql(this.ingestDb(), {
      ...row,
      client: row.client ? (row.client as unknown as IngestQueryable) : undefined,
    });
  }

  async deferForWriterEpoch(
    queue: "publish" | "artifact",
    id: number,
    attempts: number,
    backoffMs: number,
    claimToken?: number,
  ): Promise<void> {
    await deferForWriterEpochSql(this.ingestDb(), queue, id, attempts, backoffMs, claimToken);
  }

  async reserveWriteTarget(
    id: number,
    attempt: number,
    target: NonNullable<PublishClaimRow["write_target"]>,
    previous?: NonNullable<PublishClaimRow["write_target"]>,
    claimToken?: number,
  ) {
    return reserveWriteTargetSql(this.ingestDb(), id, attempt, target, previous, claimToken);
  }

  async getPublishRequestPostId(mentionKey: string): Promise<string | null> {
    return getPublishRequestPostIdSql(this.ingestDb(), mentionKey);
  }

  /**
   * Claims the next publishable row. Besides queued/retry rows this reclaims
   * rows stuck in `publishing` for longer than `staleMs` (a crash between
   * claim and completion). Reclaimed rows go through the same reconcile path
   * in publishOne, so a PUT that succeeded before the crash is recorded as
   * published instead of being re-published.
   */
  async claimPublish(
    botPk: string,
    maxAttempts: number,
    staleMs = 120_000,
    pausedScopes?: PublishPausedScopes,
  ): Promise<PublishClaimRow | null> {
    return claimPublishSql(this.ingestDb(), botPk, maxAttempts, staleMs, pausedScopes);
  }

  async markPublishSendStarted(id: number, attempt: number, claimToken?: number): Promise<void> {
    await markPublishSendStartedSql(this.ingestDb(), id, attempt, claimToken);
  }

  async reclaimUnstartedStalePublishes(botPk: string, staleMs = 120_000): Promise<number> {
    return reclaimUnstartedStalePublishesSql(this.ingestDb(), botPk, staleMs);
  }

  async reclaimUnstartedStaleArtifactTags(botPk: string, staleMs = 120_000): Promise<number> {
    return reclaimUnstartedStaleArtifactTagsSql(this.ingestDb(), botPk, staleMs);
  }

  /**
   * Terminal state for rows that exhausted their attempts. `publishing` rows
   * are only touched once they are also stale (an in-flight claim by another
   * publisher process is never failed underneath it).
   */
  async failExhaustedPublishes(botPk: string, maxAttempts: number, staleMs = 120_000): Promise<number> {
    return failExhaustedPublishesSql(this.ingestDb(), botPk, maxAttempts, staleMs);
  }

  async failExhaustedArtifactTags(botPk: string, maxAttempts: number, staleMs = 120_000): Promise<number> {
    return failExhaustedArtifactTagsSql(this.ingestDb(), botPk, maxAttempts, staleMs);
  }

  async holdPublish(id: number, attempt: number, reason: string, claimToken?: number): Promise<void> {
    await holdPublishSql(this.ingestDb(), id, attempt, reason, claimToken);
  }

  async countHeldPublishes(): Promise<number> {
    return countHeldPublishesSql(this.ingestDb());
  }

  async markPublishDone(id: number, result: PublishCompletion): Promise<boolean> {
    const article = result.standalone;
    if (!article) return markPublishDoneSql(this.ingestDb(), id, result);

    // Keep the reserved remote target outside this transaction. On rollback a
    // retry can confirm the same PUT and finish all local bookkeeping together.
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const won = await markPublishDoneSql(client, id, result);
      if (!won) {
        await client.query("ROLLBACK");
        return false;
      }
      if (article === "declined") {
        await this.markLinkedDraftDeclined(id, client);
      } else {
        await this.markLinkedDraftPublished(id, client);
        if (article.approvedBy === WEEKLY_APPROVED_BY) {
          if (article.mentionKey.startsWith("weekly-recovery:")) {
            await markWeeklyRecoveryPublished(client, article.mentionKey, article.uri);
          } else {
            await markWeeklyPublished(client, article.mentionKey, article.uri);
          }
        }
        await recordPublishedStandalone(
          this,
          {
            uri: article.uri,
            postId: article.postId,
            kind: article.kind,
            content: article.content,
            selfTags: article.categories,
            publishRequestId: id,
          },
          client,
        );
      }
      await client.query("COMMIT");
      return won;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async mergeEvidencePhaseMs(evidenceId: number | null, patch: Record<string, number>): Promise<void> {
    if (evidenceId === null) return;
    await this.pool.query(`UPDATE evidence SET phase_ms = COALESCE(phase_ms, '{}'::jsonb) || $2::jsonb WHERE id = $1`, [
      evidenceId,
      JSON.stringify(patch),
    ]);
  }

  /**
   * Records a secret-scrubber detection in the evidence bundle. Rule ids
   * only — the matched text is never stored.
   */
  async appendEvidenceSecurityEvents(evidenceId: number | null, rules: string[]): Promise<void> {
    if (evidenceId === null || rules.length === 0) return;
    const entries = rules.map((r) => ({ rule: "security_event", detail: r }));
    await this.pool.query(
      `UPDATE evidence SET voice_violations = COALESCE(voice_violations, '[]'::jsonb) || $2::jsonb WHERE id = $1`,
      [evidenceId, JSON.stringify(entries)],
    );
  }

  /**
   * Records that the outbound gate fired on this row. Retries then publish
   * the decline without re-scanning or re-appending security_event evidence.
   */
  async markPublishScrubbed(id: number): Promise<void> {
    await markPublishScrubbedSql(this.ingestDb(), id);
  }

  /** Replaces the queued self-tag categories (scrub gate downgrades to ["declined"]). */
  async setPublishCategories(id: number, categories: string[]): Promise<void> {
    await setPublishCategoriesSql(this.ingestDb(), id, categories);
  }

  async markPublishRetry(id: number, err: string, attempts: number, claimToken?: number): Promise<void> {
    await markPublishRetrySql(this.ingestDb(), id, err, attempts, claimToken);
  }

  async markPublishDeferred(
    id: number,
    attempt: number,
    err: string,
    claimToken?: number,
    backoffMs?: number,
  ): Promise<number> {
    return markPublishDeferredSql(this.ingestDb(), id, attempt, err, claimToken, backoffMs);
  }

  async clearFailFirst(id: number): Promise<void> {
    await clearFailFirstSql(this.ingestDb(), id);
  }

  /**
   * Ticket 12c: next published row whose category self-tags are still pending
   * (no recorded `tag_uris`, attempts under the give-up cap, non-empty
   * categories, and a known reply URI). Plain SELECT: a single publisher
   * process owns this queue, and a crash before the outcome is recorded just
   * retries on the next tick — re-PUT of a tag is idempotent by spec (the tag
   * id is a hash of uri+label).
   */
  async claimPendingTags(botPk: string, maxAttempts: number): Promise<PendingTagRow | null> {
    return claimPendingTagsSql(this.ingestDb(), botPk, maxAttempts);
  }

  async markTagsDone(id: number, tagUris: string[]): Promise<void> {
    await markTagsDoneSql(this.ingestDb(), id, tagUris);
  }

  async markTagRetry(id: number, err: string): Promise<void> {
    await markTagRetrySql(this.ingestDb(), id, err);
  }

  /** Terminal failure for a row that must never be retried (e.g. invalid shape). */
  async markPublishFailed(id: number, err: string, attempt: number, claimToken?: number): Promise<void> {
    await markPublishFailedSql(this.ingestDb(), id, err, attempt, claimToken);
  }

  async markPublishFailedAuth(id: number, err: string, attempt: number, claimToken?: number): Promise<void> {
    await markPublishFailedAuthSql(this.ingestDb(), id, err, attempt, claimToken);
  }

  async insertArtifactTag(row: { postUri: string; label: string; approvedBy: string }): Promise<boolean> {
    return insertArtifactTagSql(this.ingestDb(), row);
  }

  async claimPendingArtifactTag(
    botPk: string,
    maxAttempts: number,
    staleMs = 120_000,
  ): Promise<{
    id: number;
    post_uri: string;
    label: string;
    attempts: number;
    claim_token?: number;
    approved_by: string | null;
    created_at: Date;
  } | null> {
    return claimPendingArtifactTagSql(this.ingestDb(), botPk, maxAttempts, staleMs);
  }

  async markArtifactTagSendStarted(id: number, attempt: number, claimToken?: number): Promise<void> {
    await markArtifactTagSendStartedSql(this.ingestDb(), id, attempt, claimToken);
  }

  async markArtifactTagDone(id: number, tagUri: string, claimToken?: number): Promise<number> {
    return markArtifactTagDoneSql(this.ingestDb(), id, tagUri, claimToken);
  }

  async markArtifactTagRetry(id: number, err: string, attempts: number, claimToken?: number): Promise<void> {
    await markArtifactTagRetrySql(this.ingestDb(), id, err, attempts, claimToken);
  }

  async markArtifactTagDeferUnanswered(
    id: number,
    err: string,
    attempt?: number,
    claimToken?: number,
  ): Promise<number> {
    return markArtifactTagDeferUnansweredSql(this.ingestDb(), id, err, attempt, claimToken);
  }

  async markArtifactTagFailed(id: number, err: string, claimToken?: number): Promise<void> {
    await markArtifactTagFailedSql(this.ingestDb(), id, err, claimToken);
  }

  async listArtifactTags(): Promise<
    Array<{ post_uri: string; label: string; status: string; tag_uri: string | null; approved_by: string }>
  > {
    return listArtifactTagsSql(this.ingestDb());
  }

  async recordTagEvent(event: TagEvent): Promise<void> {
    await recordTagEventSql(this.ingestDb(), event);
  }

  async getArtifactTag(postUri: string, label: string) {
    return getArtifactTagSql(this.ingestDb(), postUri, label, this.verifiedPublisherPk ?? this.operatorBotPk);
  }

  async markArtifactTagRevoked(id: number): Promise<void> {
    await markArtifactTagRevokedSql(this.ingestDb(), id);
  }

  /** Serialize PUT and DELETE across processes, including CLI writers. Use the
   * same connection for all state changes; revoking survives a network error. */
  async withArtifactTag<T>(
    postUri: string,
    label: string,
    run: (tag: LockedArtifactTag | null) => Promise<T>,
  ): Promise<T> {
    const key = postIdentityKey(postUri);
    const client = await this.pool.connect();
    let unlocked = false;
    let result: T;
    try {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [key]);
      try {
        const row = await getArtifactTagSql(client, postUri, label, this.verifiedPublisherPk ?? this.operatorBotPk);
        result = await run(
          row && {
            ...row,
            switchOn: (name) => switchOnSql(client, name, { cacheTtlMs: 0 }),
            personaSwitchOn: (personaId, stage) => personaSwitchOnSql(client, personaId, stage),
            markPublished: (uri, token) => markArtifactTagDoneSql(client, row.id, uri, token),
            beginRevocation: async () => {
              await client.query("UPDATE artifact_tags SET status = 'revoking', updated_at = now() WHERE id = $1", [
                row.id,
              ]);
            },
            finishRevocation: () => markArtifactTagRevokedSql(client, row.id),
          },
        );
      } finally {
        try {
          await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]);
          unlocked = true;
        } catch {
          // A dead connection can fail both the locked pause check and cleanup.
          // Preserve the original deferral and discard the client in either case.
          unlocked = false;
        }
      }
      if (!unlocked) throw new Error("artifact tag unlock failed");
      return result;
    } finally {
      client.release(!unlocked);
    }
  }

  async markSelfTagsDone(replyUri: string, tagUris: string[]): Promise<void> {
    await markSelfTagsDoneSql(this.ingestDb(), replyUri, tagUris);
  }

  async listCollectionRequests(): Promise<
    Array<{
      mention_key: string;
      content: string;
      status: string;
      replace_post_id: string | null;
      approved_by: string | null;
    }>
  > {
    const r = await this.pool.query(
      `SELECT mention_key, content, status, replace_post_id, approved_by
       FROM publish_requests
       WHERE standalone AND post_kind = 'collection'
       ORDER BY id`,
    );
    return r.rows.map((row) => ({
      mention_key: String(row.mention_key),
      content: String(row.content),
      status: String(row.status),
      replace_post_id: row.replace_post_id === null ? null : String(row.replace_post_id),
      approved_by: row.approved_by === null ? null : String(row.approved_by),
    }));
  }

  async recordUsage(row: {
    mentionKey: string;
    publicKey: string;
    phase: string;
    provider?: string;
    model?: string;
    inputTokens?: number | null;
    outputTokens?: number | null;
    totalTokens?: number | null;
  }): Promise<void> {
    if (!row.totalTokens && !row.inputTokens && !row.outputTokens) return;
    await this.pool.query(
      `INSERT INTO token_usage (mention_key, public_key, phase, provider, model, input_tokens, output_tokens, total_tokens)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        row.mentionKey,
        row.publicKey,
        row.phase,
        row.provider ?? null,
        row.model ?? null,
        row.inputTokens ?? null,
        row.outputTokens ?? null,
        row.totalTokens ?? null,
      ],
    );
  }

  async globalDailyTokens(): Promise<number> {
    const r = await this.pool.query<{ total: string | null }>(
      `SELECT SUM(total_tokens)::text AS total FROM token_usage
       WHERE created_at >= (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`,
    );
    const val = r.rows[0]?.total ? parseInt(r.rows[0].total, 10) : 0;
    return Number.isNaN(val) ? 0 : val;
  }

  async userDailyTokens(publicKey: string): Promise<number> {
    const r = await this.pool.query<{ total: string | null }>(
      `SELECT SUM(total_tokens)::text AS total FROM token_usage
       WHERE public_key = $1
         AND created_at >= (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`,
      [publicKey],
    );
    const val = r.rows[0]?.total ? parseInt(r.rows[0].total, 10) : 0;
    return Number.isNaN(val) ? 0 : val;
  }

  /** p50 of per-row total_tokens over 7 days; 20_000 when there is no history. */
  async typicalAnswerTokensP50(): Promise<number> {
    const r = await this.pool.query<{ p50: string | null }>(
      `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY total_tokens)::text AS p50
       FROM token_usage
       WHERE created_at >= now() - interval '7 days'
         AND phase NOT IN ('image_reserve', 'token_reserve')
         AND total_tokens IS NOT NULL AND total_tokens > 0`,
    );
    const raw = r.rows[0]?.p50;
    if (!raw) return 20_000;
    const n = parseFloat(raw);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 20_000;
  }

  async claimOperatorFlag(name: string): Promise<boolean> {
    const r = await this.pool.query(
      `INSERT INTO operator_flags (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING name`,
      [name],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async hasPolicyNoticeForAuthor(author: string, reason: string, hours: number): Promise<boolean> {
    const r = await this.pool.query(
      `SELECT 1 FROM evidence e
       JOIN handled_mentions h ON h.mention_key = e.mention_key
       WHERE h.author = $1 AND e.fallback_reason = $2 AND e.kind = 'policy_notice'
         AND e.created_at > now() - ($3::text || ' hours')::interval
       LIMIT 1`,
      [author, reason, String(hours)],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async hasPolicyNoticeInThread(rootUri: string, reason: string): Promise<boolean> {
    const r = await this.pool.query(
      `SELECT 1 FROM evidence e
       JOIN handled_mentions h ON h.mention_key = e.mention_key
       WHERE h.root_uri = $1 AND e.fallback_reason = $2 AND e.kind = 'policy_notice'
       LIMIT 1`,
      [rootUri, reason],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async hasQuotaNoticeInThread(rootUri: string, rule: string): Promise<boolean> {
    const r = await this.pool.query(
      `SELECT 1 FROM handled_mentions
       WHERE root_uri = $1 AND quota_notice = $2
       LIMIT 1`,
      [rootUri, rule],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async auditRoute(mentionKey: string, intent: string): Promise<void> {
    await this.pool.query("INSERT INTO routing_audit (mention_key, intent) VALUES ($1, $2)", [mentionKey, intent]);
  }

  async setDebugAncestors(ancestors: Array<{ uri: string; createdAt: number }>): Promise<void> {
    await this.pool.query(
      `INSERT INTO debug_state (id, ancestors) VALUES (1, $1::jsonb)
       ON CONFLICT (id) DO UPDATE SET ancestors = EXCLUDED.ancestors`,
      [JSON.stringify(ancestors)],
    );
  }

  async getDebugAncestors(): Promise<Array<{ uri: string; createdAt: number }>> {
    try {
      const r = await this.pool.query<{ ancestors: Array<{ uri: string; createdAt: number }> }>(
        "SELECT ancestors FROM debug_state WHERE id = 1",
      );
      return r.rows[0]?.ancestors ?? [];
    } catch {
      return [];
    }
  }

  async insertDraft(draft: Draft): Promise<number> {
    const r = await this.pool.query<{ id: string }>(
      `INSERT INTO drafts (format, body, title, evidence, status)
       VALUES ($1, $2, $3, $4::jsonb, 'draft')
       RETURNING id`,
      [draft.format, draft.body, draft.title ?? null, JSON.stringify(draft.evidence)],
    );
    return Number(r.rows[0].id);
  }

  async getDraft(id: number): Promise<DraftRow | null> {
    const r = await this.pool.query(DRAFT_SELECT + " WHERE id = $1", [id]);
    return r.rows[0] ? mapDraftRow(r.rows[0]) : null;
  }

  async listDrafts(status?: DraftStatus): Promise<DraftRow[]> {
    const r = status
      ? await this.pool.query(DRAFT_SELECT + " WHERE status = $1 ORDER BY id DESC", [status])
      : await this.pool.query(DRAFT_SELECT + " ORDER BY id DESC LIMIT 200");
    return r.rows.map(mapDraftRow);
  }

  async countApprovedProactiveToday(): Promise<number> {
    const r = await this.pool.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM drafts
       WHERE status IN ('approved', 'published', 'declined')
         AND (decided_at AT TIME ZONE 'utc')::date = (now() AT TIME ZONE 'utc')::date`,
    );
    return r.rows[0]?.n ?? 0;
  }

  async publishRequestIdForMention(mentionKey: string, client?: Queryable): Promise<number | null> {
    const exec = client ?? this.pool;
    const r = await exec.query<{ id: string }>(
      `SELECT id FROM publish_requests WHERE mention_key = $1 ORDER BY id DESC LIMIT 1`,
      [mentionKey],
    );
    return r.rows[0] ? Number(r.rows[0].id) : null;
  }

  async approveDraft(opts: {
    id: number;
    decidedBy: string;
    maxPerDay: number;
    enqueue: (
      client: Queryable,
      locked: DraftRow,
    ) => Promise<{ mentionKey: string; postId: string; inserted: boolean }>;
  }): Promise<{ draft: DraftRow; publishRequestId: number; mentionKey: string; postId: string }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Cap is configurable (JEB_PROACTIVE_MAX_PER_DAY >= 1), so serialize
      // concurrent approves with a transaction advisory lock rather than a
      // unique index on proactive_utc_day (that would force the cap to 1).
      await client.query("SELECT pg_advisory_xact_lock($1)", [JEB_PROACTIVE_CAP_LOCK]);
      const locked = await client.query(DRAFT_SELECT + " WHERE id = $1 FOR UPDATE", [opts.id]);
      if (!locked.rows[0]) {
        await client.query("ROLLBACK");
        throw new Error(`draft ${opts.id} not found`);
      }
      const current = mapDraftRow(locked.rows[0]);
      if (current.status !== "draft") {
        await client.query("ROLLBACK");
        throw new Error(`draft ${opts.id} is ${current.status}, not draft`);
      }
      const capRow = await client.query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM drafts
         WHERE status IN ('approved', 'published', 'declined')
           AND (decided_at AT TIME ZONE 'utc')::date = (now() AT TIME ZONE 'utc')::date`,
      );
      const today = capRow.rows[0]?.n ?? 0;
      if (today >= opts.maxPerDay) {
        await client.query("ROLLBACK");
        throw new Error(`proactive daily cap reached (${opts.maxPerDay} approved per UTC day)`);
      }
      const queued = await opts.enqueue(client, current);
      const publishRequestId = await this.publishRequestIdForMention(queued.mentionKey, client);
      if (publishRequestId === null) {
        await client.query("ROLLBACK");
        throw new Error("standalone publish request not inserted");
      }
      if (queued.inserted === false) {
        await client.query("ROLLBACK");
        throw new Error(`identical content already queued/published as request #${publishRequestId}`);
      }
      const updated = await client.query(
        `UPDATE drafts SET
           status = 'approved',
           decided_at = now(),
           decided_by = $2,
           publish_request_id = $3,
           proactive_utc_day = (timezone('utc', now()))::date
         WHERE id = $1
         RETURNING *`,
        [opts.id, opts.decidedBy, publishRequestId],
      );
      await client.query("COMMIT");
      return {
        draft: mapDraftRow(updated.rows[0]),
        publishRequestId,
        mentionKey: queued.mentionKey,
        postId: queued.postId,
      };
    } catch (e) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw e;
    } finally {
      client.release();
    }
  }

  async rejectDraft(id: number, decidedBy: string, reason: string): Promise<DraftRow> {
    const r = await this.pool.query(
      `UPDATE drafts SET status = 'rejected', decided_at = now(), decided_by = $2, reject_reason = $3
       WHERE id = $1 AND status = 'draft'
       RETURNING *`,
      [id, decidedBy, reason],
    );
    if (!r.rows[0]) throw new Error(`draft ${id} not found or not in draft status`);
    return mapDraftRow(r.rows[0]);
  }

  /**
   * Publisher hook only: a draft may become published after it is already
   * approved with a non-empty decided_by. There is no generate/cron path here.
   */
  async markDraftPublished(id: number): Promise<void> {
    const r = await this.pool.query(
      `UPDATE drafts SET status = 'published'
       WHERE id = $1 AND status = 'approved' AND decided_by IS NOT NULL AND decided_by <> ''
       RETURNING id`,
      [id],
    );
    if ((r.rowCount ?? 0) === 0) {
      throw new Error(`draft ${id} cannot be published without an approved row with decided_by`);
    }
  }

  /** Publisher hook: mark the draft linked to this publish_requests id, if any. */
  async markLinkedDraftPublished(publishRequestId: number, db: Queryable = this.pool): Promise<void> {
    await db.query(
      `UPDATE drafts SET status = 'published'
       WHERE publish_request_id = $1 AND status = 'approved' AND decided_by IS NOT NULL AND decided_by <> ''`,
      [publishRequestId],
    );
  }

  /**
   * Publisher hook: standalone row was replaced by the outbound decline.
   * The approved content never appeared; do not count as published.
   */
  async markLinkedDraftDeclined(publishRequestId: number, db: Queryable = this.pool): Promise<void> {
    await db.query(
      `UPDATE drafts SET status = 'declined'
       WHERE publish_request_id = $1 AND status = 'approved' AND decided_by IS NOT NULL AND decided_by <> ''`,
      [publishRequestId],
    );
  }

  async draftCountsByFormat(): Promise<
    Array<{
      format: DraftFormat;
      generated: number;
      approved: number;
      rejected: number;
      published: number;
      declined: number;
    }>
  > {
    const r = await this.pool.query<{
      format: DraftFormat;
      generated: number;
      approved: number;
      rejected: number;
      published: number;
      declined: number;
    }>(
      `SELECT format,
              COUNT(*)::int AS generated,
              COUNT(*) FILTER (WHERE status = 'approved')::int AS approved,
              COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
              COUNT(*) FILTER (WHERE status = 'published')::int AS published,
              COUNT(*) FILTER (WHERE status = 'declined')::int AS declined
       FROM drafts
       GROUP BY format
       ORDER BY format`,
    );
    return r.rows;
  }

  /** A worker can write handled_mentions. Only the publisher can confirm an actual reply. */
  async publishedReplyForTag(
    sourceUri: string,
    botPk?: string,
  ): Promise<{ parentUri: string; content: string; epoch: string | null } | null> {
    if (!tryParsePostUri(sourceUri)) return null;
    const { rows } = await this.pool.query<{
      parent_uri: string;
      content: string;
      confirmed_reply_uri: string;
      target_bot_pk: string;
      epoch: string | null;
    }>(
      `SELECT parent_uri, confirmed_reply_uri, target_bot_pk, write_target->>'epoch' AS epoch,
              CASE WHEN write_target IS NOT NULL AND scrubbed IS FALSE THEN content ELSE '' END AS content
       FROM publish_requests
       WHERE mention_key = $1 AND status = 'published' AND NOT standalone
         AND confirmed_reply_uri IS NOT NULL
         AND target_bot_pk = COALESCE($2::text, public.persona_default_bot_pk())
       LIMIT 1`,
      [postIdentityKey(sourceUri), botPk ?? null],
    );
    const row = rows[0];
    if (
      !row?.parent_uri ||
      !samePost(row.parent_uri, sourceUri) ||
      tryParsePostUri(row.confirmed_reply_uri)?.author !== row.target_bot_pk
    )
      return null;
    // History recovery confirms the reply, but not the queued text. Only a
    // reserved write with the original content can authorize citations.
    return { parentUri: row.parent_uri, content: row.content, epoch: row.epoch };
  }

  async botRepliedTo(postUri: string): Promise<boolean> {
    return (await this.publishedReplyForTag(postUri)) !== null;
  }

  async seedCollectionRules(
    rules: ReadonlyArray<{
      collection_key: string;
      title: string;
      description: string;
      match: { series?: string; self_tag?: string };
    }>,
    db: Queryable = this.pool,
  ): Promise<number> {
    let n = 0;
    for (const rule of rules) {
      await db.query(
        `INSERT INTO collection_rules (collection_key, title, description, match_series, match_self_tag)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (collection_key) DO UPDATE SET
           title = EXCLUDED.title,
           description = EXCLUDED.description,
           match_series = EXCLUDED.match_series,
           match_self_tag = EXCLUDED.match_self_tag`,
        [rule.collection_key, rule.title, rule.description, rule.match.series ?? null, rule.match.self_tag ?? null],
      );
      n += 1;
    }
    return n;
  }

  async listCollectionRules(): Promise<
    Array<{
      collection_key: string;
      title: string;
      description: string;
      match_series: string | null;
      match_self_tag: string | null;
    }>
  > {
    const r = await this.pool.query(
      `SELECT collection_key, title, description, match_series, match_self_tag FROM collection_rules ORDER BY collection_key`,
    );
    return r.rows.map((row) => ({
      collection_key: String(row.collection_key),
      title: String(row.title),
      description: String(row.description),
      match_series: row.match_series === null ? null : String(row.match_series),
      match_self_tag: row.match_self_tag === null ? null : String(row.match_self_tag),
    }));
  }

  async getCollectionRule(key: string): Promise<import("./engine/collections/rules.js").CollectionRule | null> {
    const r = await this.pool.query(
      `SELECT collection_key, title, description, match_series, match_self_tag FROM collection_rules WHERE collection_key = $1`,
      [key],
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      collection_key: String(row.collection_key),
      title: String(row.title),
      description: String(row.description),
      match: {
        ...(row.match_series ? { series: String(row.match_series) } : {}),
        ...(row.match_self_tag ? { self_tag: String(row.match_self_tag) } : {}),
      },
    };
  }

  async latestCollectionRequest(key: string): Promise<{ status: string; replace_post_id: string | null } | null> {
    const rule = await this.getCollectionRule(key);
    if (!rule) return null;
    const r = await this.pool.query(
      `SELECT status, replace_post_id FROM publish_requests
       WHERE mention_key = $1
       ORDER BY id DESC LIMIT 1`,
      [collectionMentionKey(rule.title)],
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      status: String(row.status),
      replace_post_id: row.replace_post_id === null ? null : String(row.replace_post_id),
    };
  }

  async listCollectionItemUris(key: string, db: Queryable = this.pool): Promise<string[]> {
    const r = await db.query<{ post_uri: string }>(
      `SELECT post_uri FROM collection_items WHERE collection_key = $1 ORDER BY position, added_at`,
      [key],
    );
    return r.rows.map((row) => row.post_uri);
  }

  async replaceCollectionItems(key: string, uris: string[], client: Queryable): Promise<void> {
    await client.query(`DELETE FROM collection_items WHERE collection_key = $1`, [key]);
    await client.query(
      `INSERT INTO collection_items (collection_key, post_uri, position)
       SELECT $1, uri, ordinal - 1 FROM unnest($2::text[]) WITH ORDINALITY AS items(uri, ordinal)`,
      [key, uris],
    );
  }

  async pendingCollectionKeys(): Promise<string[]> {
    const r = await this.pool.query<{ collection_key: string }>(
      "SELECT collection_key FROM collection_rules WHERE cardinality(pending_items) > 0 ORDER BY collection_key",
    );
    return r.rows.map((row) => row.collection_key);
  }

  /** Hold the rule row until commit so a concurrent publication cannot be cleared by this batch. */
  async takePendingCollectionItems(key: string, client: Queryable): Promise<string[]> {
    const r = await client.query<{ pending_items: string[] }>(
      "SELECT pending_items FROM collection_rules WHERE collection_key = $1 FOR UPDATE",
      [key],
    );
    const pending = r.rows[0]?.pending_items ?? [];
    if (pending.length)
      await client.query("UPDATE collection_rules SET pending_items = '{}' WHERE collection_key = $1", [key]);
    return pending;
  }

  async upsertPublished(
    row: {
      uri: string;
      postId: string;
      kind: "short" | "long";
      content: string;
      selfTags: string[];
      series: string | null;
      publishRequestId: number;
      collectionKeys: string[];
    },
    db: Queryable = this.pool,
  ): Promise<void> {
    // The published article and its outstanding additions survive a crash together.
    // Like collection_items, the pending list keeps at most the newest SDK limit.
    await db.query(
      // Only a v1 alias of this exact post may inherit the v0 request link.
      // Reading the UPDATE's result orders the move before the unique index check.
      `WITH legacy AS (
         UPDATE published SET publish_request_id = NULL
         WHERE publish_request_id = $7 AND post_id = $2 AND uri <> $1
           AND uri = replace($1, '/pub/social/v1/posts/', '/pub/pubky.app/posts/')
         RETURNING uri
       ), article AS (
       INSERT INTO published (uri, post_id, kind, content, self_tags, series, publish_request_id)
       SELECT $1, $2, $3, $4, $5, $6, $7 FROM (SELECT count(*) FROM legacy) AS moved
       ON CONFLICT (uri) DO UPDATE SET
         post_id = EXCLUDED.post_id,
         kind = EXCLUDED.kind,
         content = EXCLUDED.content,
         self_tags = EXCLUDED.self_tags,
         series = EXCLUDED.series,
         publish_request_id = EXCLUDED.publish_request_id,
         published_at = now()
       )
       UPDATE collection_rules
       SET pending_items = (array_append(pending_items, $1))[greatest(1, cardinality(pending_items) + 2 - $9):]
       WHERE collection_key IN (
         SELECT collection_key FROM collection_rules WHERE collection_key = ANY($8::text[])
         ORDER BY collection_key FOR UPDATE
       ) AND NOT $1 = ANY(pending_items)`,
      [
        row.uri,
        row.postId,
        row.kind,
        row.content,
        row.selfTags,
        row.series,
        row.publishRequestId,
        row.collectionKeys,
        collectionItemLimit(),
      ],
    );
  }

  async listPublished(
    db: Queryable = this.pool,
  ): Promise<Array<{ uri: string; kind: "short" | "long"; self_tags: string[]; series: string | null }>> {
    const r = await db.query(`SELECT uri, kind, self_tags, series FROM published ORDER BY published_at, uri`);
    return r.rows.map((row) => ({
      uri: String(row.uri),
      kind: row.kind === "long" ? "long" : "short",
      self_tags: Array.isArray(row.self_tags) ? row.self_tags.map(String) : [],
      series: row.series === null ? null : String(row.series),
    }));
  }

  async updateDraftContent(id: number, draft: Draft): Promise<DraftRow> {
    const r = await this.pool.query(
      `UPDATE drafts SET body = $2, title = $3, evidence = $4::jsonb
       WHERE id = $1 AND status = 'draft'
       RETURNING *`,
      [id, draft.body, draft.title ?? null, JSON.stringify(draft.evidence)],
    );
    if (!r.rows[0]) throw new Error(`draft ${id} not found or not in draft status`);
    return mapDraftRow(r.rows[0]);
  }
}

const DRAFT_SELECT = `SELECT id, format, body, title, evidence, status, created_at, decided_at, decided_by, reject_reason, publish_request_id, proactive_utc_day FROM drafts`;

function mapDraftRow(row: {
  id: string | number;
  format: string;
  body: string;
  title: string | null;
  evidence: DraftEvidence;
  status: DraftStatus;
  created_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
  reject_reason: string | null;
  publish_request_id: string | number | null;
  proactive_utc_day: Date | string | null;
}): DraftRow {
  const day = row.proactive_utc_day;
  return {
    id: Number(row.id),
    format: row.format as DraftFormat,
    body: row.body,
    title: row.title,
    evidence: row.evidence,
    status: row.status,
    created_at: row.created_at,
    decided_at: row.decided_at,
    decided_by: row.decided_by,
    reject_reason: row.reject_reason,
    publish_request_id: row.publish_request_id === null ? null : Number(row.publish_request_id),
    proactive_utc_day: day instanceof Date ? day.toISOString().slice(0, 10) : day,
  };
}
