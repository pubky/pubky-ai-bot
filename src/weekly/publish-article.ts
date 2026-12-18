import { buildUri } from "pubky-social-specs";
import { writerConfigFromEnv } from "../writer-config.js";
import type { Config } from "../config.js";
import { JEB_MAINTENANCE_SWITCH_LOCK } from "../engine/maintenance.js";
import { switchOnSql, type Store } from "../db.js";
import { scanOutboundText } from "../outbound-gate.js";
import { enqueueStandalonePost, standaloneMentionKey } from "../publish.js";
import { isValidTagLabel } from "../reply-tags.js";
import { lintVoice } from "../voice.js";
import { claimWeeklySlot, finishWeeklySlot, markFeedbackIncluded } from "./store.js";
import { WEEKLY_APPROVED_BY, WEEKLY_SERIES_TAGS, type WeeklySeries } from "./types.js";

export interface PreparedArticle {
  title: string;
  body: string;
  tags: string[];
  feedbackIds?: number[];
}

export function longPostContent(title: string, body: string): string {
  return JSON.stringify({ title, body });
}

export function prepareArticleBytes(title: string, body: string): { title: string; body: string } {
  const linted = lintVoice(body, { citationCap: 40, allowMarkdown: true });
  const scan = scanOutboundText(`${title}\n${linted.text}`);
  if (!scan.clean) {
    throw new Error(`weekly article blocked by outbound gate: ${scan.hits.map((h) => h.rule).join(",")}`);
  }
  return { title, body: linted.text };
}

export async function enqueueWeeklyArticle(
  store: Store,
  cfg: Config,
  opts: {
    series: WeeklySeries;
    weekKey: string;
    article: PreparedArticle;
    dryRun: boolean;
  },
): Promise<{ markdown: string; mentionKey?: string; postUri?: string; inserted: boolean }> {
  const prepared = prepareArticleBytes(opts.article.title, opts.article.body);
  const markdown = `# ${prepared.title}\n\n${prepared.body}`;
  if (opts.dryRun) return { markdown, inserted: false };

  const tags = [...new Set([...WEEKLY_SERIES_TAGS[opts.series], ...opts.article.tags])]
    .map((t) => t.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20))
    .filter((t) => isValidTagLabel(t));
  const content = longPostContent(prepared.title, prepared.body);
  const mentionKey = standaloneMentionKey({ content, kind: "long" });
  const epoch = writerConfigFromEnv().writerEpoch;
  const client = await store.pool.connect();
  try {
    await client.query("BEGIN");
    // Composition can outlive the scheduling check. Serialize admission with
    // snapshot-and-drain so it either sees this request or prevents it.
    await client.query("SELECT pg_advisory_xact_lock($1)", [JEB_MAINTENANCE_SWITCH_LOCK]);
    if (
      (await switchOnSql(client, "weekly_schedule", { cacheTtlMs: 0 })) ||
      (await switchOnSql(client, "weekly", { cacheTtlMs: 0 }))
    ) {
      await client.query("ROLLBACK");
      return { markdown, inserted: false };
    }
    const claimed = await claimWeeklySlot(client, opts.series, opts.weekKey, mentionKey);
    if (!claimed) {
      const existing = await client.query(
        `SELECT post_uri, mention_key FROM weekly_posts WHERE series = $1 AND week_key = $2`,
        [opts.series, opts.weekKey],
      );
      await client.query("COMMIT");
      const row = existing.rows[0];
      return {
        markdown,
        mentionKey: row?.mention_key ?? mentionKey,
        postUri: row?.post_uri ?? undefined,
        inserted: false,
      };
    }

    const botPk = cfg.botPk;
    const queued = await enqueueStandalonePost(store, {
      content,
      kind: "long",
      botPk,
      approvedBy: WEEKLY_APPROVED_BY,
      categories: tags,
      client,
    });
    let postUri = botPk
      ? epoch === "v1"
        ? buildUri(botPk, "post", queued.postId)
        : `pubky://${botPk}/pub/pubky.app/posts/${queued.postId}`
      : null;
    let published = false;
    if (!queued.inserted) {
      const current = await client.query(
        `SELECT p.status, h.reply_uri FROM publish_requests p LEFT JOIN handled_mentions h USING (mention_key)
         WHERE p.mention_key = $1 AND p.status IN ('queued','retry','publishing','published','held') FOR UPDATE OF p`,
        [queued.mentionKey],
      );
      published = current.rows[0]?.status === "published";
      if (published && current.rows[0]?.reply_uri) postUri = current.rows[0].reply_uri;
    }
    if (postUri) {
      await client.query(
        `INSERT INTO handled_mentions (mention_key, status, author, bot_id, reply_uri)
         VALUES ($1, 'processing', $2, $2, $3)
         ON CONFLICT (mention_key) DO NOTHING`,
        [queued.mentionKey, botPk, postUri],
      );
    }
    await finishWeeklySlot(client, opts.series, opts.weekKey, {
      status: published ? "published" : "queued",
      postUri,
      mentionKey: queued.mentionKey,
      tags,
    });
    if (opts.article.feedbackIds?.length && postUri) {
      await markFeedbackIncluded(client, opts.article.feedbackIds, postUri);
    }
    await client.query("COMMIT");
    return { markdown, mentionKey: queued.mentionKey, postUri: postUri ?? undefined, inserted: queued.inserted };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
